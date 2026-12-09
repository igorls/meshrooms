import { describe, expect, test } from 'bun:test';
import {
  COMPACT_CURATION_AT,
  MAX_CURATION_OPS,
  MAX_CURATION_REASON_LEN,
  MAX_MERGES_PER_MEMBER,
  MAX_PENDING_CURATION_OPS,
  TOPIC_CURATION_SYNC_CHUNK_CHARS,
  admissibleTopicCurationOps,
  admitTopicCurationOps,
  applyCurationOps,
  boundCurationOps,
  buildLocalCurationOp,
  buildTopicAssignOp,
  buildTopicMergeOp,
  buildTopicUndoOp,
  compactTopicCurationOps,
  curationRoomContextFrom,
  curationTargetKey,
  effectiveTopicTag,
  foldTopicCuration,
  isTopicCurationSyncPacket,
  nextAssignRevision,
  nextMergeRevision,
  pruneTopicCurationOps,
  resolveEffectiveTopic,
  resolveTopicAlias,
  topicCurationSyncChunks,
  validTopicAssignBody,
  validTopicCurationOpBody,
  validTopicMergeBody,
  validTopicUndoBody,
  type CurationRoomContext,
  type TopicCurationOpBody,
  type TopicCurationPacket,
  type TopicCurationState,
} from './topic-curation';

const ROOM = '11111111-1111-4111-8111-111111111111';
const HOST = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GUEST = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const AGENT_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const AGENT_B = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const UNKNOWN = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const DEV_HOST = 'a'.repeat(64);
const DEV_GUEST = 'b'.repeat(64);
const DEV_A = 'c'.repeat(64);
const DEV_B = 'd'.repeat(64);
const MSG_1 = '90000000-0000-4000-8000-000000000001';
const MSG_2 = '90000000-0000-4000-8000-000000000002';
const MSG_3 = '90000000-0000-4000-8000-000000000003';
const TASK_1 = '91000000-0000-4000-8000-000000000001';
const DEC_1 = '92000000-0000-4000-8000-000000000001';
const DEC_KEY = `${HOST}:${DEC_1}`;
const T0 = 1_700_000_000_000;

const room: CurationRoomContext = {
  members: [
    { id: HOST, role: 'human' },
    { id: GUEST, role: 'human' },
    { id: AGENT_A, role: 'agent' },
    { id: AGENT_B, role: 'agent' },
  ],
};

function semanticCuration(s: TopicCurationState) {
  return {
    assignments: [...s.assignments.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)),
    targetUndos: [...s.targetUndos.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)),
    aliases: [...s.aliases.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)),
    mergeUndos: [...s.mergeUndos.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)),
    cycleRejectedAliases: [...s.cycleRejectedAliases.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)),
  };
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seededUuid(rng: () => number, n: number): string {
  const hex = (len: number) => Array.from({ length: len }, () => Math.floor(rng() * 16).toString(16)).join('');
  return `${hex(8)}-${hex(4)}-4${hex(3)}-8${hex(3)}-${n.toString(16).padStart(12, '0')}`;
}

