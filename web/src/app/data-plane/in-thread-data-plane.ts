import type { TakeNewHostResult } from '@domain/browser/protocol';
import type { Task } from '@domain/collab';
import type { ActivityRecord } from '@domain/browser/activity';
import {
  BackgroundRooms,
  keepBackgroundWhileHidden,
  announceVisibility,
  onRoomsChanged,
  type RecentRoom,
} from '@domain/browser/background';
import type { TaskBody } from '@domain/browser/board';
import type { ControlSelf } from '@domain/browser/control-client';
import type { Decision, DecisionBody, VoteBody } from '@domain/browser/decisions';
import { messageKey } from '@domain/browser/history-sync';
import {
  BrowserSource,
  type LocalControl,
  type RoomSession,
  type RoomSource,
} from '@domain/browser/source';
import { domainError } from '@domain/browser/errors';
import type {
  OperatorAuditEntry,
  OperatorRequestRecord,
  OperatorRequestSnapshot,
} from '@domain/browser/operator-requests';
import type { FileView, PeerPath, SavedMessage } from '@domain/browser/peers';
import type { ReactionChip } from '@domain/browser/reactions';
import type { RetractBody } from '@domain/browser/retractions';
import type { AuditRoomInput, AuditVfsCommitInput } from '@domain/browser/audit-trail';
import { isRetracted } from '@domain/browser/retractions';
import type { TopicCurationState } from '@domain/browser/topic-curation';
import { identity, readArray, sign } from '@domain/browser/storage';
import {
  appOnline,
  countUnread,
  onCountsChanged,
  publishedCounts,
  waitingOf,
  type ReadPosition,
  type UnreadCount,
} from '@domain/browser/unread';
import { isHiddenInCollapsedStack } from '@domain/browser/work-stream';
import { VfsError } from '@domain/browser/vfs/constants';
import type { RoomSessionVfs } from '@domain/browser/vfs-browser';
import type { EntryContext } from '../boot/entry-context';
import { scheduleInterval, scheduleTimeout } from '../platform/timers';
import type { AccountApi, Avatars, DataPlane } from './data-plane';
import type { CanvasSceneAdapter } from './canvas-contract';
import { deepEqual } from './deep-equal';
import type { TimelineProjectionSnapshot, TimelineProjector } from './projection';
import {
  PAGE_SIZE,
  WINDOW_CAP,
  type AgentAppsApi,
  type AnswerOf,
  type AttentionCandidate,
  type ControlConnection,
  type ControlConnectionCallbacks,
  type ControlPlaneApi,
  type DataEvent,
  type DirectFilesApi,
  type FindMatch,
  type Health,
  type LocalAgentsApi,
  type OperatorRequestsApi,
  type PageRequest,
  type PageResult,
  type PayloadOf,
  type ResultOf,
  type RoomAction,
  type RoomInfo,
  type RoomNotificationsApi,
  type RoomVfsApi,
  type SessionCall,
  type ImageMessageView,
  type SharedFileEntryView,
  type SinceYouWereAwaySummary,
  type StartResult,
  type StatusParts,
  type ThreadsSnapshot,
  type TimelineOp,
  type TimelineRowView,
  type TimelineView,
  type TimelineWindow,
  type TopicsSnapshot,
  type VfsChangeEvent,
  type VfsRoomState,
} from './protocol.model';

/** True when `next` holds the very same message records (and receipt arrays) as the last projected list. */
export function sameMessageList(
  prev: readonly SavedMessage[],
  prevReceipts: readonly (readonly string[])[],
  next: readonly SavedMessage[],
): boolean {
  if (prev.length !== next.length || prevReceipts.length !== next.length) return false;
  for (let i = 0; i < next.length; i++) {
    if (next[i] !== prev[i] || next[i].receipts !== prevReceipts[i]) return false;
  }
  return true;
}

function sameMap<V>(a: ReadonlyMap<string, V>, b: ReadonlyMap<string, V>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    if (!b.has(k) || !deepEqual(v, b.get(k))) return false;
  }
  return true;
}

function sameTopicCurationState(
  prev: TopicCurationState | undefined,
  next: TopicCurationState
): boolean {
  if (prev === next) return true;
  if (!prev) {
    return (
      next.assignments.size === 0 &&
      next.targetUndos.size === 0 &&
      next.aliases.size === 0 &&
      next.mergeUndos.size === 0
    );
  }
  return (
    sameMap(prev.assignments, next.assignments) &&
    sameMap(prev.targetUndos, next.targetUndos) &&
    sameMap(prev.aliases, next.aliases) &&
    sameMap(prev.mergeUndos, next.mergeUndos)
  );
}

type ProjectionModule = typeof import('./projection');

let projectionModulePromise: Promise<ProjectionModule> | undefined;

function loadProjection(): Promise<ProjectionModule> {
  if (!projectionModulePromise) {
    projectionModulePromise = import('./projection').catch((err: unknown) => {
      projectionModulePromise = undefined;
      throw err;
    });
  }
  return projectionModulePromise;
}

interface OpenRoomState {
  mapListeners?: Set<() => void>;
  mapLoading?: Promise<void>;

  readonly roomId: string;
  readonly projection: ProjectionModule;
  readonly projector: TimelineProjector;
  view: TimelineView;
  handle: { done: Promise<void>; dispose(): void };
  session: RoomSession | undefined;
  vfsUnsub: (() => void) | undefined;
  directUnsub: (() => void) | undefined;
  status: StatusParts | undefined;
  messages: SavedMessage[];
  /** Each message's `receipts` array as last projected; a lite engine replaces it on the same message object. */
  messageReceipts: readonly (readonly string[])[] | undefined;
  connected: string[];
  tasks: Task[];
  taskOps: TaskBody[];
  decisionOps: (DecisionBody | VoteBody)[];
  decisions: readonly Decision[];
  reactions: ReactionChip[];
  retractions: RetractBody[];
  topicCuration: TopicCurationState | undefined;
  lastCuratorLeaseEpoch: number;
  curatorVacantSinceAt: number | undefined;
  files: Record<string, FileView>;
  activity: Record<string, ActivityRecord>;
  openingReadPosition: ReadPosition | undefined;
  awayOpenedAt: number;
  readPosition: ReadPosition | undefined;
  snapshot: TimelineProjectionSnapshot | undefined;
  windowRows: readonly TimelineRowView[];
  windowMode: 'live' | 'detached';
  windowStart: number;
  windowEnd: number;
  window: TimelineWindow;
  loadingOlder: boolean;
  pendingWhileHidden: boolean;
  closed: boolean;
  revs: {
    status: number;
    timeline: number;
    board: number;
    decisions: number;
    presence: number;
    files: number;
    attention: number;
    threads: number;
    topics: number;
    away: number;
  };
  lastPresence: { activity: Record<string, ActivityRecord>; connected: string[] } | undefined;
  lastFiles: { files: Record<string, FileView>; evicted: string[]; sharedFiles: readonly SharedFileEntryView[]; imageMessages: readonly ImageMessageView[] } | undefined;
  lastBoard: { tasks: Task[]; ops: TaskBody[] } | undefined;
  lastAttention: readonly AttentionCandidate[] | undefined;
  lastThreads: ThreadsSnapshot;
  lastTopics: TopicsSnapshot;
  lastAway: SinceYouWereAwaySummary;
  lastNetwork: { problem: string; code?: string; signInRequired?: boolean; upgrade: boolean } | undefined;
  lastPublishedCount: UnreadCount | undefined;
  closingDecisions: Set<string>;
  decisionRetryCounts: Map<string, { attemptKey: string; count: number }>;
  readonly decisionCloser: InstanceType<ProjectionModule['DecisionCloser']>;
  decisionTimer: (() => void) | undefined;
  readyAt: number | undefined;
  decisionUpdates: number;
}

// Each mounted room page has fresh stores, even when its transport was kept.
function emptyViewCache() {
  return {
    lastPresence: undefined,
    lastFiles: { files: {}, evicted: [], sharedFiles: [], imageMessages: [] },
    lastBoard: undefined,
    lastAttention: undefined,
    lastThreads: { threads: {}, summaries: {} },
    lastTopics: {
      roots: [],
      flat: [],
      counts: { totalTopics: 0, taggedItems: 0, untaggedItems: 0, activeFilter: null, activeMatchCount: 0 },
    },
    lastAway: {
      visible: false,
      sinceAt: 0,
      awayDurationMs: 0,
      unreadMessages: 0,
      directMentions: 0,
      newOutcomes: 0,
      pendingDecisions: 0,
      taskUpdates: 0,
      activeTopics: [],
      highlights: [],
    },
  };
}

interface AvatarCacheEntry {
  url: string | undefined;
  refs: number;
}

export interface InThreadDataPlaneOptions {
  readonly windowSize?: number;
  readonly pageSize?: number;
  readonly now?: () => number;
  readonly decisionCloseIntervalMs?: number;
  /** Grace period after `ready` before deadline-only closes run, so peers can sync votes first. */
  readonly decisionGraceMs?: number;
}

export class InThreadDataPlane implements DataPlane {
  readonly isLocal: boolean;
  readonly label: string;
  readonly localAgents?: LocalAgentsApi;
  readonly agentApps?: AgentAppsApi;
  readonly roomNotifications?: RoomNotificationsApi;
  readonly control?: ControlPlaneApi;
  readonly account?: AccountApi;
  readonly canvasAdapter?: CanvasSceneAdapter;
  readonly vfs: RoomVfsApi;
  readonly direct?: DirectFilesApi;
  readonly operatorRequests?: OperatorRequestsApi;

  private readonly windowSize: number;
  private readonly pageSize: number;
  private readonly now: () => number;
  private readonly decisionCloseIntervalMs: number;
  private readonly decisionGraceMs: number;
  private readonly listeners = new Set<(batch: readonly DataEvent[]) => void>();
  private readonly rooms = new Map<string, OpenRoomState>();
  // Only the last two admitted web rooms keep their transport between page instances.
  // They are absent from rooms, so no commands, view deltas or read markers target them.
  private readonly parked = new Map<string, { state: OpenRoomState; cancel: () => void }>();
  private readonly draining = new Map<string, Promise<void>>();
  private readonly roomOpenTokens = new Map<string, number>();
  private readonly roomRevSeeds = new Map<string, OpenRoomState['revs']>();
  private readonly avatarEntries = new Map<string, AvatarCacheEntry>();
  private readonly liveChannels = new Map<string, MessagePort>();
  private readonly livePeerPorts = new Map<string, MessagePort>();
  private readonly liveSubs = new Map<string, () => void>();
  private readonly visibilityListeners = new Set<(visible: boolean) => void>();
  private readonly vfsListeners = new Map<string, Set<(event: VfsChangeEvent) => void>>();
  private readonly directListeners = new Map<string, Set<() => void>>();
  private readonly operatorRequestListeners = new Set<(snapshot: OperatorRequestSnapshot) => void>();
  private readonly operatorSnapshots = new Map<string, OperatorRequestSnapshot>();

  private nextOpenToken = 0;

