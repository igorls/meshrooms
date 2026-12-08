import { describe, expect, test } from 'bun:test';
import { capLiveTasks, foldBoard, withinRevisionJump, MAX_LIVE_TASKS_PER_MEMBER, type TaskBody, type TaskPacket } from './board';
import { openDecision, type DecisionBody, type DecisionPacket } from './decisions';
import type { RoomStatus } from './protocol';
import type { ReactionPacket } from './reactions';
import type { SignedRoster } from './relay-crypto';
import type { RetractPacket } from './retractions';
import { boundaryFrom, decisionKey, stateAudience, stateFor, type HeldState } from './state-boundary';
import type { TopicCurationPacket } from './topic-curation';

// Regression tests from the first adversarial review of the room-state boundary. N joins at 1000 with history for
// newcomers off; A and B were members before. A's device serves N.
const roomId = crypto.randomUUID();
const [A, B, N] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
const joins: Record<string, number> = { [A]: 100, [B]: 200, [N]: 1000 };
const dev = (m: string) => `${m.slice(0, 8)}`.padEnd(64, '0');
const [dA, dN] = [dev(A), dev(N)];
const roster = (extra: Partial<SignedRoster['body']> = {}): SignedRoster => ({
  body: {
    v: 1, room: roomId, version: 3, prev: '', at: 5000, host: dA,
    devices: [A, B, N].map(m => ({ id: dev(m), sign: 'k', enc: 'e', encVersion: 1, encSig: 's', memberId: m, role: 'human' })) as never,
    removed: [], memberJoins: [A, B, N].map(m => ({ id: m, at: joins[m]! })), ...extra,
  },
  signature: 'sig',
} as SignedRoster);
const status = (): RoomStatus => ({
  roomId, title: 'r', epoch: 'e', hostOnline: true, deviceId: dA, memberId: A, ownerId: A,
  members: [A, B, N].map(id => ({ id, name: id.slice(0, 4), role: 'human', joinedAt: joins[id]! })),
  devices: [A, B, N].map(m => ({ id: dev(m), publicKey: 'k', label: 'd', memberId: m })),
} as RoomStatus);
const aud = (until: number) => ({ visibility: 'members' as const, audienceUntil: until, audienceRoster: 3 });
const BEFORE = aud(200), AFTER = aud(1000);
const held = (part: Partial<HeldState>): HeldState => ({ messages: [], tasks: [], decisions: [], reactions: [], retractions: [], curation: [], ...part });
const serveToN = (h: HeldState) => stateFor(h, dN, status(), A, roster(), { selfDeviceId: dA });

const message = (id: string, memberId: string, audience: object, at: number) => ({
  packet: { body: { kind: 'message', roomId, id, deviceId: dev(memberId), memberId, text: 'text ' + id, at, seq: 1, ...audience }, signature: 's' },
  receivedAt: at,
}) as unknown as HeldState['messages'][number];
const reaction = (messageId: string, memberId: string, at: number, audience: object): ReactionPacket => ({
  body: { kind: 'reaction', roomId, id: crypto.randomUUID(), deviceId: dev(memberId), memberId, messageId, emoji: '👍', revision: 1, at, ...audience },
  signature: 's',
});
const retraction = (target: string, memberId: string, targetDeviceId?: string): RetractPacket => ({
  body: { kind: 'retract', roomId, id: crypto.randomUUID(), deviceId: dev(memberId), memberId, at: 600, target, ...(targetDeviceId ? { targetDeviceId } : {}), ...BEFORE },
  signature: 's',
} as RetractPacket);
const assign = (targetKind: 'message' | 'task' | 'decision', targetId: string, reason: string, audience: object = BEFORE): TopicCurationPacket => ({
  body: { kind: 'topic-assign', roomId, id: crypto.randomUUID(), deviceId: dA, memberId: A, at: 600, targetKind, targetId, topicTag: 'team/plans', revision: 1, reason, ...audience },
  signature: 's',
} as unknown as TopicCurationPacket);
const task = (taskId: string, revision: number, memberId: string, audience: object, at: number): TaskPacket => ({
  body: { kind: 'task', roomId, id: crypto.randomUUID(), deviceId: dev(memberId), memberId, at, taskId, revision, title: `T${revision}`, notes: '', status: revision > 1 ? 'done' : 'todo', assigneeId: null, ...audience } as TaskBody,
  signature: 's',
});
const reasons = (ops: TopicCurationPacket[]) => ops.map(p => (p.body as { reason?: string }).reason);

