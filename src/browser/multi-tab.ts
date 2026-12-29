/**
 * Multi-tab leader/follower coordination for browser rooms (`src/browser/multi-tab.ts`).
 *
 * Allows opening the same room in 2+ browser tabs over a single relay/WebRTC connection:
 * - Leader tab: holds the per-room Web Lock (`meshrooms-room:<roomId>`), runs `BrowserPeers`,
 *   owns signing keys, per-device `seq`/`cvseq`, and performs all IndexedDB writes.
 * - Follower tabs: read initial history/position/blobs from IndexedDB (read-only), receive
 *   live snapshots and updates over same-origin `BroadcastChannel('meshrooms-room:<roomId>')`,
 *   and forward mutations as RPCs tagged with stable `requestId`s.
 * - Failover: followers queue on the per-room Web Lock (aborted on dispose/close). When the
 *   leader tab closes or crashes, the next queued follower immediately acquires the lock,
 *   loads persisted history and RPC dedupe state, reconnects, broadcasts `leader-ready`, and
 *   remaining followers retry any in-flight RPCs with their original `requestId`.
 *
 * Invariants:
 * - Exactly one writer per device per room; followers never write IndexedDB or open sockets.
 * - BroadcastChannel payloads stay same-origin and never carry raw keys or signing material.
 * - Idempotent RPCs are deduplicated by `requestId` (bounded LRU + TTL, persisted by leader).
 */
import type { Task } from '../collab';
import type { ActivityRecord } from './activity';
import type { AuditRoomInput } from './audit-trail';
import { roomLock, type RecentRoom } from './background';
import type { TaskBody } from './board';
import type {
  CanvasBatchOpLike,
  CanvasLivePortMessageLike,
  CanvasSessionStatus,
  CanvasSnapshotLike,
  CanvasSummaryLike,
  RoomSessionCanvas,
} from './canvas-browser';
import type { ApiError } from './client';
import type { DecisionBody, VoteBody } from './decisions';
import type { DirectView, FileView, SavedMessage } from './peers';
import type {
  OperatorAuditEntry,
  OperatorRequestSnapshot,
  OperatorResponsePacket,
} from './operator-requests';
import type { NewcomerMode, RoomStatus } from './protocol';
import type { MemberBinding } from './roster-trust';
import type { ReactionChip } from './reactions';
import type { RetractBody } from './retractions';
import type { RoomAction, RoomEvents, RoomSession } from './source';
import { read, readArray, write, type Fence } from './storage';
import type { TopicCurationState } from './topic-curation';
import { loadReadPosition, type ReadPosition } from './unread';
import type {
  VfsChangeEvent,
  VfsDiffResult,
  VfsDocSummary,
  VfsHistoryEntry,
  VfsReadDocResult,
  VfsRevisionAttribution,
} from './vfs/engine';
import type { RoomSessionVfs, VfsRemoved, VfsReverted, VfsRoomState, VfsSaved } from './vfs-browser';

export const ROOM_CHANNEL_PREFIX = 'meshrooms-room:';
export const roomChannelName = (roomId: string): string => `${ROOM_CHANNEL_PREFIX}${roomId}`;
export const RPC_DEDUPE_MAX = 256;
export const RPC_DEDUPE_TTL_MS = 10 * 60_000;
export const RECONNECTING_MESSAGE = 'Reconnecting…';
export const DEFAULT_RPC_TIMEOUT_MS = 20_000;
export const DEFAULT_HELLO_RETRY_MS = 250;
export const DEFAULT_PING_AFTER_MS = 1_000;
export const DEFAULT_PING_TIMEOUT_MS = 600;

const rpcDedupeKey = (deviceId: string, roomId: string): string => `rpc-dedupe:${deviceId}:${roomId}`;
const messagesKey = (deviceId: string, roomId: string): string => `messages:${deviceId}:${roomId}`;
const fileKey = (deviceId: string, roomId: string, sha: string): string => `file:${deviceId}:${roomId}:${sha}`;

export function canUseMultiTab(): boolean {
  return (
    typeof BroadcastChannel === 'function'
    && typeof navigator !== 'undefined'
    && typeof navigator.locks?.request === 'function'
  );
}

/**
 * The leader's status as a follower tab shows it: a room link the leader's page load opened (trust.hostChanged
 * `hasFreshHostLink`) is not one opened in this tab, and a follower takes no new host (createSwitchableSession).
 */
export function followerStatus(status: RoomStatus): RoomStatus {
  const changed = status.trust?.hostChanged;
  if (!changed?.hasFreshHostLink) return status;
  return { ...status, trust: { ...status.trust!, hostChanged: { ...changed, hasFreshHostLink: false } } };
}

/** Structural error payload safe for BroadcastChannel & IndexedDB cloning. */
export type SerializedError = {
  message: string;
  name?: string;
  code?: string;
  status?: number;
  retryAfterMs?: number;
};

export function serializeError(err: unknown): SerializedError {
  if (err && typeof err === 'object') {
    const rec = err as { message?: unknown; name?: unknown; code?: unknown; status?: unknown; retryAfterMs?: unknown };
    return {
      message: typeof rec.message === 'string' ? rec.message : String(err),
      ...(typeof rec.name === 'string' && rec.name !== 'Error' ? { name: rec.name } : {}),
      ...(typeof rec.code === 'string' ? { code: rec.code } : {}),
      ...(typeof rec.status === 'number' ? { status: rec.status } : {}),
      ...(typeof rec.retryAfterMs === 'number' ? { retryAfterMs: rec.retryAfterMs } : {}),
    };
  }
  return { message: String(err) };
}

export function deserializeError(ser: SerializedError): ApiError {
  const err = new Error(ser.message) as ApiError;
  if (ser.name) err.name = ser.name;
  if (ser.code !== undefined) err.code = ser.code;
  if (ser.status !== undefined) err.status = ser.status;
  if (ser.retryAfterMs !== undefined) err.retryAfterMs = ser.retryAfterMs;
  return err;
}

const FORBIDDEN_KEY_FIELDS = new Set([
  'privateKey',
  'encKeys',
  'encPrivateKey',
  'deviceSealKey',
  'signingKey',
  'roomKey',
  'secretKey',
]);

/**
 * Runtime invariant check: BroadcastChannel messages must never carry CryptoKeys or raw key material.
 * Walks plain objects/arrays/maps with a visited set to prevent cycles.
 */
export function assertNoRawKeys(value: unknown, seen = new Set<unknown>()): void {
  if (!value || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (typeof CryptoKey !== 'undefined' && value instanceof CryptoKey) {
    throw new Error('Forbidden CryptoKey on BroadcastChannel payload');
  }
  if (value instanceof Uint8Array || value instanceof ArrayBuffer || (typeof Blob !== 'undefined' && value instanceof Blob)) {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) assertNoRawKeys(item, seen);
    return;
  }
  if (value instanceof Map) {
    for (const [k, v] of value) {
      assertNoRawKeys(k, seen);
      assertNoRawKeys(v, seen);
    }
    return;
  }
  if (value instanceof Set) {
    for (const item of value) assertNoRawKeys(item, seen);
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEY_FIELDS.has(k)) {
      throw new Error(`Forbidden key field "${k}" on BroadcastChannel payload`);
    }
    assertNoRawKeys(v, seen);
  }
}

export type DedupeRecord = {
  at: number;
  ok: boolean;
  result?: unknown;
  error?: SerializedError;
};

const isDedupeRecord = (v: unknown): v is DedupeRecord =>
  !!v && typeof v === 'object' && typeof (v as DedupeRecord).at === 'number' && typeof (v as DedupeRecord).ok === 'boolean';

/**
 * Bounded LRU + TTL RPC deduplication cache owned exclusively by the leader tab.
 * Persists completed entries via the leader's fenced IndexedDB write so retries across
 * leader failover never execute the same `requestId` twice.
 */
export class RpcDedupeCache {
  private readonly completed = new Map<string, DedupeRecord>();
  private readonly inFlight = new Map<string, Promise<DedupeRecord>>();

