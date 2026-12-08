// Room state follows the rule messages follow, whatever the history setting: each item is judged by the audience its
// author signed, on receive and on serve, and a change of the setting changes only what is signed afterwards (it is never
// retroactive). An author who signs a narrower audience than the room's current members (a stale stamp) leaves the
// members it left out without the item: an accepted residual (SECURITY.md, "Room state"), with history on as off.
import { describe, expect, test } from 'bun:test';
import type { TaskBody, TaskPacket } from './board';
import { castVote, foldDecisions, openDecision, type DecisionBody, type DecisionPacket, type VoteBody } from './decisions';
import { mayServeMessage } from './history-sync';
import { rosterServeRule } from './history-roster';
import type { RoomStatus } from './protocol';
import type { ReactionPacket } from './reactions';
import type { SignedRoster } from './relay-crypto';
import { landsOn, receiveCuration, receiveDecisions, receiveTasks, receiveViewer, stateAudience, stateFor, type HeldState } from './state-boundary';
import type { TopicCurationPacket } from './topic-curation';

// A and B joined early, E at 300, N is the newcomer (joined at 1000).
const roomId = crypto.randomUUID();
const [A, B, E, N] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
const joins: Record<string, number> = { [A]: 100, [B]: 200, [E]: 300, [N]: 1000 };
const dev = (m: string) => m.slice(0, 8).padEnd(64, '0');
const roster = (on: boolean): SignedRoster => ({
  body: {
    v: 1, room: roomId, version: 3, prev: '', at: 5000, host: dev(A),
    devices: [A, B, E, N].map(m => ({ id: dev(m), memberId: m, sign: 'k', enc: 'e', encVersion: 1, encSig: 's', role: 'human' })) as never,
    removed: [], memberJoins: [A, B, E, N].map(m => ({ id: m, at: joins[m]! })), ...(on ? { historyForNewcomers: true as const } : {}),
  },
  signature: 'sig',
} as SignedRoster);
const status = (): RoomStatus => ({
  roomId, title: 'r', epoch: 'e', hostOnline: true, deviceId: dev(A), memberId: A, ownerId: A,
  members: [A, B, E, N].map(id => ({ id, name: id.slice(0, 4), role: 'human', joinedAt: joins[id]! })),
  devices: [A, B, E, N].map(m => ({ id: dev(m), publicKey: 'k', label: 'd', memberId: m })),
} as RoomStatus);
const aud = (until: number) => ({ visibility: 'members' as const, audienceUntil: until, audienceRoster: 3 });
/** Signed at 2000, after N joined, with an audience of 200: a stale stamp that leaves out E and N. */
const STALE = aud(200);
/** Written at 500, before N joined, honestly for the members then (A and B). */
const EARLIER = aud(200);
const CURRENT = aud(1000);
const held = (part: Partial<HeldState>): HeldState => ({ messages: [], tasks: [], decisions: [], reactions: [], retractions: [], curation: [], ...part });
const task = (memberId: string, audience: object, at: number): TaskPacket => ({
  body: { kind: 'task', roomId, id: crypto.randomUUID(), deviceId: dev(memberId), memberId, at, taskId: crypto.randomUUID(), revision: 1, title: 'T', notes: '', status: 'todo', assigneeId: null, ...audience } as TaskBody,
  signature: 's',
});
const message = (memberId: string, audience: object, at: number) => ({
  packet: { body: { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: dev(memberId), memberId, text: 'text', at, seq: 1, ...audience }, signature: 's' },
  receivedAt: at,
}) as unknown as HeldState['messages'][number];
const reaction = (memberId: string, messageId: string, audience: object, at: number) => ({
  body: { kind: 'reaction', roomId, id: crypto.randomUUID(), deviceId: dev(memberId), memberId, messageId, emoji: '+1', on: true, at, ...audience }, signature: 's',
}) as unknown as ReactionPacket;
const assign = (memberId: string, targetKind: 'task' | 'message', targetId: string, audience: object, at: number) => ({
  body: { kind: 'topic-assign', roomId, id: crypto.randomUUID(), deviceId: dev(memberId), memberId, at, targetKind, targetId, topicTag: 'x', revision: 1, ...audience }, signature: 's',
}) as unknown as TopicCurationPacket;
const members = { members: [A, B, E, N].map(id => ({ id, role: 'human' as const })) } as Parameters<typeof foldDecisions>[1];
/** A decision A opens and B votes on, both with `audience`, at `at`. */
const decision = (audience: object, at: number): DecisionPacket[] => {
  const opened = { ...openDecision({ roomId, deviceId: dev(A), memberId: A, question: 'Quiet one?', options: ['Yes', 'No'] }), at, ...audience } as DecisionBody;
  const vote = { ...castVote({ roomId, deviceId: dev(B), memberId: B }, foldDecisions([opened], members)[0]!, 'o1'), at: at + 10, ...audience } as VoteBody;
  return [opened, vote].map(body => ({ body, signature: 's' }) as DecisionPacket);
};
/** `self`'s device receiving from A's device: the viewer A computes for it (receiveViewer). */
const from = (self: string, on: boolean) => receiveViewer(dev(self), dev(A), status(), roster(on));
/** What `server`'s device hands `to`'s device. */
const serve = (h: HeldState, to: string, on: boolean, server = A) => stateFor(h, dev(to), status(), server, roster(on), { selfDeviceId: dev(server) });

