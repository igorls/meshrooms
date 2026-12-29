import { describe, expect, test } from 'bun:test';
import { stillAsks, DECISION_WINDOW_MS } from './attention';
import { SINGLE_VOTE_GRACE_MS, closingAt, deadlineOf, decisionRulesOf, isTied, nextDecisionRules, validDecisionRules, type DecisionRules } from './decision-rules';
import { castVote, due, foldDecisions, nextVoteRevision, openDecision, reviseDecision, type DecisionBody, type VoteBody } from './decisions';

const roomId = crypto.randomUUID(), deviceId = 'a'.repeat(64), HOUR = 3_600_000;
const people = Array.from({ length: 5 }, () => crypto.randomUUID());
const as = (memberId: string) => ({ roomId, deviceId, memberId });

/** A decision in a room of `size` people, its votes cast in order, as a device folds it under `rules`. */
function room(size: number, rules: DecisionRules | undefined, options: { closesAt?: number; multiSelect?: boolean } = {}) {
  const members = people.slice(0, size).map(id => ({ id, role: 'human' as const }));
  const ops: (DecisionBody | VoteBody)[] = [openDecision({ ...as(people[0]), question: 'Where?', options: ['A', 'B', 'C'], ...options })];
  const fold = (r = rules) => foldDecisions(ops, { ownerId: people[0], members, ...(r ? { rules: r } : {}) })[0];
  const vote = (person: number, ...picks: number[]) => {
    const d = fold(), ids = picks.map(i => d.options[i].id);
    ops.push(castVote(as(people[person]), d, options.multiSelect ? ids : ids[0], '', nextVoteRevision(ops, d, people[person])));
    return fold();
  };
  return { ops, fold, vote };
}

describe('votes needed to decide', () => {
  test('two votes for one option decide, before a majority of five does', () => {
    const r = room(5, { minVotes: 2 });
    const one = r.vote(1, 0);
    expect([one.votesNeeded, due(one, Date.now())]).toEqual([2, false]);
    const two = r.vote(2, 0);
    expect([two.settled, due(two, Date.now())]).toEqual([false, true]);
    expect(due(r.fold({}), Date.now())).toBe(false);
  });

  test('a tie waits: another vote or a changed one breaks it, and the deadline closes it as a draw', () => {
    const third = room(5, { minVotes: 2 });
    third.vote(1, 0);
    const tied = third.vote(2, 1);
    expect([isTied(tied), due(tied, Date.now() + 1000 * HOUR)]).toEqual([true, false]);
    const broken = third.vote(3, 1);
    expect([isTied(broken), due(broken, Date.now())]).toEqual([false, true]);

    const changed = room(5, { minVotes: 2 });
    changed.vote(1, 0); changed.vote(2, 1);
    expect(due(changed.vote(2, 0), Date.now())).toBe(true);

    const timed = room(5, { minVotes: 2, closeAfterHours: 24 });
    timed.vote(1, 0);
    const late = timed.vote(2, 1);
    expect(due(late, late.createdAt + 24 * HOUR - 1)).toBe(false);
    expect(due(late, late.createdAt + 24 * HOUR)).toBe(true);
    timed.ops.push(reviseDecision(as(people[0]), late, { close: true }));
    expect(timed.fold().outcome).toMatchObject({ result: 'draw', voters: 2 });
  });

  test('a tie with nobody left to vote closes at once', () => {
    const r = room(2, { minVotes: 2 });
    r.vote(0, 0);
    expect(due(r.vote(1, 1), Date.now())).toBe(true);
  });

  test('a single vote waits a few minutes before it decides, and taking it back stops it', () => {
    const r = room(3, { minVotes: 1 });
    const one = r.vote(1, 0), at = one.votes[0].at;
    expect([due(one, at + SINGLE_VOTE_GRACE_MS - 1), due(one, at + SINGLE_VOTE_GRACE_MS)]).toEqual([false, true]);
    expect(closingAt(one)).toBe(at + SINGLE_VOTE_GRACE_MS);
    r.ops.push(castVote(as(people[1]), one, null, '', 2));
    expect(due(r.fold(), at + SINGLE_VOTE_GRACE_MS)).toBe(false);
  });

  test('it is a minimum: a certain result waits for it, and it never asks for more people than there are', () => {
    const r = room(5, { minVotes: 4 });
    r.vote(0, 0); r.vote(1, 0);
    expect([r.vote(2, 0).settled, due(r.fold(), Date.now()), r.fold({}).settled]).toEqual([false, false, true]);
    expect(r.vote(3, 0).settled).toBe(true);
    const small = room(2, { minVotes: 10 });
    expect(small.fold().votesNeeded).toBe(2);
    small.vote(0, 0);
    expect(small.vote(1, 0).settled).toBe(true);
  });

  test('several choices: two people who picked the same two options are tied', () => {
    const r = room(5, { minVotes: 2 }, { multiSelect: true });
    r.vote(1, 0, 1);
    expect(isTied(r.vote(2, 0, 1))).toBe(true);
    expect(due(r.vote(3, 1), Date.now())).toBe(true);
  });

  test('a device that does not know the rules accepts the early close', () => {
    const r = room(5, { minVotes: 2 });
    r.vote(1, 0);
    r.ops.push(reviseDecision(as(people[0]), r.vote(2, 0), { close: true }));
    expect(r.fold({})).toMatchObject({ state: 'closed', verified: true, outcome: { result: 'decided', voters: 2, people: 5 } });
  });
});

