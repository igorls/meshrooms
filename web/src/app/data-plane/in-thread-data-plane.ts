import type { Task } from '@domain/collab';
import type { ActivityRecord } from '@domain/browser/activity';
import {
  BackgroundRooms,
  announceVisibility,
  onRoomsChanged,
  type RecentRoom,
} from '@domain/browser/background';
import type { TaskBody } from '@domain/browser/board';
import {
  ControlClient,
  controlLink,
  controlWords,
  openEnrolled,
  type ControlSelf,
} from '@domain/browser/control-client';
import { foldDecisions, type Decision, type DecisionBody, type VoteBody } from '@domain/browser/decisions';
import { messageKey } from '@domain/browser/history-sync';
import {
  BrowserSource,
  type RoomSession,
  type RoomSource,
} from '@domain/browser/source';
import type { FileView, PeerPath, SavedMessage } from '@domain/browser/peers';
import type { ReactionChip } from '@domain/browser/reactions';
import type { RetractBody } from '@domain/browser/retractions';
import { isRetracted } from '@domain/browser/retractions';
import { identity, readArray, sign } from '@domain/browser/storage';
import {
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
import type { Avatars, DataPlane } from './data-plane';
import {
  TimelineProjector,
  deepEqual,
  diffStatusParts,
  diffTimelineRows,
  statusPartsOf,
  type TimelineProjectionSnapshot,
} from './projection';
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
  type FindMatch,
  type Health,
  type LocalAgentsApi,
  type PageRequest,
  type PageResult,
  type PayloadOf,
  type ResultOf,
  type RoomAction,
  type RoomInfo,
  type RoomNotificationsApi,
  type RoomVfsApi,
  type SessionCall,
  type SharedFileEntryView,
  type StartResult,
  type StatusParts,
  type ThreadsSnapshot,
  type TimelineOp,
  type TimelineRowView,
  type TimelineView,
  type TimelineWindow,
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

interface OpenRoomState {
  readonly roomId: string;
  readonly projector: TimelineProjector;
  view: TimelineView;
  handle: { done: Promise<void>; dispose(): void };
  session: RoomSession | undefined;
  vfsUnsub: (() => void) | undefined;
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
  files: Record<string, FileView>;
  activity: Record<string, ActivityRecord>;
  openingReadPosition: ReadPosition | undefined;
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
  };
  lastPresence: { activity: Record<string, ActivityRecord>; connected: string[] } | undefined;
  lastFiles: { files: Record<string, FileView>; evicted: string[]; sharedFiles: readonly SharedFileEntryView[] } | undefined;
  lastBoard: { tasks: Task[]; ops: TaskBody[] } | undefined;
  lastAttention: readonly AttentionCandidate[] | undefined;
  lastThreads: ThreadsSnapshot;
  lastNetwork: { problem: string; code?: string; signInRequired?: boolean; upgrade: boolean } | undefined;
  lastPublishedCount: UnreadCount | undefined;
}

interface AvatarCacheEntry {
  url: string | undefined;
  refs: number;
}

export interface InThreadDataPlaneOptions {
  readonly windowSize?: number;
  readonly pageSize?: number;
}

export class InThreadDataPlane implements DataPlane {
  readonly isLocal: boolean;
  readonly label: string;
  readonly localAgents?: LocalAgentsApi;
  readonly agentApps?: AgentAppsApi;
  readonly roomNotifications?: RoomNotificationsApi;
  readonly control?: ControlPlaneApi;
  readonly vfs: RoomVfsApi;

  private readonly windowSize: number;
  private readonly pageSize: number;
  private readonly listeners = new Set<(batch: readonly DataEvent[]) => void>();
  private readonly rooms = new Map<string, OpenRoomState>();
  private readonly roomRevSeeds = new Map<string, OpenRoomState['revs']>();
  private readonly avatarEntries = new Map<string, AvatarCacheEntry>();
  private readonly liveChannels = new Map<string, MessagePort>();
  private readonly vfsListeners = new Map<string, Set<(event: VfsChangeEvent) => void>>();

  private deviceId = '';
  private origin = '';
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
    this.vfs = this.buildVfsApi();

