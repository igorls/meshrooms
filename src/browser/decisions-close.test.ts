// Closing a decision: the close rule is main's (every pinned vote held here must match and be its member's latest vote
// here; a close with no pins cannot leave a held vote out), with a pinned vote found by its decision, member and id. A
// device keeps decision operations apart by signing device and id, so a vote id is not unique in the log: the fold
// must never take one member's vote, or a vote on another decision, for the one a close pinned.
import { describe, expect, test } from 'bun:test';
import { castVote, compactDecisions, decisionOpHash, decisionWakes, foldDecisions, openDecision, reviseDecision, tallyVotes, type Counted, type DecisionBody, type RoomMembers, type VoteBody } from './decisions';

const roomId = crypto.randomUUID();
const [A, B, E, F] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
const dev = (m: string) => m.replace(/-/g, '').slice(0, 8).padEnd(64, '0');
const author = (m: string, deviceId = dev(m)) => ({ roomId, deviceId, memberId: m });
const members: RoomMembers = { ownerId: A, members: [A, B, E, F].map(id => ({ id, role: 'human' as const })) };
type Op = DecisionBody | VoteBody;
const fold = (ops: Op[], room = members) => foldDecisions(ops, room)[0]!;
const ship = (ops: Op[], room = members) => foldDecisions(ops, room).find(d => d.question === 'Ship v2?')!;
const at = <T extends Op>(op: T, time: number): T => ({ ...op, at: time });
const B2 = 'b2'.padEnd(64, '0'); // B's second device
/** Every order of `ops`, for small sets. */
const orders = <T,>(ops: T[]): T[][] => ops.length <= 1 ? [ops] : ops.flatMap((op, i) => orders([...ops.slice(0, i), ...ops.slice(i + 1)]).map(rest => [op, ...rest]));

/** A decides with B and E; A's close counts all three. */
function closedByA() {
  const opened = at(openDecision({ ...author(A), question: 'Ship v2?', options: ['Yes', 'No'] }), 500);
  const d0 = fold([opened]);
  const vA = at(castVote(author(A), d0, 'o1'), 600), vB = at(castVote(author(B), d0, 'o1'), 610), vE = at(castVote(author(E), d0, 'o1'), 615);
  const close = at(reviseDecision(author(A), fold([opened, vA, vB, vE]), { close: true }), 700);
  return { opened, d0, vA, vB, vE, close, log: [opened, vA, vB, vE, close] as Op[] };
}
/** A's close as it signs it, counting `counted` (made up or not), its outcome what those give. */
function closeCounting(d: ReturnType<typeof fold>, counted: Counted[], time: number, people = 4): DecisionBody {
  const outcome = tallyVotes(d.options, counted.map(c => ({ op: c.vote, memberId: c.memberId, optionId: c.optionId, comment: '', at: 0, counts: true })), people).tally;
  return { ...reviseDecision(author(A), d, { close: true }), id: crypto.randomUUID(), at: time, counted, outcome };
}

