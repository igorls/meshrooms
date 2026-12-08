import { defaultNotifySettings } from '@domain/browser/notify-catalog';
import { describe, expect, it } from 'vitest';
import type { Task } from '@domain/collab';
import type { RecentRoom } from '@domain/browser/background';
import type { TaskBody } from '@domain/browser/board';
import type { DecisionBody, VoteBody } from '@domain/browser/decisions';
import type { AttachmentRef } from '@domain/browser/files';
import type { SavedMessage } from '@domain/browser/peers';
import type { RoomStatus } from '@domain/browser/protocol';
import type { ReactionChip } from '@domain/browser/reactions';
import type { RetractBody } from '@domain/browser/retractions';
import type { RoomEvents, RoomSession, RoomSource } from '@domain/browser/source';
import type { ReadPosition, UnreadCount } from '@domain/browser/unread';
import type { EntryContext } from '../boot/entry-context';
import type { DataPlane } from './data-plane';
import type { DataEvent, TimelineRowView, TimelineView } from './protocol.model';

export interface ContractDriver {
  readonly plane: DataPlane;
  readonly storeWrites: () => number;
  readonly pushStatus: (status: RoomStatus) => void;
  readonly pushMessages: (messages: SavedMessage[], connected?: string[], added?: SavedMessage) => void;
  readonly pushBoard?: (tasks: Task[], ops: TaskBody[]) => void;
  readonly pushDecisions?: (ops: (DecisionBody | VoteBody)[]) => void;
  readonly pushReactions: (chips: ReactionChip[]) => void;
  readonly pushRetractions?: (ops: RetractBody[]) => void;
  readonly pushPosition: (pos: ReadPosition) => void;
  readonly pushCounts: (counts: Record<string, UnreadCount>) => void;
  readonly pushLiveFrame: (roomId: string, canvasId: string, frame: ArrayBuffer) => void;
  readonly setCloseGate: (promise: Promise<void>) => void;
  readonly isClosed: () => boolean;
}

export interface ContractOptions {
  readonly isLocal: boolean;
  readonly createDriver: (options?: { windowSize?: number; pageSize?: number; isLocal?: boolean }) => ContractDriver;
}

export const DEFAULT_TIMELINE_VIEW: TimelineView = {
  zoom: 'full',
  expandedStacks: [],
  expandedFolds: [],
  viewerId: 'm-self',
};

export function makeSavedMessage(overrides: {
  id: string;
  deviceId?: string;
  memberId?: string;
  text?: string;
  at?: number;
  seq?: number;
  replyTo?: string;
  threadId?: string;
  surface?: string;
  topicTag?: string;
  attachments?: AttachmentRef[];
  targets?: string[];
  receipts?: string[];
  retracted?: true;
}): SavedMessage {
  return {
    packet: {
      body: {
        kind: 'message',
        roomId: 'room-1',
        id: overrides.id,
        deviceId: overrides.deviceId ?? 'dev-self',
        memberId: overrides.memberId ?? 'm-self',
        text: overrides.text ?? 'Hello',
        at: overrides.at ?? 1_700_000_000_000,
        ...(overrides.seq !== undefined ? { seq: overrides.seq } : {}),
        ...(overrides.replyTo ? { replyTo: overrides.replyTo } : {}),
        ...(overrides.threadId ? { threadId: overrides.threadId } : {}),
        ...(overrides.surface ? { surface: overrides.surface } : {}),
        ...(overrides.topicTag ? { topicTag: overrides.topicTag } : {}),
        ...(overrides.attachments ? { attachments: overrides.attachments } : {}),
      },
      signature: 'sig',
    },
    targets: overrides.targets ?? ['dev-other'],
    receipts: overrides.receipts ?? [],
    ...(overrides.retracted ? { retracted: true as const } : {}),
  };
}