describe('the stale-audience residual: an item signed after N joined, stamped with an audience that leaves E and N out', () => {
  for (const on of [true, false]) {
    const setting = `history ${on ? 'ON' : 'OFF'}`;
    test(`${setting}: a decision so stamped is kept by neither E nor N and served to neither`, () => {
      const ops = decision(STALE, 2000);
      expect([E, N].map(m => receiveDecisions(from(m, on), [], ops, [], A).keep.length)).toEqual([0, 0]);
      expect([E, N].map(m => serve(held({ decisions: ops }), m, on).decisions.length)).toEqual([0, 0]);
      // B, inside the stamped audience, gets it.
      expect(receiveDecisions(from(B, on), [], ops, [], A).keep).toHaveLength(2);
    });

    test(`${setting}: a task, a reaction on a current message and topic assignments so stamped are dropped and not served`, () => {
      const viewer = from(N, on);
      const t = task(A, STALE, 2000);
      const current = message(A, CURRENT, 1500);
      const r = reaction(A, current.packet.body.id, STALE, 2000);
      const onTask = assign(A, 'task', t.body.taskId, STALE, 2000);
      const onMessage = assign(A, 'message', current.packet.body.id, STALE, 2000);
      expect(receiveTasks(viewer, [t])).toEqual([]);
      expect(landsOn(viewer, [current], current.packet.body.id, r.body as never)).toBe(false);
      expect(receiveCuration(viewer, [onTask, onMessage], [current])).toEqual([]);
      const served = serve(held({ messages: [current], tasks: [t], reactions: [r], curation: [onTask, onMessage] }), N, on);
      expect([served.tasks.length, served.reactions.length, served.curation.length]).toEqual([0, 0, 0]);
    });
  }

  test('an honest author signs for the room with history on, and for the members with the newest join with it off', () => {
    expect(stateAudience(status(), roster(true)).visibility).toBe('room');
    expect(stateAudience(status(), roster(false))).toMatchObject({ visibility: 'members', audienceUntil: 1000, audienceRoster: 3 });
  });
});

describe('the setting is never retroactive, for room state as for messages', () => {
  // Written before N joined, for the members then (A and B), with history off: a task, a decision, a topic assignment on
  // the task, and a members-only message.
  const t = task(A, EARLIER, 500);
  const d = decision(EARLIER, 520);
  const onTask = assign(A, 'task', t.body.taskId, EARLIER, 540);
  const msg = message(A, EARLIER, 560);
  const earlier = held({ messages: [msg], tasks: [t], decisions: d, curation: [onTask] });
  // Written while history was on, signed for the room: a task, a decision, a topic assignment and a message.
  const roomAud = { visibility: 'room' as const, audienceUntil: 1000, audienceRoster: 3 };
  const t2 = task(A, roomAud, 1500);
  const d2 = decision(roomAud, 1520);
  const onTask2 = assign(A, 'task', t2.body.taskId, roomAud, 1540);
  const msg2 = message(A, roomAud, 1560);
  const during = held({ messages: [msg2], tasks: [t2], decisions: d2, curation: [onTask2] });
  const msgServed = (m: HeldState['messages'][number], to: string, on: boolean) =>
    mayServeMessage(m, dev(to), status(), A, roster(on), { selfDeviceId: dev(A), rosterRule: rosterServeRule });
  const counts = (h: HeldState, to: string, on: boolean) => { const s = serve(h, to, on); return [s.tasks.length, s.decisions.length, s.curation.length]; };
  const kept = (on: boolean, tasks: typeof t[], decisions: typeof d, curation: typeof onTask[]) => [
    receiveTasks(from(N, on), tasks).length, receiveDecisions(from(N, on), [], decisions, [], A).keep.length, receiveCuration(from(N, on), curation).length,
  ];

  for (const on of [false, true]) {
    test(`history ${on ? 'turned ON' : 'OFF'}: nothing written before N joined reaches N, state as the message`, () => {
      expect(counts(earlier, N, on)).toEqual([0, 0, 0]);
      expect(kept(on, [t], d, [onTask])).toEqual([0, 0, 0]);
      expect(msgServed(msg, N, on)).toBe(false);
      // B, who could see all of it, gets all of it.
      expect(counts(earlier, B, on)).toEqual([1, 2, 1]);
      expect(msgServed(msg, B, on)).toBe(true);
    });
  }

  for (const on of [true, false]) {
    test(`what was signed for the room while history was on still reaches N with history ${on ? 'ON' : 'turned OFF again'}, state as the message`, () => {
      expect(counts(during, N, on)).toEqual([1, 2, 1]);
      expect(kept(on, [t2], d2, [onTask2])).toEqual([1, 2, 1]);
      expect(msgServed(msg2, N, on)).toBe(true);
    });
  }
});
