import { describe, expect, it } from 'vitest';
import { messagesForYou } from '@domain/browser/attention';
import type { TaskBody } from '@domain/browser/board';
import { analyzeHistory, canonicalMessageKeys } from '@domain/browser/history-sync';
import type { SavedMessage } from '@domain/browser/peers';
import { collectSharedFiles } from '@domain/browser/work-stream';
import { DEFAULT_ROOM_SETTINGS } from '@domain/browser/protocol';
import {
  DEFAULT_TIMELINE_VIEW,
  ENTRY_FIXTURE,
  defineDataPlaneContractSuite,
  makeFakeRoomSource,
  makeRoomStatus,
  makeSavedMessage,
  type ContractDriver,
} from './data-plane.contract';
import { deepEqual } from './deep-equal';
import { InThreadDataPlane, sameMessageList } from './in-thread-data-plane';
import { TimelineProjector, deepEqual as reexportedDeepEqual, projectTimeline, statusPartsOf } from './projection';
import { PAGE_SIZE, WINDOW_CAP, type DataEvent, type TimelineRowView } from './protocol.model';

function createInThreadDriver(
  isLocalDefault: boolean,
  options: { windowSize?: number; pageSize?: number; isLocal?: boolean } = {}
): ContractDriver {
  const isLocal = options.isLocal ?? isLocalDefault;
  const fake = makeFakeRoomSource({ isLocal });
  const plane = new InThreadDataPlane(fake.source, {
    windowSize: options.windowSize,
    pageSize: options.pageSize,
  });

  return {
    plane,
    storeWrites: () => fake.storeWrites.count,
    pushStatus: status => fake.getEvents()?.status(status),
    pushMessages: (messages, connected = [], added) => fake.getEvents()?.messages(messages, connected, added),
    pushBoard: (tasks, ops) => fake.getEvents()?.board(tasks, ops),
    pushDecisions: ops => fake.getEvents()?.decisions(ops),
    pushReactions: chips => fake.getEvents()?.reactions(chips),
    pushRetractions: ops => fake.getEvents()?.retractions?.(ops),
    pushPosition: pos => fake.getEvents()?.position(pos),
    pushCounts: counts => fake.getWatchHooks()?.counts(counts),
    pushLiveFrame: (roomId, canvasId, frame) => {
      plane.dispatchLiveFrame(roomId, canvasId, frame);
    },
    setCloseGate: p => fake.setCloseGate(p),
    isClosed: () => fake.isClosed(),
  };
}

defineDataPlaneContractSuite('InThreadDataPlane / hosted', {
  isLocal: false,
  createDriver: opts => createInThreadDriver(false, opts),
});

defineDataPlaneContractSuite('InThreadDataPlane / local', {
  isLocal: true,
  createDriver: opts => createInThreadDriver(true, opts),
});