describe('a pinned vote is found by its decision, member and id', () => {
  test('B reusing the id of its counted vote on its own decision, from a second device, in every arrival order: A’s close stands and B’s vote counts on B’s decision', () => {
    const { vB, log } = closedByA();
    const mine = at(openDecision({ ...author(B), question: 'Lunch?', options: ['a', 'b'] }), 800);
    const reuse = at({ ...castVote(author(B, B2), fold([mine]), 'o2', '', 9), id: vB.id }, 810);
    for (const tail of orders([log.at(-1)!, mine, reuse, vB])) {
      const ops = [...log.filter(o => o !== vB && o !== log.at(-1)), ...tail];
      expect(ship(ops)).toMatchObject({ state: 'closed', verified: true, uncounted: 0 });
      expect(foldDecisions(ops, members).find(d => d.question === 'Lunch?')).toMatchObject({ state: 'open', tally: { tally: { o1: 0, o2: 1 } } });
      expect(ship(compactDecisions(ops.map(body => ({ body }))).map(p => p.body))).toMatchObject({ state: 'closed', verified: true });
    }
  });

  test('the same vote id on a decision with the same id by another creator stays apart', () => {
    const sharedId = crypto.randomUUID();
    const opened = at(openDecision({ ...author(A), decisionId: sharedId, question: 'Ship v2?', options: ['Yes', 'No'] }), 500);
    const d0 = fold([opened]);
    const vA = at(castVote(author(A), d0, 'o1'), 600), vB = at(castVote(author(B), d0, 'o1'), 610), vE = at(castVote(author(E), d0, 'o1'), 615);
    const close = at(reviseDecision(author(A), fold([opened, vA, vB, vE]), { close: true }), 700);
    const log: Op[] = [opened, vA, vB, vE, close];
    const twin = at(openDecision({ ...author(B), question: 'Twin?', options: ['a', 'b'], decisionId: sharedId }), 800);
    const reuse = at({ ...castVote(author(B, B2), fold([twin]), 'o1', '', 9), id: vB.id }, 810);
    for (const ops of orders([...log.slice(1), twin, reuse]).filter((_, i) => i % 7 === 0).map(o => [log[0]!, ...o])) {
      expect(ship(ops)).toMatchObject({ state: 'closed', verified: true, uncounted: 0 });
      expect(foldDecisions(ops, members).find(d => d.question === 'Twin?')).toMatchObject({ state: 'open', tally: { tally: { o1: 1, o2: 0 } } });
    }
  });

  test('another member’s vote carrying the id of a pinned vote is never taken for it', () => {
    const { vB, log } = closedByA();
    const lunch = at(openDecision({ ...author(E), question: 'Lunch?', options: ['a', 'b'] }), 800);
    const planted = at({ ...castVote(author(F), fold([lunch]), 'o2'), id: vB.id }, 810);
    for (const ops of [[...log, lunch, planted], [log[0]!, lunch, planted, ...log.slice(1)]]) expect(ship(ops)).toMatchObject({ state: 'closed', verified: true });
  });

  test('a close of one decision pinning a ballot held only under another is not checked there, as a pin not held is', () => {
    const opened = at(openDecision({ ...author(A), question: 'Ship v2?', options: ['Yes', 'No'] }), 500);
    const other = at(openDecision({ ...author(E), question: 'Hire?', options: ['Yes', 'No'] }), 505);
    const vA = at(castVote(author(A), fold([opened]), 'o2'), 600), elsewhere = at(castVote(author(B), fold([other]), 'o2'), 610);
    const close = closeCounting(fold([opened, vA]), [{ vote: vA.id, memberId: A, optionId: 'o2' }, { vote: elsewhere.id, memberId: B, optionId: 'o2' }], 700);
    const ops: Op[] = [opened, other, vA, elsewhere, close];
    expect(ship(ops)).toMatchObject({ state: 'closed', verified: false });
    expect(decisionWakes(ops, members, A, ops).resolved).toHaveLength(0);
    // B then votes on this decision: B has a vote here the close does not pin, and it is set aside.
    expect(ship([...ops, at(castVote(author(B), fold([opened]), 'o1'), 800)]).state).toBe('open');
  });

  test('one vote id signed by two devices of one member: the same vote on every device, as pin and as latest vote', () => {
    const { opened, d0, vA, vE } = closedByA();
    const yes = at(castVote(author(B), d0, 'o1'), 610), no = at({ ...yes, deviceId: B2, optionId: 'o2' }, 610);
    const kept = (decisionOpHash(yes) < decisionOpHash(no) ? yes : no);
    const close = at(reviseDecision(author(A), fold([opened, vA, vE, kept]), { close: true }), 700);
    const expected = JSON.stringify(fold([opened, vA, vE, yes, no, close]));
    for (const ops of orders([vA, vE, yes, no, close]).map(o => [opened, ...o])) expect(JSON.stringify(fold(ops))).toBe(expected);
    expect(fold([opened, vA, vE, yes, no, close])).toMatchObject({ state: 'closed', verified: true });
  });
});

describe('the close rule (as on main)', () => {
  test('a steward cannot count a voter under a vote id they never signed while the voter has a vote here, nor pin an earlier vote', () => {
    const opened = at(openDecision({ ...author(A), question: 'Ship v2?', options: ['Yes', 'No'] }), 500);
    const d0 = fold([opened]);
    const vA = at(castVote(author(A), d0, 'o2'), 600), vB = at(castVote(author(B), d0, 'o1'), 610), vE = at(castVote(author(E), d0, 'o1'), 620);
    const log: Op[] = [opened, vA, vB, vE];
    const forged = closeCounting(fold(log), [{ vote: vA.id, memberId: A, optionId: 'o2' }, { vote: crypto.randomUUID(), memberId: B, optionId: 'o2' }], 700);
    expect(fold([...log, forged]).state).toBe('open');
    // B changes to No; a close pinning B's earlier Yes is set aside.
    const vB2 = at(castVote(author(B), d0, 'o2', '', 2), 650);
    const stale = at(reviseDecision(author(A), fold(log), { close: true }), 700);
    expect(fold([...log, vB2, stale]).state).toBe('open');
    const honest = at(reviseDecision(author(A), fold([...log, vB2]), { close: true }), 710);
    expect(fold([...log, vB2, stale, honest])).toMatchObject({ state: 'closed', verified: true, outcome: { optionIds: ['o2'] } });
  });

  test('closes, late votes, a reused vote id and another member’s planted id fold the same in 25 orders, compacted or not', () => {
    const { opened, d0, vA, vB, vE, close } = closedByA();
    const mine = at(openDecision({ ...author(B), question: 'Lunch?', options: ['a', 'b'] }), 800);
    const reuse = at({ ...castVote(author(B, B2), fold([mine]), 'o2', '', 9), id: vB.id }, 810);
    const planted = at({ ...castVote(author(F), fold([mine]), 'o1'), id: vE.id }, 820);
    const late = at(castVote(author(F), d0, 'o2'), 900);
    const again = at(reviseDecision(author(A), fold([opened, vA, vB, vE, late]), { close: true }), 950);
    const ops: Op[] = [opened, vA, vB, vE, close, mine, reuse, planted, late, again];
    const expected = JSON.stringify(foldDecisions(ops, members));
    // Two competing sibling closes (`close` and `again`) contest the decision (reopening it) identically in every order.
    expect(ship(ops)).toMatchObject({ state: 'open', contested: true, verified: true });
    let seed = 23;
    for (let i = 0; i < 25; i++) {
      const shuffled = [...ops].sort(() => ((seed = (seed * 16807) % 2147483647) % 3) - 1);
      expect(JSON.stringify(foldDecisions(shuffled, members))).toBe(expected);
      expect(JSON.stringify(foldDecisions(compactDecisions(shuffled.map(body => ({ body }))).map(p => p.body), members))).toBe(expected);
    }
  });
});
