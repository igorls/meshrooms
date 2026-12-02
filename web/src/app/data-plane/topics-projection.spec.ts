import { describe, expect, it } from 'vitest';
import type { Task } from '@domain/collab';
import type { Decision } from '@domain/browser/decisions';
import type { BrowserMember } from '@domain/browser/protocol';
import {
  AWAY_MIN_GAP_MS,
  filterRowsByTopic,
  projectSinceYouWereAway,
  projectTopicsSnapshot,
  TimelineProjector,
} from './projection';
import { makeFakeRoomSource, makeSavedMessage } from './data-plane.contract';
import { InThreadDataPlane } from './in-thread-data-plane';
import type { DataEvent } from './protocol.model';

const MEMBERS: readonly BrowserMember[] = [
  { id: 'm-me', name: 'Igor', role: 'human' },
  { id: 'm-alice', name: 'Alice', role: 'human' },
  { id: 'm-bot', name: 'Coder', role: 'agent' },
];

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: `Task ${id}`,
    notes: '',
    status: 'todo',
    createdBy: 'm-alice',
    updatedBy: 'm-alice',
    updatedAt: new Date(2000).toISOString(),
    revision: 1,
    ...overrides,
  };
}

function makeDecision(key: string, overrides: Partial<Decision> = {}): Decision {
  return {
    key,
    id: `op-${key}`,
    question: `Question ${key}`,
    context: '',
    mode: 'choice',
    state: 'open',
    options: [
      { id: 'a', label: 'Yes', addedBy: 'm-alice' },
      { id: 'b', label: 'No', addedBy: 'm-alice' },
    ],
    askAgents: false,
    closesAt: null,
    createdBy: 'm-alice',
    createdAt: 2000,
    updatedAt: 2000,
    revision: 1,
    votes: [],
    tally: { people: 2, voters: 0, tally: { a: 0, b: 0 }, result: 'no-votes', optionIds: [] },
    settled: false,
    verified: false,
    uncounted: 0,
    ...overrides,
  };
}

describe('projectTopicsSnapshot', () => {
  it('materializes implicit parents, rolls up counts/unread/openWork, and sorts deterministically', () => {
    const m1 = makeSavedMessage({
      id: 'msg-1',
      memberId: 'm-alice',
      at: 1000,
      text: 'CI broke',
      topicTag: 'infra/ci/linux',
    });
    const m2 = makeSavedMessage({
      id: 'msg-2',
      memberId: 'm-alice',
      at: 3000,
      text: 'Landing page copy',
      topicTag: 'product/web',
    });
    const m3 = makeSavedMessage({
      id: 'msg-3',
      memberId: 'm-me',
      at: 4000,
      text: 'Untagged hello',
    });
    const t1 = makeTask('t-1', { status: 'doing', updatedAt: new Date(2500).toISOString(), topicTag: 'infra/ci' });
    const d1 = makeDecision('dec-1', { state: 'open', updatedAt: 3500, topicTag: 'infra' });

    const snap = projectTopicsSnapshot({
      messages: [m1, m2, m3],
      tasks: [t1],
      decisions: [d1],
      readPosition: { id: 'msg-1', at: 1000 },
      viewerId: 'm-me',
      activeFilter: 'infra',
    });

    // infra has openWorkCount=2 (t1 + d1), product has 0 -> infra sorts first
    expect(snap.roots.map(r => r.path)).toEqual(['infra', 'product']);
    const infra = snap.roots[0];
    expect(infra.directCount).toBe(1); // d1
    expect(infra.totalCount).toBe(3); // d1 + t1 + m1
    expect(infra.openWorkCount).toBe(2); // d1 + t1
    expect(infra.lastActivityAt).toBe(3500);

    const ci = infra.children[0];
    expect(ci.path).toBe('infra/ci');
    expect(ci.directCount).toBe(1); // t1
    expect(ci.totalCount).toBe(2); // t1 + m1
    expect(ci.children[0].path).toBe('infra/ci/linux');

    const product = snap.roots[1];
    expect(product.directCount).toBe(0); // implicit parent
    expect(product.totalCount).toBe(1); // m2
    expect(product.unreadCount).toBe(1); // m2 after msg-1 from Alice

    expect(snap.counts).toEqual({
      totalTopics: 5,
      taggedItems: 4,
      untaggedItems: 1,
      activeFilter: 'infra',
      activeMatchCount: 3,
    });
  });

  it('fast-paths untagged rooms cleanly', () => {
    const m1 = makeSavedMessage({ id: 'msg-1', memberId: 'm-alice', at: 1000, text: 'plain' });
    const snap = projectTopicsSnapshot({ messages: [m1], tasks: [], decisions: [] });
    expect(snap.roots).toEqual([]);
    expect(snap.flat).toEqual([]);
    expect(snap.counts).toEqual({
      totalTopics: 0,
      taggedItems: 0,
      untaggedItems: 1,
      activeFilter: null,
      activeMatchCount: 1,
    });
  });
});

