/**
 * Remote control, the controller's side in the daemon (docs/flows/remote-control.md): the other computers this person
 * device controls, as a browser controls them from the hosted site. The desktop app's own page can't hold a control
 * socket (it reaches only this daemon, and a device has one socket on a service), so the daemon is the controller and
 * the page drives it through the local API (local-api.ts, /api/local/control).
 *
 * It shares the machine's socket (control-socket.ts MachineControl), which tells the two roles apart by the domain a
 * frame names: this device's own domain carries its controllers' requests, a machine's domain that machine's replies.
 *
 * - **Machines:** machines.json in the person folder (0600): the keys each machine gave when it was enrolled, what it
 *   calls itself, and the service it was enrolled on. Only public keys; the page gets none of them.
 * - **Enrolment:** enrol() makes the `meshrooms://control` link with this device's keys and a fresh secret. The person
 *   opens the link on the other computer, whose app shows a code; typed here, words() gives the five words bound to the
 *   link and that code, which the person types there. Meanwhile this device links the machines offered to it, and keeps
 *   the one whose `enrolled` answer carries an HMAC under the secret (openEnrolled). One enrolment at a time,
 *   ENROL_WAIT_MS at most; the secret lives in memory only.
 * - **Requests:** the page makes them (hello, sessions, prompt, cancel) and send() seals each to its machine. Replies are
 *   kept here, oldest dropped first, until the page reads them (events()): a turn may answer many minutes later, with
 *   no page open.
 * - **The switch:** remote control on this computer (remote-control.ts readRemoteSwitch) covers this side too. While it
 *   is off nothing is enrolled or sent (409, `control-disabled`), no connection is asked for, and an enrolment under way
 *   ends; the machines stay listed, and can be removed.
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CONTROL_MAX_MESSAGE_BYTES, controlCode, controlLink, controlWords, openEnrolled, type ControlKeys, type ControlPeer, type ControlSelf, type ControlState, type EnrolledMachine,
} from '../src/browser/control-client';
import { newSecret } from '../src/browser/pairing';
import type { RelayEnvelope } from '../src/browser/relay-crypto';
import { replaceFile } from './browser-agent';
import { plainText } from './detectors/harnesses';

export const MACHINES_FILE = 'machines.json';
/** With the controllers (at most 32), every link fits the service's 64. */
export const MAX_MACHINES = 32;
export const ENROL_WAIT_MS = 15 * 60_000;
/** Replies kept for the page: this many, this many bytes, this long. */
export const MAX_KEPT_PACKETS = 256, MAX_KEPT_BYTES = 8 * 1024 * 1024, KEPT_MS = 60 * 60_000;
/** What the page may send: the requests a controller makes, nothing a machine says. */
export const CONTROLLER_OPS = ['hello', 'sessions', 'prompt', 'cancel', 'hermes-agents', 'hermes-bind', 'hermes-control'] as const;
const MAX_LINKS = 64, MAX_WAIT_MS = 30_000;

const HEX64 = /^[a-f0-9]{64}$/, BASE64_88 = /^[A-Za-z0-9+/]{86}[A-Za-z0-9+/=]{2}$/, UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const httpError = (status: number, message: string, code?: string) => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
const SWITCHED_OFF = "Remote control is off on this computer. Turn it on in the Meshrooms app's Remote control window first.";

/** A computer this device controls: its keys as its `enrolled` answer gave them, and the service it was enrolled on. */
export type ControlledMachine = EnrolledMachine & { origin: string; enrolledAt: number };
/** What the page sees of one: never a key. */
export type MachineView = Pick<ControlledMachine, 'device' | 'name' | 'platform' | 'enrolledAt'>;

