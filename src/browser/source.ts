/**
 * Where a room's data comes from, so the same screens (BrowserRooms) serve two kinds of page:
 *
 * - BrowserSource, the hosted site: this browser is a device of its own. It signs its commands, polls the room service,
 *   holds peer connections (BrowserPeers), keeps history in IndexedDB and shares rooms between tabs (background.ts).
 * - LocalSource (local-source.ts), the page the desktop app serves on 127.0.0.1: a thin client of the machine's person
 *   device, which the daemon runs. It reads and changes rooms through the local API; the device signs and connects.
 *
 * The interface is what the screens need, in the shapes they already use (RoomStatus, SavedMessage, task, decision and
 * reaction operations, FileView), so neither page draws anything differently.
 */
import type { Task } from '../collab';
import type { AgentAppListing } from './agent-app-listing';
import type { TaskBody, TaskChange } from './board';
import { BrowserApi, UPGRADE_REQUIRED, type ApiError } from './client';
import type { Decision, DecisionBody, DecisionDraft, VoteBody } from './decisions';
import { domainError, type DomainErrorCode } from './errors';
import type { ActivityRecord } from './activity';
import type { AttachmentRef } from './files';
import { BrowserPeers, type DirectView, type FileView, type SavedMessage, type SendThreadOptions } from './peers';
import { clearPersistedVfsRoomMarker, createBrowserVfsSession, type RoomSessionVfs } from './vfs-browser';
import type { RoomSessionCanvas } from './canvas-browser';
import type { DirectOffer, DirectSink } from './direct';
import type { SinkPlace } from './direct-sinks';
import type { ReactionChip, ReactionEmoji } from './reactions';
import type { RetractBody } from './retractions';
import type { AgentRole, RoleLease, RoleOptIn } from './roles';
import type { CurationTargetKind, CurationUndoScope, TopicCurationState } from './topic-curation';
import type { AuditRoomInput, AuditVfsCommitInput } from './audit-trail';
import type {
  OperatorAuditEntry,
  OperatorRequestRecord,
  OperatorRequestSnapshot,
  OperatorResponsePacket,
} from './operator-requests';
import { identity, persistStorage, read, readArray, sign, write } from './storage';
import type { AttentionDigest } from './attention';
import type { DigestPublisher } from './attention-digest';
import { BACKGROUND_POLL_MS, BackgroundRooms, withDigests, announceRooms, announceVisibility, claimRoom, forgetRoom, holdConnection, onRoomsChanged, recordOpened, type RecentRoom } from './background';
import { clearWaiting, onCountsChanged, publishCount, publishedCounts, readPosition, saveReadPosition, type ReadPosition, type UnreadCount } from './unread';
import { ROOM_CLOSED, type Command, type JoinRequest, type RoomStatus } from './protocol';

/**
 * Without status pushed over the relay socket, an open room polls status this often once admitted and connected: inside
 * the service's 25 s presence window. While pushes arrive, it polls nothing.
 */
export const FALLBACK_POLL_MS = 10_000;