describe('projectSinceYouWereAway', () => {
  it('returns visible=false when caught up or readPosition.at <= 0', () => {
    const m1 = makeSavedMessage({ id: 'msg-1', memberId: 'm-alice', at: 1000, text: 'old' });
    const m2 = makeSavedMessage({ id: 'msg-2', memberId: 'm-me', at: 2000, text: 'my own msg' });

    const noRead = projectSinceYouWereAway({
      messages: [m1],
      tasks: [],
      decisions: [],
      members: MEMBERS,
      selfMemberId: 'm-me',
      readPosition: undefined,
      now: 5000,
    });
    expect(noRead.visible).toBe(false);

    const caughtUp = projectSinceYouWereAway({
      messages: [m1, m2],
      tasks: [],
      decisions: [],
      members: MEMBERS,
      selfMemberId: 'm-me',
      readPosition: { id: 'msg-1', at: 1000 },
      now: 5000,
    });
    expect(caughtUp.visible).toBe(false);
    expect(caughtUp.unreadMessages).toBe(0);
  });

  it('counts unread, mentions, outcomes, pending decisions, task updates and caps highlights to 5 by priority', () => {
    const base = makeSavedMessage({ id: 'm-0', memberId: 'm-alice', at: 1000, text: 'before' });
    const mention = makeSavedMessage({
      id: 'm-1',
      memberId: 'm-alice',
      at: 2000,
      text: 'Hey @Igor please check CI',
      topicTag: 'infra/ci',
    });
    const outcome = makeSavedMessage({
      id: 'm-2',
      memberId: 'm-bot',
      at: 2500,
      text: 'Fixed the flaky test',
      threadId: 'task:11111111-2222-3333-4444-555555555555',
      surface: 'outcome',
      topicTag: 'infra/ci',
    });
    const needsHuman = makeSavedMessage({
      id: 'm-3',
      memberId: 'm-bot',
      at: 2600,
      text: 'Need approval on migration',
      threadId: 'task:11111111-2222-3333-4444-555555555555',
      surface: 'needs-human',
      topicTag: 'infra/db',
    });
    const d1 = makeDecision('dec-1', { updatedAt: 2100, topicTag: 'infra' });
    const d2 = makeDecision('dec-2', { updatedAt: 2200, topicTag: 'product' });
    const t1 = makeTask('t-1', { updatedAt: new Date(2300).toISOString(), topicTag: 'infra/ci' });

    const away = projectSinceYouWereAway({
      messages: [base, mention, outcome, needsHuman],
      tasks: [t1],
      decisions: [d1, d2],
      members: MEMBERS,
      selfMemberId: 'm-me',
      readPosition: { id: 'm-0', at: 1000 },
      now: 1000 + AWAY_MIN_GAP_MS + 5_000,
    });

    expect(away.visible).toBe(true);
    expect(away.sinceAt).toBe(1000);
    expect(away.awayDurationMs).toBe(AWAY_MIN_GAP_MS + 5_000);
    expect(away.unreadMessages).toBe(3);
    expect(away.directMentions).toBe(1);
    expect(away.newOutcomes).toBe(1);
    expect(away.pendingDecisions).toBe(2);
    expect(away.taskUpdates).toBe(1);
    expect(away.activeTopics[0]).toBe('infra/ci');
    expect(away.highlights.length).toBe(5);
    // Priority order: decision (x2) -> mention -> outcome -> task (thread dropped by 5-item cap)
    expect(away.highlights.map(h => h.kind)).toEqual([
      'decision',
      'decision',
      'mention',
      'outcome',
      'task',
    ]);
  });

  it('stays hidden when elapsed gap is shorter than AWAY_MIN_GAP_MS (10 min)', () => {
    const base = makeSavedMessage({ id: 'm-0', memberId: 'm-me', at: 1000, text: 'hi' });
    const incoming = makeSavedMessage({
      id: 'm-1',
      memberId: 'm-alice',
      at: 2000,
      text: 'Just arrived while you are in the room',
    });
    const shortGap = projectSinceYouWereAway({
      messages: [base, incoming],
      tasks: [],
      decisions: [],
      members: MEMBERS,
      selfMemberId: 'm-me',
      readPosition: { id: 'm-0', at: 1000 },
      now: 1000 + AWAY_MIN_GAP_MS - 1_000,
    });
    expect(shortGap.visible).toBe(false);
    expect(shortGap.awayDurationMs).toBe(AWAY_MIN_GAP_MS - 1_000);
  });
});

