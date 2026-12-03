import { describe, expect, it, vi } from 'vitest';
import type { Task } from '@domain/collab';
import type { DecisionBody } from '@domain/browser/decisions';
import type { BrowserMember } from '@domain/browser/protocol';
import {
  buildTopicAssignOp,
  buildTopicMergeOp,
  buildTopicUndoOp,
  foldTopicCuration,
} from '@domain/browser/topic-curation';
import {
  DEFAULT_TIMELINE_VIEW,
  makeFakeRoomSource,
  makeRoomStatus,
  makeSavedMessage,
} from './data-plane.contract';
import { InThreadDataPlane } from './in-thread-data-plane';
import { TimelineProjector, diffTimelineRows, statusPartsOf } from './projection';
import type { DataEvent, MessageRowView } from './protocol.model';

const ROOM_ID = '11111111-1111-4111-8111-111111111111';
const HUMAN_ID = '22222222-2222-4222-8222-222222222222';
const GUEST_ID = '99999999-9999-4999-8999-999999999999';
const AGENT_ID = '33333333-3333-4333-8333-333333333333';
const HUMAN_DEV = 'a'.repeat(64);
const AGENT_DEV = 'b'.repeat(64);
const MSG_1 = '44444444-4444-4444-8444-444444444444';
const MSG_2 = '55555555-5555-4555-8555-555555555555';
const TASK_1 = '66666666-6666-4666-8666-666666666666';
const DEC_1 = '77777777-7777-4777-8777-777777777777';

const MEMBERS: readonly BrowserMember[] = [
  { id: HUMAN_ID, name: 'Alice', role: 'human' },
  { id: GUEST_ID, name: 'Bob', role: 'human' },
  { id: AGENT_ID, name: 'Scout', role: 'agent', operatorId: HUMAN_ID },
];

const ROOM_CTX = { members: MEMBERS };

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: 'Ship auth',
    notes: '',
    status: 'doing',
    createdBy: HUMAN_ID,
    updatedBy: HUMAN_ID,
    updatedAt: new Date(1_700_000_005_000).toISOString(),
    revision: 1,
    ...overrides,
  };
}

function makeDecisionOp(id: string, topicTag?: string): DecisionBody {
  return {
    kind: 'decision',
    roomId: ROOM_ID,
    id: '88888888-8888-4888-8888-888888888888',
    deviceId: HUMAN_DEV,
    memberId: HUMAN_ID,
    createdBy: HUMAN_ID,
    decisionId: id,
    at: 1_700_000_006_000,
    revision: 1,
    question: 'Use passkeys?',
    context: '',
    mode: 'choice',
    options: [
      { id: 'opt-1', label: 'Yes', addedBy: HUMAN_ID },
      { id: 'opt-2', label: 'No', addedBy: HUMAN_ID },
    ],
    askAgents: false,
    closesAt: null,
    state: 'open',
    ...(topicTag ? { topicTag } : {}),
  };
}

