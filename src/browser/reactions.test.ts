import { describe, expect, test } from 'bun:test';
import {
  compactReactions,
  currentRevision,
  foldReactions,
  isReactionEmoji,
  liveKeysForMember,
  MAX_PENDING_PER_MEMBER,
  MAX_PENDING_REACTIONS,
  mayHoldPending,
  memberReacted,
  REACTION_CHUNK_CHARS,
  REACTION_EMOJI,
  reactionSyncChunks,
  validReactionBody,
  type ReactionBody,
  type ReactionPacket,
} from './reactions';

const room = '27299b62-e69e-4201-b127-099146317482';
const message = '11111111-1111-4111-8111-111111111111';
const alice = '22222222-2222-4222-8222-222222222222';
const bob = '33333333-3333-4333-8333-333333333333';
const device = 'a'.repeat(64);

function op(partial: Partial<ReactionBody> & Pick<ReactionBody, 'id' | 'memberId' | 'emoji' | 'revision' | 'at'>): ReactionBody {
  return {
    kind: 'reaction',
    roomId: room,
    deviceId: device,
    messageId: message,
    ...partial,
  };
}

describe('browser reactions', () => {
  test('accepts the fixed emoji set only', () => {
    expect(isReactionEmoji('👍')).toBe(true);
    expect(isReactionEmoji('🚀')).toBe(false);
    expect(validReactionBody(op({ id: '44444444-4444-4444-8444-444444444444', memberId: alice, emoji: '👍', revision: 1, at: 1 }), room)).toBe(true);
    expect(validReactionBody(op({ id: '44444444-4444-4444-8444-444444444444', memberId: alice, emoji: '👍', revision: 0, at: 1 }), room)).toBe(false);
    expect(validReactionBody(op({ id: '44444444-4444-4444-8444-444444444444', memberId: alice, emoji: '👍', revision: 1, at: Number.MAX_SAFE_INTEGER }), room)).toBe(false);
  });

  test('folds by revision, not wall clock, so a corrected clock cannot resurrect a removal', () => {
    const add = op({ id: '55555555-5555-4555-8555-555555555555', memberId: alice, emoji: '👍', revision: 1, at: 9_000 });
    const remove = op({ id: '66666666-6666-4666-8666-666666666666', memberId: alice, emoji: '👍', revision: 2, at: 1, removed: true });
    const bobAdd = op({ id: '77777777-7777-4777-8777-777777777777', memberId: bob, emoji: '👍', revision: 1, at: 5 });
    const chips = foldReactions([add, remove, bobAdd]);
    expect(chips).toEqual([{ messageId: message, emoji: '👍', memberIds: [bob] }]);
    expect(memberReacted(chips, message, '👍', alice)).toBe(false);
    expect(currentRevision([add, remove], message, alice, '👍')).toBe(2);
  });

  test('compaction keeps only the latest revision per member emoji', () => {
    const packets: ReactionPacket[] = [
      { body: op({ id: '55555555-5555-4555-8555-555555555555', memberId: alice, emoji: '👍', revision: 1, at: 1 }), signature: 'a' },
      { body: op({ id: '66666666-6666-4666-8666-666666666666', memberId: alice, emoji: '👍', revision: 2, at: 2, removed: true }), signature: 'b' },
      { body: op({ id: '77777777-7777-4777-8777-777777777777', memberId: bob, emoji: '😂', revision: 1, at: 3 }), signature: 'c' },
    ];
    const compacted = compactReactions(packets);
    expect(compacted.map(p => p.body.id)).toEqual([
      '77777777-7777-4777-8777-777777777777',
      '66666666-6666-4666-8666-666666666666',
    ]);
    expect(foldReactions(compacted.map(p => p.body))).toEqual([
      { messageId: message, emoji: '😂', memberIds: [bob] },
    ]);
    expect(liveKeysForMember(compacted.map(p => p.body), bob)).toBe(1);
    expect(liveKeysForMember(compacted.map(p => p.body), alice)).toBe(0);
  });

  test('reactions waiting for their message are capped per member and in total', () => {
    const packet = (memberId: string, i: number): ReactionPacket => ({ body: op({ id: crypto.randomUUID(), memberId, emoji: '👍', revision: 1, at: i + 1, messageId: crypto.randomUUID() }), signature: 's' });
    const pending: ReactionPacket[] = [];
    for (let i = 0; i < MAX_PENDING_PER_MEMBER + 10; i++) { const p = packet(alice, i); if (mayHoldPending(pending, p)) pending.push(p); }
    expect(pending).toHaveLength(MAX_PENDING_PER_MEMBER); // one member can't fill the list
    expect(mayHoldPending(pending, packet(bob, 0))).toBe(true); // others still get their early reactions held
    const full = Array.from({ length: MAX_PENDING_REACTIONS }, (_, i) => packet(crypto.randomUUID(), i));
    expect(mayHoldPending(full, packet(bob, 1))).toBe(false);
  });

  test('reaction sync chunks of real signed packets always fit the data channel', async () => {
    const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']) as CryptoKeyPair;
    const sign = async (value: unknown) => Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey,
      new TextEncoder().encode(JSON.stringify(value)))).toString('base64');
    const packets: ReactionPacket[] = [];
    for (let i = 0; i < 600; i++) {
      const body: ReactionBody = { kind: 'reaction', roomId: room, id: crypto.randomUUID(), deviceId: 'f'.repeat(64), memberId: crypto.randomUUID(),
        messageId: crypto.randomUUID(), emoji: REACTION_EMOJI[i % REACTION_EMOJI.length], revision: 999_999, at: Date.now(), ...(i % 3 ? {} : { removed: true as const }) };
      expect(validReactionBody(body, room)).toBe(true);
      packets.push({ body, signature: await sign(body) });
    }
    // The old 200-op chunks were far past what receivers accept.
    expect(JSON.stringify({ kind: 'reactions', roomId: room, ops: packets.slice(0, 200) }).length).toBeGreaterThan(20_000);
    const chunks = reactionSyncChunks(room, packets);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(JSON.stringify(chunk).length).toBeLessThanOrEqual(REACTION_CHUNK_CHARS + 200);
      expect(JSON.stringify(chunk).length).toBeLessThan(20_000);
      expect(chunk.ops.length).toBeLessThanOrEqual(500); // receivers' per-envelope cap
    }
    expect(chunks.flatMap(c => c.ops)).toEqual(packets);
    expect(reactionSyncChunks(room, [])).toEqual([]);
  });
});