describe('filterRowsByTopic & DataPlane integration', () => {
  it('returns the exact same array reference on null filter and filters prefix-safely otherwise', () => {
    const projector = new TimelineProjector();
    const m1 = makeSavedMessage({ id: 'm-1', memberId: 'm-alice', at: 1000, text: 'ci', topicTag: 'infra/ci' });
    const m2 = makeSavedMessage({ id: 'm-2', memberId: 'm-alice', at: 2000, text: 'other', topicTag: 'infrastructure' });
    const snap = projector.projectSnapshot({
      messages: [m1, m2],
      tasks: [],
      taskOps: [],
      decisionOps: [],
      status: undefined,
      reactions: [],
      retractions: [],
      readPosition: undefined,
      view: { zoom: 'focused', expandedStacks: [], expandedFolds: [] },
      hasOlder: false,
      loadingOlder: false,
      isLocal: false,
    });
    const rows = snap.materialize(0, snap.totalRows);
    expect(filterRowsByTopic(rows, null)).toBe(rows);
    const filtered = filterRowsByTopic(rows, 'infra');
    const msgIds = filtered.filter(r => r.kind === 'message').map(r => r.id);
    expect(msgIds).toEqual(['m-1']);
  });

  it('emits topics.snapshot and away.snapshot and forwards topicTag on session send', async () => {
    const fake = makeFakeRoomSource();
    const sentThreads: unknown[] = [];
    const origOpen = fake.source.open.bind(fake.source);
    fake.source.open = (roomId, deviceId, ev) =>
      origOpen(roomId, deviceId, {
        ...ev,
        ready: session => {
          const origSend = session.send.bind(session);
          session.send = async (text, replyTo, files, thread) => {
            sentThreads.push(thread);
            return origSend(text, replyTo, files, thread);
          };
          ev.ready(session);
        },
      });
    const plane = new InThreadDataPlane(fake.source);
    const events: DataEvent[] = [];
    plane.events(batch => events.push(...batch));

    await plane.start({
      isLocal: false,
      accessTicket: null,
      pairLink: null,
      hostPins: {},
      createRoomHash: false,
      desktopAppHash: false,
      locale: 'en',
      formatLocale: 'en-US',
    });
    await plane.open('room-1', { zoom: 'focused', expandedStacks: [], expandedFolds: [] });

    const roomEv = fake.getEvents();
    roomEv?.position({ id: 'm-0', at: 1000 });
    roomEv?.messages(
      [
        makeSavedMessage({ id: 'm-0', memberId: 'm-me', at: 1000, text: 'init' }),
        makeSavedMessage({ id: 'm-1', memberId: 'm-alice', at: 2000, text: 'tagged', topicTag: 'infra/ci' }),
      ],
      []
    );

    const topicEvents = events.filter(e => e.t === 'topics.snapshot');
    const awayEvents = events.filter(e => e.t === 'away.snapshot');
    expect(topicEvents.length).toBeGreaterThan(0);
    expect(topicEvents[topicEvents.length - 1].value.flat.map(n => n.path)).toEqual([
      'infra',
      'infra/ci',
    ]);
    expect(awayEvents.length).toBeGreaterThan(0);
    expect(awayEvents[awayEvents.length - 1].value.visible).toBe(true);
    expect(awayEvents[awayEvents.length - 1].value.unreadMessages).toBe(1);

    await plane.session('room-1', {
      kind: 'send',
      text: 'Tagged send',
      topicTag: 'infra/ci',
    });
    expect(sentThreads.at(-1)).toEqual({ topicTag: 'infra/ci' });

    // Switching TimelineView.topic filters pre-windowed rows and updates topics.snapshot counts.
    events.length = 0;
    plane.setView('room-1', {
      zoom: 'focused',
      expandedStacks: [],
      expandedFolds: [],
      topic: 'infra',
    });
    const filteredTopicEvent = events.filter(e => e.t === 'topics.snapshot').at(-1);
    expect(filteredTopicEvent?.value.counts.activeFilter).toBe('infra');
    expect(filteredTopicEvent?.value.counts.activeMatchCount).toBe(1);
    const timelineEvent = events.filter(e => e.t === 'timeline.delta').at(-1);
    expect(timelineEvent).toBeDefined();
    const resetOp = timelineEvent?.ops.find(op => op.op === 'reset');
    expect(resetOp && resetOp.op === 'reset' ? resetOp.rows.filter(r => r.kind === 'message').map(r => r.id) : []).toEqual([
      'm-1',
    ]);

    plane.dispose();
  });

  it('breaks message continuation when topicTag changes between consecutive messages by the same author', () => {
    const projector = new TimelineProjector();
    const baseAt = 1_700_000_000_000;
    const msgs = [
      makeSavedMessage({ id: 'm-1', memberId: 'm-me', at: baseAt, text: 'first', topicTag: 'room-ui' }),
      makeSavedMessage({ id: 'm-2', memberId: 'm-me', at: baseAt + 10_000, text: 'same topic', topicTag: 'room-ui' }),
      makeSavedMessage({ id: 'm-3', memberId: 'm-me', at: baseAt + 20_000, text: 'other topic', topicTag: 'brand' }),
      makeSavedMessage({ id: 'm-4', memberId: 'm-me', at: baseAt + 30_000, text: 'untagged' }),
      makeSavedMessage({ id: 'm-5', memberId: 'm-me', at: baseAt + 40_000, text: 'still untagged' }),
    ];
    const snap = projector.projectSnapshot({
      messages: msgs,
      tasks: [],
      taskOps: [],
      decisionOps: [],
      status: undefined,
      reactions: [],
      retractions: [],
      readPosition: undefined,
      view: { zoom: 'full', expandedStacks: [], expandedFolds: [] },
      hasOlder: false,
      loadingOlder: false,
      isLocal: false,
    });
    const rows = snap.materialize(0, snap.totalRows).filter(r => r.kind === 'message');
    expect(rows.map(r => ({ id: r.id, continuation: r.continuation, topicTag: r.topicTag }))).toEqual([
      { id: 'm-1', continuation: false, topicTag: 'room-ui' },
      { id: 'm-2', continuation: true, topicTag: 'room-ui' },
      { id: 'm-3', continuation: false, topicTag: 'brand' },
      { id: 'm-4', continuation: false, topicTag: undefined },
      { id: 'm-5', continuation: true, topicTag: undefined },
    ]);
  });

  it('freezes awayReferenceNow on open so staying in the room does not trigger the away strip mid-conversation', () => {
    const projector = new TimelineProjector();
    const openAt = 1_700_000_000_000;
    const snap = projector.projectSnapshot({
      messages: [
        makeSavedMessage({ id: 'm-0', memberId: 'm-me', at: openAt - 60_000, text: 'just sent' }),
        makeSavedMessage({ id: 'm-1', memberId: 'm-alice', at: openAt + 15 * 60_000, text: 'later reply' }),
      ],
      tasks: [],
      taskOps: [],
      decisionOps: [],
      status: undefined,
      reactions: [],
      retractions: [],
      readPosition: { id: 'm-0', at: openAt - 60_000 },
      view: { zoom: 'full', expandedStacks: [], expandedFolds: [] },
      hasOlder: false,
      loadingOlder: false,
      isLocal: false,
      now: openAt + 15 * 60_000,
      awayReferenceNow: openAt,
    });
    // Only 1 min elapsed before openAt (< 10 min threshold), even though 15 min passed while sitting in the room.
    expect(snap.away.visible).toBe(false);
  });
});