describe('projection.ts topic curation overlay', () => {
  it('applies non-destructive effective topics, sets merge vs assign undo scopes, breaks continuation, and clears via TimelineStore patch on undo', () => {
    const projector = new TimelineProjector();
    const status = statusPartsOf(
      makeRoomStatus({ roomId: ROOM_ID, memberId: HUMAN_ID, ownerId: HUMAN_ID, members: [...MEMBERS] })
    );
    const m1 = makeSavedMessage({
      id: MSG_1,
      deviceId: HUMAN_DEV,
      memberId: HUMAN_ID,
      text: 'First untagged message',
      at: 1_700_000_001_000,
    });
    const m2 = makeSavedMessage({
      id: MSG_2,
      deviceId: HUMAN_DEV,
      memberId: HUMAN_ID,
      text: 'Second consecutive untagged message',
      at: 1_700_000_002_000,
    });
    const task = makeTask(TASK_1);
    const decOp = makeDecisionOp(DEC_1, 'legacy-auth');

    // Baseline without curation: consecutive untagged messages from same author group as continuation
    const baselineSnap = projector.projectSnapshot({
      messages: [m1, m2],
      tasks: [task],
      taskOps: [],
      decisionOps: [decOp],
      status,
      reactions: [],
      retractions: [],
      readPosition: undefined,
      view: { ...DEFAULT_TIMELINE_VIEW, viewerId: HUMAN_ID },
      hasOlder: false,
      loadingOlder: false,
      isLocal: false,
    });
    const baselineMsgs = baselineSnap
      .materialize(0, baselineSnap.totalRows)
      .filter((r): r is MessageRowView => r.kind === 'message');
    expect(baselineMsgs[1].continuation).toBe(true);

    const agentAssignMsg = buildTopicAssignOp({
      roomId: ROOM_ID,
      deviceId: AGENT_DEV,
      memberId: AGENT_ID,
      at: 1_700_000_003_000,
      targetKind: 'message',
      targetId: MSG_2,
      topicTag: 'auth/oauth',
      revision: 1,
    });
    const agentAssignTask = buildTopicAssignOp({
      roomId: ROOM_ID,
      deviceId: AGENT_DEV,
      memberId: AGENT_ID,
      at: 1_700_000_003_500,
      targetKind: 'task',
      targetId: TASK_1,
      topicTag: 'auth/oauth',
      revision: 1,
    });
    const agentMerge = buildTopicMergeOp({
      roomId: ROOM_ID,
      deviceId: AGENT_DEV,
      memberId: AGENT_ID,
      at: 1_700_000_004_000,
      sourceTopic: 'legacy-auth',
      targetTopic: 'auth/oauth',
      revision: 1,
    });
    const curatedState = foldTopicCuration([agentAssignMsg, agentAssignTask, agentMerge], ROOM_CTX);

    const snap = projector.projectSnapshot({
      messages: [m1, m2],
      tasks: [task],
      taskOps: [],
      decisionOps: [decOp],
      status,
      reactions: [],
      retractions: [],
      topicCuration: curatedState,
      readPosition: { id: MSG_1, at: 1_700_000_001_000 },
      awayReferenceNow: 1_700_000_900_000,
      view: { ...DEFAULT_TIMELINE_VIEW, viewerId: HUMAN_ID },
      hasOlder: false,
      loadingOlder: false,
      isLocal: false,
    });

    const rows = snap.materialize(0, snap.totalRows);
    const msgRows = rows.filter((r): r is MessageRowView => r.kind === 'message');
    expect(msgRows).toHaveLength(2);

    // Untagged message: never marked topicCurated
    expect(msgRows[0].topicTag).toBeUndefined();
    expect(msgRows[0].topicCurated).toBeUndefined();

    // Agent-curated message: effective tag resolved, continuation broken, scope='assign'
    expect(msgRows[1].topicTag).toBe('auth/oauth');
    expect(msgRows[1].continuation).toBe(false);
    expect(msgRows[1].topicCurated).toEqual({
      scope: 'assign',
      key: `message:${MSG_2}`,
      by: AGENT_ID,
      byName: 'Scout',
    });

    // Agent-merged decision: effective tag resolved + scope='merge' keyed by sourceTopic
    const decRow = rows.find(r => r.kind === 'decision');
    expect(decRow?.kind === 'decision' && decRow.topicTag).toBe('auth/oauth');
    expect(decRow?.kind === 'decision' && decRow.topicCurated).toEqual({
      scope: 'merge',
      key: 'legacy-auth',
      by: AGENT_ID,
      byName: 'Scout',
      previousTag: 'legacy-auth',
    });

    // TopicsSnapshot reflects effective topics and curatedByTarget overlay map
    expect(snap.topics.flat.map(n => n.path)).toEqual(['auth', 'auth/oauth']);
    expect(snap.topics.flat.find(n => n.path === 'auth/oauth')?.directCount).toBe(3);
    expect(snap.topics.curatedByTarget?.[`task:${TASK_1}`]).toEqual({
      topicTag: 'auth/oauth',
      curated: { scope: 'assign', key: `task:${TASK_1}`, by: AGENT_ID, byName: 'Scout' },
    });
    expect(snap.topics.curatedByTarget?.[`decision:${HUMAN_ID}:${DEC_1}`]).toEqual({
      topicTag: 'auth/oauth',
      curated: {
        scope: 'merge',
        key: 'legacy-auth',
        by: AGENT_ID,
        byName: 'Scout',
        previousTag: 'legacy-auth',
      },
    });

    // Topic filtering matches curated items
    const filteredSnap = projector.projectSnapshot({
      messages: [m1, m2],
      tasks: [task],
      taskOps: [],
      decisionOps: [decOp],
      status,
      reactions: [],
      retractions: [],
      topicCuration: curatedState,
      readPosition: undefined,
      view: { ...DEFAULT_TIMELINE_VIEW, viewerId: HUMAN_ID, topic: 'auth' },
      hasOlder: false,
      loadingOlder: false,
      isLocal: false,
    });
    const filteredRows = filteredSnap.materialize(0, filteredSnap.totalRows);
    expect(filteredRows.filter(r => r.kind === 'message').map(r => r.id)).toEqual([MSG_2]);
    expect(filteredRows.filter(r => r.kind === 'decision')).toHaveLength(1);

    // Away summary includes curated topics on away items
    expect(snap.away.visible).toBe(true);
    expect(snap.away.activeTopics).toContain('auth/oauth');

    // Blocker #1 regression test: human undo diff patches TimelineStore and immediately removes topicTag & topicCurated
    const humanUndo = buildTopicUndoOp({
      roomId: ROOM_ID,
      deviceId: HUMAN_DEV,
      memberId: HUMAN_ID,
      at: 1_700_000_010_000,
      scope: 'assign',
      targetKind: 'message',
      targetId: MSG_2,
      revision: 2,
    });
    const undoneState = foldTopicCuration([agentAssignMsg, agentAssignTask, agentMerge, humanUndo], ROOM_CTX);
    const undoneSnap = projector.projectSnapshot({
      messages: [m1, m2],
      tasks: [task],
      taskOps: [],
      decisionOps: [decOp],
      status,
      reactions: [],
      retractions: [],
      topicCuration: undoneState,
      readPosition: { id: MSG_1, at: 1_700_000_001_000 },
      awayReferenceNow: 1_700_000_900_000,
      view: { ...DEFAULT_TIMELINE_VIEW, viewerId: HUMAN_ID },
      hasOlder: false,
      loadingOlder: false,
      isLocal: false,
    });
    const undoneRows = undoneSnap.materialize(0, undoneSnap.totalRows);
    const diffOps = diffTimelineRows(rows, undoneRows);
    const msg2Key = `${HUMAN_DEV}:${MSG_2}`;
    const patchOp = diffOps.find(op => op.op === 'patch' && op.key === msg2Key);
    expect(patchOp).toBeDefined();
    if (patchOp?.op === 'patch') {
      expect('topicTag' in patchOp.fields && patchOp.fields.topicTag).toBeUndefined();
      expect('topicCurated' in patchOp.fields && patchOp.fields.topicCurated).toBeUndefined();
    }
    const undoneMsg2 = undoneRows.find(
      (r): r is MessageRowView => r.kind === 'message' && r.id === MSG_2
    );
    expect(undoneMsg2?.topicTag).toBeUndefined();
    expect(undoneMsg2?.topicCurated).toBeUndefined();
  });

  it('never sets topicCurated when a human assigns a topic (lockedByHuman)', () => {
    const projector = new TimelineProjector();
    const status = statusPartsOf(
      makeRoomStatus({ roomId: ROOM_ID, memberId: HUMAN_ID, ownerId: HUMAN_ID, members: [...MEMBERS] })
    );
    const m1 = makeSavedMessage({
      id: MSG_1,
      deviceId: HUMAN_DEV,
      memberId: HUMAN_ID,
      text: 'Human-tagged via curation',
      at: 1_700_000_001_000,
    });
    const humanAssign = buildTopicAssignOp({
      roomId: ROOM_ID,
      deviceId: HUMAN_DEV,
      memberId: HUMAN_ID,
      at: 1_700_000_002_000,
      targetKind: 'message',
      targetId: MSG_1,
      topicTag: 'design/tokens',
      revision: 1,
    });
    const state = foldTopicCuration([humanAssign], ROOM_CTX);
    const snap = projector.projectSnapshot({
      messages: [m1],
      tasks: [],
      taskOps: [],
      decisionOps: [],
      status,
      reactions: [],
      retractions: [],
      topicCuration: state,
      readPosition: undefined,
      view: { ...DEFAULT_TIMELINE_VIEW, viewerId: HUMAN_ID },
      hasOlder: false,
      loadingOlder: false,
      isLocal: false,
    });
    const msgRow = snap
      .materialize(0, snap.totalRows)
      .find((r): r is MessageRowView => r.kind === 'message');
    expect(msgRow?.topicTag).toBe('design/tokens');
    expect(msgRow?.topicCurated).toBeUndefined();
  });
});

