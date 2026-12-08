import { expect, test } from 'bun:test';
import {
  DEVICE_CODE, DEVICE_CODE_ITERATIONS, DEVICE_CODE_LOOKUP, DEVICE_CODE_SALT, DEVICE_CODE_TTL_MS, MAX_CODE_REQUESTS, TooManyCodeRequests, codeRequestFresh,
  deviceCodeKeys, deviceCodeLive, deviceCodeRequest, deviceCodeSalt, linkCandidates, linkedByCode, newDeviceCode, newDeviceCodeAsk, verifyDeviceCodeProof,
} from './device-code';
import { deviceId } from './protocol';

/** A device whose id is the hash of its key, as every device id is. */
async function device(name: string) {
  const publicKey = btoa(`device key ${name}`);
  return { id: await deviceId(publicKey), publicKey };
}

test('a device code is 16 lowercase hex characters, made fresh each time, with a 128-bit salt of its own', () => {
  const codes = new Set(Array.from({ length: 32 }, newDeviceCode));
  expect(codes.size).toBe(32);
  for (const code of codes) expect(code).toMatch(DEVICE_CODE);
  const ask = newDeviceCodeAsk(1_000);
  expect(ask.at).toBe(1_000);
  expect(ask.salt).toMatch(DEVICE_CODE_SALT);
  expect(newDeviceCodeAsk().salt).not.toBe(ask.salt);
});

test('the keys come from PBKDF2-SHA256 at the stated count, salted with the protocol, both roles, the room, the key, the time and the salt', async () => {
  const code = '0123456789abcdef', roomId = crypto.randomUUID(), salt = 'ab'.repeat(16), at = 1_700_000_000_000;
  const ctx = { roomId, publicKey: 'device-key', at, salt };
  expect(DEVICE_CODE_ITERATIONS).toBe(600_000);
  expect(deviceCodeSalt(roomId, 'device-key', at, salt)).toBe(`meshrooms-device-code-v2|companion|linking-device|${roomId}|device-key|${at}|${salt}`);
  // The derivation done by hand gives the same lookup.
  const password = await crypto.subtle.importKey('raw', new TextEncoder().encode(code), 'PBKDF2', false, ['deriveBits']);
  const master = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(deviceCodeSalt(roomId, 'device-key', at, salt)), iterations: 600_000 }, password, 256);
  const hmac = await crypto.subtle.importKey('raw', master, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const lookup = Array.from(new Uint8Array(await crypto.subtle.sign('HMAC', hmac, new TextEncoder().encode('lookup'))), b => b.toString(16).padStart(2, '0')).join('');
  const keys = await deviceCodeKeys(code, ctx);
  expect(keys.lookup).toBe(lookup);
  expect(keys.lookup).toMatch(DEVICE_CODE_LOOKUP);
  expect(keys.proofKey).not.toContain(keys.lookup);
  expect(keys.lookup).not.toContain(code);
  // Another room, key, time, salt or code gives other keys: what is computed for one request serves no other.
  for (const other of [{ roomId: crypto.randomUUID() }, { publicKey: 'other-key' }, { at: at + 1 }, { salt: 'cd'.repeat(16) }]) {
    expect((await deviceCodeKeys(code, { ...ctx, ...other })).lookup).not.toBe(keys.lookup);
  }
  expect((await deviceCodeKeys('0123456789abcdee', ctx)).lookup).not.toBe(keys.lookup);
  await expect(deviceCodeKeys('0123456789ABCDEF', ctx)).rejects.toThrow('Invalid device code');
  await expect(deviceCodeKeys(code, { ...ctx, salt: 'short' })).rejects.toThrow('Invalid device code request');
});

test("a request's proof binds the device's key, the code and the room", async () => {
  const roomId = crypto.randomUUID(), ask = newDeviceCodeAsk();
  const asked = await deviceCodeRequest(ask, roomId, 'device-key');
  const { lookup, proofKey } = await deviceCodeKeys(ask.code, { roomId, publicKey: 'device-key', at: ask.at, salt: ask.salt });
  expect(asked).toMatchObject({ lookup, codeSalt: ask.salt, codeAt: ask.at });
  expect(JSON.stringify(asked)).not.toContain(ask.code);
  expect(await verifyDeviceCodeProof(proofKey, roomId, 'device-key', asked.codeProof)).toBe(true);
  // Another key (swapped), another room, a proof made under another code, or none: not proven.
  expect(await verifyDeviceCodeProof(proofKey, roomId, 'planted-key', asked.codeProof)).toBe(false);
  expect(await verifyDeviceCodeProof(proofKey, crypto.randomUUID(), 'device-key', asked.codeProof)).toBe(false);
  expect(await verifyDeviceCodeProof(proofKey, roomId, 'device-key', (await deviceCodeRequest(newDeviceCodeAsk(), roomId, 'device-key')).codeProof)).toBe(false);
  expect(await verifyDeviceCodeProof(proofKey, roomId, 'device-key', undefined)).toBe(false);
});

