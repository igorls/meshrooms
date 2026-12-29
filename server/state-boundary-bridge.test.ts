import { describe, expect, test } from 'bun:test';
import { foldBoard, MAX_LIVE_TASKS_PER_MEMBER, type TaskBody, type TaskPacket } from '../src/browser/board';
import { castVote, foldDecisions, openDecision, type DecisionPacket } from '../src/browser/decisions';
import type { RoomStatus } from '../src/browser/protocol';
import type { SignedRoster } from '../src/browser/relay-crypto';
import { lacksStart, stateFor } from '../src/browser/state-boundary';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { admitDecisionPackets, askedOf, HISTORY_WANTED_FILE, relayKeepDecision, relayKeepTask, wantedHistory, wantedShares, wantShare, WORKSPACE_SHARE_FILE, writeWantedHistory } from './browser-agent';

// A and B joined early, E at 300, N (an agent's member here) at 1000.
const roomId = crypto.randomUUID();
const [A, B, E, N] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
const joins: Record<string, number> = { [A]: 100, [B]: 200, [E]: 300, [N]: 1000 };
const dev = (m: string) => m.slice(0, 8).padEnd(64, '0');
const roster = (): SignedRoster => ({
  body: {
    v: 1, room: roomId, version: 3, prev: '', at: 5000, host: dev(A),
    devices: [A, B, E, N].map(m => ({ id: dev(m), sign: 'k', enc: 'e', encVersion: 1, encSig: 's', memberId: m, role: 'human' })) as never,
    removed: [], memberJoins: [A, B, E, N].map(m => ({ id: m, at: joins[m]! })),
  },
  signature: 'sig',
} as SignedRoster);
const status = (): RoomStatus => ({
  roomId, title: 'r', epoch: 'e', hostOnline: true, deviceId: dev(N), memberId: N, ownerId: A,
  members: [A, B, E, N].map(id => ({ id, name: id.slice(0, 4), role: 'human', joinedAt: joins[id]! })),
  devices: [A, B, E, N].map(m => ({ id: dev(m), publicKey: 'k', label: 'd', memberId: m })),
} as RoomStatus);
const aud = (until: number) => ({ visibility: 'members' as const, audienceUntil: until, audienceRoster: 3 });
const BEFORE = aud(200), AFTER = aud(1000);
const task = (taskId: string, revision: number, memberId: string, audience: object, at: number): TaskPacket => ({
  body: { kind: 'task', roomId, id: crypto.randomUUID(), deviceId: dev(memberId), memberId, at, taskId, revision, title: `T${revision}`, notes: '', status: 'todo', assigneeId: null, ...audience } as TaskBody,
  signature: 's',
});
const members = { members: [A, B, E, N].map(id => ({ id, role: 'human' as const })) } as Parameters<typeof foldDecisions>[1];

describe('the relay one-shot path keeps what the runner keeps (review round 2, findings 1 and 4)', () => {
  test('the live-task cap applies under the agent’s own boundary', () => {
    let seq = 0;
    const held = Array.from({ length: MAX_LIVE_TASKS_PER_MEMBER }, (_, i) => ({ ...task(crypto.randomUUID(), 2, E, AFTER, 2000 + i), seq: ++seq }));
    const kept = relayKeepTask(held, task(crypto.randomUUID(), 1, E, AFTER, 3000), dev(E), dev(N), status(), roster());
    expect(foldBoard(kept!.map(p => p.body))).toHaveLength(MAX_LIVE_TASKS_PER_MEMBER + 1);
  });
  test('an operation from before the agent joined is not kept', () => {
    expect(relayKeepTask([], task(crypto.randomUUID(), 1, E, BEFORE, 500), dev(E), dev(N), status(), roster())).toBeUndefined();
    const opened = { ...openDecision({ roomId, deviceId: dev(A), memberId: A, question: 'q', options: ['a', 'b'] }), at: 500, ...BEFORE };
    expect(relayKeepDecision([], { body: opened, signature: 's' }, dev(A), dev(N), status(), roster())).toBeUndefined();
  });
  test('relayKeepTask scopes keys by signing device and replaces a higher-hash body under a rising cursor (#419)', async () => {
    const { supersedes } = await import('../src/browser/op-choice');
    const sharedId = crypto.randomUUID();
    const byA = { ...task(crypto.randomUUID(), 1, A, AFTER, 1100), body: { ...task(crypto.randomUUID(), 1, A, AFTER, 1100).body, id: sharedId, title: 'Task A' } };
    const byB = { ...task(crypto.randomUUID(), 1, B, AFTER, 1200), body: { ...task(crypto.randomUUID(), 1, B, AFTER, 1200).body, id: sharedId, title: 'Task B' } };
    const held1 = relayKeepTask([], byA, dev(A), dev(N), status(), roster())!;
    const held2 = relayKeepTask(held1, byB, dev(B), dev(N), status(), roster())!;
    expect(foldBoard(held2.map(p => p.body)).map(t => t.title).sort()).toEqual(['Task A', 'Task B']);

    const altA: TaskPacket = { body: { ...byA.body, title: 'Task A Revised' }, signature: 's2' };
    const lower = supersedes(byA, altA) ? altA : byA;
    for (const [first, second] of [[byA, altA], [altA, byA]] as const) {
      const one = relayKeepTask([], first, dev(A), dev(N), status(), roster())!;
      const two = relayKeepTask(one, second, dev(A), dev(N), status(), roster()) ?? one;
      expect(two.map(p => p.body)).toEqual([lower.body]);
      expect(two.map(p => p.seq)).toEqual([first === lower ? 1 : 2]);
    }
  });
});