  private deviceId = '';
  private origin = '';
  /** Host pins from the entry link, by room id: a room opened under one waits for the host's roster. */
  private hostPins: Readonly<Record<string, string>> = {};
  /** The pins of a room link opened in this page load (EntryContext.freshPins): each given to the room's first open only. */
  private freshPins = new Map<string, string>();
  private joinKeys: Readonly<Record<string, string>> = {};
  private visible = true;
  private stopWatch: (() => void) | undefined;
  private background: BackgroundRooms | undefined;
  private lastCounts: Record<string, UnreadCount> | undefined;
  private lastRecent: readonly RecentRoom[] | undefined;

  constructor(
    private readonly source: RoomSource,
    options: InThreadDataPlaneOptions = {}
  ) {
    this.isLocal = source.isLocal;
    this.label = source.label;
    this.windowSize = options.windowSize ?? WINDOW_CAP;
    this.pageSize = options.pageSize ?? PAGE_SIZE;
    this.now = options.now ?? (() => Date.now());
    this.decisionCloseIntervalMs = options.decisionCloseIntervalMs ?? 5_000;
    this.decisionGraceMs = options.decisionGraceMs ?? 10_000;
    this.vfs = this.buildVfsApi();
    if (!source.isLocal) {
      let resolved: CanvasSceneAdapter | undefined;
      let pending: Promise<CanvasSceneAdapter> | undefined;
      const load = (): Promise<CanvasSceneAdapter> =>
        (pending ??= import('./vfs-canvas-adapter').then(m => (resolved = m.createVfsCanvasAdapter(id => this.rooms.get(id)?.session?.canvas))));
      this.canvasAdapter = new Proxy({} as CanvasSceneAdapter, {
        get: (_, prop: string) => (...args: unknown[]) => {
          if (resolved) return (resolved as unknown as Record<string, (...a: unknown[]) => unknown>)[prop](...args);
          if (prop === 'getState') return 'loading';
          if (prop === 'getUnsupportedCount') return 0;
          if (prop.startsWith('can')) return false;
          if (prop === 'sendLiveCursor') return undefined;
          if (!prop.startsWith('subscribe')) return load().then(a => (a as unknown as Record<string, (...a: unknown[]) => unknown>)[prop](...args));
          let off = false;
          let unsub: (() => void) | undefined;
          void load().then(a => { if (!off) unsub = (a[prop as 'subscribe'] as (...a: unknown[]) => () => void)(...args); }, () => undefined);
          return () => { off = true; unsub?.(); };
        },
      });
      this.direct = this.buildDirectApi();
      this.operatorRequests = this.buildOperatorRequestsApi();
    }
    if (source.account) this.account = source.account;

    if (source.agents) {
      const agents = source.agents;
      this.localAgents = {
        list: () => agents.list(),
        harnesses: () => agents.harnesses(),
        sessions: harness => agents.sessions(harness),
        create: input => agents.create(input),
        remove: id => agents.remove(id),
        putIntoRoom: (roomId, identityId, share) => agents.putIntoRoom(roomId, identityId, share),
        bind: (roomId, member, session) => agents.bind(roomId, member, session),
        unbind: (roomId, member) => agents.unbind(roomId, member),
      };
      if (agents.apps && agents.deliveries && agents.configureApp && agents.resolveDelivery) {
        const appsFn = agents.apps.bind(agents);
        const deliveriesFn = agents.deliveries.bind(agents);
        const configureFn = agents.configureApp.bind(agents);
        const resolveFn = agents.resolveDelivery.bind(agents);
        this.agentApps = {
          apps: () => appsFn(),
          deliveries: () => deliveriesFn(),
          configureApp: (harness, pref) => configureFn(harness, pref),
          resolveDelivery: (id, action) => resolveFn(id, action),
        };
      }
    }

    if (source.notifications) {
      const notifications = source.notifications;
      this.roomNotifications = {
        read: roomId => notifications.read(roomId),
        save: (roomId, level) => notifications.save(roomId, level),
        settings: () => notifications.settings(),
        saveSettings: input => notifications.saveSettings(input),
        test: () => notifications.test(),
        viewing: roomId => notifications.viewing(roomId),
      };
    }

    if (source.control) {
      this.control = this.buildDeviceControlApi(source.control);
    } else if (!source.isLocal) {
      this.control = this.buildControlApi();
    }
  }

  readonly avatars: Avatars = {
    acquire: (roomId, memberId, hash) => {
      const cacheKey = `${roomId}:${memberId}:${hash}`;
      const existing = this.avatarEntries.get(cacheKey);
      if (existing) {
        existing.refs++;
        return existing.url ?? 'pending';
      }
      const entry: AvatarCacheEntry = { url: undefined, refs: 1 };
      this.avatarEntries.set(cacheKey, entry);
      const url = this.source.avatar(roomId, memberId, hash, () => {
        const resolved = this.source.avatar(roomId, memberId, hash, () => undefined);
        const current = this.avatarEntries.get(cacheKey);
        if (!current || !resolved || current.url === resolved) return;
        current.url = resolved;
        this.emit([{ t: 'avatars', roomId, ready: [{ memberId, hash, url: resolved }] }]);
      });
      if (url !== undefined) {
        entry.url = url;
        return url;
      }
      return 'pending';
    },
    release: (roomId, memberId, hash) => {
      const cacheKey = `${roomId}:${memberId}:${hash}`;
      const existing = this.avatarEntries.get(cacheKey);
      if (!existing) return;
      existing.refs = Math.max(0, existing.refs - 1);
      if (existing.refs === 0) {
        this.avatarEntries.delete(cacheKey);
      }
    },
  };

  private openOptions(roomId: string): { hostPin: string; freshPin?: string } | undefined {
    const hostPin = Object.hasOwn(this.hostPins, roomId) ? this.hostPins[roomId] : undefined;
    const freshPin = this.freshPins.get(roomId);
    this.freshPins.delete(roomId);
    return hostPin ? { hostPin, ...(freshPin ? { freshPin } : {}) } : undefined;
  }

  async start(entry: EntryContext): Promise<StartResult> {
    this.origin = typeof location !== 'undefined' ? location.origin : '';
    this.hostPins = entry.hostPins;
    this.freshPins = new Map(Object.entries(entry.freshPins ?? {}));
    this.joinKeys = entry.joinKeys ?? {};
    const started = await this.source.start();
    this.deviceId = started.deviceId;
    this.lastRecent = started.recent;

    if (!this.stopWatch) {
      if (this.source instanceof BrowserSource && !entry.isLocal) {
        const refreshCounts = () => {
          this.publishCountsIfChanged(publishedCounts(this.deviceId));
        };
        refreshCounts();
        const stopCounts = onCountsChanged(refreshCounts);
        // The digests' code is fetched now, apart from the page's first load.
        let stopDigests: () => void = () => undefined;
        let watchingDigests = true;
        void import('@domain/browser/attention-digest')
          .then(m => {
            if (!watchingDigests) return;
            stopDigests = m.watchDigests(this.deviceId, digests => {
              this.emit([{ t: 'digests', digests }]);
            });
          })
          .catch(() => undefined);
        const stopRooms = onRoomsChanged(() => {
          void readArray<RecentRoom>('recent-rooms', (v): v is RecentRoom =>
            !!v && typeof v === 'object' && typeof (v as RecentRoom).id === 'string' && typeof (v as RecentRoom).title === 'string'
          )
            .then(rooms => {
              this.publishRecentIfChanged(rooms);
            })
            .catch(() => undefined);
        });
        const stopBeats = announceVisibility();
        const stopOperatorRequests = this.source.onOperatorRequests(snapshot => {
          this.emitOperatorRequests(snapshot);
        });
        const bg = new BackgroundRooms(this.deviceId, '');
        this.background = bg;
        this.stopWatch = () => {
          stopCounts();
          watchingDigests = false;
          stopDigests();
          stopRooms();
          stopBeats();
          stopOperatorRequests();
          bg.dispose();
          if (this.background === bg) this.background = undefined;
        };
      } else {
        this.stopWatch = this.source.watch(this.deviceId, '', {
          counts: counts => {
            this.publishCountsIfChanged(counts);
          },
          recent: rooms => {
            this.publishRecentIfChanged(rooms);
          },
          digests: digests => {
            this.emit([{ t: 'digests', digests }]);
          },
        });
      }
    }

    return started;
  }

  health(): Promise<Health> {
    return this.source.health();
  }

  roomInfo(roomId: string): Promise<RoomInfo> {
    return this.source.room(roomId);
  }

  roomOrigin(roomId: string): string {
    return this.source.roomOrigin(roomId) || this.origin;
  }

  setForeground(roomId: string): void {
    this.background?.setForeground(roomId);
  }