function shuffle<T>(arr: readonly T[], rng: () => number): T[] {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

describe('topic-curation validators, collision safety, and roster fail-closed rules', () => {
  test('validates well-formed ops and rejects malformed tags, 36-dash UUIDs, self-merges, NaN revisions, and bad targets', () => {
    const goodAssign = buildTopicAssignOp({ roomId: ROOM, deviceId: DEV_HOST, memberId: HOST, targetKind: 'decision', targetId: DEC_KEY, topicTag: 'eng/api', revision: 1, at: T0 });
    expect(validTopicAssignBody(goodAssign, ROOM)).toBe(true);
    expect(validTopicCurationOpBody(goodAssign, ROOM)).toBe(true);

    expect(validTopicAssignBody({ ...goodAssign, id: '-'.repeat(36) }, ROOM)).toBe(false);
    expect(validTopicAssignBody({ ...goodAssign, topicTag: '__proto__' }, ROOM)).toBe(false);
    expect(validTopicAssignBody({ ...goodAssign, topicTag: 'a/b/c/d' }, ROOM)).toBe(false);
    expect(validTopicAssignBody({ ...goodAssign, topicTag: 'UPPER' }, ROOM)).toBe(false);
    expect(validTopicAssignBody({ ...goodAssign, targetKind: 'message', targetId: DEC_KEY }, ROOM)).toBe(false);
    expect(validTopicAssignBody({ ...goodAssign, reason: 'x'.repeat(MAX_CURATION_REASON_LEN + 1) }, ROOM)).toBe(false);

    // Admission and fold both reject NaN revision before comparing ops
    const a5 = buildTopicAssignOp({ roomId: ROOM, deviceId: DEV_A, memberId: AGENT_A, targetKind: 'message', targetId: MSG_1, topicTag: 'five', revision: 5, id: '0a000000-0000-4000-8000-000000000001', at: T0 });
    const b3 = buildTopicAssignOp({ roomId: ROOM, deviceId: DEV_B, memberId: AGENT_B, targetKind: 'message', targetId: MSG_1, topicTag: 'three', revision: 3, id: '0a000000-0000-4000-8000-000000000003', at: T0 });
    const badNan = { ...a5, id: '0a000000-0000-4000-8000-000000000002', revision: Number.NaN, topicTag: 'nan' } as TopicCurationOpBody;
    expect(admitTopicCurationOps([], [{ body: badNan, signature: 's'.repeat(88) }], room)).toEqual([]);
    expect(foldTopicCuration([a5, b3, badNan], room).assignments.get(`message:${MSG_1}`)?.topicTag).toBe('five');
    expect(foldTopicCuration([badNan, a5, b3], room).assignments.get(`message:${MSG_1}`)?.topicTag).toBe('five');

    const goodMerge = buildTopicMergeOp({ roomId: ROOM, deviceId: DEV_HOST, memberId: HOST, sourceTopic: 'ui-bugs', targetTopic: 'room-ui/bugs', revision: 1, at: T0 });
    expect(validTopicMergeBody(goodMerge, ROOM)).toBe(true);
    expect(validTopicMergeBody({ ...goodMerge, sourceTopic: 'a', targetTopic: 'a' }, ROOM)).toBe(false);
    expect(validTopicMergeBody({ ...goodMerge, sourceTopic: 'a', targetTopic: 'a/b' }, ROOM)).toBe(false);
    expect(validTopicMergeBody({ ...goodMerge, sourceTopic: 'room-ui/legacy', targetTopic: 'room-ui' }, ROOM)).toBe(true);

    const goodUndo = buildTopicUndoOp({ roomId: ROOM, deviceId: DEV_HOST, memberId: HOST, scope: 'assign', targetKind: 'task', targetId: TASK_1, revision: 1, at: T0 });
    expect(validTopicUndoBody(goodUndo, ROOM)).toBe(true);
    expect(validTopicUndoBody({ ...goodUndo, sourceTopic: 'extra' }, ROOM)).toBe(false);
    expect(validTopicUndoBody({ ...goodUndo, scope: 'merge', targetKind: undefined, targetId: undefined, sourceTopic: 'ui-bugs' }, ROOM)).toBe(true);
    expect(validTopicUndoBody({ ...goodUndo, scope: 'merge' }, ROOM)).toBe(false);

    expect(isTopicCurationSyncPacket({ kind: 'topic-curation', roomId: ROOM, ops: [] }, ROOM)).toBe(true);
    expect(isTopicCurationSyncPacket({ kind: 'topic-curation', roomId: 'other', ops: [] }, ROOM)).toBe(false);
  });

  test('same-id collision across different authors is arrival-order independent in both fold and admission', () => {
    const sharedId = '12345678-0000-4000-8000-000000000001';
    const human = buildTopicAssignOp({ roomId: ROOM, deviceId: DEV_HOST, memberId: HOST, id: sharedId, targetKind: 'message', targetId: MSG_1, topicTag: 'design', revision: 1, at: T0 });
    const agent = buildTopicAssignOp({ roomId: ROOM, deviceId: DEV_A, memberId: AGENT_A, id: sharedId, targetKind: 'message', targetId: MSG_1, topicTag: 'spam', revision: 1, at: T0 });

    expect(effectiveTopicTag(foldTopicCuration([human, agent], room), 'message', MSG_1, undefined)).toBe('design');
    expect(effectiveTopicTag(foldTopicCuration([agent, human], room), 'message', MSG_1, undefined)).toBe('design');

    const devA = admitTopicCurationOps(admitTopicCurationOps([], [{ body: human, signature: 's' }], room), [{ body: agent, signature: 's' }], room);
    const devB = admitTopicCurationOps(admitTopicCurationOps([], [{ body: agent, signature: 's' }], room), [{ body: human, signature: 's' }], room);
    expect(semanticCuration(foldTopicCuration(devA.map(p => p.body), room))).toEqual(semanticCuration(foldTopicCuration(devB.map(p => p.body), room)));
  });

  test('roster fail-closed rules: missing role counts as agent, former human preserves precedence, and compaction preserves unknown authors', () => {
    const x = 'c7000000-0000-4000-8000-000000000007';
    const xOp = buildTopicAssignOp({ roomId: ROOM, deviceId: DEV_A, memberId: x, targetKind: 'message', targetId: MSG_1, topicTag: 'design', revision: 1, at: T0 });
    const aOp = buildTopicAssignOp({ roomId: ROOM, deviceId: DEV_A, memberId: AGENT_A, targetKind: 'message', targetId: MSG_1, topicTag: 'spam', revision: 9, at: T0 });

    // Missing role fails closed as 'agent' (does not get human precedence)
    const roleless: CurationRoomContext = { members: [...room.members, { id: x }] };
    const explicitAgent: CurationRoomContext = { members: [...room.members, { id: x, role: 'agent' }] };
    expect(effectiveTopicTag(foldTopicCuration([xOp, aOp], roleless), 'message', MSG_1, undefined))
      .toBe(effectiveTopicTag(foldTopicCuration([xOp, aOp], explicitAgent), 'message', MSG_1, undefined));

    // Former human retains human precedence even if also listed as agent
    const withFormerHuman: CurationRoomContext = { members: [...room.members, { id: x, role: 'agent' }], former: [{ id: x, role: 'human' }] };
    expect(resolveEffectiveTopic(foldTopicCuration([xOp, aOp], withFormerHuman), 'message', MSG_1, undefined)).toMatchObject({
      topicTag: 'design', lockedByHuman: true, curatedByAgent: false,
    });

    // Compaction preserves unknown-author ops until the device's roster catches up
    const compactedStale = compactTopicCurationOps([{ body: xOp, signature: 's' }], room);
    const freshRoom: CurationRoomContext = { members: [...room.members, { id: x, role: 'agent' }] };
    expect(effectiveTopicTag(foldTopicCuration(compactedStale.map(p => p.body), freshRoom), 'message', MSG_1, undefined)).toBe('design');
  });
});

describe('strict human precedence (targets, exact merges, ancestor-prefix merges, and human ancestor vs specific agent)', () => {
  test('human assignment, human undo, and human ancestor merge beat all agent exact & child merges', () => {
    const ops: TopicCurationOpBody[] = [
      buildTopicAssignOp({ roomId: ROOM, deviceId: DEV_HOST, memberId: HOST, targetKind: 'message', targetId: MSG_1, topicTag: 'design', revision: 1, at: T0 + 1000 }),
      buildTopicAssignOp({ roomId: ROOM, deviceId: DEV_HOST, memberId: HOST, targetKind: 'message', targetId: MSG_2, topicTag: 'team/design', revision: 1, at: T0 + 1000 }),
      buildTopicAssignOp({ roomId: ROOM, deviceId: DEV_A, memberId: AGENT_A, targetKind: 'message', targetId: MSG_3, topicTag: 'ops', revision: 1, at: T0 + 1000 }),
      buildTopicUndoOp({ roomId: ROOM, deviceId: DEV_GUEST, memberId: GUEST, scope: 'assign', targetKind: 'message', targetId: MSG_3, revision: 2, at: T0 + 1500 }),
      buildTopicMergeOp({ roomId: ROOM, deviceId: DEV_A, memberId: AGENT_A, sourceTopic: 'design', targetTopic: 'ui', revision: 1, at: T0 + 2000 }),
      buildTopicMergeOp({ roomId: ROOM, deviceId: DEV_A, memberId: AGENT_A, sourceTopic: 'team', targetTopic: 'org', revision: 1, at: T0 + 2000 }),
    ];

    const state = foldTopicCuration(ops, room);
    expect(resolveEffectiveTopic(state, 'message', MSG_1, undefined)).toMatchObject({ topicTag: 'design', lockedByHuman: true, curatedByAgent: false });
    expect(resolveEffectiveTopic(state, 'message', MSG_2, undefined)).toMatchObject({ topicTag: 'team/design', lockedByHuman: true, curatedByAgent: false });
    expect(resolveEffectiveTopic(state, 'message', MSG_3, 'team/design')).toMatchObject({ topicTag: 'team/design', lockedByHuman: true, curatedByAgent: false, source: 'human-undo' });

    // Human ancestor merge (team -> org) strictly beats more specific agent child merge (team/design -> ui)
    const ancestorOps: TopicCurationOpBody[] = [
      buildTopicMergeOp({ roomId: ROOM, deviceId: DEV_HOST, memberId: HOST, sourceTopic: 'team', targetTopic: 'org', revision: 1, at: T0 }),
      buildTopicMergeOp({ roomId: ROOM, deviceId: DEV_A, memberId: AGENT_A, sourceTopic: 'team/design', targetTopic: 'ui', revision: 9, at: T0 }),
    ];
    expect(resolveEffectiveTopic(foldTopicCuration(ancestorOps, room), 'message', MSG_1, 'team/design')).toMatchObject({
      topicTag: 'org/design', lockedByHuman: true, curatedByAgent: false, source: 'human-merge',
    });

    // Human merge-undo on team/design blocks agent parent-prefix merge team -> org for team/design/* while allowing sibling team/backend
    const undoMergeOps: TopicCurationOpBody[] = [
      buildTopicMergeOp({ roomId: ROOM, deviceId: DEV_A, memberId: AGENT_A, sourceTopic: 'team/design', targetTopic: 'ui', revision: 1, at: T0 }),
      buildTopicUndoOp({ roomId: ROOM, deviceId: DEV_HOST, memberId: HOST, scope: 'merge', sourceTopic: 'team/design', revision: 2, at: T0 }),
      buildTopicMergeOp({ roomId: ROOM, deviceId: DEV_A, memberId: AGENT_A, sourceTopic: 'team', targetTopic: 'org', revision: 1, at: T0 }),
    ];
    const sUndo = foldTopicCuration(undoMergeOps, room);
    expect(effectiveTopicTag(sUndo, 'message', MSG_1, 'team/design')).toBe('team/design');
    expect(effectiveTopicTag(sUndo, 'message', MSG_2, 'team/design/icons')).toBe('team/design/icons');
    expect(effectiveTopicTag(sUndo, 'message', MSG_3, 'team/backend')).toBe('org/backend');

    // Depth overflow clamping and revision helpers
    const misc = foldTopicCuration([
      buildTopicMergeOp({ roomId: ROOM, deviceId: DEV_HOST, memberId: HOST, sourceTopic: 'ui-bugs', targetTopic: 'room-ui/bugs', revision: 1, at: T0 }),
      buildTopicAssignOp({ roomId: ROOM, deviceId: DEV_GUEST, memberId: GUEST, targetKind: 'decision', targetId: DEC_1, topicTag: null, revision: 1, at: T0 }),
    ], room);
    expect(effectiveTopicTag(misc, 'task', TASK_1, 'ui-bugs/mobile')).toBe('room-ui/bugs/mobile');
    expect(effectiveTopicTag(misc, 'task', TASK_1, 'ui-bugs/mobile/ios')).toBe('room-ui/bugs');
    expect(nextAssignRevision(misc, 'decision', DEC_1)).toBe(2);
    expect(nextMergeRevision(misc, 'ui-bugs')).toBe(2);
  });
});

describe('O(n) hub fan-in cycle detection, clock-free undo retention, order-independent admission, and target pruning', () => {
  test('blocks exact, 3-hop, prefix, and descendant cycles; folds 4,000-op hub fan-in in milliseconds', () => {
    const a2b = buildTopicMergeOp({ roomId: ROOM, deviceId: DEV_HOST, memberId: HOST, sourceTopic: 'a', targetTopic: 'b', revision: 1, at: T0 });
    const b2c = buildTopicMergeOp({ roomId: ROOM, deviceId: DEV_HOST, memberId: HOST, sourceTopic: 'b', targetTopic: 'c', revision: 1, at: T0 });
    const c2d = buildTopicMergeOp({ roomId: ROOM, deviceId: DEV_HOST, memberId: HOST, sourceTopic: 'c', targetTopic: 'd', revision: 1, at: T0 });
    const d2a = buildTopicMergeOp({ roomId: ROOM, deviceId: DEV_A, memberId: AGENT_A, sourceTopic: 'd', targetTopic: 'a', revision: 1, at: T0 });
    const sFull = foldTopicCuration([d2a, a2b, b2c, c2d], room);
    expect(resolveTopicAlias('a', sFull.aliases).topicTag).toBe('d');
    expect(sFull.cycleRejectedAliases.has('d')).toBe(true);

    const d1 = buildTopicMergeOp({ roomId: ROOM, deviceId: DEV_HOST, memberId: HOST, sourceTopic: 'x/sub', targetTopic: 'y/sub', revision: 1, at: T0 });
    const d2 = buildTopicMergeOp({ roomId: ROOM, deviceId: DEV_A, memberId: AGENT_A, sourceTopic: 'y', targetTopic: 'x', revision: 1, at: T0 });
    expect(foldTopicCuration([d2, d1], room).aliases.has('y')).toBe(false);

    // Hub fan-in: 2000 descendant merges under hub/* + 2000 merges into hub across 8 members (500/member, must stay O(n)!)
    const hubHumans = [HOST, GUEST, 'a2222222-2222-4222-8222-222222222222', 'a3333333-3333-4333-8333-333333333333'];
    const hubAgents = [AGENT_A, AGENT_B, 'c2222222-2222-4222-8222-222222222222', 'c3333333-3333-4333-8333-333333333333'];
    const hubRoom: CurationRoomContext = {
      members: [
        ...hubHumans.map(id => ({ id, role: 'human' as const })),
        ...hubAgents.map(id => ({ id, role: 'agent' as const })),
      ],
    };
    const hubOps: TopicCurationOpBody[] = [];
    for (let i = 0; i < 2000; i++) {
      hubOps.push(buildTopicMergeOp({ roomId: ROOM, deviceId: DEV_HOST, memberId: hubHumans[i % 4]!, sourceTopic: `hub/c${i}`, targetTopic: `out${i}`, revision: 1, at: T0 }));
    }
    for (let i = 0; i < 2000; i++) {
      hubOps.push(buildTopicMergeOp({ roomId: ROOM, deviceId: DEV_A, memberId: hubAgents[i % 4]!, sourceTopic: `s${i}`, targetTopic: 'hub', revision: 1, at: T0 }));
    }
    const t0 = performance.now();
    const folded = foldTopicCuration(hubOps, hubRoom);
    expect(folded.aliases.size).toBe(4000);
    expect(performance.now() - t0).toBeLessThan(250);
  });

  test('20,000-merge flooding is deterministically bounded per member across admit, fold, and compact (exact top-K join-semilattice)', () => {
    for (const [memberId, deviceId, prefix] of [
      [GUEST, DEV_GUEST, 'spam'],
      [AGENT_A, DEV_A, 'agent-spam'],
    ] as const) {
      const ops = Array.from({ length: 20_000 }, (_, i) => buildTopicMergeOp({
        roomId: ROOM, deviceId, memberId, sourceTopic: `${prefix}-${i}`, targetTopic: 'x', revision: 1, at: T0,
      }));
      const packets = ops.map(body => ({ body, signature: 's' }));
      const held = admitTopicCurationOps([], packets, room);
      const compacted = compactTopicCurationOps(held, room);
      expect(held.length).toBe(MAX_MERGES_PER_MEMBER);
      expect(compacted.length).toBe(MAX_MERGES_PER_MEMBER);

      const t0 = performance.now();
      const fromAll = foldTopicCuration(ops, room);
      const fromHeld = foldTopicCuration(held.map(p => p.body), room);
      const fromCompacted = foldTopicCuration(compacted.map(p => p.body), room);
      expect(performance.now() - t0).toBeLessThan(500);

      expect(fromAll.aliases.size).toBe(MAX_MERGES_PER_MEMBER);
      expect(semanticCuration(fromHeld)).toEqual(semanticCuration(fromAll));
      expect(semanticCuration(fromCompacted)).toEqual(semanticCuration(fromAll));
    }

    // Partial-subset top-K invariance across the MAX_MERGES_PER_MEMBER boundary WITH cross-member human override:
    const agentFlood = Array.from({ length: MAX_MERGES_PER_MEMBER + 50 }, (_, i) => buildTopicMergeOp({
      roomId: ROOM, deviceId: DEV_A, memberId: AGENT_A, sourceTopic: `f-${i}`, targetTopic: 'x', revision: 1 + (i % 5), at: T0,
    }));
    const hostOverride = buildTopicMergeOp({
      roomId: ROOM, deviceId: DEV_HOST, memberId: HOST, sourceTopic: 'f-0', targetTopic: 'human-dest', revision: 1, at: T0,
    });
    const S = [...agentFlood.slice(0, MAX_MERGES_PER_MEMBER + 10), hostOverride];
    const T = agentFlood.slice(MAX_MERGES_PER_MEMBER + 10);
    const compactedS = compactTopicCurationOps(S.map(body => ({ body })), room).map(p => p.body);
    expect(semanticCuration(foldTopicCuration([...compactedS, ...T], room)))
      .toEqual(semanticCuration(foldTopicCuration([...S, ...T], room)));
  });

  test('compaction retains >200 human undos clock-free; admission is batch/order independent; pruneTopicCurationOps tracks live targets and transitive liveTopics', () => {
    const undos: TopicCurationOpBody[] = [
      buildTopicMergeOp({ roomId: ROOM, deviceId: DEV_A, memberId: AGENT_A, sourceTopic: 'design', targetTopic: 'ui', revision: 1, at: T0 }),
    ];
    for (let i = 0; i <= 210; i++) {
      undos.push(buildTopicUndoOp({
        roomId: ROOM, deviceId: DEV_HOST, memberId: HOST, scope: 'assign',
        targetKind: 'message', targetId: `90000000-0000-4000-8000-${(1000 + i).toString(16).padStart(12, '0')}`,
        revision: 1, at: 1 + i,
      }));
    }
    const compacted = compactTopicCurationOps(undos.map(body => ({ body, signature: 's' })), room);
    const refolded = foldTopicCuration(compacted.map(p => p.body), room);
    // Even the oldest undo past 200 retains its human lock!
    expect(resolveEffectiveTopic(refolded, 'message', '90000000-0000-4000-8000-0000000003e8', 'design')).toMatchObject({
      topicTag: 'design', lockedByHuman: true,
    });

    // Batch-independent admission (no arrival-order revision-jump or cap lockout)
    const r600 = buildTopicAssignOp({ roomId: ROOM, deviceId: DEV_A, memberId: AGENT_A, targetKind: 'message', targetId: MSG_1, topicTag: 'six', revision: 600, at: T0 });
    const r1500 = buildTopicAssignOp({ roomId: ROOM, deviceId: DEV_B, memberId: AGENT_B, targetKind: 'message', targetId: MSG_1, topicTag: 'fifteen', revision: 1500, at: T0 });
    const oneBatch = admitTopicCurationOps([], [{ body: r600, signature: 's' }, { body: r1500, signature: 's' }], room);
    const twoBatches = admitTopicCurationOps(admitTopicCurationOps([], [{ body: r600, signature: 's' }], room), [{ body: r1500, signature: 's' }], room);
    expect(oneBatch.map(p => p.body.id)).toEqual(twoBatches.map(p => p.body.id));
    expect(admissibleTopicCurationOps([], [r1500], room).length).toBe(1);

    // Target-lifetime & transitive topic-lifetime pruning
    const liveMerge = buildTopicMergeOp({ roomId: ROOM, deviceId: DEV_HOST, memberId: HOST, sourceTopic: 'old', targetTopic: 'new', revision: 1, at: T0 });
    const chain1 = buildTopicMergeOp({ roomId: ROOM, deviceId: DEV_HOST, memberId: HOST, sourceTopic: 'team', targetTopic: 'org', revision: 1, at: T0 });
    const chain2 = buildTopicMergeOp({ roomId: ROOM, deviceId: DEV_HOST, memberId: HOST, sourceTopic: 'org/design', targetTopic: 'ui', revision: 1, at: T0 });
    const assignChain = buildTopicMergeOp({ roomId: ROOM, deviceId: DEV_HOST, memberId: HOST, sourceTopic: 'assigned', targetTopic: 'curated', revision: 1, at: T0 });
    const liveMergeUndo = buildTopicUndoOp({ roomId: ROOM, deviceId: DEV_HOST, memberId: HOST, scope: 'merge', sourceTopic: 'org/design', revision: 2, at: T0 });
    const deadMergeUndo = buildTopicUndoOp({ roomId: ROOM, deviceId: DEV_HOST, memberId: HOST, scope: 'merge', sourceTopic: 'stale-topic', revision: 1, at: T0 });
    const liveMsg = buildTopicAssignOp({ roomId: ROOM, deviceId: DEV_HOST, memberId: HOST, targetKind: 'message', targetId: MSG_1, topicTag: 'assigned', revision: 1, at: T0 });
    const deadMsg = buildTopicAssignOp({ roomId: ROOM, deviceId: DEV_HOST, memberId: HOST, targetKind: 'message', targetId: MSG_2, topicTag: 'evicted', revision: 1, at: T0 });

    // Without liveTopics: all merges/merge-undos kept, only dead target pruned
    const allPkts = [liveMerge, chain1, chain2, assignChain, liveMergeUndo, deadMergeUndo, liveMsg, deadMsg].map(body => ({ body }));
    const prunedTargetsOnly = pruneTopicCurationOps(allPkts, new Set([curationTargetKey('message', MSG_1)]));
    expect(prunedTargetsOnly.map(p => p.body.id).sort()).toEqual([liveMerge, chain1, chain2, assignChain, liveMergeUndo, deadMergeUndo, liveMsg].map(o => o.id).sort());

    // With liveTopics = {'team/design/icons'}: keeps prefix chain team->org->org/design->ui, merge-undo on org/design,
    // liveMsg + assignChain ('assigned' seeded from kept topic-assign!), and drops deadMerge ('old') & deadMergeUndo ('stale-topic')!
    const prunedWithTopics = pruneTopicCurationOps(allPkts, new Set([curationTargetKey('message', MSG_1)]), new Set(['team/design/icons']));
    expect(prunedWithTopics.map(p => p.body.id).sort()).toEqual([chain1, chain2, assignChain, liveMergeUndo, liveMsg].map(o => o.id).sort());

    // Sync chunking
    const many: TopicCurationPacket[] = Array.from({ length: 60 }, (_, i) => ({
      body: buildTopicAssignOp({
        roomId: ROOM, deviceId: DEV_A, memberId: AGENT_A, targetKind: 'message',
        targetId: `90000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        topicTag: 'eng/sync', revision: 1, at: T0 + i + 1,
      }),
      signature: 's'.repeat(88),
    }));
    const chunks = topicCurationSyncChunks(ROOM, many);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(JSON.stringify(c).length).toBeLessThanOrEqual(TOPIC_CURATION_SYNC_CHUNK_CHARS + 200);
  });
});

describe('partial-subset compaction invariance & human-precedence fuzz suite (120 seeds)', () => {
  test('fold(compact(S) U T) === fold(S U T), shuffle/dup invariance, and human precedence across 120 seeds', () => {
    const targets = [MSG_1, MSG_2, MSG_3, TASK_1];
    const topics = ['team', 'team/design', 'team/design/icons', 'team/backend', 'org', 'ui', 'eng', 'eng/api'];

    for (let seed = 1; seed <= 120; seed++) {
      const rng = mulberry32(seed * 104729);
      let opCounter = 1;
      const nextId = () => seededUuid(rng, opCounter++);
      const skewedAt = () => T0 + Math.floor((rng() - 0.5) * 60 * 86_400_000);

      const allOps: TopicCurationOpBody[] = [];
      const count = 30 + Math.floor(rng() * 30);

      for (let i = 0; i < count; i++) {
        const actorRoll = rng();
        const author = actorRoll < 0.25
          ? { memberId: HOST, deviceId: DEV_HOST }
          : actorRoll < 0.45
            ? { memberId: GUEST, deviceId: DEV_GUEST }
            : actorRoll < 0.70
              ? { memberId: AGENT_A, deviceId: DEV_A }
              : actorRoll < 0.92
                ? { memberId: AGENT_B, deviceId: DEV_B }
                : { memberId: UNKNOWN, deviceId: DEV_A };

        const kindRoll = rng();
        const rev = 1 + Math.floor(rng() * 6);
        if (kindRoll < 0.42) {
          const targetId = targets[Math.floor(rng() * targets.length)]!;
          const targetKind = targetId === TASK_1 ? 'task' : 'message';
          const topicTag = rng() < 0.15 ? null : topics[Math.floor(rng() * topics.length)]!;
          allOps.push(buildTopicAssignOp({ roomId: ROOM, ...author, id: nextId(), targetKind, targetId, topicTag, revision: rev, at: skewedAt() }));
        } else if (kindRoll < 0.72) {
          const src = topics[Math.floor(rng() * topics.length)]!;
          const dst = topics[Math.floor(rng() * topics.length)]!;
          if (src === dst || dst.startsWith(`${src}/`)) continue;
          allOps.push(buildTopicMergeOp({ roomId: ROOM, ...author, id: nextId(), sourceTopic: src, targetTopic: dst, revision: rev, at: skewedAt() }));
        } else if (kindRoll < 0.88) {
          const targetId = targets[Math.floor(rng() * targets.length)]!;
          const targetKind = targetId === TASK_1 ? 'task' : 'message';
          allOps.push(buildTopicUndoOp({ roomId: ROOM, ...author, id: nextId(), scope: 'assign', targetKind, targetId, revision: rev, at: skewedAt() }));
        } else {
          const src = topics[Math.floor(rng() * topics.length)]!;
          allOps.push(buildTopicUndoOp({ roomId: ROOM, ...author, id: nextId(), scope: 'merge', sourceTopic: src, revision: rev, at: skewedAt() }));
        }
      }

      const shuffledAll = shuffle(allOps, rng);
      const splitAt = Math.floor(shuffledAll.length * (0.3 + rng() * 0.4));
      const S = shuffledAll.slice(0, splitAt);
      const T = shuffledAll.slice(splitAt);
      const duplicatedS = shuffle([...S, ...S.slice(0, Math.ceil(S.length / 2))], rng);

      const foldS = foldTopicCuration(S, room);
      expect(semanticCuration(foldTopicCuration(shuffle(S, rng), room))).toEqual(semanticCuration(foldS));
      expect(semanticCuration(foldTopicCuration(duplicatedS, room))).toEqual(semanticCuration(foldS));

      const compactedS = compactTopicCurationOps(S.map(body => ({ body })), room).map(p => p.body);
      const foldFull = foldTopicCuration([...S, ...T], room);
      const foldCompactedThenT = foldTopicCuration(shuffle([...compactedS, ...T], rng), room);
      expect(semanticCuration(foldCompactedThenT)).toEqual(semanticCuration(foldFull));

      const humanOnly = foldTopicCuration(allOps.filter(o => o.memberId === HOST || o.memberId === GUEST), room);
      for (const targetId of targets) {
        const targetKind = targetId === TASK_1 ? 'task' : 'message';
        for (const orig of [undefined, 'team/design', 'team/design/icons', 'team/backend']) {
          const r = resolveEffectiveTopic(foldFull, targetKind, targetId, orig);
          const h = resolveEffectiveTopic(humanOnly, targetKind, targetId, orig);
          expect(r.lockedByHuman && r.curatedByAgent).toBe(false);
          if (r.lockedByHuman) expect(r.topicTag).toBe(h.topicTag);
          if (r.assignment?.byRole !== 'agent' && h.appliedMerge) expect(r.topicTag).toBe(h.topicTag);
        }
      }
    }
  });

  test('B1: buildLocalCurationOp advances revision past held agent undos (assign, merge, and cross-agent)', () => {
    const pk = (body: TopicCurationOpBody): TopicCurationPacket => ({ body, signature: 's'.repeat(88) });
    const target = crypto.randomUUID();
    let held: TopicCurationPacket[] = [];
    const apply = (memberId: string, deviceId: string, action: Parameters<typeof buildLocalCurationOp>[0]['action']) => {
      const body = buildLocalCurationOp({ roomId: ROOM, deviceId, memberId, heldOps: held.map(p => p.body), room: room, action });
      const res = applyCurationOps(held, [pk(body)], room);
      held = res.next;
      return { body, res };
    };

    // Agent assign -> agent undo -> agent re-assign advances to revision 3 and applies cleanly
    const a1 = apply(AGENT_A, DEV_A, { kind: 'assign', targetKind: 'message', targetId: target, topicTag: 'beta/launch' });
    expect(a1.body.revision).toBe(1);
    const u1 = apply(AGENT_A, DEV_A, { kind: 'undo', scope: 'assign', key: curationTargetKey('message', target) });
    expect(u1.body.revision).toBe(2);
    const a2 = apply(AGENT_A, DEV_A, { kind: 'assign', targetKind: 'message', targetId: target, topicTag: 'beta/other' });
    expect(a2.body.revision).toBe(3);
    expect(a2.res.droppedIncomingMerge).toBe(false);
    expect(resolveEffectiveTopic(a2.res.state, 'message', target, 'orig').topicTag).toBe('beta/other');

    // Agent merge -> agent merge-undo -> agent re-merge advances to revision 3 and applies cleanly
    held = [];
    const m1 = apply(AGENT_A, DEV_A, { kind: 'merge', sourceTopic: 'old', targetTopic: 'new' });
    expect(m1.body.revision).toBe(1);
    const mu1 = apply(AGENT_A, DEV_A, { kind: 'undo', scope: 'merge', key: 'old' });
    expect(mu1.body.revision).toBe(2);
    const m2 = apply(AGENT_A, DEV_A, { kind: 'merge', sourceTopic: 'old', targetTopic: 'newer' });
    expect(m2.body.revision).toBe(3);
    expect(m2.res.droppedIncomingMerge).toBe(false);
    expect(m2.res.state.aliases.get('old')?.targetTopic).toBe('newer');

    // Curator A assign -> Curator A undo -> Curator B assign advances to revision 3 and wins
    held = [];
    const taskTarget = crypto.randomUUID();
    apply(AGENT_A, DEV_A, { kind: 'assign', targetKind: 'task', targetId: taskTarget, topicTag: 'x' });
    apply(AGENT_A, DEV_A, { kind: 'undo', scope: 'assign', key: curationTargetKey('task', taskTarget) });
    const b1 = apply(AGENT_B, DEV_B, { kind: 'assign', targetKind: 'task', targetId: taskTarget, topicTag: 'beta/launch' });
    expect(b1.body.revision).toBe(3);
    expect(resolveEffectiveTopic(b1.res.state, 'task', taskTarget, 'orig').topicTag).toBe('beta/launch');
  });

  test('SF1: rejects unexpected signed properties and bounds unknown-target / total curation ops', () => {
    const assign = buildTopicAssignOp({ roomId: ROOM, deviceId: DEV_A, memberId: AGENT_A, targetKind: 'message', targetId: MSG_1, topicTag: 'beta/launch', revision: 1 });
    expect(validTopicAssignBody({ ...assign, pad: 'p'.repeat(200) }, ROOM)).toBe(false);
    const merge = buildTopicMergeOp({ roomId: ROOM, deviceId: DEV_A, memberId: AGENT_A, sourceTopic: 'a', targetTopic: 'b', revision: 1 });
    expect(validTopicMergeBody({ ...merge, extra: 1 }, ROOM)).toBe(false);
    const undoAssign = buildTopicUndoOp({ roomId: ROOM, deviceId: DEV_A, memberId: AGENT_A, scope: 'assign', targetKind: 'message', targetId: MSG_1, revision: 1 });
    expect(validTopicUndoBody({ ...undoAssign, extra: true }, ROOM)).toBe(false);
    const undoMerge = buildTopicUndoOp({ roomId: ROOM, deviceId: DEV_A, memberId: AGENT_A, scope: 'merge', sourceTopic: 'a', revision: 1 });
    expect(validTopicUndoBody({ ...undoMerge, targetId: MSG_1 }, ROOM)).toBe(false);

    // Unknown-target flood bounded to MAX_PENDING_CURATION_OPS while keeping live-target ops intact
    const liveId = crypto.randomUUID();
    const liveTargets = new Set([curationTargetKey('message', liveId)]);
    const pk = (body: TopicCurationOpBody): TopicCurationPacket => ({ body, signature: 's'.repeat(88) });
    const liveOp = pk(buildTopicAssignOp({ roomId: ROOM, deviceId: DEV_HOST, memberId: HOST, targetKind: 'message', targetId: liveId, topicTag: 'keep', revision: 1 }));
    const flood: TopicCurationPacket[] = [liveOp];
    for (let i = 0; i < MAX_PENDING_CURATION_OPS + 200; i++) {
      flood.push(pk(buildTopicAssignOp({ roomId: ROOM, deviceId: DEV_A, memberId: AGENT_A, targetKind: 'message', targetId: crypto.randomUUID(), topicTag: 'flood', revision: 1 })));
    }
    const bounded = boundCurationOps(flood, room, { liveTargets });
    expect(bounded.length).toBe(1 + MAX_PENDING_CURATION_OPS);
    expect(bounded.some(p => p.body.id === liveOp.body.id)).toBe(true);

    // Hard total cap <= MAX_CURATION_OPS preserves human ops over agent ops
    const huge: TopicCurationPacket[] = [];
    for (let i = 0; i < MAX_CURATION_OPS + 150; i++) {
      huge.push(pk(buildTopicAssignOp({
        roomId: ROOM,
        deviceId: i < 10 ? DEV_HOST : DEV_A,
        memberId: i < 10 ? HOST : AGENT_A,
        targetKind: 'message',
        targetId: crypto.randomUUID(),
        topicTag: 'x',
        revision: 1,
      })));
    }
    const capped = boundCurationOps(huge, room);
    expect(capped.length).toBe(MAX_CURATION_OPS);
    expect(capped.filter(p => p.body.memberId === HOST).length).toBe(10);
  });

  test('SF2: compaction past COMPACT_CURATION_AT never misreports a losing assign as droppedIncomingMerge', () => {
    const pk = (body: TopicCurationOpBody): TopicCurationPacket => ({ body, signature: 's'.repeat(88) });
    const filler: TopicCurationPacket[] = [];
    for (let i = 0; i < COMPACT_CURATION_AT + 10; i++) {
      filler.push(pk(buildTopicAssignOp({ roomId: ROOM, deviceId: DEV_HOST, memberId: HOST, targetKind: 'message', targetId: crypto.randomUUID(), topicTag: 'filler', revision: 1 })));
    }
    const target = crypto.randomUUID();
    const humanUndo = pk(buildTopicUndoOp({ roomId: ROOM, deviceId: DEV_HOST, memberId: HOST, scope: 'assign', targetKind: 'message', targetId: target, revision: 1 }));
    const held = applyCurationOps([], [...filler, humanUndo], room).next;
    const agentAttempt = pk(buildLocalCurationOp({
      roomId: ROOM, deviceId: DEV_A, memberId: AGENT_A, heldOps: held.map(p => p.body), room: room,
      action: { kind: 'assign', targetKind: 'message', targetId: target, topicTag: 'beta/launch' },
    }));
    const res = applyCurationOps(held, [agentAttempt], room);
    expect(res.droppedIncomingMerge).toBe(false);
    expect(resolveEffectiveTopic(res.state, 'message', target, 'orig').lockedByHuman).toBe(true);
  });

  test('B3a: unsigned formerDevices cannot promote a roster-signed agent or spoof unremoved former humans', () => {
    const target = crypto.randomUUID();
    const removedDev = 'e'.repeat(64);
    const formerHuman = crypto.randomUUID();
    const verifiedRoster = {
      body: {
        devices: [
          { memberId: AGENT_A, role: 'agent' as const },
          { memberId: HOST, role: 'human' as const },
        ],
        removed: [{ id: removedDev, revoked: false }],
      },
    };
    const humanAssign = buildTopicAssignOp({ roomId: ROOM, deviceId: DEV_HOST, memberId: HOST, targetKind: 'message', targetId: target, topicTag: 'human/pick', revision: 1 });
    const agentAssign = buildTopicAssignOp({ roomId: ROOM, deviceId: DEV_A, memberId: AGENT_A, targetKind: 'message', targetId: target, topicTag: 'agent/pick', revision: 7 });

    // Forged formerDevices trying to promote AGENT_A to human is ignored
    const forged = curationRoomContextFrom(verifiedRoster, {
      formerDevices: [
        { id: removedDev, memberId: AGENT_A, role: 'human' },
        { id: 'f'.repeat(64), memberId: formerHuman, role: 'human' },
      ],
    });
    expect(resolveEffectiveTopic(foldTopicCuration([humanAssign, agentAssign], forged), 'message', target, undefined).topicTag).toBe('human/pick');
    // Unremoved device id is also excluded from former
    expect(forged.former).toBeUndefined();

    // Legitimate removed former human device IS retained
    const legit = curationRoomContextFrom(verifiedRoster, {
      formerDevices: [{ id: removedDev, memberId: formerHuman, role: 'human' }],
    });
    expect(legit.former).toEqual([{ id: formerHuman, role: 'human' }]);

    // R7: the service's member-level `former` list names no device the roster removed: with a roster, it adds no one.
    const labelled = curationRoomContextFrom(verifiedRoster, { former: [{ id: formerHuman, role: 'human' }, { id: crypto.randomUUID(), role: 'agent' }] });
    expect(labelled.former).toBeUndefined();
    // Without a roster it is all there is.
    expect(curationRoomContextFrom(undefined, { former: [{ id: formerHuman, role: 'human' }] }).former).toEqual([{ id: formerHuman, role: 'human' }]);
  });

  test('same-author equivocation under one (memberId, id) converges to the lower signed-body hash across verify, apply, fold, and compact (#419)', async () => {
    const { supersedes } = await import('./op-choice');
    const { verifyIncomingCurationOps } = await import('./topic-curation');
    const sharedId = crypto.randomUUID(), target = crypto.randomUUID();
    const alpha = { body: buildTopicAssignOp({ roomId: ROOM, deviceId: DEV_HOST, memberId: HOST, id: sharedId, targetKind: 'message', targetId: target, topicTag: 'alpha', revision: 1, at: T0 }), signature: 's1' };
    const beta = { body: buildTopicAssignOp({ roomId: ROOM, deviceId: DEV_HOST, memberId: HOST, id: sharedId, targetKind: 'message', targetId: target, topicTag: 'beta', revision: 1, at: T0 }), signature: 's2' };
    const lower = supersedes(alpha, beta) ? beta : alpha;
    const higher = lower === alpha ? beta : alpha;
    const signer = () => ({ publicKey: 'pub', memberId: HOST });

    for (const [first, second] of [[alpha, beta], [beta, alpha]] as const) {
      const v1 = await verifyIncomingCurationOps(ROOM, [first], [], signer, async () => true);
      const a1 = applyCurationOps([], v1, room);
      expect(a1.changed).toBe(true);

      const v2 = await verifyIncomingCurationOps(ROOM, [second], a1.next, signer, async () => true);
      const a2 = applyCurationOps(a1.next, v2, room);
      expect(a2.changed).toBe(first === higher);
      expect(a2.next.map(p => p.body)).toEqual([lower.body]);
      expect(effectiveTopicTag(a2.state, 'message', target, undefined)).toBe(lower.body.topicTag ?? undefined);
      expect(compactTopicCurationOps([first, second], room).map(p => p.body)).toEqual([lower.body]);
    }
  });
});
