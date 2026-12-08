import { describe, expect, test } from 'bun:test';
import { syncChunks, type TaskBody, type TaskPacket } from './board';
import { castVote, compactDecisions, decisionChunks, foldDecisions, openDecision, reviseDecision, type DecisionBody, type DecisionPacket, type VoteBody } from './decisions';
import { mayServeMessage } from './history-sync';
import { rosterServeRule } from './history-roster';
import type { RoomStatus } from './protocol';
import type { ReactionPacket } from './reactions';
import type { SignedRoster } from './relay-crypto';
import type { RetractPacket } from './retractions';
import { buildAuditTrail } from './audit-trail';
import {
  landsOn, MAX_HELD_BACK, receiveCuration, receiveDecisions, receiveTasks, receiveViewer, stateAudience, stateFor, type HeldState,
} from './state-boundary';
import type { TopicCurationPacket } from './topic-curation';

// A and B joined early, E at 300, N is the newcomer (joined at 1000); N2 is N's second device.
const roomId = crypto.randomUUID();
const [A, B, E, N] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
const joins: Record<string, number> = { [A]: 100, [B]: 200, [E]: 300, [N]: 1000 };
const dev = (m: string) => m.slice(0, 8).padEnd(64, '0');
const N2 = dev(N).replace(/0$/, '2');
const roster = (): SignedRoster => ({
  body: {
    v: 1, room: roomId, version: 3, prev: '', at: 5000, host: dev(A),
    devices: [...[A, B, E, N].map(m => ({ id: dev(m), memberId: m })), { id: N2, memberId: N }]
      .map(d => ({ ...d, sign: 'k', enc: 'e', encVersion: 1, encSig: 's', role: 'human' })) as never,
    removed: [], memberJoins: [A, B, E, N].map(m => ({ id: m, at: joins[m]! })),
  },
  signature: 'sig',
} as SignedRoster);
const status = (): RoomStatus => ({
  roomId, title: 'r', epoch: 'e', hostOnline: true, deviceId: dev(A), memberId: A, ownerId: A,
  members: [A, B, E, N].map(id => ({ id, name: id.slice(0, 4), role: 'human', joinedAt: joins[id]! })),
  devices: [...[A, B, E, N].map(m => ({ id: dev(m), publicKey: 'k', label: 'd', memberId: m })), { id: N2, publicKey: 'k', label: 'd', memberId: N }],
} as RoomStatus);
const aud = (until: number, visibility: 'members' | 'room' = 'members') => ({ visibility, audienceUntil: until, audienceRoster: 3 });
const BEFORE = aud(200), AFTER = aud(1000);
const held = (part: Partial<HeldState>): HeldState => ({ messages: [], tasks: [], decisions: [], reactions: [], retractions: [], curation: [], ...part });
const task = (taskId: string, revision: number, memberId: string, audience: object, at: number, title = `T${revision}`): TaskPacket => ({
  body: { kind: 'task', roomId, id: crypto.randomUUID(), deviceId: dev(memberId), memberId, at, taskId, revision, title, notes: '', status: revision > 1 ? 'done' : 'todo', assigneeId: null, ...audience } as TaskBody,
  signature: 's',
});
const message = (id: string, memberId: string, audience: object, at: number) => ({
  packet: { body: { kind: 'message', roomId, id, deviceId: dev(memberId), memberId, text: 'text ' + id, at, seq: 1, ...audience }, signature: 's' },
  receivedAt: at,
}) as unknown as HeldState['messages'][number];
const members = { members: [A, B, E, N].map(id => ({ id, role: 'human' as const })) } as Parameters<typeof foldDecisions>[1];
const pack = <T>(body: T) => ({ body, signature: 's' });
/** N's device receiving from `from`: the viewer `from` computes for it when serving (receiveViewer). */
const onN = (from: string) => receiveViewer(dev(N), from, status(), roster(), { selfDeviceId: dev(N) });
const servedToN = (h: HeldState) => stateFor(h, dev(N), status(), A, roster(), { selfDeviceId: dev(A) });