  constructor(
    private readonly maxEntries = RPC_DEDUPE_MAX,
    private readonly ttlMs = RPC_DEDUPE_TTL_MS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  get size(): number {
    return this.completed.size;
  }

  has(requestId: string): boolean {
    this.prune();
    return this.completed.has(requestId);
  }

  /** Hydrates from a persisted leader snapshot (pruning expired/overflow entries). */
  hydrate(raw: unknown): void {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const cutoff = this.now() - this.ttlMs;
    const entries = Object.entries(raw as Record<string, unknown>)
      .filter((entry): entry is [string, DedupeRecord] => isDedupeRecord(entry[1]) && entry[1].at > cutoff)
      .sort((a, b) => a[1].at - b[1].at);
    for (const [id, rec] of entries.slice(-this.maxEntries)) {
      this.completed.delete(id);
      this.completed.set(id, rec);
    }
    this.prune();
  }

  snapshot(): Record<string, DedupeRecord> {
    this.prune();
    return Object.fromEntries(this.completed);
  }

  private prune(): void {
    const cutoff = this.now() - this.ttlMs;
    for (const [id, rec] of this.completed) {
      if (rec.at <= cutoff) this.completed.delete(id);
    }
    while (this.completed.size > this.maxEntries) {
      const oldest = this.completed.keys().next().value;
      if (oldest === undefined) break;
      this.completed.delete(oldest);
    }
  }

  private record(requestId: string, entry: DedupeRecord): void {
    this.completed.delete(requestId);
    this.completed.set(requestId, entry);
    this.prune();
  }

  /**
   * Executes `work` at most once for `requestId`.
   * - If already completed within TTL, returns the cached record without calling `work`.
   * - If currently in flight, coalesces onto the same Promise.
   * - Errors where `shouldCacheError(err)` is false (e.g. leader stopping/fenced) are NOT cached,
   *   allowing clean retry on the next leader.
   */
  run(
    requestId: string,
    work: () => Promise<unknown>,
    persist?: (snap: Record<string, DedupeRecord>) => Promise<void>,
    shouldCacheError: (err: unknown) => boolean = () => true,
  ): Promise<DedupeRecord> {
    this.prune();
    const cached = this.completed.get(requestId);
    if (cached) {
      this.completed.delete(requestId);
      this.completed.set(requestId, cached);
      return Promise.resolve(cached);
    }
    const existing = this.inFlight.get(requestId);
    if (existing) return existing;

    const promise = (async (): Promise<DedupeRecord> => {
      try {
        const result = await work();
        const rec: DedupeRecord = { at: this.now(), ok: true, ...(result !== undefined ? { result } : {}) };
        this.record(requestId, rec);
        if (persist) {
          await persist(this.snapshot()).catch(() => { /* Persist best-effort; leader fence/storage reports separately. */ });
        }
        return rec;
      } catch (err) {
        const error = serializeError(err);
        const rec: DedupeRecord = { at: this.now(), ok: false, error };
        if (shouldCacheError(err)) {
          this.record(requestId, rec);
          if (persist) {
            await persist(this.snapshot()).catch(() => {});
          }
        }
        return rec;
      } finally {
        this.inFlight.delete(requestId);
      }
    })();

    this.inFlight.set(requestId, promise);
    return promise;
  }
}

type BroadcastFileMeta = { type?: string; transfer?: FileView['transfer']; stored?: boolean };

interface RoomLiveSnapshot {
  status?: RoomStatus;
  messages?: SavedMessage[];
  connected: string[];
  board?: { tasks: Task[]; ops: TaskBody[] };
  files?: Record<string, BroadcastFileMeta>;
  evicted: string[];
  activity?: Record<string, ActivityRecord>;
  decisions?: (DecisionBody | VoteBody)[];
  reactions?: ReactionChip[];
  retractions?: RetractBody[];
  topicCuration?: TopicCurationState;
  operatorRequests?: OperatorRequestSnapshot;
  operatorAuditLog?: OperatorAuditEntry[];
  position?: ReadPosition;
  network?: { problem: string; signInRequired?: boolean; error?: SerializedError };
  vfsState?: VfsRoomState;
  canvasState?: { status: CanvasSessionStatus; unsupportedCount: number };
  canvasList?: readonly CanvasSummaryLike[];
  directStates?: Record<string, DirectView>;
}

type RoomBroadcastEvent =
  | { kind: 'status'; status: RoomStatus }
  | { kind: 'messages'; messages: SavedMessage[]; connected: string[]; added?: SavedMessage }
  | { kind: 'network'; problem: string; signInRequired?: boolean; error?: SerializedError }
  | { kind: 'board'; tasks: Task[]; ops: TaskBody[] }
  | { kind: 'files'; files: Record<string, BroadcastFileMeta>; evicted: string[] }
  | { kind: 'activity'; records: Record<string, ActivityRecord> }
  | { kind: 'decisions'; ops: (DecisionBody | VoteBody)[] }
  | { kind: 'reactions'; chips: ReactionChip[] }
  | { kind: 'retractions'; ops: RetractBody[] }
  | { kind: 'topicCuration'; state: TopicCurationState }
  | { kind: 'operatorRequests'; snapshot: OperatorRequestSnapshot; auditLog: OperatorAuditEntry[] }
  | { kind: 'position'; position: ReadPosition }
  | { kind: 'closed'; reason: string }
  | { kind: 'recent'; rooms: RecentRoom[] }
  | { kind: 'vfs-change'; event: VfsChangeEvent; state: VfsRoomState }
  | { kind: 'canvas-state'; status: CanvasSessionStatus; unsupportedCount: number }
  | { kind: 'canvas-list'; canvases: readonly CanvasSummaryLike[] }
  | { kind: 'canvas-snapshot'; canvasId: string; snapshot: CanvasSnapshotLike; canUndo: boolean; canRedo: boolean }
  | { kind: 'canvas-live'; canvasId: string; msg: CanvasLivePortMessageLike }
  | { kind: 'direct-changed'; states: Record<string, DirectView> };

type RpcMethod =
  | 'send'
  | 'react'
  | 'retract'
  | 'changeTask'
  | 'openDecision'
  | 'reviseDecision'
  | 'vote'
  | 'roleOptIn'
  | 'roleLease'
  | 'assignTopic'
  | 'mergeTopic'
  | 'undoTopic'
  | 'requestFile'
  | 'paths'
  | 'markRead'
  | 'auditSnapshot'
  | 'signAudit'
  | 'respondOperatorRequest'
  | 'clearOperatorRequestHistory'
  | 'command'
  | 'vfs.subscribe'
  | 'vfs.list'
  | 'vfs.read'
  | 'vfs.write'
  | 'vfs.history'
  | 'vfs.attributeRevision'
  | 'vfs.diff'
  | 'vfs.revert'
  | 'vfs.remove'
  | 'vfs.restore'
  | 'canvas.activate'
  | 'canvas.listCanvases'
  | 'canvas.createCanvas'
  | 'canvas.renameCanvas'
  | 'canvas.archiveCanvas'
  | 'canvas.loadCanvas'
  | 'canvas.applyBatch'
  | 'canvas.undo'
  | 'canvas.redo'
  | 'canvas.subscribe'
  | 'canvas.subscribeLive'
  | 'direct.pause'
  | 'direct.cancel'
  | 'direct.share'
  | 'direct.stop'
  | 'direct.file';

type MultiTabMessage =
  | { v: 1; from: string; t: 'hello'; wantSnapshot: true }
  | { v: 1; from: string; t: 'leader-ready'; leaderId: string }
  | { v: 1; from: string; t: 'leader-leaving'; leaderId: string }
  | { v: 1; from: string; t: 'ping'; id: string }
  | { v: 1; from: string; t: 'pong'; id: string; leaderId: string }
  | { v: 1; from: string; t: 'refresh' }
  | { v: 1; from: string; t: 'canvas-cursor'; canvasId: string; cursor: { readonly x: number; readonly y: number } }
  | { v: 1; from: string; t: 'snapshot'; to?: string; leaderId: string; state: RoomLiveSnapshot }
  | { v: 1; from: string; t: 'event'; leaderId: string; event: RoomBroadcastEvent }
  | { v: 1; from: string; t: 'rpc'; requestId: string; idempotent: boolean; method: RpcMethod; args: unknown[] }
  | { v: 1; from: string; t: 'rpc-reply'; to: string; requestId: string; ok: true; result?: unknown }
  | { v: 1; from: string; t: 'rpc-reply'; to: string; requestId: string; ok: false; error: SerializedError };

export interface OpenRoomOperatorOps {
  operatorRequests(): OperatorRequestSnapshot;
  respondOperatorRequest(requestId: string, response: { optionId: string | null; note?: string }): Promise<OperatorResponsePacket>;
  clearOperatorRequestHistory(): Promise<void>;
  operatorAuditLog(): OperatorAuditEntry[];
  /** The leader's room engine only: the device of a join request it sees, and recording an admission it certifies. */
  requestDevice?(requestId: unknown): { id: string; publicKey: string; joinProof?: string; member: MemberBinding; companion?: true; attested?: true } | undefined;
  /** The leader's room engine only: this person's member as its verified roster lists this device. */
  ownMember?(): string | undefined;
  vouch?(admission: { device: { id: string; publicKey: string; joinProof?: string }; decided?: true; bound?: true; member?: MemberBinding; workspace?: true; history?: true } | { agentLink: { name?: string; replaceMemberId?: string; key?: string }; workspace?: true; history?: true }): Promise<void>;
  confirmDevices?(devices: readonly { id: string; publicKey: string; member: MemberBinding }[]): Promise<void>;
  newAgentLinkKey?(): string;
  /** The roster host's room engine only: signs a roster with what new members can see (BrowserPeers.setNewcomers). */
  setNewcomers?(mode: NewcomerMode): Promise<void>;
  shareWorkspace?(memberId: string): Promise<void>;
  /** The leader's room engine only: atomically transfers room host ownership (signed `tv: 1` roster on rostered rooms). */
  transferHost?(memberId: string): Promise<void>;
  /** The leader's room engine only: host-only atomic update of room admins (signed `body.admins` on rostered rooms). */
  setAdmins?(adminIds: readonly string[]): Promise<void>;
  /** The leader's room engine only: whether it records no admission now, and whether it refuses one (BrowserPeers). */
  admissionsPaused?(): boolean;
  refusesAdmission?(): boolean;
  /** The leader's room engine only: a removal this device asks for, recorded before the service answers. */
  noteRemoval?(payload: Record<string, unknown>): Promise<void>;
}

export interface LeaderRunHooks {
  onClaimed?(fence: Fence): Promise<void> | void;
  onLeaderReady?(): void;
}

export interface OpenMultiTabRoomOptions {
  roomId: string;
  deviceId: string;
  events: RoomEvents;
  abort: AbortController;
  isDisposed: () => boolean;
  runLeader: (leaderEvents: RoomEvents, hooks: LeaderRunHooks) => Promise<void>;
  command: (action: RoomAction, payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  refresh: () => void;
  setFollowerCommand: (fn: ((action: RoomAction, payload: Record<string, unknown>) => Promise<Record<string, unknown>>) | undefined) => void;
  setFollowerOps: (ops: OpenRoomOperatorOps | undefined) => void;
  notifyOperatorRequests: () => void;
  setIsFollower: (active: boolean) => void;
  rpcTimeoutMs?: number;
  helloRetryMs?: number;
  pingAfterMs?: number;
  pingTimeoutMs?: number;
}

interface PendingRpc {
  requestId: string;
  idempotent: boolean;
  method: RpcMethod;
  args: unknown[];
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  pingTimer?: ReturnType<typeof setTimeout>;
  pongTimer?: ReturnType<typeof setTimeout>;
}

const isRetriableLeaderFailure = (err: unknown): boolean => {
  const code = (err as { code?: unknown })?.code;
  const name = (err as { name?: unknown })?.name;
  return code === 'storage-fenced' || name === 'FenceError' || code === 'leader-stopping';
};

const isSavedMessageLike = (v: unknown): v is SavedMessage =>
  !!v && typeof v === 'object' && !!(v as SavedMessage).packet && typeof (v as SavedMessage).packet.body?.id === 'string';

function safePost(bus: BroadcastChannel | undefined, message: MultiTabMessage): void {
  if (!bus) return;
  assertNoRawKeys(message);
  try {
    bus.postMessage(message);
  } catch {
    // Channel already closed.
  }
}

/**
 * Leader-side BroadcastChannel host: mirrors live room events to all followers and serves RPCs
 * through a leader-owned `RpcDedupeCache` persisted under the room's write fence.
 */
class MultiTabLeaderHost {
  private readonly bus: BroadcastChannel;
  private readonly dedupe = new RpcDedupeCache();
  private readonly state: RoomLiveSnapshot = { connected: [], evicted: [] };
  private readonly queuedIncoming: MultiTabMessage[] = [];
  private readonly canvasUnsubs = new Map<string, () => void>();
  private readonly canvasLiveUnsubs = new Map<string, () => void>();
  private session?: RoomSession;
  private fence?: Fence;
  private dedupeLoaded = false;
  private ready = false;
  private stopped = false;
  private closedBroadcasted = false;
  private vfsSub?: () => void;
  private directSub?: () => void;
  private canvasInst?: RoomSessionCanvas;
  private canvasStateSub?: () => void;
  private canvasUnsupportedSub?: () => void;
  private canvasListSub?: () => void;
  private canvasUnsupportedCount = 0;
  private canvasStatus: CanvasSessionStatus = 'loading';
  private directManifests = new Set<string>();
  private readonly onPageHide: () => void;