test('the companion shows a code ten minutes by its own clock; a typing device takes a request within that, give or take five minutes', () => {
  const ask = newDeviceCodeAsk(1_000_000);
  expect(deviceCodeLive(ask, 1_000_000)).toBe(true);
  expect(deviceCodeLive(ask, 1_000_000 + DEVICE_CODE_TTL_MS - 1)).toBe(true);
  expect(deviceCodeLive(ask, 1_000_000 + DEVICE_CODE_TTL_MS)).toBe(false);
  // A code dated well ahead of this clock (the clock went back) is not shown either.
  expect(deviceCodeLive(ask, 1_000_000 - 120_000)).toBe(false);
  expect(codeRequestFresh(1_000_000, 1_000_000 + 14 * 60_000)).toBe(true);
  expect(codeRequestFresh(1_000_000, 1_000_000 + 16 * 60_000)).toBe(false);
  expect(codeRequestFresh(1_000_000 + 6 * 60_000, 1_000_000)).toBe(false);
});

test('a typed code makes one lookup per fresh waiting request, refuses more than the bound outright, and accepts only the proven key', async () => {
  const roomId = crypto.randomUUID(), now = Date.now();
  const mine = newDeviceCodeAsk(now), other = newDeviceCodeAsk(now);
  const [devMine, devOther, devOld, devPlanted] = await Promise.all(['mine', 'other', 'old', 'planted'].map(device));
  const listed = [
    { deviceId: devMine.id, publicKey: devMine.publicKey, salt: mine.salt, at: mine.at },
    { deviceId: devOther.id, publicKey: devOther.publicKey, salt: other.salt, at: other.at },
    { deviceId: devOld.id, publicKey: devOld.publicKey, salt: other.salt, at: now - 20 * 60_000 },
  ];
  const link = (await linkCandidates(mine.code, roomId, listed, now))!;
  // The stale request is skipped (no derivation spent on it).
  expect(link.candidates.map(c => c.deviceId)).toEqual([devMine.id, devOther.id]);
  const asked = await deviceCodeRequest(mine, roomId, devMine.publicKey);
  expect(link.lookups).toContain(asked.lookup);
  expect(await linkedByCode(link, roomId, { ...devMine, codeProof: asked.codeProof })).toEqual(devMine);
  // The service names another listed device with this proof, a key it did not list, or no proof: none is accepted.
  expect(await linkedByCode(link, roomId, { ...devOther, codeProof: asked.codeProof })).toBeUndefined();
  expect(await linkedByCode(link, roomId, { ...devPlanted, codeProof: asked.codeProof })).toBeUndefined();
  expect(await linkedByCode(link, roomId, { ...devMine })).toBeUndefined();
  // A list longer than the bound, padded with fake salts, is refused rather than cut down to some of it.
  const padded = [...Array.from({ length: MAX_CODE_REQUESTS }, (_, i) => ({ deviceId: `fake-${i}`, publicKey: `fake-${i}`, salt: newDeviceCodeAsk().salt, at: now })), listed[0]];
  await expect(linkCandidates(mine.code, roomId, padded, now)).rejects.toBeInstanceOf(TooManyCodeRequests);
  await expect(linkCandidates(mine.code, roomId, 'not a list', now)).rejects.toBeInstanceOf(TooManyCodeRequests);
  expect(await linkCandidates(mine.code, roomId, [], now)).toBeUndefined();
});

test('a linked device whose id is not the hash of its key is not accepted, even with a proof that checks out for that key', async () => {
  const roomId = crypto.randomUUID(), now = Date.now(), ask = newDeviceCodeAsk(now);
  const real = await device('real'), stranger = await device('stranger');
  // The service lists, and links, a key under another device's id; the proof is made for that key under the code.
  const mismatched = { id: stranger.id, publicKey: real.publicKey };
  const link = (await linkCandidates(ask.code, roomId, [{ deviceId: mismatched.id, publicKey: mismatched.publicKey, salt: ask.salt, at: ask.at }], now))!;
  const asked = await deviceCodeRequest(ask, roomId, real.publicKey);
  expect(await linkedByCode(link, roomId, { ...mismatched, codeProof: asked.codeProof })).toBeUndefined();
  // A key that is not base64 at all has no id: nothing is accepted for it.
  const bad = (await linkCandidates(ask.code, roomId, [{ deviceId: real.id, publicKey: 'not base64!', salt: ask.salt, at: ask.at }], now))!;
  expect(await linkedByCode(bad, roomId, { id: real.id, publicKey: 'not base64!', codeProof: (await deviceCodeRequest(ask, roomId, 'not base64!')).codeProof })).toBeUndefined();
  // The same request under the key's own id is accepted.
  const own = (await linkCandidates(ask.code, roomId, [{ deviceId: real.id, publicKey: real.publicKey, salt: ask.salt, at: ask.at }], now))!;
  expect(await linkedByCode(own, roomId, { ...real, codeProof: asked.codeProof })).toEqual(real);
});