describe('ops on a hidden item are matched by the full target, never by a bare id', () => {
  const H = crypto.randomUUID(); // a members-only message from before N joined

  test('nothing about the hidden message reaches N', () => {
    const served = serveToN(held({
      messages: [message(H, A, BEFORE, 500)],
      reactions: [reaction(H, B, 600, BEFORE)],
      retractions: [retraction(H, A, dA)],
      curation: [assign('message', H, 'reason on the hidden message')],
    }));
    expect([served.reactions, served.retractions, served.curation]).toEqual([[], [], []]);
  });

  test('N signing its own message with the hidden id opens none of the hidden message’s reactions, deletions or topics', () => {
    const served = serveToN(held({
      messages: [message(H, A, BEFORE, 500), message(H, N, AFTER, 1500)],
      reactions: [reaction(H, B, 600, BEFORE)],
      retractions: [retraction(H, A, dA), retraction(H, A)],
      curation: [assign('message', H, 'reason on the hidden message')],
    }));
    expect(served.reactions).toEqual([]);
    expect(served.retractions).toEqual([]); // by author device (A's copy is hidden) and by bare id (a copy is hidden)
    expect(served.curation).toEqual([]);
  });

  test('a retraction that names N’s own copy is served; ops on N’s own message, with no hidden copy, are served', () => {
    const M = crypto.randomUUID();
    const served = serveToN(held({
      messages: [message(H, A, BEFORE, 500), message(H, N, AFTER, 1500), message(M, N, AFTER, 1600)],
      reactions: [reaction(M, B, 1700, AFTER)],
      retractions: [retraction(H, N, dN)],
      curation: [assign('message', M, 'on N’s own message', AFTER)],
    }));
    expect(served.reactions).toHaveLength(1);
    expect(served.retractions).toHaveLength(1);
    expect(reasons(served.curation)).toEqual(['on N’s own message']);
  });

  test('a hidden task: N blind-writing its id gets no pre-join topic history', () => {
    const T = crypto.randomUUID();
    const served = serveToN(held({
      tasks: [task(T, 1, A, BEFORE, 500), task(T, 7, N, AFTER, 1500)],
      curation: [assign('task', T, 'pre-join reason on the task')],
    }));
    expect(served.tasks.map(p => p.body.memberId)).toEqual([N]);
    expect(served.curation).toEqual([]);
  });

  test('a hidden decision: N opening its own decision with the same decisionId gets no topic op on the hidden one', () => {
    const hiddenOpen = { ...openDecision({ roomId, deviceId: dA, memberId: A, question: 'Q?', options: ['Yes', 'No'] }), at: 500, ...BEFORE };
    const D = hiddenOpen.decisionId;
    const mineOpen = { ...openDecision({ roomId, deviceId: dN, memberId: N, question: 'decoy', options: ['a', 'b'] }), decisionId: D, at: 1500, ...AFTER };
    const pack = (body: DecisionBody): DecisionPacket => ({ body, signature: 's' });
    const curation = [assign('decision', D, 'by bare id'), assign('decision', decisionKey(hiddenOpen), 'by key')];
    const served = serveToN(held({ decisions: [pack(hiddenOpen), pack(mineOpen)], curation }));
    expect(served.decisions.map(p => p.body.memberId)).toEqual([N]);
    expect(served.curation).toEqual([]);
    // N's own decision, by its key, is served.
    const own = assign('decision', decisionKey(mineOpen), 'on N’s decision', AFTER);
    expect(reasons(serveToN(held({ decisions: [pack(hiddenOpen), pack(mineOpen)], curation: [own] })).curation)).toEqual(['on N’s decision']);
  });

  test('no attack: a pre-join task edited after N joined brings only the topic ops N was there for', () => {
    const T = crypto.randomUUID();
    const served = serveToN(held({
      tasks: [task(T, 1, A, BEFORE, 500), task(T, 2, A, AFTER, 1500)],
      curation: [assign('task', T, 'old reason, before N joined'), assign('task', T, 'new reason, after N joined', AFTER)],
    }));
    expect(served.tasks.map(p => p.body.revision)).toEqual([2]);
    expect(reasons(served.curation)).toEqual(['new reason, after N joined']);
  });
});