describe('the room’s deadline', () => {
  test('counts from when the decision was asked, or from when the host turned it on if that was later', () => {
    const plain = room(3, { closeAfterHours: 24 }).fold();
    expect(deadlineOf(plain)).toBe(plain.createdAt + 24 * HOUR);
    const since = Date.now() + 10 * HOUR;
    expect(deadlineOf(room(3, { closeAfterHours: 24, since }).fold())).toBe(since + 24 * HOUR);
  });

  test('gives way to the asker’s, and stays out of what others sign', () => {
    const closesAt = Date.now() + 90 * HOUR;
    expect(deadlineOf(room(3, { closeAfterHours: 1 }, { closesAt }).fold())).toBe(closesAt);
    const r = room(3, { closeAfterHours: 24 });
    const added = reviseDecision(as(people[1]), r.fold(), { addOption: 'D' });
    expect(added.closesAt).toBeNull();
    r.ops.push(added);
    expect(r.fold().options.map(o => o.label)).toEqual(['A', 'B', 'C', 'D']);
  });

  test('an old decision asks for votes again until it passes', () => {
    const now = Date.now(), createdAt = now - 2 * DECISION_WINDOW_MS;
    expect(stillAsks({ closesAt: null, createdAt }, now)).toBe(false);
    expect(stillAsks({ closesAt: null, createdAt, roomClosesAt: now + HOUR }, now)).toBe(true);
    expect(stillAsks({ closesAt: null, createdAt, roomClosesAt: now - HOUR }, now)).toBe(false);
  });
});

describe('the setting', () => {
  test('keeps only what a host can choose', () => {
    expect(validDecisionRules({})).toBe(true);
    expect(validDecisionRules({ minVotes: 2, closeAfterHours: 24 })).toBe(true);
    for (const bad of [null, [], { minVotes: 0 }, { minVotes: 1.5 }, { minVotes: 11 }, { closeAfterHours: 0.001 }, { closeAfterHours: '24' }]) expect(validDecisionRules(bad)).toBe(false);
    expect(decisionRulesOf({ decisionRules: { minVotes: -1, closeAfterHours: 24, since: 'x' } })).toEqual({ closeAfterHours: 24 });
    expect(decisionRulesOf({ decisionRules: { minVotes: 99 } })).toBeUndefined();
    expect(decisionRulesOf(undefined)).toBeUndefined();
  });

  test('the deadline starts anew only when it changes', () => {
    const on = nextDecisionRules(undefined, { closeAfterHours: 24 }, 1000);
    expect(on).toEqual({ closeAfterHours: 24, since: 1000 });
    expect(nextDecisionRules(on, { closeAfterHours: 24, minVotes: 2 }, 2000)).toEqual({ minVotes: 2, closeAfterHours: 24, since: 1000 });
    expect(nextDecisionRules(on, { closeAfterHours: 1 }, 2000)).toEqual({ closeAfterHours: 1, since: 2000 });
    expect(nextDecisionRules(on, {}, 2000)).toBeUndefined();
  });
});