    if (source.agents) {
      const agents = source.agents;
      this.localAgents = {
        list: () => agents.list(),
        harnesses: () => agents.harnesses(),
        sessions: harness => agents.sessions(harness),
        create: input => agents.create(input),
        remove: id => agents.remove(id),
        putIntoRoom: (roomId, identityId) => agents.putIntoRoom(roomId, identityId),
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
      };
    }

    if (!source.isLocal) {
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

  async start(entry: EntryContext): Promise<StartResult> {
    this.origin = typeof location !== 'undefined' ? location.origin : '';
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
        const bg = new BackgroundRooms(this.deviceId, '');
        this.background = bg;
        this.stopWatch = () => {
          stopCounts();
          stopRooms();
          stopBeats();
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
    const existing = this.rooms.get(roomId);
    if (existing) {
      await this.close(roomId);
    }

    const revs = this.roomRevSeeds.get(roomId) ?? {
      status: 0,
      timeline: 0,
      board: 0,
      decisions: 0,
      presence: 0,
      files: 0,
      attention: 0,
      threads: 0,
    };
    this.roomRevSeeds.set(roomId, revs);

    const state: OpenRoomState = {
      roomId,
      projector: new TimelineProjector(),
      view,
      handle: { done: Promise.resolve(), dispose: () => undefined },
      session: undefined,
      vfsUnsub: undefined,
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
      files: {},
      activity: {},
      openingReadPosition: undefined,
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
      lastPresence: undefined,
      lastFiles: { files: {}, evicted: [], sharedFiles: [] },
      lastBoard: undefined,
      lastAttention: undefined,
      lastThreads: { threads: {}, summaries: {} },
      lastNetwork: undefined,
      lastPublishedCount: undefined,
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
        if (this.rooms.get(roomId) !== state) return;
        state.session = session;
        this.attachRoomVfsListeners(roomId, state);
        this.publishRoomCountIfChanged(state);
        if (!readySettled) {
          readySettled = true;
          resolveReady();
        }
      },
      status: next => {
        if (this.rooms.get(roomId) !== state) return;
        const events: DataEvent[] = [];
        this.clearNetworkIfSet(roomId, state, events);
        const normalized = statusPartsOf(next);
        const changed = diffStatusParts(state.status, normalized);
        if (Object.keys(changed).length === 0) {
          if (events.length > 0) this.emit(events);
          return;
        }
        state.status = normalized;
        state.revs.status++;
        events.push({ t: 'room.status', roomId, rev: state.revs.status, parts: changed });
        if (changed.members !== undefined || changed.claims !== undefined || changed.settings !== undefined || changed.renames !== undefined || changed.repositories !== undefined) {
          this.recomputeDecisions(state, events);
          this.recomputeTimeline(state, events);
          this.recomputeAttention(state, events);
          if (changed.members !== undefined) {
            this.emitFilesIfChanged(state, events);
          }
        }
        this.emit(events);
        this.publishRoomCountIfChanged(state);
      },
      messages: (messages, connected, added) => {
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
        if (this.rooms.get(roomId) !== state) return;
        state.files = viewMap;
        const events: DataEvent[] = [];
        this.emitFilesIfChanged(state, events);
        if (events.length > 0) this.emit(events);
      },
      activity: records => {
        if (this.rooms.get(roomId) !== state) return;
        state.activity = records;
        const events: DataEvent[] = [];
        this.emitPresenceIfChanged(state, events);
        if (events.length > 0) this.emit(events);
      },
      decisions: ops => {
        if (this.rooms.get(roomId) !== state) return;
        state.decisionOps = ops;
        const events: DataEvent[] = [];
        this.recomputeDecisions(state, events);
        this.recomputeTimeline(state, events);
        this.recomputeAttention(state, events);
        if (events.length > 0) this.emit(events);
      },
      reactions: chips => {
        if (this.rooms.get(roomId) !== state) return;
        state.reactions = chips;
        const events: DataEvent[] = [];
        this.recomputeTimeline(state, events);
        this.recomputeAttention(state, events);
        if (events.length > 0) this.emit(events);
      },
      retractions: ops => {
        if (this.rooms.get(roomId) !== state) return;
        state.retractions = ops;
        const events: DataEvent[] = [];
        this.recomputeTimeline(state, events);
        if (events.length > 0) this.emit(events);
      },
      position: pos => {
        if (this.rooms.get(roomId) !== state) return;
        state.openingReadPosition = pos;
        state.readPosition = pos;
        const events: DataEvent[] = [];
        this.recomputeTimeline(state, events);
        if (events.length > 0) this.emit(events);
        this.publishRoomCountIfChanged(state);
      },
      closed: reason => {
        if (this.rooms.get(roomId) !== state) return;
        state.closed = true;
        const events: DataEvent[] = [];
        this.clearNetworkIfSet(roomId, state, events);
        events.push({ t: 'room.closed', roomId, reason });
        this.emit(events);
      },
      recent: rooms => {
        this.publishRecentIfChanged(rooms);
      },
      lost: () => {
        if (this.rooms.get(roomId) !== state) return;
        const events: DataEvent[] = [];
        this.clearNetworkIfSet(roomId, state, events);
        events.push({ t: 'room.lost', roomId });
        this.emit(events);
      },
    });

    state.handle = handle;
    void handle.done.catch((err: unknown) => {
      if (!readySettled) {
        readySettled = true;
        this.rooms.delete(roomId);
        rejectReady(err);
      }
    });

    await readyPromise;
  }

