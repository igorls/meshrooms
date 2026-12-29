import { describe, expect, test } from 'bun:test';
import { DecisionCloser, HOST_CLOSES_AFTER_MS, HOST_DEVICE_TURN_MS, type CloserView } from './decision-closer';
import { castVote, foldDecisions, nextVoteRevision, openDecision, reviseDecision, type DecisionBody, type VoteBody } from './decisions';

const roomId = crypto.randomUUID();
const [host, asker, other] = Array.from({ length: 3 }, () => crypto.randomUUID());
const H1 = '1'.repeat(64), H2 = '2'.repeat(64), A = 'a'.repeat(64), O = 'b'.repeat(64);
const devices = [{ id: H2, memberId: host }, { id: H1, memberId: host }, { id: A, memberId: asker }, { id: O, memberId: other }];
const as = (memberId: string, deviceId: string) => ({ roomId, deviceId, memberId });
const members = [host, asker, other].map(id => ({ id, role: 'human' as const }));
const view = (memberId: string, deviceId: string, reachable = [O]): CloserView => ({ memberId, deviceId, ownerId: host, devices, reachable });
const STEP = 5_000;

function asked() {
  const ops: (DecisionBody | VoteBody)[] = [openDecision({ ...as(asker, A), question: 'Where?', options: ['A', 'B'] })];
  const fold = () => foldDecisions(ops, { ownerId: host, members });
  const vote = (memberId: string, deviceId: string, option: string) =>
    ops.push(castVote(as(memberId, deviceId), fold()[0], option, '', nextVoteRevision(ops, fold()[0], memberId)));
  return { ops, fold, vote };
}
/** A decision two of three people settled, so it is due. */
function settled() {
  const r = asked();
  r.vote(host, H1, 'o1'); r.vote(other, O, 'o1');
  return r;
}
/** When `closer` first takes something, passing every 5 seconds from 0; undefined when it never does before `until`. */
function firstTake(closer: DecisionCloser, fold: () => ReturnType<typeof foldDecisions>, v: CloserView, until = 300_000, from = 0) {
  for (let now = from; now <= until; now += STEP) if (closer.take(fold(), v, now).length) return now;
  return undefined;
}

describe('who closes a decision that is due', () => {
  test('its asker’s device, at once', () => {
    expect(firstTake(new DecisionCloser(), settled().fold, view(asker, A))).toBe(0);
  });
  test('the host’s devices one after another, when the asker’s hasn’t', () => {
    expect(firstTake(new DecisionCloser(), settled().fold, view(host, H1))).toBe(HOST_CLOSES_AFTER_MS);
    expect(firstTake(new DecisionCloser(), settled().fold, view(host, H2))).toBe(HOST_CLOSES_AFTER_MS + HOST_DEVICE_TURN_MS);
  });
  test('nobody else, and nobody before it is due', () => {
    expect(firstTake(new DecisionCloser(), settled().fold, view(other, O, [H1]))).toBeUndefined();
    const r = asked(); r.vote(other, O, 'o1');
    expect(firstTake(new DecisionCloser(), r.fold, view(host, H1))).toBeUndefined();
  });
});

describe('the host’s device starts its wait again', () => {
  test('when a vote changes', () => {
    const r = settled(), closer = new DecisionCloser();
    for (let now = 0; now < 50_000; now += STEP) expect(closer.take(r.fold(), view(host, H1), now)).toEqual([]);
    r.vote(asker, A, 'o2');
    expect(firstTake(closer, r.fold, view(host, H1), 300_000, 50_000)).toBe(50_000 + HOST_CLOSES_AFTER_MS);
  });
  test('when it reaches nobody else: its own other device doesn’t count', () => {
    const r = settled(), closer = new DecisionCloser();
    expect(firstTake(closer, r.fold, view(host, H1, [H2]))).toBeUndefined();
    expect(firstTake(closer, r.fold, view(host, H1), 600_000, 305_000)).toBe(305_000 + HOST_CLOSES_AFTER_MS);
  });
  test('after the computer slept', () => {
    const r = settled(), closer = new DecisionCloser(), woke = 8 * 3_600_000;
    closer.take(r.fold(), view(host, H1), 0);
    expect(firstTake(closer, r.fold, view(host, H1), woke + 300_000, woke)).toBe(woke + HOST_CLOSES_AFTER_MS);
  });
});

test('the host’s close stands everywhere, and the asker’s device leaves it alone when it is back', () => {
  const r = settled(), closer = new DecisionCloser();
  firstTake(closer, r.fold, view(host, H1));
  r.ops.push(reviseDecision(as(host, H1), r.fold()[0], { close: true }));
  expect(r.fold()[0]).toMatchObject({ state: 'closed', verified: true, outcome: { result: 'decided', optionIds: ['o1'] } });
  expect(new DecisionCloser().take(r.fold(), view(asker, A), 0)).toEqual([]);
});

test('closes that crossed settle on the asker’s next pass, and the host’s device stays out of it', () => {
  const r = settled(), before = r.fold()[0];
  r.ops.push(reviseDecision(as(host, H1), before, { close: true }), reviseDecision(as(asker, A), before, { close: true }));
  expect(r.fold()[0]).toMatchObject({ state: 'open', contested: true });
  expect(new DecisionCloser().take(r.fold(), view(host, H1), 0)).toEqual([]);
  const [again] = new DecisionCloser().take(r.fold(), view(asker, A), 0);
  r.ops.push(reviseDecision(as(asker, A), again, { close: true }));
  expect(r.fold()[0]).toMatchObject({ state: 'closed', outcome: { result: 'decided' } });
});