  constructor(
    private readonly roomId: string,
    private readonly deviceId: string,
    private readonly leaderId: string,
    private readonly localEvents: RoomEvents,
    private readonly runCommand: (action: RoomAction, payload: Record<string, unknown>) => Promise<Record<string, unknown>>,
    private readonly triggerRefresh: () => void,
    private readonly isDisposed: () => boolean,
    abort: AbortController,
  ) {
    this.bus = new BroadcastChannel(roomChannelName(roomId));
    this.bus.onmessage = event => {
      const msg = event.data as MultiTabMessage | undefined;
      if (!msg || typeof msg !== 'object' || msg.v !== 1 || msg.from === this.leaderId || this.stopped) return;
      this.handleMessage(msg);
    };
    this.onPageHide = () => {
      if (!this.stopped) safePost(this.bus, { v: 1, from: this.leaderId, t: 'leader-leaving', leaderId: this.leaderId });
    };
    if (typeof addEventListener === 'function') addEventListener('pagehide', this.onPageHide);
    abort.signal.addEventListener('abort', () => {
      if (!this.stopped && !this.closedBroadcasted) {
        safePost(this.bus, { v: 1, from: this.leaderId, t: 'leader-leaving', leaderId: this.leaderId });
      }
    }, { once: true });
  }

  get wasRoomClosed(): boolean {
    return this.closedBroadcasted;
  }

  async onClaimed(fence: Fence): Promise<void> {
    this.fence = fence;
    if (!this.dedupeLoaded) {
      this.dedupeLoaded = true;
      try {
        const stored = await read<unknown>(rpcDedupeKey(this.deviceId, this.roomId));
        this.dedupe.hydrate(stored);
      } catch {
        // Fresh dedupe cache if storage read fails.
      }
    }
  }

  attachSession(session: RoomSession): void {
    this.session = session;
    if (session.direct && !this.directSub) {
      this.directSub = session.direct.on(() => {
        if (!this.session?.direct || this.stopped) return;
        const states: Record<string, DirectView> = {};
        for (const manifest of this.directManifests) {
          states[manifest] = this.session.direct.state(manifest);
        }
        this.state.directStates = states;
        this.broadcastEvent({ kind: 'direct-changed', states });
      });
    }
  }

  /** Called once `engine.load()` and the first status update (or attempt) have completed. */
  markReady(pendingOwnRpcs?: PendingRpc[]): void {
    if (this.ready || this.stopped) return;
    this.ready = true;
    safePost(this.bus, { v: 1, from: this.leaderId, t: 'leader-ready', leaderId: this.leaderId });
    if (pendingOwnRpcs?.length) {
      for (const pending of pendingOwnRpcs) {
        void this.executeRpc(pending.requestId, pending.idempotent, pending.method, pending.args).then(
          rec => {
            if (rec.ok) pending.resolve(rec.result);
            else pending.reject(deserializeError(rec.error!));
          },
          err => pending.reject(err),
        );
      }
    }
    if (this.queuedIncoming.length) {
      const queued = this.queuedIncoming.splice(0, this.queuedIncoming.length);
      for (const msg of queued) this.handleMessage(msg);
    }
  }

  /** Wraps local `RoomEvents` so every leader event updates the snapshot AND broadcasts to followers. */
  wrapEvents(onReady: (session: RoomSession) => void): RoomEvents {
    return {
      ready: session => {
        this.attachSession(session);
        onReady(session);
      },
      status: next => {
        this.state.status = next;
        this.state.network = undefined;
        this.broadcastEvent({ kind: 'status', status: next });
        this.localEvents.status(next);
      },
      messages: (messages, connected, added) => {
        this.state.messages = messages;
        this.state.connected = connected;
        for (const m of messages) {
          for (const offer of m.packet.body.offers ?? []) this.directManifests.add(offer.manifest);
        }
        this.broadcastEvent({ kind: 'messages', messages, connected, ...(added ? { added } : {}) });
        this.localEvents.messages(messages, connected, added);
      },
      network: (problem, signInRequired, error) => {
        const serErr = error ? serializeError(error) : undefined;
        this.state.network = problem ? { problem, ...(signInRequired !== undefined ? { signInRequired } : {}), ...(serErr ? { error: serErr } : {}) } : undefined;
        this.broadcastEvent({ kind: 'network', problem, ...(signInRequired !== undefined ? { signInRequired } : {}), ...(serErr ? { error: serErr } : {}) });
        this.localEvents.network(problem, signInRequired, error);
      },
      board: (tasks, ops) => {
        this.state.board = { tasks, ops };
        this.broadcastEvent({ kind: 'board', tasks, ops });
        this.localEvents.board(tasks, ops);
      },
      files: view => {
        const files: Record<string, BroadcastFileMeta> = {};
        const evicted: string[] = [];
        for (const [sha, entry] of Object.entries(view)) {
          files[sha] = {
            ...(entry.type !== undefined ? { type: entry.type } : {}),
            ...(entry.transfer !== undefined ? { transfer: entry.transfer } : {}),
            ...(entry.url ? { stored: true } : {}),
          };
          if (this.session?.evicted(sha)) evicted.push(sha);
        }
        this.state.files = files;
        this.state.evicted = evicted;
        this.broadcastEvent({ kind: 'files', files, evicted });
        this.localEvents.files(view);
      },
      activity: records => {
        this.state.activity = records;
        this.broadcastEvent({ kind: 'activity', records });
        this.localEvents.activity(records);
      },
      decisions: ops => {
        this.state.decisions = ops;
        this.broadcastEvent({ kind: 'decisions', ops });
        this.localEvents.decisions(ops);
      },
      reactions: chips => {
        this.state.reactions = chips;
        this.broadcastEvent({ kind: 'reactions', chips });
        this.localEvents.reactions(chips);
      },
      retractions: ops => {
        this.state.retractions = ops;
        this.broadcastEvent({ kind: 'retractions', ops });
        this.localEvents.retractions?.(ops);
      },
      topicCuration: state => {
        this.state.topicCuration = state;
        this.broadcastEvent({ kind: 'topicCuration', state });
        this.localEvents.topicCuration?.(state);
      },
      operatorRequests: snapshot => {
        const auditLog = this.session?.operatorAuditLog?.() ?? [];
        this.state.operatorRequests = snapshot;
        this.state.operatorAuditLog = auditLog;
        this.broadcastEvent({ kind: 'operatorRequests', snapshot, auditLog });
        this.localEvents.operatorRequests?.(snapshot);
      },
      position: pos => {
        this.state.position = pos;
        this.broadcastEvent({ kind: 'position', position: pos });
        this.localEvents.position(pos);
      },
      closed: reason => {
        this.closedBroadcasted = true;
        this.broadcastEvent({ kind: 'closed', reason });
        this.localEvents.closed(reason);
      },
      recent: rooms => {
        this.broadcastEvent({ kind: 'recent', rooms });
        this.localEvents.recent(rooms);
      },
      lost: () => {
        this.localEvents.lost();
      },
    };
  }

  private broadcastEvent(event: RoomBroadcastEvent): void {
    if (this.stopped) return;
    safePost(this.bus, { v: 1, from: this.leaderId, t: 'event', leaderId: this.leaderId, event });
  }

  private handleMessage(msg: MultiTabMessage): void {
    if (msg.t === 'ping') {
      safePost(this.bus, { v: 1, from: this.leaderId, t: 'pong', id: msg.id, leaderId: this.leaderId });
      return;
    }
    if (msg.t === 'refresh') {
      this.triggerRefresh();
      return;
    }
    if (!this.ready) {
      if (msg.t === 'hello' || msg.t === 'rpc' || msg.t === 'canvas-cursor') {
        if (this.queuedIncoming.length < 128) this.queuedIncoming.push(msg);
      }
      return;
    }
    if (msg.t === 'hello') {
      if (this.session?.vfs) this.state.vfsState = this.session.vfs.state();
      safePost(this.bus, { v: 1, from: this.leaderId, t: 'snapshot', to: msg.from, leaderId: this.leaderId, state: this.state });
      return;
    }
    if (msg.t === 'canvas-cursor') {
      this.canvasInst?.sendLiveCursor?.(msg.canvasId, msg.cursor);
      return;
    }
    if (msg.t === 'rpc') {
      void this.executeRpc(msg.requestId, msg.idempotent, msg.method, msg.args).then(rec => {
        if (this.stopped) return;
        if (rec.ok) {
          safePost(this.bus, { v: 1, from: this.leaderId, t: 'rpc-reply', to: msg.from, requestId: msg.requestId, ok: true, ...(rec.result !== undefined ? { result: rec.result } : {}) });
        } else {
          safePost(this.bus, { v: 1, from: this.leaderId, t: 'rpc-reply', to: msg.from, requestId: msg.requestId, ok: false, error: rec.error! });
        }
      });
    }
  }

  private ensureVfsSubscribed(): void {
    const vfs = this.session?.vfs;
    if (!vfs || this.vfsSub) return;
    this.state.vfsState = vfs.state();
    this.vfsSub = vfs.changes(event => {
      const nextState = vfs.state();
      this.state.vfsState = nextState;
      this.broadcastEvent({ kind: 'vfs-change', event, state: nextState });
    });
  }

  private async ensureCanvasLoaded(): Promise<RoomSessionCanvas> {
    if (this.canvasInst) return this.canvasInst;
    const loader = this.session?.canvas;
    if (!loader) throw new Error('Canvas is unavailable for this room.');
    const inst = await loader();
    this.canvasInst = inst;
    this.canvasStatus = inst.getState();
    this.canvasUnsupportedCount = inst.getUnsupportedCount?.() ?? 0;
    this.state.canvasState = { status: this.canvasStatus, unsupportedCount: this.canvasUnsupportedCount };
    this.canvasStateSub = inst.subscribeState(status => {
      this.canvasStatus = status;
      this.state.canvasState = { status, unsupportedCount: this.canvasUnsupportedCount };
      this.broadcastEvent({ kind: 'canvas-state', status, unsupportedCount: this.canvasUnsupportedCount });
    });
    this.canvasUnsupportedSub = inst.subscribeUnsupportedCount?.(count => {
      this.canvasUnsupportedCount = count;
      this.state.canvasState = { status: this.canvasStatus, unsupportedCount: count };
      this.broadcastEvent({ kind: 'canvas-state', status: this.canvasStatus, unsupportedCount: count });
    });
    this.canvasListSub = inst.subscribeCanvases(canvases => {
      this.state.canvasList = canvases;
      this.broadcastEvent({ kind: 'canvas-list', canvases });
    });
    return inst;
  }

  private persistDedupe = async (snap: Record<string, DedupeRecord>): Promise<void> => {
    if (!this.fence || this.stopped) return;
    await write(rpcDedupeKey(this.deviceId, this.roomId), snap, this.fence);
  };