describe('decision operations are kept apart by signing device and id (review round 2, finding 5)', () => {
  test('a member’s operation carrying another’s creation id does not shadow it', async () => {
    const opened = { ...openDecision({ roomId, deviceId: dev(A), memberId: A, question: 'Ship v2?', options: ['Yes', 'No'] }), at: 500, ...BEFORE };
    const d = foldDecisions([opened], members)[0]!;
    // The operation id is part of the decision hash. Create the second valid decision with the reused id.
    const planted = { ...openDecision({ roomId, deviceId: dev(E), memberId: E, question: 'decoy', options: ['a', 'b'], id: opened.id }), at: 1100, ...AFTER };
    const touch = { ...castVote({ roomId, deviceId: dev(A), memberId: A }, d, 'o1', ''), at: 1500, ...AFTER };
    const served = stateFor({ messages: [], tasks: [], decisions: [opened, touch].map(body => ({ body, signature: 's' })), reactions: [], retractions: [], curation: [] },
      dev(N), status(), A, roster(), { selfDeviceId: dev(A) }).decisions;
    expect(served).toHaveLength(2);
    const stored = [planted];
    const added = await admitDecisionPackets(stored, served, roomId, async () => true);
    expect(added).toHaveLength(2);
    const log = [...stored.map(body => ({ body, signature: 's' })), ...added] as DecisionPacket[];
    expect(foldDecisions(log.map(p => p.body), members).map(x => x.question).sort()).toEqual(['Ship v2?', 'decoy']);
    expect(lacksStart(log, touch)).toBe(false);
  });
});

const readJsonFile = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as unknown;

describe('what the host asked for on its page is carried to its next roster (HISTORY_WANTED_FILE, WORKSPACE_SHARE_FILE)', () => {
  const at = (version: number, extra: Record<string, unknown> = {}) =>
    ({ body: { version, host: 'h', devices: [], memberJoins: [{ id: 'member-a', at: 1 }, { id: 'member-b', at: 1 }, { id: 'member-c', at: 1, left: 2 }], ...extra } }) as unknown as SignedRoster;
  test('a request a pass signed past is carried to the next pass; one the roster carries is done; another host drops it and the page is told', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mr-wanted-'));
    try {
      writeWantedHistory(dir, 'after', at(4, { historyForNewcomers: true }));
      wantShare(dir, 'member-a', at(4));
      wantShare(dir, 'member-c', at(4));
      expect(wantedHistory(dir, at(4, { historyForNewcomers: true }), true)).toBe('after');
      expect(askedOf(dir)).toEqual({ asked: { history: 'after', share: ['member-a', 'member-c'] } });
      // A runner still behind the roster the page saw waits for it, keeping both.
      expect(wantedHistory(dir, at(3, { historyForNewcomers: true }), true)).toBeUndefined();
      expect(wantedShares(dir, at(3), true).size).toBe(0);
      expect(readJsonFile(join(dir, WORKSPACE_SHARE_FILE))).toEqual({ ids: ['member-a', 'member-c'], rosterVersion: 4 });
      expect(readJsonFile(join(dir, HISTORY_WANTED_FILE))).toEqual({ mode: 'after', rosterVersion: 4 });
      // A pass already signing when they were asked signed roster 5 without them: carried to the pass after, stamped 5.
      expect(wantedHistory(dir, at(5, { historyForNewcomers: true }), true)).toBe('after');
      expect(readJsonFile(join(dir, HISTORY_WANTED_FILE))).toEqual({ mode: 'after', rosterVersion: 5 });
      // Member c left: a share for it is done with; member a still waits.
      expect([...wantedShares(dir, at(5), true)]).toEqual(['member-a']);
      expect(readJsonFile(join(dir, WORKSPACE_SHARE_FILE))).toEqual({ ids: ['member-a'], rosterVersion: 5 });
      // Roster 6 carries both: done, and the page shows nothing asked.
      expect(wantedHistory(dir, at(6), true)).toBeUndefined();
      expect(wantedShares(dir, at(6, { memberJoins: [{ id: 'member-a', at: 1, workspace: true }] }), true).size).toBe(0);
      expect(existsSync(join(dir, HISTORY_WANTED_FILE)) || existsSync(join(dir, WORKSPACE_SHARE_FILE))).toBe(false);
      expect(askedOf(dir)).toEqual({});
      // Asked again, then another device hosts the roster: dropped, and the page says so until the person asks again.
      writeWantedHistory(dir, 'since', at(6));
      wantShare(dir, 'member-b', at(6));
      expect(wantedHistory(dir, at(7), false)).toBeUndefined();
      expect(wantedShares(dir, at(7), false).size).toBe(0);
      expect(existsSync(join(dir, HISTORY_WANTED_FILE)) || existsSync(join(dir, WORKSPACE_SHARE_FILE))).toBe(false);
      expect(askedOf(dir)).toEqual({ askDropped: true });
      writeWantedHistory(dir, 'since', at(7));
      expect(askedOf(dir)).toEqual({ asked: { history: 'since' } });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
