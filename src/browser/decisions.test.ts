import { describe, expect, test } from 'bun:test';
import {
  castVote, decisionOpHash, decisionSummary, decisionTaskTitle, foldDecisions, isSteward, openDecision, reviseDecision,
  validDecisionBody, validVoteBody, voteOptionIds,
  type DecisionBody, type RoomMembers, type VoteBody,
} from './decisions';

describe('decisionTaskTitle (UX-6)', () => {
  test('keeps short question and outcome intact, stripping trailing question mark', () => {
    expect(decisionTaskTitle('Ship today?', 'Yes')).toBe('Ship today → Yes');
    expect(decisionTaskTitle('Pick database', 'Postgres')).toBe('Pick database → Postgres');
  });

  test('budgets space for the chosen outcome first so it is never truncated', () => {
    const longQuestion = 'Should we migrate our authentication session tokens from localStorage to httpOnly cookies across all client platforms and desktop builds?';
    const chosen = 'Yes, next sprint';
    const result = decisionTaskTitle(longQuestion, chosen, 120);
    expect(result.length).toBeLessThanOrEqual(120);
    expect(result.endsWith(`… → ${chosen}`)).toBe(true);
  });

  test('handles outcomes close to or at the 120-character limit without overflowing', () => {
    const maxChosen = 'x'.repeat(120);
    expect(decisionTaskTitle('Long question here?', maxChosen, 120)).toBe(maxChosen);
    const nearMax = 'y'.repeat(118);
    expect(decisionTaskTitle('Long question here?', nearMax, 120)).toBe(nearMax);
    const tight = 'z'.repeat(115);
    const tightResult = decisionTaskTitle('Long question here?', tight, 120);
    expect(tightResult.length).toBeLessThanOrEqual(120);
    expect(tightResult.endsWith(` → ${tight}`)).toBe(true);
  });
});