/** What an open room tells the screen, as it changes. Nothing is called once the room is disposed. */
export type RoomEvents = {
  /** The room's actions are available (the connection is held, its history loaded). */
  ready(session: RoomSession): void;
  status(next: RoomStatus): void;
  messages(messages: SavedMessage[], connected: string[], added?: SavedMessage): void;
  network(problem: string, signInRequired?: boolean, error?: ApiError): void;
  board(tasks: Task[], ops: TaskBody[]): void;
  files(view: Record<string, FileView>): void;
  activity(records: Record<string, ActivityRecord>): void;
  decisions(ops: (DecisionBody | VoteBody)[]): void;
  reactions(chips: ReactionChip[]): void;
  retractions?(ops: RetractBody[]): void;
  topicCuration?(state: TopicCurationState): void;
  operatorRequests?(snapshot: OperatorRequestSnapshot): void;
  /** How far this person has read the room, once its history is loaded. */
  position(position: ReadPosition): void;
  /** The host closed the room, or the service removed it. */
  closed(reason: string): void;
  /** The person's list of rooms changed (a closed room left it). */
  recent(rooms: RecentRoom[]): void;
  /** Another tab of this browser took the room over. */
  lost(): void;
};
/** What the person can do in an open room. */
export interface RoomSession {
  send(
    text: string,
    replyTo?: string,
    files?: { ref: AttachmentRef; bytes: Uint8Array }[],
    thread?: SendThreadOptions,
    direct?: { offer: DirectOffer; manifest: Uint8Array; source: Blob }[]
  ): Promise<void>;
  react(messageId: string, emoji: ReactionEmoji): Promise<void>;
  /** Delete one of this person's messages for everyone. */
  retract(messageId: string): Promise<void>;
  changeTask(change: TaskChange, current?: Task, removed?: boolean): Promise<void>;
  openDecision(draft: DecisionDraft): Promise<unknown>;
  reviseDecision(decision: Decision, change: { addOption?: string; close?: boolean; withdraw?: boolean }): Promise<void>;
  vote(decision: Decision, optionId: string | readonly string[] | null, comment?: string): Promise<void>;
  roleOptIn(role: AgentRole, memberId: string, optedIn: boolean): Promise<RoleOptIn>;
  roleLease(role: AgentRole, opts?: { release?: boolean }): Promise<RoleLease | null>;
  assignTopic(targetKind: CurationTargetKind, targetId: string, topicTag: string | null, reason?: string): Promise<void>;
  mergeTopic(sourceTopic: string, targetTopic: string, reason?: string): Promise<void>;
  undoTopic(scope: CurationUndoScope, key: string, reason?: string): Promise<void>;
  /** Whether a file of the room was let go here because newer ones filled its storage. */
  evicted(sha: string): boolean;
  /** How this device reaches each other device right now (device id to path), where the session connects peers itself. */
  paths?(): Promise<Record<string, 'direct' | 'turn' | 'relay'>>;
  /** Direct files (docs/flows/direct-files.md), where this page connects to peers itself; absent on the local page. */
  direct?: {
    on(listener: () => void): () => void;
    state(manifest: string): DirectView;
    download(offer: DirectOffer, sink: DirectSink, place: SinkPlace): void;
    pause(manifest: string, paused: boolean): void;
    /** Stops a download and forgets it; where it was written, once that file is let go of. */
    cancel(manifest: string): Promise<SinkPlace | undefined>;
    share(offer: DirectOffer, manifest: Uint8Array, source: Blob): Promise<void>;
    stop(manifest: string): void;
    file(manifest: string): Promise<Blob> | undefined;
    /** Sharing or downloading: closing the page would stop it. */
    busy(): boolean;
  };
  /** Ask peers for an attachment on demand (non-images, or images past the per-sender auto-fetch budget). */
  requestFile(sha: string): void;
  /** The person has read up to this message. */
  markRead(messageId: string): Promise<void>;
  /** The open room's badge, for this person's other tabs. */
  publishCount(count: UnreadCount | undefined): void;
  /** Older messages, when the room holds more than it handed out at first; false once there are none. */
  loadOlder(): Promise<boolean>;
  /** Whether older messages can be loaded. */
  hasOlder(): boolean;
  /** Optional Room VFS engine handle for this room session (present in browser rooms). */
  readonly vfs?: RoomSessionVfs;
  /** Lazy P2P Canvas loader for browser rooms (loads 0 canvas bytes until Canvas opens or a peer initiates Canvas). */
  readonly canvas?: () => Promise<RoomSessionCanvas>;
  /** Locally held signed records for the lazy-loaded Layer 1 E2EE audit trail. */
  auditSnapshot?(): Promise<AuditRoomInput>;
  /** Operator-only private requests & responses for this room (never shared with other members). */
  operatorRequests?(): OperatorRequestSnapshot;
  onOperatorRequests?(listener: (snapshot: OperatorRequestSnapshot) => void): () => void;
  respondOperatorRequest?(requestId: string, response: { optionId: string | null; note?: string }): Promise<OperatorResponsePacket>;
  clearOperatorRequestHistory?(): Promise<void>;
  /** Local private operator-only audit log for this room (never uploaded or shared). */
  operatorAuditLog?(): OperatorAuditEntry[];
  exportOperatorAuditJsonl?(): string;
  /** Signs a canonical value with this device's ECDSA P-256 key (for signed JSONL audit export footers). */
  signAudit?(value: unknown): Promise<string>;
  stop(): void;
}
/**
 * The person's agents on this computer (the local page only, server/local-agents.ts): harnesses found here, agent
 * identities, putting them into rooms and binding them to sessions. Every string in these shapes comes from the machine
 * (titles, folder labels, names, errors) and is shown as plain text only.
 */
