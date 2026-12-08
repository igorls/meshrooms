import { describe, expect, test } from 'bun:test';
import { foldBoard, withinRevisionJump, type TaskBody, type TaskPacket } from './board';
import { castVote, foldDecisions, openDecision, reviseDecision, type DecisionBody, type DecisionPacket, type VoteBody } from './decisions';
import type { RoomStatus } from './protocol';
import type { ReactionPacket } from './reactions';
import type { SignedRoster } from './relay-crypto';
import type { RetractPacket } from './retractions';
import { boundaryFrom, historyForNewcomers, itemThreshold, lacksStart, stateAudience, stateChunks, stateFor, type HeldState } from './state-boundary';
import type { TopicCurationPacket } from './topic-curation';

/**
 * The newcomer boundary for room state (state-boundary.ts): what a serving device hands each member, decided from its
 * verified roster and the audience each author signed, whatever the room service or the requester says.
 */
const roomId = crypto.randomUUID();
const [A, B, N, G, X] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
// A and B were in the room early; N joined at 1000, G (an agent N runs) at 1100. X is a device of nobody's.
const joins: Record<string, number> = { [A]: 100, [B]: 200, [N]: 1000, [G]: 1100 };
const dev = (m: string) => `${m.slice(0, 8)}`.padEnd(64, '0');
const [dA, dB, dN, dG] = [dev(A), dev(B), dev(N), dev(G)];

function roster(extra: Partial<SignedRoster['body']> = {}, members = [A, B, N, G]): SignedRoster {
  return {
    body: {
      v: 1, room: roomId, version: 3, prev: '', at: 5000, host: dA,
      devices: members.map(m => ({ id: dev(m), sign: 'k', enc: 'e', encVersion: 1, encSig: 's', memberId: m, role: m === G ? 'agent' : 'human' })) as never,
      removed: [],
      memberJoins: members.map(m => ({ id: m, at: joins[m]! })),
      ...extra,
    },
    signature: 'sig',
  } as SignedRoster;
}
const status = (settings: Partial<NonNullable<RoomStatus['settings']>> = {}): RoomStatus => ({
  roomId, title: 'Boundary', epoch: 'e', hostOnline: true, deviceId: dA, memberId: A, ownerId: A,
  settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true, hostApprovesDevices: false, historyForNewcomers: false, ...settings },
  members: [A, B, N, G].map(id => ({ id, name: id.slice(0, 4), role: id === G ? 'agent' : 'human', joinedAt: joins[id]! })),
  devices: [A, B, N, G].map(m => ({ id: dev(m), publicKey: 'k', label: 'd', memberId: m })),
} as RoomStatus);

/** An audience as an author signs it against roster version 3: members-only by default, written when `until` was the newest join. */
const aud = (until: number, visibility: 'members' | 'room' = 'members') => ({ visibility, audienceUntil: until, audienceRoster: 3 });
const BEFORE = aud(200), AFTER = aud(1000), AFTER_AGENT = aud(1100);

const task = (taskId: string, revision: number, memberId: string, audience: object, at = 500): TaskPacket => ({
  body: { kind: 'task', roomId, id: crypto.randomUUID(), deviceId: dev(memberId), memberId, at, taskId, revision, title: `T${revision}`, notes: '', status: 'todo', assigneeId: null, ...audience } as TaskBody,
  signature: 's',
});
const message = (id: string, memberId: string, audience: object) => ({
  packet: { body: { kind: 'message', roomId, id, deviceId: dev(memberId), memberId, text: id, at: 500, seq: 1, ...audience }, signature: 's' },
  receivedAt: 500,
}) as unknown as HeldState['messages'][number];
const reaction = (messageId: string, memberId: string): ReactionPacket => ({
  body: { kind: 'reaction', roomId, id: crypto.randomUUID(), deviceId: dev(memberId), memberId, messageId, emoji: '👍', revision: 1, at: 1500, ...AFTER },
  signature: 's',
});
const retraction = (target: string, memberId: string): RetractPacket => ({
  body: { kind: 'retract', roomId, id: crypto.randomUUID(), deviceId: dev(memberId), memberId, at: 1500, target, targetDeviceId: dev(memberId), ...AFTER },
  signature: 's',
});
const held = (part: Partial<HeldState>): HeldState => ({ messages: [], tasks: [], decisions: [], reactions: [], retractions: [], curation: [], ...part });
/** What A's device serves `requester`. */
const serve = (h: HeldState, requester = dN, r: SignedRoster | null = roster(), s = status(), rosterRequired = false) =>
  stateFor(h, requester, s, A, r ?? undefined, { selfDeviceId: dA, ...(rosterRequired ? { rosterRequired } : {}) });