function cleanOrigin(value: unknown) {
  if (typeof value !== 'string' || value.length > 256) return undefined;
  try {
    const url = new URL(value), local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    return url.origin === value && (url.protocol === 'https:' || (url.protocol === 'http:' && local)) ? value : undefined;
  } catch { return undefined; }
}
/** A stored machine read back: every field present and well formed (its keys were checked when it was enrolled). */
function storedMachine(value: unknown): ControlledMachine | undefined {
  const m = value as Partial<ControlledMachine> | null;
  if (!m || typeof m !== 'object' || typeof m.device !== 'string' || !HEX64.test(m.device) || typeof m.sign !== 'string' || !BASE64_88.test(m.sign)
    || typeof m.enc !== 'string' || !BASE64_88.test(m.enc) || typeof m.encSig !== 'string' || !BASE64_88.test(m.encSig)
    || typeof m.encVersion !== 'number' || !Number.isSafeInteger(m.encVersion) || m.encVersion < 1
    || typeof m.enrolledAt !== 'number' || !Number.isSafeInteger(m.enrolledAt) || typeof m.name !== 'string' || typeof m.platform !== 'string') return undefined;
  const origin = cleanOrigin(m.origin);
  return origin ? { device: m.device, sign: m.sign, enc: m.enc, encVersion: m.encVersion, encSig: m.encSig, name: plainText(m.name, 60) ?? '',
    platform: plainText(m.platform, 32) ?? '', origin, enrolledAt: m.enrolledAt } : undefined;
}
/** The machines this device controls. A file that can't be read, or an entry that isn't well formed, names none. */
export function readMachines(home: string): ControlledMachine[] {
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(join(home, MACHINES_FILE), 'utf8')); } catch { return []; }
  const list = (parsed as { machines?: unknown } | null)?.machines;
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  return list.map(storedMachine).filter((m): m is ControlledMachine => !!m && !seen.has(m.device) && !!seen.add(m.device)).slice(0, MAX_MACHINES);
}
function writeMachines(home: string, machines: ControlledMachine[]) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  replaceFile(join(home, MACHINES_FILE), JSON.stringify({ version: 1, machines }, null, 2));
}

/** What the controller's side needs of the socket it shares with the machine's (MachineControl gives it). */
export type ControllerTransport = {
  /** This device's keys, or an error that says why there are none (409). */
  identity(): Promise<{ self: ControlSelf; enc: string; encSig: string }>;
  /** Seals `packet` to a machine, in that machine's domain. */
  send(origin: string, to: string, packet: unknown, keys: ControlKeys): Promise<void>;
  /** The links or the services changed: connections are opened, closed and relinked to match. */
  sync(): Promise<void>;
  askPeers(origin: string): void;
};
type Enrolment = { origin: string; secret: Uint8Array; expiresAt: number; offered: string[]; fields: { origin: string; name: string; device: string; sign: string } };
type Kept = { seq: number; at: number; bytes: number; from: string; packet: unknown };
export type ControlEvents = { cursor: string; reset?: true; view: ReturnType<RemoteMachines['view']>; packets: { from: string; packet: unknown }[] };

export class RemoteMachines {
  private machines: ControlledMachine[];
  private enrolment?: Enrolment;
  private readonly connections = new Map<string, { state: ControlState; peers: ControlPeer[]; offers: string[] }>();
  /** This daemon's run: a cursor from another one reads everything again. */
  private readonly epoch = randomBytes(6).toString('hex');
  private readonly kept: Kept[] = [];
  private keptBytes = 0;
  private seq = 0;
  /** Counts every change to what view() shows, so a waiting page hears of it. */
  private version = 0;
  private readonly waiters = new Set<() => void>();
  private enrolTimer?: ReturnType<typeof setTimeout>;
  private serviceProblem?: string;

  constructor(private readonly options: {
    home: string; transport: ControllerTransport; log: (line: string) => void;
    /** The service a new machine is enrolled on: the one this person's rooms are made on. */
    service: () => string; now?: () => number;
    /** Whether remote control is on on this computer (remote-control.ts remoteEnabled). */
    enabled: () => boolean;
  }) { this.machines = readMachines(options.home); }
  /** Refused while remote control is off on this computer. */
  private on() { if (!this.options.enabled()) throw httpError(409, SWITCHED_OFF, 'control-disabled'); }
  private service() {
    try {
      const origin = this.options.service();
      this.serviceProblem = undefined;
      return origin;
    } catch (error) {
      const reason = plainText(error instanceof Error ? error.message : String(error), 200) ?? 'invalid origin';
      if (reason !== this.serviceProblem) {
        this.serviceProblem = reason;
        this.options.log(`control: room service is invalid: ${reason}`);
      }
      return '';
    }
  }
  private now() { return (this.options.now ?? Date.now)(); }
  private changed() { this.version++; for (const wake of [...this.waiters]) wake(); }