  async close(roomId: string): Promise<void> {
    const state = this.rooms.get(roomId);
    if (!state) return;
    state.vfsUnsub?.();
    state.vfsUnsub = undefined;
    this.rooms.delete(roomId);
    this.closeLivePortsForRoom(roomId);
    state.handle.dispose();
    await state.handle.done.catch(() => undefined);
  }

  leave(roomId: string): void {
    this.source.leave(this.deviceId, roomId);
  }

  async forget(roomId: string): Promise<readonly RecentRoom[]> {
    const rooms = await this.source.forget(roomId);
    this.publishRecentIfChanged(rooms);
    return rooms;
  }

  setView(roomId: string, view: TimelineView): void {
    const state = this.rooms.get(roomId);
    if (!state || deepEqual(state.view, view)) return;
    state.view = view;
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
        }
        return { ops, window: state.window, found: true };
      }

      if (state.session?.hasOlder()) {
        state.loadingOlder = true;
        const prevRows = state.windowRows;
        const loaded = await state.session.loadOlder();
        state.loadingOlder = false;
        const postLoadEvents: DataEvent[] = [];
        this.recomputeTimeline(state, postLoadEvents);
        const ops = diffTimelineRows(prevRows, state.windowRows);
        return { ops, window: state.window, found: loaded };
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
    return { ops, window: state.window, found: true };
  }

  searchLoaded(roomId: string, query: string): Promise<readonly FindMatch[]> {
    const state = this.rooms.get(roomId);
    if (!state || !query.trim()) return Promise.resolve([]);
    const snap = state.snapshot ?? this.buildSnapshot(state);
    state.snapshot = snap;
    return Promise.resolve(snap.search(query));
  }

  command<A extends RoomAction>(roomId: string, action: A, payload: PayloadOf<A>): Promise<AnswerOf<A>> {
    return this.source.command(action, roomId, payload);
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
          call.threadId !== undefined || call.surface !== undefined
            ? {
                ...(call.threadId !== undefined ? { threadId: call.threadId } : {}),
                ...(call.surface !== undefined ? { surface: call.surface } : {}),
              }
            : undefined;
        await session.send(call.text, call.replyTo, call.files ? [...call.files] : undefined, thread);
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

  livePort(roomId: string, canvasId: string): Promise<MessagePort> {
    const key = `${roomId}:${canvasId}`;
    const prev = this.liveChannels.get(key);
    if (prev) {
      prev.close();
      this.liveChannels.delete(key);
    }
    const channel = new MessageChannel();
    this.liveChannels.set(key, channel.port1);
    return Promise.resolve(channel.port2);
  }

  /** Direct live-lane forwarding (M10 seam + M1 live-isolation contract): never emits DataEvents or writes stores. */
  dispatchLiveFrame(roomId: string, canvasId: string, frame: ArrayBuffer): boolean {
    if (!this.visible) return false;
    const port = this.liveChannels.get(`${roomId}:${canvasId}`);
    if (!port) return false;
    port.postMessage(frame, [frame]);
    return true;
  }

  setVisibility(state: 'visible' | 'hidden'): void {
    const nextVisible = state === 'visible';
    if (this.visible === nextVisible) return;
    this.visible = nextVisible;
    if (!nextVisible) {
      for (const port of this.liveChannels.values()) {
        port.close();
      }
      this.liveChannels.clear();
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
  }

  readonly events = (listener: (batch: readonly DataEvent[]) => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  dispose(): void {
    this.stopWatch?.();
    this.stopWatch = undefined;
    for (const port of this.liveChannels.values()) {
      port.close();
    }
    this.liveChannels.clear();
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
    for (const [key, port] of this.liveChannels) {
      if (key.startsWith(prefix)) {
        port.close();
        this.liveChannels.delete(key);
      }
    }
  }

  private publishCountsIfChanged(counts: Record<string, UnreadCount>): void {
    if (deepEqual(this.lastCounts, counts)) return;
    this.lastCounts = counts;
    this.emit([{ t: 'counts', counts }]);
  }

  private publishRoomCountIfChanged(state: OpenRoomState): void {
    if (state.closed || !state.session || !state.status?.memberId || !state.readPosition) return;
    const unread = countUnread(
      state.messages.map(m => m.packet.body),
      state.readPosition,
      state.status.memberId,
      [...state.status.members]
    );
    const isHost = state.status.memberId === state.status.ownerId;
    const waiting =
      isHost && state.status.requests.length > 0
        ? waitingOf({ requests: [...state.status.requests], members: [...state.status.members] })
        : undefined;
    const next: UnreadCount = waiting?.length ? { ...unread, waiting } : unread;
    if (deepEqual(state.lastPublishedCount, next)) return;
    state.lastPublishedCount = next;
    state.session.publishCount(next);
  }

  private publishRecentIfChanged(rooms: readonly RecentRoom[]): void {
    if (deepEqual(this.lastRecent, rooms)) return;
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
    const sharedFiles = state.projector.getSharedFiles(
      state.messages,
      state.status?.members ?? []
    );
    const val = { files: state.files, evicted, sharedFiles };
    if (deepEqual(state.lastFiles, val)) return;
    state.lastFiles = val;
    state.revs.files++;
    events.push({ t: 'files', roomId: state.roomId, rev: state.revs.files, value: val });
  }

  private recomputeDecisions(state: OpenRoomState, events: DataEvent[]): void {
    const members = state.status?.members ?? [];
    const decisions = foldDecisions(state.decisionOps, {
      ownerId: state.status?.ownerId,
      members: [...members],
      former: (state.status?.formerDevices ?? []).map(f => ({ id: f.memberId, role: f.role })),
    });
    if (deepEqual(state.decisions, decisions)) return;
    state.decisions = decisions;
    state.revs.decisions++;
    events.push({
      t: 'decisions',
      roomId: state.roomId,
      rev: state.revs.decisions,
      value: decisions,
    });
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
      ...state.tasks.filter(t => t.status === 'done').map(task => ({ kind: 'task' as const, task })),
    ];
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
      readPosition: state.openingReadPosition,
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

  private recomputeTimeline(state: OpenRoomState, events: DataEvent[], added?: SavedMessage): void {
    const snap = this.buildSnapshot(state);
    state.snapshot = snap;
    state.decisions = snap.decisions;
    this.emitThreadsIfChanged(state, snap.threads, events);

    if (state.loadingOlder) {
      const start = 0;
      const end = Math.min(snap.totalRows, this.windowSize);
      const nextWindowRows = snap.materialize(start, end);
      const ops = diffTimelineRows(state.windowRows, nextWindowRows);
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
      const ops = diffTimelineRows(state.windowRows, nextWindowRows);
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
    const ops = diffTimelineRows(state.windowRows, nextWindowRows);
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

  private buildControlApi(): ControlPlaneApi {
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
        const url = controlLink(fields);
        const words = await controlWords(secret, {
          origin,
          name,
          device: self.id,
          sign: self.publicKey,
        });
        return {
          url,
          words,
          secret,
          expiresAt: Date.now() + 15 * 60_000,
        };
      },
      openEnrolled: async (envelope, secret) => {
        const self = await getSelf();
        return openEnrolled(envelope, self, secret);
      },
      connect: async (callbacks: ControlConnectionCallbacks): Promise<ControlConnection> => {
        const self = await getSelf();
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
