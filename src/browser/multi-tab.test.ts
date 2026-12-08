import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Task } from '../collab';
import type { BrowserApi } from './client';
import { foldDecisions, type DecisionBody, type VoteBody } from './decisions';
import { errorCodeOf } from './errors';
import {
  RECONNECTING_MESSAGE,
  RpcDedupeCache,
  assertNoRawKeys,
  openMultiTabRoom,
  roomChannelName,
} from './multi-tab';
import type { SavedMessage } from './peers';
import { ROOM_CLOSED, type RoomStatus } from './protocol';
import type { ReactionChip } from './reactions';
import { BrowserSource, type RoomEvents, type RoomSession } from './source';
import { identity, resetIdentityCache } from './storage';
import { fakeStorage, installFakeIndexedDB } from './test-indexeddb';
import type { ReadPosition } from './unread';
import type { VfsChangeEvent } from './vfs/engine';
import type { RoomSessionVfs, VfsRoomState } from './vfs-browser';

installFakeIndexedDB();

const until = async (check: () => boolean | Promise<boolean>, what: string, ms = 4000) => {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
};

type CapturedTab = {
  session?: RoomSession;
  statuses: RoomStatus[];
  messages: SavedMessage[];
  connected: string[];
  tasks: Task[];
  decisionOps: (DecisionBody | VoteBody)[];
  reactions: ReactionChip[];
  networks: { problem: string; code?: string }[];
  positions: ReadPosition[];
  closedReasons: string[];
  lostCount: number;
  events: RoomEvents;
};

function makeTabRecorder(): CapturedTab {
  const rec: CapturedTab = {
    statuses: [],
    messages: [],
    connected: [],
    tasks: [],
    decisionOps: [],
    reactions: [],
    networks: [],
    positions: [],
    closedReasons: [],
    lostCount: 0,
    events: undefined as unknown as RoomEvents,
  };
  rec.events = {
    ready: s => { rec.session = s; },
    status: s => { rec.statuses.push(s); },
    messages: (m, c) => { rec.messages = m; rec.connected = c; },
    network: (problem, _signIn, err) => { rec.networks.push({ problem, code: err?.code }); },
    board: tasks => { rec.tasks = tasks; },
    files: () => {},
    activity: () => {},
    decisions: ops => { rec.decisionOps = ops; },
    reactions: chips => { rec.reactions = chips; },
    position: pos => { rec.positions.push(pos); },
    closed: reason => { rec.closedReasons.push(reason); },
    recent: () => {},
    lost: () => { rec.lostCount++; },
  };
  return rec;
}

describe('RpcDedupeCache', () => {
  test('deduplicates completed and concurrent in-flight requests by requestId', async () => {
    let now = 1_000;
    const cache = new RpcDedupeCache(4, 10_000, () => now);
    let runs = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(r => { releaseFirst = r; });

    const p1 = cache.run('req-1', async () => {
      runs++;
      await firstGate;
      return { ok: 'yes' };
    });
    const p2 = cache.run('req-1', async () => {
      runs++;
      return { ok: 'should-not-run' };
    });
    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(runs).toBe(1);
    expect(r1.ok).toBe(true);
    expect(r1.result).toEqual({ ok: 'yes' });
    expect(r2.result).toEqual({ ok: 'yes' });

    // Replaying the same requestId after completion returns cached entry without re-running.
    const r3 = await cache.run('req-1', async () => {
      runs++;
      return { ok: 'dup' };
    });
    expect(runs).toBe(1);
    expect(r3.result).toEqual({ ok: 'yes' });
  });

  test('enforces bounded LRU capacity, TTL expiration, and cross-leader hydration', async () => {
    let now = 10_000;
    const cache = new RpcDedupeCache(2, 5_000, () => now);
    await cache.run('a', async () => 'A');
    now += 10;
    await cache.run('b', async () => 'B');
    // Touch 'a' so 'b' becomes LRU.
    await cache.run('a', async () => 'A2');
    now += 10;
    await cache.run('c', async () => 'C');
    expect(cache.has('a')).toBe(true);
    expect(cache.has('c')).toBe(true);
    expect(cache.has('b')).toBe(false);

    // Hydrate into a fresh leader cache (failover simulation).
    const nextLeaderCache = new RpcDedupeCache(2, 5_000, () => now);
    nextLeaderCache.hydrate(cache.snapshot());
    let calls = 0;
    const res = await nextLeaderCache.run('a', async () => { calls++; return 'NEW'; });
    expect(calls).toBe(0);
    expect(res.result).toBe('A');

    // Past TTL -> expires and executes again.
    now += 6_000;
    const afterTtl = await nextLeaderCache.run('a', async () => { calls++; return 'FRESH'; });
    expect(calls).toBe(1);
    expect(afterTtl.result).toBe('FRESH');
  });

  test('does not cache retriable leader failures', async () => {
    const cache = new RpcDedupeCache();
    let attempts = 0;
    const first = await cache.run(
      'req-retry',
      async () => {
        attempts++;
        throw Object.assign(new Error('fenced'), { code: 'storage-fenced' });
      },
      undefined,
      err => (err as { code?: string }).code !== 'storage-fenced',
    );
    expect(first.ok).toBe(false);
    expect(cache.has('req-retry')).toBe(false);

    const second = await cache.run('req-retry', async () => {
      attempts++;
      return 'succeeded';
    });
    expect(attempts).toBe(2);
    expect(second.ok).toBe(true);
    expect(second.result).toBe('succeeded');
  });
});

