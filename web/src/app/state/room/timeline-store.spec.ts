import { computed } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { DataBridge } from '../../data-plane/data-bridge';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import type {
  FindMatch,
  MessageRowView,
  PageRequest,
  PageResult,
  TimelineRowView,
  TimelineView,
} from '../../data-plane/protocol.model';
import { Visibility } from '../../platform/visibility';
import { ROOM_ID } from './room-context';
import { TimelineStore } from './timeline-store';

function msgRow(key: string, text: string, delivered = 0): TimelineRowView {
  return {
    kind: 'message',
    key,
    id: key,
    deviceId: 'dev-1',
    memberId: 'm-1',
    authorName: 'Alex',
    authorKnown: true,
    authorRole: 'human',
    authorAvatar: null,
    operatorId: null,
    operatorName: null,
    runtimeLabel: null,
    at: 1_700_000_000_000,
    text,
    blocks: [],
    segments: [{ kind: 'text', text }],
    attachments: [],
    replyTo: null,
    reactions: [],
    receipts: { show: true, delivered, total: 1, isLocal: false },
    retracted: false,
    continuation: false,
    forYou: false,
    mine: true,
    ownDevice: true,
    isCanonical: true,
    equivocating: false,
    idCollision: false,
    inStackId: null,
    estimate: 60,
  };
}

function stackRow(stackId: string, messageKeys: string[], autoExpanded = false): TimelineRowView {
  return {
    kind: 'stack',
    key: stackId,
    stackId,
    anchorId: 'm-anchor',
    at: 1_700_000_000_000,
    expanded: autoExpanded,
    autoExpanded,
    messageCount: messageKeys.length,
    liveCount: messageKeys.length,
    messageKeys,
    authors: [{ memberId: 'm-a1', name: 'Scout', authorKnown: true }],
    jumpChips: [],
    pinnedActions: [],
    hiddenPinnedCount: 0,
    attachmentCount: 0,
    hasUnreadForYou: false,
    preview: null,
    estimate: 76,
  };
}

function unreadDividerRow(firstUnreadKey: string, unreadCount = 1): TimelineRowView {
  return {
    kind: 'unread-divider',
    key: 'unread-divider',
    firstUnreadKey,
    unreadCount,
    estimate: 28,
  };
}

function createStoreTestHarness(overrides: {
  page?: (roomId: string, req: PageRequest) => Promise<PageResult>;
  searchLoaded?: (roomId: string, query: string) => Promise<readonly FindMatch[]>;
} = {}) {
  const viewCalls: TimelineView[] = [];
  const pageCalls: PageRequest[] = [];
  const fakePlane = {
    isLocal: false,
    label: 'Mock',
    events: () => () => undefined,
    setVisibility: () => undefined,
    setView: (_roomId: string, view: TimelineView) => {
      viewCalls.push(view);
    },
    page: async (roomId: string, req: PageRequest) => {
      pageCalls.push(req);
      if (overrides.page) return overrides.page(roomId, req);
      return { ops: [], window: { hasOlder: false, hasNewer: false, newerUnread: 0 } };
    },
    searchLoaded: overrides.searchLoaded ?? (async () => []),
  } as unknown as DataPlane;

  TestBed.configureTestingModule({
    providers: [
      Visibility,
      DataBridge,
      { provide: DATA_PLANE, useValue: fakePlane },
      { provide: ROOM_ID, useValue: 'room-1' },
      TimelineStore,
    ],
  });

  return {
    store: TestBed.inject(TimelineStore),
    viewCalls,
    pageCalls,
  };
}