/** 5,000 messages from a person and two agents, one of them (msg-01234) the only match for "needle golden". */
export function build5000Messages(): SavedMessage[] {
  const base = Date.UTC(2026, 10, 1, 9, 0, 0);
  const msgs: SavedMessage[] = [];
  const devSeq = new Map<string, number>();
  for (let i = 0; i < 5000; i++) {
    const isAgent = i % 3 !== 0;
    const memberId = isAgent ? (i % 2 === 0 ? 'm-agent-1' : 'm-agent-2') : 'm-self';
    const deviceId = isAgent ? (i % 2 === 0 ? 'dev-a1' : 'dev-a2') : 'dev-self';
    const seq = (devSeq.get(deviceId) ?? 0) + 1;
    devSeq.set(deviceId, seq);
    const text =
      i === 1234
        ? 'Needle golden match for @Alex in #42'
        : i % 10 === 0
          ? `Status update **step ${String(i)}** for @Alex`
          : `Routine log line ${String(i)} processing item`;
    msgs.push(
      makeSavedMessage({
        id: `msg-${String(i).padStart(5, '0')}`,
        deviceId,
        memberId,
        text,
        at: base + i * 2000,
        seq,
      })
    );
  }
  return msgs;
}

export function makeRoomStatus(overrides: Partial<RoomStatus> = {}): RoomStatus {
  return {
    roomId: 'room-1',
    title: 'Design review',
    epoch: 'ep-1',
    hostOnline: true,
    memberId: 'm-self',
    ownerId: 'm-self',
    deviceId: 'dev-self',
    members: [
      { id: 'm-self', name: 'Alex', role: 'human' },
      { id: 'm-agent', name: 'Scout', role: 'agent', operatorId: 'm-self' },
    ],
    devices: [
      { id: 'dev-self', publicKey: 'pk1', label: 'Browser', memberId: 'm-self', admittedAt: 1 },
      { id: 'dev-other', publicKey: 'pk2', label: 'Agent', memberId: 'm-agent', admittedAt: 2 },
    ],
    ...overrides,
  };
}

