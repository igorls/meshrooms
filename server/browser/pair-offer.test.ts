// Pairing offers (`pair-offer`, `pair-redeem`, `pair-cancel`): a typed code stands in for the QR code. The room service
// holds only sha256 of a lookup derived from the code, names the offer's rooms only to the one device that redeems it,
// and the secret made from the code feeds the phone link (src/browser/phone-pairing.ts) as a scanned code's does.
import { expect, test } from 'bun:test';
import { createHash, createHmac, pbkdf2Sync } from 'node:crypto';
import { PAIR_OFFER_NOT_FOUND, deviceId, type PairingOffer } from '../../src/browser/protocol';
import { OFFER_ALPHABET, OFFER_CODE_LENGTH, OFFER_TTL_MS, OFFER_VERSION, encodeSecret, newOfferCode, normalOfferCode, pairingSas, showOfferCode } from '../../src/browser/pairing';
import { offerLookup, offerSecret } from '../../src/browser/pairing-offer';
import { askPhoneRooms, phoneKeys } from '../../src/browser/phone-pairing';
import { browserHandler } from './http';
import { BrowserLobby, MAX_OFFERS, OFFER_FAILURES, LINK_FAILURE_WINDOW } from './lobby';
import { currentProtocolHeader, admitPerson, client, type TestClient } from './test-client';

const origin = 'http://127.0.0.1:4320';
const keyOf = async (device: TestClient) => (await device.signed('status', crypto.randomUUID())).publicKey;
const outcome = async (work: Promise<unknown>) => { try { await work; return 'ok'; } catch (error) { return (error as { code?: string }).code ?? (error as Error).message; } };
async function setup(now?: () => number) {
  const lobby = new BrowserLobby(':memory:', { origin, ...(now ? { now } : {}) });
  const host = await client(lobby, now), room = crypto.randomUUID(), second = crypto.randomUUID();
  await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
  await host.send('create', second, { title: 'Home', name: 'Alex', label: 'Desktop' });
  const sam = await admitPerson(lobby, host, room, 'Sam', now);
  return { lobby, host, room, second, sam };
}
const offer = async (device: TestClient, room: string, rooms: string[], code = newOfferCode()) =>
  ({ code, answer: await device.send('pair-offer', room, { lookup: await offerLookup(code), rooms, v: OFFER_VERSION }) as { offer?: { expiresAt: number } } });
const redeem = async (device: TestClient, code: string) =>
  await device.send('pair-redeem', crypto.randomUUID(), { lookup: await offerLookup(code), v: OFFER_VERSION }) as { offer?: PairingOffer };
/** A lookup no offer is filed under (the service never derives one: a random one is as good as a wrong code's, and fast). */
const wrongLookup = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');

test('codes are 80 bits of Crockford base32, typed forgivingly; the secret and the lookup are different and stable', async () => {
  const codes = new Set(Array.from({ length: 200 }, newOfferCode));
  expect(codes.size).toBe(200);
  for (const code of codes) { expect(code).toHaveLength(OFFER_CODE_LENGTH); expect([...code].every(c => OFFER_ALPHABET.includes(c))).toBe(true); }
  expect(showOfferCode('ABCD1234EFGH5678')).toBe('ABCD-1234-EFGH-5678');
  // Case, separators and the letters Crockford folds (I, L to 1, O to 0) don't matter; a wrong length or symbol is refused.
  expect(normalOfferCode(' abcd-1l0o-efgh-5678 ')).toBe('ABCD1100EFGH5678');
  for (const bad of ['', 'ABCD-1234-EFGH-567', 'ABCD-1234-EFGH-56789', 'ABCD-1234-EFGH-567U', 'ABCD-1234-EFGH-567!', 'ABCDE-12345']) expect(normalOfferCode(bad)).toBeUndefined();
  const code = 'ABCD1234EFGH5678';
  expect(encodeSecret(await offerSecret(code))).toBe(encodeSecret(await offerSecret(code)));
  expect((await offerSecret(code))).toHaveLength(32);
  expect(await offerLookup(code)).toMatch(/^[a-f0-9]{64}$/);
  expect(encodeSecret(await offerSecret(code))).not.toBe(Buffer.from(await offerLookup(code), 'hex').toString('base64url'));
  expect(await offerLookup(code)).not.toBe(await offerLookup('ABCD1234EFGH5679'));
});