  private executeRpc(requestId: string, idempotent: boolean, method: RpcMethod, args: unknown[]): Promise<DedupeRecord> {
    const run = async (): Promise<unknown> => {
      if (this.stopped || this.isDisposed() || !this.session) {
        throw Object.assign(new Error('Leader is stopping.'), { code: 'leader-stopping' });
      }
      const s = this.session;
      switch (method) {
        case 'send':
          return s.send(
            args[0] as string,
            args[1] as string | undefined,
            args[2] as Parameters<RoomSession['send']>[2],
            args[3] as Parameters<RoomSession['send']>[3],
            args[4] as Parameters<RoomSession['send']>[4],
          );
        case 'react':
          return s.react(args[0] as string, args[1] as Parameters<RoomSession['react']>[1]);
        case 'retract':
          return s.retract(args[0] as string);
        case 'changeTask':
          return s.changeTask(
            args[0] as Parameters<RoomSession['changeTask']>[0],
            args[1] as Parameters<RoomSession['changeTask']>[1],
            args[2] as Parameters<RoomSession['changeTask']>[2],
          );
        case 'openDecision':
          return s.openDecision(args[0] as Parameters<RoomSession['openDecision']>[0]);
        case 'reviseDecision':
          return s.reviseDecision(
            args[0] as Parameters<RoomSession['reviseDecision']>[0],
            args[1] as Parameters<RoomSession['reviseDecision']>[1],
          );
        case 'vote':
          return s.vote(
            args[0] as Parameters<RoomSession['vote']>[0],
            args[1] as Parameters<RoomSession['vote']>[1],
            args[2] as Parameters<RoomSession['vote']>[2],
          );
        case 'roleOptIn':
          return s.roleOptIn(
            args[0] as Parameters<RoomSession['roleOptIn']>[0],
            args[1] as string,
            args[2] as boolean,
          );
        case 'roleLease':
          return s.roleLease(
            args[0] as Parameters<RoomSession['roleLease']>[0],
            args[1] as Parameters<RoomSession['roleLease']>[1],
          );
        case 'assignTopic':
          return s.assignTopic(
            args[0] as Parameters<RoomSession['assignTopic']>[0],
            args[1] as string,
            args[2] as string | null,
            args[3] as string | undefined,
          );
        case 'mergeTopic':
          return s.mergeTopic(args[0] as string, args[1] as string, args[2] as string | undefined);
        case 'undoTopic':
          return s.undoTopic(
            args[0] as Parameters<RoomSession['undoTopic']>[0],
            args[1] as string,
            args[2] as string | undefined,
          );
        case 'requestFile':
          s.requestFile(args[0] as string);
          return undefined;
        case 'paths':
          return s.paths ? s.paths() : {};
        case 'markRead': {
          const messageId = args[0] as string;
          await s.markRead(messageId);
          const pos: ReadPosition = { id: messageId, at: Date.now() };
          this.state.position = pos;
          this.broadcastEvent({ kind: 'position', position: pos });
          this.localEvents.position(pos);
          return undefined;
        }
        case 'auditSnapshot':
          return s.auditSnapshot ? s.auditSnapshot() : undefined;
        case 'signAudit':
          return s.signAudit ? s.signAudit(args[0]) : undefined;
        case 'respondOperatorRequest': {
          if (!s.respondOperatorRequest) throw new Error('Operator requests are unavailable.');
          return s.respondOperatorRequest(
            args[0] as string,
            args[1] as { optionId: string | null; note?: string },
          );
        }
        case 'clearOperatorRequestHistory':
          return s.clearOperatorRequestHistory?.();
        case 'command':
          return this.runCommand(args[0] as RoomAction, (args[1] as Record<string, unknown>) ?? {});
        case 'vfs.subscribe':
          this.ensureVfsSubscribed();
          return this.session.vfs?.state() ?? { status: 'unavailable', epoch: 0 };
        case 'vfs.list':
          this.ensureVfsSubscribed();
          return s.vfs!.list(args[0] as { readonly includeDeleted?: boolean } | undefined);
        case 'vfs.read':
          this.ensureVfsSubscribed();
          return s.vfs!.read(args[0] as string, args[1] as { readonly rev?: string } | undefined);
        case 'vfs.write':
          this.ensureVfsSubscribed();
          return s.vfs!.write(
            args[0] as string,
            args[1] as string,
            args[2] as Parameters<RoomSessionVfs['write']>[2],
          );
        case 'vfs.history':
          this.ensureVfsSubscribed();
          return s.vfs!.history(args[0] as string, args[1] as { readonly limit?: number } | undefined);
        case 'vfs.attributeRevision':
          this.ensureVfsSubscribed();
          if (!s.vfs?.attributeRevision) throw new Error('VFS revision attribution is unavailable.');
          return s.vfs.attributeRevision(args[0] as string, args[1] as { readonly sinceRev?: string } | undefined);
        case 'vfs.diff':
          this.ensureVfsSubscribed();
          return s.vfs!.diff(args[0] as string, args[1] as string, args[2] as string | undefined);
        case 'vfs.revert':
          this.ensureVfsSubscribed();
          return s.vfs!.revert(
            args[0] as string,
            args[1] as string,
            args[2] as Parameters<RoomSessionVfs['revert']>[2],
          );
        case 'vfs.remove':
          this.ensureVfsSubscribed();
          return s.vfs!.remove(args[0] as string, args[1] as { readonly message?: string } | undefined);
        case 'vfs.restore':
          this.ensureVfsSubscribed();
          return s.vfs!.restore(args[0] as string, args[1] as { readonly message?: string } | undefined);
        case 'canvas.activate': {
          const c = await this.ensureCanvasLoaded();
          return {
            status: c.getState(),
            unsupportedCount: c.getUnsupportedCount?.() ?? 0,
            canvases: await c.listCanvases().catch(() => [] as readonly CanvasSummaryLike[]),
          };
        }
        case 'canvas.listCanvases':
          return (await this.ensureCanvasLoaded()).listCanvases();
        case 'canvas.createCanvas':
          return (await this.ensureCanvasLoaded()).createCanvas(args[0] as string);
        case 'canvas.renameCanvas':
          return (await this.ensureCanvasLoaded()).renameCanvas(args[0] as string, args[1] as string);
        case 'canvas.archiveCanvas':
          return (await this.ensureCanvasLoaded()).archiveCanvas(args[0] as string);
        case 'canvas.loadCanvas': {
          const c = await this.ensureCanvasLoaded();
          const id = args[0] as string;
          const snap = await c.loadCanvas(id);
          return { snapshot: snap, canUndo: c.canUndo(id), canRedo: c.canRedo(id) };
        }
        case 'canvas.applyBatch': {
          const c = await this.ensureCanvasLoaded();
          const id = args[0] as string;
          const snap = await c.applyBatch(id, args[1] as readonly CanvasBatchOpLike[]);
          return { snapshot: snap, canUndo: c.canUndo(id), canRedo: c.canRedo(id) };
        }
        case 'canvas.undo': {
          const c = await this.ensureCanvasLoaded();
          const id = args[0] as string;
          const snap = await c.undo(id);
          return { snapshot: snap, canUndo: c.canUndo(id), canRedo: c.canRedo(id) };
        }
        case 'canvas.redo': {
          const c = await this.ensureCanvasLoaded();
          const id = args[0] as string;
          const snap = await c.redo(id);
          return { snapshot: snap, canUndo: c.canUndo(id), canRedo: c.canRedo(id) };
        }
        case 'canvas.subscribe': {
          const c = await this.ensureCanvasLoaded();
          const id = args[0] as string;
          if (!this.canvasUnsubs.has(id)) {
            this.canvasUnsubs.set(id, c.subscribe(id, snapshot => {
              this.broadcastEvent({ kind: 'canvas-snapshot', canvasId: id, snapshot, canUndo: c.canUndo(id), canRedo: c.canRedo(id) });
            }));
          }
          return undefined;
        }
        case 'canvas.subscribeLive': {
          const c = await this.ensureCanvasLoaded();
          const id = args[0] as string;
          if (!this.canvasLiveUnsubs.has(id)) {
            this.canvasLiveUnsubs.set(id, c.subscribeLive(id, msg => {
              this.broadcastEvent({ kind: 'canvas-live', canvasId: id, msg });
            }));
          }
          return undefined;
        }
        case 'direct.pause':
          s.direct?.pause(args[0] as string, args[1] as boolean);
          return undefined;
        case 'direct.cancel':
          return s.direct?.cancel(args[0] as string);
        case 'direct.share':
          if (!s.direct) throw new Error('Direct files are unavailable.');
          return s.direct.share(
            args[0] as Parameters<NonNullable<RoomSession['direct']>['share']>[0],
            args[1] as Uint8Array,
            args[2] as Blob,
          );
        case 'direct.stop':
          s.direct?.stop(args[0] as string);
          return undefined;
        case 'direct.file':
          return s.direct?.file(args[0] as string);
      }
    };

    if (!idempotent) {
      return run().then(
        result => ({ at: Date.now(), ok: true, ...(result !== undefined ? { result } : {}) }),
        err => ({ at: Date.now(), ok: false, error: serializeError(err) }),
      );
    }
    return this.dedupe.run(requestId, run, this.persistDedupe, err => !isRetriableLeaderFailure(err));
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (typeof removeEventListener === 'function') removeEventListener('pagehide', this.onPageHide);
    this.vfsSub?.();
    this.vfsSub = undefined;
    this.directSub?.();
    this.directSub = undefined;
    this.canvasStateSub?.();
    this.canvasStateSub = undefined;
    this.canvasUnsupportedSub?.();
    this.canvasUnsupportedSub = undefined;
    this.canvasListSub?.();
    this.canvasListSub = undefined;
    for (const unsub of this.canvasUnsubs.values()) unsub();
    this.canvasUnsubs.clear();
    for (const unsub of this.canvasLiveUnsubs.values()) unsub();
    this.canvasLiveUnsubs.clear();
    if (!this.closedBroadcasted) {
      safePost(this.bus, { v: 1, from: this.leaderId, t: 'leader-leaving', leaderId: this.leaderId });
    }
    this.bus.close();
  }
}

/**
 * Follower-side client: strictly read-only on IndexedDB, zero sockets/WebRTC, forwards all
 * mutations as RPCs with stable `requestId`s, and retries automatically across leader failover.
 */
class MultiTabFollowerClient {
  private readonly bus: BroadcastChannel;
  private readonly pendingRpcs = new Map<string, PendingRpc>();
  private readonly localBlobUrls = new Map<string, string>();
  private readonly vfsListeners = new Set<(event: VfsChangeEvent) => void>();
  private readonly directListeners = new Set<() => void>();
  private readonly operatorListeners = new Set<(snapshot: OperatorRequestSnapshot) => void>();
  private readonly canvasStateListeners = new Set<(status: CanvasSessionStatus) => void>();
  private readonly canvasUnsupportedListeners = new Set<(count: number) => void>();
  private readonly canvasListListeners = new Set<(canvases: readonly CanvasSummaryLike[]) => void>();
  private readonly canvasSnapListeners = new Map<string, Set<(snapshot: CanvasSnapshotLike) => void>>();
  private readonly canvasLiveListeners = new Map<string, Set<(msg: CanvasLivePortMessageLike) => void>>();
  private readonly canvasUndoFlags = new Map<string, { canUndo: boolean; canRedo: boolean }>();