describe('decision revision and close integrity (COL-2, COL-3)', () => {
  const roomId = crypto.randomUUID(), deviceId = 'a'.repeat(64);
  const [alice, bob, sam, wren] = Array.from({ length: 4 }, () => crypto.randomUUID());
  const room: RoomMembers = {
    ownerId: alice,
    members: [
      { id: alice, role: 'human' },
      { id: bob, role: 'human' },
      { id: sam },
      { id: wren, role: 'agent', operatorId: alice },
    ],
  };
  const as = (memberId: string) => ({ roomId, deviceId, memberId });
  const fold = (ops: (DecisionBody | VoteBody)[]) => foldDecisions(ops, room);

  test('COL-2: reviseDecision refuses empty/blank addOption and no-op revisions instead of minting an empty revision op', () => {
    const open = openDecision({ ...as(alice), question: 'Deploy today?', options: ['Yes', 'No'] });
    const d = fold([open])[0];

    expect(() => reviseDecision(as(alice), d, { addOption: '' })).toThrow('label');
    expect(() => reviseDecision(as(alice), d, { addOption: '   ' })).toThrow('label');
    expect(() => reviseDecision(as(alice), d, {})).toThrow('Specify a change');
    expect(() => reviseDecision(as(alice), d, { close: false, withdraw: false })).toThrow('Specify a change');
    expect(() => reviseDecision(as(alice), d, { close: true, withdraw: true })).toThrow('not both');

    // Wire-level no-op revision (same options, terms, and open state) is also rejected by foldDecisions.
    const wireNoOp: DecisionBody = { ...open, id: crypto.randomUUID(), revision: 2 };
    expect(fold([open, wireNoOp])[0].revision).toBe(1);

    // Valid changes still work as expected.
    const added = reviseDecision(as(bob), d, { addOption: '  Tomorrow  ' });
    expect(added.options.at(-1)?.label).toBe('Tomorrow');
    expect(fold([open, added])[0].revision).toBe(2);
  });

  test('COL-3: close pins all held human votes and rejects forged counted: [] closes when human votes exist', () => {
    const open = openDecision({ ...as(wren), question: 'Pick a branch?', options: ['Main', 'Beta'] });
    const d0 = fold([open])[0];
    const aliceVote = castVote(as(alice), d0, 'o1', 'ready');
    const bobVote = castVote(as(bob), d0, 'o2', 'wait');
    const agentAdvice = castVote(as(wren), d0, 'o1', 'advice');
    const ops: (DecisionBody | VoteBody)[] = [open, aliceVote, bobVote, agentAdvice];
    const d = fold(ops)[0];

    // Closing pins every held human vote (never agents) and computes a consistent outcome even if tally was stale.
    const closed = reviseDecision(as(wren), { ...d, tally: { result: 'no-votes', optionIds: [], tally: { o1: 0, o2: 0 }, voters: 0, people: 3 } }, { close: true });
    // Votes cast in the same millisecond are listed by member (the same on every device).
    expect(closed.counted).toEqual([
      { vote: aliceVote.id, hash: decisionOpHash(aliceVote), memberId: alice, optionId: 'o1' },
      { vote: bobVote.id, hash: decisionOpHash(bobVote), memberId: bob, optionId: 'o2' },
    ].sort((x, y) => (aliceVote.at === bobVote.at ? (x.memberId < y.memberId ? -1 : 1) : 0)));
    expect(closed.outcome).toEqual({ result: 'draw', optionIds: ['o1', 'o2'], tally: { o1: 1, o2: 1 }, voters: 2, people: 3 });
    expect(validDecisionBody(closed, roomId)).toBe(true);
    expect(fold([...ops, closed])[0]).toMatchObject({ state: 'closed', verified: true, uncounted: 0, outcome: closed.outcome });

    // A forged close with counted: [] while human votes exist cannot silently drop held votes as uncounted or claim verified: true.
    const forgedEmptyClose: DecisionBody = {
      ...reviseDecision(as(wren), d0, { close: true }),
      at: 1, // Even with a backdated timestamp, clocks cannot bypass counted validation.
    };
    expect(forgedEmptyClose.counted).toEqual([]);
    const foldedForged = fold([...ops, forgedEmptyClose])[0];
    expect(foldedForged.state).toBe('open');
    expect(foldedForged.uncounted).toBe(0);
    expect(foldedForged.tally).toMatchObject({ result: 'draw', voters: 2 });

    // validDecisionBody rejects self-contradictory closed bodies (e.g. counted: [] claiming a decided outcome).
    expect(validDecisionBody({ ...forgedEmptyClose, outcome: { result: 'decided', optionIds: ['o1'], tally: { o1: 1, o2: 0 }, voters: 1, people: 3 } }, roomId)).toBe(false);

    // Genuine no-votes close (no human voted, or human took back their vote) still succeeds cleanly.
    expect(fold([open, agentAdvice, forgedEmptyClose])[0]).toMatchObject({ state: 'closed', verified: true, uncounted: 0, outcome: { result: 'no-votes' } });
    const retracted = castVote(as(alice), d0, null, '', 2);
    expect(fold([open, aliceVote, retracted, forgedEmptyClose])[0]).toMatchObject({ state: 'closed', verified: true, uncounted: 0, outcome: { result: 'no-votes' } });
  });
});