function build5000Messages(): SavedMessage[] {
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

describe('M2 projection, bounded window, searchLoaded, and 5,000-message benchmarks', () => {
  it('projects every M2 TimelineRowView kind accurately with zero display copy', () => {
    const base = Date.UTC(2026, 10, 28, 10, 0, 0);
    const status = {
      roomId: 'room-1',
      title: 'M2 Room',
      epoch: 'ep-1',
      hostOnline: true,
      memberId: 'm-self',
      ownerId: 'm-self',
      deviceId: 'dev-self',
      request: undefined,
      requests: [],
      members: [
        { id: 'm-self', name: 'Alex', role: 'human' as const },
        { id: 'm-agent-1', name: 'Scout', role: 'agent' as const, operatorId: 'm-self', harness: 'codex' },
        { id: 'm-agent-2', name: 'Planner', role: 'agent' as const, operatorId: 'm-self', harness: 'claude' },
      ],
      devices: [],
      formerDevices: [],
      renames: [
        { id: 'ren-1', memberId: 'm-agent-1', by: 'm-self', from: 'Bot', to: 'Scout', at: base + 1000 },
      ],
      roomRenames: [{ id: 'room-ren-1', by: 'm-self', from: 'Kickoff', to: 'M2 Room', at: base + 1100 }],
      settings: { ...DEFAULT_ROOM_SETTINGS, floor: 'people-and-agents' as const, historyForNewcomers: true },
      historyForNewcomers: true,
      repositories: ['acme/meshrooms'],
      claims: [
        { messageId: 'm-human', memberId: 'm-agent-1', at: base, until: base + 120_000 },
      ],
      roleLeases: [],
      roleOptIns: [],
      agentInvites: [],
      expiresAt: undefined,
      relayUrl: undefined,
    };

    // Include an interior seq gap on dev-self (seq 1 then seq 3), an equivocation on dev-eq (seq 1 twice),
    // a cross-device id collision on m-col, a thread exceeding AGENT_CHAIN_LIMIT=8, a stack, and a fold.
    const chainMsgs: SavedMessage[] = [
      makeSavedMessage({ id: 'm-human', deviceId: 'dev-self', memberId: 'm-self', text: 'Start chain', at: base, seq: 1 }),
      makeSavedMessage({ id: 'm-grouped', deviceId: 'dev-self', memberId: 'm-self', text: 'Grouped line', at: base + 500, seq: 3 }),
      makeSavedMessage({ id: 'm-former', deviceId: 'dev-gone', memberId: 'm-gone', text: 'From departed member', at: base + 600, seq: 1 }),
      makeSavedMessage({ id: 'm-eq-1', deviceId: 'dev-eq', memberId: 'm-agent-1', text: 'First eq', at: base + 700, seq: 1 }),
      makeSavedMessage({ id: 'm-eq-2', deviceId: 'dev-eq', memberId: 'm-agent-1', text: 'Second eq', at: base + 800, seq: 1 }),
      makeSavedMessage({ id: 'm-col', deviceId: 'dev-self', memberId: 'm-self', text: 'Original id', at: base + 900, seq: 4 }),
      makeSavedMessage({ id: 'm-col', deviceId: 'dev-a2', memberId: 'm-agent-2', text: 'Colliding id', at: base + 950, seq: 1 }),
      // Stack replies to m-grouped
      makeSavedMessage({ id: 'm-s1', deviceId: 'dev-a1', memberId: 'm-agent-1', text: 'Agent 1 reply', replyTo: 'm-grouped', at: base + 2000, seq: 1 }),
      makeSavedMessage({ id: 'm-s2', deviceId: 'dev-a2', memberId: 'm-agent-2', text: '@Alex Ready for review?', replyTo: 'm-grouped', at: base + 3000, seq: 2 }),
    ];

    // 8 agent hops in a chain from m-chain-0 to trigger thread-pause-note
    let prevId = 'm-chain-0';
    chainMsgs.push(
      makeSavedMessage({ id: prevId, deviceId: 'dev-self', memberId: 'm-self', text: '@Scout go', at: base + 10_000, seq: 5 })
    );
    for (let h = 1; h <= 8; h++) {
      const id = `m-chain-${String(h)}`;
      const isA1 = h % 2 === 1;
      chainMsgs.push(
        makeSavedMessage({
          id,
          deviceId: isA1 ? 'dev-a1' : 'dev-a2',
          memberId: isA1 ? 'm-agent-1' : 'm-agent-2',
          text: `Hop ${String(h)}`,
          replyTo: prevId,
          at: base + 10_000 + h * 1000,
          seq: h + 10,
        })
      );
      prevId = id;
    }

    const taskOps: TaskBody[] = [
      {
        kind: 'task',
        roomId: 'room-1',
        id: 'ev-1',
        deviceId: 'dev-self',
        memberId: 'm-self',
        at: base + 1500,
        taskId: 't-1',
        revision: 1,
        title: 'Human task',
        notes: '',
        status: 'todo',
        assigneeId: null,
      },
      {
        kind: 'task',
        roomId: 'room-1',
        id: 'ev-2',
        deviceId: 'dev-a1',
        memberId: 'm-agent-1',
        at: base + 1600,
        taskId: 't-2',
        revision: 1,
        title: 'Agent task 1',
        notes: '',
        status: 'todo',
        assigneeId: null,
      },
      {
        kind: 'task',
        roomId: 'room-1',
        id: 'ev-3',
        deviceId: 'dev-a2',
        memberId: 'm-agent-2',
        at: base + 1700,
        taskId: 't-3',
        revision: 1,
        title: 'Agent task 2',
        notes: '',
        status: 'doing',
        assigneeId: 'm-agent-2',
      },
    ];

    const decisionOps = [
      {
        kind: 'decision' as const,
        roomId: 'room-1',
        id: 'dec-op-1',
        deviceId: 'dev-self',
        memberId: 'm-self',
        at: base + 1800,
        createdBy: 'm-self',
        decisionId: 'dec-1',
        revision: 1,
        question: 'Ship M2?',
        context: '',
        mode: 'choice' as const,
        options: [
          { id: 'o1', label: 'Yes', addedBy: 'm-self' },
          { id: 'o2', label: 'Wait', addedBy: 'm-self' },
        ],
        askAgents: false,
        closesAt: null,
        state: 'open' as const,
      },
    ];

    const projected = projectTimeline({
      messages: chainMsgs,
      tasks: [
        {
          id: 't-1',
          title: 'Human task',
          notes: '',
          status: 'todo',
          createdBy: 'm-self',
          updatedBy: 'm-self',
          updatedAt: new Date(base + 1500).toISOString(),
          revision: 1,
        },
      ],
      taskOps,
      decisionOps,
      status,
      reactions: [{ messageId: 'm-human', emoji: '👍', memberIds: ['m-self'] }],
      retractions: [],
      readPosition: { id: 'm-human', at: base },
      view: {
        zoom: 'focused',
        expandedStacks: [],
        expandedFolds: [],
        viewerId: 'm-self',
      },
      hasOlder: true,
      loadingOlder: false,
      isLocal: false,
      now: base + 5000,
    });

    const kinds = new Set(projected.rows.map(r => r.kind));
    expect(kinds.has('history-anchor')).toBe(true);
    expect(kinds.has('day')).toBe(true);
    expect(kinds.has('message')).toBe(true);
    expect(kinds.has('task-line')).toBe(true);
    expect(kinds.has('rename-line')).toBe(true);
    expect(projected.rows.find(r => r.kind === 'room-rename-line')).toMatchObject({
      key: 'rename:room-ren-1',
      byId: 'm-self',
      byName: 'Alex',
      byIsSelf: true,
      from: 'Kickoff',
      to: 'M2 Room',
      at: base + 1100,
    });
    expect(kinds.has('decision')).toBe(true);
    expect(kinds.has('stack')).toBe(true);
    expect(kinds.has('fold')).toBe(true);
    expect(kinds.has('history-note')).toBe(true);
    expect(kinds.has('claim-note')).toBe(true);
    expect(kinds.has('thread-pause-note')).toBe(true);
    expect(kinds.has('unread-divider')).toBe(true);

    const groupedMsg = projected.rows.find(
      (r): r is Extract<TimelineRowView, { kind: 'message' }> => r.kind === 'message' && r.id === 'm-grouped'
    );
    expect(groupedMsg?.continuation).toBe(true);
    expect(groupedMsg?.authorKnown).toBe(true);

    const formerMsg = projected.rows.find(
      (r): r is Extract<TimelineRowView, { kind: 'message' }> => r.kind === 'message' && r.id === 'm-former'
    );
    expect(formerMsg?.authorKnown).toBe(false);
    expect(formerMsg?.authorName).toBeNull();

    const noteKinds = new Set(
      projected.rows
        .filter((r): r is Extract<TimelineRowView, { kind: 'history-note' }> => r.kind === 'history-note')
        .map(n => n.noteKind)
    );
    expect(noteKinds).toEqual(new Set(['gap', 'equivocation', 'collision']));
  });

  it('auto-expands stack on interactingKeys and keeps incremental derivations equivalent to domain helpers', () => {
    const base = Date.UTC(2026, 10, 28, 10, 0, 0);
    const members = [
      { id: 'm-self', name: 'Alex', role: 'human' as const },
      { id: 'm-agent-1', name: 'Scout', role: 'agent' as const, operatorId: 'm-self' },
      { id: 'm-agent-2', name: 'Planner', role: 'agent' as const, operatorId: 'm-self' },
    ];
    const msgs: SavedMessage[] = [
      makeSavedMessage({ id: 'm1', memberId: 'm-self', deviceId: 'dev-self', text: 'Go', at: base, seq: 1 }),
      makeSavedMessage({ id: 'm2', memberId: 'm-agent-1', deviceId: 'dev-a1', text: '@Alex check', replyTo: 'm1', at: base + 1000, seq: 1 }),
      makeSavedMessage({ id: 'm3', memberId: 'm-agent-2', deviceId: 'dev-a2', text: 'Done', replyTo: 'm1', at: base + 2000, seq: 1, attachments: [{ id: 'a1', name: 'plan.txt', type: 'text/plain', size: 10, sha256: 'a'.repeat(64) }] }),
    ];

    const projector = new TimelineProjector();
    const status = statusPartsOf(makeRoomStatus({ members }));
    const snap = projector.projectSnapshot({
      messages: msgs,
      taskOps: [],
      decisionOps: [],
      status,
      reactions: [],
      retractions: [],
      readPosition: undefined,
      view: {
        zoom: 'focused',
        expandedStacks: [],
        expandedFolds: [],
        viewerId: 'm-self',
        interactingKeys: ['dev-a2:m3'],
      },
      hasOlder: false,
      loadingOlder: false,
      isLocal: false,
    });
    const rows = snap.materialize(0, snap.totalRows);
    const stack = rows.find((r): r is Extract<TimelineRowView, { kind: 'stack' }> => r.kind === 'stack');
    expect(stack?.expanded).toBe(true);
    expect(stack?.autoExpanded).toBe(true);
    expect(rows.some(r => r.kind === 'message' && r.key === 'dev-a2:m3')).toBe(true);

    // Equivalence checks against domain functions
    const incForYou = projector.getMessagesForYou(msgs, [], members, 'm-self');
    const domForYou = messagesForYou({
      memberId: 'm-self',
      participants: members.map(m => ({ id: m.id, name: m.name, role: m.role })),
      messages: msgs.map(m => ({ id: m.packet.body.id, memberId: m.packet.body.memberId, text: m.packet.body.text, at: m.packet.body.at, replyTo: m.packet.body.replyTo })),
      reactions: [],
    });
    expect(incForYou).toEqual(domForYou);

    const incFiles = projector.getSharedFiles(msgs, members);
    const domFiles = collectSharedFiles(msgs, members);
    expect(incFiles.map(f => f.ref.sha256)).toEqual(domFiles.map(f => f.ref.sha256));

    // Incremental append equivalence for analyzeHistory & canonicalMessageKeys
    const m4 = makeSavedMessage({ id: 'm4', memberId: 'm-self', deviceId: 'dev-self', text: 'Next', at: base + 3000, seq: 2 });
    const nextMsgs = [...msgs, m4];
    projector.projectSnapshot({
      messages: nextMsgs,
      taskOps: [],
      decisionOps: [],
      status,
      reactions: [],
      retractions: [],
      readPosition: undefined,
      view: DEFAULT_TIMELINE_VIEW,
      hasOlder: false,
      loadingOlder: false,
      isLocal: false,
    });
    expect(canonicalMessageKeys(nextMsgs).size).toBe(4);
    expect(analyzeHistory(nextMsgs, []).vector['dev-self']).toBe(2);
  });

  it('never runs history derivations or emits timeline/attention events on idle status pushes', async () => {
    const drv = createInThreadDriver(false);
    const events: DataEvent[] = [];
    drv.plane.events(b => events.push(...b));
    await drv.plane.start(ENTRY_FIXTURE);
    await drv.plane.open('room-1', DEFAULT_TIMELINE_VIEW);
    drv.pushStatus(makeRoomStatus());
    drv.pushMessages([makeSavedMessage({ id: 'm1', text: 'Hello' })]);

    events.length = 0;
    // Idle status push: identical or only hostOnline/devices/signals changing
    drv.pushStatus(makeRoomStatus());
    expect(events).toEqual([]);

    drv.pushStatus(makeRoomStatus({ hostOnline: false }));
    expect(events.map(e => e.t)).toEqual(['room.status']);
  });

  it('skips the timeline, attention and files passes when the engine re-notifies a copy of an unchanged history (C2)', async () => {
    const drv = createInThreadDriver(false);
    const events: DataEvent[] = [];
    drv.plane.events(b => events.push(...b));
    await drv.plane.start(ENTRY_FIXTURE);
    await drv.plane.open('room-1', DEFAULT_TIMELINE_VIEW);
    drv.pushStatus(makeRoomStatus());
    const first = makeSavedMessage({ id: 'm1', text: 'Hello' });
    drv.pushMessages([first]);

    // BrowserPeers.notify() sends `[...this.messages]` on every poll: same records, fresh array.
    events.length = 0;
    drv.pushMessages([first]);
    drv.pushMessages([first]);
    expect(events).toEqual([]);

    // A receipt replaces the record (or, in lite mode, its receipts array): that is a change.
    drv.pushMessages([{ ...first, receipts: ['dev-peer'] }]);
    const second = makeSavedMessage({ id: 'm2', text: 'World' });
    events.length = 0;
    drv.pushMessages([first, second], [], second);
    expect(events.map(e => e.t)).toContain('timeline.delta');
  });

  it('sameMessageList compares records and receipt arrays by identity', () => {
    const a = makeSavedMessage({ id: 'a', text: 'A' });
    const b = makeSavedMessage({ id: 'b', text: 'B' });
    const receipts = [a.receipts, b.receipts];
    expect(sameMessageList([a, b], receipts, [a, b])).toBe(true);
    expect(sameMessageList([a, b], receipts, [a])).toBe(false);
    expect(sameMessageList([a, b], receipts, [a, { ...b }])).toBe(false);
    const mutated = { ...a };
    expect(sameMessageList([mutated], [mutated.receipts], [Object.assign(mutated, { receipts: ['x'] })])).toBe(false);
  });

  it('enforces WINDOW_CAP=600 and PAGE_SIZE=200 with session.loadOlder() anchor preservation', async () => {
    expect(WINDOW_CAP).toBe(600);
    expect(PAGE_SIZE).toBe(200);

    const fake = makeFakeRoomSource({ isLocal: false });
    let olderAvailable = true;
    const base = Date.UTC(2026, 10, 28, 10, 0, 0);
    const initialMsgs = Array.from({ length: 500 }, (_, i) =>
      makeSavedMessage({ id: `m-${String(i + 200)}`, text: `Msg ${String(i + 200)}`, at: base + (i + 200) * 1000, seq: i + 201 })
    );
    const olderMsgs = Array.from({ length: 200 }, (_, i) =>
      makeSavedMessage({ id: `m-${String(i)}`, text: `Msg ${String(i)}`, at: base + i * 1000, seq: i + 1 })
    );

    const origOpen = fake.source.open.bind(fake.source);
    let activeEvents: Parameters<typeof origOpen>[2] | undefined;
    fake.source.open = (roomId, deviceId, ev) => {
      activeEvents = ev;
      const wrapped: typeof ev = {
        ...ev,
        ready: session => {
          ev.ready({
            ...session,
            hasOlder: () => olderAvailable,
            loadOlder: async () => {
              olderAvailable = false;
              activeEvents?.messages([...olderMsgs, ...initialMsgs], []);
              return true;
            },
          });
        },
      };
      return origOpen(roomId, deviceId, wrapped);
    };

    const plane = new InThreadDataPlane(fake.source);
    await plane.start(ENTRY_FIXTURE);
    await plane.open('room-1', DEFAULT_TIMELINE_VIEW);
    activeEvents?.status(makeRoomStatus());
    activeEvents?.messages(initialMsgs, []);

    // Calling older when windowStart===0 fetches from session.loadOlder() and keeps the newly loaded older rows anchored at start
    const olderRes = await plane.page('room-1', { older: true });
    expect(olderRes.found).toBe(true);
    expect(olderRes.window.hasNewer).toBe(true);
    const newest = await plane.page('room-1', { newest: true });
    expect(newest.ops[0]?.op === 'reset' ? newest.ops[0].rows.length : 0).toBe(WINDOW_CAP);
  });

  it('Vitest micro-benchmark: 5,000-message projection, incremental update, and searchLoaded stay within parallel-load ceilings and scale sub-quadratically', async () => {
    const msgs = build5000Messages();
    const members = [
      { id: 'm-self', name: 'Alex', role: 'human' as const },
      { id: 'm-agent-1', name: 'Scout', role: 'agent' as const, operatorId: 'm-self' },
      { id: 'm-agent-2', name: 'Planner', role: 'agent' as const, operatorId: 'm-self' },
    ];
    const status = makeRoomStatus({ members });
    const extra = makeSavedMessage({
      id: 'msg-05000',
      deviceId: 'dev-self',
      memberId: 'm-self',
      text: 'Incremental live message at 5000',
      at: msgs[msgs.length - 1].packet.body.at + 2000,
      seq: 5001,
    });
    const nextMsgs = [...msgs, extra];

    // Warm V8 TurboFan once on a throwaway plane before sampling steady-state 5,000-message timings
    const warmFake = makeFakeRoomSource({ isLocal: false });
    const warmPlane = new InThreadDataPlane(warmFake.source);
    await warmPlane.start(ENTRY_FIXTURE);
    await warmPlane.open('room-warm', {
      zoom: 'focused',
      expandedStacks: [],
      expandedFolds: [],
      viewerId: 'm-self',
    });
    warmFake.getEvents()?.status(status);
    warmFake.getEvents()?.messages(msgs, []);
    warmFake.getEvents()?.messages(nextMsgs, [], extra);
    await warmPlane.searchLoaded('room-warm', 'needle golden');
    await warmPlane.close('room-warm');

    // Measure steady-state 5,000-message performance across 5 warm InThreadDataPlane runs (after 2 warmup runs)
    // so parallel-worker OS preemption spikes do not skew the median.
    const projSamples: number[] = [];
    const incSamples: number[] = [];
    const searchSamples: number[] = [];
    let lastPlane!: InThreadDataPlane;
    let matches: Awaited<ReturnType<InThreadDataPlane['searchLoaded']>> = [];

    for (let run = 0; run < 7; run++) {
      const fake = makeFakeRoomSource({ isLocal: false });
      const plane = new InThreadDataPlane(fake.source);
      await plane.start(ENTRY_FIXTURE);
      await plane.open('room-1', {
        zoom: 'focused',
        expandedStacks: [],
        expandedFolds: [],
        viewerId: 'm-self',
      });
      fake.getEvents()?.status(status);

      const tProjStart = performance.now();
      fake.getEvents()?.messages(msgs, []);
      const projElapsed = performance.now() - tProjStart;

      const tIncStart = performance.now();
      fake.getEvents()?.messages(nextMsgs, [], extra);
      const incElapsed = performance.now() - tIncStart;

      const tSearchStart = performance.now();
      matches = await plane.searchLoaded('room-1', 'needle golden');
      const searchElapsed = performance.now() - tSearchStart;

      if (run >= 2) {
        projSamples.push(projElapsed);
        incSamples.push(incElapsed);
        searchSamples.push(searchElapsed);
      }

      if (run < 6) {
        await plane.close('room-1');
      } else {
        lastPlane = plane;
      }
    }

    // Use lower quartile (2nd-fastest warm sample) rather than median so OS scheduler preemption
    // during parallel 92-file Vitest runs does not skew steady-state timings, while still requiring
    // multiple fast warm runs (not a single fluke).
    const lowerQuartile = (arr: readonly number[]) => {
      const sorted = [...arr].sort((a, b) => a - b);
      return sorted[Math.min(1, sorted.length - 1)];
    };
    const projMs = lowerQuartile(projSamples);
    const incMs = lowerQuartile(incSamples);
    const searchMs = lowerQuartile(searchSamples);

    expect(matches).toHaveLength(1);
    expect(matches[0].messageId).toBe('msg-01234');

    // Jump to the out-of-window match at msg-01234
    const around = await lastPlane.page('room-1', { around: matches[0].key });
    expect(around.found).toBe(true);
    if (around.ops[0]?.op === 'reset') {
      expect(around.ops[0].rows.some(r => r.key === matches[0].key)).toBe(true);
    }
    await lastPlane.close('room-1');

    // Per-function 5,000-message micro-benchmarks (04-performance.md §2 C3: <= 8 ms isolated;
    // parallel CI ceiling <= 16 ms + CPU-speed-invariant sub-quadratic scaling check vs 1,000 msgs).
    const statusParts = statusPartsOf(status);
    const smallMsgs = msgs.slice(0, 1000);
    const fnProjSmallSamples: number[] = [];
    const fnProjSamples: number[] = [];
    const fnMatSamples: number[] = [];
    const fnForYouSamples: number[] = [];
    const fnFilesSamples: number[] = [];
    for (let run = 0; run < 10; run++) {
      await Promise.resolve();
      const p = new TimelineProjector();
      const tSmallA = performance.now();
      p.projectSnapshot({
        messages: smallMsgs,
        taskOps: [],
        decisionOps: [],
        status: statusParts,
        reactions: [],
        retractions: [],
        readPosition: undefined,
        view: { zoom: 'focused', expandedStacks: [], expandedFolds: [], viewerId: 'm-self' },
        hasOlder: false,
        loadingOlder: false,
        isLocal: false,
      });
      const tSmallB = performance.now();
      const tA = performance.now();
      const snap = p.projectSnapshot({
        messages: msgs,
        taskOps: [],
        decisionOps: [],
        status: statusParts,
        reactions: [],
        retractions: [],
        readPosition: undefined,
        view: { zoom: 'focused', expandedStacks: [], expandedFolds: [], viewerId: 'm-self' },
        hasOlder: false,
        loadingOlder: false,
        isLocal: false,
      });
      const tB = performance.now();
      snap.materialize(Math.max(0, snap.totalRows - WINDOW_CAP), snap.totalRows);
      const tC = performance.now();
      p.getMessagesForYou(msgs, [], members, 'm-self');
      const tD = performance.now();
      p.getSharedFiles(msgs, members);
      const tE = performance.now();
      // Skip 3 cold-JIT warmup runs when sampling 7 warm runs.
      if (run >= 3) {
        fnProjSmallSamples.push(tSmallB - tSmallA);
        fnProjSamples.push(tB - tA);
        fnMatSamples.push(tC - tB);
        fnForYouSamples.push(tD - tC);
        fnFilesSamples.push(tE - tD);
      }
    }

    const fnProjSmallMs = lowerQuartile(fnProjSmallSamples);
    const fnProjMs = lowerQuartile(fnProjSamples);
    const fnMatMs = lowerQuartile(fnMatSamples);
    const fnForYouMs = lowerQuartile(fnForYouSamples);
    const fnFilesMs = lowerQuartile(fnFilesSamples);

    console.info(
      `[M2-bench 5000 msgs] ingest=${projMs.toFixed(2)}ms incremental=${incMs.toFixed(2)}ms searchLoaded=${searchMs.toFixed(2)}ms | per-fn: projectSnapshot(1k)=${fnProjSmallMs.toFixed(2)}ms projectSnapshot(5k)=${fnProjMs.toFixed(2)}ms materialize(600)=${fnMatMs.toFixed(2)}ms forYou=${fnForYouMs.toFixed(2)}ms files=${fnFilesMs.toFixed(2)}ms`
    );

    // Parallel-load wall-clock ceilings (catch O(N^2)/regression spikes without flaking under 92-file Vitest contention).
    expect(fnProjMs).toBeLessThanOrEqual(16);
    expect(fnMatMs).toBeLessThanOrEqual(16);
    expect(fnForYouMs).toBeLessThanOrEqual(16);
    expect(fnFilesMs).toBeLessThanOrEqual(16);
    expect(incMs).toBeLessThanOrEqual(16);
    expect(searchMs).toBeLessThan(10);
    expect(projMs).toBeLessThanOrEqual(32);
    // CPU-speed-invariant sub-quadratic check: 5x message count must scale well below 25x (O(N^2)).
    expect(fnProjMs).toBeLessThanOrEqual(Math.max(fnProjSmallMs * 12, 4));
  });
});

describe('InThreadDataPlane network recovery and monotonic retry revisions', () => {
  it('clears network problem on healthy unchanged status, closed, and lost, and keeps revs monotonic across reopen', async () => {
    const fake = makeFakeRoomSource({ isLocal: false });
    const plane = new InThreadDataPlane(fake.source);
    const received: DataEvent[] = [];
    const unsubscribe = plane.events(batch => {
      received.push(...batch);
    });

    await plane.start(ENTRY_FIXTURE);
    await plane.open('room-1', DEFAULT_TIMELINE_VIEW);

    const status = makeRoomStatus({ roomId: 'room-1', title: 'SKALDHEIM', epoch: 'ep-1', memberId: 'm-self' });
    fake.getEvents()?.status(status);
    const firstStatusRev = received.filter(e => e.t === 'room.status').at(-1)?.rev ?? 0;
    expect(firstStatusRev).toBe(1);

    // Transient lobby error surfaces recovery banner, then an identical status push clears it even with zero diff.
    fake.getEvents()?.network('The room service rejected this action.', false, {
      name: 'Error',
      message: 'The room service rejected this action.',
      code: 'room-service-rejected',
    });
    expect(received.filter(e => e.t === 'network').at(-1)).toMatchObject({
      t: 'network',
      roomId: 'room-1',
      problem: 'The room service rejected this action.',
      code: 'room-service-rejected',
    });

    fake.getEvents()?.status(status);
    expect(received.filter(e => e.t === 'network').at(-1)).toEqual({
      t: 'network',
      roomId: 'room-1',
      problem: '',
    });

    // Reopen ("Try again") produces strictly higher revisions so mounted stores accept the new session's status.
    await plane.close('room-1');
    await plane.open('room-1', DEFAULT_TIMELINE_VIEW);
    fake.getEvents()?.status(status);
    const reopenedStatusRev = received.filter(e => e.t === 'room.status').at(-1)?.rev ?? 0;
    expect(reopenedStatusRev).toBeGreaterThan(firstStatusRev);

    // Both closed() and lost() also clear any active network problem.
    fake.getEvents()?.network('Lost connection');
    fake.getEvents()?.closed('Host closed the room.');
    expect(received.filter(e => e.t === 'network').at(-1)).toEqual({
      t: 'network',
      roomId: 'room-1',
      problem: '',
    });

    await plane.close('room-1');
    await plane.open('room-1', DEFAULT_TIMELINE_VIEW);
    fake.getEvents()?.network('Lost connection');
    fake.getEvents()?.lost();
    expect(received.filter(e => e.t === 'network').at(-1)).toEqual({
      t: 'network',
      roomId: 'room-1',
      problem: '',
    });

    unsubscribe();
  });
});

describe('Work Threads projection, visibility, summaries, and threads.snapshot', () => {
  const TASK_ID = '11111111-2222-3333-4444-555555555555';
  const REMOVED_TASK_ID = '22222222-3333-4444-5555-666666666666';
  const CREATOR_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const DEC_ID = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
  const ROOT_MSG_ID = 'cccccccc-dddd-eeee-ffff-111111111111';
  const MISSING_TASK_ID = 'dddddddd-eeee-ffff-1111-222222222222';

  it('filters thread-only messages when roots exist, surfaces needs-human/outcome, attaches summaries, and falls back safely', async () => {
    const base = Date.UTC(2026, 10, 29, 12, 0, 0);
    const drv = createInThreadDriver(false);
    const events: DataEvent[] = [];
    drv.plane.events(batch => events.push(...batch));
    await drv.plane.start(ENTRY_FIXTURE);
    await drv.plane.open('room-1', { ...DEFAULT_TIMELINE_VIEW, viewerId: CREATOR_ID });

    drv.pushStatus(
      makeRoomStatus({
        memberId: CREATOR_ID,
        ownerId: CREATOR_ID,
        members: [
          { id: CREATOR_ID, name: 'Alex', role: 'human' },
          { id: 'm-agent', name: 'Scout', role: 'agent', operatorId: CREATOR_ID },
        ],
      })
    );

    const taskOps: TaskBody[] = [
      {
        kind: 'task',
        roomId: 'room-1',
        id: 'ev-live',
        deviceId: 'dev-self',
        memberId: CREATOR_ID,
        at: base,
        taskId: TASK_ID,
        revision: 1,
        title: 'Ship work threads',
        notes: '',
        status: 'doing',
        assigneeId: 'm-agent',
      },
      {
        kind: 'task',
        roomId: 'room-1',
        id: 'ev-rem-1',
        deviceId: 'dev-self',
        memberId: CREATOR_ID,
        at: base + 100,
        taskId: REMOVED_TASK_ID,
        revision: 1,
        title: 'Old spike',
        notes: '',
        status: 'todo',
        assigneeId: null,
      },
      {
        kind: 'task',
        roomId: 'room-1',
        id: 'ev-rem-2',
        deviceId: 'dev-self',
        memberId: CREATOR_ID,
        at: base + 200,
        taskId: REMOVED_TASK_ID,
        revision: 2,
        title: 'Old spike',
        notes: '',
        status: 'todo',
        assigneeId: null,
        removed: true,
      },
    ];
    drv.pushBoard?.(
      [
        {
          id: TASK_ID,
          title: 'Ship work threads',
          notes: '',
          status: 'doing',
          assigneeId: 'm-agent',
          createdBy: CREATOR_ID,
          updatedBy: CREATOR_ID,
          updatedAt: new Date(base).toISOString(),
          revision: 1,
        },
      ],
      taskOps
    );
    drv.pushDecisions?.([
      {
        kind: 'decision',
        roomId: 'room-1',
        id: 'dec-op-1',
        deviceId: 'dev-self',
        memberId: CREATOR_ID,
        at: base + 300,
        createdBy: CREATOR_ID,
        decisionId: DEC_ID,
        revision: 1,
        question: 'Use drawer?',
        context: '',
        mode: 'choice',
        options: [
          { id: 'o1', label: 'Yes', addedBy: CREATOR_ID },
          { id: 'o2', label: 'No', addedBy: CREATOR_ID },
        ],
        askAgents: false,
        closesAt: null,
        state: 'open',
      },
    ]);

    const taskThread = `task:${TASK_ID}`;
    const removedTaskThread = `task:${REMOVED_TASK_ID}`;
    const decisionThread = `decision:${CREATOR_ID}:${DEC_ID}`;
    const messageThread = `message:${ROOT_MSG_ID}`;
    const missingThread = `task:${MISSING_TASK_ID}`;
    const unknownThread = 'file:doc-42';

    const msgs: SavedMessage[] = [
      makeSavedMessage({ id: ROOT_MSG_ID, memberId: CREATOR_ID, text: 'Root note', at: base + 400 }),
      // Thread-only on live task -> hidden from main timeline
      makeSavedMessage({
        id: 'm-t-only',
        deviceId: 'dev-other',
        memberId: 'm-agent',
        text: 'Running checks',
        at: base + 500,
        threadId: taskThread,
      }),
      // Needs-human on live task -> shown on BOTH main timeline and thread + in attention
      makeSavedMessage({
        id: 'm-t-need',
        deviceId: 'dev-other',
        memberId: 'm-agent',
        text: 'Need approval',
        at: base + 600,
        threadId: taskThread,
        surface: 'needs-human',
      }),
      // Outcome on live task -> shown on BOTH main timeline and thread
      makeSavedMessage({
        id: 'm-t-out',
        deviceId: 'dev-other',
        memberId: 'm-agent',
        text: 'All green',
        at: base + 700,
        threadId: taskThread,
        surface: 'outcome',
      }),
      // Retracted stub inside task thread -> stays in thread, excluded from live count
      makeSavedMessage({
        id: 'm-t-ret',
        deviceId: 'dev-other',
        memberId: 'm-agent',
        text: '',
        at: base + 750,
        threadId: taskThread,
        retracted: true,
      }),
      // Thread-only on removed task -> root still exists via taskOps, so omitted from main timeline
      makeSavedMessage({
        id: 'm-rem-only',
        deviceId: 'dev-other',
        memberId: 'm-agent',
        text: 'Follow-up on removed task',
        at: base + 800,
        threadId: removedTaskThread,
      }),
      // Thread-only on decision -> omitted from main timeline, summary on decision row
      makeSavedMessage({
        id: 'm-dec-only',
        deviceId: 'dev-other',
        memberId: 'm-agent',
        text: 'Pros and cons',
        at: base + 850,
        threadId: decisionThread,
      }),
      // Thread-only on message -> omitted from main timeline, summary on root message row
      makeSavedMessage({
        id: 'm-msg-only',
        deviceId: 'dev-other',
        memberId: 'm-agent',
        text: 'Side discussion',
        at: base + 900,
        threadId: messageThread,
      }),
      // Missing root -> shown on main timeline with missingRoot: true
      makeSavedMessage({
        id: 'm-missing',
        deviceId: 'dev-other',
        memberId: 'm-agent',
        text: 'Orphan task note',
        at: base + 950,
        threadId: missingThread,
      }),
      // Unknown kind -> shown on main timeline with kind: 'unknown'
      makeSavedMessage({
        id: 'm-unknown-kind',
        deviceId: 'dev-other',
        memberId: 'm-agent',
        text: 'File anchor note',
        at: base + 1000,
        threadId: unknownThread,
      }),
      // Unknown surface on existing root -> shown on main timeline so nothing is hidden
      makeSavedMessage({
        id: 'm-unknown-surf',
        deviceId: 'dev-other',
        memberId: 'm-agent',
        text: 'Future surface note',
        at: base + 1050,
        threadId: taskThread,
        surface: 'future-card',
      }),
    ];

    events.length = 0;
    drv.pushMessages(msgs);

    const threadEvt = [...events].reverse().find(e => e.t === 'threads.snapshot');
    expect(threadEvt?.t).toBe('threads.snapshot');
    if (threadEvt?.t === 'threads.snapshot') {
      expect(threadEvt.value.threads[taskThread]?.map(r => r.id)).toEqual([
        'm-t-only',
        'm-t-need',
        'm-t-out',
        'm-t-ret',
        'm-unknown-surf',
      ]);
      expect(threadEvt.value.summaries[taskThread]).toEqual({
        threadId: taskThread,
        count: 4,
        participantIds: ['m-agent'],
        lastAt: base + 1050,
        needsHumanCount: 1,
        hasOutcome: true,
        lastOutcomeId: 'm-t-out',
      });
      expect(threadEvt.value.summaries[removedTaskThread]?.count).toBe(1);
    }

    const timelineEvt = [...events].reverse().find(e => e.t === 'timeline.delta');
    expect(timelineEvt?.t).toBe('timeline.delta');
    if (timelineEvt?.t === 'timeline.delta') {
      const insertedRows = timelineEvt.ops.flatMap(op => (op.op === 'reset' || op.op === 'insert' ? op.rows : []));
      const patchesByKey = new Map(
        timelineEvt.ops.filter(op => op.op === 'patch').map(op => [op.key, op.fields])
      );
      const msgIds = insertedRows.filter(r => r.kind === 'message').map(r => r.id);
      // Hidden thread-only messages must NOT appear on main timeline
      expect(msgIds).not.toContain('m-t-only');
      expect(msgIds).not.toContain('m-rem-only');
      expect(msgIds).not.toContain('m-dec-only');
      expect(msgIds).not.toContain('m-msg-only');
      // Surfaced, missing-root, unknown-kind, and unknown-surface MUST appear on main timeline
      expect(msgIds).toContain(ROOT_MSG_ID);
      expect(msgIds).toContain('m-t-need');
      expect(msgIds).toContain('m-t-out');
      expect(msgIds).toContain('m-missing');
      expect(msgIds).toContain('m-unknown-kind');
      expect(msgIds).toContain('m-unknown-surf');

      const rootRow = insertedRows.find(r => r.kind === 'message' && r.id === ROOT_MSG_ID);
      expect(rootRow?.kind === 'message' && rootRow.threadSummary?.count).toBe(1);

      const needRow = insertedRows.find(r => r.kind === 'message' && r.id === 'm-t-need');
      expect(needRow?.kind === 'message' && needRow.threadContext).toEqual({
        threadId: taskThread,
        kind: 'task',
        rootId: TASK_ID,
        rootLabel: 'Ship work threads',
        missingRoot: false,
      });

      const missingRow = insertedRows.find(r => r.kind === 'message' && r.id === 'm-missing');
      expect(missingRow?.kind === 'message' && missingRow.threadContext).toEqual({
        threadId: missingThread,
        kind: 'task',
        rootId: MISSING_TASK_ID,
        rootLabel: `task:${MISSING_TASK_ID.slice(0, 8)}`,
        missingRoot: true,
      });

      const unknownRow = insertedRows.find(r => r.kind === 'message' && r.id === 'm-unknown-kind');
      expect(unknownRow?.kind === 'message' && unknownRow.threadContext?.kind).toBe('unknown');

      // Existing task-line and decision rows were patched with their new threadSummary
      const taskLineRow = insertedRows.find(r => r.kind === 'task-line' && r.taskId === TASK_ID);
      const taskPatch = patchesByKey.get('task-line:ev-live') as { threadSummary?: { count: number } } | undefined;
      expect(
        (taskLineRow?.kind === 'task-line' ? taskLineRow.threadSummary?.count : undefined) ??
          taskPatch?.threadSummary?.count
      ).toBe(4);

      const decRow = insertedRows.find(r => r.kind === 'decision' && r.id === DEC_ID);
      const decPatch = patchesByKey.get(`decision:${CREATOR_ID}:${DEC_ID}`) as
        | { threadSummary?: { count: number } }
        | undefined;
      expect(
        (decRow?.kind === 'decision' ? decRow.threadSummary?.count : undefined) ??
          decPatch?.threadSummary?.count
      ).toBe(1);
    }

    const attnEvt = [...events].reverse().find(e => e.t === 'attention.candidates');
    expect(attnEvt?.t).toBe('attention.candidates');
    if (attnEvt?.t === 'attention.candidates') {
      expect(attnEvt.items.some(i => i.kind === 'message' && i.id === 'm-t-need' && i.how === 'needs-human' && i.threadId === taskThread)).toBe(true);
    }

    // Human reply in taskThread resolves needsHumanCount to 0 and clears attention item
    const humanReply = makeSavedMessage({
      id: 'm-t-human-ok',
      memberId: CREATOR_ID,
      text: 'Approved!',
      at: base + 1200,
      threadId: taskThread,
    });
    events.length = 0;
    drv.pushMessages([...msgs, humanReply], [], humanReply);
    const updatedThreadEvt = [...events].reverse().find(e => e.t === 'threads.snapshot');
    expect(updatedThreadEvt?.t).toBe('threads.snapshot');
    if (updatedThreadEvt?.t === 'threads.snapshot') {
      expect(updatedThreadEvt.value.summaries[taskThread]?.needsHumanCount).toBe(0);
    }
    const updatedAttn = [...events].reverse().find(e => e.t === 'attention.candidates');
    if (updatedAttn?.t === 'attention.candidates') {
      expect(updatedAttn.items.some(i => i.kind === 'message' && i.id === 'm-t-need')).toBe(false);
    }

    await drv.plane.close('room-1');
  });
});

describe('InThreadDataPlane.vfs adapter', () => {
  it('reports unavailable without a session VFS handle and delegates cleanly when session.vfs is present', async () => {
    const fake = makeFakeRoomSource({ isLocal: false });
    const plane = new InThreadDataPlane(fake.source);
    await plane.start(ENTRY_FIXTURE);

    // Room not open yet -> unavailable, mutations reject with VFS_STORAGE_CLOSED
    expect(plane.vfs.state('room-1')).toEqual({ status: 'unavailable', epoch: 0 });
    await expect(plane.vfs.list('room-1')).rejects.toMatchObject({ code: 'VFS_STORAGE_CLOSED' });

    // Early subscription before open() attaches once session.vfs is ready
    const received: string[] = [];
    let emitSessionChange: ((e: { cursor: number; kind: 'epoch-updated'; roomId: string; epoch: number; at: number; source: 'remote' }) => void) | undefined;
    const origOpen = fake.source.open.bind(fake.source);
    fake.source.open = (roomId, deviceId, events) =>
      origOpen(roomId, deviceId, {
        ...events,
        ready: session => {
          events.ready({
            ...session,
            vfs: {
              state: () => ({ status: 'ready', epoch: 1 }),
              list: () => Promise.resolve([]),
              read: () => Promise.reject(new Error('not found')),
              write: () => Promise.reject(new Error('unused')),
              history: () => Promise.resolve([]),
              diff: () => Promise.reject(new Error('unused')),
              revert: () => Promise.reject(new Error('unused')),
              remove: () => Promise.reject(new Error('unused')),
              restore: () => Promise.reject(new Error('unused')),
              changes: listener => {
                emitSessionChange = listener;
                return () => {
                  emitSessionChange = undefined;
                };
              },
            },
          });
        },
      });

    const stop = plane.vfs.changes('room-1', e => received.push(`${e.kind}:${String(e.epoch ?? 0)}`));
    await plane.open('room-1', DEFAULT_TIMELINE_VIEW);
    expect(plane.vfs.state('room-1')).toEqual({ status: 'ready', epoch: 1 });
    expect(await plane.vfs.list('room-1')).toEqual([]);

    emitSessionChange?.({ cursor: 1, kind: 'epoch-updated', roomId: 'room-1', epoch: 1, at: 1000, source: 'remote' });
    expect(received).toEqual(['epoch-updated:1']);

    stop();
    await plane.close('room-1');
    expect(emitSessionChange).toBeUndefined();
    expect(plane.vfs.state('room-1')).toEqual({ status: 'unavailable', epoch: 0 });
  });
});

describe('InThreadDataPlane lazy projection lifecycle', () => {
  it('re-exports deepEqual from projection and cancels pending open on immediate close or dispose', async () => {
    expect(reexportedDeepEqual).toBe(deepEqual);
    expect(deepEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] })).toBe(true);
    expect(deepEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 3 }] })).toBe(false);

    const fake = makeFakeRoomSource({ isLocal: false });
    let sourceOpenCalls = 0;
    const origOpen = fake.source.open.bind(fake.source);
    fake.source.open = (roomId, deviceId, events) => {
      sourceOpenCalls++;
      return origOpen(roomId, deviceId, events);
    };

    const plane = new InThreadDataPlane(fake.source);
    await plane.start(ENTRY_FIXTURE);

    // Immediate close before lazy projection import settles must cancel the open cleanly
    const opening1 = plane.open('room-1', DEFAULT_TIMELINE_VIEW);
    await plane.close('room-1');
    await opening1;
    expect(sourceOpenCalls).toBe(0);

    // Immediate dispose before lazy projection import settles must cancel the open cleanly
    const opening2 = plane.open('room-1', DEFAULT_TIMELINE_VIEW);
    plane.dispose();
    await opening2;
    expect(sourceOpenCalls).toBe(0);
  });

  it('respects per-room agentLoopGuard presets (standard 8, extended 25, off unlimited) for thread-pause-note', () => {
    const base = Date.UTC(2026, 10, 28, 12, 0, 0);
    const members = [
      { id: 'm-self', name: 'Alex', role: 'human' as const },
      { id: 'm-agent-1', name: 'Scout', role: 'agent' as const, operatorId: 'm-self' },
      { id: 'm-agent-2', name: 'Planner', role: 'agent' as const, operatorId: 'm-self' },
    ];
    const msgs: SavedMessage[] = [
      makeSavedMessage({ id: 'm-root', memberId: 'm-self', deviceId: 'dev-self', text: 'Go', at: base, seq: 1 }),
    ];
    let prevId = 'm-root';
    for (let i = 0; i < 25; i++) {
      const id = `m-hop-${String(i)}`;
      const isA1 = i % 2 === 0;
      msgs.push(
        makeSavedMessage({
          id,
          memberId: isA1 ? 'm-agent-1' : 'm-agent-2',
          deviceId: isA1 ? 'dev-a1' : 'dev-a2',
          text: `Step ${String(i)}`,
          replyTo: prevId,
          at: base + (i + 1) * 1000,
          seq: i + 2,
        })
      );
      prevId = id;
    }

    const run = (agentLoopGuard?: 'standard' | 'extended' | 'off') => {
      const projector = new TimelineProjector();
      const status = statusPartsOf(
        makeRoomStatus({
          members,
          settings: {
            ...DEFAULT_ROOM_SETTINGS,
            floor: 'people-and-agents',
            ...(agentLoopGuard ? { agentLoopGuard } : {}),
          },
        })
      );
      const snap = projector.projectSnapshot({
        messages: msgs,
        taskOps: [],
        decisionOps: [],
        status,
        reactions: [],
        retractions: [],
        readPosition: undefined,
        view: { zoom: 'full', expandedStacks: [], expandedFolds: [], viewerId: 'm-self' },
        hasOlder: false,
        loadingOlder: false,
        isLocal: false,
      });
      return snap
        .materialize(0, snap.totalRows)
        .filter((r): r is Extract<TimelineRowView, { kind: 'thread-pause-note' }> => r.kind === 'thread-pause-note');
    };

    const standardNotes = run('standard');
    expect(standardNotes.length).toBe(1);
    expect(standardNotes[0]?.limit).toBe(8);

    const extendedNotes = run('extended');
    expect(extendedNotes.length).toBe(1);
    expect(extendedNotes[0]?.limit).toBe(25);

    const offNotes = run('off');
    expect(offNotes.length).toBe(0);
  });
});