describe('forgotten reaction removals', () => {
  const msg = (i: number) => `44444444-4444-4444-8444-${String(i).padStart(12, '0')}`;
  const id = (n: number) => `55555555-5555-4555-8555-${String(n).padStart(12, '0')}`;
  let next = 0;
  const packet = (body: Omit<ReactionBody, 'kind' | 'roomId' | 'deviceId' | 'id'>): ReactionPacket => ({ body: { kind: 'reaction', roomId: room, deviceId: device, id: id(++next), ...body }, signature: 's' });
  /** A reaction given at `at` and taken back a moment later. */
  const takenBack = (memberId: string, i: number, at: number) => [
    packet({ memberId, messageId: msg(i), emoji: '👀', revision: 1, at }), packet({ memberId, messageId: msg(i), emoji: '👀', revision: 2, removed: true, at: at + 1 })];

  test('each member keeps their newest removals; live reactions and other members are untouched', () => {
    const bobs = Array.from({ length: 30 }, (_, i) => takenBack(bob, i, 1000 + i * 10)).flat();
    const alices = takenBack(alice, 0, 5000);
    const live = packet({ memberId: alice, messageId: msg(1), emoji: '👍', revision: 1, at: 6000 });
    const all = [...bobs, ...alices, live];
    const compacted = compactReactions(all, 10);
    const removed = compacted.filter(p => p.body.removed);
    expect(removed.filter(p => p.body.memberId === bob).map(p => p.body.messageId)).toEqual(Array.from({ length: 10 }, (_, i) => msg(20 + i)));
    expect(removed.filter(p => p.body.memberId === alice)).toHaveLength(1);
    // The chips are the same: forgetting a removal leaves its reaction not given.
    expect(foldReactions(compacted.map(p => p.body))).toEqual(foldReactions(all.map(p => p.body)));
    expect(compactReactions([...all].reverse(), 10).map(p => p.body.id).sort()).toEqual(compacted.map(p => p.body.id).sort());
  });

  test('a reaction given again after its removal was forgotten shows on every device', () => {
    const [given, removal] = takenBack(bob, 0, 1000);
    const newer = Array.from({ length: 3 }, (_, i) => takenBack(bob, 10 + i, 2000 + i * 10)).flat();
    // Bob's own device has forgotten the removal and signs revision 1 again; another device still holds it.
    const again = packet({ memberId: bob, messageId: msg(0), emoji: '👀', revision: 1, at: 9000 });
    const remembering = [given, removal, ...newer, again];
    expect(memberReacted(foldReactions(remembering.map(p => p.body)), msg(0), '👀', bob)).toBe(false);
    // Once that device compacts and forgets the removal too, the newer reaction stands, as on Bob's device.
    expect(memberReacted(foldReactions(compactReactions(remembering, 3).map(p => p.body)), msg(0), '👀', bob)).toBe(true);
    // The reaction given before the removal does not come back.
    expect(memberReacted(foldReactions(compactReactions([given, removal, ...newer], 3).map(p => p.body)), msg(0), '👀', bob)).toBe(false);
    // Taken back again after that: still not given.
    const backAgain = packet({ memberId: bob, messageId: msg(0), emoji: '👀', revision: 2, removed: true, at: 9500 });
    expect(memberReacted(foldReactions(compactReactions([...remembering, backAgain], 3).map(p => p.body)), msg(0), '👀', bob)).toBe(false);
  });

  test('one member reacting and taking it back on every message cannot fill the log', () => {
    let log: ReactionPacket[] = [];
    for (let i = 0; i < 5000; i++) {
      log = [...log, ...takenBack(bob, i, i * 10)];
      if (log.length > 1000) log = compactReactions(log);
      expect(log.length).toBeLessThanOrEqual(4000);
    }
    // Between compactions the log grows to the compaction point; compacted, it is the 200 removals Bob keeps.
    expect(compactReactions(log)).toHaveLength(200);
  });

  test('PB-09: 25 members at full live + removed + pending reaction caps fit within room limits', async () => {
    const {
      COMPACT_REACTIONS_AT,
      MAX_REACTION_KEYS_PER_MEMBER,
      MAX_REACTION_OPS,
      MAX_REMOVED_REACTIONS_PER_MEMBER,
      capReactions,
    } = await import('./reactions');
    const members = Array.from({ length: 25 }, () => crypto.randomUUID());
    const all: ReactionPacket[] = [];
    let t = 1000;
    for (const memberId of members) {
      for (let i = 0; i < MAX_REACTION_KEYS_PER_MEMBER; i++) {
        all.push(packet({ memberId, messageId: msg(i), emoji: '👍', revision: 1, at: t++ }));
      }
      for (let i = 0; i < MAX_REMOVED_REACTIONS_PER_MEMBER; i++) {
        all.push(packet({ memberId, messageId: msg(1000 + i), emoji: '👀', revision: 2, removed: true, at: t++ }));
      }
    }
    const compacted = compactReactions(capReactions(all));
    expect(compacted).toHaveLength(25 * (MAX_REACTION_KEYS_PER_MEMBER + MAX_REMOVED_REACTIONS_PER_MEMBER));
    expect(compacted.length).toBeLessThanOrEqual(MAX_REACTION_OPS);
    expect(COMPACT_REACTIONS_AT).toBeLessThan(4000); // stays strictly below 0.2.0-beta.18's 4000-op cap
    expect(COMPACT_REACTIONS_AT).toBeLessThan(MAX_REACTION_OPS);

    // 25 members each parking MAX_PENDING_PER_MEMBER reactions all fit in MAX_PENDING_REACTIONS.
    const pending: ReactionPacket[] = [];
    for (const memberId of members) {
      for (let i = 0; i < MAX_PENDING_PER_MEMBER; i++) {
        const p = packet({ memberId, messageId: msg(5000 + i), emoji: '❤️', revision: 1, at: t++ });
        expect(mayHoldPending(pending, p)).toBe(true);
        pending.push(p);
      }
    }
    expect(pending).toHaveLength(25 * MAX_PENDING_PER_MEMBER);
    expect(pending.length).toBeLessThanOrEqual(MAX_PENDING_REACTIONS);
  });

  test('same-signer reaction equivocation under one (deviceId, id) converges to the lower signed-body hash (#419)', async () => {
    const { mergeReactionOps, supersedes } = await import('./op-choice');
    const m1 = msg(1), mUnknown = msg(999);
    const thumbs = packet({ memberId: alice, messageId: m1, emoji: '👍', revision: 1, at: 1000 });
    const heart: ReactionPacket = { body: { ...thumbs.body, emoji: '❤️' }, signature: 'sig-2' };
    const lower = supersedes(thumbs, heart) ? heart : thumbs;

    for (const [first, second] of [[thumbs, heart], [heart, thumbs]] as const) {
      const r1 = mergeReactionOps([], [], [first], x => x === m1);
      const r2 = mergeReactionOps(r1.nextReady, [...r1.remainingPending, ...r1.toPark], [second], x => x === m1);
      expect(r2.nextReady.map(p => p.body)).toEqual([lower.body]);
      expect(foldReactions(r2.nextReady.map(p => p.body))).toEqual([{ messageId: m1, emoji: lower.body.emoji, memberIds: [alice] }]);
    }

    // Pending-to-ready and ready-to-pending replacements under the same (deviceId, id) leave no stale copy behind.
    const onUnknown: ReactionPacket = { body: { ...thumbs.body, messageId: mUnknown, emoji: '🎉' }, signature: 'sig-3' };
    const pair = [thumbs, onUnknown] as const;
    const winUnknown = supersedes(thumbs, onUnknown);
    for (const [first, second] of [pair, [onUnknown, thumbs] as const]) {
      let ready: ReactionPacket[] = [], pending: ReactionPacket[] = [];
      for (const op of [first, second]) {
        const m = mergeReactionOps(ready, pending, [op], x => x === m1);
        ready = m.nextReady;
        pending = [...m.remainingPending, ...m.toPark];
      }
      if (winUnknown) {
        expect(ready).toEqual([]);
        expect(pending.map(p => p.body)).toEqual([onUnknown.body]);
      } else {
        expect(ready.map(p => p.body)).toEqual([thumbs.body]);
        expect(pending).toEqual([]);
      }
    }

    // Two companion devices reusing one op id at the same revision fold deterministically regardless of arrival order.
    const dev1: ReactionPacket = { body: { ...thumbs.body, deviceId: '1'.repeat(64), removed: undefined }, signature: 's1' };
    const dev2: ReactionPacket = { body: { ...thumbs.body, deviceId: '2'.repeat(64), removed: true }, signature: 's2' };
    expect(foldReactions([dev1.body, dev2.body])).toEqual(foldReactions([dev2.body, dev1.body]));

    // When the winning lower-hash reaction targets a retracted message while the higher-hash body targets a live message,
    // the winning record stays in `nextReady` for subsequent synchronization without parking pending or counting against the live cap.
    const mRetracted = msg(2);
    const onLive = packet({ memberId: alice, messageId: m1, emoji: '👍', revision: 1, at: 2000 });
    let onRetracted: ReactionPacket = { body: { ...onLive.body, messageId: mRetracted, emoji: '❤️', at: 2001 }, signature: 'sig-ret' };
    for (let t = 2001; !supersedes(onLive, onRetracted); t++) {
      onRetracted = { body: { ...onLive.body, messageId: mRetracted, emoji: '❤️', at: t }, signature: 'sig-ret' };
    }
    for (const [first, second] of [[onLive, onRetracted], [onRetracted, onLive]] as const) {
      const step1 = mergeReactionOps([], [], [first], x => x === m1, x => x === mRetracted);
      const step2 = mergeReactionOps(step1.nextReady, [...step1.remainingPending, ...step1.toPark], [second], x => x === m1, x => x === mRetracted);
      expect(step2.toPark).toEqual([]);
      expect(step2.nextReady.map(p => p.body)).toEqual([onRetracted.body]);
      // Subsequent sync resending the losing live reaction cannot resurrect it.
      const resync = mergeReactionOps(step2.nextReady, [], [onLive], x => x === m1, x => x === mRetracted);
      expect(resync.readyChanged).toBe(false);
      expect(resync.nextReady.map(p => p.body)).toEqual([onRetracted.body]);
      // Timeline folding excluding retracted messages shows zero chips on the live message.
      expect(foldReactions(resync.nextReady.filter(p => p.body.messageId !== mRetracted).map(p => p.body))).toEqual([]);
    }
  });
});
