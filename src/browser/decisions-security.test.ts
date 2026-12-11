// Security regression tests for Issue #421: hash-linked decision log.
// Proves all 8 bad-faith member attacks are rejected or surfaced as contested,
// caps & equivocations are arrival-order independent, missing pins resolve by hash,
// legacy UUID v1 decisions stay compatible, and invisible newcomers do not count in people.
import { describe, expect, test } from 'bun:test';
import {
  MAX_MEMBER_DECISION_OPS,
  admissible,
  capDecisionOps,
  castVote,
  compactDecisions,
  createDecisionId,
  decisionOpHash,
  foldDecisions,
  isHashLinkedDecisionId,
  missingPinnedVoteHashes,
  openDecision,
  resolveDecisionPins,
  reviseDecision,
  selectDecisionOps,
  tallyVotes,
  validDecisionBody,
  validDecisionPinRequest,
  type Counted,
  type DecisionBody,
  type RoomMembers,
  type VoteBody,
} from './decisions';

const roomId = crypto.randomUUID();
const [alice, bob, sam, eve] = Array.from({ length: 4 }, () => crypto.randomUUID());
const dev = (tag: string) => tag.padEnd(64, '0');
const as = (memberId: string, deviceId = dev(memberId.replace(/-/g, '').slice(0, 8))) => ({ roomId, deviceId, memberId });
const room: RoomMembers = {
  ownerId: alice,
  members: [
    { id: alice, role: 'human' },
    { id: bob, role: 'human' },
    { id: sam, role: 'human' },
    { id: eve, role: 'human' },
  ],
};
type Op = DecisionBody | VoteBody;
const fold = (ops: Op[], r = room) => foldDecisions(ops, r);