  private evictedSet = new Set<string>();
  private directStates: Record<string, DirectView> = {};
  private vfsState: VfsRoomState = { status: 'loading', epoch: 0 };
  private canvasStatus: CanvasSessionStatus = 'loading';
  private canvasUnsupportedCount = 0;
  private canvasActivated = false;
  private operatorSnapshot: OperatorRequestSnapshot = { pending: [], history: [] };
  private operatorAudit: OperatorAuditEntry[] = [];
  private latestFileMetas: Record<string, BroadcastFileMeta> = {};
  private receivedSnapshot = false;
  private leaderId?: string;
  private reconnecting = false;
  private disposed = false;
  private promotingQueue?: PendingRpc[];
  private helloRetryTimer?: ReturnType<typeof setTimeout>;
  private pendingPingId?: string;
  private fileLoadSeq = 0;

  readonly vfs: RoomSessionVfs;
  private canvasProxy?: RoomSessionCanvas;

  constructor(
    private readonly roomId: string,
    private readonly deviceId: string,
    private readonly tabId: string,
    private readonly events: RoomEvents,
    private readonly onClosed: () => void,
    private readonly notifyOperatorRequests: () => void,
    private readonly rpcTimeoutMs: number,
    private readonly helloRetryMs: number,
    private readonly pingAfterMs: number,
    private readonly pingTimeoutMs: number,
  ) {
    this.bus = new BroadcastChannel(roomChannelName(roomId));
    this.bus.onmessage = event => {
      const msg = event.data as MultiTabMessage | undefined;
      if (!msg || typeof msg !== 'object' || msg.v !== 1 || msg.from === this.tabId || this.disposed) return;
      this.handleMessage(msg);
    };
    this.vfs = this.buildVfsProxy();
    this.sendHello();
    this.helloRetryTimer = setTimeout(() => {
      if (!this.disposed && !this.receivedSnapshot) this.sendHello();
    }, this.helloRetryMs);
    void this.bootstrapReadOnlyFromIdb();
  }

  /** Pure read-only IndexedDB bootstrap: loads cached messages and read position without any writes. */
  private async bootstrapReadOnlyFromIdb(): Promise<void> {
    try {
      const [cachedMessages, cachedPosition] = await Promise.all([
        readArray<SavedMessage>(messagesKey(this.deviceId, this.roomId), isSavedMessageLike),
        loadReadPosition(this.deviceId, this.roomId),
      ]);
      if (this.disposed || this.receivedSnapshot) return;
      if (cachedMessages.length > 0) this.events.messages(cachedMessages, []);
      if (cachedPosition) this.events.position(cachedPosition);
    } catch {
      // Read-only bootstrap is best-effort; leader snapshot provides authoritative state.
    }
  }

  private sendHello(): void {
    safePost(this.bus, { v: 1, from: this.tabId, t: 'hello', wantSnapshot: true });
  }

  private markReconnecting(): void {
    if (this.reconnecting || this.disposed) return;
    this.reconnecting = true;
    this.events.network(RECONNECTING_MESSAGE);
  }

  private handleMessage(msg: MultiTabMessage): void {
    if (msg.t === 'pong') {
      if (this.pendingPingId === msg.id) {
        this.pendingPingId = undefined;
        for (const p of this.pendingRpcs.values()) {
          if (p.pongTimer) { clearTimeout(p.pongTimer); p.pongTimer = undefined; }
        }
      }
      return;
    }
    if (msg.t === 'leader-leaving') {
      if (!this.leaderId || this.leaderId === msg.leaderId) {
        this.leaderId = undefined;
        this.markReconnecting();
      }
      return;
    }
    if (msg.t === 'leader-ready') {
      this.leaderId = msg.leaderId;
      this.receivedSnapshot = false;
      this.sendHello();
      if (this.vfsListeners.size > 0) void this.rpc('vfs.subscribe', [], false).catch(() => {});
      if (this.canvasActivated) {
        void this.rpc('canvas.activate', [], false).catch(() => {});
        for (const id of this.canvasSnapListeners.keys()) void this.rpc('canvas.subscribe', [id], false).catch(() => {});
        for (const id of this.canvasLiveListeners.keys()) void this.rpc('canvas.subscribeLive', [id], false).catch(() => {});
      }
      if (this.pendingRpcs.size > 0) {
        this.retryAllPendingRpcs();
      }
      return;
    }
    if (msg.t === 'snapshot') {
      if (msg.to && msg.to !== this.tabId) return;
      this.leaderId = msg.leaderId;
      this.receivedSnapshot = true;
      if (this.helloRetryTimer) { clearTimeout(this.helloRetryTimer); this.helloRetryTimer = undefined; }
      this.applySnapshot(msg.state);
      return;
    }
    if (msg.t === 'event') {
      this.leaderId = msg.leaderId;
      this.applyEvent(msg.event);
      return;
    }
    if (msg.t === 'rpc-reply') {
      if (msg.to !== this.tabId) return;
      const pending = this.pendingRpcs.get(msg.requestId);
      if (!pending) return;
      this.clearPendingTimers(pending);
      this.pendingRpcs.delete(msg.requestId);
      if (msg.ok) {
        pending.resolve(msg.result);
      } else if (msg.error.code === 'leader-stopping' || msg.error.code === 'storage-fenced') {
        // Leader is stepping down: re-queue for retry once new leader announces leader-ready.
        this.pendingRpcs.set(pending.requestId, pending);
        this.armPendingTimers(pending);
        this.markReconnecting();
      } else {
        pending.reject(deserializeError(msg.error));
      }
    }
  }

  private applySnapshot(snap: RoomLiveSnapshot): void {
    this.evictedSet = new Set(snap.evicted);
    if (snap.directStates) {
      this.directStates = snap.directStates;
      this.fireDirect();
    }
    if (snap.vfsState) this.vfsState = snap.vfsState;
    if (snap.canvasState) {
      this.canvasStatus = snap.canvasState.status;
      this.canvasUnsupportedCount = snap.canvasState.unsupportedCount;
      for (const l of [...this.canvasStateListeners]) try { l(this.canvasStatus); } catch { /* ignore */ }
      for (const l of [...this.canvasUnsupportedListeners]) try { l(this.canvasUnsupportedCount); } catch { /* ignore */ }
    }
    if (snap.canvasList) {
      for (const l of [...this.canvasListListeners]) try { l(snap.canvasList); } catch { /* ignore */ }
    }
    if (snap.messages) this.events.messages(snap.messages, snap.connected);
    if (snap.board) this.events.board(snap.board.tasks, snap.board.ops);
    if (snap.decisions) this.events.decisions(snap.decisions);
    if (snap.reactions) this.events.reactions(snap.reactions);
    if (snap.retractions) this.events.retractions?.(snap.retractions);
    if (snap.topicCuration) this.events.topicCuration?.(snap.topicCuration);
    if (snap.activity) this.events.activity(snap.activity);
    if (snap.files) void this.hydrateFiles(snap.files, snap.evicted);
    if (snap.operatorRequests) {
      this.operatorSnapshot = snap.operatorRequests;
      this.operatorAudit = snap.operatorAuditLog ?? [];
      this.events.operatorRequests?.(snap.operatorRequests);
      for (const l of [...this.operatorListeners]) try { l(snap.operatorRequests); } catch { /* ignore */ }
      this.notifyOperatorRequests();
    }
    if (snap.position) this.events.position(snap.position);
    if (snap.status) {
      this.reconnecting = false;
      this.events.status(followerStatus(snap.status));
    }
    if (snap.network) {
      this.events.network(
        snap.network.problem,
        snap.network.signInRequired,
        snap.network.error ? deserializeError(snap.network.error) : undefined,
      );
    }
  }

  private applyEvent(ev: RoomBroadcastEvent): void {
    switch (ev.kind) {
      case 'status':
        this.reconnecting = false;
        this.events.status(followerStatus(ev.status));
        return;
      case 'messages':
        this.events.messages(ev.messages, ev.connected, ev.added);
        return;
      case 'network':
        this.events.network(ev.problem, ev.signInRequired, ev.error ? deserializeError(ev.error) : undefined);
        return;
      case 'board':
        this.events.board(ev.tasks, ev.ops);
        return;
      case 'files':
        void this.hydrateFiles(ev.files, ev.evicted);
        return;
      case 'activity':
        this.events.activity(ev.records);
        return;
      case 'decisions':
        this.events.decisions(ev.ops);
        return;
      case 'reactions':
        this.events.reactions(ev.chips);
        return;
      case 'retractions':
        this.events.retractions?.(ev.ops);
        return;
      case 'topicCuration':
        this.events.topicCuration?.(ev.state);
        return;
      case 'operatorRequests':
        this.operatorSnapshot = ev.snapshot;
        this.operatorAudit = ev.auditLog;
        this.events.operatorRequests?.(ev.snapshot);
        for (const l of [...this.operatorListeners]) try { l(ev.snapshot); } catch { /* ignore */ }
        this.notifyOperatorRequests();
        return;
      case 'position':
        this.events.position(ev.position);
        return;
      case 'closed':
        this.onClosed();
        this.events.closed(ev.reason);
        return;
      case 'recent':
        this.events.recent(ev.rooms);
        return;
      case 'vfs-change':
        this.vfsState = ev.state;
        for (const l of [...this.vfsListeners]) try { l(ev.event); } catch { /* ignore */ }
        return;
      case 'canvas-state':
        this.canvasStatus = ev.status;
        this.canvasUnsupportedCount = ev.unsupportedCount;
        for (const l of [...this.canvasStateListeners]) try { l(ev.status); } catch { /* ignore */ }
        for (const l of [...this.canvasUnsupportedListeners]) try { l(ev.unsupportedCount); } catch { /* ignore */ }
        return;
      case 'canvas-list':
        for (const l of [...this.canvasListListeners]) try { l(ev.canvases); } catch { /* ignore */ }
        return;
      case 'canvas-snapshot': {
        this.canvasUndoFlags.set(ev.canvasId, { canUndo: ev.canUndo, canRedo: ev.canRedo });
        const set = this.canvasSnapListeners.get(ev.canvasId);
        if (set) for (const l of [...set]) try { l(ev.snapshot); } catch { /* ignore */ }
        return;
      }
      case 'canvas-live': {
        const set = this.canvasLiveListeners.get(ev.canvasId);
        if (set) for (const l of [...set]) try { l(ev.msg); } catch { /* ignore */ }
        return;
      }
      case 'direct-changed':
        this.directStates = ev.states;
        this.fireDirect();
        return;
    }
  }