  // --- What the shared socket asks (MachineControl) -------------------------------------------------------------

  /** The services this side needs a connection to: its machines', and the one it is enrolling on. None while it is off. */
  origins() {
    this.machines = readMachines(this.options.home);
    if (!this.options.enabled()) { this.endEnrolment(); return []; }
    return [...new Set([...this.machines.map(m => m.origin), ...(this.live() ? [this.enrolment!.origin] : [])])];
  }
  /** The devices it links on `origin`: its machines there, and while it enrols the machines offered to it. */
  links(origin: string) {
    const enrolling = this.live()?.origin === origin ? this.enrolment!.offered : [];
    return [...new Set([...this.machines.filter(m => m.origin === origin).map(m => m.device), ...enrolling])].slice(0, MAX_LINKS);
  }
  keysOf(device: string, origin: string): ControlKeys | undefined {
    const m = this.machines.find(x => x.device === device && x.origin === origin);
    return m && { device: m.device, sign: m.sign, enc: m.enc, encVersion: m.encVersion };
  }
  /** A packet from a machine: kept for the page, which knows what it asked. Only replies, and only from a machine still on the list. */
  reply(origin: string, from: string, packet: unknown) {
    const p = packet as { v?: unknown; t?: unknown; id?: unknown } | null;
    if (!p || typeof p !== 'object' || p.v !== 1 || p.t !== 'reply' || typeof p.id !== 'string' || !UUID.test(p.id) || !this.keysOf(from, origin)) return;
    const now = this.now(), bytes = JSON.stringify(packet).length;
    this.kept.push({ seq: ++this.seq, at: now, bytes, from, packet });
    this.keptBytes += bytes;
    while (this.kept.length > MAX_KEPT_PACKETS || this.keptBytes > MAX_KEPT_BYTES || (this.kept[0] && now - this.kept[0].at > KEPT_MS)) this.keptBytes -= this.kept.shift()!.bytes;
    this.changed();
  }
  /** A frame from a device it doesn't know as a machine: while it enrols, maybe the machine's answer. */
  unknown(origin: string, envelope: RelayEnvelope) {
    const enrolment = this.live();
    if (!enrolment || enrolment.origin !== origin) return;
    void (async () => {
      const { self } = await this.options.transport.identity();
      // Its own copy: the enrolment may end (and wipe its secret) while this opens.
      const secret = Uint8Array.from(enrolment.secret);
      let machine: EnrolledMachine;
      try { machine = await openEnrolled(envelope, self, secret); } finally { secret.fill(0); }
      if (this.enrolment !== enrolment) return;
      const others = readMachines(this.options.home).filter(m => m.device !== machine.device);
      if (others.length >= MAX_MACHINES) { this.options.log(`control: not kept: this device controls ${MAX_MACHINES} machines already`); return; }
      writeMachines(this.options.home, [...others, { ...machine, origin, enrolledAt: this.now() }]);
      this.endEnrolment();
      this.options.log('control: a machine was enrolled');
      await this.options.transport.sync();
      // Anything else (another device's frame, a wrong secret) is not an answer to this enrolment: it stays open.
    })().catch(() => {});
  }
  peersChanged(origin: string, peers: ControlPeer[], offers: string[]) {
    const entry = this.connection(origin);
    entry.peers = peers; entry.offers = offers;
    const enrolment = this.live();
    if (enrolment?.origin === origin && offers.some(o => !enrolment.offered.includes(o))) {
      enrolment.offered = [...new Set([...offers, ...enrolment.offered])].filter(d => HEX64.test(d)).slice(0, 16);
      void this.options.transport.sync();
    }
    this.changed();
  }
  stateChanged(origin: string, state: ControlState) {
    const entry = this.connection(origin);
    if (entry.state === state) return;
    entry.state = state;
    if (state !== 'ready') { entry.peers = entry.peers.map(p => ({ ...p, online: false })); entry.offers = []; }
    this.changed();
  }
  /** Remote control was turned off: an enrolment under way ends (its secret wiped). */
  switchedOff() { this.endEnrolment(); }
  /** `origin` has no connection any more. */
  closed(origin: string) { if (this.connections.delete(origin)) this.changed(); }
  stop() { this.endEnrolment(); for (const wake of [...this.waiters]) wake(); }