describe('multi-select decisions', () => {
  const roomId = crypto.randomUUID(), deviceId = 'b'.repeat(64);
  const [alice, bob, sam, wren] = Array.from({ length: 4 }, () => crypto.randomUUID());
  const room: RoomMembers = {
    ownerId: alice,
    members: [
      { id: alice, role: 'human' },
      { id: bob, role: 'human' },
      { id: sam },
      { id: wren, role: 'agent', operatorId: alice },
    ],
  };
  const as = (memberId: string) => ({ roomId, deviceId, memberId });
  const fold = (ops: (DecisionBody | VoteBody)[]) => foldDecisions(ops, room);

  test('creation: multiSelect is optional on choice and rejected on plan-review', () => {
    const single = openDecision({ ...as(alice), question: 'Single?', options: ['A', 'B'] });
    expect(single.multiSelect).toBeUndefined();
    expect(validDecisionBody(single, roomId)).toBe(true);

    const multi = openDecision({ ...as(alice), question: 'Topics?', options: ['Auth', 'Sync', 'UI'], multiSelect: true });
    expect(multi.multiSelect).toBe(true);
    expect(validDecisionBody(multi, roomId)).toBe(true);
    expect(fold([multi])[0].multiSelect).toBe(true);

    expect(() => openDecision({ ...as(alice), question: 'Plan?', mode: 'plan-review', multiSelect: true })).toThrow('one choice');
    const plan = openDecision({ ...as(alice), question: 'Plan?', mode: 'plan-review' });
    expect(validDecisionBody({ ...plan, multiSelect: true }, roomId)).toBe(false);

    // A revision cannot flip multiSelect on an open decision.
    const d0 = fold([single])[0];
    const flipped: DecisionBody = { ...reviseDecision(as(alice), d0, { addOption: 'C' }), multiSelect: true };
    expect(fold([single, flipped])[0].multiSelect).toBeUndefined();
  });

  test('voting: deduplicates optionIds, preserves backwards-compat optionId, updates, and abstains', () => {
    const open = openDecision({ ...as(alice), question: 'Which frameworks?', options: ['A', 'B', 'C'], multiSelect: true });
    const d0 = fold([open])[0];

    const v1 = castVote(as(alice), d0, ['o1', 'o2', 'o1'], 'both work');
    expect(v1.optionId).toBe('o1');
    expect(v1.optionIds).toEqual(['o1', 'o2']);
    expect(validVoteBody(v1, roomId)).toBe(true);

    // Malformed vote bodies are rejected.
    expect(validVoteBody({ ...v1, optionId: 'o2' }, roomId)).toBe(false);
    expect(validVoteBody({ ...v1, optionIds: ['o1', 'o1'] }, roomId)).toBe(false);
    expect(validVoteBody({ ...v1, optionId: null, optionIds: ['o1'] }, roomId)).toBe(false);
    expect(validVoteBody({ ...v1, optionId: 'o1', optionIds: [] }, roomId)).toBe(false);

    // Invalid option fails cleanly.
    expect(() => castVote(as(bob), d0, ['o1', 'nope'])).toThrow('not part of this decision');

    // 1 voter picking 2 options counts as 1 voter and increments both tallies.
    const d1 = fold([open, v1])[0];
    expect(d1.tally).toEqual({
      result: 'draw',
      optionIds: ['o1', 'o2'],
      tally: { o1: 1, o2: 1, o3: 0 },
      voters: 1,
      people: 3,
    });
    expect(d1.votes[0].optionIds).toEqual(['o1', 'o2']);
    expect(decisionSummary(d1)).toBe('1 of 3 people voted');

    // Vote update replaces earlier choices.
    const v1Updated = castVote(as(alice), d1, ['o2', 'o3'], 'changed mind', 2);
    const d2 = fold([open, v1, v1Updated])[0];
    expect(d2.tally).toEqual({
      result: 'draw',
      optionIds: ['o2', 'o3'],
      tally: { o1: 0, o2: 1, o3: 1 },
      voters: 1,
      people: 3,
    });

    // Abstaining via null or [] clears the voter's picks cleanly.
    const v1Abstain = castVote(as(alice), d2, null, '', 3);
    expect(v1Abstain.optionId).toBeNull();
    expect(v1Abstain.optionIds).toEqual([]);
    expect(validVoteBody(v1Abstain, roomId)).toBe(true);
    const d3 = fold([open, v1, v1Updated, v1Abstain])[0];
    expect(d3.tally).toEqual({
      result: 'no-votes',
      optionIds: [],
      tally: { o1: 0, o2: 0, o3: 0 },
      voters: 0,
      people: 3,
    });

    const v1AbstainArr = castVote(as(alice), d2, [], '', 4);
    expect(v1AbstainArr.optionId).toBeNull();
    expect(v1AbstainArr.optionIds).toEqual([]);
  });

  test('single-choice decisions reject multi-option votes in castVote and foldDecisions', () => {
    const single = openDecision({ ...as(alice), question: 'Pick one', options: ['A', 'B'] });
    const d0 = fold([single])[0];
    expect(() => castVote(as(bob), d0, ['o1', 'o2'])).toThrow('only allows one option');

    // Even if a peer sends a wire VoteBody with >1 optionIds for a single-choice decision, foldDecisions ignores it.
    const multiWire: VoteBody = {
      kind: 'vote', roomId, id: crypto.randomUUID(), deviceId, memberId: bob, at: Date.now(),
      createdBy: alice, decisionId: single.decisionId, revision: 1, optionId: 'o1', optionIds: ['o1', 'o2'], comment: '',
    };
    expect(validVoteBody(multiWire, roomId)).toBe(true);
    const folded = fold([single, multiWire])[0];
    expect(folded.votes).toEqual([]);
    expect(folded.tally.voters).toBe(0);
  });

  test('tallying, winner/draw, settled, honest close, agent advice, and legacy peer fallback', () => {
    const open = openDecision({ ...as(wren), question: 'Sprint goals?', options: ['A', 'B', 'C'], multiSelect: true, askAgents: true });
    const d0 = fold([open])[0];

    // Legacy peer (no optionIds) voting on a multiSelect decision still counts for its single optionId.
    const legacyAliceVote: VoteBody = {
      kind: 'vote', roomId, id: crypto.randomUUID(), deviceId, memberId: alice, at: Date.now(),
      createdBy: wren, decisionId: open.decisionId, revision: 1, optionId: 'o1', comment: '',
    };
    const bobVote = castVote(as(bob), d0, ['o1', 'o2', 'o3'], 'all three');
    const agentAdvice = castVote(as(wren), d0, ['o2', 'o3'], 'recommend 2 & 3');

    // Before Sam votes: o1=2, o2=1, o3=1, voters=2, people=3, remaining=1.
    // first - second = 1 === remaining -> not settled yet (Sam could vote o2 to tie).
    const d1 = fold([open, legacyAliceVote, bobVote, agentAdvice])[0];
    expect(d1.tally).toEqual({
      result: 'decided',
      optionIds: ['o1'],
      tally: { o1: 2, o2: 1, o3: 1 },
      voters: 2,
      people: 3,
    });
    expect(d1.settled).toBe(false);
    expect(voteOptionIds(d1.votes.find(v => v.memberId === alice)!)).toEqual(['o1']);
    expect(voteOptionIds(d1.votes.find(v => v.memberId === bob)!)).toEqual(['o1', 'o2', 'o3']);
    expect(voteOptionIds(d1.votes.find(v => v.memberId === wren)!)).toEqual(['o2', 'o3']);

    // Sam votes ['o2'] -> o1=2, o2=2, o3=1, voters=3, remaining=0 -> settled draw!
    const samVote = castVote(as(sam), d1, ['o2']);
    const d2 = fold([open, legacyAliceVote, bobVote, agentAdvice, samVote])[0];
    expect(d2.settled).toBe(true);
    expect(d2.tally).toEqual({
      result: 'draw',
      optionIds: ['o1', 'o2'],
      tally: { o1: 2, o2: 2, o3: 1 },
      voters: 3,
      people: 3,
    });

    const closedDraw = reviseDecision(as(wren), d2, { close: true });
    expect(validDecisionBody(closedDraw, roomId)).toBe(true);
    const foldedDraw = fold([open, legacyAliceVote, bobVote, agentAdvice, samVote, closedDraw])[0];
    expect(foldedDraw.state).toBe('closed');
    expect(foldedDraw.verified).toBe(true);
    expect(decisionSummary(foldedDraw)).toBe('Draw: A, B');

    // Now test Sam voting ['o1', 'o3'] -> o1=3, o2=1, o3=2 -> sole winner o1!
    const samVoteWin = castVote(as(sam), d1, ['o1', 'o3'], '', 2);
    const dWin = fold([open, legacyAliceVote, bobVote, samVoteWin])[0];
    expect(dWin.tally).toEqual({
      result: 'decided',
      optionIds: ['o1'],
      tally: { o1: 3, o2: 1, o3: 2 },
      voters: 3,
      people: 3,
    });
    const closedWin = reviseDecision(as(wren), dWin, { close: true });
    const foldedWin = fold([open, legacyAliceVote, bobVote, samVoteWin, closedWin])[0];
    expect(foldedWin.verified).toBe(true);
    expect(decisionSummary(foldedWin)).toBe('Decided: A');
  });
});

describe('isSteward', () => {
  const host = 'host', creator = 'bot', operator = 'op';
  const decision = { createdBy: creator };
  test('the creator, the host and a confirmed agent creator operator are stewards', () => {
    const members = [{ id: creator, role: 'agent' as const, operatorId: operator }];
    expect(isSteward(decision, creator, host, members)).toBe(true);
    expect(isSteward(decision, host, host, members)).toBe(true);
    expect(isSteward(decision, operator, host, members)).toBe(true);
    expect(isSteward(decision, 'someone', host, members)).toBe(false);
    expect(isSteward(decision, undefined, host, members)).toBe(false);
  });
  test('an operator only the service names (an unconfirmed agent) is not a steward', () => {
    expect(isSteward(decision, operator, host, [{ id: creator, role: 'agent', operatorId: operator, unconfirmed: true }])).toBe(false);
    expect(isSteward(decision, operator, host, [{ id: creator, role: 'human', operatorId: operator }])).toBe(false);
  });
});