describe('the setting is the host-signed roster’s', () => {
  test('the room service turning history on changes nothing an author signs', () => {
    expect(historyForNewcomers(roster())).toBe(false);
    expect(historyForNewcomers(undefined)).toBe(false);
    expect(stateAudience(status({ historyForNewcomers: true }), roster()).visibility).toBe('members');
    expect(stateAudience({ ...status(), historyForNewcomers: true } as RoomStatus, undefined).visibility).toBe('members');
    expect(stateAudience(status(), roster({ historyForNewcomers: true })).visibility).toBe('room');
    // Members-only operations carry the roster's newest join time and version.
    expect(stateAudience(status(), roster())).toEqual({ visibility: 'members', audienceUntil: 1100, audienceRoster: 3 });
  });

  test('a member is under the boundary only by its own join time, with history off in its verified roster', () => {
    expect(boundaryFrom(roster(), N)).toBe(1000);
    // An agent has its own join time, not its operator's.
    expect(boundaryFrom(roster(), G)).toBe(1100);
    expect(boundaryFrom(roster({ historyForNewcomers: true }), N)).toBeUndefined();
    expect(boundaryFrom(undefined, N)).toBeUndefined();
    expect(boundaryFrom(roster(), crypto.randomUUID())).toBeUndefined();
  });
});

describe('who is served', () => {
  const h = held({ tasks: [task('t1', 1, A, BEFORE), task('t2', 1, A, AFTER), task('t3', 1, A, aud(200, 'room'))] });

  test('a newcomer gets the operations written since it joined and those signed for the room, nothing older', () => {
    expect(serve(h).tasks.map(p => p.body.taskId)).toEqual(['t2', 't3']);
    // A member that was there gets everything; so does the serving device's own member on another device.
    expect(serve(h, dB).tasks).toHaveLength(3);
    expect(serve(h, dA).tasks).toHaveLength(3);
  });

  test('the room service misreporting join times or members changes nothing: the roster decides', () => {
    const lying = status();
    lying.members = lying.members!.map(m => (m.id === N ? { ...m, joinedAt: 1 } : m));
    lying.devices = lying.devices!.map(d => (d.id === dN ? { ...d, memberId: B } : d));
    expect(serve(h, dN, roster(), lying).tasks.map(p => p.body.taskId)).toEqual(['t2', 't3']);
    // A device the roster does not list gets nothing, whatever the service lists it under.
    const planted = { ...status(), devices: [...status().devices!, { id: dev(X), publicKey: 'k', label: 'd', memberId: B }] } as RoomStatus;
    expect(serve(h, dev(X), roster(), planted)).toEqual({ tasks: [], decisions: [], reactions: [], retractions: [], curation: [] });
  });

  test('a serving device whose roster is stale (it does not list the newcomer yet) serves it nothing', () => {
    expect(serve(h, dN, roster({}, [A, B])).tasks).toEqual([]);
  });

  test('a room that has had a roster but holds none verified now (an anchor only, or its rosters lost) serves nothing, to anyone', () => {
    for (const requester of [dB, dN]) expect(serve(h, requester, null, status(), true)).toEqual({ tasks: [], decisions: [], reactions: [], retractions: [], curation: [] });
    // Without boundary data the author signs for members only, with no roster audience.
    expect(stateAudience(status(), undefined).visibility).toBe('members');
    expect(stateAudience(status(), undefined).audienceRoster).toBeUndefined();
  });
});

