import { DestroyRef, Service, computed, inject, signal } from '@angular/core';
import {
  CONTROL_REQUEST_TTL_MS,
  type ControlPeer,
  type ControlState,
} from '@domain/browser/control-client';
import { controlRoom } from '@domain/browser/protocol';
import type { RelayEnvelope } from '@domain/browser/relay-crypto';
import type { HarnessId, SessionListing } from '@domain/browser/source';
import { DATA_PLANE } from '../../data-plane/data-plane';
import type { ControlConnection, ControlEnrolmentResult, ControlMachine } from '../../data-plane/protocol.model';
import {
  ControlStorage,
  turnSessionKey,
  type EnrolledMachineRecord,
  type MachineRecord,
  type RemoteTurnRecord,
} from './control-storage';

export type HermesBindLifecycle =
  | 'unbound'
  | 'awaiting-approval'
  | 'starting'
  | 'ready'
  | 'paused'
  | 'off'
  | 'error';

export interface HermesMentionCheck {
  readonly checkedAt: string;
  readonly status: 'handled' | 'pending' | 'no-mentions' | 'not-listening';
  readonly handledCount: number;
  readonly lastMentionAt: string | null;
  readonly lastHandledAt: string | null;
  readonly lastWakeAt: string | null;
  readonly lastExitCode: number | null;
}

export interface HermesRemoteAgent {
  readonly identityId: string;
  readonly name: string;
  readonly model: string | null;
  readonly roomId: string;
  readonly roomTitle: string | null;
  readonly memberId: string | null;
  readonly roomState: 'connected' | 'waiting' | 'closed' | 'removed';
  readonly state: HermesBindLifecycle;
  readonly bindingKind: 'new' | 'existing' | null;
  readonly session: string | null;
  readonly approvalId: string | null;
  readonly approvalKind: 'bind-new' | 'bind-existing' | null;
  readonly reason: string | null;
  readonly error: string | null;
  readonly canBind: boolean;
  readonly canPause: boolean;
  readonly canResume: boolean;
  readonly canTurnOff: boolean;
  readonly mention: HermesMentionCheck;
}

export interface HermesBindRequest {
  readonly roomId: string;
  readonly identityId: string;
  readonly mode: 'new' | 'existing';
  readonly sessionId?: string;
}

export interface HermesControlRequest {
  readonly roomId: string;
  readonly identityId: string;
  readonly action: 'pause' | 'resume' | 'off' | 'check';
}

export interface MachineHello {
  readonly ok: boolean;
  readonly machine: { readonly name: string; readonly platform: string };
  readonly harnesses: readonly {
    readonly harness: HarnessId;
    readonly label: string;
    readonly detected: boolean;
    readonly sessionsAvailable: boolean;
  }[];
  readonly capabilities: readonly string[];
  readonly policy: { readonly enabled: boolean; readonly harnesses: readonly HarnessId[] };
  readonly trusted: boolean;
}

/**
 * An enrolment this page started. The five words come later (`words`): only from the four-word code the Meshrooms app
 * on the other computer shows once the link opens there.
 */
export type ActiveEnrolment = ControlEnrolmentResult;

interface ReplyEnvelope {
  readonly v: 1;
  readonly t: 'reply';
  readonly id: string;
  readonly ok?: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly state?: 'running' | 'done' | 'failed';
  readonly turnId?: string;
  readonly reply?: string;
  readonly sessionId?: string;
  readonly truncated?: boolean;
  readonly harness?: HarnessId;
  readonly sessionsAvailable?: boolean;
  readonly sessions?: SessionListing['sessions'];
  readonly machine?: MachineHello['machine'];
  readonly harnesses?: MachineHello['harnesses'];
  readonly capabilities?: readonly string[];
  readonly policy?: MachineHello['policy'];
  readonly trusted?: boolean;
  readonly cancelled?: boolean;
  readonly agents?: readonly HermesRemoteAgent[];
  readonly approval?: 'pending';
  readonly approvalId?: string;
  readonly mention?: HermesMentionCheck;
}

interface PendingPromptContext {
  readonly machineDevice: string;
  readonly harness: HarnessId;
  readonly sessionId: string;
  readonly prompt: string;
  readonly at: number;
}

@Service()
export class DevicesStore {
  private readonly plane = inject(DATA_PLANE);
  private readonly destroyRef = inject(DestroyRef);
  private readonly storage = new ControlStorage();

