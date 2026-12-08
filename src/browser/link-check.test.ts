/**
 * A desktop-app link from a browser (desktop-pairing-run.ts) carries the bind key; whatever device the room service's
 * answer names must prove its key under it, with the id that is its key's hash. Otherwise the check throws, so the page
 * is never handed that device: it would show the app as joined (a device the roster already lists) or ask the host to
 * confirm a key of the service's own (device-listing.ts), while the app itself was never linked.
 */
import { expect, test } from 'bun:test';
import { checkLinkAnswer } from './link-check';
import { joinProof, newJoinKey } from './join-proof';
import { deviceId } from './protocol';

const b64 = (b: ArrayBuffer) => Buffer.from(b).toString('base64');
async function key() {
  const k = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const publicKey = b64(await crypto.subtle.exportKey('raw', k.publicKey));
  return { publicKey, id: await deviceId(publicKey) };
}
const check = (roomId: string, answer: Record<string, unknown>, bindKey: string, spoke: string[] = []) => checkLinkAnswer({
  roomId, answer, phoneLink: false, pairingLink: true, bindKey, expectKey: undefined, open: true, member: 'm-person', self: 'self',
  sign: async () => { spoke.push('sign'); return 'x'; }, attest: async () => { spoke.push('attest'); return {}; }, refresh: () => {},
});

test('a desktop-app link whose answer names another device than the one that proved its key is refused, admitted or waiting', async () => {
  const roomId = crypto.randomUUID(), bindKey = newJoinKey();
  const app = await key(), alreadyListed = await key();
  const proof = await joinProof(bindKey, roomId, app.publicKey);
  for (const admitted of [true, false]) {
    // The app's own key and proof under a device id the verified roster already lists, or one that is no key's hash.
    for (const id of [alreadyListed.id, 'c'.repeat(64)]) {
      const spoke: string[] = [];
      await expect(check(roomId, { admitted, linked: { id, publicKey: app.publicKey, joinProof: proof, requestId: 'r1' } }, bindKey, spoke))
        .rejects.toMatchObject({ code: 'device-code-unverified' });
      expect(spoke).toEqual([]);
    }
  }
}, 30_000);

test('a desktop-app link answered with a key of the service, with a wrong, copied or no proof, or with no device at all, is refused', async () => {
  const roomId = crypto.randomUUID(), bindKey = newJoinKey(), app = await key(), planted = await key();
  const answers = [
    { admitted: true, linked: { ...planted, joinProof: 'f'.repeat(64) } },
    { admitted: true, linked: { ...planted, joinProof: await joinProof(bindKey, roomId, app.publicKey) } },
    { admitted: true, linked: { ...planted } },
    // The app's own key with its proof stripped: the one path an app from the release would take, never a current one's.
    { admitted: true, linked: { ...app } },
    { admitted: true },
  ];
  for (const answer of answers) await expect(check(roomId, answer, bindKey)).rejects.toMatchObject({ code: 'device-code-unverified' });
}, 30_000);

test('the app that proved its key under the bind key, with its own id, is the device the page is handed', async () => {
  const roomId = crypto.randomUUID(), bindKey = newJoinKey(), app = await key();
  const linked = { ...app, joinProof: await joinProof(bindKey, roomId, app.publicKey) };
  expect(await check(roomId, { admitted: true, linked }, bindKey)).toEqual({ proven: true });
  expect(await check(roomId, { admitted: false, linked: { ...linked, requestId: 'r1' } }, bindKey)).toEqual({});
}, 30_000);

test('the app that proved its key and waits for the host gets a statement for exactly that key; an unchecked one gets none', async () => {
  const roomId = crypto.randomUUID(), bindKey = newJoinKey(), app = await key(), planted = await key();
  const proof = await joinProof(bindKey, roomId, app.publicKey);
  const signed: unknown[] = [], attested: { device: string }[] = [];
  const run = (answer: Record<string, unknown>) => checkLinkAnswer({
    roomId, answer, phoneLink: false, pairingLink: true, bindKey, expectKey: undefined, open: true, member: 'm-person', self: 'self',
    sign: async value => { signed.push(value); return 'x'; }, attest: async a => { attested.push(a); return {}; }, refresh: () => {},
  });
  // Unchecked: the app's key with no proof, a key of the service's own with the app's proof, or the app's key under
  // another id. Refused, and nothing signed.
  for (const linked of [{ ...app }, { ...planted, joinProof: proof }, { id: planted.id, publicKey: app.publicKey, joinProof: proof }]) {
    await expect(run({ admitted: false, linked: { ...linked, requestId: 'r1' } })).rejects.toMatchObject({ code: 'device-code-unverified' });
  }
  expect([signed, attested]).toEqual([[], []]);
  // Checked: one statement, naming exactly the key and id checked, the request, this person's member and the room.
  expect(await run({ admitted: false, linked: { ...app, joinProof: proof, requestId: 'r1' } })).toEqual({});
  expect(attested).toHaveLength(1);
  expect(attested[0]!.device).toBe(app.id);
  expect(JSON.stringify(signed)).toContain(app.publicKey);
  expect(JSON.stringify(signed)).toContain('r1');
  expect(JSON.stringify(signed)).toContain('m-person');
  expect(JSON.stringify(signed)).not.toContain(planted.publicKey);
  // Admitted at once: nothing to state.
  await run({ admitted: true, linked: { ...app, joinProof: proof } });
  expect(attested).toHaveLength(1);
}, 30_000);