test('a person files an offer; another device reads it once with the code, and the rooms and name come only to it', async () => {
  const { lobby, room, second, sam, host } = await setup();
  try {
    const phone = await client(lobby), stranger = await client(lobby);
    const { code, answer } = await offer(host, room, [room, second]);
    expect(answer.offer!.expiresAt).toBeGreaterThan(Date.now());
    // Wrong code: nothing, and no hint whether any offer exists.
    expect(await outcome(redeem(phone, newOfferCode()))).toBe(PAIR_OFFER_NOT_FOUND);
    const got = (await redeem(phone, code)).offer!;
    expect(got).toEqual({ name: 'Alex', device: await deviceId(await keyOf(host)), rooms: [room, second], expiresAt: answer.offer!.expiresAt });
    // The same device may read it again (a lost answer); nobody else can, the filer included.
    expect((await redeem(phone, code)).offer).toEqual(got);
    expect(await outcome(redeem(stranger, code))).toBe(PAIR_OFFER_NOT_FOUND);
    expect(await outcome(redeem(host, code))).toBe(PAIR_OFFER_NOT_FOUND);
    // Nothing leaks into status for anyone.
    for (const viewer of [host, sam]) expect(JSON.stringify(await viewer.status(room))).not.toContain(code);
    // The whole flow as a scanned code's: N from the code, the phone link by the link secret, the proofs from the phone's key.
    const n = await offerSecret(code), publicKey = await keyOf(phone), keys = await phoneKeys(n);
    await askPhoneRooms({ rooms: [room], secret: n, trustedDevice: got.device, publicKey, label: 'iPhone (Safari)', request: (id, payload) => phone.send('request', id, payload), report: () => {} });
    expect((await phone.status(room)).request?.state).toBe('pending');
    const shown = await host.send('link', room, { pairing: keys.link, preview: true, phone: true }) as { preview: { publicKey: string; label: string } };
    expect(shown.preview.label).toBe('iPhone (Safari)');
    expect(await pairingSas(n, shown.preview.publicKey)).toBe(await pairingSas(n, publicKey));
    // N itself links nothing: the room service is never given it.
    expect(await outcome(host.send('link', room, { pairing: encodeSecret(n), phone: true }))).toBe('pairing-not-found');
    expect(await host.send('link', room, { pairing: keys.link, phone: true })).toEqual({ roomId: room, admitted: true, linked: { id: expect.any(String), publicKey: expect.any(String), requestId: expect.any(String), joinProof: expect.any(String) } });
    expect((await phone.status(room)).memberId).toBe((await host.status(room)).memberId);
  } finally { lobby.close(); }
});

test('an offer or a redeem from before the slow derivation is refused cleanly (426); withdrawing needs no mark', async () => {
  const { lobby, room, host } = await setup();
  try {
    const code = newOfferCode(), lookup = await offerLookup(code), phone = await client(lobby);
    for (const v of [undefined, 1, 2, '3']) {
      await expect(host.send('pair-offer', room, { lookup, rooms: [room], ...(v === undefined ? {} : { v }) })).rejects.toMatchObject({ status: 426, code: 'upgrade-required' });
    }
    await offer(host, room, [room], code);
    await expect(phone.send('pair-redeem', crypto.randomUUID(), { lookup })).rejects.toMatchObject({ status: 426, code: 'upgrade-required' });
    // Refused before it is looked up: no wrong-code budget spent, and the offer is still there for a current phone.
    expect((await redeem(phone, code)).offer?.rooms).toEqual([room]);
    expect(await host.send('pair-cancel', room, { lookup })).toMatchObject({ cancelled: true });
  } finally { lobby.close(); }
});

test("a current device's offer is never matched by an older phone's redeem, with the earlier fast lookup or the earlier 50-bit code", async () => {
  const { lobby, room, host } = await setup();
  try {
    const { code } = await offer(host, room, [room]);
    const phone = await client(lobby);
    // An older phone's field takes ten characters: it derives from the first ten, under the earlier salt (v2), or
    // without the slow derivation at all (v1, no mark). Either is refused before any lookup, so no budget is spent.
    const short = code.slice(0, 10);
    const v2Lookup = createHmac('sha256', pbkdf2Sync(short, 'meshrooms-offer-v2', 600_000, 32, 'sha256')).update('lookup').digest('hex');
    const v1Lookup = createHash('sha256').update(`meshrooms-offer-v1:${short}`).digest('hex');
    await expect(phone.send('pair-redeem', crypto.randomUUID(), { lookup: v2Lookup, v: 2 })).rejects.toMatchObject({ status: 426, code: 'upgrade-required' });
    await expect(phone.send('pair-redeem', crypto.randomUUID(), { lookup: v1Lookup })).rejects.toMatchObject({ status: 426, code: 'upgrade-required' });
    // Even sent with the current mark, an older lookup names no offer: the code it came from is not the code filed.
    for (const lookup of [v2Lookup, v1Lookup]) expect(await outcome(phone.send('pair-redeem', crypto.randomUUID(), { lookup, v: OFFER_VERSION }))).toBe(PAIR_OFFER_NOT_FOUND);
    // A current device derives nothing from the short code at all.
    await expect(offerLookup(short)).rejects.toThrow('Invalid pairing code');
    // The offer is still there for a current phone.
    expect((await redeem(await client(lobby), code)).offer?.rooms).toEqual([room]);
  } finally { lobby.close(); }
}, 30_000);

