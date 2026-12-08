// Who may steward a decision (its opener, the opener's operator, the host) and whose vote counts as a person's come
// from the room's roster, never from the room service's `ownerId` or member roles: the fold is given the members as
// rosterMemberView gives them, on the browser (peers.ts prepareStatus) and on the bridge (browser-agent.ts members.json).
import { describe, expect, test } from 'bun:test';
import { castVote, foldDecisions, openDecision, reviseDecision, type DecisionBody, type VoteBody } from './decisions';
import { DEVICE_CAPABILITY_LEVEL, type SignedRoster } from './relay-crypto';
import { TrustedDevices, rosterMemberView } from './roster-trust';

const roomId = '00000000-0000-4000-8000-0000000000bb';
const A = '00000000-0000-4000-8000-00000000000a', B = '00000000-0000-4000-8000-00000000000b', E = '00000000-0000-4000-8000-00000000000e';
const dev = (m: string) => `d${m.slice(-1)}`.padEnd(64, '0');
const author = (m: string) => ({ roomId, deviceId: dev(m), memberId: m });
const entry = (m: string, cap = true) => ({ id: dev(m), sign: `k-${m}`, enc: 'e', encVersion: 1, encSig: 's', memberId: m, role: 'human' as const,
  ...(cap ? { cap: { level: DEVICE_CAPABILITY_LEVEL, at: 1, sig: 'c' } } : {}) });
/** A's device hosts; A, B and E are people. `cap` false: a roster from before capabilities (the upgrade wait). */
const roster = (cap = true) => ({ body: { host: dev(A), devices: [entry(A, cap), entry(B, cap), entry(E, cap)], removed: [] } }) as unknown as SignedRoster;
const names = (roles: Record<string, 'human' | 'agent'>) => [A, B, E].map(id => ({ id, name: id.slice(-1), role: roles[id] ?? 'human' as const }));

describe('the decision fold, given the members as the roster gives them, does not follow the room service', () => {
  test('the service names E the host: E withdrawing A’s decision changes nothing', () => {
    const opened = { ...openDecision({ ...author(A), question: 'Ship v2?', options: ['Yes', 'No'] }), at: 500 } as DecisionBody;
    const lie = { memberId: B, ownerId: E, members: names({}) };
    const view = rosterMemberView(lie, new TrustedDevices(roster()), dev(B));
    expect(view.ownerId).toBe(A);
    const d0 = foldDecisions([opened], { ownerId: view.ownerId, members: view.members! })[0]!;
    const withdraw = { ...reviseDecision(author(E), d0, { withdraw: true }), at: 600 } as DecisionBody;
    expect(foldDecisions([opened, withdraw], { ownerId: view.ownerId, members: view.members! })[0]!.state).toBe('open');
  });

  test('the service calls A an agent: A’s closed decision stays closed and A’s vote counts', () => {
    const honest = { ownerId: A, members: names({}) };
    const opened = { ...openDecision({ ...author(A), question: 'Ship v2?', options: ['Yes', 'No'] }), at: 500 } as DecisionBody;
    const d0 = foldDecisions([opened], honest)[0]!;
    const vA = { ...castVote(author(A), d0, 'o1'), at: 600 } as VoteBody;
    const vB = { ...castVote(author(B), d0, 'o2'), at: 610 } as VoteBody;
    const close = { ...reviseDecision(author(A), foldDecisions([opened, vA, vB], honest)[0]!, { close: true }), at: 700 } as DecisionBody;
    const log = [opened, vA, vB, close];
    const view = rosterMemberView({ memberId: B, ownerId: A, members: names({ [A]: 'agent' }) }, new TrustedDevices(roster()), dev(B));
    const seen = foldDecisions(log, { ownerId: view.ownerId, members: view.members! })[0]!;
    expect(seen.state).toBe('closed');
    expect(seen.votes.find(v => v.memberId === A)!.counts).toBe(true);
  });

  test('without a verified roster (none, or only one from before capabilities), the service’s record stands, as before rosters', () => {
    const lie = { memberId: B, ownerId: E, members: names({ [A]: 'agent' }) };
    expect(rosterMemberView(lie, new TrustedDevices(undefined), dev(B))).toEqual(lie);
  });
});