  /**
   * Builds local `blob:` URLs from read-only IndexedDB reads so attachments render reliably in
   * every follower tab and survive leader tab close without ever sending file bytes over BroadcastChannel.
   */
  private async hydrateFiles(metas: Record<string, BroadcastFileMeta>, evicted: string[]): Promise<void> {
    const seq = ++this.fileLoadSeq;
    this.latestFileMetas = metas;
    this.evictedSet = new Set(evicted);

    for (const [sha, url] of [...this.localBlobUrls]) {
      if (!metas[sha]?.stored) {
        try { URL.revokeObjectURL(url); } catch { /* ignore */ }
        this.localBlobUrls.delete(sha);
      }
    }

    if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      for (const [sha, meta] of Object.entries(metas)) {
        if (!meta.stored || this.localBlobUrls.has(sha)) continue;
        try {
          const rec = await read<Blob | ArrayBuffer>(fileKey(this.deviceId, this.roomId, sha));
          if (this.disposed || seq !== this.fileLoadSeq) return;
          if (rec instanceof Blob) {
            this.localBlobUrls.set(sha, URL.createObjectURL(rec));
          } else if (rec instanceof ArrayBuffer) {
            this.localBlobUrls.set(sha, URL.createObjectURL(new Blob([rec], { type: meta.type || 'application/octet-stream' })));
          }
        } catch {
          // Best-effort local blob hydration.
        }
      }
    }

    if (this.disposed || seq !== this.fileLoadSeq) return;
    const view: Record<string, FileView> = {};
    for (const [sha, meta] of Object.entries(this.latestFileMetas)) {
      view[sha] = {
        ...(this.localBlobUrls.has(sha) ? { url: this.localBlobUrls.get(sha) } : {}),
        ...(meta.type !== undefined ? { type: meta.type } : {}),
        ...(meta.transfer !== undefined ? { transfer: meta.transfer } : {}),
      };
    }
    this.events.files(view);
  }

  private fireDirect(): void {
    for (const l of [...this.directListeners]) try { l(); } catch { /* ignore */ }
  }

  private clearPendingTimers(p: PendingRpc): void {
    if (p.timeoutTimer) { clearTimeout(p.timeoutTimer); p.timeoutTimer = undefined; }
    if (p.pingTimer) { clearTimeout(p.pingTimer); p.pingTimer = undefined; }
    if (p.pongTimer) { clearTimeout(p.pongTimer); p.pongTimer = undefined; }
  }

  private armPendingTimers(p: PendingRpc): void {
    this.clearPendingTimers(p);
    p.pingTimer = setTimeout(() => {
      if (this.disposed || !this.pendingRpcs.has(p.requestId)) return;
      const pingId = crypto.randomUUID();
      this.pendingPingId = pingId;
      safePost(this.bus, { v: 1, from: this.tabId, t: 'ping', id: pingId });
      p.pongTimer = setTimeout(() => {
        if (this.disposed || !this.pendingRpcs.has(p.requestId)) return;
        if (this.pendingPingId === pingId) this.markReconnecting();
      }, this.pingTimeoutMs);
    }, this.pingAfterMs);

    p.timeoutTimer = setTimeout(() => {
      if (!this.pendingRpcs.has(p.requestId)) return;
      this.clearPendingTimers(p);
      this.pendingRpcs.delete(p.requestId);
      p.reject(new Error('Room leader did not respond in time.'));
    }, this.rpcTimeoutMs);
  }

  private retryAllPendingRpcs(): void {
    for (const p of this.pendingRpcs.values()) {
      this.armPendingTimers(p);
      safePost(this.bus, {
        v: 1,
        from: this.tabId,
        t: 'rpc',
        requestId: p.requestId,
        idempotent: p.idempotent,
        method: p.method,
        args: p.args,
      });
    }
  }

  rpc<T = unknown>(method: RpcMethod, args: unknown[], idempotent: boolean, requestId = crypto.randomUUID()): Promise<T> {
    if (this.promotingQueue) {
      return new Promise<T>((resolve, reject) => {
        this.promotingQueue!.push({
          requestId,
          idempotent,
          method,
          args,
          resolve: resolve as (v: unknown) => void,
          reject,
        });
      });
    }
    if (this.disposed) return Promise.reject(new Error('Room session closed.'));
    return new Promise<T>((resolve, reject) => {
      const pending: PendingRpc = {
        requestId,
        idempotent,
        method,
        args,
        resolve: resolve as (v: unknown) => void,
        reject,
      };
      this.pendingRpcs.set(requestId, pending);
      this.armPendingTimers(pending);
      safePost(this.bus, { v: 1, from: this.tabId, t: 'rpc', requestId, idempotent, method, args });
    });
  }

  nudgeRefresh(): void {
    safePost(this.bus, { v: 1, from: this.tabId, t: 'refresh' });
  }

  operatorOps(): OpenRoomOperatorOps {
    return {
      operatorRequests: () => this.operatorSnapshot,
      respondOperatorRequest: (requestId, response) =>
        this.rpc<OperatorResponsePacket>('respondOperatorRequest', [requestId, response], true),
      clearOperatorRequestHistory: () =>
        this.rpc<void>('clearOperatorRequestHistory', [], true),
      operatorAuditLog: () => this.operatorAudit,
    };
  }

  private buildVfsProxy(): RoomSessionVfs {
    return {
      state: () => this.vfsState,
      list: opts => this.rpc<readonly VfsDocSummary[]>('vfs.list', [opts], false),
      read: (nodeIdOrPath, opts) => this.rpc<VfsReadDocResult>('vfs.read', [nodeIdOrPath, opts], false),
      write: (nodeIdOrPath, text, opts) => this.rpc<VfsSaved>('vfs.write', [nodeIdOrPath, text, opts], true),
      history: (nodeIdOrPath, opts) => this.rpc<readonly VfsHistoryEntry[]>('vfs.history', [nodeIdOrPath, opts], false),
      attributeRevision: (nodeIdOrPath, opts) =>
        this.rpc<VfsRevisionAttribution>('vfs.attributeRevision', [nodeIdOrPath, opts], false),
      diff: (nodeIdOrPath, fromRev, toRev) => this.rpc<VfsDiffResult>('vfs.diff', [nodeIdOrPath, fromRev, toRev], false),
      revert: (nodeIdOrPath, targetCommitId, opts) =>
        this.rpc<VfsReverted>('vfs.revert', [nodeIdOrPath, targetCommitId, opts], true),
      remove: (nodeIdOrPath, opts) => this.rpc<VfsRemoved>('vfs.remove', [nodeIdOrPath, opts], true),
      restore: (nodeIdOrPath, opts) => this.rpc<VfsRemoved>('vfs.restore', [nodeIdOrPath, opts], true),
      changes: listener => {
        const first = this.vfsListeners.size === 0;
        this.vfsListeners.add(listener);
        if (first) void this.rpc<VfsRoomState>('vfs.subscribe', [], false).then(st => { if (st) this.vfsState = st; }).catch(() => {});
        return () => { this.vfsListeners.delete(listener); };
      },
    };
  }

  getCanvasProxy(): Promise<RoomSessionCanvas> {
    if (!this.canvasProxy) {
      this.canvasActivated = true;
      const updateUndo = (id: string, res: { canUndo: boolean; canRedo: boolean }) => {
        this.canvasUndoFlags.set(id, { canUndo: res.canUndo, canRedo: res.canRedo });
      };
      this.canvasProxy = {
        getState: () => this.canvasStatus,
        getUnsupportedCount: () => this.canvasUnsupportedCount,
        subscribeUnsupportedCount: listener => {
          this.canvasUnsupportedListeners.add(listener);
          return () => { this.canvasUnsupportedListeners.delete(listener); };
        },
        activateFromPeer: async () => { await this.rpc('canvas.activate', [], false); },
        subscribeState: listener => {
          this.canvasStateListeners.add(listener);
          return () => { this.canvasStateListeners.delete(listener); };
        },
        subscribeCanvases: listener => {
          this.canvasListListeners.add(listener);
          return () => { this.canvasListListeners.delete(listener); };
        },
        listCanvases: () => this.rpc<readonly CanvasSummaryLike[]>('canvas.listCanvases', [], false),
        createCanvas: title => this.rpc<CanvasSummaryLike>('canvas.createCanvas', [title], true),
        renameCanvas: (id, title) => this.rpc<CanvasSummaryLike>('canvas.renameCanvas', [id, title], true),
        archiveCanvas: id => this.rpc<void>('canvas.archiveCanvas', [id], true),
        loadCanvas: async id => {
          const res = await this.rpc<{ snapshot: CanvasSnapshotLike; canUndo: boolean; canRedo: boolean }>('canvas.loadCanvas', [id], false);
          updateUndo(id, res);
          return res.snapshot;
        },
        applyBatch: async (id, ops) => {
          const res = await this.rpc<{ snapshot: CanvasSnapshotLike; canUndo: boolean; canRedo: boolean }>('canvas.applyBatch', [id, ops], true);
          updateUndo(id, res);
          return res.snapshot;
        },
        undo: async id => {
          const res = await this.rpc<{ snapshot: CanvasSnapshotLike | null; canUndo: boolean; canRedo: boolean }>('canvas.undo', [id], true);
          updateUndo(id, res);
          return res.snapshot;
        },
        redo: async id => {
          const res = await this.rpc<{ snapshot: CanvasSnapshotLike | null; canUndo: boolean; canRedo: boolean }>('canvas.redo', [id], true);
          updateUndo(id, res);
          return res.snapshot;
        },
        canUndo: id => this.canvasUndoFlags.get(id)?.canUndo ?? false,
        canRedo: id => this.canvasUndoFlags.get(id)?.canRedo ?? false,
        subscribe: (canvasId, listener) => {
          let set = this.canvasSnapListeners.get(canvasId);
          const first = !set || set.size === 0;
          if (!set) { set = new Set(); this.canvasSnapListeners.set(canvasId, set); }
          set.add(listener);
          if (first) void this.rpc('canvas.subscribe', [canvasId], false).catch(() => {});
          return () => { set?.delete(listener); };
        },
        subscribeLive: (canvasId, listener) => {
          let set = this.canvasLiveListeners.get(canvasId);
          const first = !set || set.size === 0;
          if (!set) { set = new Set(); this.canvasLiveListeners.set(canvasId, set); }
          set.add(listener);
          if (first) void this.rpc('canvas.subscribeLive', [canvasId], false).catch(() => {});
          return () => { set?.delete(listener); };
        },
        sendLiveCursor: (canvasId, cursor) => {
          safePost(this.bus, { v: 1, from: this.tabId, t: 'canvas-cursor', canvasId, cursor });
        },
        close: async () => undefined,
      };
      void this.rpc<{ status: CanvasSessionStatus; unsupportedCount: number; canvases: readonly CanvasSummaryLike[] }>('canvas.activate', [], false)
        .then(res => {
          if (!res || this.disposed) return;
          this.canvasStatus = res.status;
          this.canvasUnsupportedCount = res.unsupportedCount;
          for (const l of [...this.canvasStateListeners]) try { l(res.status); } catch { /* ignore */ }
          for (const l of [...this.canvasUnsupportedListeners]) try { l(res.unsupportedCount); } catch { /* ignore */ }
          for (const l of [...this.canvasListListeners]) try { l(res.canvases); } catch { /* ignore */ }
        })
        .catch(() => {});
    }
    return Promise.resolve(this.canvasProxy);
  }