describe('InThreadDataPlane role & topic curation wiring', () => {
  it('wires topicCuration with equality guard, role-vacant gating for auto and manual modes, and session calls', async () => {
    let now = 1_700_000_000_000;
    const fake = makeFakeRoomSource();
    const roleOptInSpy = vi.spyOn(fake.session, 'roleOptIn');
    const assignTopicSpy = vi.spyOn(fake.session, 'assignTopic');
    const mergeTopicSpy = vi.spyOn(fake.session, 'mergeTopic');
    const undoTopicSpy = vi.spyOn(fake.session, 'undoTopic');

    const plane = new InThreadDataPlane(fake.source, { now: () => now });
    const received: DataEvent[] = [];
    plane.events(batch => { received.push(...batch); });

    await plane.start({
      isLocal: false,
      accessTicket: null,
      pairLink: null,
      hostPins: {},
      createRoomHash: false,
      desktopAppHash: false,
      locale: 'en',
      formatLocale: 'en',
    });
    await plane.open(ROOM_ID, { ...DEFAULT_TIMELINE_VIEW, viewerId: undefined });

    const events = fake.getEvents();
    expect(events).toBeDefined();

    const baseSettings = {
      floor: 'humans-first' as const,
      agentAssignmentsWake: false,
      guestAgentApproval: true,
      hostApprovesDevices: false,
      historyForNewcomers: false,
    };

    const lastAttention = () => [...received].reverse().find(e => e.t === 'attention.candidates');

    // Auto curator mode with no lease ever held emits role-vacant at stable epoch 0 for host/operator
    events?.status(
      makeRoomStatus({
        roomId: ROOM_ID,
        memberId: HUMAN_ID,
        ownerId: HUMAN_ID,
        members: [...MEMBERS],
        settings: { ...baseSettings, curator: { mode: 'auto' } },
        roleLeases: [],
      })
    );
    expect(lastAttention()?.t === 'attention.candidates' && lastAttention()?.items).toContainEqual({
      kind: 'role-vacant',
      role: 'curator',
      mode: 'auto',
      epoch: 0,
      sinceAt: now,
    });

    // Non-host guest with no agents in the room does NOT see role-vacant in auto mode
    events?.status(
      makeRoomStatus({
        roomId: ROOM_ID,
        memberId: GUEST_ID,
        ownerId: HUMAN_ID,
        members: [...MEMBERS],
        settings: { ...baseSettings, curator: { mode: 'auto' } },
        roleLeases: [],
      })
    );
    const guestAttention = lastAttention();
    expect(
      guestAttention?.t === 'attention.candidates' &&
        guestAttention.items.some(i => i.kind === 'role-vacant')
    ).toBe(false);

    // Active lease at epoch 1 clears role-vacant and advances lastCuratorLeaseEpoch to 1
    events?.status(
      makeRoomStatus({
        roomId: ROOM_ID,
        memberId: HUMAN_ID,
        ownerId: HUMAN_ID,
        members: [...MEMBERS],
        settings: { ...baseSettings, curator: { mode: 'auto' } },
        roleLeases: [{ role: 'curator', memberId: AGENT_ID, epoch: 1, at: now, until: now + 60_000 }],
      })
    );
    const clearedAttention = lastAttention();
    expect(
      clearedAttention?.t === 'attention.candidates' &&
        clearedAttention.items.some(i => i.kind === 'role-vacant')
    ).toBe(false);

    // Expired lease re-emits role-vacant at epoch 1 (monotonic lease epoch, not reload-volatile counter)
    now += 120_000;
    events?.status(
      makeRoomStatus({
        roomId: ROOM_ID,
        memberId: HUMAN_ID,
        ownerId: HUMAN_ID,
        members: [...MEMBERS],
        settings: { ...baseSettings, curator: { mode: 'auto' } },
        roleLeases: [],
      })
    );
    expect(lastAttention()?.t === 'attention.candidates' && lastAttention()?.items).toContainEqual({
      kind: 'role-vacant',
      role: 'curator',
      mode: 'auto',
      epoch: 1,
      sinceAt: now,
    });

    // Manual mode with pinned agent holding no lease emits role-vacant mode='manual' for host
    events?.status(
      makeRoomStatus({
        roomId: ROOM_ID,
        memberId: HUMAN_ID,
        ownerId: HUMAN_ID,
        members: [...MEMBERS],
        settings: { ...baseSettings, curator: { mode: 'manual', memberId: AGENT_ID } },
        roleLeases: [],
      })
    );
    expect(lastAttention()?.t === 'attention.candidates' && lastAttention()?.items).toContainEqual({
      kind: 'role-vacant',
      role: 'curator',
      mode: 'manual',
      pinnedMemberId: AGENT_ID,
      epoch: 1,
      sinceAt: now,
    });

    // Manual mode when pinned agent holds an active lease clears role-vacant
    events?.status(
      makeRoomStatus({
        roomId: ROOM_ID,
        memberId: HUMAN_ID,
        ownerId: HUMAN_ID,
        members: [...MEMBERS],
        settings: { ...baseSettings, curator: { mode: 'manual', memberId: AGENT_ID } },
        roleLeases: [{ role: 'curator', memberId: AGENT_ID, epoch: 2, at: now, until: now + 60_000 }],
      })
    );
    const onlineManualAttention = lastAttention();
    expect(
      onlineManualAttention?.t === 'attention.candidates' &&
        onlineManualAttention.items.some(i => i.kind === 'role-vacant')
    ).toBe(false);

    // topicCuration event triggers timeline & topics snapshot update; identical re-emit is a no-op
    const msg = makeSavedMessage({ id: MSG_1, deviceId: HUMAN_DEV, memberId: HUMAN_ID, text: 'Auth work', at: now });
    events?.messages([msg], []);
    const curated = foldTopicCuration(
      [
        buildTopicAssignOp({
          roomId: ROOM_ID,
          deviceId: AGENT_DEV,
          memberId: AGENT_ID,
          at: now + 1000,
          targetKind: 'message',
          targetId: MSG_1,
          topicTag: 'auth',
          revision: 1,
        }),
      ],
      ROOM_CTX
    );
    events?.topicCuration?.(curated);
    const lastTopics = [...received].reverse().find(e => e.t === 'topics.snapshot');
    expect(lastTopics?.t === 'topics.snapshot' && lastTopics.value.flat.map(n => n.path)).toEqual(['auth']);

    const countBeforeDup = received.length;
    const identicalCurated = foldTopicCuration(
      [
        buildTopicAssignOp({
          roomId: ROOM_ID,
          deviceId: AGENT_DEV,
          memberId: AGENT_ID,
          at: now + 1000,
          targetKind: 'message',
          targetId: MSG_1,
          topicTag: 'auth',
          revision: 1,
        }),
      ],
      ROOM_CTX
    );
    events?.topicCuration?.(identicalCurated);
    expect(received.length).toBe(countBeforeDup);

    // Session calls forward exact arguments to RoomSession
    const optInRes = await plane.session(ROOM_ID, {
      kind: 'roleOptIn',
      role: 'curator',
      memberId: AGENT_ID,
      optedIn: true,
    });
    expect(optInRes.optedIn).toBe(true);
    expect(roleOptInSpy).toHaveBeenCalledWith('curator', AGENT_ID, true);

    await plane.session(ROOM_ID, { kind: 'assignTopic', targetKind: 'message', targetId: MSG_1, topicTag: 'auth' });
    expect(assignTopicSpy).toHaveBeenCalledWith('message', MSG_1, 'auth', undefined);

    await plane.session(ROOM_ID, { kind: 'mergeTopic', sourceTopic: 'old', targetTopic: 'auth' });
    expect(mergeTopicSpy).toHaveBeenCalledWith('old', 'auth', undefined);

    await plane.session(ROOM_ID, { kind: 'undoTopic', scope: 'assign', key: `message:${MSG_1}` });
    expect(undoTopicSpy).toHaveBeenCalledWith('assign', `message:${MSG_1}`, undefined);

    plane.dispose();
  });
});