describe('Issue #421: hash-linked decision log security regressions', () => {
  test('Attack 1 & Pillar 5: a closer signing a competing sibling close contests (reopens) the decision instead of rewriting the outcome', () => {
    const open = openDecision({ ...as(alice), question: 'Ship v2?', options: ['Yes', 'No'] });
    expect(isHashLinkedDecisionId(open.decisionId)).toBe(true);
    const d0 = fold([open])[0]!;
    const vA: VoteBody = { ...castVote(as(alice), d0, 'o1'), visibility: 'members', audienceUntil: 1000 };
    const vB: VoteBody = { ...castVote(as(bob), d0, 'o1'), visibility: 'members', audienceUntil: 1000 };
    const vS = castVote(as(sam), d0, 'o2');

    // Honest close #1: Yes wins (2-1).
    const close1 = reviseDecision(as(alice), fold([open, vA, vB, vS])[0]!, { close: true });
    expect(close1.prev).toEqual([decisionOpHash(open)]);
    expect(fold([open, vA, vB, vS, close1])[0]).toMatchObject({
      state: 'closed',
      verified: true,
      outcome: { result: 'decided', optionIds: ['o1'] },
    });

    // Bad-faith closer signs a competing sibling close #2 at the same parent with a lower id pinning only Sam's o2 vote.
    const counted2: Counted[] = [{ vote: vS.id, hash: decisionOpHash(vS), memberId: sam, optionId: 'o2' }];
    const close2: DecisionBody = {
      ...close1,
      id: '00000000-0000-4000-8000-000000000000',
      counted: counted2,
      outcome: tallyVotes(open.options, [{ op: vS.id, memberId: sam, optionId: 'o2', comment: '', at: 0, counts: true }], 4).tally,
    };
    expect(validDecisionBody(close2, roomId)).toBe(true);

    // Neither close silently overwrites the other: 2 standing terminal heads make the decision CONTESTED (open again).
    const contested = fold([open, vA, vB, vS, close1, close2])[0]!;
    expect(contested).toMatchObject({ state: 'open', contested: true });
    expect(contested.outcome).toBeUndefined();
    expect(contested.headHashes).toEqual([decisionOpHash(close1), decisionOpHash(close2)].sort());

    // Arrival order does not matter.
    expect(fold([open, vA, vB, vS, close2, close1])[0]).toEqual(contested);

    // Extending only ONE contested head leaves the other head standing, so the decision stays contested.
    const partialResolve: DecisionBody = {
      ...reviseDecision(as(alice), contested, { close: true }),
      prev: [decisionOpHash(close1)],
    };
    expect(fold([open, vA, vB, vS, close1, close2, partialResolve])[0]).toMatchObject({ state: 'open', contested: true });

    // A resolving close extending ALL contested heads settles the decision cleanly.
    const resolved = reviseDecision(as(alice), contested, { close: true });
    expect(resolved.prev).toEqual(contested.headHashes);
    expect(resolved.revision).toBe(3);
    expect(fold([open, vA, vB, vS, close1, close2, resolved])[0]).toMatchObject({
      state: 'closed',
      verified: true,
      outcome: { result: 'decided', optionIds: ['o1'] },
    });
  });

  test('Attack 2 & Pillar 1: creator cannot rewrite a decision with a lower-id revision-1 body', () => {
    const open = openDecision({ ...as(alice), question: 'Ship v2?', options: ['Yes', 'No'] });
    const d0 = fold([open])[0]!;
    const vA: VoteBody = { ...castVote(as(alice), d0, 'o1'), visibility: 'members', audienceUntil: 1000 };
    const vB: VoteBody = { ...castVote(as(bob), d0, 'o1'), visibility: 'members', audienceUntil: 1000 };
    const close = reviseDecision(as(alice), fold([open, vA, vB])[0]!, { close: true });

    // Creator crafts a rewritten revision-1 body with lower id and swapped option labels under the same decisionId.
    const rewrite: DecisionBody = {
      ...open,
      id: '00000000-0000-4000-8000-000000000000',
      options: [
        { id: 'o1', label: 'No', addedBy: alice },
        { id: 'o2', label: 'Yes', addedBy: alice },
      ],
    };
    // Rejected at validation because decisionId is content-addressed to the original create body.
    expect(validDecisionBody(rewrite, roomId)).toBe(false);
    expect(createDecisionId(rewrite)).not.toBe(open.decisionId);

    // Even if passed directly into foldDecisions, the original closed decision is completely untouched.
    const folded = fold([open, rewrite, vA, vB, close]);
    expect(folded).toHaveLength(1);
    expect(folded[0]!.options.map(o => o.label)).toEqual(['Yes', 'No']);
    expect(folded[0]).toMatchObject({ state: 'closed', verified: true, outcome: { result: 'decided', optionIds: ['o1'] } });
  });

  test('Attack 3 & Pillar 2: a member who added an option cannot reopen a closed decision via a sibling addOption', () => {
    const open = openDecision({ ...as(alice), question: 'Database?', options: ['Postgres', 'SQLite'] });
    const addC = reviseDecision(as(bob), fold([open])[0]!, { addOption: 'DuckDB' });
    const d2 = fold([open, addC])[0]!;
    const vA = castVote(as(alice), d2, 'o1');
    const vB = castVote(as(bob), d2, 'o1');
    const close = reviseDecision(as(alice), fold([open, addC, vA, vB])[0]!, { close: true });
    expect(close.prev).toEqual([decisionOpHash(addC)]);

    // Bob signs a competing sibling revision 2 extending `open` with a lower id and a different option.
    const siblingAdd: DecisionBody = {
      ...reviseDecision(as(bob), fold([open])[0]!, { addOption: 'MySQL' }),
      id: '00000000-0000-4000-8000-000000000000',
    };
    expect(validDecisionBody(siblingAdd, roomId)).toBe(true);

    // The open sibling branch cannot reopen the closed decision in any arrival order.
    for (const ops of [
      [open, addC, vA, vB, close, siblingAdd],
      [open, siblingAdd, addC, vA, vB, close],
      [close, siblingAdd, vB, vA, addC, open],
    ]) {
      const d = fold(ops)[0]!;
      expect(d).toMatchObject({ state: 'closed', verified: true, revision: 3, outcome: { result: 'decided', optionIds: ['o1'] } });
      expect(d.options.map(o => o.label)).toEqual(['Postgres', 'SQLite', 'DuckDB']);
    }
  });

  test('Attack 4 & Pillar 2: a re-close extends the close it replaces so uncounted members cannot toggle between closes, and a re-close cannot drop counted voters or withdraw', () => {
    const open = openDecision({ ...as(alice), question: 'Release?', options: ['Now', 'Later'] });
    const d0 = fold([open])[0]!;
    const vA: VoteBody = { ...castVote(as(alice), d0, 'o1'), visibility: 'members', audienceUntil: 1000 };
    const vB: VoteBody = { ...castVote(as(bob), d0, 'o1'), visibility: 'members', audienceUntil: 1000 };
    const close1 = reviseDecision(as(alice), fold([open, vA, vB])[0]!, { close: true });

    // Sam's late vote arrives; Alice re-closes extending close1.
    const vS = castVote(as(sam), d0, 'o2');
    const close2 = reviseDecision(as(alice), fold([open, vA, vB, vS, close1])[0]!, { close: true });
    expect(close2.prev).toEqual([decisionOpHash(close1)]);
    expect(close2.revision).toBe(3);

    // close1 now has a successor (close2), so close2 is the sole terminal head.
    const baseOps: Op[] = [open, vA, vB, close1, vS, close2];
    expect(fold(baseOps)[0]).toMatchObject({ state: 'closed', verified: true, revision: 3, outcome: { voters: 3, optionIds: ['o1'] } });

    // Eve (not counted by either close) voting and withdrawing cannot toggle back to close1.
    const vE1 = castVote(as(eve), d0, 'o2', '', 1);
    const vE2 = castVote(as(eve), d0, null, '', 2);
    expect(fold([...baseOps, vE1])[0]).toMatchObject({ state: 'closed', revision: 3, outcome: { voters: 3, optionIds: ['o1'] } });
    expect(fold([...baseOps, vE1, vE2])[0]).toMatchObject({ state: 'closed', revision: 3, outcome: { voters: 3, optionIds: ['o1'] } });

    // Bad-faith re-close extending close2 that drops Alice and Bob (already counted) to flip outcome to o2 is REJECTED.
    const dropVotersClose: DecisionBody = {
      ...close2,
      id: crypto.randomUUID(),
      revision: 4,
      prev: [decisionOpHash(close2)],
      counted: [{ vote: vS.id, hash: decisionOpHash(vS), memberId: sam, optionId: 'o2' }],
      outcome: tallyVotes(open.options, [{ op: vS.id, memberId: sam, optionId: 'o2', comment: '', at: 0, counts: true }], 4).tally,
    };
    expect(fold([...baseOps, dropVotersClose])[0]).toMatchObject({ state: 'closed', revision: 3, outcome: { optionIds: ['o1'] } });

    // Steward cannot withdraw an already-closed decision.
    const withdrawClosed = reviseDecision(as(alice), fold(baseOps)[0]!, { withdraw: true });
    expect(fold([...baseOps, withdrawClosed])[0]).toMatchObject({ state: 'closed', revision: 3, outcome: { optionIds: ['o1'] } });
  });

  test('Attack 5 & Pillar 3: a closer cannot count one person twice or pin a vote without its signed body hash', () => {
    const open = openDecision({ ...as(alice), question: 'Lunch?', options: ['Pizza', 'Sushi'] });
    const d0 = fold([open])[0]!;
    const vA1 = castVote(as(alice), d0, 'o1', '', 1);
    const vA2 = castVote(as(alice), d0, 'o1', '', 2);
    const honest = reviseDecision(as(alice), fold([open, vA1, vA2])[0]!, { close: true });

    // Duplicate memberId in counted -> rejected by validDecisionBody.
    const doubleCounted: DecisionBody = {
      ...honest,
      id: crypto.randomUUID(),
      counted: [
        { vote: vA1.id, hash: decisionOpHash(vA1), memberId: alice, optionId: 'o1' },
        { vote: vA2.id, hash: decisionOpHash(vA2), memberId: alice, optionId: 'o1' },
      ],
      outcome: { result: 'decided', optionIds: ['o1'], tally: { o1: 2, o2: 0 }, voters: 2, people: 4 },
    };
    expect(validDecisionBody(doubleCounted, roomId)).toBe(false);

    // Missing `hash` on a hash-linked close -> rejected by validDecisionBody.
    const missingHash: DecisionBody = {
      ...honest,
      id: crypto.randomUUID(),
      counted: [{ vote: vA2.id, memberId: alice, optionId: 'o1' }],
    };
    expect(validDecisionBody(missingHash, roomId)).toBe(false);
  });

  test('Attack 6 & Pillar 4: two devices of one member signing the same revision and id converge deterministically by body hash', () => {
    const open = openDecision({ ...as(alice), question: 'Color?', options: ['Red', 'Blue'] });
    const d0 = fold([open])[0]!;
    const v1 = castVote(as(bob, dev('b0b1')), d0, 'o1', 'from laptop', 1);
    const v2: VoteBody = { ...v1, deviceId: dev('b0b2'), optionId: 'o2', comment: 'from phone' };
    const winner = decisionOpHash(v1) < decisionOpHash(v2) ? v1 : v2;

    const f1 = fold([open, v1, v2])[0]!;
    const f2 = fold([open, v2, v1])[0]!;
    expect(f1).toEqual(f2);
    expect(f1.votes[0]!.optionId).toBe(winner.optionId);
    expect(f1.votes[0]!.hash).toBe(decisionOpHash(winner));
  });

  test('Attack 7: equivocation under one (deviceId, id) resolves by lower body hash in both foldDecisions and selectDecisionOps', () => {
    const open = openDecision({ ...as(alice), question: 'Deploy?', options: ['Yes', 'No'] });
    const d0 = fold([open])[0]!;
    const bodyA = castVote(as(bob), d0, 'o1', 'yes', 1);
    const bodyB: VoteBody = { ...bodyA, optionId: 'o2', comment: 'no' };
    const [low, high] = decisionOpHash(bodyA) < decisionOpHash(bodyB) ? [bodyA, bodyB] : [bodyB, bodyA];

    // foldDecisions always picks `low` regardless of arrival order.
    expect(fold([open, high, low])[0]!.votes[0]!.hash).toBe(decisionOpHash(low));
    expect(fold([open, low, high])[0]!.votes[0]!.hash).toBe(decisionOpHash(low));

    // selectDecisionOps replaces `high` when `low` arrives later, and ignores `high` when `low` is already held.
    const pktOpen = { body: open, signature: 's' };
    const pktHigh = { body: high, signature: 's' };
    const pktLow = { body: low, signature: 's' };

    const afterHighThenLow = selectDecisionOps([pktOpen, pktHigh], [pktLow]);
    expect(afterHighThenLow.admitted).toEqual([pktLow]);
    expect(afterHighThenLow.next.some(p => decisionOpHash(p.body) === decisionOpHash(low))).toBe(true);
    expect(afterHighThenLow.next.some(p => decisionOpHash(p.body) === decisionOpHash(high))).toBe(false);

    const afterLowThenHigh = selectDecisionOps([pktOpen, pktLow], [pktHigh]);
    expect(afterLowThenHigh.admitted).toEqual([]);
    expect(afterLowThenHigh.next.some(p => decisionOpHash(p.body) === decisionOpHash(low))).toBe(true);
  });

  test('Attack 8 & Pillar 6: per-member cap is arrival-order independent, head-close pins are exempt, and missing pins resolve by hash', () => {
    const open = openDecision({ ...as(alice), question: 'Budget?', options: ['Approve', 'Cut'] });
    const d0 = fold([open])[0]!;
    const vA = castVote(as(alice), d0, 'o1', '', 1);
    const vB1 = castVote(as(bob), d0, 'o1', 'initial', 1);
    const close = reviseDecision(as(alice), fold([open, vA, vB1])[0]!, { close: true });

    // Bob floods MAX_MEMBER_DECISION_OPS + 50 newer votes (revisions 2..451).
    const flood = Array.from({ length: MAX_MEMBER_DECISION_OPS + 50 }, (_, i) =>
      castVote(as(bob), d0, 'o2', `spam-${i}`, i + 2),
    );
    const allPackets = [open, vA, vB1, close, ...flood].map(body => ({ body, signature: 's' }));
    const reversedPackets = [...allPackets].reverse();

    const cappedForward = capDecisionOps(allPackets);
    const cappedReverse = capDecisionOps(reversedPackets);

    // Exact same set of ops kept regardless of arrival order.
    const forwardHashes = cappedForward.map(p => decisionOpHash(p.body)).sort();
    const reverseHashes = cappedReverse.map(p => decisionOpHash(p.body)).sort();
    expect(forwardHashes).toEqual(reverseHashes);

    // Bob's pinned ballot vB1 (revision 1) is EXEMPT from Bob's per-member cap and survives the flood!
    expect(forwardHashes).toContain(decisionOpHash(vB1));
    // Bob's latest vote (revision 451) also survives.
    expect(forwardHashes).toContain(decisionOpHash(flood.at(-1)!));
    // Non-exempt Bob votes are capped at MAX_MEMBER_DECISION_OPS.
    const bobVotes = cappedForward.filter(p => p.body.kind === 'vote' && p.body.memberId === bob);
    expect(bobVotes.length).toBe(MAX_MEMBER_DECISION_OPS + 1); // 400 non-exempt + 1 exempt pinned vote

    // Missing pins detection & resolution by hash.
    const withoutBobPin: Op[] = [open, vA, close];
    const unverified = fold(withoutBobPin)[0]!;
    expect(unverified).toMatchObject({ state: 'closed', verified: false });
    expect(unverified.missingPins).toEqual([decisionOpHash(vB1)]);
    expect(missingPinnedVoteHashes(withoutBobPin, room)).toEqual([decisionOpHash(vB1)]);

    const pinReq = { kind: 'decision-pins' as const, roomId, hashes: unverified.missingPins! };
    expect(validDecisionPinRequest(pinReq, roomId)).toBe(true);
    const resolved = resolveDecisionPins(allPackets, pinReq.hashes);
    expect(resolved.map(p => decisionOpHash(p.body))).toEqual([decisionOpHash(vB1)]);
  });

  test('Backwards compatibility: legacy UUID v1 decisions without prev or Counted.hash still validate, fold, and compact', () => {
    const legacyId = crypto.randomUUID();
    const open = openDecision({ ...as(alice), decisionId: legacyId, question: 'Legacy Q?', options: ['A', 'B'] });
    expect(isHashLinkedDecisionId(open.decisionId)).toBe(false);
    expect(validDecisionBody(open, roomId)).toBe(true);

    const d0 = fold([open])[0]!;
    const vA: VoteBody = { ...castVote(as(alice), d0, 'o1'), visibility: 'members', audienceUntil: 1000 };
    const vB: VoteBody = { ...castVote(as(bob), d0, 'o1'), visibility: 'members', audienceUntil: 1000 };
    const close = reviseDecision(as(alice), fold([open, vA, vB])[0]!, { close: true });
    expect(close.prev).toBeUndefined();
    expect(close.counted?.every(c => c.hash === undefined)).toBe(true);
    expect(validDecisionBody(close, roomId)).toBe(true);

    const folded = fold([open, vA, vB, close])[0]!;
    expect(folded).toMatchObject({ state: 'closed', verified: true, outcome: { result: 'decided', optionIds: ['o1'] } });

    const compacted = compactDecisions([open, vA, vB, close].map(body => ({ body }))).map(p => p.body);
    expect(fold(compacted)[0]).toEqual(folded);
  });

  test('Issue #421 comment: with historyForNewcomers off, members who joined after a members-only decision audience do not count in people', () => {
    const open: DecisionBody = {
      ...openDecision({ ...as(alice), question: 'Before Eve joined?', options: ['Yes', 'No'] }),
      visibility: 'members',
      audienceUntil: 1000,
    };
    const restrictedRoom: RoomMembers = {
      ownerId: alice,
      historyForNewcomers: false,
      members: [
        { id: alice, role: 'human', joinedAt: 500 },
        { id: bob, role: 'human', joinedAt: 600 },
        { id: eve, role: 'human', joinedAt: 2000 }, // joined after audienceUntil (1000)
      ],
    };
    const d0 = fold([open], restrictedRoom)[0]!;
    // Only Alice and Bob can see the decision -> people = 2 (Eve is excluded).
    expect(d0.tally.people).toBe(2);
    const vA: VoteBody = { ...castVote(as(alice), d0, 'o1'), visibility: 'members', audienceUntil: 1000 };
    const vB: VoteBody = { ...castVote(as(bob), d0, 'o1'), visibility: 'members', audienceUntil: 1000 };
    // With 2 of 2 visible people voting Yes, the decision settles without waiting for Eve!
    expect(fold([open, vA, vB], restrictedRoom)[0]).toMatchObject({
      settled: true,
      tally: { people: 2, voters: 2, result: 'decided', optionIds: ['o1'] },
    });
  });
});