export type HarnessId = 'claude' | 'codex' | 'hermes' | 'agy' | 'exec';
export type HarnessScan = { harness: HarnessId; label: string; detected: boolean; version?: string; sessionsAvailable: boolean; reason?: string; enabled?: boolean; codexDelivery?: 'desktop' | 'headless' };
export type HarnessSession = { id: string; title: string | null; folder: string | null; lastActiveAt: string | null; lastActiveLabel?: string | null };
export type SessionListing = { harness: HarnessId; sessionsAvailable: boolean; reason?: string; truncated: boolean; sessions: HarnessSession[] };
export type AgentBinding = {
  delivery?: 'desktop' | 'headless';
  wakes: 'unbound' | 'on' | 'off' | 'paused' | 'halted'; kind?: 'new' | 'existing'; state?: 'starting' | 'bound' | 'failed';
  reason?: 'bootstrap-failed' | 'bind-refused' | 'not-finished'; session?: string | null; error?: string; offReason?: string;
  /** Wakes are on and the watcher listens (it has its listen cursor); until then a mention could pass unnoticed. */
  listening?: boolean;
};
export type AgentRoom = { roomId: string; title: string | null; memberId: string | null; state: 'connected' | 'waiting' | 'closed' | 'removed'; runner: 'alive' | 'down'; binding: AgentBinding };
export type LocalAgent = { id: string; name: string; harness: HarnessId; label: string; model: string | null; custom: boolean; createdAt: string; rooms: AgentRoom[] };
export interface LocalAgents {
  apps?(): Promise<AgentAppListing>;
  deliveries?(): Promise<AgentAppListing['deliveries']>;
  configureApp?(harness: HarnessId, preference: { enabled: boolean; codexDelivery?: 'desktop' | 'headless' }): Promise<void>;
  resolveDelivery?(id: string, action: 'received' | 'retry'): Promise<void>;
  list(): Promise<{ agents: LocalAgent[]; approvalsWaiting: number }>;
  harnesses(): Promise<HarnessScan[]>;
  sessions(harness: HarnessId): Promise<SessionListing>;
  create(input: { name: string; harness: HarnessId; model?: string }): Promise<LocalAgent>;
  remove(identityId: string): Promise<void>;
  /** Puts an identity into a room: it joins at once, or waits for the host (a guest's agent, when the room asks). */
  putIntoRoom(roomId: string, identityId: string): Promise<{ state: 'connected' | 'waiting' }>;
  /**
   * 'new': a new session, bound at once or started in the background (`starting`, then GET /agents says how it went).
   * A listed session's id: never bound from the page, only filed for the person to approve in the app (`pending`).
   */
  bind(roomId: string, member: string, session: string): Promise<{ state: 'bound' | 'starting' } | { approval: 'pending' }>;
  unbind(roomId: string, member: string): Promise<{ wakes: string }>;
}
/** The room service actions the screens send, besides what a RoomSession does. */
export type RoomAction = Extract<Command['action'], 'create' | 'request' | 'cancel' | 'status' | 'decide' | 'link' | 'remove' | 'agent-invite' | 'settings' | 'profile' | 'rename' | 'repositories' | 'role-opt-in' | 'role-lease' | 'transfer-host' | 'close' | 'pair-offer' | 'pair-redeem' | 'pair-cancel'>;
export type MessageNotificationLevel = 'mentions' | 'all' | 'off';
/** Message notifications for this person's room on this computer, available from the desktop app's local page only. */
export interface RoomNotifications {
  read(roomId: string): Promise<MessageNotificationLevel>;
  save(roomId: string, level: MessageNotificationLevel): Promise<MessageNotificationLevel>;
}
export interface RoomSource {
  /** The page the desktop app serves: the person device does the work. */
  readonly isLocal: boolean;
  /** The footer's note on where this page runs. */
  readonly label: string;
  /** The person's agents on this computer: only the local page has them; the hosted site connects agents by link. */
  readonly agents?: LocalAgents;
  readonly notifications?: RoomNotifications;
  /** This device, the person's rooms and the name they last used. */
  start(): Promise<{ deviceId: string; recent: RecentRoom[]; name: string }>;
  /** What the room service says about itself: whether creating a room needs an invite, the agents' bridge version, and (the local page) which room service new rooms are made on. */
  health(): Promise<{ inviteRequired?: boolean; currentAgentVersion?: string; roomService?: string; accountSignIn?: boolean }>;
  /** Signing in with the BentoKit Account: only the hosted site has it, and only when health reports `accountSignIn`. */
  readonly account?: AccountSource;
  /** A room's title (and newcomer-history disclosure), or why it is gone. */
  room(roomId: string): Promise<{ title: string; historyForNewcomers?: boolean } | { closed: string }>;
  /** Opens a room: the events follow until `dispose`. `done` settles when the room stops (closed, lost or disposed). */
  open(roomId: string, deviceId: string, events: RoomEvents): { done: Promise<void>; dispose(): void };
  /** A room service action, signed by this device (or by the person device, for the local page). */
  command(action: RoomAction, roomId: string, payload?: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** Drops a closed room from the person's list. */
  forget(roomId: string): Promise<RecentRoom[]>;
  /** Unread counts of the person's rooms, as known now. */
  counts(deviceId: string): Record<string, UnreadCount>;
  /** Follows counts and the room list, and keeps the person's other rooms connected, while a page is open. */
  watch(deviceId: string, openRoom: string, on: { counts(counts: Record<string, UnreadCount>): void; recent(rooms: RecentRoom[]): void; digests?(digests: Record<string, AttentionDigest>): void }): () => void;
  /** This page stops holding a room (it closes or moves on). */
  leave(deviceId: string, roomId: string): void;
  /** Where the room lives: its links (invites, agent links) are on this origin. */
  roomOrigin(roomId: string): string;
  /** A member's picture: its URL now, or undefined while it loads (then `loaded` is called). */
  avatar(roomId: string, memberId: string, hash: string, loaded: () => void): string | undefined;
  /** This page's own small settings (the name last used, a dismissed banner). */
  readPref<T>(key: string): Promise<T | undefined>;
  writePref(key: string, value: unknown): Promise<void>;
}

/** BentoKit Account sign-in for this device (docs/flows/bentokit-account.md). */
export interface AccountSource {
  /** Starts a sign-in: the identity service address to send this page to. */
  login(): Promise<string>;
  /** Finishes the sign-in this device started, with what the identity service sent back. */
  complete(state: string, code: string): Promise<{ linked: boolean; recovered: boolean; email?: string; name?: string }>;
  status(): Promise<{ linked: boolean }>;
  /** Forgets the link here; the identity service session is the person's own. */
  signOut(): Promise<void>;
}

const closedError = (e: unknown) => (e as ApiError).status === 410 && (e as ApiError).code === ROOM_CLOSED;
const upgradeError = (e: unknown) => (e as ApiError).status === 426 || (e as ApiError).code === UPGRADE_REQUIRED;
const isRecentRoom = (v: unknown): v is RecentRoom =>
  !!v && typeof v === 'object' && typeof (v as RecentRoom).id === 'string' && typeof (v as RecentRoom).title === 'string';
const isString = (v: unknown): v is string => typeof v === 'string';

/** The hosted site: this browser is the device. Its behaviour is the browser rooms' as they were, moved here. */
export class BrowserSource implements RoomSource {
  readonly isLocal = false;
  readonly label = 'Browser preview';
  /**
   * `pollMs`: how often status is polled while waiting to be admitted or setting up a peer connection, without pushed
   * status. `fallbackPollMs`: otherwise, without pushed status. With it, nothing is polled.
   */
  constructor(private api = new BrowserApi(), private pollMs = 1500, private backoffBaseMs = 15_000, private fallbackPollMs = FALLBACK_POLL_MS) {}
  readonly account: AccountSource = {
    login: async () => {
      const answer = await this.api.account('account-login');
      if (typeof answer.url !== 'string') throw domainError('room-service-unexpected-response', 'The room service returned an unexpected response.');
      return answer.url;
    },
    complete: async (state, code) => {
      const answer = await this.api.account('account-complete', { state, code });
      return {
        linked: answer.linked === true, recovered: answer.recovered === true,
        ...(typeof answer.email === 'string' ? { email: answer.email } : {}), ...(typeof answer.name === 'string' ? { name: answer.name } : {}),
      };
    },
    status: async () => ({ linked: (await this.api.account('account-status')).linked === true }),
    signOut: async () => { await this.api.account('account-unlink'); },
  };
  async start() {
    const device = await identity();
    const rooms = await readArray<RecentRoom>('recent-rooms', isRecentRoom);
    const profile = await read<string>('display-name', isString) || '';
    return { deviceId: device.id, recent: rooms, name: profile };
  }
  async health() {
    const response = await fetch('/api/lobby/health', { signal: AbortSignal.timeout(10_000) });
    const health = await response.json().catch(() => ({})) as { inviteRequired?: unknown; currentAgentVersion?: unknown; accountSignIn?: unknown };
    const admission = health?.inviteRequired === true ? await this.api.command('creation-status', crypto.randomUUID()) as unknown as { admitted?: boolean } : undefined;
    return { ...(health?.inviteRequired === true && !admission?.admitted ? { inviteRequired: true } : {}), ...(typeof health?.currentAgentVersion === 'string' ? { currentAgentVersion: health.currentAgentVersion } : {}),
      ...(health?.accountSignIn === true ? { accountSignIn: true } : {}) };
  }
  async room(roomId: string) {
    const response = await fetch(`/api/lobby/rooms/${roomId}`, { signal: AbortSignal.timeout(10_000) });
    const info = await response.json().catch(() => ({})) as { title?: unknown; historyForNewcomers?: unknown; error?: string; code?: unknown };
    if (response.status === 410 && info.code === ROOM_CLOSED) return { closed: info.error as string };
    if (!response.ok) {
      const fallback = response.status === 429
        ? 'Too many requests. Try again shortly.'
        : response.status === 426
          ? 'This Meshrooms client is out of date. Reload to upgrade.'
          : 'Room unavailable.';
      const code = typeof info.code === 'string'
        ? info.code
        : response.status === 426
          ? UPGRADE_REQUIRED
          : response.status === 429
            ? ('rate-limited' satisfies DomainErrorCode)
            : ('room-unavailable' satisfies DomainErrorCode);
      throw Object.assign(new Error(info.error || fallback), { status: response.status, code });
    }
    if (typeof info.title !== 'string') throw domainError('room-unavailable', 'Room unavailable.');
    return { title: info.title, ...(typeof info.historyForNewcomers === 'boolean' ? { historyForNewcomers: info.historyForNewcomers } : {}) };
  }
  /** Each open room's loop, woken when the person acts in that room. */
  private readonly refreshes = new Map<string, () => void>();
  /** Live `BrowserPeers` engines by roomId so cross-room operator request surfaces can subscribe and respond. */
  private readonly openPeers = new Map<string, BrowserPeers>();
  private readonly operatorRequestListeners = new Set<(snapshot: OperatorRequestSnapshot) => void>();