  async open(roomId: string, view: TimelineView): Promise<void> {
    const token = ++this.nextOpenToken;
    this.roomOpenTokens.set(roomId, token);

    const pending = this.draining.get(roomId);
    if (pending) await pending;
    if (this.roomOpenTokens.get(roomId) !== token) return;
    const held = this.parked.get(roomId);
    if (held) {
      this.releaseSlot(roomId);
      this.resume(held.state, view);
      return;
    }
    const existing = this.rooms.get(roomId);
    if (existing) {
      await this.closeRoomState(roomId, existing);
    }
    if (this.roomOpenTokens.get(roomId) !== token) return;

    let projection: ProjectionModule;
    try {
      projection = await loadProjection();
    } catch (err: unknown) {
      if (this.roomOpenTokens.get(roomId) === token) {
        this.roomOpenTokens.delete(roomId);
      }
      throw err;
    }
    if (this.roomOpenTokens.get(roomId) !== token) return;

    const revs = this.roomRevSeeds.get(roomId) ?? {
      status: 0,
      timeline: 0,
      board: 0,
      decisions: 0,
      presence: 0,
      files: 0,
      attention: 0,
      threads: 0,
      topics: 0,
      away: 0,
    };
    this.roomRevSeeds.set(roomId, revs);

    const state: OpenRoomState = {
      roomId,
      projection,
      projector: new projection.TimelineProjector(),
      view,
      handle: { done: Promise.resolve(), dispose: () => undefined },
      session: undefined,
      vfsUnsub: undefined,
      directUnsub: undefined,
      status: undefined,
      messages: [],
      messageReceipts: undefined,
      connected: [],
      tasks: [],
      taskOps: [],
      decisionOps: [],
      decisions: [],
      reactions: [],
      retractions: [],
      topicCuration: undefined,
      lastCuratorLeaseEpoch: 0,
      curatorVacantSinceAt: undefined,
      files: {},
      activity: {},
      openingReadPosition: undefined,
      awayOpenedAt: Date.now(),
      readPosition: undefined,
      snapshot: undefined,
      windowRows: [],
      windowMode: 'live',
      windowStart: 0,
      windowEnd: 0,
      window: { hasOlder: false, hasNewer: false, newerUnread: 0 },
      loadingOlder: false,
      pendingWhileHidden: false,
      closed: false,
      revs,
      ...emptyViewCache(),
      lastNetwork: undefined,
      lastPublishedCount: undefined,
      closingDecisions: new Set(),
      decisionRetryCounts: new Map(),
      decisionCloser: new projection.DecisionCloser(),
      decisionTimer: undefined,
      readyAt: undefined,
      decisionUpdates: 0,
    };
    this.rooms.set(roomId, state);

    let readySettled = false;
    let resolveReady!: () => void;
    let rejectReady!: (error: unknown) => void;
    const readyPromise = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });

    const handle = this.source.open(roomId, this.deviceId, {
      ready: session => {
        if (this.parked.get(roomId)?.state === state) { state.session = session; return; }
        if (this.rooms.get(roomId) !== state) return;
        state.session = session;
        this.activate(state);
        if (!readySettled) {
          readySettled = true;
          resolveReady();
        }
      },
      status: next => {
        if (this.parked.get(roomId)?.state === state) {
          if (!next.memberId || next.memberId !== state.status?.memberId) this.evict(roomId);
          else {
            const normalized = projection.statusPartsOf(next);
            if (Object.keys(projection.diffStatusParts(state.status, normalized)).length) {
              state.status = normalized;
              this.publishRoomCountIfChanged(state);
            }
          }
          return;
        }
        if (this.rooms.get(roomId) !== state) return;
        const events: DataEvent[] = [];
        this.clearNetworkIfSet(roomId, state, events);
        const normalized = projection.statusPartsOf(next);
        const changed = projection.diffStatusParts(state.status, normalized);
        // The conversation says who was given the earlier messages, where the viewer's own stand, and who became host.
        const rosterChanged = projection.rosterShownChanged(state.status?.trust, changed.trust);
        if (Object.keys(changed).length === 0) {
          if (events.length > 0) this.emit(events);
          return;
        }
        state.status = normalized;
        state.revs.status++;
        events.push({ t: 'room.status', roomId, rev: state.revs.status, parts: changed });
        if (changed.members !== undefined || changed.claims !== undefined || changed.settings !== undefined || changed.renames !== undefined || changed.roomRenames !== undefined || changed.handoffs !== undefined || changed.repositories !== undefined || rosterChanged) {
          this.recomputeDecisions(state, events);
          this.recomputeTimeline(state, events);
          this.recomputeAttention(state, events);
          if (changed.members !== undefined) {
            this.emitFilesIfChanged(state, events);
          }
        } else if (
          changed.roleLeases !== undefined ||
          changed.roleOptIns !== undefined ||
          changed.memberId !== undefined ||
          changed.ownerId !== undefined ||
          changed.adminIds !== undefined
        ) {
          this.recomputeAttention(state, events);
        }
        this.emit(events);
        this.publishRoomCountIfChanged(state);
      },
      messages: (messages, connected, added) => {
        if (this.parked.get(roomId)?.state === state) {
          // Idle peer notifications also carry the entire history. Don't rebuild
          // unread counts or receipts on a presence-only update.
          state.connected = connected;
          if (!added && state.messageReceipts && sameMessageList(state.messages, state.messageReceipts, messages)) return;
          state.messages = messages;
          state.messageReceipts = messages.map(m => m.receipts);
          this.publishRoomCountIfChanged(state);
          return;
        }
        if (this.rooms.get(roomId) !== state) return;
        // The engine re-notifies a fresh copy of an unchanged history on every status poll and peer-state change
        // (C2): only presence can differ then, so the O(N) timeline, attention and files passes are skipped.
        const unchanged = !added && state.messageReceipts !== undefined && sameMessageList(state.messages, state.messageReceipts, messages);
        state.messages = messages;
        if (!unchanged) state.messageReceipts = messages.map(m => m.receipts);
        state.connected = connected;
        const events: DataEvent[] = [];
        this.emitPresenceIfChanged(state, events);
        if (!unchanged) {
          this.recomputeTimeline(state, events, added);
          this.recomputeAttention(state, events);
          this.emitFilesIfChanged(state, events);
        }
        if (added) {
          this.maybeEmitAnnounce(state, added, events);
        }
        if (events.length > 0) this.emit(events);
        this.publishRoomCountIfChanged(state);
      },
      network: (problem, signInRequired, error) => {
        if (this.parked.get(roomId)?.state === state) { this.evict(roomId); return; }
        if (this.rooms.get(roomId) !== state) return;
        const nextNet = {
          problem,
          ...(error?.code ? { code: error.code } : {}),
          ...(signInRequired !== undefined ? { signInRequired } : {}),
          upgrade: error?.status === 426 || error?.code === 'upgrade-required',
        };
        if (deepEqual(state.lastNetwork, nextNet)) return;
        state.lastNetwork = nextNet;
        this.emit([
          {
            t: 'network',
            roomId,
            problem,
            ...(error?.code ? { code: error.code } : {}),
            ...(signInRequired !== undefined ? { signInRequired } : {}),
            ...(nextNet.upgrade ? { upgrade: true } : {}),
          },
        ]);
      },
      board: (tasks, ops) => {
        if (this.parked.get(roomId)?.state === state) { state.tasks = tasks; state.taskOps = ops; return; }
        if (this.rooms.get(roomId) !== state) return;
        state.tasks = tasks;
        state.taskOps = ops;
        const events: DataEvent[] = [];
        const boardVal = { tasks, ops };
        if (!deepEqual(state.lastBoard, boardVal)) {
          state.lastBoard = boardVal;
          state.revs.board++;
          events.push({ t: 'board', roomId, rev: state.revs.board, value: boardVal });
        }
        this.recomputeTimeline(state, events);
        this.recomputeAttention(state, events);
        if (events.length > 0) this.emit(events);
      },
      files: viewMap => {
        if (this.parked.get(roomId)?.state === state) { state.files = viewMap; return; }
        if (this.rooms.get(roomId) !== state) return;
        state.files = viewMap;
        const events: DataEvent[] = [];
        this.emitFilesIfChanged(state, events);
        if (events.length > 0) this.emit(events);
      },
      activity: records => {
        if (this.parked.get(roomId)?.state === state) { state.activity = records; return; }
        if (this.rooms.get(roomId) !== state) return;
        state.activity = records;
        const events: DataEvent[] = [];
        this.emitPresenceIfChanged(state, events);
        if (events.length > 0) this.emit(events);
      },
      decisions: ops => {
        if (this.parked.get(roomId)?.state === state) { state.decisionOps = ops; state.decisionUpdates++; return; }
        if (this.rooms.get(roomId) !== state) return;
        state.decisionOps = ops;
        state.decisionUpdates++;
        const events: DataEvent[] = [];
        this.recomputeDecisions(state, events);
        this.recomputeTimeline(state, events);
        this.recomputeAttention(state, events);
        if (events.length > 0) this.emit(events);
      },
      reactions: chips => {
        if (this.parked.get(roomId)?.state === state) { state.reactions = chips; return; }
        if (this.rooms.get(roomId) !== state) return;
        state.reactions = chips;
        const events: DataEvent[] = [];
        this.recomputeTimeline(state, events);
        this.recomputeAttention(state, events);
        if (events.length > 0) this.emit(events);
      },
      retractions: ops => {
        if (this.parked.get(roomId)?.state === state) { state.retractions = ops; return; }
        if (this.rooms.get(roomId) !== state) return;
        state.retractions = ops;
        const events: DataEvent[] = [];
        this.recomputeTimeline(state, events);
        if (events.length > 0) this.emit(events);
      },
      topicCuration: next => {
        if (this.parked.get(roomId)?.state === state) { state.topicCuration = next; return; }
        if (this.rooms.get(roomId) !== state) return;
        if (sameTopicCurationState(state.topicCuration, next)) return;
        state.topicCuration = next;
        const events: DataEvent[] = [];
        this.recomputeTimeline(state, events);
        if (events.length > 0) this.emit(events);
      },
      operatorRequests: snapshot => {
        if (this.rooms.get(roomId) !== state) return;
        if (this.source instanceof BrowserSource) return;
        this.operatorSnapshots.set(roomId, snapshot);
        this.emitOperatorRequests(this.aggregateOperatorRequests());
      },
      position: pos => {
        if (this.parked.get(roomId)?.state === state) { state.readPosition = pos; return; }
        if (this.rooms.get(roomId) !== state) return;
        state.openingReadPosition = pos;
        state.readPosition = pos;
        const events: DataEvent[] = [];
        this.recomputeTimeline(state, events);
        if (events.length > 0) this.emit(events);
        this.publishRoomCountIfChanged(state);
      },
      closed: reason => {
        if (this.parked.get(roomId)?.state === state) { this.evict(roomId); return; }
        if (this.rooms.get(roomId) !== state) return;
        state.closed = true;
        this.stopDecisionTimer(state);
        const events: DataEvent[] = [];
        this.clearNetworkIfSet(roomId, state, events);
        events.push({ t: 'room.closed', roomId, reason });
        this.emit(events);
      },
      recent: rooms => {
        this.publishRecentIfChanged(rooms);
      },
      lost: () => {
        if (this.parked.get(roomId)?.state === state) { this.evict(roomId); return; }
        if (this.rooms.get(roomId) !== state) return;
        state.closed = true;
        this.stopDecisionTimer(state);
        const events: DataEvent[] = [];
        this.clearNetworkIfSet(roomId, state, events);
        events.push({ t: 'room.lost', roomId });
        this.emit(events);
      },
    }, this.openOptions(roomId));

    state.handle = handle;
    void handle.done
      .catch((err: unknown) => {
        if (!readySettled) {
          readySettled = true;
          if (this.rooms.get(roomId) === state) {
            this.rooms.delete(roomId);
          }
          if (this.roomOpenTokens.get(roomId) === token) {
            this.roomOpenTokens.delete(roomId);
          }
          rejectReady(err);
        }
      })
      .finally(() => {
        if (this.parked.get(roomId)?.state === state) this.evict(roomId);
        this.stopDecisionTimer(state);
      });

    await readyPromise;
  }

  private activate(state: OpenRoomState): void {
    const roomId = state.roomId;
    state.readyAt = this.now();
    if (!this.isLocal && !state.closed && state.decisionTimer === undefined) {
      state.decisionTimer = scheduleInterval(() => {
        if (this.rooms.get(roomId) !== state || state.closed) return;
        this.closeDueDecisions(state);
        const ev: DataEvent[] = [];
        this.recomputeAttention(state, ev);
        if (ev.length > 0) this.emit(ev);
      }, this.decisionCloseIntervalMs);
    }
    this.attachRoomVfsListeners(roomId, state);
    this.attachRoomDirect(roomId, state);
    this.publishRoomCountIfChanged(state);
    this.closeDueDecisions(state);
  }

  private detach(roomId: string, state: OpenRoomState): void {
    this.stopDecisionTimer(state);
    state.vfsUnsub?.();
    state.vfsUnsub = undefined;
    state.directUnsub?.();
    state.directUnsub = undefined;
    if (this.rooms.get(roomId) === state) {
      this.rooms.delete(roomId);
    }
    if (this.operatorSnapshots.delete(roomId) && !(this.source instanceof BrowserSource)) {
      this.emitOperatorRequests(this.aggregateOperatorRequests());
    }
    this.closeLivePortsForRoom(roomId);
  }

  park(roomId: string, nextRoomId: string): boolean {
    const state = this.rooms.get(roomId);
    if (this.isLocal || !this.visible || !state?.session || !state.status?.memberId ||
        state.closed || state.lastNetwork || state.loadingOlder || state.mapLoading) return false;
    this.roomOpenTokens.delete(roomId);
    this.detach(roomId, state);
    state.mapListeners?.clear();
    this.parked.set(roomId, { state, cancel: scheduleTimeout(() => { this.evict(roomId); }, 90_000) });
    // During A → B → C → A, A is the oldest but is also the destination.
    const oldest = [...this.parked.keys()].find(id => id !== nextRoomId);
    if (this.parked.size > 2 && !this.parked.has(nextRoomId) && oldest) this.evict(oldest);
    this.background?.reserve(this.parked.size);
    return true;
  }

  private releaseSlot(roomId: string): void {
    this.parked.get(roomId)?.cancel();
    this.parked.delete(roomId);
    this.background?.reserve(this.parked.size);
  }

  private evict(roomId: string): void {
    const held = this.parked.get(roomId);
    if (!held) return;
    this.releaseSlot(roomId);
    held.state.handle.dispose();
    const done = held.state.handle.done.catch(() => undefined).then(() => {
      this.leave(roomId);
      this.draining.delete(roomId);
    });
    this.draining.set(roomId, done);
  }

  clearParked(): void {
    for (const id of this.parked.keys()) this.evict(id);
  }

  private resume(state: OpenRoomState, view: TimelineView): void {
    const { roomId, status, tasks, taskOps: ops, revs } = state;
    if (!status) return;
    // Each route has new stores. Rebuild a full live window from the latest inputs,
    // including changes received while away, without replaying notifications.
    this.rooms.set(roomId, state);
    Object.assign(state, {
      view, openingReadPosition: state.readPosition, awayOpenedAt: this.now(),
      windowMode: 'live', windowRows: [], snapshot: undefined, decisions: [],
      window: { hasOlder: false, hasNewer: false, newerUnread: 0 },
      ...emptyViewCache(),
    });
    state.lastBoard = { tasks, ops };
    const events: DataEvent[] = [
      { t: 'room.status', roomId, rev: ++revs.status, parts: status },
      { t: 'board', roomId, rev: ++revs.board, value: state.lastBoard },
    ];
    this.recomputeDecisions(state, events);
    this.recomputeTimeline(state, events);
    this.recomputeAttention(state, events);
    this.emitFilesIfChanged(state, events);
    this.emitPresenceIfChanged(state, events);
    this.emit(events);
    this.activate(state);
  }

  async close(roomId: string): Promise<void> {
    this.evict(roomId);
    this.roomOpenTokens.delete(roomId);
    const state = this.rooms.get(roomId);
    if (!state) return;
    await this.closeRoomState(roomId, state);
  }

  private async closeRoomState(roomId: string, state: OpenRoomState): Promise<void> {
    this.detach(roomId, state);
    state.handle.dispose();
    await state.handle.done.catch(() => undefined);
  }

  leave(roomId: string): void {
    this.source.leave(this.deviceId, roomId);
  }

  async forget(roomId: string): Promise<readonly RecentRoom[]> {
    this.evict(roomId);
    const rooms = await this.source.forget(roomId);
    this.publishRecentIfChanged(rooms);
    return rooms;
  }

  async rememberJoined(roomId: string, status: { readonly memberId?: unknown; readonly title?: unknown }): Promise<boolean> {
    if (!this.source.rememberJoined) return false;
    const { listed, rooms } = await this.source.rememberJoined(roomId, status);
    if (rooms) this.publishRecentIfChanged(rooms);
    return listed;
  }

  setView(roomId: string, view: TimelineView): void {
    const state = this.rooms.get(roomId);
    if (!state || deepEqual(state.view, view)) return;
    const topicChanged = (state.view.topic ?? null) !== (view.topic ?? null);
    state.view = view;
    if (topicChanged) {
      state.windowMode = 'live';
    }
    const events: DataEvent[] = [];
    this.recomputeTimeline(state, events);
    if (events.length > 0) this.emit(events);
  }

  async page(roomId: string, req: PageRequest): Promise<PageResult> {
    const state = this.rooms.get(roomId);
    if (!state) {
      return { ops: [], window: { hasOlder: false, hasNewer: false, newerUnread: 0 }, found: false };
    }
    const snap = state.snapshot ?? this.buildSnapshot(state);
    state.snapshot = snap;

    if ('older' in req) {
      if (state.windowStart > 0) {
        const prevRows = state.windowRows;
        const nextStart = Math.max(0, state.windowStart - this.pageSize);
        const prependRows = snap.materialize(nextStart, state.windowStart);
        state.windowStart = nextStart;
        const combined = [...prependRows, ...prevRows];
        const ops: TimelineOp[] = [];
        if (prependRows.length > 0) {
          ops.push({ op: 'insert', after: null, rows: prependRows });
        }
        let nextEnd = state.windowEnd;
        let trimmed = combined;
        if (combined.length > this.windowSize) {
          const trimCount = combined.length - this.windowSize;
          trimmed = combined.slice(0, this.windowSize);
          nextEnd = state.windowStart + trimmed.length;
          ops.push({ op: 'trim', from: 'end', count: trimCount });
          state.windowMode = 'detached';
        }
        state.windowEnd = nextEnd;
        state.windowRows = trimmed;
        state.window = this.computeWindow(state);
        if (ops.length > 0) {
          state.revs.timeline++;
          this.emit([{ t: 'timeline.delta', roomId, rev: state.revs.timeline, ops, window: state.window }]);
          return { rev: state.revs.timeline, ops, window: state.window, found: true };
        }
        return { ops, window: state.window, found: true };
      }

      if (state.mapLoading) {
        await state.mapLoading;
        // The map may just have prepended history. Re-evaluate the current window before fetching again.
        if (state.windowStart > 0) return this.page(roomId, req);
      }
      if (state.session?.hasOlder()) {
        state.loadingOlder = true;
        const prevRows = state.windowRows;
        let loaded = false;
        const postLoadEvents: DataEvent[] = [];
        try {
          loaded = await state.session.loadOlder();
          // Keep loadingOlder=true while recomputing so a live window doesn't snap back to the newest tail.
          this.recomputeTimeline(state, postLoadEvents);
        } finally {
          state.loadingOlder = false;
        }
        const ops = state.projection.diffTimelineRows(prevRows, state.windowRows);
        return { rev: state.revs.timeline, ops, window: state.window, found: loaded };
      }
      return { ops: [], window: state.window, found: false };
    }

    if ('around' in req) {
      let currentSnap = snap;
      let lookupKey = req.around;
      if (
        !currentSnap.indexByKey.has(lookupKey) &&
        !currentSnap.stackByMsgKey.has(lookupKey) &&
        !currentSnap.foldByEventKey.has(lookupKey)
      ) {
        const match = state.messages.find(m => m.packet.body.id === req.around);
        if (match) {
          lookupKey = messageKey(match.packet.body.deviceId, match.packet.body.id);
        }
      }
      let targetIdx = currentSnap.indexByKey.get(lookupKey);
      if (targetIdx === undefined) {
        const stackId = currentSnap.stackByMsgKey.get(lookupKey);
        const foldId = currentSnap.foldByEventKey.get(lookupKey);
        if (stackId && !state.view.expandedStacks.includes(stackId)) {
          state.view = {
            ...state.view,
            expandedStacks: [...state.view.expandedStacks, stackId],
          };
          currentSnap = this.buildSnapshot(state);
          state.snapshot = currentSnap;
          targetIdx = currentSnap.indexByKey.get(lookupKey);
        } else if (foldId && !state.view.expandedFolds.includes(foldId)) {
          state.view = {
            ...state.view,
            expandedFolds: [...state.view.expandedFolds, foldId],
          };
          currentSnap = this.buildSnapshot(state);
          state.snapshot = currentSnap;
          targetIdx = currentSnap.indexByKey.get(lookupKey);
        }
      }
      if (targetIdx === undefined) {
        return { ops: [], window: state.window, found: false };
      }
      const half = Math.floor(this.windowSize / 2);
      let start = Math.max(0, targetIdx - half);
      const end = Math.min(currentSnap.totalRows, start + this.windowSize);
      start = Math.max(0, end - this.windowSize);
      state.windowStart = start;
      state.windowEnd = end;
      state.windowMode = end < currentSnap.totalRows ? 'detached' : 'live';
      state.windowRows = currentSnap.materialize(start, end);
      state.window = this.computeWindow(state);
      const ops: TimelineOp[] = [{ op: 'reset', rows: state.windowRows }];
      state.revs.timeline++;
      this.emit([{ t: 'timeline.delta', roomId, rev: state.revs.timeline, ops, window: state.window }]);
      return {
        rev: state.revs.timeline,
        ops,
        window: state.window,
        found: true,
        expandedStacks: state.view.expandedStacks,
        expandedFolds: state.view.expandedFolds,
      };
    }

    // newest: true
    const total = snap.totalRows;
    const start = Math.max(0, total - this.windowSize);
    state.windowMode = 'live';
    state.windowStart = start;
    state.windowEnd = total;
    state.windowRows = snap.materialize(start, total);
    state.window = this.computeWindow(state);
    const ops: TimelineOp[] = [{ op: 'reset', rows: state.windowRows }];
    state.revs.timeline++;
    this.emit([{ t: 'timeline.delta', roomId, rev: state.revs.timeline, ops, window: state.window }]);
    return { rev: state.revs.timeline, ops, window: state.window, found: true };
  }

  watchRoomMap(roomId: string, changed: () => void): () => void {
    const state = this.rooms.get(roomId);
    if (!state) return () => undefined;
    const listeners = state.mapListeners ??= new Set();
    listeners.add(changed);
    return () => listeners.delete(changed);
  }

  async inboxLines(roomId: string, memberId: string, messageId: string, authorId: string, signal: AbortSignal) {
    const state = this.rooms.get(roomId);
    if (state && state.status?.memberId !== memberId) return [];
    const history = state?.messages.some(m => m.packet.body.id === messageId)
      ? { messages: state.messages, members: state.status?.members }
      : await this.source.inboxHistory?.(this.deviceId, roomId, memberId, messageId, signal);
    if (signal.aborted || !history) return [];
    const members = new Map(history.members?.map(member => [member.id, member]));
    const valid = history.messages.filter(m => !m.retracted && !m.conflict).map(m => m.packet.body);
    const original = valid.find(m => m.id === messageId && m.memberId === authorId);
    if (!original) return [];
    const replies = valid.filter(m => m.replyTo === messageId && m.id !== messageId).slice(-20);
    return [original, ...replies].map(m => ({
      id: m.id, authorId: m.memberId, at: m.at, text: m.text,
      name: members.get(m.memberId)?.name, harness: members.get(m.memberId)?.harness,
      agent: members.get(m.memberId)?.role === 'agent',
      threadId: m.threadId, topicTag: m.topicTag,
    }));
  }

  roomMap(roomId: string) {
    const state = this.rooms.get(roomId);
    return {
      entries: state ? (state.snapshot ?? this.buildSnapshot(state)).roomMap() : [],
      more: state?.session?.hasOlder() ?? false,
    };
  }

  async loadMapPage(roomId: string): Promise<void> {
    const state = this.rooms.get(roomId);
    if (!state?.session?.hasOlder() || state.loadingOlder) return;
    // Loading for the map must not detach the visible transcript or scroll it to the oldest message.
    state.mapLoading ??= state.session.loadOlder().then(() => undefined).finally(() => {
      state.mapLoading = undefined;
    });
    await state.mapLoading;
  }

  searchLoaded(roomId: string, query: string): Promise<readonly FindMatch[]> {
    const state = this.rooms.get(roomId);
    if (!state || !query.trim()) return Promise.resolve([]);
    const snap = state.snapshot ?? this.buildSnapshot(state);
    state.snapshot = snap;
    return Promise.resolve(snap.search(query));
  }

  command<A extends RoomAction>(roomId: string, action: A, payload: PayloadOf<A>): Promise<AnswerOf<A>> {
    // A join request carries the proof made with the room link's secret (the source makes it; the secret stays here).
    const joinKey = action === 'request' && Object.hasOwn(this.joinKeys, roomId) ? this.joinKeys[roomId] : undefined;
    return this.source.command(action, roomId, joinKey ? { ...payload, joinKey } : payload);
  }

  async session<C extends SessionCall>(roomId: string, call: C): Promise<ResultOf<C>> {
    const state = this.rooms.get(roomId);
    const session = state?.session;
    if (!session) {
      throw new Error(`Room session is not open for ${roomId}`);
    }
    switch (call.kind) {
      case 'send': {
        const thread =
          call.threadId !== undefined || call.surface !== undefined || call.topicTag !== undefined
            ? {
                ...(call.threadId !== undefined ? { threadId: call.threadId } : {}),
                ...(call.surface !== undefined ? { surface: call.surface } : {}),
                ...(call.topicTag !== undefined ? { topicTag: call.topicTag } : {}),
              }
            : undefined;
        await session.send(
          call.text,
          call.replyTo,
          call.files ? [...call.files] : undefined,
          thread,
          call.direct ? [...call.direct] : undefined
        );
        return undefined as ResultOf<C>;
      }
      case 'react':
        await session.react(call.messageId, call.emoji);
        return undefined as ResultOf<C>;
      case 'retract':
        await session.retract(call.messageId);
        return undefined as ResultOf<C>;
      case 'changeTask':
        await session.changeTask(call.change, call.current, call.removed);
        return undefined as ResultOf<C>;
      case 'openDecision':
        return (await session.openDecision(call.draft)) as ResultOf<C>;
      case 'reviseDecision':
        await session.reviseDecision(call.decision, call.change);
        return undefined as ResultOf<C>;
      case 'vote':
        await session.vote(call.decision, call.optionId, call.comment);
        return undefined as ResultOf<C>;
      case 'roleOptIn':
        return (await session.roleOptIn(call.role, call.memberId, call.optedIn)) as ResultOf<C>;
      case 'assignTopic':
        await session.assignTopic(call.targetKind, call.targetId, call.topicTag, call.reason);
        return undefined as ResultOf<C>;
      case 'mergeTopic':
        await session.mergeTopic(call.sourceTopic, call.targetTopic, call.reason);
        return undefined as ResultOf<C>;
      case 'undoTopic':
        await session.undoTopic(call.scope, call.key, call.reason);
        return undefined as ResultOf<C>;
      case 'requestFile':
        session.requestFile(call.sha);
        return undefined as ResultOf<C>;
      case 'markRead':
        await session.markRead(call.messageId);
        state.readPosition = { id: call.messageId, at: Date.now() };
        this.publishRoomCountIfChanged(state);
        return undefined as ResultOf<C>;
      case 'publishCount':
        session.publishCount(call.count);
        return undefined as ResultOf<C>;
      case 'evicted':
        return session.evicted(call.sha) as ResultOf<C>;
    }
  }

  async paths(roomId: string): Promise<Record<string, PeerPath>> {
    const state = this.rooms.get(roomId);
    if (!state?.session?.paths) return {};
    return state.session.paths();
  }

  async takeNewHost(roomId: string, fingerprint: string): Promise<TakeNewHostResult> {
    const session = this.rooms.get(roomId)?.session;
    if (!session?.takeNewHost) return { ok: false, code: 'not-held' };
    return session.takeNewHost(fingerprint);
  }

  async auditSnapshot(roomId: string): Promise<AuditRoomInput | undefined> {
    const state = this.rooms.get(roomId);
    if (!state) return undefined;
    if (state.session?.auditSnapshot) {
      return state.session.auditSnapshot();
    }
    const status = state.status;
    let vfsCommits: AuditRoomInput['vfsCommits'];
    let vfsHistoryTruncated = false;
    if (state.session?.vfs && state.session.vfs.state().status === 'ready') {
      try {
        const docs = await state.session.vfs.list({ includeDeleted: true });
        const collected: AuditVfsCommitInput[] = [];
        for (const doc of docs) {
          const entries = await state.session.vfs.history(doc.nodeId, { limit: 200 });
          if (entries.length >= 200) vfsHistoryTruncated = true;
          for (const entry of entries) {
            collected.push({ ...entry, path: entry.path ?? doc.path, verifiedByEngine: true });
          }
        }
        if (collected.length) vfsCommits = collected;
      } catch {
        // VFS audit records are optional when unavailable.
      }
    }
    return {
      roomId,
      ...(status?.title ? { roomTitle: status.title } : {}),
      ...(status?.deviceId ? { selfDeviceId: status.deviceId } : {}),
      ...(status?.memberId ? { selfMemberId: status.memberId } : {}),
      ...(status?.ownerId ? { ownerId: status.ownerId } : {}),
      ...(status?.members
        ? {
            members: status.members.map(m => ({
              id: m.id,
              name: m.name,
              role: m.role,
              ...(m.operatorId ? { operatorId: m.operatorId } : {}),
            })),
          }
        : {}),
      ...(status?.devices
        ? {
            devices: status.devices.map(d => ({
              id: d.id,
              memberId: d.memberId,
              label: d.label,
              publicKey: d.publicKey,
              ...(d.priorMembers?.length ? { priorMembers: d.priorMembers } : {}),
            })),
          }
        : {}),
      ...(status?.formerDevices
        ? {
            formerDevices: status.formerDevices.map(d => ({
              id: d.id,
              memberId: d.memberId,
              publicKey: d.publicKey,
              ...(d.role ? { role: d.role } : {}),
              ...(d.retiredAt !== undefined ? { retiredAt: d.retiredAt } : {}),
              ...(d.revoked ? { revoked: true } : {}),
            })),
          }
        : {}),
      taskOps: state.taskOps.map(body => ({ body })),
      decisionOps: state.decisionOps.map(body => ({ body })),
      retractOps: state.retractions.map(body => ({ body })),
      messages: state.messages,
      ...(vfsCommits ? { vfsCommits } : {}),
      ...(vfsHistoryTruncated ? { vfsHistoryTruncated: true } : {}),
    };
  }

  canSignAudit(roomId: string): boolean {
    const state = this.rooms.get(roomId);
    return typeof state?.session?.signAudit === 'function';
  }

  async signAudit(roomId: string, value: unknown): Promise<string | undefined> {
    const state = this.rooms.get(roomId);
    if (!state?.session?.signAudit) return undefined;
    return state.session.signAudit(value);
  }

  livePort(roomId: string, canvasId: string): Promise<MessagePort> {
    const key = `${roomId}:${canvasId}`;
    const prevSub = this.liveSubs.get(key);
    if (prevSub) {
      prevSub();
      this.liveSubs.delete(key);
    }
    const prev = this.liveChannels.get(key);
    if (prev) {
      prev.close();
      this.liveChannels.delete(key);
    }
    this.livePeerPorts.delete(key);
    const channel = new MessageChannel();
    this.liveChannels.set(key, channel.port1);
    this.livePeerPorts.set(key, channel.port2);
    const loadCanvas = this.rooms.get(roomId)?.session?.canvas;
    if (loadCanvas) {
      let cancelled = false;
      let innerUnsub: (() => void) | undefined;
      this.liveSubs.set(key, () => {
        cancelled = true;
        innerUnsub?.();
      });
      void loadCanvas().then(canvasSession => {
        if (cancelled || this.liveChannels.get(key) !== channel.port1) return;
        innerUnsub = canvasSession.subscribeLive(canvasId, msg => {
          if (this.liveChannels.get(key) === channel.port1) {
            this.dispatchLiveMessage(roomId, canvasId, msg);
          }
        });
      }).catch(() => undefined);
    }
    return Promise.resolve(channel.port2);
  }

  releaseLivePort(roomId: string, canvasId: string, peerPort?: MessagePort): void {
    const key = `${roomId}:${canvasId}`;
    if (peerPort && this.livePeerPorts.get(key) !== peerPort) return;
    const prevSub = this.liveSubs.get(key);
    if (prevSub) {
      prevSub();
      this.liveSubs.delete(key);
    }
    const prev = this.liveChannels.get(key);
    if (prev) {
      prev.close();
      this.liveChannels.delete(key);
    }
    this.livePeerPorts.delete(key);
  }

  /** Direct live-lane forwarding (M10 seam + M1 live-isolation contract): never emits DataEvents or writes stores. */
  dispatchLiveFrame(roomId: string, canvasId: string, frame: ArrayBuffer): boolean {
    if (!this.visible) return false;
    const port = this.liveChannels.get(`${roomId}:${canvasId}`);
    if (!port) return false;
    port.postMessage(frame, [frame]);
    return true;
  }

  /** Forwards a decoded live-lane batch (cursors/hands) straight to the renderer port without touching DataEvent or stores. */
  dispatchLiveMessage(roomId: string, canvasId: string, msg: unknown): boolean {
    if (!this.visible) return false;
    const port = this.liveChannels.get(`${roomId}:${canvasId}`);
    if (!port) return false;
    port.postMessage(msg);
    return true;
  }

  onVisibility(listener: (visible: boolean) => void): () => void {
    this.visibilityListeners.add(listener);
    return () => {
      this.visibilityListeners.delete(listener);
    };
  }

  setVisibility(state: 'visible' | 'hidden'): void {
    const nextVisible = state === 'visible';
    if (this.visible === nextVisible) return;
    this.visible = nextVisible;
    if (!nextVisible) {
      this.clearParked();
      // Anchor each open room's unread divider to the latest position read while visible so messages arriving while
      // the tab is hidden or minimized appear below a fresh unread divider when the reader returns.
      for (const room of this.rooms.values()) {
        if (room.readPosition && room.readPosition.id !== room.openingReadPosition?.id) {
          room.openingReadPosition = room.readPosition;
        }
      }
      for (const unsub of this.liveSubs.values()) unsub();
      this.liveSubs.clear();
      for (const port of this.liveChannels.values()) {
        port.close();
      }
      this.liveChannels.clear();
      this.livePeerPorts.clear();
      for (const fn of [...this.visibilityListeners]) fn(false);
      return;
    }

    const events: DataEvent[] = [];
    for (const room of this.rooms.values()) {
      if (room.pendingWhileHidden) {
        room.pendingWhileHidden = false;
        room.revs.timeline++;
        events.push({
          t: 'timeline.delta',
          roomId: room.roomId,
          rev: room.revs.timeline,
          ops: [{ op: 'reset', rows: room.windowRows }],
          window: room.window,
        });
      }
    }
    if (events.length > 0) this.emit(events);
    for (const fn of [...this.visibilityListeners]) fn(true);
  }

  readonly events = (listener: (batch: readonly DataEvent[]) => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  dispose(): void {
    this.clearParked();
    this.roomOpenTokens.clear();
    this.stopWatch?.();
    this.stopWatch = undefined;
    for (const unsub of this.liveSubs.values()) unsub();
    this.liveSubs.clear();
    for (const port of this.liveChannels.values()) {
      port.close();
    }
    this.liveChannels.clear();
    this.livePeerPorts.clear();
    for (const roomId of [...this.rooms.keys()]) {
      void this.close(roomId);
    }
  }

  private clearNetworkIfSet(roomId: string, state: OpenRoomState, events: DataEvent[]): void {
    if (state.lastNetwork === undefined) return;
    state.lastNetwork = undefined;
    events.push({ t: 'network', roomId, problem: '' });
  }

  private emit(batch: readonly DataEvent[]): void {
    if (batch.length === 0) return;
    for (const listener of [...this.listeners]) {
      listener(batch);
    }
  }

  private closeLivePortsForRoom(roomId: string): void {
    const prefix = `${roomId}:`;
    for (const [key, unsub] of this.liveSubs) {
      if (key.startsWith(prefix)) {
        unsub();
        this.liveSubs.delete(key);
      }
    }
    for (const [key, port] of this.liveChannels) {
      if (key.startsWith(prefix)) {
        port.close();
        this.liveChannels.delete(key);
        this.livePeerPorts.delete(key);
      }
    }
  }

  keepBackground(keep: boolean): void {
    if (this.source instanceof BrowserSource) keepBackgroundWhileHidden(keep);
  }

  private publishCountsIfChanged(counts: Record<string, UnreadCount>): void {
    if (deepEqual(this.lastCounts, counts)) return;
    this.lastCounts = counts;
    this.emit([{ t: 'counts', counts }]);
  }

  private publishRoomCountIfChanged(state: OpenRoomState): void {
    if (state.closed || !state.session || !state.status?.memberId) return;
    const memberId = state.status.memberId;
    const ownerId = state.status.ownerId;
    const adminIds = state.status.adminIds;
    const isHost = memberId === ownerId;
    const isAdmin = isHost || adminIds.includes(memberId);
    const actionableRequests =
      !isHost && isAdmin
        ? state.status.requests.filter(
            r =>
              r.kind !== 'companion' ||
              !r.linkedMemberId ||
              (r.linkedMemberId !== ownerId &&
                (r.linkedMemberId === memberId || !adminIds.includes(r.linkedMemberId)))
          )
        : state.status.requests;
    const waiting =
      isAdmin && actionableRequests.length > 0
        ? waitingOf({ requests: [...actionableRequests], members: [...state.status.members] })
        : undefined;
    const app = appOnline({ memberId: state.status.memberId, devices: [...state.status.devices] });
    if (!state.readPosition && !waiting?.length && !app) return;
    const unread = state.readPosition
      ? countUnread(
          state.messages.map(m => m.packet.body),
          state.readPosition,
          state.status.memberId,
          [...state.status.members]
        )
      : { unread: 0, mentions: 0 };
    let latestAt = 0;
    for (const m of state.messages) {
      if (Number.isFinite(m.packet.body.at) && m.packet.body.at > latestAt) latestAt = m.packet.body.at;
    }
    const next: UnreadCount = {
      ...unread,
      ...(waiting?.length ? { waiting } : {}),
      ...(app ? { app: true as const } : {}),
      ...(latestAt > 0 ? { lastAt: latestAt } : {}),
    };
    if (deepEqual(state.lastPublishedCount, next)) return;
    state.lastPublishedCount = next;
    state.session.publishCount(next);
  }

  private publishRecentIfChanged(rooms: readonly RecentRoom[]): void {
    if (deepEqual(this.lastRecent, rooms)) return;
    for (const id of this.parked.keys()) {
      if (!rooms.some(room => room.id === id)) this.evict(id);
    }
    this.lastRecent = rooms;
    this.emit([{ t: 'recent', rooms }]);
  }

  private emitPresenceIfChanged(state: OpenRoomState, events: DataEvent[]): void {
    const val = { activity: state.activity, connected: state.connected };
    if (deepEqual(state.lastPresence, val)) return;
    state.lastPresence = val;
    state.revs.presence++;
    events.push({ t: 'presence', roomId: state.roomId, rev: state.revs.presence, value: val });
  }

  private emitFilesIfChanged(state: OpenRoomState, events: DataEvent[]): void {
    const session = state.session;
    const evicted = session
      ? Object.keys(state.files).filter(sha => session.evicted(sha))
      : [];
    const members = state.status?.members ?? [];
    const sharedFiles = state.projector.getSharedFiles(state.messages, members);
    const imageMessages = state.projector.getImageMessages(state.messages, members);
    const val = { files: state.files, evicted, sharedFiles, imageMessages };
    if (deepEqual(state.lastFiles, val)) return;
    state.lastFiles = val;
    state.revs.files++;
    events.push({ t: 'files', roomId: state.roomId, rev: state.revs.files, value: val });
  }

  private recomputeDecisions(state: OpenRoomState, events: DataEvent[]): void {
    const members = state.status?.members ?? [];
    const decisions = state.projection.foldDecisions(state.decisionOps, {
      ownerId: state.status?.ownerId,
      members: [...members],
      former: (state.status?.formerDevices ?? []).map(f => ({ id: f.memberId, role: f.role })),
      rules: state.projection.decisionRulesOf(state.status?.settings),
    });
    if (deepEqual(state.decisions, decisions)) {
      this.closeDueDecisions(state);
      return;
    }
    state.decisions = decisions;
    state.revs.decisions++;
    events.push({
      t: 'decisions',
      roomId: state.roomId,
      rev: state.revs.decisions,
      value: decisions,
    });
    this.closeDueDecisions(state);
  }

  private stopDecisionTimer(state: OpenRoomState): void {
    if (state.decisionTimer !== undefined) {
      state.decisionTimer();
      state.decisionTimer = undefined;
    }
  }

  /**
   * Closes this person's open decisions once the result is mathematically settled, everyone voted,
   * the votes the host asked for are in (decision-rules.ts), or the deadline passes (mirrors `BrowserRooms.tsx` and the agent bridge; local daemon closes its own).
   * Closes by deadline or by the host's number of votes wait briefly after `ready` (or until a peer decision update arrives) so peers can
   * deliver votes cast while the creator was away. The host's device also closes other people's, once their asker's
   * device hasn't for a while (decision-closer.ts). Retries on rejection (e.g. a vote-race) on the next 5 s
   * tick or decision update, capped at 5 attempts per revision.
   */
  private closeDueDecisions(state: OpenRoomState): void {
    if (this.isLocal || state.closed || !state.session || !state.status?.memberId) return;
    // The member this device signs as: the verified roster's (BrowserPeers.selfMemberId), never the room service's word
    // alone, so whose decisions it closes follows the roster.
    const selfId = state.status.trust.member ?? state.status.memberId;
    const session = state.session;
    const at = this.now();
    const deadlineReady =
      state.decisionUpdates >= 2 ||
      (state.readyAt !== undefined && at - state.readyAt >= this.decisionGraceMs);
    for (const d of state.decisions) if (d.state !== 'open') state.decisionRetryCounts.delete(d.key);
    const devices = state.status.devices;
    // The relay carries votes too, so a device that is online counts even without a direct connection to it.
    const reachable = state.lastNetwork
      ? state.connected
      : [...state.connected, ...devices.filter(d => d.session).map(d => d.id)];
    const ownerId = state.status.ownerId;
    const ready = state.decisionCloser.take(
      state.decisions,
      { deviceId: this.deviceId, memberId: selfId, ...(ownerId ? { ownerId } : {}), devices, reachable },
      at
    );
    for (const d of ready) {
      if (!d.settled && !deadlineReady) continue;
      const attemptKey = `${d.key}:${String(d.revision)}:${String(d.votes.length)}`;
      if (state.closingDecisions.has(attemptKey)) continue;
      const prev = state.decisionRetryCounts.get(d.key);
      const retries = prev?.attemptKey === attemptKey ? prev.count : 0;
      if (retries >= 5) continue;
      state.closingDecisions.add(attemptKey);
      void session
        .reviseDecision(d, { close: true })
        .then(() => {
          state.closingDecisions.delete(attemptKey);
          state.decisionRetryCounts.delete(d.key);
        })
        .catch(() => {
          state.closingDecisions.delete(attemptKey);
          state.decisionRetryCounts.set(d.key, { attemptKey, count: retries + 1 });
        });
    }
  }

  private recomputeAttention(state: OpenRoomState, events: DataEvent[]): void {
    const viewerId = state.view.viewerId ?? state.status?.memberId;
    if (!viewerId) return;
    const members = state.status?.members ?? [];
    const forYou = state.projector.getMessagesForYou(
      state.messages,
      state.reactions,
      members,
      viewerId
    );
    const candidates: AttentionCandidate[] = [
      ...forYou.map(f => ({
        kind: 'message' as const,
        id: f.id,
        memberId: f.memberId,
        how: f.how,
        at: f.at,
        ...(f.threadId ? { threadId: f.threadId } : {}),
      })),
      ...state.decisions.filter(d => d.state === 'open').map(decision => ({ kind: 'decision' as const, decision })),
      ...state.tasks.filter(t => t.status === 'done' || t.status === 'review').map(task => ({ kind: 'task' as const, task })),
    ];
    const curatorSetting = state.status?.settings.curator;
    const viewer = members.find(m => m.id === viewerId);
    const viewerIsHuman = viewer !== undefined && (viewer.role ?? 'human') === 'human';
    const isAdmin =
      viewerId === state.status?.ownerId ||
      Boolean(state.status?.adminIds.includes(viewerId));
    const now = this.now();
    const curatorLease = (state.status?.roleLeases ?? []).find(l => l.role === 'curator');
    if (curatorLease && curatorLease.epoch > state.lastCuratorLeaseEpoch) {
      state.lastCuratorLeaseEpoch = curatorLease.epoch;
    }
    const curatorActive = curatorLease !== undefined && curatorLease.until > now;
    const curatorMode = curatorSetting?.mode;
    const canActOnVacancy =
      curatorMode === 'auto'
        ? isAdmin || members.some(m => m.role === 'agent' && m.operatorId === viewerId)
        : curatorMode === 'manual'
          ? isAdmin ||
            (!!curatorSetting?.memberId &&
              members.some(m => m.id === curatorSetting.memberId && m.operatorId === viewerId))
          : false;
    if (curatorActive || (curatorMode !== 'auto' && curatorMode !== 'manual')) {
      state.curatorVacantSinceAt = undefined;
    } else if (viewerIsHuman && canActOnVacancy) {
      state.curatorVacantSinceAt ??= curatorLease?.until ?? now;
      candidates.push({
        kind: 'role-vacant',
        role: 'curator',
        mode: curatorMode,
        ...(curatorMode === 'manual' && curatorSetting?.memberId
          ? { pinnedMemberId: curatorSetting.memberId }
          : {}),
        epoch: state.lastCuratorLeaseEpoch,
        sinceAt: state.curatorVacantSinceAt,
      });
    }
    if (deepEqual(state.lastAttention, candidates)) return;
    state.lastAttention = candidates;
    state.revs.attention++;
    events.push({
      t: 'attention.candidates',
      roomId: state.roomId,
      rev: state.revs.attention,
      items: candidates,
    });
  }

  private buildSnapshot(state: OpenRoomState): TimelineProjectionSnapshot {
    return state.projector.projectSnapshot({
      messages: state.messages,
      tasks: state.tasks,
      taskOps: state.taskOps,
      decisionOps: state.decisionOps,
      status: state.status,
      reactions: state.reactions,
      retractions: state.retractions,
      topicCuration: state.topicCuration,
      readPosition: state.openingReadPosition,
      awayReferenceNow: state.awayOpenedAt,
      view: state.view,
      hasOlder: state.session?.hasOlder() ?? false,
      loadingOlder: state.loadingOlder,
      isLocal: this.isLocal,
    });
  }

  private computeWindow(state: OpenRoomState): TimelineWindow {
    const snap = state.snapshot;
    const total = snap?.totalRows ?? 0;
    const hasSourceOlder = state.session?.hasOlder() ?? false;
    const hasOlder = hasSourceOlder || state.windowStart > 0;
    const hasNewer = state.windowMode === 'detached' && state.windowEnd < total;
    let newerUnread = 0;
    if (hasNewer && snap) {
      const viewerId = state.view.viewerId ?? state.status?.memberId;
      newerUnread = snap.countUnreadAfterSlot(state.windowEnd, viewerId);
    }
    return { hasOlder, hasNewer, newerUnread };
  }

  private emitThreadsIfChanged(
    state: OpenRoomState,
    next: ThreadsSnapshot,
    events: DataEvent[]
  ): void {
    if (deepEqual(state.lastThreads, next)) return;
    state.lastThreads = next;
    state.revs.threads++;
    events.push({
      t: 'threads.snapshot',
      roomId: state.roomId,
      rev: state.revs.threads,
      value: next,
    });
  }

  private emitTopicsIfChanged(
    state: OpenRoomState,
    next: TopicsSnapshot,
    events: DataEvent[]
  ): void {
    if (deepEqual(state.lastTopics, next)) return;
    state.lastTopics = next;
    state.revs.topics++;
    events.push({
      t: 'topics.snapshot',
      roomId: state.roomId,
      rev: state.revs.topics,
      value: next,
    });
  }

  private emitAwayIfChanged(
    state: OpenRoomState,
    next: SinceYouWereAwaySummary,
    events: DataEvent[]
  ): void {
    if (deepEqual(state.lastAway, next)) return;
    state.lastAway = next;
    state.revs.away++;
    events.push({
      t: 'away.snapshot',
      roomId: state.roomId,
      rev: state.revs.away,
      value: next,
    });
  }

  private recomputeTimeline(state: OpenRoomState, events: DataEvent[], added?: SavedMessage): void {
    const snap = this.buildSnapshot(state);
    state.snapshot = snap;
    state.decisions = snap.decisions;
    state.mapListeners?.forEach(notify => { notify(); });
    this.emitThreadsIfChanged(state, snap.threads, events);
    this.emitTopicsIfChanged(state, snap.topics, events);
    this.emitAwayIfChanged(state, snap.away, events);

    if (state.loadingOlder) {
      const start = 0;
      const end = Math.min(snap.totalRows, this.windowSize);
      const nextWindowRows = snap.materialize(start, end);
      const ops = state.projection.diffTimelineRows(state.windowRows, nextWindowRows);
      state.windowStart = start;
      state.windowEnd = end;
      state.windowMode = end < snap.totalRows ? 'detached' : 'live';
      const nextWindow = this.computeWindow(state);
      if (ops.length === 0 && deepEqual(state.window, nextWindow)) return;
      state.windowRows = nextWindowRows;
      state.window = nextWindow;
      if (!this.visible) {
        state.pendingWhileHidden = true;
        return;
      }
      state.revs.timeline++;
      events.push({
        t: 'timeline.delta',
        roomId: state.roomId,
        rev: state.revs.timeline,
        ops,
        window: state.window,
      });
      return;
    }

    if (state.windowMode === 'live') {
      const total = snap.totalRows;
      const start = Math.max(0, total - this.windowSize);
      const nextWindowRows = snap.materialize(start, total);
      const ops = state.projection.diffTimelineRows(state.windowRows, nextWindowRows);
      state.windowStart = start;
      state.windowEnd = total;
      const nextWindow = this.computeWindow(state);
      if (ops.length === 0 && deepEqual(state.window, nextWindow)) return;
      state.windowRows = nextWindowRows;
      state.window = nextWindow;
      if (!this.visible) {
        state.pendingWhileHidden = true;
        return;
      }
      state.revs.timeline++;
      events.push({
        t: 'timeline.delta',
        roomId: state.roomId,
        rev: state.revs.timeline,
        ops,
        window: state.window,
      });
      return;
    }

    // Detached mode: keep existing visible rows anchored unless rows were removed/patched within the window;
    // new messages arriving after windowEnd only change window.newerUnread.
    const addedKey = added ? messageKey(added.packet.body.deviceId, added.packet.body.id) : null;
    let addedSlotIdx = addedKey !== null ? (snap.indexByKey.get(addedKey) ?? -1) : -1;
    if (addedKey !== null && addedSlotIdx < 0) {
      const stackId = snap.stackByMsgKey.get(addedKey);
      if (stackId) addedSlotIdx = snap.indexByKey.get(stackId) ?? -1;
    }
    const isAppendPastEnd =
      addedKey !== null &&
      addedSlotIdx >= state.windowEnd;

    if (isAppendPastEnd) {
      const nextWindow = this.computeWindow(state);
      if (deepEqual(state.window, nextWindow)) return;
      state.window = nextWindow;
      if (!this.visible) {
        state.pendingWhileHidden = true;
        return;
      }
      state.revs.timeline++;
      events.push({
        t: 'timeline.delta',
        roomId: state.roomId,
        rev: state.revs.timeline,
        ops: [],
        window: state.window,
      });
      return;
    }

    // Anchor on the first surviving visible row key so prepended older messages shift indices cleanly.
    let start = state.windowStart;
    if (state.windowRows.length > 0) {
      for (const prevRow of state.windowRows) {
        const idx = snap.indexByKey.get(prevRow.key);
        if (idx !== undefined) {
          start = idx;
          break;
        }
      }
    }
    start = Math.max(0, Math.min(start, Math.max(0, snap.totalRows - this.windowSize)));
    const end = Math.min(snap.totalRows, start + this.windowSize);
    state.windowStart = start;
    state.windowEnd = end;
    if (end >= snap.totalRows) {
      state.windowMode = 'live';
    }
    const nextWindowRows = snap.materialize(start, end);
    const ops = state.projection.diffTimelineRows(state.windowRows, nextWindowRows);
    const nextWindow = this.computeWindow(state);
    if (ops.length === 0 && deepEqual(state.window, nextWindow)) return;
    state.windowRows = nextWindowRows;
    state.window = nextWindow;
    if (!this.visible) {
      state.pendingWhileHidden = true;
      return;
    }
    state.revs.timeline++;
    events.push({
      t: 'timeline.delta',
      roomId: state.roomId,
      rev: state.revs.timeline,
      ops,
      window: state.window,
    });
  }

  private maybeEmitAnnounce(state: OpenRoomState, added: SavedMessage, events: DataEvent[]): void {
    const viewerId = state.view.viewerId ?? state.status?.memberId;
    const body = added.packet.body;
    if (viewerId && body.memberId === viewerId) return;
    if (isRetracted(added)) return;
    if (state.snapshot?.hiddenThreadMessageIds.has(body.id)) return;

    if (state.view.zoom === 'focused' && state.status?.members) {
      const entries = state.snapshot?.streamEntries ?? state.projector.getStreamEntries();
      if (isHiddenInCollapsedStack(body.id, entries, new Set(state.view.expandedStacks))) {
        return;
      }
    }

    const author = state.status?.members.find(m => m.id === body.memberId)?.name ?? null;
    events.push({
      t: 'announce',
      roomId: state.roomId,
      key: messageKey(body.deviceId, body.id),
      authorId: body.memberId,
      authorName: author,
      text: body.text,
      attachmentNames: (body.attachments ?? []).map(a => a.name),
    });
  }

  private requireRoomVfs(roomId: string): RoomSessionVfs {
    const vfs = this.rooms.get(roomId)?.session?.vfs;
    if (!vfs) {
      throw new VfsError('VFS_STORAGE_CLOSED', 'Room VFS is not available for this room.');
    }
    return vfs;
  }

  /** Follows the room's direct files, so the page hears of every change; tells it once now the session is here. */
  private attachRoomDirect(roomId: string, state: OpenRoomState): void {
    state.directUnsub?.();
    state.directUnsub = state.session?.direct?.on(() => { this.fireDirect(roomId); });
    this.fireDirect(roomId);
  }

  private fireDirect(roomId: string): void {
    const listeners = this.directListeners.get(roomId);
    if (!listeners) return;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // A listener's error must never stop the others hearing of the change.
      }
    }
  }

  private buildDirectApi(): DirectFilesApi {
    const of = (roomId: string) => this.rooms.get(roomId)?.session?.direct;
    const need = (roomId: string) => {
      const direct = of(roomId);
      if (!direct) throw new Error(`Direct files are not open for ${roomId}`);
      return direct;
    };
    return {
      on: (roomId, listener) => {
        let set = this.directListeners.get(roomId);
        if (!set) {
          set = new Set();
          this.directListeners.set(roomId, set);
        }
        set.add(listener);
        return () => {
          set.delete(listener);
          if (set.size === 0) this.directListeners.delete(roomId);
        };
      },
      state: (roomId, manifest) => of(roomId)?.state(manifest) ?? {},
      download: (roomId, offer, sink, place) => { need(roomId).download(offer, sink, place); },
      pause: (roomId, manifest, paused) => { of(roomId)?.pause(manifest, paused); },
      cancel: async (roomId, manifest) => of(roomId)?.cancel(manifest),
      share: (roomId, offer, manifest, source) => need(roomId).share(offer, manifest, source),
      stop: (roomId, manifest) => { of(roomId)?.stop(manifest); },
      file: (roomId, manifest) => of(roomId)?.file(manifest),
      busy: () => [...this.rooms.values()].some(state => state.session?.direct?.busy() ?? false),
    };
  }

  private emitOperatorRequests(snapshot: OperatorRequestSnapshot): void {
    this.emit([{ t: 'operator.requests', snapshot }]);
    for (const listener of [...this.operatorRequestListeners]) {
      try {
        listener(snapshot);
      } catch {
        // Listener errors must never disrupt operator-request updates.
      }
    }
  }

  private aggregateOperatorRequests(): OperatorRequestSnapshot {
    const pending: OperatorRequestRecord[] = [];
    const history: OperatorRequestRecord[] = [];
    for (const [roomId, state] of this.rooms) {
      const snap = state.session?.operatorRequests?.() ?? this.operatorSnapshots.get(roomId);
      if (!snap) continue;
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

  private buildOperatorRequestsApi(): OperatorRequestsApi {
    const auditLog = (roomId?: string): OperatorAuditEntry[] => {
      if (this.source instanceof BrowserSource) {
        return this.source.operatorAuditLog(roomId);
      }
      if (roomId) {
        return this.rooms.get(roomId)?.session?.operatorAuditLog?.() ?? [];
      }
      const entries: OperatorAuditEntry[] = [];
      for (const state of this.rooms.values()) {
        const list = state.session?.operatorAuditLog?.();
        if (list) entries.push(...list);
      }
      entries.sort((a, b) => (b.resolvedAt ?? b.receivedAt) - (a.resolvedAt ?? a.receivedAt));
      return entries;
    };

    return {
      snapshot: roomId => {
        if (this.source instanceof BrowserSource) {
          return this.source.operatorRequests(roomId);
        }
        if (roomId) {
          return (
            this.rooms.get(roomId)?.session?.operatorRequests?.() ??
            this.operatorSnapshots.get(roomId) ?? { pending: [], history: [] }
          );
        }
        return this.aggregateOperatorRequests();
      },
      subscribe: listener => {
        this.operatorRequestListeners.add(listener);
        return () => {
          this.operatorRequestListeners.delete(listener);
        };
      },
      respond: async (roomId, requestId, response) => {
        if (this.source instanceof BrowserSource) {
          return this.source.respondOperatorRequest(roomId, requestId, response);
        }
        const session = this.rooms.get(roomId)?.session;
        if (!session?.respondOperatorRequest) {
          throw domainError(
            'operator-request-not-joined',
            'Open the room before responding to an operator request.'
          );
        }
        return session.respondOperatorRequest(requestId, response);
      },
      clearHistory: async roomId => {
        if (this.source instanceof BrowserSource) {
          await this.source.clearOperatorRequestHistory(roomId);
          return;
        }
        if (roomId) {
          await this.rooms.get(roomId)?.session?.clearOperatorRequestHistory?.();
          return;
        }
        for (const state of this.rooms.values()) {
          await state.session?.clearOperatorRequestHistory?.();
        }
      },
      auditLog,
      exportAuditJsonl: roomId => {
        if (this.source instanceof BrowserSource) {
          return this.source.exportOperatorAuditJsonl(roomId);
        }
        const entries = auditLog(roomId);
        return entries.map(e => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : '');
      },
    };
  }

  private attachRoomVfsListeners(roomId: string, state: OpenRoomState): void {
    state.vfsUnsub?.();
    state.vfsUnsub = undefined;
    const vfs = state.session?.vfs;
    const pending = this.vfsListeners.get(roomId);
    if (!vfs || !pending || pending.size === 0) return;
    state.vfsUnsub = vfs.changes(event => {
      const listeners = this.vfsListeners.get(roomId);
      if (!listeners || listeners.size === 0) return;
      for (const listener of [...listeners]) {
        try {
          listener(event);
        } catch {
          // Listener errors must never disrupt room VFS dispatch.
        }
      }
    });
  }

  private buildVfsApi(): RoomVfsApi {
    return {
      state: (roomId: string): VfsRoomState =>
        this.rooms.get(roomId)?.session?.vfs?.state() ?? { status: 'unavailable', epoch: 0 },
      list: async (roomId, opts) => this.requireRoomVfs(roomId).list(opts),
      read: async (roomId, nodeIdOrPath, opts) => this.requireRoomVfs(roomId).read(nodeIdOrPath, opts),
      write: async (roomId, nodeIdOrPath, text, opts) =>
        this.requireRoomVfs(roomId).write(nodeIdOrPath, text, opts),
      history: async (roomId, nodeIdOrPath, opts) =>
        this.requireRoomVfs(roomId).history(nodeIdOrPath, opts),
      attributeRevision: async (roomId, nodeIdOrPath, opts) => {
        const vfs = this.requireRoomVfs(roomId);
        if (!vfs.attributeRevision) {
          throw new Error('VFS revision attribution is unavailable for this room.');
        }
        return vfs.attributeRevision(nodeIdOrPath, opts);
      },
      diff: async (roomId, nodeIdOrPath, fromRev, toRev) =>
        this.requireRoomVfs(roomId).diff(nodeIdOrPath, fromRev, toRev),
      revert: async (roomId, nodeIdOrPath, targetCommitId, opts) =>
        this.requireRoomVfs(roomId).revert(nodeIdOrPath, targetCommitId, opts),
      remove: async (roomId, nodeIdOrPath, opts) => this.requireRoomVfs(roomId).remove(nodeIdOrPath, opts),
      restore: async (roomId, nodeIdOrPath, opts) => this.requireRoomVfs(roomId).restore(nodeIdOrPath, opts),
      changes: (roomId, listener) => {
        let set = this.vfsListeners.get(roomId);
        if (!set) {
          set = new Set();
          this.vfsListeners.set(roomId, set);
        }
        set.add(listener);
        const state = this.rooms.get(roomId);
        if (state && !state.vfsUnsub && state.session?.vfs) {
          this.attachRoomVfsListeners(roomId, state);
        }
        return () => {
          const current = this.vfsListeners.get(roomId);
          if (!current) return;
          current.delete(listener);
          if (current.size === 0) {
            this.vfsListeners.delete(roomId);
          }
        };
      },
    };
  }

  /**
   * Remote control on the desktop app's page: the person device is the controller, and this only carries the page's
   * requests to it and reads back what it heard (a long poll, since the page reaches nothing but the app).
   */
  private buildDeviceControlApi(local: LocalControl): ControlPlaneApi {
    const devicesOnly = (): Promise<never> =>
      Promise.reject(new Error('On this page the person device holds the control keys.'));
    return {
      getSelf: devicesOnly,
      openEnrolled: devicesOnly,
      createEnrolment: async ({ name }) => {
        const made = await local.enrol(name);
        return { url: made.url, secret: new Uint8Array(0), expiresAt: made.expiresAt };
      },
      enrolmentWords: async (_enrolment, code) => (await local.enrolWords(code)).words,
      device: {
        origin: async () => (await local.view()).origin,
        machines: async () => (await local.view()).machines,
        remove: device => local.remove(device),
        cancelEnrolment: () => local.cancelEnrol(),
      },
      connect: (callbacks: ControlConnectionCallbacks): Promise<ControlConnection> => {
        let state: ControlConnection['state'] = 'closed';
        let peers: ControlConnection['peers'] = { peers: [], offers: [] };
        let unwatch: (() => void) | undefined;
        const setState = (next: ControlConnection['state']) => {
          if (next === state) return;
          state = next;
          callbacks.onState?.(next);
        };
        return Promise.resolve({
          get state() {
            return state;
          },
          get peers() {
            return peers;
          },
          start: () => {
            unwatch ??= local.watch({
              change: (view, packets) => {
                peers = { peers: view.peers, offers: view.offers };
                // With no machine and no enrolment the device holds no socket, which is no fault: shown as ready,
                // as the hosted site is with none enrolled.
                const idle = view.state === 'closed' && view.machines.length === 0 && !view.enrolling;
                setState(idle ? 'ready' : view.state);
                callbacks.onPeers?.([...view.peers], [...view.offers]);
                callbacks.onMachines?.(view.machines, !!view.enrolling);
                for (const { from, packet } of packets) callbacks.onPacket(from, packet);
              },
              // The app doesn't answer (or the page signed out): shown as closed until it does.
              failed: () => {
                setState('closed');
              },
            });
          },
          stop: () => {
            unwatch?.();
            unwatch = undefined;
            state = 'closed';
          },
          // The person device links what it must by itself.
          relink: () => undefined,
          askPeers: () => undefined,
          send: (to, packet) => local.send(to, packet),
        });
      },
    };
  }

  private buildControlApi(): ControlPlaneApi {
    // Remote control's client loads when it's first used, so a page that never controls a machine doesn't download it.
    const control = () => import('@domain/browser/control-client');
    const getSelf = async (): Promise<ControlSelf & { readonly encSig: string }> => {
      const id = await identity();
      return {
        id: id.id,
        publicKey: id.publicKey,
        sign: (value: unknown) => sign(value),
        encPrivateKey: id.encKeys.privateKey,
        encVersion: id.encVersion,
        encSig: id.encSig,
      };
    };

    return {
      getSelf,
      createEnrolment: async ({ origin, name }) => {
        const self = await getSelf();
        const secret = crypto.getRandomValues(new Uint8Array(32));
        const enc = await identity().then(i => i.encPublicKey);
        const fields = {
          origin,
          name,
          device: self.id,
          sign: self.publicKey,
          enc,
          encVersion: self.encVersion,
          encSig: self.encSig,
          secret,
        };
        const { controlLink } = await control();
        return {
          url: controlLink(fields),
          secret,
          expiresAt: Date.now() + 15 * 60_000,
          fields: { origin, name, device: self.id, sign: self.publicKey },
        };
      },
      enrolmentWords: async (enrolment, typed) => {
        const { controlCode, controlWords } = await control();
        const code = controlCode(typed);
        if (!code || !enrolment.fields) {
          throw domainError('control-enrol-code', 'Type the four words the Meshrooms app on the other computer shows.');
        }
        return controlWords(enrolment.secret, enrolment.fields, code);
      },
      openEnrolled: async (envelope, secret) => {
        const [self, { openEnrolled }] = await Promise.all([getSelf(), control()]);
        return openEnrolled(envelope, self, secret);
      },
      connect: async (callbacks: ControlConnectionCallbacks): Promise<ControlConnection> => {
        const [self, { ControlClient }] = await Promise.all([getSelf(), control()]);
        const client = new ControlClient({
          url: callbacks.url,
          origin: callbacks.origin,
          self,
          links: callbacks.links,
          keysOf: callbacks.keysOf,
          domain: callbacks.domain,
          onPacket: callbacks.onPacket,
          onPeers: callbacks.onPeers,
          onUnknown: callbacks.onUnknown,
          onState: callbacks.onState,
          onDrop: callbacks.onDrop,
        });
        return {
          get state() {
            return client.state;
          },
          get peers() {
            return client.peers;
          },
          start: () => { client.start(); },
          stop: () => { client.stop(); },
          relink: () => { client.relink(); },
          askPeers: () => { client.askPeers(); },
          send: (to, packet, keys) => client.send(to, packet, keys),
        };
      },
    };
  }
}