describe('live-task cap on a partial chain', () => {
  const under = () => ({ boundaryFrom: boundaryFrom(roster(), N) });
  test('(b) under the boundary, a partial chain started after the join counts against nobody: N keeps every task old members keep', () => {
    const ops: TaskPacket[] = [];
    for (let i = 0; i < MAX_LIVE_TASKS_PER_MEMBER; i++) {
      const id = crypto.randomUUID();
      ops.push(task(id, 1, A, BEFORE, 500 + i)); // A created it before N joined
      ops.push(task(id, 2, B, AFTER, 2000 + i)); // B marks it done after N joined
    }
    ops.push(task(crypto.randomUUID(), 1, B, AFTER, 1500)); // and one task of B's own
    expect(foldBoard(capLiveTasks(ops).map(p => p.body))).toHaveLength(MAX_LIVE_TASKS_PER_MEMBER + 1);
    const served = serveToN(held({ tasks: ops })).tasks;
    const accepted = withinRevisionJump([], served, under());
    expect(accepted).toHaveLength(served.length);
    expect(foldBoard(capLiveTasks(accepted, under()).map(p => p.body))).toHaveLength(MAX_LIVE_TASKS_PER_MEMBER + 1);
    // Without the boundary (the bug the review found), N's device would drop one of them.
    expect(foldBoard(capLiveTasks(accepted).map(p => p.body))).toHaveLength(MAX_LIVE_TASKS_PER_MEMBER);
  });

  test('(a) on a device not under a boundary, a member’s 201st task started at revision 2 is dropped as before', () => {
    const own = Array.from({ length: MAX_LIVE_TASKS_PER_MEMBER }, (_, i) => task(crypto.randomUUID(), 1, B, AFTER, 1500 + i));
    const late = task(crypto.randomUUID(), 2, B, AFTER, 3000);
    const live = foldBoard(capLiveTasks([...own, late]).map(p => p.body));
    expect(live).toHaveLength(MAX_LIVE_TASKS_PER_MEMBER);
    expect(live.some(t => t.id === late.body.taskId)).toBe(false);
    // Under a boundary, a partial chain whose first held step predates it still counts against its signer.
    const old = task(crypto.randomUUID(), 2, B, BEFORE, 900);
    expect(foldBoard(capLiveTasks([...own, old], under()).map(p => p.body))).toHaveLength(MAX_LIVE_TASKS_PER_MEMBER);
  });

  test('(c) at the cap: a member’s own started tasks are still capped under the boundary, partial chains beside them are not', () => {
    const own = Array.from({ length: MAX_LIVE_TASKS_PER_MEMBER + 1 }, (_, i) => task(crypto.randomUUID(), 1, B, AFTER, 1500 + i));
    const partial = Array.from({ length: 5 }, (_, i) => task(crypto.randomUUID(), 2, B, AFTER, 3000 + i));
    const live = foldBoard(capLiveTasks([...own, ...partial], under()).map(p => p.body));
    expect(live).toHaveLength(MAX_LIVE_TASKS_PER_MEMBER + 5);
    expect(live.some(t => t.id === own.at(-1)!.body.taskId)).toBe(false); // B's newest own task is the one dropped
  });
});