export function makeFakeRoomSource(options: { isLocal?: boolean } = {}): {
  source: RoomSource;
  session: RoomSession;
  getEvents: () => RoomEvents | undefined;
  setWatchHooks: (hooks: { counts: (c: Record<string, UnreadCount>) => void; recent: (r: RecentRoom[]) => void }) => void;
  getWatchHooks: () => { counts: (c: Record<string, UnreadCount>) => void; recent: (r: RecentRoom[]) => void } | undefined;
  setCloseGate: (p: Promise<void>) => void;
  isClosed: () => boolean;
  resolveAvatar: (url: string) => void;
  leaveCalls: Array<{ deviceId: string; roomId: string }>;
  storeWrites: { count: number };
} {
  let activeEvents: RoomEvents | undefined;
  let watchHooks: { counts: (c: Record<string, UnreadCount>) => void; recent: (r: RecentRoom[]) => void } | undefined;
  let closeGate: Promise<void> = Promise.resolve();
  let closed = false;
  let avatarLoadedCb: (() => void) | undefined;
  let resolvedAvatarUrl: string | undefined;
  let recentList: RecentRoom[] = [{ id: 'room-1', title: 'Design review' }];
  const leaveCalls: Array<{ deviceId: string; roomId: string }> = [];
  const storeWrites = { count: 0 };

  const fakeSession: RoomSession = {
    send: () => { storeWrites.count++; return Promise.resolve(); },
    react: () => { storeWrites.count++; return Promise.resolve(); },
    retract: () => { storeWrites.count++; return Promise.resolve(); },
    changeTask: () => { storeWrites.count++; return Promise.resolve(); },
    openDecision: () => { storeWrites.count++; return Promise.resolve('dec-1'); },
    reviseDecision: () => { storeWrites.count++; return Promise.resolve(); },
    vote: () => { storeWrites.count++; return Promise.resolve(); },
    roleOptIn: (role, memberId, optedIn) => { storeWrites.count++; return Promise.resolve({ role, memberId, optedIn, updatedBy: 'm-1', at: 0 }); },
    roleLease: () => { storeWrites.count++; return Promise.resolve(null); },
    assignTopic: () => { storeWrites.count++; return Promise.resolve(); },
    mergeTopic: () => { storeWrites.count++; return Promise.resolve(); },
    undoTopic: () => { storeWrites.count++; return Promise.resolve(); },
    evicted: () => false,
    ...(options.isLocal ? {} : { paths: () => Promise.resolve({ 'dev-other': 'direct' as const }) }),
    requestFile: () => undefined,
    markRead: () => { storeWrites.count++; return Promise.resolve(); },
    publishCount: () => undefined,
    loadOlder: () => Promise.resolve(false),
    hasOlder: () => false,
    stop: () => undefined,
  };

  const source: RoomSource = {
    isLocal: !!options.isLocal,
    label: options.isLocal ? 'Meshrooms on this computer' : 'Browser preview',
    ...(options.isLocal
      ? {
          agents: {
            list: () => Promise.resolve({ agents: [], approvalsWaiting: 0 }),
            harnesses: () => Promise.resolve([]),
            sessions: () => Promise.resolve({ harness: 'claude' as const, sessionsAvailable: true, truncated: false, sessions: [] }),
            create: input => Promise.resolve({
              id: 'a-1',
              name: input.name,
              harness: input.harness,
              label: 'Claude',
              model: null,
              custom: false,
              createdAt: '2026-11-28T00:00:00Z',
              rooms: [],
            }),
            remove: () => Promise.resolve(),
            putIntoRoom: () => Promise.resolve({ state: 'connected' as const }),
            bind: () => Promise.resolve({ state: 'bound' as const }),
            unbind: () => Promise.resolve({ wakes: 'unbound' }),
            apps: () => Promise.resolve({ apps: [], deliveries: [] }),
            deliveries: () => Promise.resolve([]),
            configureApp: () => Promise.resolve(),
            resolveDelivery: () => Promise.resolve(),
          },
          notifications: {
            read: () => Promise.resolve('mentions' as const),
            save: (_roomId, level) => Promise.resolve(level),
            settings: () => Promise.resolve({ settings: defaultNotifySettings(), locale: 'en', rooms: {}, available: true }),
            saveSettings: input =>
              Promise.resolve({ settings: input.settings ?? defaultNotifySettings(), locale: input.locale ?? 'en', rooms: {} }),
            test: () => Promise.resolve(),
            viewing: () => Promise.resolve(),
          },
        }
      : {}),
    start: () => Promise.resolve({ deviceId: 'dev-self', recent: recentList, name: 'Alex' }),
    health: () => Promise.resolve({ inviteRequired: false }),
    room: () => Promise.resolve({ title: 'Design review', historyForNewcomers: false }),
    open: (_roomId, _deviceId, events) => {
      closed = false;
      activeEvents = events;
      let resolveDone!: () => void;
      const done = new Promise<void>(resolve => { resolveDone = resolve; });
      queueMicrotask(() => { events.ready(fakeSession); });
      return {
        done,
        dispose: () => {
          void closeGate.then(() => {
            closed = true;
            resolveDone();
          });
        },
      };
    },
    command: () => Promise.resolve({ ok: true }),
    forget: roomId => {
      recentList = recentList.filter(r => r.id !== roomId);
      return Promise.resolve(recentList);
    },
    rememberJoined: (roomId, status) => {
      if (typeof status.memberId !== 'string') return Promise.resolve({ listed: false });
      if (recentList.some(r => r.id === roomId)) return Promise.resolve({ listed: true });
      recentList = [{ id: roomId, title: String(status.title) }, ...recentList];
      return Promise.resolve({ listed: true, rooms: recentList });
    },
    counts: () => ({}),
    watch: (_deviceId, _openRoom, on) => {
      watchHooks = on;
      return () => { watchHooks = undefined; };
    },
    leave: (deviceId, roomId) => {
      leaveCalls.push({ deviceId, roomId });
    },
    roomOrigin: () => 'https://example.test',
    avatar: (_roomId, _memberId, _hash, loaded) => {
      if (!options.isLocal) return '/api/lobby/rooms/room-1/avatars/m-self?h=abc';
      if (resolvedAvatarUrl) return resolvedAvatarUrl;
      avatarLoadedCb = loaded;
      return undefined;
    },
    readPref: () => Promise.resolve(undefined),
    writePref: () => Promise.resolve(),
  };

  return {
    source,
    session: fakeSession,
    getEvents: () => activeEvents,
    setWatchHooks: hooks => { watchHooks = hooks; },
    getWatchHooks: () => watchHooks,
    setCloseGate: p => { closeGate = p; },
    isClosed: () => closed,
    resolveAvatar: url => {
      resolvedAvatarUrl = url;
      avatarLoadedCb?.();
    },
    leaveCalls,
    storeWrites,
  };
}