test('an offer names only rooms its filer is a person in, the room it is sent in included, up to eight', async () => {
  const { lobby, room, second, sam } = await setup();
  try {
    // Sam is in the first room only; the second is the host's alone.
    expect(await outcome(offer(sam, room, [room, second]).then(r => r.answer))).toBe('Only people can pair a new device, and only to rooms they are in.');
    expect(await outcome(offer(sam, second, [second]).then(r => r.answer))).toBe('Only people can pair a new device, and only to rooms they are in.');
    expect(await outcome(offer(sam, room, [second, room]).then(r => r.answer))).toBe('Only people can pair a new device, and only to rooms they are in.');
    expect(await outcome(offer(sam, room, []))).toBe('Name between one and 8 rooms.');
    expect(await outcome(offer(sam, room, [room, room]))).toBe('Name between one and 8 rooms.');
    expect(await outcome(offer(sam, room, Array.from({ length: 9 }, () => crypto.randomUUID())))).toBe('Name between one and 8 rooms.');
    expect(await outcome(offer(sam, room, ['not-a-room']))).toBe('Name between one and 8 rooms.');
    expect(await outcome(sam.send('pair-offer', room, { lookup: 'short', rooms: [room], v: OFFER_VERSION }))).toBe('This pairing code is not valid.');
    expect((await offer(sam, room, [room])).answer.offer).toBeDefined();
    // A device that isn't in the room at all gets nothing, and an unknown room is a plain 404.
    const outsider = await client(lobby);
    expect(await outcome(offer(outsider, room, [room]).then(r => r.answer))).toBe('Only people can pair a new device, and only to rooms they are in.');
    expect(await outcome(offer(sam, crypto.randomUUID(), [crypto.randomUUID()]).then(r => r.answer))).not.toBe('ok');
  } finally { lobby.close(); }
});

test('an agent cannot file an offer', async () => {
  const { lobby, host, room } = await setup();
  try {
    const invite = await host.send('agent-invite', room, { name: 'Robo' }) as unknown as { token: string };
    const agent = await client(lobby);
    await agent.send('agent-redeem', room, { token: invite.token, label: 'Bridge' });
    expect((await agent.status(room)).memberId).toBeDefined();
    expect(await outcome(offer(agent, room, [room]).then(r => r.answer))).toBe('Only people can pair a new device, and only to rooms they are in.');
  } finally { lobby.close(); }
});

test('an offer lives five minutes, a new one replaces the device\'s last, and the filer can cancel it', async () => {
  let now = Date.now();
  const { lobby, host, room, second } = await setup(() => now);
  try {
    const phone = await client(lobby, () => now);
    const first = await offer(host, room, [room]);
    const next = await offer(host, room, [room, second]);
    // One open offer per device: the old code is dead, the new one reads.
    expect(await outcome(redeem(phone, first.code))).toBe(PAIR_OFFER_NOT_FOUND);
    expect((await redeem(phone, next.code)).offer!.rooms).toEqual([room, second]);
    // Cancel: only by the device that filed it; idempotent.
    const third = await offer(host, room, [room]);
    const other = await client(lobby, () => now);
    expect(await other.send('pair-cancel', crypto.randomUUID(), { lookup: await offerLookup(third.code) })).toMatchObject({ cancelled: false });
    expect((await redeem(phone, third.code)).offer).toBeDefined();
    expect(await host.send('pair-cancel', room, { lookup: await offerLookup(third.code) })).toMatchObject({ cancelled: true });
    expect(await host.send('pair-cancel', room, { lookup: await offerLookup(third.code) })).toMatchObject({ cancelled: false });
    expect(await outcome(redeem(phone, third.code))).toBe(PAIR_OFFER_NOT_FOUND);
    // Expiry.
    const last = await offer(host, room, [room]);
    now += OFFER_TTL_MS - 1;
    expect((await redeem(phone, last.code)).offer).toBeDefined();
    now += 2;
    expect(await outcome(redeem(phone, last.code))).toBe(PAIR_OFFER_NOT_FOUND);
  } finally { lobby.close(); }
});