  private readonly _machines = signal<readonly MachineRecord[]>([]);
  /** The machines' keys, where this page holds them (the hosted site). The desktop app's person device keeps its own. */
  private readonly keys = new Map<string, EnrolledMachineRecord>();
  private readonly _serviceOrigin = signal(typeof location !== 'undefined' ? location.origin : '');
  private readonly _peers = signal<readonly ControlPeer[]>([]);
  private readonly _offers = signal<readonly string[]>([]);
  private readonly _connectionState = signal<ControlState>('closed');
  private readonly _hellos = signal<Readonly<Record<string, MachineHello>>>({});
  private readonly _sessions = signal<Readonly<Record<string, SessionListing>>>({});
  private readonly _hermesAgents = signal<Readonly<Record<string, readonly HermesRemoteAgent[]>>>({});
  private readonly _turns = signal<Readonly<Record<string, readonly RemoteTurnRecord[]>>>({});
  private readonly _enrolment = signal<ActiveEnrolment | null>(null);
  private readonly _words = signal<string | null>(null);
  /** Bumped whenever the typed code changes or an enrolment starts or ends: a words answer from an earlier one is dropped. */
  private wordsAttempt = 0;
  private readonly _busy = signal(false);
  private readonly _error = signal<unknown>(null);

  readonly machines = this._machines.asReadonly();
  readonly peers = this._peers.asReadonly();
  readonly offers = this._offers.asReadonly();
  readonly connectionState = this._connectionState.asReadonly();
  readonly hellos = this._hellos.asReadonly();
  readonly sessions = this._sessions.asReadonly();
  readonly hermesAgents = this._hermesAgents.asReadonly();
  readonly turns = this._turns.asReadonly();
  readonly enrolment = this._enrolment.asReadonly();
  /** The five words for the Meshrooms app, once the person typed the code it shows; null before. */
  readonly words = this._words.asReadonly();
  readonly busy = this._busy.asReadonly();
  readonly error = this._error.asReadonly();
  readonly supported = computed(() => !!this.plane.control);
  /** Where machines are enrolled: this site, or on the desktop app's page the person's room service. */
  readonly serviceOrigin = this._serviceOrigin.asReadonly();
  /** The desktop app's page: the person device is the controller, and this page its screen. */
  readonly viaDevice = computed(() => !!this.plane.control?.device);