  private connection(origin: string) {
    let entry = this.connections.get(origin);
    if (!entry) this.connections.set(origin, entry = { state: 'connecting', peers: [], offers: [] });
    return entry;
  }
  /** The enrolment, while it hasn't run out. */
  private live() {
    if (this.enrolment && this.enrolment.expiresAt <= this.now()) this.endEnrolment();
    return this.enrolment;
  }
  private endEnrolment() {
    if (!this.enrolment) return;
    this.enrolment.secret.fill(0);
    this.enrolment = undefined;
    clearTimeout(this.enrolTimer);
    this.changed();
  }

  // --- What the page asks (local-api.ts) --------------------------------------------------------------------------

  /** The page's picture: the service, the connection to it, the machines and which are online, and the offers while it enrols. */
  view() {
    const service = this.service(), enrolment = this.live();
    const machines = readMachines(this.options.home);
    const known = new Set(machines.map(m => m.device));
    const peers = [...this.connections.values()].flatMap(c => c.peers).filter(p => known.has(p.device));
    // One state for the page: every service it needs is ready, or none is asked for and none is needed.
    const needed = [...new Set([...machines.map(m => m.origin), ...(enrolment ? [enrolment.origin] : [])])];
    const states = needed.map(origin => this.connections.get(origin)?.state ?? 'connecting');
    const state: ControlState = !needed.length ? 'closed' : states.every(s => s === 'ready') ? 'ready' : states.some(s => s !== 'closed') ? 'connecting' : 'closed';
    return {
      enabled: this.options.enabled(), origin: service, state, peers,
      machines: machines.map(({ device, name, platform, enrolledAt }): MachineView => ({ device, name, platform, enrolledAt })),
      offers: enrolment ? (this.connections.get(enrolment.origin)?.offers ?? []).filter(d => !known.has(d)) : [],
      ...(enrolment ? { enrolling: { expiresAt: enrolment.expiresAt } } : {}),
    };
  }
  /**
   * What changed since `after` (a cursor an earlier answer gave): the picture as it is now and the replies that came
   * since, waiting up to `waitMs` for either. Without a cursor, or with another run's, everything still kept.
   */
  async events(after: string | undefined, waitMs = 0): Promise<ControlEvents> {
    const [epoch, seqText, versionText] = (after ?? '').split('.');
    const known = epoch === this.epoch && /^\d+$/.test(seqText ?? '') && /^\d+$/.test(versionText ?? '') && Number(seqText) <= this.seq && Number(versionText) <= this.version;
    const seq = known ? Number(seqText) : 0;
    if (known && Number(versionText) === this.version && seq === this.seq && waitMs > 0) {
      await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); this.waiters.delete(done); resolve(); };
        const timer = setTimeout(done, Math.min(waitMs, MAX_WAIT_MS));
        this.waiters.add(done);
      });
    }
    return { cursor: `${this.epoch}.${this.seq}.${this.version}`, ...(after !== undefined && !known ? { reset: true as const } : {}), view: this.view(),
      packets: this.kept.filter(k => k.seq > seq).map(({ from, packet }) => ({ from, packet })) };
  }
  /**
   * Starts enrolling a machine: the link to open on it. The words to type there come from words(), once the person typed
   * the code that machine's app shows. An enrolment already waiting is replaced.
   */
  async enrol(input: Record<string, unknown>) {
    this.on();
    const name = plainText(input.name, 60);
    if (!name) throw httpError(400, 'Give this computer a name the other one will show.', 'control-enrol-name');
    if (readMachines(this.options.home).length >= MAX_MACHINES) throw httpError(409, `This computer controls ${MAX_MACHINES} machines already. Remove one first.`, 'control-too-many-machines');
    const identity = await this.options.transport.identity();
    const origin = cleanOrigin(this.service());
    if (!origin) throw httpError(409, "This computer's room service can't carry remote control.", 'control-no-service');
    this.endEnrolment();
    const secret = newSecret(), expiresAt = this.now() + ENROL_WAIT_MS;
    const fields = { origin, name, device: identity.self.id, sign: identity.self.publicKey, enc: identity.enc, encVersion: identity.self.encVersion, encSig: identity.encSig, secret };
    const answer = { url: controlLink(fields), origin, expiresAt };
    this.enrolment = { origin, secret, expiresAt, offered: [], fields: { origin, name, device: fields.device, sign: fields.sign } };
    this.enrolTimer = setTimeout(() => { if (this.live() === undefined) void this.options.transport.sync(); }, ENROL_WAIT_MS + 1_000);
    (this.enrolTimer as { unref?: () => void }).unref?.();
    this.changed();
    await this.options.transport.sync();
    this.options.transport.askPeers(origin);
    return answer;
  }
  /** The five words for the enrolment under way, bound to its link and to the code the other computer's app shows. */
  async words(input: Record<string, unknown>) {
    this.on();
    const enrolment = this.live();
    if (!enrolment) throw httpError(409, 'No enrolment is waiting. Start again.', 'control-no-enrolment');
    const code = controlCode(input.code);
    if (!code) throw httpError(400, 'Type the four words the Meshrooms app on the other computer shows.', 'control-enrol-code');
    const secret = Uint8Array.from(enrolment.secret);
    try { return { words: await controlWords(secret, enrolment.fields, code) }; } finally { secret.fill(0); }
  }
  async cancelEnrol() {
    const had = !!this.enrolment;
    this.endEnrolment();
    if (had) await this.options.transport.sync();
    return { cancelled: had };
  }
  /** Sends one of the page's requests to a machine on the list. */
  async send(input: Record<string, unknown>) {
    this.on();
    const { to, packet } = input as { to?: unknown; packet?: { v?: unknown; t?: unknown; id?: unknown; op?: unknown } | null };
    const machine = typeof to === 'string' ? readMachines(this.options.home).find(m => m.device === to) : undefined;
    if (!machine) throw httpError(404, 'This computer does not control that machine.', 'control-unknown-recipient');
    if (!packet || typeof packet !== 'object' || Array.isArray(packet) || packet.v !== 1 || packet.t !== 'request' || typeof packet.id !== 'string' || !UUID.test(packet.id)
      || !CONTROLLER_OPS.includes(packet.op as typeof CONTROLLER_OPS[number])) throw httpError(400, `Send a request: ${CONTROLLER_OPS.join(', ')}.`, 'control-invalid-request');
    if (JSON.stringify(packet).length > CONTROL_MAX_MESSAGE_BYTES) throw httpError(413, 'That request is too large.', 'control-too-large');
    try { await this.options.transport.send(machine.origin, machine.device, packet, { device: machine.device, sign: machine.sign, enc: machine.enc, encVersion: machine.encVersion }); }
    catch (error) {
      // The client's own reasons (offline, no answer, refused) pass on with their codes, for the page to word.
      const code = (error as { code?: unknown }).code;
      throw httpError(502, plainText(error instanceof Error ? error.message : String(error), 200) ?? 'The request could not be sent.', typeof code === 'string' ? code : 'control-send-failed');
    }
    return { ok: true };
  }
  /** Stops controlling a machine. The machine keeps this device on its own list until it is removed there. */
  async remove(device: string) {
    const list = readMachines(this.options.home), kept = list.filter(m => m.device !== device);
    if (kept.length === list.length) return { removed: false };
    writeMachines(this.options.home, kept);
    this.changed();
    await this.options.transport.sync();
    return { removed: true };
  }
}