test('wrong codes are limited per device and per address, and the budget comes back; the right code is refused while it is spent', async () => {
  let now = Date.now();
  const { lobby, host, room } = await setup(() => now);
  try {
    const { code } = await offer(host, room, [room]);
    const guess = async (device: TestClient, address?: string, wrong = true) =>
      outcome(lobby.execute(await device.signed('pair-redeem', crypto.randomUUID(), { lookup: wrong ? wrongLookup() : await offerLookup(code), v: OFFER_VERSION }), address));
    // One device.
    const one = await client(lobby, () => now);
    for (let i = 0; i < OFFER_FAILURES; i++) expect(await guess(one)).toBe(PAIR_OFFER_NOT_FOUND);
    expect(await guess(one)).toContain('Too many wrong pairing codes');
    expect(await guess(one, undefined, false)).toContain('Too many wrong pairing codes');
    // Throwaway keys from one address share that address's budget.
    for (let i = 0; i < OFFER_FAILURES; i++) expect(await guess(await client(lobby, () => now), '192.0.2.9')).toBe(PAIR_OFFER_NOT_FOUND);
    expect(await guess(await client(lobby, () => now), '192.0.2.9', false)).toContain('Too many wrong pairing codes');
    // Another address is not affected, and the right code reads there.
    expect(await guess(await client(lobby, () => now), '192.0.2.10', false)).toBe('ok');
    // The window passes: the device's budget is whole again (a fresh offer, the first is spent by the other address).
    now += LINK_FAILURE_WINDOW + 1;
    expect(await guess(one, undefined, false)).toBe(PAIR_OFFER_NOT_FOUND);
    const fresh = await offer(host, room, [room]);
    expect((await redeem(one, fresh.code)).offer).toBeDefined();
  } finally { lobby.close(); }
});

test('the service keeps no code and no secret, only hashed lookups, in memory; it holds at most MAX_OFFERS', async () => {
  const { lobby, host, room } = await setup();
  try {
    const { code } = await offer(host, room, [room]);
    const lookup = await offerLookup(code);
    const held = (lobby as unknown as { offers: Map<string, unknown> }).offers;
    expect(held.size).toBe(1);
    const key = [...held.keys()][0];
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    expect(key).not.toBe(lookup);
    expect(JSON.stringify([...held])).not.toContain(lookup);
    expect(JSON.stringify([...held])).not.toContain(code);
    // Fill to the cap with other devices' offers.
    for (let i = 1; i < MAX_OFFERS; i++) held.set(`${i}`.padStart(64, '0'), { device: `d${i}`, name: 'x', rooms: [room], expiresAt: Date.now() + 60_000 });
    const second = await client(lobby);
    await second.send('request', room, { name: 'Pat', label: 'Laptop', kind: 'person' });
    await host.send('decide', room, { requestId: (await host.status(room)).requests!.find(r => r.name === 'Pat')!.id, admit: true });
    expect(await outcome(offer(second, room, [room]).then(r => r.answer))).toContain('Too many pairing codes');
    // The filer replacing its own offer is not "one more".
    expect((await offer(host, room, [room])).answer.offer).toBeDefined();
  } finally { lobby.close(); }
});

test('over HTTP: the three actions are served, a wrong code is a 404 with its code, and the address budget answers 429', async () => {
  const { lobby, host, room } = await setup();
  try {
    const handle = browserHandler(lobby, origin, '.', { log: () => {} });
    const post = async (device: TestClient, action: 'pair-offer' | 'pair-redeem' | 'pair-cancel', roomId: string, payload: Record<string, unknown>, address = '192.0.2.1') =>
      handle(new Request(`${origin}/api/lobby`, { method: 'POST', headers: { origin, 'content-type': 'application/json', ...currentProtocolHeader }, body: JSON.stringify(await device.signed(action, roomId, payload)) }), address);
    const code = newOfferCode(), lookup = await offerLookup(code), phone = await client(lobby);
    expect((await post(host, 'pair-offer', room, { lookup, rooms: [room], v: OFFER_VERSION })).status).toBe(200);
    const wrong = await post(phone, 'pair-redeem', crypto.randomUUID(), { lookup: wrongLookup(), v: OFFER_VERSION });
    expect(wrong.status).toBe(404);
    expect(await wrong.json()).toMatchObject({ code: PAIR_OFFER_NOT_FOUND });
    const right = await post(phone, 'pair-redeem', crypto.randomUUID(), { lookup, v: OFFER_VERSION });
    expect(right.status).toBe(200);
    expect(JSON.stringify(await right.json())).toContain(room);
    expect((await post(host, 'pair-cancel', room, { lookup })).status).toBe(200);
    for (let i = 0; i < OFFER_FAILURES; i++) await post(await client(lobby), 'pair-redeem', crypto.randomUUID(), { lookup: wrongLookup(), v: OFFER_VERSION }, '192.0.2.50');
    expect((await post(await client(lobby), 'pair-redeem', crypto.randomUUID(), { lookup: wrongLookup(), v: OFFER_VERSION }, '192.0.2.50')).status).toBe(429);
  } finally { lobby.close(); }
});