describe('TimelineStore', () => {
  it('patch replaces only the patched row signal without recomputing keys or indexOf; structural ops update keys once', () => {
    const { store } = createStoreTestHarness();
    let keysComputations = 0;
    let indexComputations = 0;
    let row1Reads = 0;
    let row2Reads = 0;

    const trackKeys = computed(() => {
      keysComputations++;
      return store.keys();
    });
    const trackIndex = computed(() => {
      indexComputations++;
      return store.indexOf();
    });

    store.apply({
      rev: 1,
      ops: [{ op: 'reset', rows: [msgRow('k1', 'First', 0), msgRow('k2', 'Second', 0)] }],
      window: { hasOlder: false, hasNewer: false, newerUnread: 0 },
    });
    expect(trackKeys()).toEqual(['k1', 'k2']);
    expect(trackIndex().get('k2')).toBe(1);
    const kCountBeforePatch = keysComputations;
    const iCountBeforePatch = indexComputations;

    const trackRow1 = computed(() => {
      row1Reads++;
      return store.row('k1')();
    });
    const trackRow2 = computed(() => {
      row2Reads++;
      return store.row('k2')();
    });
    expect(trackRow1().kind).toBe('message');
    expect(trackRow2().kind).toBe('message');
    const r1Before = row1Reads;
    const r2Before = row2Reads;

    // Patch k1 only -> k1 signal updates; k2, keys, and indexOf do NOT recompute.
    store.apply({
      rev: 2,
      ops: [{ op: 'patch', key: 'k1', fields: { receipts: { show: true, delivered: 1, total: 1, isLocal: false } } }],
      window: { hasOlder: false, hasNewer: false, newerUnread: 0 },
    });

    const r1 = trackRow1();
    const r2 = trackRow2();
    expect(r1.kind === 'message' ? r1.receipts.delivered : -1).toBe(1);
    expect(r2.kind === 'message' ? r2.receipts.delivered : -1).toBe(0);
    expect(row1Reads).toBe(r1Before + 1);
    expect(row2Reads).toBe(r2Before);
    expect(trackKeys()).toEqual(['k1', 'k2']);
    expect(keysComputations).toBe(kCountBeforePatch);
    expect(trackIndex().get('k2')).toBe(1);
    expect(indexComputations).toBe(iCountBeforePatch);

    // Insert + trim in one apply sets keys once.
    store.apply({
      rev: 3,
      ops: [
        { op: 'insert', after: 'k2', rows: [msgRow('k3', 'Third', 0)] },
        { op: 'trim', from: 'start', count: 1 },
      ],
      window: { hasOlder: true, hasNewer: false, newerUnread: 0 },
    });
    expect(trackKeys()).toEqual(['k2', 'k3']);
    expect(keysComputations).toBe(kCountBeforePatch + 1);
    expect(store.maybeRow('k1')).toBeUndefined();
    expect(store.atLiveEnd()).toBe(true);
  });

  it('jumpTo(key) pages around out-of-window keys, syncs auto-expanded stacks, and drives find navigation', async () => {
    const matches: FindMatch[] = [
      { key: 'k-old', messageId: 'm-old', kind: 'message', at: 1000, snippet: 'Old hit', authorName: 'Scout', stackId: 'stack:1' },
      { key: 'k-new', messageId: 'm-new', kind: 'message', at: 2000, snippet: 'New hit', authorName: 'Alex' },
    ];
    const { store, pageCalls, viewCalls } = createStoreTestHarness({
      searchLoaded: async () => matches,
      page: async (_roomId, req) => {
        if ('around' in req && req.around === 'k-old') {
          return {
            found: true,
            expandedStacks: ['stack:1'],
            ops: [{ op: 'reset', rows: [stackRow('stack:1', ['k-old'], true), msgRow('k-old', 'Old hit')] }],
            window: { hasOlder: true, hasNewer: true, newerUnread: 3 },
          };
        }
        if ('around' in req && req.around === 'k-new') {
          return {
            found: true,
            ops: [{ op: 'reset', rows: [msgRow('k-new', 'New hit')] }],
            window: { hasOlder: true, hasNewer: false, newerUnread: 0 },
          };
        }
        return { found: false, ops: [], window: { hasOlder: false, hasNewer: false, newerUnread: 0 } };
      },
    });

    store.apply({
      rev: 1,
      ops: [{ op: 'reset', rows: [unreadDividerRow('k-cur', 1), msgRow('k-cur', 'Current')] }],
      window: { hasOlder: true, hasNewer: false, newerUnread: 0 },
    });
    expect(store.firstUnreadKey()).toBe('k-cur');

    // Find starts at newest match (k-new), pages around it since not in window
    const found = await store.find('hit');
    expect(found).toHaveLength(2);
    expect(store.activeFindMatch()?.key).toBe('k-new');
    expect(store.highlightKey()).toBe('k-new');

    // nextMatch wraps to k-old, expands stack:1, and becomes detached
    await store.nextMatch();
    expect(store.activeFindMatch()?.key).toBe('k-old');
    expect(store.expandedStacks()).toContain('stack:1');
    expect(store.atLiveEnd()).toBe(false);
    expect(store.window().newerUnread).toBe(3);

    // prevMatch cycles back to k-new
    await store.prevMatch();
    expect(store.activeFindMatch()?.key).toBe('k-new');
    expect(pageCalls.filter(c => 'around' in c)).toHaveLength(3);

    // setInteractingKey & toggleFold update view
    store.setInteractingKey('k-cur');
    store.toggleFold('fold:1');
    expect(viewCalls.at(-1)?.expandedFolds).toContain('fold:1');
    expect(viewCalls.at(-1)?.interactingKeys).toContain('k-cur');

    store.clearFind();
    expect(store.findQuery()).toBe('');
    expect(store.findMatches()).toEqual([]);
  });

  it('deletes keys patched to undefined (e.g. undone topicTag and topicCurated)', () => {
    const { store } = createStoreTestHarness();
    const base = msgRow('k-curated', 'Curated message') as MessageRowView;
    const curatedRow: MessageRowView = {
      ...base,
      topicTag: 'auth/oauth',
      topicCurated: { scope: 'assign', key: 'message:k-curated', by: 'm-agent', byName: 'Scout' },
    };
    store.apply({
      rev: 1,
      ops: [{ op: 'reset', rows: [curatedRow] }],
      window: { hasOlder: false, hasNewer: false, newerUnread: 0 },
    });
    const before = store.row('k-curated')();
    expect(before.kind === 'message' && before.topicTag).toBe('auth/oauth');
    expect(before.kind === 'message' && before.topicCurated?.scope).toBe('assign');

    store.apply({
      rev: 2,
      ops: [{ op: 'patch', key: 'k-curated', fields: { topicTag: undefined, topicCurated: undefined } }],
      window: { hasOlder: false, hasNewer: false, newerUnread: 0 },
    });
    const after = store.row('k-curated')();
    expect(after.kind === 'message' && after.topicTag).toBeUndefined();
    expect(after.kind === 'message' && after.topicCurated).toBeUndefined();
    expect('topicTag' in after).toBe(false);
    expect('topicCurated' in after).toBe(false);
  });

  it('derives hasAgentMessages, messageSummaries, and agentReplyIndex without recomputing on receipt/reaction patches', () => {
    const { store } = createStoreTestHarness();
    let hasAgentRuns = 0;
    let summariesRuns = 0;
    let summaryByIdRuns = 0;
    let replyIndexRuns = 0;

    const trackHasAgent = computed(() => {
      hasAgentRuns++;
      return store.hasAgentMessages();
    });
    const trackSummaries = computed(() => {
      summariesRuns++;
      return store.messageSummaries();
    });
    const trackSummaryById = computed(() => {
      summaryByIdRuns++;
      return store.messageSummaryById();
    });
    const trackReplyIndex = computed(() => {
      replyIndexRuns++;
      return store.agentReplyIndex();
    });

    const humanMsg = msgRow('k1', 'Hello', 0) as MessageRowView;
    const agentReply: MessageRowView = {
      ...(msgRow('k2', 'On it', 0) as MessageRowView),
      memberId: 'm-a1',
      authorName: 'Scout',
      authorRole: 'agent',
      replyTo: {
        id: 'k1',
        key: 'k1',
        authorMemberId: 'm-1',
        authorName: 'Alex',
        authorKnown: true,
        text: 'Hello',
        attachmentNames: [],
        retracted: false,
        resolved: true,
      },
    };

    store.apply({
      rev: 1,
      ops: [{ op: 'reset', rows: [humanMsg, agentReply] }],
      window: { hasOlder: false, hasNewer: false, newerUnread: 0 },
    });

    expect(trackHasAgent()).toBe(true);
    expect(trackSummaries()).toEqual([
      { id: 'k1', memberId: 'm-1', at: 1_700_000_000_000, replyToMemberId: null },
      { id: 'k2', memberId: 'm-a1', at: 1_700_000_000_000, replyToMemberId: 'm-1' },
    ]);
    expect(trackSummaryById().get('k2')?.replyToMemberId).toBe('m-1');
    expect(trackReplyIndex().messagePositions.get('k1')).toBe(0);
    expect(trackReplyIndex().replyPositions.get('m-a1')?.get('k1')).toBe(1);

    const beforeAgent = hasAgentRuns;
    const beforeSummaries = summariesRuns;
    const beforeSummaryById = summaryByIdRuns;
    const beforeReplyIndex = replyIndexRuns;

    // Receipt and reaction patches must NOT invalidate any of the derived signals.
    store.apply({
      rev: 2,
      ops: [
        { op: 'patch', key: 'k1', fields: { receipts: { show: true, delivered: 1, total: 1, isLocal: false } } },
        { op: 'patch', key: 'k2', fields: { reactions: [{ emoji: '👍', memberIds: ['m-1'], reacted: true }] } },
      ],
      window: { hasOlder: false, hasNewer: false, newerUnread: 0 },
    });

    expect(trackHasAgent()).toBe(true);
    expect(trackSummaries()).toHaveLength(2);
    expect(trackSummaryById().size).toBe(2);
    expect(trackReplyIndex().replyPositions.get('m-a1')?.get('k1')).toBe(1);
    expect(hasAgentRuns).toBe(beforeAgent);
    expect(summariesRuns).toBe(beforeSummaries);
    expect(summaryByIdRuns).toBe(beforeSummaryById);
    expect(replyIndexRuns).toBe(beforeReplyIndex);

    // Retracting agent reply updates agentReplyIndex without invalidating messageSummaries.
    store.apply({
      rev: 3,
      ops: [{ op: 'patch', key: 'k2', fields: { retracted: true } }],
      window: { hasOlder: false, hasNewer: false, newerUnread: 0 },
    });
    expect(trackSummaries()).toHaveLength(2);
    expect(summariesRuns).toBe(beforeSummaries);
    expect(trackReplyIndex().replyPositions.get('m-a1')?.get('k1')).toBeUndefined();
    expect(replyIndexRuns).toBe(beforeReplyIndex + 1);

    // Removing the agent row updates hasAgentMessages to false and trims messageSummaries.
    store.apply({
      rev: 4,
      ops: [{ op: 'remove', key: 'k2' }],
      window: { hasOlder: false, hasNewer: false, newerUnread: 0 },
    });
    expect(trackHasAgent()).toBe(false);
    expect(trackSummaries().map(s => s.id)).toEqual(['k1']);
    expect(trackSummaryById().has('k2')).toBe(false);

    // Inserting a stack row restores hasAgentMessages and records stack reply position.
    store.apply({
      rev: 5,
      ops: [{ op: 'insert', after: 'k1', rows: [stackRow('stack:1', ['k3'], false)] }],
      window: { hasOlder: false, hasNewer: false, newerUnread: 0 },
    });
    expect(trackHasAgent()).toBe(true);
    expect(trackReplyIndex().replyPositions.get('m-a1')?.get('m-anchor')).toBe(1);
  });

  it('deduplicates emitted timeline.delta rev after loadOlder() so trim from end is never applied twice', async () => {
    const olderOps = [
      { op: 'insert' as const, after: null, rows: [msgRow('k1', 'Old 1'), msgRow('k2', 'Old 2')] },
      { op: 'trim' as const, from: 'end' as const, count: 2 },
    ];
    const nextWindow = { hasOlder: false, hasNewer: true, newerUnread: 0 };
    const { store } = createStoreTestHarness({
      page: async () => ({ rev: 2, ops: olderOps, window: nextWindow, found: true }),
    });
    store.setRoomId('r1');
    store.apply({
      rev: 1,
      ops: [{ op: 'reset', rows: [msgRow('k3', 'Mid 3'), msgRow('k4', 'Mid 4'), msgRow('k5', 'New 5'), msgRow('k6', 'New 6')] }],
      window: { hasOlder: true, hasNewer: false, newerUnread: 0 },
    });

    await store.loadOlder();
    expect(store.keys()).toEqual(['k1', 'k2', 'k3', 'k4']);

    // Simulate the queued DataBridge timeline.delta arriving on the next animation frame with the same rev.
    store.applyEvents([{ t: 'timeline.delta', roomId: 'r1', rev: 2, ops: olderOps, window: nextWindow }]);
    expect(store.keys()).toEqual(['k1', 'k2', 'k3', 'k4']);
  });
});