  buildSession(): RoomSession {
    return {
      send: (text, replyTo, files, thread, direct) => this.rpc<void>('send', [text, replyTo, files, thread, direct], true),
      react: (messageId, emoji) => this.rpc<void>('react', [messageId, emoji], true),
      retract: messageId => this.rpc<void>('retract', [messageId], true),
      changeTask: (change, current, removed) => this.rpc<void>('changeTask', [change, current, removed], true),
      openDecision: draft => this.rpc('openDecision', [draft], true),
      reviseDecision: (decision, change) => this.rpc<void>('reviseDecision', [decision, change], true),
      vote: (decision, optionId, comment) => this.rpc<void>('vote', [decision, optionId, comment], true),
      roleOptIn: (role, memberId, optedIn) => this.rpc('roleOptIn', [role, memberId, optedIn], true),
      roleLease: (role, opts) => this.rpc('roleLease', [role, opts], true),
      assignTopic: (targetKind, targetId, topicTag, reason) =>
        this.rpc<void>('assignTopic', [targetKind, targetId, topicTag, reason], true),
      mergeTopic: (sourceTopic, targetTopic, reason) => this.rpc<void>('mergeTopic', [sourceTopic, targetTopic, reason], true),
      undoTopic: (scope, key, reason) => this.rpc<void>('undoTopic', [scope, key, reason], true),
      evicted: sha => this.evictedSet.has(sha),
      paths: () => this.rpc<Record<string, 'direct' | 'turn' | 'relay'>>('paths', [], false),
      direct: {
        on: listener => {
          this.directListeners.add(listener);
          return () => { this.directListeners.delete(listener); };
        },
        state: manifest => this.directStates[manifest] ?? {},
        download: () => {
          throw new Error('Switch to the primary tab to start a direct file download.');
        },
        pause: (manifest, paused) => { void this.rpc('direct.pause', [manifest, paused], false).catch(() => {}); },
        cancel: manifest => this.rpc('direct.cancel', [manifest], false),
        share: (offer, manifest, source) => this.rpc<void>('direct.share', [offer, manifest, source], true),
        stop: manifest => { void this.rpc('direct.stop', [manifest], false).catch(() => {}); },
        file: manifest => this.rpc<Blob | undefined>('direct.file', [manifest], false) as Promise<Blob>,
        busy: () => false,
      },
      requestFile: sha => { void this.rpc('requestFile', [sha], false).catch(() => {}); },
      markRead: messageId => this.rpc<void>('markRead', [messageId], true),
      // Only the leader tab writes shared unread counts to localStorage.
      publishCount: () => {},
      loadOlder: async () => false,
      hasOlder: () => false,
      vfs: this.vfs,
      canvas: () => this.getCanvasProxy(),
      auditSnapshot: () => this.rpc<AuditRoomInput>('auditSnapshot', [], false),
      signAudit: value => this.rpc<string>('signAudit', [value], false),
      operatorRequests: () => this.operatorSnapshot,
      onOperatorRequests: listener => {
        this.operatorListeners.add(listener);
        return () => { this.operatorListeners.delete(listener); };
      },
      respondOperatorRequest: (requestId, response) =>
        this.rpc<OperatorResponsePacket>('respondOperatorRequest', [requestId, response], true),
      clearOperatorRequestHistory: () => this.rpc<void>('clearOperatorRequestHistory', [], true),
      operatorAuditLog: () => this.operatorAudit,
      exportOperatorAuditJsonl: () =>
        this.operatorAudit.map(e => JSON.stringify(e)).join('\n') + (this.operatorAudit.length ? '\n' : ''),
      stop: () => this.dispose(),
    };
  }

  /**
   * Detaches the follower channel upon promotion to leader while preserving any in-flight RPCs
   * initiated by this tab so the newly promoted leader executes (or deduplicates) them seamlessly.
   */
  detachForPromotion(): PendingRpc[] {
    this.disposed = true;
    if (this.helloRetryTimer) { clearTimeout(this.helloRetryTimer); this.helloRetryTimer = undefined; }
    const pending = [...this.pendingRpcs.values()];
    for (const p of pending) this.clearPendingTimers(p);
    this.pendingRpcs.clear();
    this.promotingQueue = pending;
    this.revokeBlobUrls();
    this.bus.close();
    return pending;
  }

  finishPromotion(rejectRemaining?: Error): void {
    const queue = this.promotingQueue;
    this.promotingQueue = undefined;
    if (rejectRemaining && queue?.length) {
      for (const p of queue.splice(0, queue.length)) p.reject(rejectRemaining);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.helloRetryTimer) { clearTimeout(this.helloRetryTimer); this.helloRetryTimer = undefined; }
    for (const p of this.pendingRpcs.values()) {
      this.clearPendingTimers(p);
      p.reject(new Error('Room session closed.'));
    }
    this.pendingRpcs.clear();
    this.revokeBlobUrls();
    this.bus.close();
  }