const decision = () => {
  const opened = { ...openDecision({ roomId, deviceId: dev(A), memberId: A, question: 'Fire the vendor?', options: ['Yes', 'No'] }), at: 500, ...BEFORE };
  const vote = { ...castVote({ roomId, deviceId: dev(B), memberId: B }, foldDecisions([opened], members)[0]!, 'o1', 'they leaked our roadmap'), at: 600, ...BEFORE };
  const touch = { ...castVote({ roomId, deviceId: dev(A), memberId: A }, foldDecisions([opened], members)[0]!, 'o2', ''), at: 1500, ...AFTER };
  return { opened, vote, touch };
};

describe('a device under the boundary keeps only what a correct peer serves it (review round 2, finding 1)', () => {
  test('an older peer’s whole board and decisions sync lands nowhere', () => {
    const T = crypto.randomUUID();
    const board = [task(T, 1, A, BEFORE, 500, 'Acme acquisition: draft terms'), task(T, 2, B, BEFORE, 600, 'Acme acquisition: final terms')];
    const { opened, vote } = decision();
    // What a peer on the previous release sends on channel open: everything it holds.
    const wire = [...syncChunks(roomId, board), ...decisionChunks(roomId, [pack(opened), pack(vote)] as DecisionPacket[])];
    const boardIn = (wire[0] as { ops: TaskPacket[] }).ops, decisionsIn = (wire[1] as { ops: DecisionPacket[] }).ops;
    expect(receiveTasks(onN(dev(A)), boardIn)).toEqual([]);
    const got = receiveDecisions(onN(dev(A)), [], decisionsIn, []);
    expect(got.keep).toEqual([]);
    expect(got.heldBack).toHaveLength(2); // in memory only, until the decision is visible here
  });

  test('anything a correct peer serves is kept: tasks after the join, a decision touched after it, in one chunk or two', () => {
    const T = crypto.randomUUID();
    const { opened, vote, touch } = decision();
    const served = servedToN(held({
      tasks: [task(T, 1, A, BEFORE, 500), task(T, 2, B, AFTER, 1500)],
      decisions: [opened, vote, touch].map(pack) as DecisionPacket[],
    }));
    expect(served.tasks).toHaveLength(1);
    expect(served.decisions).toHaveLength(3);
    expect(receiveTasks(onN(dev(A)), served.tasks)).toEqual(served.tasks);
    expect(receiveDecisions(onN(dev(A)), [], served.decisions, []).keep).toEqual(served.decisions);
    // Split over two sync chunks: the first is held back, the second completes it.
    const first = receiveDecisions(onN(dev(A)), [], served.decisions.slice(0, 2), []);
    expect(first.keep).toEqual([]);
    const second = receiveDecisions(onN(dev(A)), [], served.decisions.slice(2), first.heldBack);
    expect(second.keep.map(p => p.body.id).sort()).toEqual(served.decisions.map(p => p.body.id).sort());
    expect(second.heldBack).toEqual([]);
  });

  test('from another device of its own member, everything (as that device serves it)', () => {
    const T = crypto.randomUUID();
    const board = [task(T, 1, A, BEFORE, 500)];
    const { opened, vote } = decision();
    expect(receiveTasks(onN(N2), board)).toEqual(board);
    expect(receiveDecisions(onN(N2), [], [opened, vote].map(pack) as DecisionPacket[], []).keep).toHaveLength(2);
  });

  test('topic merges and assignments on tasks by their own audience; those on messages are not judged on receipt', () => {
    const base = { roomId, deviceId: dev(A), memberId: A, at: 500, revision: 1, ...BEFORE };
    const merge = pack({ ...base, kind: 'topic-merge', id: crypto.randomUUID(), from: 'a', to: 'b' }) as unknown as TopicCurationPacket;
    const onTask = pack({ ...base, kind: 'topic-assign', id: crypto.randomUUID(), targetKind: 'task', targetId: crypto.randomUUID(), topicTag: 'x' }) as unknown as TopicCurationPacket;
    const onMessage = pack({ ...base, kind: 'topic-assign', id: crypto.randomUUID(), targetKind: 'message', targetId: crypto.randomUUID(), topicTag: 'x' }) as unknown as TopicCurationPacket;
    expect(receiveCuration(onN(dev(A)), [merge, onTask, onMessage])).toEqual([onMessage]);
    const later = pack({ ...(onTask.body as object), id: crypto.randomUUID(), at: 1500, ...AFTER }) as unknown as TopicCurationPacket;
    expect(receiveCuration(onN(dev(A)), [later])).toEqual([later]);
  });
});