describe('documented residuals', () => {
  test('stateAudience reads the roster the device holds: its freshness is the roster hold’s job, not this module’s', () => {
    const dayOld = roster({ historyForNewcomers: true, at: Date.now() - 86_400_000 });
    expect(stateAudience(status(), dayOld).visibility).toBe('room');
  });

  test('a dishonest member can show members admitted later a false version of a task they hold no history of', () => {
    const T = crypto.randomUUID();
    const title = (p: TaskPacket, t: string) => ({ ...p, body: { ...p.body, title: t } });
    const history = [title(task(T, 1, A, BEFORE, 500), 'real'), title(task(T, 2, A, BEFORE, 600), 'real v2')];
    const from = boundaryFrom(roster(), N)!;
    const forged = title(task(T, 999_000, B, AFTER, Date.now()), 'forged');
    expect(withinRevisionJump([], [forged], { boundaryFrom: from })).toHaveLength(1);    // N takes it
    expect(withinRevisionJump(history.map(p => p.body), [forged])).toHaveLength(0);      // old members refuse it
    const honest = title(task(T, 3, A, AFTER, Date.now()), 'real v3');
    const onN = [forged, ...withinRevisionJump([forged.body], [honest], { boundaryFrom: from })];
    expect(foldBoard(onN.map(p => p.body))[0]!.title).toBe('forged');                   // the false version, on N
    expect(foldBoard([...history, honest].map(p => p.body))[0]!.title).toBe('real v3');
    const nEdit = task(T, 999_001, N, AFTER, Date.now());
    expect(withinRevisionJump([...history, honest].map(p => p.body), [nEdit])).toHaveLength(0); // N's edits never land
  });
});

describe('upgrade from the released code (origin/main shapes)', () => {
  // What the released code writes: rosters without join times or the history field, members-only messages with the
  // service's join time as audience (no roster audience), and room state operations with no audience at all. The first
  // upgraded roster takes the service's join times once (roster-stamp.ts); N is admitted after the upgrade.
  const oldMessage = (id: string, memberId: string, at: number, visibility: 'members' | 'room') => ({
    packet: { body: { kind: 'message', roomId, id, deviceId: dev(memberId), memberId, text: 'old ' + id, at, seq: 1, visibility, ...(visibility === 'members' ? { audienceUntil: 200 } : {}) }, signature: 's' },
    receivedAt: at,
  }) as unknown as HeldState['messages'][number];
  const oldTask = (memberId: string, at: number): TaskPacket => ({
    body: { kind: 'task', roomId, id: crypto.randomUUID(), deviceId: dev(memberId), memberId, at, taskId: crypto.randomUUID(), revision: 1, title: 'old', notes: '', status: 'todo', assigneeId: null } as TaskBody,
    signature: 's',
  });
  const serve = (r: SignedRoster, to: string, h: HeldState) => stateFor(h, to, status(), A, r, { selfDeviceId: dA });
  const upgraded = (history?: true) => roster(history ? { historyForNewcomers: true } : {});

  for (const serviceSaid of [false, true]) {
    test(`history ${serviceSaid ? 'on' : 'off'} before the upgrade: the setting reads off until the host signs it, old state stays with the members who had it, newcomers get none of it`, () => {
      const statusOn = { ...status(), settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true, historyForNewcomers: serviceSaid } } as RoomStatus;
      // Whatever the service's copy said, authors sign members-only from the upgraded roster, which has no history field.
      expect(stateAudience(statusOn, upgraded()).visibility).toBe('members');
      const h = held({ messages: [oldMessage(crypto.randomUUID(), A, 500, 'members'), oldMessage(crypto.randomUUID(), A, 600, 'room')], tasks: [oldTask(A, 500)] });
      // B joined before the old state was written: it keeps getting it from other devices, as before.
      const toB = serve(upgraded(), dev(B), h);
      expect(toB.tasks).toHaveLength(1);
      // N, admitted after the upgrade: the old task counts at its author's signed time, before N joined.
      expect(serve(upgraded(), dN, h).tasks).toEqual([]);
      // Turning history on after the upgrade opens what is written from then on, not the old operations.
      const onRoster = upgraded(true);
      expect(stateAudience(status(), onRoster).visibility).toBe('room');
      const fresh = { ...oldTask(A, 1500), body: { ...oldTask(A, 1500).body, ...stateAudience(status(), onRoster) } } as TaskPacket;
      expect(serve(onRoster, dN, held({ tasks: [...h.tasks, fresh] })).tasks).toEqual([fresh]);
    });
  }
});