  private connection: ControlConnection | undefined;
  private readonly pendingReplies = new Map<string, {
    resolve: (reply: ReplyEnvelope) => void;
    reject: (err: Error) => void;
  }>();
  private readonly activePrompts = new Map<string, PendingPromptContext>();
  /** The desktop app's person device has said it is enrolling, for the enrolment this page started. */
  private deviceEnrolling = false;

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.disconnect();
      this.storage.close();
    });
  }

  async loadMachines(): Promise<readonly MachineRecord[]> {
    const device = this.plane.control?.device;
    if (device) {
      const [list, origin] = await Promise.all([device.machines(), device.origin()]);
      this._serviceOrigin.set(origin);
      this._machines.set(list);
      return list;
    }
    const list = await this.storage.listMachines();
    this.keys.clear();
    for (const record of list) this.keys.set(record.device, record);
    this._machines.set(list);
    this.connection?.relink();
    return list;
  }

  async connect(url: string, origin: string): Promise<void> {
    const api = this.plane.control;
    if (!api) return;
    if (this.connection) return;

    await this.loadMachines();
    const conn = await api.connect({
      url,
      origin,
      links: () => {
        const machineIds = this._machines().map(m => m.device);
        const offerIds = this._enrolment() ? this._offers() : [];
        return [...new Set([...machineIds, ...offerIds])].slice(0, 64);
      },
      keysOf: device => this.keys.get(device),
      domain: peer => controlRoom(peer),
      onPacket: (from, packet) => {
        void this.handlePacket(from, packet);
      },
      onPeers: (peers, offers) => {
        this._peers.set(peers);
        const hadEnrol = !!this._enrolment();
        this._offers.set(offers);
        if (hadEnrol && offers.length > 0) {
          this.connection?.relink();
        }
      },
      onUnknown: envelope => {
        void this.handleUnknownEnvelope(envelope);
      },
      onState: state => {
        this._connectionState.set(state);
      },
      onMachines: (machines, enrolling) => {
        this.machinesFromDevice(machines, enrolling);
      },
    });
    this.connection = conn;
    conn.start();
  }

  disconnect(): void {
    this.connection?.stop();
    this.connection = undefined;
    this._connectionState.set('closed');
    for (const [id, pending] of this.pendingReplies) {
      pending.reject(new Error('Control connection stopped'));
      this.pendingReplies.delete(id);
    }
  }

  async startEnrolment(origin: string, browserName: string): Promise<ActiveEnrolment | null> {
    const api = this.plane.control;
    if (!api) return null;
    this._busy.set(true);
    this._error.set(null);
    try {
      this.deviceEnrolling = false;
      this.codeChanged();
      const created = await api.createEnrolment({ origin, name: browserName });
      this._enrolment.set(created);
      this.connection?.relink();
      this.connection?.askPeers();
      return created;
    } catch (error) {
      this._error.set(error);
      return null;
    } finally {
      this._busy.set(false);
    }
  }

  /**
   * The five words for the code the Meshrooms app on the other computer shows. A wrong code shows no words (the
   * store's error says why); the words themselves are only right for that app's code, so a page can't guess them.
   */
  async showWords(code: string): Promise<string | null> {
    const api = this.plane.control, enrolment = this._enrolment();
    if (!api || !enrolment) return null;
    // Words shown for an earlier code must never stay up while this one is worked out.
    this.codeChanged();
    const attempt = this.wordsAttempt;
    this._error.set(null);
    try {
      const words = await api.enrolmentWords(enrolment, code);
      // The code was edited (or the enrolment changed) meanwhile: these words are for a code no longer typed.
      if (attempt !== this.wordsAttempt || this._enrolment() !== enrolment) return null;
      this._words.set(words);
      return words;
    } catch (error) {
      if (attempt !== this.wordsAttempt || this._enrolment() !== enrolment) return null;
      this._error.set(error);
      return null;
    }
  }

  /** The person edited the code: the words shown for the last one go at once, and any answer still on its way is dropped. */
  codeChanged(): void {
    this.wordsAttempt++;
    this._words.set(null);
  }

  cancelEnrolment(): void {
    this._enrolment.set(null);
    this.codeChanged();
    void this.plane.control?.device?.cancelEnrolment().catch(() => undefined);
    this.connection?.relink();
  }

  async removeMachine(deviceId: string): Promise<void> {
    const device = this.plane.control?.device;
    if (device) await device.remove(deviceId);
    else await this.storage.removeMachine(deviceId);
    this.keys.delete(deviceId);
    this._machines.update(list => list.filter(m => m.device !== deviceId));
    this.connection?.relink();
  }

  /**
   * The desktop app's page: the person device enrolled a machine, dropped one, or its enrolment ended. A machine new to
   * this page is asked what it is at once, as after an enrolment made here.
   */
  private machinesFromDevice(machines: readonly ControlMachine[], enrolling: boolean): void {
    const before = new Set(this._machines().map(m => m.device));
    const same = machines.length === before.size && machines.every(m => before.has(m.device));
    if (!same) this._machines.set(machines);
    const added = machines.filter(m => !before.has(m.device));
    // Ended there: a machine came of it, or the device said it was enrolling and no longer is. An answer from just
    // before the enrolment began says nothing about it.
    if (enrolling) this.deviceEnrolling = true;
    else if (this._enrolment() && (added.length > 0 || this.deviceEnrolling)) this._enrolment.set(null);
    if (!this._enrolment()) this.deviceEnrolling = false;
    for (const machine of added) void this.fetchHello(machine.device).catch(() => undefined);
  }

  async fetchHello(machineDevice: string): Promise<MachineHello | null> {
    const reply = await this.sendRequest(machineDevice, { op: 'hello' });
    if (!reply.ok || !reply.machine || !reply.harnesses || !reply.policy) {
      return null;
    }
    const hello: MachineHello = {
      ok: true,
      machine: reply.machine,
      harnesses: reply.harnesses,
      capabilities: reply.capabilities ?? [],
      policy: reply.policy,
      trusted: !!reply.trusted,
    };
    this._hellos.update(prev => ({ ...prev, [machineDevice]: hello }));
    return hello;
  }

  async fetchSessions(machineDevice: string, harness: HarnessId): Promise<SessionListing | null> {
    const reply = await this.sendRequest(machineDevice, { op: 'sessions', harness });
    if (!reply.ok) return null;
    const listing: SessionListing = {
      harness,
      sessionsAvailable: !!reply.sessionsAvailable,
      truncated: !!reply.truncated,
      sessions: reply.sessions ?? [],
    };
    const key = `${machineDevice}:${harness}`;
    this._sessions.update(prev => ({ ...prev, [key]: listing }));
    return listing;
  }

  async fetchHermesAgents(machineDevice: string): Promise<readonly HermesRemoteAgent[] | null> {
    const reply = await this.sendRequest(machineDevice, { op: 'hermes-agents' });
    const agents = reply.agents;
    if (!reply.ok || !agents) return null;
    this._hermesAgents.update(prev => ({ ...prev, [machineDevice]: agents }));
    return agents;
  }

  async requestHermesBind(
    machineDevice: string,
    req: HermesBindRequest
  ): Promise<{ readonly approvalId: string; readonly agents: readonly HermesRemoteAgent[] } | null> {
    const reply = await this.sendRequest(machineDevice, {
      op: 'hermes-bind',
      roomId: req.roomId,
      identityId: req.identityId,
      mode: req.mode,
      ...(req.mode === 'existing' && req.sessionId ? { sessionId: req.sessionId } : {}),
    });
    if (!reply.ok) return null;
    const existing = Object.prototype.hasOwnProperty.call(this._hermesAgents(), machineDevice)
      ? this._hermesAgents()[machineDevice]
      : [];
    const agents: readonly HermesRemoteAgent[] = reply.agents ?? existing;
    this._hermesAgents.update(prev => ({ ...prev, [machineDevice]: agents }));
    return { approvalId: reply.approvalId ?? '', agents };
  }

  async controlHermesAgent(
    machineDevice: string,
    req: HermesControlRequest
  ): Promise<{ readonly mention: HermesMentionCheck | null; readonly agents: readonly HermesRemoteAgent[] } | null> {
    const reply = await this.sendRequest(machineDevice, {
      op: 'hermes-control',
      roomId: req.roomId,
      identityId: req.identityId,
      action: req.action,
    });
    if (!reply.ok) return null;
    const existing = Object.prototype.hasOwnProperty.call(this._hermesAgents(), machineDevice)
      ? this._hermesAgents()[machineDevice]
      : [];
    const agents: readonly HermesRemoteAgent[] = reply.agents ?? existing;
    this._hermesAgents.update(prev => ({ ...prev, [machineDevice]: agents }));
    return { mention: reply.mention ?? null, agents };
  }

  async loadSessionTurns(
    machineDevice: string,
    harness: HarnessId,
    sessionId: string
  ): Promise<readonly RemoteTurnRecord[]> {
    const key = turnSessionKey(machineDevice, harness, sessionId);
    const list = await this.storage.listTurns(machineDevice, harness, sessionId);
    this._turns.update(prev => ({ ...prev, [key]: list }));
    return list;
  }

  async sendPrompt(
    machineDevice: string,
    harness: HarnessId,
    sessionId: string,
    text: string
  ): Promise<RemoteTurnRecord | null> {
    const reqId = crypto.randomUUID();
    const at = Date.now();
    this.activePrompts.set(reqId, {
      machineDevice,
      harness,
      sessionId,
      prompt: text,
      at,
    });
    try {
      const reply = await this.sendRequest(machineDevice, {
        op: 'prompt',
        harness,
        sessionId,
        text,
      }, reqId, at);
      if (reply.turnId) {
        const list = await this.storage.listTurns(machineDevice, harness, sessionId);
        return list.find(t => t.turnId === reply.turnId) ?? null;
      }
      return null;
    } catch (error) {
      this.activePrompts.delete(reqId);
      this._error.set(error);
      throw error;
    }
  }

  async cancelTurn(machineDevice: string, turnId: string): Promise<boolean> {
    const reply = await this.sendRequest(machineDevice, { op: 'cancel', turnId });
    return !!reply.cancelled;
  }

  private async sendRequest(
    machineDevice: string,
    body: Record<string, unknown>,
    id = crypto.randomUUID(),
    at = Date.now()
  ): Promise<ReplyEnvelope> {
    if (!this.connection) {
      throw new Error('Control connection is not active');
    }
    const packet = {
      v: 1,
      t: 'request',
      id,
      at,
      expiresAt: at + CONTROL_REQUEST_TTL_MS,
      ...body,
    };
    const replyPromise = new Promise<ReplyEnvelope>((resolve, reject) => {
      this.pendingReplies.set(id, { resolve, reject });
    });
    try {
      await this.connection.send(machineDevice, packet);
    } catch (error) {
      this.pendingReplies.delete(id);
      throw error;
    }
    return replyPromise;
  }

  private async handleUnknownEnvelope(envelope: RelayEnvelope): Promise<void> {
    const enrolment = this._enrolment();
    const api = this.plane.control;
    if (!enrolment || !api) return;
    if (Date.now() > enrolment.expiresAt) {
      this._enrolment.set(null);
      return;
    }
    try {
      const machine = await api.openEnrolled(envelope, enrolment.secret);
      const record: EnrolledMachineRecord = {
        ...machine,
        enrolledAt: Date.now(),
      };
      await this.storage.saveMachine(record);
      this.keys.set(record.device, record);
      this._machines.update(list => [
        ...list.filter(m => m.device !== record.device),
        record,
      ]);
      this._enrolment.set(null);
      this.connection?.relink();
      void this.fetchHello(record.device).catch(() => undefined);
    } catch {
      // Ignore unrelated or invalid unknown frames during enrolment.
    }
  }

  private async handlePacket(_from: string, raw: unknown): Promise<void> {
    if (!raw || typeof raw !== 'object') return;
    const packet = raw as Partial<ReplyEnvelope>;
    if (packet.t !== 'reply' || typeof packet.id !== 'string') return;
    const reply = packet as ReplyEnvelope;

    const promptCtx = this.activePrompts.get(reply.id);
    if (promptCtx && reply.turnId && reply.state) {
      const sessionKey = turnSessionKey(
        promptCtx.machineDevice,
        promptCtx.harness,
        reply.sessionId ?? promptCtx.sessionId
      );
      if (reply.state === 'running') {
        const record: RemoteTurnRecord = {
          turnId: reply.turnId,
          requestId: reply.id,
          sessionKey,
          machineDevice: promptCtx.machineDevice,
          harness: promptCtx.harness,
          sessionId: promptCtx.sessionId,
          prompt: promptCtx.prompt,
          status: 'running',
          at: promptCtx.at,
          updatedAt: Date.now(),
        };
        await this.storage.saveTurn(record);
        await this.loadSessionTurns(promptCtx.machineDevice, promptCtx.harness, promptCtx.sessionId);
        const pending = this.pendingReplies.get(reply.id);
        if (pending) {
          this.pendingReplies.delete(reply.id);
          pending.resolve(reply);
        }
        return;
      }

      this.activePrompts.delete(reply.id);
      await this.storage.updateTurn(reply.turnId, {
        status: reply.state,
        ...(reply.reply !== undefined ? { reply: reply.reply } : {}),
        ...(reply.truncated !== undefined ? { truncated: reply.truncated } : {}),
        ...(reply.code !== undefined ? { errorCode: reply.code } : {}),
        ...(reply.message !== undefined ? { errorMessage: reply.message } : {}),
        updatedAt: Date.now(),
      });
      await this.loadSessionTurns(promptCtx.machineDevice, promptCtx.harness, promptCtx.sessionId);
      const pending = this.pendingReplies.get(reply.id);
      if (pending) {
        this.pendingReplies.delete(reply.id);
        pending.resolve(reply);
      }
      return;
    }

    // A turn's result with nobody waiting for it: the page was loaded again while the turn ran, and the desktop app's
    // person device kept the reply. The turn this page stored is finished by its id.
    if (!promptCtx && reply.turnId && (reply.state === 'done' || reply.state === 'failed')) {
      const updated = await this.storage.updateTurn(reply.turnId, {
        status: reply.state,
        ...(reply.reply !== undefined ? { reply: reply.reply } : {}),
        ...(reply.truncated !== undefined ? { truncated: reply.truncated } : {}),
        ...(reply.code !== undefined ? { errorCode: reply.code } : {}),
        ...(reply.message !== undefined ? { errorMessage: reply.message } : {}),
        updatedAt: Date.now(),
      }).catch(() => undefined);
      if (updated?.requestId === reply.id) {
        await this.loadSessionTurns(updated.machineDevice, updated.harness, updated.sessionId);
      }
      return;
    }

    const pending = this.pendingReplies.get(reply.id);
    if (pending) {
      this.pendingReplies.delete(reply.id);
      if (reply.ok === false) {
        pending.reject(
          Object.assign(new Error(reply.message || 'Control request failed'), {
            code: reply.code,
          })
        );
      } else {
        pending.resolve(reply);
      }
    }
  }
}