  private notifyOperatorRequests() {
    if (this.operatorRequestListeners.size === 0) return;
    const snap = this.operatorRequests();
    for (const listener of [...this.operatorRequestListeners]) {
      try { listener(snap); } catch { /* Listener errors must not break room loops. */ }
    }
  }

  /** Current operator-only private requests (for `roomId`, or aggregated across all open rooms). */
  operatorRequests(roomId?: string): OperatorRequestSnapshot {
    if (roomId) {
      return this.openPeers.get(roomId)?.operatorRequests() ?? { pending: [], history: [] };
    }
    const pending: OperatorRequestRecord[] = [];
    const history: OperatorRequestRecord[] = [];
    for (const peers of this.openPeers.values()) {
      const snap = peers.operatorRequests();
      pending.push(...snap.pending);
      history.push(...snap.history);
    }
    pending.sort((a, b) => {
      const ra = a.request.risk === 'high' ? 0 : 1;
      const rb = b.request.risk === 'high' ? 0 : 1;
      if (ra !== rb) return ra - rb;
      if (a.request.at !== b.request.at) return b.request.at - a.request.at;
      return a.request.requestId.localeCompare(b.request.requestId);
    });
    history.sort((a, b) => {
      const ra = a.resolution?.at ?? a.receivedAt;
      const rb = b.resolution?.at ?? b.receivedAt;
      if (ra !== rb) return rb - ra;
      return a.request.requestId.localeCompare(b.request.requestId);
    });
    return { pending, history };
  }