describe('tasks, one operation at a time', () => {
  test('a task edited after the newcomer joined reaches it from that edit on, its creator unknown', () => {
    const h = held({ tasks: [task('t', 1, A, BEFORE), task('t', 2, B, BEFORE), task('t', 1500, A, AFTER, 1500)] });
    const served = serve(h).tasks;
    expect(served.map(p => p.body.revision)).toEqual([1500]);
    // The newcomer's device takes it at revision 1,500 (it is under the boundary, the edit dated after it joined).
    expect(withinRevisionJump([], served, { boundaryFrom: boundaryFrom(roster(), N) })).toEqual(served);
    expect(withinRevisionJump([], served)).toEqual([]);
    const [shown] = foldBoard(served.map(p => p.body));
    expect(shown.createdBy).toBeUndefined();
    expect(shown.updatedBy).toBe(A);
    // Everyone else, holding the whole chain, knows the creator.
    expect(foldBoard(h.tasks.map(p => p.body))[0].createdBy).toBe(A);
  });

  test('a newcomer blindly overwriting a hidden task it learned the id of does not reveal the task’s earlier state', () => {
    const h = held({ tasks: [task('t', 1, A, BEFORE), task('t', 2, N, AFTER, 1500)] });
    expect(serve(h).tasks.map(p => [p.body.memberId, p.body.revision])).toEqual([[N, 2]]);
  });
});

describe('decisions, whole', () => {
  const author = (memberId: string) => ({ roomId, deviceId: dev(memberId), memberId });
  const pack = (body: DecisionBody | VoteBody): DecisionPacket => ({ body, signature: 's' });
  const members = { members: [A, B, N, G].map(id => ({ id, role: id === G ? 'agent' as const : 'human' as const })) } as Parameters<typeof foldDecisions>[1];
  const opened = { ...openDecision({ ...author(A), question: 'Ship it?', options: ['Yes', 'No'] }), at: 500, ...BEFORE };
  const decision = () => foldDecisions([opened], members)[0]!;
  const voteB = { ...castVote(author(B), decision(), 'o1', 'early comment'), at: 600, ...BEFORE };

  test('a decision from before the newcomer joined stays hidden until someone who could see it touches it after', () => {
    expect(serve(held({ decisions: [pack(opened), pack(voteB)] })).decisions).toEqual([]);
    // A's vote after N joined opens it whole: N sees the earlier vote and its comment too.
    const voteA = { ...castVote(author(A), decision(), 'o1'), at: 1500, ...AFTER };
    const served = serve(held({ decisions: [pack(opened), pack(voteB), pack(voteA)] })).decisions;
    expect(served.map(p => p.body.id).sort()).toEqual([opened.id, voteB.id, voteA.id].sort());
  });

  test('a vote signed blind by the newcomer, or by its agent, opens nothing', () => {
    const blind = { ...castVote(author(N), decision(), 'o2'), at: 1500, ...AFTER };
    const agentBlind = { ...castVote(author(G), decision(), 'o2'), at: 1600, ...AFTER_AGENT };
    expect(serve(held({ decisions: [pack(opened), pack(voteB), pack(blind), pack(agentBlind)] })).decisions).toEqual([]);
    expect(serve(held({ decisions: [pack(opened), pack(agentBlind)] }), dG).decisions).toEqual([]);
    // The threshold is computed from the operations alone, and fewer operations only lower it.
    const viewer = { roster: true, rosterRequired: false, joinOf: (id: string) => joins[id] };
    const all = [opened, voteB, blind, agentBlind];
    const creation = (b: DecisionBody | VoteBody) => b.kind === 'decision' && b.revision === 1;
    expect(itemThreshold(viewer, all, creation)).toEqual({ open: false, until: 200 });
    expect(itemThreshold(viewer, [...all].reverse(), creation)).toEqual({ open: false, until: 200 });
  });

  test('a close verifies on the newcomer’s device: it is handed the votes the close counted', () => {
    const voteA = { ...castVote(author(A), decision(), 'o1'), at: 1500, ...AFTER };
    const withVotes = foldDecisions([opened, voteB, voteA], members)[0]!;
    const close = { ...reviseDecision(author(A), withVotes, { close: true }), at: 1600, ...AFTER };
    const ops = [opened, voteB, voteA, close];
    const served = serve(held({ decisions: ops.map(pack) })).decisions.map(p => p.body);
    const there = foldDecisions(ops, members)[0]!, here = foldDecisions(served, members)[0]!;
    expect(here.state).toBe(there.state);
    expect(here.outcome).toEqual(there.outcome);
    expect(here.verified).toBe(there.verified);
  });

  test('a device holding a change to a decision but not its start asks for it', () => {
    const voteA = { ...castVote(author(A), decision(), 'o1'), at: 1500, ...AFTER };
    expect(lacksStart([pack(voteA)], voteA)).toBe(true);
    expect(lacksStart([pack(opened), pack(voteA)], voteA)).toBe(false);
  });
});