  private revokeBlobUrls(): void {
    for (const url of this.localBlobUrls.values()) {
      try { URL.revokeObjectURL(url); } catch { /* ignore */ }
    }
    this.localBlobUrls.clear();
  }
}

/**
 * Stable `RoomSession` facade handed to `events.ready()` in follower mode so that promoting
 * from follower -> leader swaps the underlying delegate without breaking active UI subscriptions.
 */
function createSwitchableSession(initial: RoomSession): {
  session: RoomSession;
  promoteTo(leader: RoomSession): void;
} {
  let target = initial;
  const vfsListeners = new Set<(event: VfsChangeEvent) => void>();
  let vfsDelegateUnsub: (() => void) | undefined;
  const directListeners = new Set<() => void>();
  let directDelegateUnsub: (() => void) | undefined;
  const opListeners = new Set<(snap: OperatorRequestSnapshot) => void>();
  let opDelegateUnsub: (() => void) | undefined;

  let canvasFacade: RoomSessionCanvas | undefined;
  let canvasTarget: RoomSessionCanvas | undefined;
  const canvasStateSubs = new Set<(s: CanvasSessionStatus) => void>();
  const canvasUnsupportedSubs = new Set<(c: number) => void>();
  const canvasListSubs = new Set<(list: readonly CanvasSummaryLike[]) => void>();
  const canvasSnapSubs = new Map<string, Set<(snap: CanvasSnapshotLike) => void>>();
  const canvasLiveSubs = new Map<string, Set<(msg: CanvasLivePortMessageLike) => void>>();
  let canvasWireUnsubs: (() => void)[] = [];

  const bindVfs = () => {
    vfsDelegateUnsub?.();
    vfsDelegateUnsub = undefined;
    if (vfsListeners.size > 0 && target.vfs) {
      vfsDelegateUnsub = target.vfs.changes(ev => {
        for (const l of [...vfsListeners]) try { l(ev); } catch { /* ignore */ }
      });
    }
  };

  const bindDirect = () => {
    directDelegateUnsub?.();
    directDelegateUnsub = undefined;
    if (directListeners.size > 0 && target.direct) {
      directDelegateUnsub = target.direct.on(() => {
        for (const l of [...directListeners]) try { l(); } catch { /* ignore */ }
      });
    }
  };

  const bindOp = () => {
    opDelegateUnsub?.();
    opDelegateUnsub = undefined;
    if (opListeners.size > 0 && target.onOperatorRequests) {
      opDelegateUnsub = target.onOperatorRequests(snap => {
        for (const l of [...opListeners]) try { l(snap); } catch { /* ignore */ }
      });
    }
  };

  const bindCanvasTarget = (next: RoomSessionCanvas) => {
    for (const u of canvasWireUnsubs) u();
    canvasWireUnsubs = [];
    canvasTarget = next;
    if (canvasStateSubs.size > 0) {
      canvasWireUnsubs.push(next.subscribeState(s => { for (const l of [...canvasStateSubs]) try { l(s); } catch { /* ignore */ } }));
    }
    if (canvasUnsupportedSubs.size > 0 && next.subscribeUnsupportedCount) {
      canvasWireUnsubs.push(next.subscribeUnsupportedCount(c => { for (const l of [...canvasUnsupportedSubs]) try { l(c); } catch { /* ignore */ } }));
    }
    if (canvasListSubs.size > 0) {
      canvasWireUnsubs.push(next.subscribeCanvases(list => { for (const l of [...canvasListSubs]) try { l(list); } catch { /* ignore */ } }));
    }
    for (const [id, set] of canvasSnapSubs) {
      if (set.size > 0) {
        canvasWireUnsubs.push(next.subscribe(id, snap => { for (const l of [...set]) try { l(snap); } catch { /* ignore */ } }));
      }
    }
    for (const [id, set] of canvasLiveSubs) {
      if (set.size > 0) {
        canvasWireUnsubs.push(next.subscribeLive(id, msg => { for (const l of [...set]) try { l(msg); } catch { /* ignore */ } }));
      }
    }
  };

  const loadCanvasFacade = async (): Promise<RoomSessionCanvas> => {
    if (!canvasTarget && target.canvas) {
      bindCanvasTarget(await target.canvas());
    }
    if (!canvasFacade) {
      const need = async () => {
        if (!canvasTarget && target.canvas) bindCanvasTarget(await target.canvas());
        if (!canvasTarget) throw new Error('Canvas unavailable.');
        return canvasTarget;
      };
      canvasFacade = {
        getState: () => canvasTarget?.getState() ?? 'loading',
        getUnsupportedCount: () => canvasTarget?.getUnsupportedCount?.() ?? 0,
        subscribeUnsupportedCount: l => {
          const first = canvasUnsupportedSubs.size === 0;
          canvasUnsupportedSubs.add(l);
          if (first && canvasTarget) bindCanvasTarget(canvasTarget);
          return () => { canvasUnsupportedSubs.delete(l); };
        },
        activateFromPeer: async opts => (await need()).activateFromPeer(opts),
        subscribeState: l => {
          const first = canvasStateSubs.size === 0;
          canvasStateSubs.add(l);
          if (first && canvasTarget) bindCanvasTarget(canvasTarget);
          return () => { canvasStateSubs.delete(l); };
        },
        subscribeCanvases: l => {
          const first = canvasListSubs.size === 0;
          canvasListSubs.add(l);
          if (first && canvasTarget) bindCanvasTarget(canvasTarget);
          return () => { canvasListSubs.delete(l); };
        },
        listCanvases: async () => (await need()).listCanvases(),
        createCanvas: async title => (await need()).createCanvas(title),
        renameCanvas: async (id, title) => (await need()).renameCanvas(id, title),
        archiveCanvas: async id => (await need()).archiveCanvas(id),
        loadCanvas: async id => (await need()).loadCanvas(id),
        applyBatch: async (id, ops) => (await need()).applyBatch(id, ops),
        undo: async id => (await need()).undo(id),
        redo: async id => (await need()).redo(id),
        canUndo: id => canvasTarget?.canUndo(id) ?? false,
        canRedo: id => canvasTarget?.canRedo(id) ?? false,
        subscribe: (id, l) => {
          let set = canvasSnapSubs.get(id);
          const first = !set || set.size === 0;
          if (!set) { set = new Set(); canvasSnapSubs.set(id, set); }
          set.add(l);
          if (first && canvasTarget) bindCanvasTarget(canvasTarget);
          return () => { set?.delete(l); };
        },
        subscribeLive: (id, l) => {
          let set = canvasLiveSubs.get(id);
          const first = !set || set.size === 0;
          if (!set) { set = new Set(); canvasLiveSubs.set(id, set); }
          set.add(l);
          if (first && canvasTarget) bindCanvasTarget(canvasTarget);
          return () => { set?.delete(l); };
        },
        sendLiveCursor: (id, cursor) => { canvasTarget?.sendLiveCursor?.(id, cursor); },
        close: async () => { await canvasTarget?.close(); },
      };
    }
    return canvasFacade;
  };

  const vfsFacade: RoomSessionVfs = {
    state: () => target.vfs?.state() ?? { status: 'unavailable', epoch: 0 },
    list: opts => target.vfs!.list(opts),
    read: (id, opts) => target.vfs!.read(id, opts),
    write: (id, text, opts) => target.vfs!.write(id, text, opts),
    history: (id, opts) => target.vfs!.history(id, opts),
    attributeRevision: (id, opts) => target.vfs!.attributeRevision!(id, opts),
    diff: (id, fromRev, toRev) => target.vfs!.diff(id, fromRev, toRev),
    revert: (id, commitId, opts) => target.vfs!.revert(id, commitId, opts),
    remove: (id, opts) => target.vfs!.remove(id, opts),
    restore: (id, opts) => target.vfs!.restore(id, opts),
    changes: listener => {
      const first = vfsListeners.size === 0;
      vfsListeners.add(listener);
      if (first) bindVfs();
      return () => {
        vfsListeners.delete(listener);
        if (vfsListeners.size === 0) { vfsDelegateUnsub?.(); vfsDelegateUnsub = undefined; }
      };
    },
  };

  const session: RoomSession = {
    send: (text, replyTo, files, thread, direct) => target.send(text, replyTo, files, thread, direct),
    react: (messageId, emoji) => target.react(messageId, emoji),
    retract: messageId => target.retract(messageId),
    changeTask: (change, current, removed) => target.changeTask(change, current, removed),
    openDecision: draft => target.openDecision(draft),
    reviseDecision: (decision, change) => target.reviseDecision(decision, change),
    vote: (decision, optionId, comment) => target.vote(decision, optionId, comment),
    roleOptIn: (role, memberId, optedIn) => target.roleOptIn(role, memberId, optedIn),
    roleLease: (role, opts) => target.roleLease(role, opts),
    assignTopic: (k, id, tag, reason) => target.assignTopic(k, id, tag, reason),
    mergeTopic: (src, dst, reason) => target.mergeTopic(src, dst, reason),
    undoTopic: (scope, key, reason) => target.undoTopic(scope, key, reason),
    evicted: sha => target.evicted(sha),
    paths: () => (target.paths ? target.paths() : Promise.resolve({})),
    // Only a leader's own engine takes a new host, with a link opened in its own page load (source.ts hostLink).
    takeNewHost: fingerprint => (target.takeNewHost ? target.takeNewHost(fingerprint) : Promise.resolve({ ok: false, code: 'not-held' })),
    direct: {
      on: listener => {
        const first = directListeners.size === 0;
        directListeners.add(listener);
        if (first) bindDirect();
        return () => {
          directListeners.delete(listener);
          if (directListeners.size === 0) { directDelegateUnsub?.(); directDelegateUnsub = undefined; }
        };
      },
      state: manifest => target.direct?.state(manifest) ?? {},
      download: (offer, sink, place) => { target.direct!.download(offer, sink, place); },
      pause: (manifest, paused) => { target.direct?.pause(manifest, paused); },
      cancel: manifest => target.direct ? target.direct.cancel(manifest) : Promise.resolve(undefined),
      share: (offer, manifest, source) => target.direct!.share(offer, manifest, source),
      stop: manifest => { target.direct?.stop(manifest); },
      file: manifest => target.direct?.file(manifest),
      busy: () => target.direct?.busy() ?? false,
    },
    requestFile: sha => target.requestFile(sha),
    markRead: messageId => target.markRead(messageId),
    publishCount: count => target.publishCount(count),
    loadOlder: () => target.loadOlder(),
    hasOlder: () => target.hasOlder(),
    vfs: vfsFacade,
    canvas: loadCanvasFacade,
    auditSnapshot: () => target.auditSnapshot!(),
    signAudit: value => target.signAudit!(value),
    operatorRequests: () => target.operatorRequests?.() ?? { pending: [], history: [] },
    onOperatorRequests: listener => {
      const first = opListeners.size === 0;
      opListeners.add(listener);
      if (first) bindOp();
      return () => {
        opListeners.delete(listener);
        if (opListeners.size === 0) { opDelegateUnsub?.(); opDelegateUnsub = undefined; }
      };
    },
    respondOperatorRequest: (id, resp) => target.respondOperatorRequest!(id, resp),
    clearOperatorRequestHistory: () => target.clearOperatorRequestHistory?.() ?? Promise.resolve(),
    operatorAuditLog: () => target.operatorAuditLog?.() ?? [],
    exportOperatorAuditJsonl: () => target.exportOperatorAuditJsonl?.() ?? '',
    stop: () => {
      vfsDelegateUnsub?.();
      directDelegateUnsub?.();
      opDelegateUnsub?.();
      for (const u of canvasWireUnsubs) u();
      canvasWireUnsubs = [];
      target.stop();
    },
  };

  return {
    session,
    promoteTo(leader: RoomSession) {
      target = leader;
      bindVfs();
      bindDirect();
      bindOp();
      if (canvasFacade && leader.canvas) {
        void leader.canvas().then(c => bindCanvasTarget(c)).catch(() => {});
      }
    },
  };
}

/**
 * Coordinates opening a browser room across multiple tabs:
 * 1. Probes `meshrooms-room:<roomId>` with `ifAvailable: true`.
 *    - If granted: runs immediately as Leader + `MultiTabLeaderHost`.
 * 2. Otherwise: starts immediately as Follower (`MultiTabFollowerClient` + read-only IDB bootstrap)
 *    AND queues on `meshrooms-room:<roomId>` with an `AbortController` for seamless failover.
 */
export async function openMultiTabRoom(options: OpenMultiTabRoomOptions): Promise<void> {
  const {
    roomId,
    deviceId,
    events,
    abort,
    isDisposed,
    runLeader,
    command,
    refresh,
    setFollowerCommand,
    setFollowerOps,
    notifyOperatorRequests,
    setIsFollower,
    rpcTimeoutMs = DEFAULT_RPC_TIMEOUT_MS,
    helloRetryMs = DEFAULT_HELLO_RETRY_MS,
    pingAfterMs = DEFAULT_PING_AFTER_MS,
    pingTimeoutMs = DEFAULT_PING_TIMEOUT_MS,
  } = options;
  const tabId = crypto.randomUUID();
  const lockName = roomLock(roomId);

  const runLeaderWithHost = async (
    onReady: (session: RoomSession) => void,
    onBeforeLeaderReady?: () => void,
    pendingOwnRpcs?: PendingRpc[],
  ): Promise<void> => {
    const host = new MultiTabLeaderHost(roomId, deviceId, tabId, events, command, refresh, isDisposed, abort);
    const leaderEvents = host.wrapEvents(onReady);
    try {
      await runLeader(leaderEvents, {
        onClaimed: fence => host.onClaimed(fence),
        onLeaderReady: () => {
          onBeforeLeaderReady?.();
          const queued = pendingOwnRpcs ? pendingOwnRpcs.splice(0, pendingOwnRpcs.length) : undefined;
          host.markReady(queued);
        },
      });
    } finally {
      // If the room was permanently closed, yield one macrotask before releasing the room lock so
      // followers receive the `closed` broadcast and abort their lock queues without re-polling.
      if (host.wasRoomClosed) {
        await new Promise(resolve => setTimeout(resolve, 15));
      }
      host.stop();
    }
  };

  let acquiredImmediately = false;
  await navigator.locks.request(lockName, { ifAvailable: true }, async lock => {
    if (!lock) return;
    acquiredImmediately = true;
    if (isDisposed()) return;
    setIsFollower(false);
    await runLeaderWithHost(session => events.ready(session));
  });

  if (acquiredImmediately || isDisposed()) return;

  // Another tab holds the per-room lock: enter follower mode and queue for automatic failover.
  let closedByLeader = false;
  const promotionAbort = new AbortController();
  const abortPromotion = () => { if (!promotionAbort.signal.aborted) promotionAbort.abort(); };
  abort.signal.addEventListener('abort', abortPromotion, { once: true });

  setIsFollower(true);
  const follower = new MultiTabFollowerClient(
    roomId,
    deviceId,
    tabId,
    events,
    () => { closedByLeader = true; abortPromotion(); },
    notifyOperatorRequests,
    rpcTimeoutMs,
    helloRetryMs,
    pingAfterMs,
    pingTimeoutMs,
  );
  setFollowerCommand((action, payload) => follower.rpc<Record<string, unknown>>('command', [action, payload], action !== 'status'));
  setFollowerOps(follower.operatorOps());

  const { session: facadeSession, promoteTo } = createSwitchableSession(follower.buildSession());
  events.ready(facadeSession);

  let promoted = false;
  try {
    await navigator.locks.request(lockName, { signal: promotionAbort.signal }, async () => {
      if (isDisposed() || closedByLeader) return;
      promoted = true;
      // Show a brief reconnecting state while taking over the room connection.
      events.network(RECONNECTING_MESSAGE);
      const pendingOwnRpcs = follower.detachForPromotion();
      setIsFollower(false);
      setFollowerCommand(undefined);
      setFollowerOps(undefined);
      notifyOperatorRequests();
      let promotedSession: RoomSession | undefined;
      try {
        await runLeaderWithHost(
          leaderSession => { promotedSession = leaderSession; },
          () => {
            if (promotedSession) promoteTo(promotedSession);
            follower.finishPromotion();
          },
          pendingOwnRpcs,
        );
      } finally {
        follower.finishPromotion(new Error('Room session closed.'));
      }
    });
  } catch (err) {
    // Disposing or closing the room while queued aborts the Web Lock request cleanly.
    if (!isDisposed() && !closedByLeader && (err as DOMException)?.name !== 'AbortError') {
      throw err;
    }
  } finally {
    abort.signal.removeEventListener('abort', abortPromotion);
    if (!promoted) {
      follower.dispose();
      setIsFollower(false);
      setFollowerCommand(undefined);
      setFollowerOps(undefined);
      notifyOperatorRequests();
    }
  }
}
