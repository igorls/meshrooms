import { describe, expect, test } from 'bun:test';
import { createHash, createHmac, hkdfSync, pbkdf2Sync } from 'node:crypto';
import { PAIR_WORDS } from './pair-word-list';
import { decodeSecret, encodeSecret, newSecret, normalPhrase, pairBindKey, pairLink, pairingName, pairingPhrase, pairingProof, pairingSas, previewDesktop, OFFER_ALPHABET, OFFER_CODE_BITS, OFFER_CODE_LENGTH, OFFER_ITERATIONS, OFFER_VERSION, newOfferCode, normalOfferCode } from './pairing';
import { deviceId } from './protocol';
import { phoneKeys } from './phone-pairing';
import { forgetOfferKeys, offerKeys, offerSecret, offerLookup } from './pairing-offer';

// The phrase vectors are also in desktop/src-tauri/src/pair.rs: the browser and the app must show the same phrase.
const ZERO = new Uint8Array(32), COUNT = Uint8Array.from({ length: 32 }, (_, i) => i);
const ROOM = '00000000-0000-4000-8000-000000000001', KEY = `B${'A'.repeat(86)}=`, BROWSER = 'b'.repeat(64);
describe('pairing convention', () => {
  test('known answers', async () => {
    expect(encodeSecret(ZERO)).toBe('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
    expect(await pairingPhrase(ZERO)).toBe('coach clock cider lake');
    expect(encodeSecret(COUNT)).toBe('AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8');
    expect(await pairingPhrase(COUNT)).toBe('smoke raven whale hotel');
    expect(await pairingProof(ZERO, ROOM, KEY, BROWSER)).toBe('10e5d93c268f05a6443b34daff0ea8f3b307a3d60381cb7b6f1884e602a6bf72');
  });
  test('the proof is an HMAC keyed by the secret over the room, the app\'s key and the browser device, as the room service computes it', async () => {
    const secret = newSecret(), other = `C${KEY.slice(1)}`;
    const expected = createHmac('sha256', secret).update(`meshrooms-pair-v2:${ROOM}:${KEY}:${BROWSER}`).digest('hex');
    expect(await pairingProof(secret, ROOM, KEY, BROWSER)).toBe(expected);
    // Bound to all three: another key, room or browser device gives another proof.
    expect(await pairingProof(secret, ROOM, other, BROWSER)).not.toBe(expected);
    expect(await pairingProof(secret, '00000000-0000-4000-8000-000000000002', KEY, BROWSER)).not.toBe(expected);
    expect(await pairingProof(secret, ROOM, KEY, 'c'.repeat(64))).not.toBe(expected);
    expect(decodeSecret(encodeSecret(secret))).toEqual(secret);
  });
  test('the word list is 256 distinct plain words', () => {
    expect(PAIR_WORDS.length).toBe(256);
    expect(new Set(PAIR_WORDS).size).toBe(256);
    for (const word of PAIR_WORDS) expect(word).toMatch(/^[a-z]{3,6}$/);
  });
  test('only the canonical spelling of 32 bytes is a secret', () => {
    for (const bad of ['', 'A'.repeat(42), 'A'.repeat(44), `${'A'.repeat(42)}B`, `${'A'.repeat(42)}+`, 42, null]) expect(decodeSecret(bad)).toBeUndefined();
    expect(decodeSecret(`${'A'.repeat(42)}E`)).toBeDefined();
  });
  test('typed phrases compare without case or extra spacing', () => {
    expect(normalPhrase('  Coach  CLOCK\tcider-lake ')).toBe('coach clock cider lake');
  });
  test('names lose controls and bidi overrides and are capped', () => {
    expect(pairingName('Ro\u202Ebin\u0007 \n Lee')).toBe('Robin Lee');
    expect([...pairingName('é'.repeat(100))].length).toBe(64);
  });
  test('the link carries the agreed fields only', () => {
    const rooms = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
    const sync = new Uint8Array(32).fill(9);
    const link = new URL(pairLink({ origin: 'https://rooms.example', name: 'Robin Lee', device: BROWSER, rooms: [...rooms, rooms[0]], secret: ZERO, sync }));
    expect(link.protocol).toBe('meshrooms:');
    expect([...link.searchParams.keys()]).toEqual(['v', 'origin', 'name', 'device', 'rooms', 'secret', 'sync']);
    expect(link.searchParams.get('v')).toBe('3');
    expect(link.searchParams.get('sync')).toBe(encodeSecret(sync));
    expect(link.searchParams.get('device')).toBe(BROWSER);
    expect(link.searchParams.get('origin')).toBe('https://rooms.example');
    expect(link.searchParams.get('name')).toBe('Robin Lee');
    expect(link.searchParams.get('rooms')).toBe(rooms.join(','));
    expect(link.searchParams.get('secret')).toBe(encodeSecret(ZERO));
  });
  test('key-bound words are the first four bytes of sha256 over a domain tag, N and the raw key, so another key shows other words', async () => {
    const secret = newSecret(), key = Buffer.alloc(65, 7).toString('base64'), other = Buffer.alloc(65, 8).toString('base64');
    const digest = createHash('sha256').update('meshrooms-sas-v1:').update(secret).update(Buffer.from(key, 'base64')).digest();
    expect(await pairingSas(secret, key)).toBe([0, 1, 2, 3].map(i => PAIR_WORDS[digest[i]]).join(' '));
    expect(await pairingSas(secret, other)).not.toBe(await pairingSas(secret, key));
    expect(await pairingSas(newSecret(), key)).not.toBe(await pairingSas(secret, key));
    expect(await pairingSas(ZERO, key)).toBe(await pairingSas(ZERO, key));
  });
  test('a typed code makes the secret and the lookup from one PBKDF2-SHA256 at 600,000 (salt meshrooms-offer-v3), then HMAC secret or lookup', async () => {
    expect(OFFER_ITERATIONS).toBe(600_000);
    const code = 'ABCD1234EFGH5678';
    const master = pbkdf2Sync(code, 'meshrooms-offer-v3', 600_000, 32, 'sha256');
    const derive = (info: string) => createHmac('sha256', master).update(info).digest();
    expect(Buffer.from(await offerSecret(code))).toEqual(derive('secret'));
    expect(await offerLookup(code)).toBe(derive('lookup').toString('hex'));
    // Each caller gets its own copy of the secret, to wipe; forgetting the kept one changes nothing derived again.
    const one = await offerKeys(code);
    one.secret.fill(0);
    expect(Buffer.from(await offerSecret(code))).toEqual(derive('secret'));
    forgetOfferKeys();
    expect(Buffer.from(await offerSecret(code))).toEqual(derive('secret'));
  });
  test('a typed code holds 80 bits: 16 symbols of 32, each drawn uniformly; the space cannot shrink unnoticed', () => {
    // The derivation is the same for every offer (nothing per offer can reach the phone first), so a table built once
    // covers every code: the code's size is all that stands against it. Pinned here.
    expect(new Set(OFFER_ALPHABET).size).toBe(32);
    expect(OFFER_ALPHABET.length).toBe(32);
    expect(OFFER_CODE_LENGTH).toBe(16);
    expect(OFFER_CODE_BITS).toBe(80);
    expect(BigInt(OFFER_ALPHABET.length) ** BigInt(OFFER_CODE_LENGTH)).toBe(2n ** 80n);
    expect(OFFER_VERSION).toBe(3);
    // Each symbol is a random byte's low five bits: every symbol shows up, and codes do not repeat.
    const codes = Array.from({ length: 400 }, newOfferCode);
    expect(new Set(codes).size).toBe(codes.length);
    for (const code of codes) expect(normalOfferCode(code)).toBe(code);
    expect(new Set(codes.join(''))).toEqual(new Set(OFFER_ALPHABET));
  });
  test('the earlier 50-bit code is refused: a current device derives nothing from it, so no lookup of one is ever filed', async () => {
    // Round-2 review: one table over 2^50 codes inverted every lookup filed under the constant salt, and from the code
    // came N and B. A ten-character code (or any shorter, or longer, than sixteen) is no code now.
    const old = 'K7M2P9XQ4D';
    expect(normalOfferCode(old)).toBeUndefined();
    expect(normalOfferCode(`${old}K7M2P9`)).toBe(`${old}K7M2P9`);
    for (const code of [old, 'K7M2P-9XQ4D', 'k7m2p9xq4d', `${old}K7M2P`, `${old}K7M2P9X`]) await expect(offerKeys(code)).rejects.toThrow('Invalid pairing code');
    await expect(offerLookup(old)).rejects.toThrow('Invalid pairing code');
    await expect(offerSecret(old)).rejects.toThrow('Invalid pairing code');
  });
  test('a phone link goes by L = HMAC(N, "meshrooms-phone-link-v1") and binds with B = HMAC(N, "meshrooms-phone-bind-v1"): neither gives the other away', async () => {
    const n = newSecret();
    const keys = await phoneKeys(n);
    expect(keys.link).toBe(encodeSecret(createHmac('sha256', n).update('meshrooms-phone-link-v1').digest()));
    expect(keys.bind).toBe(encodeSecret(createHmac('sha256', n).update('meshrooms-phone-bind-v1').digest()));
    expect(keys.link).not.toBe(keys.bind);
    expect(keys.link).not.toBe(encodeSecret(n));
    expect((await phoneKeys(newSecret())).bind).not.toBe(keys.bind);
  });
});

test('the key a pairing binds the app\'s key with is HMAC(K, "meshrooms-pair-bind-v1:" + room), one per room and sync key', async () => {
  const k = newSecret(), room = crypto.randomUUID();
  const bind = await pairBindKey(k, room);
  expect(bind).toBe(encodeSecret(createHmac('sha256', k).update(`meshrooms-pair-bind-v1:${room}`).digest()));
  expect(bind).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(await pairBindKey(k, crypto.randomUUID())).not.toBe(bind);
  expect(await pairBindKey(newSecret(), room)).not.toBe(bind);
});

test('previewDesktop derives key-bound words from the previewed app key and computes deviceId locally so a swapped key changes the words', async () => {
  const secret = COUNT;
  const appKey = btoa(String.fromCharCode(...new Uint8Array(65).fill(0x04)));
  const swappedKey = btoa(String.fromCharCode(...new Uint8Array(65).fill(0x04).map((b, i) => (i === 64 ? 0x05 : b))));
  const calls: Array<{ roomId: string; secret: string; options: { preview: true; desktop: true } }> = [];
  const seenApp = await previewDesktop({
    rooms: ['room-1', 'room-2'],
    secret,
    link: async (roomId, s, options) => {
      calls.push({ roomId, secret: s, options });
      if (roomId === 'room-1') throw Object.assign(new Error('not found'), { code: 'pairing-not-found' });
      // Service returns a spoofed deviceId; previewDesktop must ignore it and hash publicKey locally.
      return { preview: { label: 'Meshrooms app', publicKey: appKey, deviceId: 'f'.repeat(64) } };
    },
  });
  expect(calls).toEqual([
    { roomId: 'room-1', secret: encodeSecret(secret), options: { preview: true, desktop: true } },
    { roomId: 'room-2', secret: encodeSecret(secret), options: { preview: true, desktop: true } },
  ]);
  expect(seenApp).toEqual({
    label: 'Meshrooms app',
    deviceId: await deviceId(appKey),
    publicKey: appKey,
    words: await pairingSas(secret, appKey),
  });
  expect(seenApp!.deviceId).not.toBe('f'.repeat(64));

  const seenSwapped = await previewDesktop({
    rooms: ['room-2'],
    secret,
    link: async () => ({ preview: { label: 'Meshrooms app', publicKey: swappedKey, deviceId: 'f'.repeat(64) } }),
  });
  expect(seenSwapped!.words).toBe(await pairingSas(secret, swappedKey));
  expect(seenSwapped!.words).not.toBe(seenApp!.words);
  expect(seenApp!.words).not.toBe(await pairingPhrase(secret));
});