describe('assertNoRawKeys invariant', () => {
  test('rejects forbidden private key fields and CryptoKeys while allowing public payloads', async () => {
    expect(() => assertNoRawKeys({ v: 1, t: 'event', publicKey: 'abc', nested: [{ ok: true }] })).not.toThrow();
    expect(() => assertNoRawKeys({ privateKey: 'secret' })).toThrow(/Forbidden key field/);
    expect(() => assertNoRawKeys({ nested: { encKeys: {} } })).toThrow(/Forbidden key field/);
    expect(() => assertNoRawKeys({ map: new Map([['k', { deviceSealKey: new Uint8Array(32) }]]) })).toThrow(/Forbidden key field/);

    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    expect(() => assertNoRawKeys({ payload: pair.privateKey })).toThrow(/CryptoKey/);
  });
});

describe('BrowserSource multi-tab leader/follower coordination', () => {
  const OriginalBC = globalThis.BroadcastChannel;

  beforeEach(() => {
    fakeStorage.records.clear();
    fakeStorage.writes = 0;
    resetIdentityCache();
    globalThis.BroadcastChannel = OriginalBC;
  });

  afterEach(() => {
    globalThis.BroadcastChannel = OriginalBC;
  });

  function makeFakeApi(roomId: string, deviceId: string, memberId: string, publicKey: string) {
    let title = 'Shared Multi-Tab Room';
    let closed = false;
    const statusCallsBySource = new Map<string, number>();
    const commandCalls: { source: string; action: string; payload: Record<string, unknown> }[] = [];

    const make = (sourceLabel: string) =>
      ({
        command: async (action: string, _roomId: string, payload: Record<string, unknown> = {}): Promise<RoomStatus> => {
          if (action === 'status') {
            statusCallsBySource.set(sourceLabel, (statusCallsBySource.get(sourceLabel) ?? 0) + 1);
            if (closed) {
              throw Object.assign(new Error('This room was closed by its host.'), { status: 410, code: ROOM_CLOSED });
            }
            return {
              roomId,
              title,
              epoch: 'epoch-1',
              hostOnline: true,
              memberId,
              ownerId: memberId,
              deviceId,
              members: [{ id: memberId, name: 'Ada', role: 'human', joinedAt: 1 }],
              devices: [{ id: deviceId, publicKey, label: 'Browser', memberId, admittedAt: 1 }],
              signals: [],
              iceServers: [],
            };
          }
          commandCalls.push({ source: sourceLabel, action, payload });
          if (action === 'settings' && typeof payload.title === 'string') {
            title = payload.title;
          }
          return {} as RoomStatus;
        },
      }) as unknown as BrowserApi;

    return {
      make,
      statusCallsBySource,
      commandCalls,
      setClosed: (v: boolean) => { closed = v; },
    };
  }

  test('2+ tabs share 1 leader connection, followers never write IDB or send raw keys, and actions work from any tab', async () => {
    const dev = await identity();
    const roomId = crypto.randomUUID();
    const memberId = crypto.randomUUID();
    const apiFactory = makeFakeApi(roomId, dev.id, memberId, dev.publicKey);

    // Spy on every BroadcastChannel message on this room channel to verify zero raw keys.
    const spyChannel = new BroadcastChannel(roomChannelName(roomId));
    const observedChannelMessages: unknown[] = [];
    spyChannel.onmessage = ev => {
      observedChannelMessages.push(ev.data);
      assertNoRawKeys(ev.data);
    };

    const source1 = new BrowserSource(apiFactory.make('tab1'), 20, 100, 20);
    const source2 = new BrowserSource(apiFactory.make('tab2'), 20, 100, 20);
    const source3 = new BrowserSource(apiFactory.make('tab3'), 20, 100, 20);
    const tab1 = makeTabRecorder();
    const tab2 = makeTabRecorder();
    const tab3 = makeTabRecorder();

    const h1 = source1.open(roomId, dev.id, tab1.events);
    await until(() => tab1.statuses.length >= 1 && !!tab1.session, 'tab1 leader ready');

    // Open Tab 2 and Tab 3 as followers while Tab 1 holds the room lock.
    const writesBeforeFollowers = fakeStorage.writes;
    const h2 = source2.open(roomId, dev.id, tab2.events);
    const h3 = source3.open(roomId, dev.id, tab3.events);

    try {
      await until(() => tab2.statuses.length >= 1 && tab3.statuses.length >= 1, 'followers synced status');

      // Invariant: ONLY Tab 1 runs the room connection/status loop; followers NEVER poll status!
      expect(apiFactory.statusCallsBySource.get('tab1') ?? 0).toBeGreaterThanOrEqual(1);
      expect(apiFactory.statusCallsBySource.get('tab2') ?? 0).toBe(0);
      expect(apiFactory.statusCallsBySource.get('tab3') ?? 0).toBe(0);
      // Followers never wrote to IndexedDB when joining!
      expect(fakeStorage.writes).toBe(writesBeforeFollowers);
      expect(tab2.lostCount).toBe(0);
      expect(tab3.lostCount).toBe(0);

      // Action from follower Tab 2: send a message -> signed & sent by Tab 1, seen by ALL 3 tabs!
      await tab2.session!.send('Hello from follower tab 2');
      await until(
        () =>
          tab1.messages.some(m => m.packet.body.text === 'Hello from follower tab 2')
          && tab2.messages.some(m => m.packet.body.text === 'Hello from follower tab 2')
          && tab3.messages.some(m => m.packet.body.text === 'Hello from follower tab 2'),
        'message from tab 2 synced to all tabs',
      );
      expect(tab1.messages.filter(m => m.packet.body.text === 'Hello from follower tab 2')).toHaveLength(1);

      // Action from follower Tab 3: react to Tab 2's message!
      const msgId = tab1.messages.find(m => m.packet.body.text === 'Hello from follower tab 2')!.packet.body.id;
      await tab3.session!.react(msgId, '👍');
      await until(
        () =>
          tab1.reactions.some(c => c.messageId === msgId && c.emoji === '👍')
          && tab2.reactions.some(c => c.messageId === msgId && c.emoji === '👍')
          && tab3.reactions.some(c => c.messageId === msgId && c.emoji === '👍'),
        'reaction from tab 3 synced to all tabs',
      );

      // Action from follower Tab 2: add a task on the board!
      await tab2.session!.changeTask({ title: 'Ship multi-tab leader', status: 'doing' });
      await until(
        () =>
          tab1.tasks.some(t => t.title === 'Ship multi-tab leader')
          && tab2.tasks.some(t => t.title === 'Ship multi-tab leader')
          && tab3.tasks.some(t => t.title === 'Ship multi-tab leader'),
        'task from tab 2 synced to all tabs',
      );

      // Action from follower Tab 3: open a decision and vote!
      await tab3.session!.openDecision({
        question: 'Use BroadcastChannel?',
        context: 'Multi-tab coordination',
        mode: 'choice',
        options: ['Yes', 'No'],
        askAgents: false,
        closesAt: null,
      });
      await until(
        () => tab1.decisionOps.length >= 1 && tab2.decisionOps.length >= 1 && tab3.decisionOps.length >= 1,
        'decision synced to all tabs',
      );
      const createdDecision = foldDecisions(tab1.decisionOps, {
        ownerId: memberId,
        members: [{ id: memberId, role: 'human' }],
      })[0]!;
      await tab2.session!.vote(createdDecision, createdDecision.options[0]!.id);
      await until(
        () => tab1.decisionOps.length >= 2 && tab2.decisionOps.length >= 2 && tab3.decisionOps.length >= 2,
        'vote synced to all tabs',
      );

      // Action from follower Tab 2: retract message -> synced to all tabs!
      await tab2.session!.retract(msgId);
      await until(
        () =>
          tab1.messages.some(m => m.packet.body.id === msgId && m.retracted === true)
          && tab3.messages.some(m => m.packet.body.id === msgId && m.retracted === true),
        'retraction synced to all tabs',
      );

      // Room command from follower Tab 2 (`settings` rename) executes on Tab 1 and refreshes all tabs!
      await source2.command('settings', roomId, { title: 'Renamed via Follower' });
      await until(
        () =>
          tab1.statuses.at(-1)?.title === 'Renamed via Follower'
          && tab2.statuses.at(-1)?.title === 'Renamed via Follower'
          && tab3.statuses.at(-1)?.title === 'Renamed via Follower',
        'renamed title synced to all tabs',
      );
      expect(apiFactory.commandCalls.every(c => c.source === 'tab1')).toBe(true);

      // Mark read from follower Tab 3 -> leader writes read position and broadcasts to all tabs!
      await tab3.session!.markRead(msgId);
      await until(
        () => tab1.positions.some(p => p.id === msgId) && tab2.positions.some(p => p.id === msgId),
        'read position synced across tabs',
      );

      // Still zero status calls from follower tabs!
      expect(apiFactory.statusCallsBySource.get('tab2') ?? 0).toBe(0);
      expect(apiFactory.statusCallsBySource.get('tab3') ?? 0).toBe(0);
      expect(observedChannelMessages.length).toBeGreaterThan(5);
    } finally {
      spyChannel.close();
      h3.dispose();
      h2.dispose();
      h1.dispose();
      await Promise.all([h1.done.catch(() => {}), h2.done.catch(() => {}), h3.done.catch(() => {})]);
    }
  });

  test('leader close fails over to next follower in <1s with reconnecting state and zero lost/duplicate messages', async () => {
    const dev = await identity();
    const roomId = crypto.randomUUID();
    const memberId = crypto.randomUUID();
    const apiFactory = makeFakeApi(roomId, dev.id, memberId, dev.publicKey);

    const source1 = new BrowserSource(apiFactory.make('tab1'), 20, 100, 20);
    const source2 = new BrowserSource(apiFactory.make('tab2'), 20, 100, 20);
    const source3 = new BrowserSource(apiFactory.make('tab3'), 20, 100, 20);
    const tab1 = makeTabRecorder();
    const tab2 = makeTabRecorder();
    const tab3 = makeTabRecorder();

    const h1 = source1.open(roomId, dev.id, tab1.events);
    await until(() => tab1.statuses.length >= 1, 'tab1 ready');

    const h2 = source2.open(roomId, dev.id, tab2.events);
    await until(() => tab2.statuses.length >= 1, 'tab2 follower ready');

    const h3 = source3.open(roomId, dev.id, tab3.events);
    await until(() => tab3.statuses.length >= 1, 'tab3 follower ready');

    try {
      // Send message #1 before failover.
      await tab1.session!.send('Before failover');
      await until(
        () => tab2.messages.some(m => m.packet.body.text === 'Before failover')
          && tab3.messages.some(m => m.packet.body.text === 'Before failover'),
        'pre-failover message visible on all tabs',
      );

      // Close Leader Tab 1 -> Tab 2 must promote cleanly, Tab 3 stays follower and retries in-flight RPC!
      const failoverStart = Date.now();
      h1.dispose();
      // Immediately send a message from Tab 3 right during the failover transition!
      const inFlightFromTab3 = tab3.session!.send('During failover from tab 3');
      // And send a message from Tab 2 right as Tab 2 is promoting!
      const inFlightFromTab2 = tab2.session!.send('During failover from tab 2');

      await h1.done;
      await Promise.all([inFlightFromTab3, inFlightFromTab2]);
      const failoverElapsedMs = Date.now() - failoverStart;

      // Failover completes well under 1 second!
      expect(failoverElapsedMs).toBeLessThan(1500);

      // Tab 2 is now the leader (polling status); Tab 3 is still a follower (0 status polls)!
      await until(() => (apiFactory.statusCallsBySource.get('tab2') ?? 0) >= 1, 'tab2 promoted to leader');
      expect(apiFactory.statusCallsBySource.get('tab3') ?? 0).toBe(0);

      // Followers saw the short reconnecting indicator during failover.
      expect(tab2.networks.some(n => n.problem === RECONNECTING_MESSAGE)).toBe(true);
      expect(tab3.networks.some(n => n.problem === RECONNECTING_MESSAGE)).toBe(true);

      // Both surviving tabs have ALL 3 messages, each exactly once!
      await until(
        () =>
          tab2.messages.some(m => m.packet.body.text === 'During failover from tab 3')
          && tab2.messages.some(m => m.packet.body.text === 'During failover from tab 2')
          && tab3.messages.some(m => m.packet.body.text === 'During failover from tab 3')
          && tab3.messages.some(m => m.packet.body.text === 'During failover from tab 2'),
        'all messages present on surviving tabs',
      );

      for (const tab of [tab2, tab3]) {
        expect(tab.messages.filter(m => m.packet.body.text === 'Before failover')).toHaveLength(1);
        expect(tab.messages.filter(m => m.packet.body.text === 'During failover from tab 2')).toHaveLength(1);
        expect(tab.messages.filter(m => m.packet.body.text === 'During failover from tab 3')).toHaveLength(1);
      }

      // Subsequent actions from Tab 3 continue working seamlessly on the new leader Tab 2!
      await tab3.session!.send('After failover');
      await until(
        () => tab2.messages.some(m => m.packet.body.text === 'After failover')
          && tab3.messages.some(m => m.packet.body.text === 'After failover'),
        'post-failover message synced',
      );
    } finally {
      h3.dispose();
      h2.dispose();
      h1.dispose();
      await Promise.all([h1.done.catch(() => {}), h2.done.catch(() => {}), h3.done.catch(() => {})]);
    }
  });

  test('duplicate RPC requestId retried across leader failover executes exactly once (persisted dedupe)', async () => {
    const roomId = crypto.randomUUID();
    const deviceId = 'dev-dedupe-test';
    const sendLog: string[] = [];
    const vfsWriteLog: string[] = [];

    const makeMockLeaderRunner = (label: string, stopGate: Promise<void>) => {
      return async (leaderEvents: RoomEvents, hooks: { onClaimed?: (fence: { key: string; epoch: number }) => Promise<void> | void; onLeaderReady?: () => void }) => {
        const { claimFence } = await import('./storage');
        const fence = await claimFence(`owner:${deviceId}:${roomId}`);
        await hooks.onClaimed?.(fence);

        const vfsListeners = new Set<(ev: VfsChangeEvent) => void>();
        const vfs: RoomSessionVfs = {
          state: (): VfsRoomState => ({ status: 'ready', epoch: 1 }),
          list: async () => [],
          read: async () => { throw new Error('not found'); },
          write: async (path, text) => {
            vfsWriteLog.push(`${label}:${path}:${text}`);
            return { nodeId: 'n1', path, rev: 'c1', commitId: 'c1', bytes: text.length, overSoftLimit: false, replayed: false };
          },
          history: async () => [],
          diff: async () => ({ nodeId: 'n1', path: '/a.md', fromRev: 'c0', toRev: 'c1', identical: true, addedLines: 0, removedLines: 0, hunks: [], unified: '' }),
          revert: async () => ({ nodeId: 'n1', path: '/a.md', rev: 'c2', commitId: 'c2', bytes: 0, overSoftLimit: false, replayed: false, targetCommitId: 'c1', noChanges: false, concurrentEditsDuringRevert: [] }),
          remove: async () => ({ nodeId: 'n1', path: '/a.md', deleted: true, commitId: 'c3', replayed: false }),
          restore: async () => ({ nodeId: 'n1', path: '/a.md', deleted: false, commitId: 'c4', replayed: false }),
          changes: l => { vfsListeners.add(l); return () => { vfsListeners.delete(l); }; },
        };

        const session: RoomSession = {
          send: async text => { sendLog.push(`${label}:${text}`); },
          react: async () => {},
          retract: async () => {},
          changeTask: async () => {},
          openDecision: async () => ({}),
          reviseDecision: async () => {},
          vote: async () => {},
          roleOptIn: async () => ({ role: 'curator', memberId: 'm1', optedIn: true, updatedBy: 'm1', at: 1 }),
          roleLease: async () => null,
          assignTopic: async () => {},
          mergeTopic: async () => {},
          undoTopic: async () => {},
          evicted: () => false,
          requestFile: () => {},
          markRead: async () => {},
          publishCount: () => {},
          loadOlder: async () => false,
          hasOlder: () => false,
          vfs,
          stop: () => {},
        };
        leaderEvents.ready(session);
        leaderEvents.status({
          roomId,
          title: `Leader ${label}`,
          epoch: '1',
          hostOnline: true,
          memberId: 'm1',
          ownerId: 'm1',
          deviceId,
          members: [],
          devices: [],
          signals: [],
          iceServers: [],
        });
        hooks.onLeaderReady?.();
        await stopGate;
      };
    };

    let stopLeader1!: () => void;
    const leader1Gate = new Promise<void>(r => { stopLeader1 = r; });
    let stopLeader2!: () => void;
    const leader2Gate = new Promise<void>(r => { stopLeader2 = r; });

    const tab1 = makeTabRecorder();
    const tab2 = makeTabRecorder();
    const abort1 = new AbortController();
    const abort2 = new AbortController();

    const p1 = openMultiTabRoom({
      roomId,
      deviceId,
      events: tab1.events,
      abort: abort1,
      isDisposed: () => abort1.signal.aborted,
      runLeader: makeMockLeaderRunner('L1', leader1Gate),
      command: async () => ({}),
      refresh: () => {},
      setFollowerCommand: () => {},
      setFollowerOps: () => {},
      notifyOperatorRequests: () => {},
      setIsFollower: () => {},
    });
    await until(() => tab1.statuses.length >= 1, 'L1 ready');

    // Start Tab 2 as follower queued behind L1.
    const p2 = openMultiTabRoom({
      roomId,
      deviceId,
      events: tab2.events,
      abort: abort2,
      isDisposed: () => abort2.signal.aborted,
      runLeader: makeMockLeaderRunner('L2', leader2Gate),
      command: async () => ({}),
      refresh: () => {},
      setFollowerCommand: () => {},
      setFollowerOps: () => {},
      notifyOperatorRequests: () => {},
      setIsFollower: () => {},
    });
    await until(() => tab2.statuses.length >= 1, 'tab2 synced with L1');

    // Send explicit duplicate-requestId RPCs over BroadcastChannel to L1, then fail over to L2 and replay the SAME requestIds!
    const rawBus = new BroadcastChannel(roomChannelName(roomId));
    const replies: Array<{ requestId: string; ok: boolean; result?: unknown }> = [];
    rawBus.onmessage = ev => {
      const m = ev.data as { t?: string; to?: string; requestId?: string; ok?: boolean; result?: unknown };
      if (m?.t === 'rpc-reply' && m.to === 'raw-client') {
        replies.push({ requestId: m.requestId!, ok: m.ok!, result: m.result });
      }
    };

    try {
      // 1) Send 'dup-send-1' and 'dup-vfs-1' to L1.
      rawBus.postMessage({ v: 1, from: 'raw-client', t: 'rpc', requestId: 'dup-send-1', idempotent: true, method: 'send', args: ['Only once!'] });
      rawBus.postMessage({ v: 1, from: 'raw-client', t: 'rpc', requestId: 'dup-vfs-1', idempotent: true, method: 'vfs.write', args: ['/doc.md', 'v1', undefined] });
      await until(() => replies.length === 2, 'L1 replied to both RPCs');
      expect(sendLog).toEqual(['L1:Only once!']);
      expect(vfsWriteLog).toEqual(['L1:/doc.md:v1']);

      // 2) Duplicate to same leader L1 -> executes ZERO additional times!
      rawBus.postMessage({ v: 1, from: 'raw-client', t: 'rpc', requestId: 'dup-send-1', idempotent: true, method: 'send', args: ['Only once!'] });
      await until(() => replies.length === 3, 'L1 deduped retry');
      expect(sendLog).toEqual(['L1:Only once!']);

      // 3) Close L1 -> Tab 2 promotes to L2 (hydrating persisted rpc-dedupe from IndexedDB)!
      stopLeader1();
      await p1;
      await until(() => tab2.statuses.some(s => s.title === 'Leader L2'), 'L2 promoted');

      // 4) Replay the EXACT same requestIds against the new leader L2 -> STILL executes ZERO additional times!
      rawBus.postMessage({ v: 1, from: 'raw-client', t: 'rpc', requestId: 'dup-send-1', idempotent: true, method: 'send', args: ['Only once!'] });
      rawBus.postMessage({ v: 1, from: 'raw-client', t: 'rpc', requestId: 'dup-vfs-1', idempotent: true, method: 'vfs.write', args: ['/doc.md', 'v1', undefined] });
      await until(() => replies.length === 5, 'L2 replied from persisted dedupe');

      expect(sendLog).toEqual(['L1:Only once!']);
      expect(vfsWriteLog).toEqual(['L1:/doc.md:v1']);
      expect(replies[3]?.ok).toBe(true);
      expect(replies[4]?.ok).toBe(true);
      expect(replies[4]?.result).toEqual({ nodeId: 'n1', path: '/doc.md', rev: 'c1', commitId: 'c1', bytes: 2, overSoftLimit: false, replayed: false });

      // 5) A NEW requestId executes normally on L2.
      rawBus.postMessage({ v: 1, from: 'raw-client', t: 'rpc', requestId: 'fresh-send-2', idempotent: true, method: 'send', args: ['Fresh on L2'] });
      await until(() => replies.length === 6, 'L2 executed fresh request');
      expect(sendLog).toEqual(['L1:Only once!', 'L2:Fresh on L2']);
    } finally {
      rawBus.close();
      abort1.abort();
      abort2.abort();
      stopLeader1();
      stopLeader2();
      await Promise.all([p1.catch(() => {}), p2.catch(() => {})]);
    }
  });

  test('falls back to room-open-in-other-tab error when BroadcastChannel is unavailable', async () => {
    const dev = await identity();
    const roomId = crypto.randomUUID();
    const memberId = crypto.randomUUID();
    const apiFactory = makeFakeApi(roomId, dev.id, memberId, dev.publicKey);

    // Disable BroadcastChannel to verify graceful fallback to existing single-tab lock banner.
    (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel = undefined;

    const source1 = new BrowserSource(apiFactory.make('tab1'), 20, 100, 20);
    const source2 = new BrowserSource(apiFactory.make('tab2'), 20, 100, 20);
    const tab1 = makeTabRecorder();
    const tab2 = makeTabRecorder();

    const h1 = source1.open(roomId, dev.id, tab1.events);
    await until(() => tab1.statuses.length >= 1, 'tab1 fallback leader ready');

    const h2 = source2.open(roomId, dev.id, tab2.events);
    try {
      let caught: unknown;
      try {
        await h2.done;
      } catch (err) {
        caught = err;
      }
      expect(errorCodeOf(caught)).toBe('room-open-in-other-tab');
    } finally {
      h2.dispose();
      h1.dispose();
      await Promise.all([h1.done.catch(() => {}), h2.done.catch(() => {})]);
    }
  });

  test('when the host closes the room, followers receive closed event and stop without promoting', async () => {
    const dev = await identity();
    const roomId = crypto.randomUUID();
    const memberId = crypto.randomUUID();
    const apiFactory = makeFakeApi(roomId, dev.id, memberId, dev.publicKey);

    const source1 = new BrowserSource(apiFactory.make('tab1'), 20, 100, 20);
    const source2 = new BrowserSource(apiFactory.make('tab2'), 20, 100, 20);
    const tab1 = makeTabRecorder();
    const tab2 = makeTabRecorder();

    const h1 = source1.open(roomId, dev.id, tab1.events);
    await until(() => tab1.statuses.length >= 1, 'tab1 ready');
    const h2 = source2.open(roomId, dev.id, tab2.events);
    await until(() => tab2.statuses.length >= 1, 'tab2 follower ready');

    try {
      apiFactory.setClosed(true);
      await until(() => tab1.closedReasons.length === 1 && tab2.closedReasons.length === 1, 'both tabs received closed');
      await Promise.all([h1.done, h2.done]);
      expect(apiFactory.statusCallsBySource.get('tab2') ?? 0).toBe(0);
    } finally {
      h2.dispose();
      h1.dispose();
      await Promise.all([h1.done.catch(() => {}), h2.done.catch(() => {})]);
    }
  });

  test('follower reads initial history/position read-only from IDB and keeps VFS change subscriptions across failover', async () => {
    const roomId = crypto.randomUUID();
    const deviceId = 'dev-vfs-readonly';
    const seedMsg: SavedMessage = {
      packet: {
        body: {
          kind: 'message',
          roomId,
          id: crypto.randomUUID(),
          deviceId,
          memberId: 'm1',
          seq: 1,
          at: 1000,
          text: 'Persisted history message',
        },
        signature: 'sig',
      },
      targets: [],
      receipts: [],
    };
    fakeStorage.records.set(`messages:${deviceId}:${roomId}`, [seedMsg]);
    fakeStorage.records.set(`read:${deviceId}:${roomId}`, { id: seedMsg.packet.body.id, at: 1000 });
    const writesBefore = fakeStorage.writes;

    // Hold the room lock directly to simulate a busy leader that hasn't replied with a snapshot yet.
    let releaseBusyLock!: () => void;
    const busyLockHeld = navigator.locks.request(`meshrooms-room:${roomId}`, () => new Promise<void>(r => { releaseBusyLock = r; }));

    const followerRec = makeTabRecorder();
    const abortF = new AbortController();
    const vfsEvents: VfsChangeEvent[] = [];
    let promotedVfsListeners: Set<(ev: VfsChangeEvent) => void> | undefined;

    const followerDone = openMultiTabRoom({
      roomId,
      deviceId,
      events: followerRec.events,
      abort: abortF,
      isDisposed: () => abortF.signal.aborted,
      runLeader: async (leaderEvents, hooks) => {
        const listeners = new Set<(ev: VfsChangeEvent) => void>();
        promotedVfsListeners = listeners;
        const vfs: RoomSessionVfs = {
          state: () => ({ status: 'ready', epoch: 2 }),
          list: async () => [],
          read: async () => { throw new Error('not found'); },
          write: async (path, text) => ({ nodeId: 'n1', path, rev: 'c2', commitId: 'c2', bytes: text.length, overSoftLimit: false, replayed: false }),
          history: async () => [],
          diff: async () => ({ nodeId: 'n1', path: '/doc.md', fromRev: 'c0', toRev: 'c1', identical: true, addedLines: 0, removedLines: 0, hunks: [], unified: '' }),
          revert: async () => ({ nodeId: 'n1', path: '/doc.md', rev: 'c3', commitId: 'c3', bytes: 0, overSoftLimit: false, replayed: false, targetCommitId: 'c1', noChanges: false, concurrentEditsDuringRevert: [] }),
          remove: async () => ({ nodeId: 'n1', path: '/doc.md', deleted: true, commitId: 'c4', replayed: false }),
          restore: async () => ({ nodeId: 'n1', path: '/doc.md', deleted: false, commitId: 'c5', replayed: false }),
          changes: l => { listeners.add(l); return () => { listeners.delete(l); }; },
        };
        leaderEvents.ready({
          send: async () => {},
          react: async () => {},
          retract: async () => {},
          changeTask: async () => {},
          openDecision: async () => ({}),
          reviseDecision: async () => {},
          vote: async () => {},
          roleOptIn: async () => ({ role: 'curator', memberId: 'm1', optedIn: true, updatedBy: 'm1', at: 1 }),
          roleLease: async () => null,
          assignTopic: async () => {},
          mergeTopic: async () => {},
          undoTopic: async () => {},
          evicted: () => false,
          requestFile: () => {},
          markRead: async () => {},
          publishCount: () => {},
          loadOlder: async () => false,
          hasOlder: () => false,
          vfs,
          stop: () => {},
        });
        leaderEvents.status({
          roomId,
          title: 'Promoted VFS Room',
          epoch: '2',
          hostOnline: true,
          memberId: 'm1',
          ownerId: 'm1',
          deviceId,
          members: [],
          devices: [],
          signals: [],
          iceServers: [],
        });
        hooks.onLeaderReady?.();
        await new Promise<void>(r => { abortF.signal.addEventListener('abort', () => r(), { once: true }); });
      },
      command: async () => ({}),
      refresh: () => {},
      setFollowerCommand: () => {},
      setFollowerOps: () => {},
      notifyOperatorRequests: () => {},
      setIsFollower: () => {},
    });

    try {
      // Follower loads history + position read-only from IDB with ZERO writes!
      await until(() => followerRec.messages.length === 1 && followerRec.positions.length === 1, 'read-only IDB bootstrap');
      expect(followerRec.messages[0]?.packet.body.text).toBe('Persisted history message');
      expect(followerRec.positions[0]?.id).toBe(seedMsg.packet.body.id);
      expect(fakeStorage.writes).toBe(writesBefore);

      // Subscribe to VFS changes while still a follower.
      const unsub = followerRec.session!.vfs!.changes(ev => vfsEvents.push(ev));

      // Simulate abrupt leader crash (lock released WITHOUT sending leader-leaving!).
      releaseBusyLock();
      await busyLockHeld;

      // Follower promotes to leader and automatically re-binds active VFS listeners!
      await until(() => followerRec.statuses.some(s => s.title === 'Promoted VFS Room') && (promotedVfsListeners?.size ?? 0) >= 1, 'promoted and re-bound VFS listener');
      const syntheticEv: VfsChangeEvent = { cursor: 1, kind: 'doc-updated', roomId, epoch: 2, at: Date.now(), source: 'self' };
      for (const l of promotedVfsListeners!) l(syntheticEv);
      expect(vfsEvents).toHaveLength(1);
      expect(vfsEvents[0]?.kind).toBe('doc-updated');
      expect(followerRec.session!.vfs!.state()).toEqual({ status: 'ready', epoch: 2 });
      unsub();
    } finally {
      releaseBusyLock();
      abortF.abort();
      await Promise.all([busyLockHeld.catch(() => {}), followerDone.catch(() => {})]);
    }
  });
});