describe('reactions, deletions and topic curation follow their target', () => {
  const hidden = message('m-hidden', A, BEFORE), seen = message('m-seen', A, AFTER), open = message('m-room', A, aud(200, 'room'));
  const deleted = { ...message('m-deleted', A, BEFORE), retracted: { by: A, at: 1500 } } as unknown as HeldState['messages'][number];

  test('nothing about a message hidden from the newcomer reaches it: no reaction, deletion or topic assignment', () => {
    const curation = (targetId: string): TopicCurationPacket => ({
      body: { kind: 'topic-assign', roomId, id: crypto.randomUUID(), deviceId: dA, memberId: A, at: 1500, targetKind: 'message', targetId, topicTag: 'ops', ...AFTER },
      signature: 's',
    } as unknown as TopicCurationPacket);
    const h = held({
      messages: [hidden, seen, open, deleted],
      reactions: ['m-hidden', 'm-seen', 'm-room', 'm-deleted'].map(id => reaction(id, B)),
      retractions: [retraction('m-deleted', A), retraction('m-seen', A)],
      curation: ['m-hidden', 'm-seen'].map(curation),
    });
    const served = serve(h);
    expect(served.reactions.map(p => p.body.messageId)).toEqual(['m-seen', 'm-room']);
    expect(served.retractions.map(p => p.body.target)).toEqual(['m-seen']);
    expect(served.curation.map(p => (p.body as { targetId?: string }).targetId)).toEqual(['m-seen']);
    // A member who was there gets them all, the deletion of the message it could have included.
    const forB = serve(h, dB);
    expect(forB.reactions).toHaveLength(4);
    expect(forB.retractions).toHaveLength(2);
    // On the wire: only the envelopes, with only what is servable inside.
    const wire = JSON.stringify(stateChunks(roomId, h, dN, status(), A, roster(), { selfDeviceId: dA }));
    expect(wire).not.toContain('m-hidden');
    expect(wire).not.toContain('m-deleted');
  });

  test('topic merges go one operation at a time, as tasks', () => {
    const merge = (audience: object): TopicCurationPacket => ({
      body: { kind: 'topic-merge', roomId, id: crypto.randomUUID(), deviceId: dA, memberId: A, at: 1500, sourceTopic: 'a', targetTopic: 'b', ...audience },
      signature: 's',
    } as unknown as TopicCurationPacket);
    const h = held({ curation: [merge(BEFORE), merge(AFTER)] });
    expect(serve(h).curation).toHaveLength(1);
    expect(serve(h, dB).curation).toHaveLength(2);
  });
});