describe('an op naming a message by id alone needs its own audience (review round 2, finding 3)', () => {
  const H = crypto.randomUUID();
  const reaction = pack({ kind: 'reaction', roomId, id: crypto.randomUUID(), deviceId: dev(B), memberId: B, messageId: H, emoji: '❤️', revision: 1, at: 600, ...BEFORE }) as ReactionPacket;
  const topic = pack({ kind: 'topic-assign', roomId, id: crypto.randomUUID(), deviceId: dev(A), memberId: A, at: 600, targetKind: 'message', targetId: H, topicTag: 'hr/layoffs', revision: 1, reason: 'names', ...BEFORE }) as unknown as TopicCurationPacket;
  const legacyRetract = pack({ kind: 'retract', roomId, id: crypto.randomUUID(), deviceId: dev(A), memberId: A, at: 700, target: H, ...BEFORE }) as RetractPacket;
  const ops = { reactions: [reaction], curation: [topic], retractions: [legacyRetract] };
  const count = (s: ReturnType<typeof servedToN>) => [s.reactions.length, s.curation.length, s.retractions.length];

  test('while the hidden message is held, nothing about it is served', () => {
    expect(count(servedToN(held({ messages: [message(H, A, BEFORE, 500), message(H, N, AFTER, 1500)], ...ops })))).toEqual([0, 0, 0]);
  });
  test('once it left the window, the newcomer’s own copy under its id opens nothing from before the join', () => {
    expect(count(servedToN(held({ messages: [message(H, N, AFTER, 1500)], ...ops })))).toEqual([0, 0, 0]);
  });
  test('a copy signed for the room still carries its earlier reactions, topics and deletions', () => {
    expect(count(servedToN(held({ messages: [message(H, A, { visibility: 'room' }, 500)], ...ops })))).toEqual([1, 1, 1]);
  });
});

describe('upgraded room that had history on (review round 2, finding 6)', () => {
  test('the setting reads off after the upgrade; messages signed for the room before it stay shareable', () => {
    expect(stateAudience(status(), roster()).visibility).toBe('members');
    const legacyRoom = message(crypto.randomUUID(), A, { visibility: 'room' }, 400);
    expect(mayServeMessage(legacyRoom, dev(N), status(), A, roster(), { selfDeviceId: dev(A), rosterRule: rosterServeRule })).toBe(true);
  });
});

describe('a vote is found by its member and id, never by id alone (review round 3, finding 1)', () => {
  const author = (m: string) => ({ roomId, deviceId: dev(m), memberId: m });
  const setup = () => {
    const opened = { ...openDecision({ ...author(A), question: 'Ship v2?', options: ['Yes', 'No'] }), at: 500 };
    const d0 = foldDecisions([opened], members)[0]!;
    const vA = { ...castVote(author(A), d0, 'o1'), at: 600 };
    const vB = { ...castVote(author(B), d0, 'o1'), at: 610 };
    const close = { ...reviseDecision(author(A), foldDecisions([opened, vA, vB], members)[0]!, { close: true }), at: 700 };
    const mine = { ...openDecision({ ...author(E), question: 'lunch?', options: ['a', 'b'] }), at: 800 };
    const vE = { ...castVote(author(E), foldDecisions([mine], members)[0]!, 'o1'), id: vA.id, at: 810 };
    return [opened, vA, vB, close, mine, vE] as (DecisionBody | VoteBody)[];
  };
  const shipped = (ops: (DecisionBody | VoteBody)[]) => foldDecisions(ops, members).find(x => x.question === 'Ship v2?')!;

  test('another member’s vote reusing a counted vote’s id does not reopen a closed decision', () => {
    expect(shipped(setup()).state).toBe('closed');
  });
  test('the same operations fold to the same decisions in every order, compacted or not', () => {
    const ops = setup();
    const expected = JSON.stringify(foldDecisions(ops, members));
    let seed = 7;
    for (let i = 0; i < 25; i++) {
      const shuffled = [...ops].sort(() => ((seed = (seed * 16807) % 2147483647) % 3) - 1);
      expect(JSON.stringify(foldDecisions(shuffled, members))).toBe(expected);
      expect(JSON.stringify(foldDecisions(compactDecisions(shuffled.map(body => ({ body }))).map(p => p.body), members))).toBe(expected);
    }
    expect(JSON.stringify(foldDecisions([...ops].reverse(), members))).toBe(expected);
  });
});