export const ENTRY_FIXTURE: EntryContext = {
  isLocal: false,
  accessTicket: null,
  pairLink: null,
  hostPins: {},
  createRoomHash: false,
  desktopAppHash: false,
  locale: 'en',
  formatLocale: 'en-US',
};

const FORBIDDEN_ENGLISH_COPY = [
  'Message deleted',
  'Former member',
  'Mentions you',
  'Blocker note',
  'Approval note',
  'Review note',
  'For people',
  'Shared ',
  'is answering',
];

export function defineDataPlaneContractSuite(name: string, options: ContractOptions): void {
  describe(`DataPlane contract (${name})`, () => {
    it('silence: identical status push emits no event, and one changed member emits only parts.members', async () => {
      const drv = options.createDriver();
      const events: DataEvent[] = [];
      drv.plane.events(batch => events.push(...batch));
      await drv.plane.start({ ...ENTRY_FIXTURE, isLocal: options.isLocal });
      await drv.plane.open('room-1', DEFAULT_TIMELINE_VIEW);

      const initial = makeRoomStatus();
      drv.pushStatus(initial);
      expect(events.filter(e => e.t === 'room.status')).toHaveLength(1);

      events.length = 0;
      drv.pushStatus(makeRoomStatus({ signals: [{ seq: 1, from: 'd', session: 's', targetSession: 't', description: { type: 'offer', sdp: 'x' } }] }));
      expect(events).toEqual([]);

      drv.pushStatus(
        makeRoomStatus({
          members: [
            { id: 'm-self', name: 'Alex Updated', role: 'human' },
            { id: 'm-agent', name: 'Scout', role: 'agent', operatorId: 'm-self' },
          ],
        })
      );
      const statusEvents = events.filter((e): e is Extract<DataEvent, { t: 'room.status' }> => e.t === 'room.status');
      expect(statusEvents).toHaveLength(1);
      expect(Object.keys(statusEvents[0].parts)).toEqual(['members']);
    });

    it('one-row deltas: receipt is one patch, new message is an insert plus day divider when day changes', async () => {
      const drv = options.createDriver();
      const events: DataEvent[] = [];
      drv.plane.events(batch => events.push(...batch));
      await drv.plane.start({ ...ENTRY_FIXTURE, isLocal: options.isLocal });
      await drv.plane.open('room-1', DEFAULT_TIMELINE_VIEW);
      drv.pushStatus(makeRoomStatus());

      const m1 = makeSavedMessage({ id: 'msg-1', at: Date.UTC(2026, 10, 28, 10, 0, 0) });
      drv.pushMessages([m1]);
      events.length = 0;

      // Receipt arrives on m1 -> single patch
      const m1Receipted = makeSavedMessage({
        id: 'msg-1',
        at: Date.UTC(2026, 10, 28, 10, 0, 0),
        receipts: ['dev-other'],
      });
      drv.pushMessages([m1Receipted]);
      const receiptDeltas = events.filter((e): e is Extract<DataEvent, { t: 'timeline.delta' }> => e.t === 'timeline.delta');
      expect(receiptDeltas).toHaveLength(1);
      expect(receiptDeltas[0].ops).toHaveLength(1);
      expect(receiptDeltas[0].ops[0].op).toBe('patch');

      // New message on next day -> insert containing day divider + message
      events.length = 0;
      const m2 = makeSavedMessage({
        id: 'msg-2',
        memberId: 'm-agent',
        deviceId: 'dev-other',
        text: 'Next day update',
        at: Date.UTC(2026, 10, 29, 9, 0, 0),
      });
      drv.pushMessages([m1Receipted, m2], [], m2);
      const appendDeltas = events.filter((e): e is Extract<DataEvent, { t: 'timeline.delta' }> => e.t === 'timeline.delta');
      expect(appendDeltas).toHaveLength(1);
      expect(appendDeltas[0].ops).toHaveLength(1);
      expect(appendDeltas[0].ops[0].op).toBe('insert');
      if (appendDeltas[0].ops[0].op === 'insert') {
        expect(appendDeltas[0].ops[0].rows.map(r => r.kind)).toEqual(['day', 'message']);
      }
    });

    it('windowing: prepend preserves keys, around finds key, moving emits insert+trim, detached updates newerUnread, newest resets', async () => {
      const drv = options.createDriver({ windowSize: 4, pageSize: 2 });
      const events: DataEvent[] = [];
      drv.plane.events(batch => events.push(...batch));
      await drv.plane.start({ ...ENTRY_FIXTURE, isLocal: options.isLocal });
      await drv.plane.open('room-1', DEFAULT_TIMELINE_VIEW);
      drv.pushStatus(makeRoomStatus());

      const base = Date.UTC(2026, 10, 28, 12, 0, 0);
      const msgs = Array.from({ length: 6 }, (_, i) =>
        makeSavedMessage({
          id: `msg-${String(i + 1)}`,
          memberId: i % 2 === 0 ? 'm-self' : 'm-agent',
          deviceId: i % 2 === 0 ? 'dev-self' : 'dev-other',
          text: `Message ${String(i + 1)}`,
          at: base + i * 1000,
        })
      );
      drv.pushMessages(msgs);

      // page({ older: true }) prepends and trims from end -> detached with hasNewer: true
      events.length = 0;
      const olderRes = await drv.plane.page('room-1', { older: true });
      expect(olderRes.ops.some(o => o.op === 'insert')).toBe(true);
      expect(olderRes.ops.some(o => o.op === 'trim' && o.from === 'end')).toBe(true);
      expect(olderRes.window.hasNewer).toBe(true);

      // While detached, a new message from another member only updates window.newerUnread
      events.length = 0;
      const m7 = makeSavedMessage({
        id: 'msg-7',
        memberId: 'm-agent',
        deviceId: 'dev-other',
        text: 'Detached arrival',
        at: base + 7000,
      });
      drv.pushMessages([...msgs, m7], [], m7);
      const detachedDeltas = events.filter((e): e is Extract<DataEvent, { t: 'timeline.delta' }> => e.t === 'timeline.delta');
      expect(detachedDeltas).toHaveLength(1);
      expect(detachedDeltas[0].ops).toEqual([]);
      expect(detachedDeltas[0].window.newerUnread).toBeGreaterThan(0);

      // page({ around }) returns a window containing the target key
      const targetKey = ['dev-self', 'msg-1'].join(':');
      const aroundRes = await drv.plane.page('room-1', { around: targetKey });
      expect(aroundRes.found).toBe(true);
      if (aroundRes.ops[0]?.op === 'reset') {
        expect(aroundRes.ops[0].rows.some(r => r.key === targetKey)).toBe(true);
      }

      // page({ newest: true }) emits reset with hasNewer: false
      const newestRes = await drv.plane.page('room-1', { newest: true });
      expect(newestRes.ops[0]?.op).toBe('reset');
      expect(newestRes.window.hasNewer).toBe(false);
      expect(newestRes.window.newerUnread).toBe(0);
    });

    it('lifecycle: close awaits source flush/locks before resolving, leave and forget delegate properly', async () => {
      const drv = options.createDriver();
      await drv.plane.start({ ...ENTRY_FIXTURE, isLocal: options.isLocal });
      await drv.plane.open('room-1', DEFAULT_TIMELINE_VIEW);

      let releaseClose!: () => void;
      drv.setCloseGate(new Promise<void>(resolve => { releaseClose = resolve; }));

      let closeSettled = false;
      const closing = drv.plane.close('room-1').then(() => {
        closeSettled = true;
      });
      await Promise.resolve();
      expect(closeSettled).toBe(false);
      expect(drv.isClosed()).toBe(false);

      releaseClose();
      await closing;
      expect(closeSettled).toBe(true);
      expect(drv.isClosed()).toBe(true);

      await drv.plane.open('room-1', DEFAULT_TIMELINE_VIEW);
      drv.plane.leave('room-1');
      const remaining = await drv.plane.forget('room-1');
      expect(remaining).toEqual([]);
    });

    it('rememberJoined: a room admitted without being opened joins the recent list the page shows, once', async () => {
      const drv = options.createDriver();
      const events: DataEvent[] = [];
      drv.plane.events(batch => events.push(...batch));
      await drv.plane.start({ ...ENTRY_FIXTURE, isLocal: options.isLocal });
      expect(await drv.plane.rememberJoined?.('room-phone', { title: 'Phone room' })).toBe(false);
      expect(await drv.plane.rememberJoined?.('room-phone', { memberId: 'm-1', title: 'Phone room' })).toBe(true);
      const recent = events.filter(e => e.t === 'recent');
      expect(recent.at(-1)).toEqual({ t: 'recent', rooms: [{ id: 'room-phone', title: 'Phone room' }, { id: 'room-1', title: 'Design review' }] });
      expect(await drv.plane.rememberJoined?.('room-phone', { memberId: 'm-1', title: 'Phone room' })).toBe(true);
      expect(events.filter(e => e.t === 'recent')).toHaveLength(recent.length);
    });

    it('capabilities & searchLoaded: origin, avatars, mode-specific APIs, canvas, and search', async () => {
      const drv = options.createDriver();
      const events: DataEvent[] = [];
      drv.plane.events(batch => events.push(...batch));
      await drv.plane.start({ ...ENTRY_FIXTURE, isLocal: options.isLocal });
      await drv.plane.open('room-1', DEFAULT_TIMELINE_VIEW);
      drv.pushStatus(makeRoomStatus());
      drv.pushMessages([
        makeSavedMessage({ id: 'msg-find', text: 'Needle in haystack' }),
      ]);

      expect(drv.plane.roomOrigin('room-1')).toBe('https://example.test');
      expect(drv.plane.canvas).toBeUndefined();

      if (options.isLocal) {
        expect(drv.plane.localAgents).toBeDefined();
        expect(drv.plane.agentApps).toBeDefined();
        expect(drv.plane.roomNotifications).toBeDefined();
        expect(drv.plane.avatars.acquire('room-1', 'm-self', 'h1')).toBe('pending');
        drv.plane.avatars.release('room-1', 'm-self', 'h1');
      } else {
        expect(drv.plane.localAgents).toBeUndefined();
        expect(drv.plane.agentApps).toBeUndefined();
        expect(drv.plane.roomNotifications).toBeUndefined();
        const url = drv.plane.avatars.acquire('room-1', 'm-self', 'h1');
        expect(url).toContain('/avatars/m-self');
        expect(await drv.plane.paths?.('room-1')).toEqual({ 'dev-other': 'direct' });
      }

      const matches = await drv.plane.searchLoaded?.('room-1', 'needle');
      expect(matches?.map(m => m.messageId)).toEqual(['msg-find']);
    });

    it('no display copy: events and projected rows contain zero hard-coded English display strings', async () => {
      const drv = options.createDriver();
      const events: DataEvent[] = [];
      drv.plane.events(batch => events.push(...batch));
      await drv.plane.start({ ...ENTRY_FIXTURE, isLocal: options.isLocal });
      await drv.plane.open('room-1', { zoom: 'focused', expandedStacks: [], expandedFolds: [], viewerId: 'm-self' });
      drv.pushStatus(makeRoomStatus({
        claims: [{ messageId: 'msg-claim', memberId: 'm-agent', at: Date.now(), until: Date.now() + 60_000 }],
      }));

      const msgs = [
        makeSavedMessage({ id: 'msg-claim', memberId: 'm-self', text: 'Anyone around?', at: 1_700_000_000_000 }),
        makeSavedMessage({ id: 'msg-del', memberId: 'unknown-member', text: '', retracted: true, at: 1_700_000_001_000 }),
        makeSavedMessage({ id: 'msg-a1', memberId: 'm-agent', deviceId: 'dev-other', text: '@Alex Can we ship?', replyTo: 'msg-claim', at: 1_700_000_002_000 }),
        makeSavedMessage({ id: 'msg-a2', memberId: 'm-agent-2', deviceId: 'dev-other-2', text: 'Blocker: waiting on you', replyTo: 'msg-claim', at: 1_700_000_003_000 }),
      ];
      drv.pushMessages(msgs);

      const serialized = JSON.stringify(events);
      for (const phrase of FORBIDDEN_ENGLISH_COPY) {
        expect(serialized).not.toContain(phrase);
      }
      const delta = events.find((e): e is Extract<DataEvent, { t: 'timeline.delta' }> => e.t === 'timeline.delta');
      expect(delta).toBeDefined();
      if (delta && delta.ops[0]?.op === 'reset') {
        const kinds = new Set(delta.ops[0].rows.map((r: TimelineRowView) => r.kind));
        expect(kinds.has('message')).toBe(true);
      }
    });

    it('live isolation: live frame emits 0 DataEvents and 0 store writes, appears only on livePort, hidden closes port', async () => {
      const drv = options.createDriver();
      const events: DataEvent[] = [];
      drv.plane.events(batch => events.push(...batch));
      await drv.plane.start({ ...ENTRY_FIXTURE, isLocal: options.isLocal });
      await drv.plane.open('room-1', DEFAULT_TIMELINE_VIEW);

      const port = await drv.plane.livePort('room-1', 'canvas-1');
      const received: ArrayBuffer[] = [];
      port.onmessage = ev => {
        received.push(ev.data as ArrayBuffer);
      };
      port.start();

      events.length = 0;
      const writesBefore = drv.storeWrites();
      const frame = new Uint8Array([1, 2, 3, 4]).buffer;
      drv.pushLiveFrame('room-1', 'canvas-1', frame);

      const yieldTurn = () =>
        new Promise<void>(resolve => {
          const ch = new MessageChannel();
          ch.port1.onmessage = () => {
            ch.port1.close();
            ch.port2.close();
            resolve();
          };
          ch.port2.postMessage(0);
        });

      await yieldTurn();
      expect(events).toEqual([]);
      expect(drv.storeWrites()).toBe(writesBefore);
      expect(received).toHaveLength(1);
      expect(new Uint8Array(received[0])).toEqual(new Uint8Array([1, 2, 3, 4]));

      // Hidden tab closes its port -> subsequent live frames are dropped
      drv.plane.setVisibility('hidden');
      drv.pushLiveFrame('room-1', 'canvas-1', new Uint8Array([9, 9]).buffer);
      await yieldTurn();
      expect(received).toHaveLength(1);
    });

    it('visibility: while hidden, timeline deltas are withheld and counts still arrive', async () => {
      const drv = options.createDriver();
      const events: DataEvent[] = [];
      drv.plane.events(batch => events.push(...batch));
      await drv.plane.start({ ...ENTRY_FIXTURE, isLocal: options.isLocal });
      await drv.plane.open('room-1', DEFAULT_TIMELINE_VIEW);
      drv.pushStatus(makeRoomStatus());

      events.length = 0;
      drv.plane.setVisibility('hidden');
      drv.pushMessages([makeSavedMessage({ id: 'msg-hidden', text: 'While away' })]);
      drv.pushCounts({ 'room-1': { unread: 2, mentions: 1 } });

      expect(events.some(e => e.t === 'timeline.delta')).toBe(false);
      expect(events.some(e => e.t === 'counts')).toBe(true);

      drv.plane.setVisibility('visible');
      expect(events.some(e => e.t === 'timeline.delta')).toBe(true);
    });

    it('stacks, folds, zoom toggle, unread suppression, and around(key) jump into collapsed stack', async () => {
      const drv = options.createDriver();
      const events: DataEvent[] = [];
      drv.plane.events(batch => events.push(...batch));
      await drv.plane.start({ ...ENTRY_FIXTURE, isLocal: options.isLocal });
      await drv.plane.open('room-1', {
        zoom: 'focused',
        expandedStacks: [],
        expandedFolds: [],
        viewerId: 'm-self',
      });
      drv.pushStatus(
        makeRoomStatus({
          members: [
            { id: 'm-self', name: 'Alex', role: 'human' },
            { id: 'm-agent', name: 'Scout', role: 'agent', operatorId: 'm-self' },
            { id: 'm-agent-2', name: 'Planner', role: 'agent', operatorId: 'm-self' },
          ],
        })
      );

      const base = Date.UTC(2026, 10, 28, 12, 0, 0);
      const msgs = [
        makeSavedMessage({ id: 'm-human', memberId: 'm-self', deviceId: 'dev-self', text: 'Check this', at: base }),
        makeSavedMessage({ id: 'm-a1', memberId: 'm-agent', deviceId: 'dev-a1', text: 'Working on step 1', replyTo: 'm-human', at: base + 1000 }),
        makeSavedMessage({ id: 'm-a2', memberId: 'm-agent-2', deviceId: 'dev-a2', text: '@Alex Can you confirm?', replyTo: 'm-human', at: base + 2000 }),
        makeSavedMessage({ id: 'm-a3', memberId: 'm-agent', deviceId: 'dev-a1', text: 'Silent follow-up note', replyTo: 'm-human', at: base + 3000 }),
      ];
      drv.pushPosition({ id: 'm-a2', at: base + 2000 });
      drv.pushMessages(msgs, [], msgs[3]);

      const delta = events.filter((e): e is Extract<DataEvent, { t: 'timeline.delta' }> => e.t === 'timeline.delta').at(-1);
      expect(delta).toBeDefined();
      const rows = delta?.ops[0]?.op === 'reset' ? delta.ops[0].rows : [];
      const stack = rows.find((r): r is Extract<TimelineRowView, { kind: 'stack' }> => r.kind === 'stack');
      expect(stack).toBeDefined();
      expect(stack?.expanded).toBe(false);
      expect(stack?.jumpChips).toHaveLength(2);
      expect(stack?.pinnedActions.map(p => p.kind)).toContain('mention-you');
      // m-a3 is hidden inside collapsed stack without a pin -> unread-divider suppressed
      expect(rows.some(r => r.kind === 'unread-divider')).toBe(false);

      // Find in room finds hidden message inside collapsed stack by text and author
      const textMatches = await drv.plane.searchLoaded?.('room-1', 'silent follow-up');
      expect(textMatches?.map(m => m.messageId)).toEqual(['m-a3']);
      const authorMatches = await drv.plane.searchLoaded?.('room-1', 'planner');
      expect(authorMatches?.map(m => m.messageId)).toEqual(['m-a2']);

      // page({ around }) auto-expands the stack containing m-a3
      const hiddenKey = ['dev-a1', 'm-a3'].join(':');
      const around = await drv.plane.page('room-1', { around: hiddenKey });
      expect(around.found).toBe(true);
      if (stack) {
        expect(around.expandedStacks).toContain(stack.stackId);
      }
      if (around.ops[0]?.op === 'reset') {
        expect(around.ops[0].rows.some(r => r.key === hiddenKey)).toBe(true);
      }

      // Switching zoom to full flattens the stack into message rows
      events.length = 0;
      drv.plane.setView('room-1', { zoom: 'full', expandedStacks: [], expandedFolds: [], viewerId: 'm-self' });
      const zoomDelta = events.find((e): e is Extract<DataEvent, { t: 'timeline.delta' }> => e.t === 'timeline.delta');
      expect(zoomDelta).toBeDefined();
      const newest = await drv.plane.page('room-1', { newest: true });
      if (newest.ops[0]?.op === 'reset') {
        expect(newest.ops[0].rows.some(r => r.kind === 'stack')).toBe(false);
        expect(newest.ops[0].rows.filter(r => r.kind === 'message')).toHaveLength(4);
      }
    });
  });
}