  /** Subscribes to operator request changes across all open rooms; returns an unsubscribe function. */
  onOperatorRequests(listener: (snapshot: OperatorRequestSnapshot) => void): () => void {
    this.operatorRequestListeners.add(listener);
    return () => { this.operatorRequestListeners.delete(listener); };
  }

  /** Sends a signed operator-only response for `requestId` in `roomId`. */
  async respondOperatorRequest(
    roomId: string,
    requestId: string,
    response: { optionId: string | null; note?: string },
  ): Promise<OperatorResponsePacket> {
    const peers = this.openPeers.get(roomId);
    if (!peers) throw domainError('operator-request-not-joined', 'Open the room before responding to an operator request.');
    return peers.respondOperatorRequest(requestId, response);
  }

  /** Clears settled operator-request history for `roomId`, or across all open rooms when omitted. */
  async clearOperatorRequestHistory(roomId?: string): Promise<void> {
    if (roomId) {
      await this.openPeers.get(roomId)?.clearOperatorRequestHistory();
      return;
    }
    for (const peers of this.openPeers.values()) {
      await peers.clearOperatorRequestHistory();
    }
  }

  /** Local private operator-only audit log entries (for `roomId`, or across all open rooms). */
  operatorAuditLog(roomId?: string): OperatorAuditEntry[] {
    if (roomId) {
      return this.openPeers.get(roomId)?.operatorAuditLog() ?? [];
    }
    const entries: OperatorAuditEntry[] = [];
    for (const peers of this.openPeers.values()) {
      entries.push(...peers.operatorAuditLog());
    }
    entries.sort((a, b) => (b.resolvedAt ?? b.receivedAt) - (a.resolvedAt ?? a.receivedAt));
    return entries;
  }

  /** Exports the local private operator-only audit log as JSONL (never shared or uploaded). */
  exportOperatorAuditJsonl(roomId?: string): string {
    const entries = this.operatorAuditLog(roomId);
    return entries.map(e => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : '');
  }
  async command(action: RoomAction, roomId: string, payload: Record<string, unknown> = {}) {
    const answer = await this.api.command(action, roomId, payload) as unknown as Record<string, unknown>;
    // What the person just did shows at once (an admitted request leaves the list), not at the next push or poll.
    if (action !== 'status') this.refreshes.get(roomId)?.();
    return answer;
  }
  forget(roomId: string) {
    clearPersistedVfsRoomMarker(roomId);
    try { localStorage.removeItem(`meshrooms:canvas-active:${roomId}`); } catch { /* Ignore. */ }
    return forgetRoom(roomId);
  }
  counts(deviceId: string) { return publishedCounts(deviceId); }
  /** Digests are not followed here: the page's data plane watches them itself (attention-digest.ts watchDigests). */
  watch(deviceId: string, openRoom: string, on: { counts(counts: Record<string, UnreadCount>): void; recent(rooms: RecentRoom[]): void }) {
    const refresh = () => on.counts(publishedCounts(deviceId));
    refresh();
    const stopCounts = onCountsChanged(refresh);
    const stopRooms = onRoomsChanged(() => void readArray<RecentRoom>('recent-rooms', isRecentRoom).then(rooms => on.recent(rooms)).catch(() => {}));
    const stopBeats = announceVisibility();
    const background = new BackgroundRooms(deviceId, openRoom);
    return () => { stopCounts(); stopRooms(); stopBeats(); background.dispose(); };
  }
  leave(deviceId: string, roomId: string) { clearWaiting(deviceId, roomId); }
  roomOrigin() { return location.origin; }
  avatar(roomId: string, memberId: string, hash: string) { return `/api/lobby/rooms/${roomId}/avatars/${memberId}?h=${hash}`; }
  readPref<T>(key: string) { return read<T>(key); }
  async writePref(key: string, value: unknown) { await write(key, value); }

