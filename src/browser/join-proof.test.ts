import { expect, test } from 'bun:test';
import { JOIN_KEY, joinProof, newJoinKey, parseJoinKey, verifyJoinProof } from './join-proof';

const room = '11111111-2222-4333-8444-555555555555';

test('a join proof checks out only for the key, room and link secret it was made with', async () => {
  const secret = newJoinKey(), other = newJoinKey();
  expect(secret).toMatch(JOIN_KEY);
  const proof = await joinProof(secret, room, 'key-a');
  expect(proof).toMatch(/^[a-f0-9]{64}$/);
  expect(await verifyJoinProof(secret, room, 'key-a', proof)).toBe(true);
  // Another key behind the same proof (the service swapping keys), another room, another link's secret: refused.
  expect(await verifyJoinProof(secret, room, 'key-b', proof)).toBe(false);
  expect(await verifyJoinProof(secret, '11111111-2222-4333-8444-666666666666', 'key-a', proof)).toBe(false);
  expect(await verifyJoinProof(other, room, 'key-a', proof)).toBe(false);
  // No proof, or a prefix of one.
  expect(await verifyJoinProof(secret, room, 'key-a', undefined)).toBe(false);
  expect(await verifyJoinProof(secret, room, 'key-a', proof.slice(0, 32))).toBe(false);
});

test('the link secret is read from the fragment, beside a token and a pin', () => {
  const secret = newJoinKey();
  expect(parseJoinKey(`https://example.test/r/${room}#k=${secret}&h=${"0123456789abcdef".repeat(2)}`)).toBe(secret);
  expect(parseJoinKey(`tok_123&k=${secret}`)).toBe(secret);
  expect(parseJoinKey(`https://example.test/r/${room}#h=0123456789abcdef`)).toBeUndefined();
  expect(parseJoinKey('k=short')).toBeUndefined();
});
