import { beforeEach, describe, expect, test } from 'bun:test';
import { fakeStorage, installFakeIndexedDB } from './test-indexeddb';
import type { AttentionDigest, DigestInput } from './attention';
import { DigestPublisher, clearDigest, digestInput, digestRooms, loadDigest, loadDigests, onDigestsChanged, saveDigest, watchDigests } from './attention-digest';
import type { SavedMessage } from './peers';
import { buildTopicAssignOp, buildTopicMergeOp, foldTopicCuration } from './topic-curation';

installFakeIndexedDB();
/** A localStorage stand-in: Bun has none. */
class MemoryStorage {
  private items = new Map<string, string>();
  get length() { return this.items.size; }
  key(index: number) { return [...this.items.keys()][index] ?? null; }
  getItem(key: string) { return this.items.get(key) ?? null; }
  setItem(key: string, value: string) { this.items.set(key, String(value)); }
  removeItem(key: string) { this.items.delete(key); }
  clear() { this.items.clear(); }
}
const memory = new MemoryStorage();
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: memory });
beforeEach(() => { fakeStorage.records.clear(); memory.clear(); });

const DEVICE = 'dev-1';
const ROOM_A = '11111111-1111-4111-8111-111111111111', ROOM_B = '22222222-2222-4222-8222-222222222222';
const NOW = Date.parse('2026-11-27T15:00:00Z');
const participants = [{ id: 'me', name: 'Alex', role: 'human' as const }, { id: 'sam', name: 'Sam', role: 'human' as const }];
const digest = (text: string): AttentionDigest => ({ memberId: 'me', items: [{ kind: 'message', id: 'm1', memberId: 'sam', name: 'Sam', how: 'mention', at: NOW, excerpt: text }] });
const until = async (done: () => boolean, what: string) => {
  for (let i = 0; i < 200 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  if (!done()) throw new Error(`Timed out waiting for ${what}`);
};

describe('where a digest is kept', () => {
  test('the content goes beside the messages; localStorage holds a stamp and none of the text', async () => {
    await saveDigest(DEVICE, ROOM_A, digest('the launch plan is secret'));
    expect(await loadDigest(DEVICE, ROOM_A)).toEqual(digest('the launch plan is secret'));
    expect(digestRooms(DEVICE)).toEqual([ROOM_A]);
    const stamp = memory.getItem(`meshrooms:attention:${DEVICE}:${ROOM_A}`);
    expect(Number(stamp)).toBeGreaterThan(0);
    for (let i = 0; i < memory.length; i++) expect(memory.getItem(memory.key(i)!)).not.toContain('secret');
    // Another device's digests, and keys that are not room ids, are not this device's rooms.
    memory.setItem(`meshrooms:attention:other:${ROOM_B}`, '1');
    memory.setItem(`meshrooms:attention:${DEVICE}:<script>`, '1');
    expect(digestRooms(DEVICE)).toEqual([ROOM_A]);
  });

  test('a damaged record reads as no digest, and clearing removes the record and the stamp', async () => {
    await saveDigest(DEVICE, ROOM_A, digest('one'));
    fakeStorage.records.set(`attention:${DEVICE}:${ROOM_A}`, { memberId: 'me', items: [{ kind: 'nonsense' }] });
    expect(await loadDigest(DEVICE, ROOM_A)).toBeUndefined();
    expect(await loadDigests(DEVICE)).toEqual({});
    await clearDigest(DEVICE, ROOM_A);
    expect(fakeStorage.records.get(`attention:${DEVICE}:${ROOM_A}`)).toBeNull();
    expect(await loadDigest(DEVICE, ROOM_A)).toBeUndefined();
    expect(digestRooms(DEVICE)).toEqual([]);
  });

  test('readers hear of each write and clear, by room, and are handed every digest again', async () => {
    const heard: (string | undefined)[] = [];
    const stop = onDigestsChanged(DEVICE, roomId => heard.push(roomId));
    const seen: Record<string, AttentionDigest>[] = [];
    const stopWatch = watchDigests(DEVICE, digests => seen.push(digests));
    await until(() => seen.length === 1, 'the first read');
    expect(seen[0]).toEqual({});

    await saveDigest(DEVICE, ROOM_A, digest('one'));
    await saveDigest(DEVICE, ROOM_B, digest('two'));
    await until(() => Object.keys(seen.at(-1)!).length === 2, 'both digests');
    expect(seen.at(-1)).toEqual({ [ROOM_A]: digest('one'), [ROOM_B]: digest('two') });

    await clearDigest(DEVICE, ROOM_A);
    await until(() => Object.keys(seen.at(-1)!).length === 1, 'the cleared digest to go');
    expect(heard).toEqual([ROOM_A, ROOM_B, ROOM_A]);
    stop(); stopWatch();
    const before = seen.length;
    await saveDigest(DEVICE, ROOM_A, digest('three'));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(seen.length).toBe(before);
  });
});

describe('keeping a room digest current', () => {
  const saved = (memberId: string, text: string, id: string, extra: Record<string, unknown> = {}): SavedMessage =>
    ({ packet: { body: { kind: 'message', roomId: ROOM_A, id, deviceId: `${memberId}-device`, memberId, text, at: NOW - 60_000, ...extra }, signature: 'sig' }, targets: [], receipts: [] } as unknown as SavedMessage);

  test('the input is the room as its engine holds it: nothing until this device is admitted', () => {
    const sources = { messages: [saved('sam', '@Alex look', 'm1', { topicTag: 'design' }), { ...saved('sam', '', 'm2'), retracted: true as const }], tasks: [], decisionOps: [], reactions: [] };
    expect(digestInput(undefined, sources)).toBeUndefined();
    expect(digestInput({ members: [] }, sources)).toBeUndefined();
    const input = digestInput({ memberId: 'me', ownerId: 'me', members: [{ id: 'me', name: 'Alex' }, { id: 'sam', name: 'Sam', role: 'human' }] }, sources)!;
    expect(input.memberId).toBe('me');
    expect(input.participants).toEqual(participants);
    expect(input.messages).toEqual([
      { id: 'm1', memberId: 'sam', text: '@Alex look', at: NOW - 60_000, topicTag: 'design' },
      { id: 'm2', memberId: 'sam', text: '', at: NOW - 60_000, retracted: true },
    ]);
  });

  test('applies topic curation overlay (assign, merge, untag) across messages, decisions, and tasks in digestInput', () => {
    const agentId = '33333333-3333-4333-8333-333333333333';
    const msgId = '44444444-4444-4444-8444-444444444444';
    const taskId = '66666666-6666-4666-8666-666666666666';
    const decId = '77777777-7777-4777-8777-777777777777';
    const members = [
      { id: 'me', name: 'Alex', role: 'human' as const },
      { id: 'sam', name: 'Sam', role: 'human' as const },
      { id: agentId, name: 'Scout', role: 'agent' as const, operatorId: 'me' },
    ];
    const curation = foldTopicCuration([
      buildTopicAssignOp({ roomId: ROOM_A, deviceId: 'b'.repeat(64), memberId: agentId, at: NOW - 30_000, targetKind: 'message', targetId: msgId, topicTag: 'billing/tax', revision: 1 }),
      buildTopicAssignOp({ roomId: ROOM_A, deviceId: 'b'.repeat(64), memberId: agentId, at: NOW - 29_000, targetKind: 'task', targetId: taskId, topicTag: null, revision: 1 }),
      buildTopicMergeOp({ roomId: ROOM_A, deviceId: 'b'.repeat(64), memberId: agentId, at: NOW - 28_000, sourceTopic: 'old-auth', targetTopic: 'auth/oauth', revision: 1 }),
    ], { members });
    const input = digestInput(
      { memberId: 'me', ownerId: 'me', members },
      {
        messages: [saved('sam', '@Alex check invoice', msgId)],
        tasks: [{ id: taskId, title: 'Audit', notes: '', status: 'done', createdBy: 'me', updatedBy: 'sam', updatedAt: new Date(NOW - 10_000).toISOString(), revision: 2, topicTag: 'stale-tag' }],
        decisionOps: [{
          kind: 'decision', roomId: ROOM_A, id: '88888888-8888-4888-8888-888888888888', deviceId: 'sam-device', memberId: 'sam', createdBy: 'sam', decisionId: decId,
          at: NOW - 40_000, revision: 1, question: 'Ship OAuth?', context: '', mode: 'choice',
          options: [{ id: 'o1', label: 'Yes', addedBy: 'sam' }, { id: 'o2', label: 'No', addedBy: 'sam' }],
          askAgents: false, closesAt: null, state: 'open', topicTag: 'old-auth',
        }],
        reactions: [],
        topicCuration: curation,
      },
    )!;
    expect(input.messages[0].topicTag).toBe('billing/tax');
    expect(input.tasks[0].topicTag).toBeUndefined();
    expect(input.decisions[0].topicTag).toBe('auth/oauth');
  });

  test('changes are gathered into one pass, and an unchanged digest is not written again', async () => {
    let messages: DigestInput['messages'] = [{ id: 'm1', memberId: 'sam', text: '@Alex look', at: NOW - 60_000 }];
    let reads = 0;
    const publisher = new DigestPublisher(DEVICE, ROOM_A, async () => { reads++; return { memberId: 'me', participants, messages, reactions: [], decisions: [], tasks: [] }; }, () => undefined, 5, () => NOW);
    publisher.touch(); publisher.touch(); publisher.touch();
    await until(() => digestRooms(DEVICE).length === 1, 'the first digest');
    expect(reads).toBe(1);
    expect((await loadDigest(DEVICE, ROOM_A))?.items.map(i => i.kind === 'message' && i.excerpt)).toEqual(['@Alex look']);

    const writes = fakeStorage.writes;
    await publisher.flush();
    expect(reads).toBe(2);
    expect(fakeStorage.writes).toBe(writes);

    // The person answered: nothing needs them, and the digest says so.
    messages = [...messages, { id: 'm2', memberId: 'me', text: 'on it', at: NOW - 30_000 }];
    await publisher.flush();
    expect((await loadDigest(DEVICE, ROOM_A))?.items).toEqual([]);

    publisher.stop();
    publisher.touch();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(reads).toBe(3);
  });

  test('before admission nothing is written, and a failed write is tried again with the next change', async () => {
    let admitted = false;
    const publisher = new DigestPublisher(DEVICE, ROOM_A, async () => admitted ? { memberId: 'me', participants, messages: [], reactions: [], decisions: [], tasks: [] } : undefined, () => undefined, 5, () => NOW);
    await publisher.flush();
    expect(digestRooms(DEVICE)).toEqual([]);
    admitted = true;
    fakeStorage.failWith = 'QuotaExceededError';
    await publisher.flush();
    expect(digestRooms(DEVICE)).toEqual([]);
    fakeStorage.failWith = undefined;
    await publisher.flush();
    expect(await loadDigest(DEVICE, ROOM_A)).toEqual({ memberId: 'me', items: [] });
  });
});