  open(urlRoom: string, deviceId: string, events: RoomEvents) {
    let disposed = false, timer: ReturnType<typeof setTimeout> | undefined, wake: (() => void) | undefined, backoff = 0;
    let engine: BrowserPeers | undefined, lastRequest: JoinRequest | undefined;
    const api = this.api, abort = new AbortController();
    const wakeNow = () => { clearTimeout(timer); timer = undefined; const resolve = wake; wake = undefined; resolve?.(); };
    const onVisible = () => { if (typeof document !== 'undefined' && document.visibilityState === 'visible' && backoff === 0) wakeNow(); };
    const onOnline = () => { if (backoff === 0) wakeNow(); };
    const refresh = () => { if (backoff === 0) wakeNow(); };
    this.refreshes.set(urlRoom, refresh);
    const removeListeners = () => {
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
      if (typeof removeEventListener === 'function') removeEventListener('online', onOnline);
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
    if (typeof addEventListener === 'function') addEventListener('online', onOnline);
    const done = (async () => {
      try {
      await navigator.locks.request(`meshrooms-room:${urlRoom}`, { ifAvailable: true }, async lock => {
        if (!lock) throw domainError('room-open-in-other-tab', 'This room is already open in another tab of this browser. Close that tab, then retry here.');
        if (disposed) return;
        // The leader tab may hold this room in the background: it hands the connection over first.
        await holdConnection(urlRoom, async () => {
        if (disposed) return;
        const session = crypto.randomUUID(); let cursor = 0, epoch = '', recorded = false, recordedTitle: string | undefined;
        let latest: SavedMessage[] = [];
        // What needs the person here, for the bell and the room list of their other tabs (attention-digest.ts).
        let digest: DigestPublisher | undefined, digestStatus: RoomStatus | undefined;
        const touch = () => { digest?.touch(); };
        engine = new BrowserPeers(api, urlRoom, deviceId, session, (m, c, added) => {
          latest = m;
          touch();
          if (!disposed) events.messages(m, c, added);
        }, message => { if (!disposed) events.network(message); }, (board, ops) => { touch(); if (!disposed) events.board(board, ops); }, view => { if (!disposed) events.files(view); },
        records => { if (!disposed) events.activity(records); }, ops => { touch(); if (!disposed) events.decisions(ops); },
        chips => { touch(); if (!disposed) events.reactions(chips); }, undefined,
        {
          retractionsChanged: ops => { if (!disposed) events.retractions?.(ops); },
          topicCurationChanged: state => { touch(); if (!disposed) events.topicCuration?.(state); },
          operatorRequestsChanged: snap => {
            if (!disposed) events.operatorRequests?.(snap);
            this.notifyOperatorRequests();
          },
        });
        this.openPeers.set(urlRoom, engine);
        // This tab owns the room's records now: a background owner that lost the room can no longer write them.
        const fence = await claimRoom(deviceId, urlRoom);
        engine.fenced(fence);
        const peers = engine;
        withDigests(m => { if (!disposed) digest = m.publish(deviceId, urlRoom, peers, () => digestStatus, fence); });
        const vfsSession = createBrowserVfsSession({
          roomId: urlRoom,
          broadcast: packets => peers.sendVfsPackets(packets),
          attachEngine: (vfsEngine, opts) => peers.setVfsEngine(vfsEngine, opts ? { allowBootstrapEpoch1: opts.allowBootstrapEpoch1 } : undefined),
          clearFrameHint: () => {
            peers.setVfsFrameHint(undefined);
            peers.setVfsRosterHint(undefined);
          },
        });
        // Lazy P2P Canvas loader: 0 canvas chunks/IDB/channels until the user opens Canvas or an admitted peer wakes the host.
        let canvasPromise: Promise<RoomSessionCanvas> | undefined;
        let canvasClosed = false;
        const loadCanvas = (): Promise<RoomSessionCanvas> =>
          (canvasPromise ??= import('./canvas-browser').then(mod => {
            const inst = mod.createBrowserCanvasSession({ roomId: urlRoom, peers, vfs: vfsSession });
            if (canvasClosed) void inst.close();
            return inst;
          }));
        const closeCanvas = (): Promise<void> => {
          canvasClosed = true;
          peers.setCanvasFrameHint(undefined);
          peers.setCanvasRevocationHint(undefined);
          return canvasPromise ? canvasPromise.then(c => c.close()).catch(() => {}) : Promise.resolve();
        };
        const hasCanvasActive = () => {
          try {
            return localStorage.getItem(`meshrooms:canvas-active:${urlRoom}`) === '1';
          } catch {
            return false;
          }
        };
        const wakeCanvasIfActive = async (options?: { readonly skipInitialSync?: boolean }) => {
          if (!hasCanvasActive()) return;
          try {
            const c = await loadCanvas();
            await c.activateFromPeer(options);
          } catch { /* Ignore transient wake errors. */ }
        };
        peers.setVfsFrameHint(() => { void vfsSession.activate({ reason: 'frame' }); });
        peers.setVfsRosterHint(() => {
          void vfsSession.activate({ reason: 'revocation-check' });
          void wakeCanvasIfActive({ skipInitialSync: true });
        });
        peers.setCanvasRevocationHint(() => wakeCanvasIfActive({ skipInitialSync: true }));
        peers.setCanvasFrameHint(probeOnly => {
          if (probeOnly) return hasCanvasActive();
          void loadCanvas().then(c => c.activateFromPeer()).catch(() => {});
          return true;
        });
        events.ready({
          send: (text, replyTo, files, thread, direct) => peers.send(text, replyTo, files, thread, direct),
          react: (messageId, emoji) => peers.react(messageId, emoji),
          retract: messageId => peers.retract(messageId),
          changeTask: (change, current, removed) => peers.changeTask(change, current, removed),
          openDecision: draft => peers.openDecision(draft),
          reviseDecision: (decision, change) => peers.reviseDecision(decision, change),
          vote: (decision, optionId, comment) => peers.vote(decision, optionId, comment),
          roleOptIn: async (role, memberId, optedIn) => (await this.command('role-opt-in', urlRoom, { role, memberId, optedIn }) as { roleOptIn: RoleOptIn }).roleOptIn,
          roleLease: async (role, opts) => (await this.command('role-lease', urlRoom, { role, ...(opts?.release ? { release: true } : {}) }) as { roleLease?: RoleLease | null }).roleLease ?? null,
          assignTopic: (targetKind, targetId, topicTag, reason) => peers.assignTopic(targetKind, targetId, topicTag, reason),
          mergeTopic: (sourceTopic, targetTopic, reason) => peers.mergeTopic(sourceTopic, targetTopic, reason),
          undoTopic: (scope, key, reason) => peers.undoTopic(scope, key, reason),
          evicted: sha => peers.evicted(sha),
          paths: () => peers.paths(),
          direct: {
            on: listener => peers.onDirect(listener), state: manifest => peers.directState(manifest),
            download: (offer, sink, place) => peers.directDownload(offer, sink, place), pause: (manifest, paused) => peers.directPause(manifest, paused),
            cancel: manifest => peers.directCancel(manifest), share: (offer, manifest, source) => peers.directShare(offer, manifest, source),
            stop: manifest => peers.directStop(manifest), file: manifest => peers.directFile(manifest), busy: () => peers.directBusy(),
          },
          requestFile: sha => peers.requestFile(sha),
          markRead: messageId => saveReadPosition(deviceId, urlRoom, messageId, fence),
          publishCount: count => publishCount(deviceId, urlRoom, count),
          // A browser holds its whole history: there is never an older page to load.
          loadOlder: async () => false,
          hasOlder: () => false,
          vfs: vfsSession,
          canvas: loadCanvas,
          auditSnapshot: async () => {
            const base = peers.auditSnapshot();
            if (vfsSession.state().status !== 'ready') return base;
            try {
              const docs = await vfsSession.list({ includeDeleted: true });
              const vfsCommits: AuditVfsCommitInput[] = [];
              let vfsHistoryTruncated = false;
              for (const doc of docs) {
                const entries = await vfsSession.history(doc.nodeId, { limit: 200 });
                if (entries.length >= 200) vfsHistoryTruncated = true;
                for (const entry of entries) {
                  vfsCommits.push({ ...entry, path: entry.path ?? doc.path, verifiedByEngine: true });
                }
              }
              return vfsCommits.length
                ? { ...base, vfsCommits, ...(vfsHistoryTruncated ? { vfsHistoryTruncated: true } : {}) }
                : base;
            } catch {
              return base;
            }
          },
          signAudit: value => sign(value),
          operatorRequests: () => peers.operatorRequests(),
          onOperatorRequests: listener => peers.onOperatorRequests(listener),
          respondOperatorRequest: (requestId, response) => peers.respondOperatorRequest(requestId, response),
          clearOperatorRequestHistory: () => peers.clearOperatorRequestHistory(),
          operatorAuditLog: () => peers.operatorAuditLog(),
          exportOperatorAuditJsonl: () => peers.exportOperatorAuditJsonl(),
          stop: () => { digest?.stop(); void closeCanvas(); void vfsSession.close(); peers.stop(); },
        });
        await engine.load();
        const stored = await readPosition(deviceId, urlRoom, latest.map(m => m.packet.body), fence);
        if (!disposed) events.position(stored);
        let upgradeFailure: ApiError | undefined;
        // A write that found another tab's claim stops the engine; then this tab stops polling and connecting too.
        // pushable: the service offers the relay socket, which pushes status. A service without it has no other way,
        // so the room polls at the rate it always had.
        let watching = false, pushable = false;
        while (!disposed && !engine.isStopped()) {
          try {
            // Pushed over the relay socket while it lasts; polled only without it (see FALLBACK_POLL_MS).
            const pushed = engine.statusLive() ? engine.takePushedStatus() : undefined;
            let next = pushed ?? await api.command('status', urlRoom, { session, cursor, epoch }, abort.signal);
            if (disposed) break;
            backoff = 0;
            // A push may still carry signals handled before its ack reached the service: each is applied once.
            if (next.epoch === epoch && next.signals?.length) next = { ...next, signals: next.signals.filter(s => s.seq > cursor) };
            if (next.epoch !== epoch) cursor = 0;
            epoch = next.epoch;
            if (!next.memberId && !next.request && lastRequest) {
              const prior = lastRequest;
              if (prior.state === 'expired' || prior.state === 'declined') next.request = prior;
              else if (prior.state === 'pending' && prior.expiresAt <= Date.now()) next.request = { ...prior, state: 'expired', code: undefined };
            }
            lastRequest = next.request;
            if (next.memberId && (!recorded || next.title !== recordedTitle)) {
              const firstRecord = !recorded;
              const updated = await navigator.locks.request('meshrooms-recent', async () => {
                const all = await readArray<RecentRoom>('recent-rooms', isRecentRoom);
                // Opening a room keeps its place in the list (only its title refreshes); a newly joined room goes first.
                const existing = all.find(r => r.id === urlRoom);
                if (existing && existing.title === next.title) return null;
                const nextRecent = (existing ? all.map(r => r.id === urlRoom ? { ...r, title: next.title } : r) : [{ id: urlRoom, title: next.title }, ...all]).slice(0, 64);
                await write('recent-rooms', nextRecent);
                return nextRecent;
              });
              if (firstRecord) {
                await recordOpened(urlRoom); // The background keeps the most recently opened rooms.
                recorded = true;
                persistStorage(); // This browser now holds a room key; ask it not to evict site storage.
              }
              recordedTitle = next.title;
              if (updated) {
                announceRooms();
                if (!disposed) events.recent(updated);
              }
              if (disposed) break;
            }
            digestStatus = next;
            digest?.status(next);
            events.status(next);
            await engine.update(next);
            if (next.memberId && !disposed) {
              vfsSession.setAdmittedParams({
                memberId: next.memberId,
                isHost: next.ownerId === next.memberId,
                relayEnabled: Boolean(next.relayUrl || next.roster),
              });
            }
            for (const signal of next.signals || []) cursor = Math.max(cursor, signal.seq);
            pushable = !!next.relayUrl;
            if (next.memberId && !watching) { watching = true; engine.watchStatus({ session, epoch, cursor }, () => wakeNow()); }
            else engine.ackStatus(cursor, epoch);
          } catch (e) {
            if (disposed || abort.signal.aborted) break;
            // The host closed the room, or the service removed it: stop polling and say so, instead of retrying forever.
            if (closedError(e)) {
              engine.stop(); publishCount(deviceId, urlRoom, undefined);
              digest?.stop(); // Its digest goes with the leader's next pass (background.ts).
              clearPersistedVfsRoomMarker(urlRoom);
              if (!disposed) { events.closed((e as Error).message); void forgetRoom(urlRoom).then(rooms => { if (!disposed) events.recent(rooms); }); }
              break;
            }
            // OPS-6: coordinator requires a newer client protocol; stop polling immediately instead of spin-retrying.
            if (upgradeError(e)) {
              const err = e as ApiError;
              const message = err.message || 'This Meshrooms client is out of date. Reload to upgrade.';
              upgradeFailure = Object.assign(new Error(message), { status: 426, code: UPGRADE_REQUIRED });
              engine.stop();
              if (!disposed) events.network(upgradeFailure.message, false, upgradeFailure);
              break;
            }
            // Over the service's rate limit: back off exponentially (honoring Retry-After when present), matching BackgroundRoom.
            if ((e as ApiError).status === 429) {
              const exp = backoff ? backoff * 2 : this.backoffBaseMs;
              const retryAfterMs = (e as ApiError).retryAfterMs ?? 0;
              backoff = Math.min(Math.max(60_000, this.backoffBaseMs), Math.max(exp, retryAfterMs));
            }
            if (!disposed) events.network((e as Error).message, false, e as ApiError);
          }
          // With pushes, wait for the next one (the service pushes at least every 10 s); without, poll slowly when
          // hidden or after pushable fallback, and at the fast rate only while waiting to be admitted or connecting.
          const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
          const waitMs = engine.statusLive()
            ? engine.statusLiveRemainingMs()
            : !watching || engine.connecting()
              ? this.pollMs
              : pushable
                ? Math.max(this.pollMs, this.fallbackPollMs)
                : hidden
                  ? Math.max(this.pollMs, BACKGROUND_POLL_MS)
                  : this.pollMs;
          if (!disposed && !(engine.statusLive() && engine.hasPushedStatus()))
            await new Promise<void>(resolve => { wake = resolve; timer = setTimeout(() => { timer = undefined; wake = undefined; resolve(); }, waitMs + backoff); });
        }
        if (engine.lostRoom() && !disposed) events.lost();
        digest?.stop();
        // Every write finishes before the connection is handed back to the background.
        await closeCanvas();
        await vfsSession.close();
        await engine.close();
        if (this.openPeers.get(urlRoom) === engine) {
          this.openPeers.delete(urlRoom);
          this.notifyOperatorRequests();
        }
        if (upgradeFailure) throw upgradeFailure;
        });
      });
      } finally {
        if (engine && this.openPeers.get(urlRoom) === engine) {
          this.openPeers.delete(urlRoom);
          this.notifyOperatorRequests();
        }
        removeListeners();
      }
    })();
    return { done, dispose: () => { disposed = true; abort.abort(); engine?.stop(); wakeNow(); removeListeners(); if (this.refreshes.get(urlRoom) === refresh) this.refreshes.delete(urlRoom); } };
  }
}