describe('pushed operations on targets this device does not hold are never shown (review round 3, findings 2 and 5)', () => {
  const assign = (targetId: string, at: number, audience: object) => pack({
    kind: 'topic-assign', roomId, id: crypto.randomUUID(), deviceId: dev(A), memberId: A, at, targetKind: 'message', targetId,
    topicTag: 'layoffs', revision: 1, reason: 'the Q3 reduction list', ...audience,
  }) as unknown as TopicCurationPacket;

  test('the audit trail leaves out assignments and deletions on messages it does not hold', async () => {
    const op = assign('msg-before-join', 150, BEFORE);
    const retract = pack({ kind: 'retract', roomId, id: crypto.randomUUID(), deviceId: dev(A), memberId: A, at: 160, target: 'msg-before-join', ...BEFORE }) as RetractPacket;
    const trail = await buildAuditTrail({ roomId, topicCurationOps: [op], retractOps: [retract] }, { verifySignatures: false });
    const text = JSON.stringify(trail.entries);
    expect(text).not.toContain('layoffs');
    expect(text).not.toContain('Q3 reduction list');
    expect(text).not.toContain('msg-before-join');
  });

  test('on a message it holds, an assignment lands only when written while it could see, or on a copy for the room', () => {
    const H = crypto.randomUUID();
    const members_ = [message(H, A, AFTER, 1500)];
    expect(receiveCuration(onN(dev(A)), [assign(H, 150, BEFORE)], members_)).toEqual([]);
    const later = assign(H, 1600, AFTER);
    expect(receiveCuration(onN(dev(A)), [later], members_)).toEqual([later]);
    const old = assign(H, 150, BEFORE);
    expect(receiveCuration(onN(dev(A)), [old], [message(H, A, { visibility: 'room' }, 100)])).toEqual([old]);
    // Not held: stored, and shown only once held (the audit filter above).
    expect(receiveCuration(onN(dev(A)), [old], [])).toEqual([old]);
  });

  test('a parked reaction lands on a message that arrives only as one written while it could see', () => {
    const H = crypto.randomUUID();
    const r = (at: number, audience: object) => pack({ kind: 'reaction', roomId, id: crypto.randomUUID(), deviceId: dev(E), memberId: E, messageId: H, emoji: '❤️', revision: 1, at, ...audience }) as ReactionPacket;
    const self = onN('');
    const held = [message(H, N, AFTER, 1500)];
    expect([r(150, BEFORE), r(1600, AFTER)].filter(p => landsOn(self, held, H, p.body)).map(p => p.body.at)).toEqual([1600]);
  });
});

describe('held-back decision operations are capped per sending member (review round 3, finding 4)', () => {
  test('two members’ junk does not evict an honest peer’s first chunk', () => {
    const junk = (m: string) => Array.from({ length: MAX_HELD_BACK + 50 }, (_, i) =>
      pack({ ...openDecision({ roomId, deviceId: dev(m), memberId: m, question: `junk ${i}`, options: ['a', 'b'] }), at: 500, ...BEFORE }) as DecisionPacket);
    const { opened, vote } = decision();
    let back = receiveDecisions(onN(dev(B)), [], [opened, vote].map(pack) as DecisionPacket[], [], B).heldBack;
    back = receiveDecisions(onN(dev(A)), [], junk(A), back, A).heldBack;
    back = receiveDecisions(onN(dev(E)), [], junk(E), back, E).heldBack;
    expect(back.filter(h => h.by === B)).toHaveLength(2);
    expect(back.filter(h => h.by === A)).toHaveLength(MAX_HELD_BACK);
  });
});
