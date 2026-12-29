import { companionRoster } from './test-companion-roster';
import { beforeEach, expect, test } from 'bun:test';
import { fakeStorage, installFakeIndexedDB } from './test-indexeddb';
import type { BrowserApi } from './client';
import { BrowserSource } from './source';
import { identity, sign } from './storage';
import { joinProof, newJoinKey, verifyJoinProof } from './join-proof';
import { encodeSecret, newSecret, pairBindKey } from './pairing';
import { SYNC_KEY } from './desktop-join';
import { phoneKeys } from './phone-pairing';
import { DEVICE_CODE, DEVICE_CODE_LOOKUP, MAX_CODE_REQUESTS, deviceCodeKeys, deviceCodeRequest, newDeviceCode, newDeviceCodeAsk, verifyDeviceCodeProof } from './device-code';
import { verifyCompanionAttestation } from './companion-attest';
import { keptDeviceCode, ownRequestView } from './device-code-view';
import { deviceId, type RoomStatus } from './protocol';

installFakeIndexedDB();
beforeEach(() => { fakeStorage.records.clear(); });

/** A source whose room service answers `answer` and records what it was sent, with a room engine recording vouches. */
function sourceWith(answer: (action: string, payload: Record<string, unknown>) => Record<string, unknown>) {
  const sent: { action: string; payload: Record<string, unknown> }[] = [];
  const vouches: unknown[] = [], confirmed: string[][] = [];
  const api = { command: async (action: string, _room: string, payload: Record<string, unknown> = {}) => { sent.push({ action, payload }); return answer(action, payload); } } as unknown as BrowserApi;
  const source = new BrowserSource(api, 15, 100, 15);
  const roomId = crypto.randomUUID();
  (source as unknown as { openPeers: Map<string, unknown> }).openPeers.set(roomId, {
    vouch: async (v: unknown) => { vouches.push(v); },
    // This device as its verified roster lists it (a test turns it off to play a device with no roster).
    ownMember: () => 'm-self',
    requestDevice: () => undefined,
    newAgentLinkKey: () => 'K'.repeat(43),
    confirmDevices: async (devices: { id: string }[]) => { confirmed.push(devices.map(d => d.id)); },
  });
  return { source, roomId, sent, vouches, confirmed };
}

test("a join request carries the proof made with the room link's secret, and never the secret", async () => {
  const { source, roomId, sent } = sourceWith(() => ({}));
  const key = newJoinKey();
  await source.command('request', roomId, { name: 'Sam', kind: 'person', joinKey: key });
  expect(sent[0]!.payload.joinKey).toBeUndefined();
  expect(JSON.stringify(sent[0]!.payload)).not.toContain(key);
  expect(await verifyJoinProof(key, roomId, (await identity()).publicKey, sent[0]!.payload.proof)).toBe(true);
});

test('a pairing link with only the key whose words the person compared, and no key to check a proof under, is not made: nothing is sent or vouched for', async () => {
  const phone = { id: 'a'.repeat(64), publicKey: 'phone-key' };
  const { source, roomId, sent, vouches } = sourceWith(action => action === 'link' ? { admitted: true, linked: phone } : {});
  // Matching words are no proof, and every current app and phone proves its key: there is nothing unproven to link.
  for (const payload of [{ pairing: 'secret', expectKey: 'phone-key' }, { pairing: 'secret' }, { pairing: 'secret', bindKey: 'not a key' }]) {
    await expect(source.command('link', roomId, payload)).rejects.toMatchObject({ code: 'pairing-proof-failed' });
  }
  await Bun.sleep(1);
  expect(sent).toEqual([]);
  expect(vouches).toEqual([]);
});

const newKey = async () => {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('base64');
  return { id: await deviceId(publicKey), publicKey };
};

test('a phone link is vouched for as checked only when the phone proves its key under the bind key; a swapped key, a copied proof, another room or none is reported, and vouches for nothing', async () => {
  const n = newSecret(), { link: l, bind } = await phoneKeys(n);
  const phone = await newKey(), planted = await newKey();
  let linked: Record<string, unknown> = {};
  const { source, roomId, sent, vouches } = sourceWith(action => action === 'link' ? { admitted: true, linked } : {});
  const otherRoom = crypto.randomUUID();
  const phoneProof = await joinProof(bind, roomId, phone.publicKey);
  for (const given of [
    { ...planted, joinProof: phoneProof }, { ...planted, joinProof: await joinProof(l, roomId, planted.publicKey) }, planted,
    { ...phone, joinProof: await joinProof(bind, otherRoom, phone.publicKey) }, phone, { ...phone, id: planted.id, joinProof: phoneProof },
  ]) {
    linked = given;
    await expect(source.command('link', roomId, { pairing: l, phone: true, bindKey: bind, expectKey: given.publicKey })).rejects.toMatchObject({ code: 'device-code-unverified' });
  }
  // The phone's own proof, but the words the person compared were the service's key: not this phone, and not vouched for.
  linked = { ...phone, joinProof: phoneProof };
  await expect(source.command('link', roomId, { pairing: l, phone: true, bindKey: bind, expectKey: planted.publicKey })).rejects.toMatchObject({ code: 'device-code-unverified' });
  await Bun.sleep(1);
  expect(vouches).toEqual([]);
  // The phone's key with its proof: checked. The bind key never goes to the service; the link secret does, N never.
  await source.command('link', roomId, { pairing: l, phone: true, bindKey: bind, expectKey: phone.publicKey });
  await Bun.sleep(1);
  expect(vouches).toEqual([{ device: { id: phone.id, publicKey: phone.publicKey }, decided: true, bound: true }]);
  const wire = JSON.stringify(sent.map(c => c.payload));
  expect(wire).not.toContain(bind);
  expect(wire).not.toContain(Buffer.from(n).toString('base64url'));
  expect(sent.at(-1)!.payload).toEqual({ pairing: l, phone: true });
  // A phone link without the bind key is not made at all: nothing is sent.
  const before = sent.length;
  await expect(source.command('link', roomId, { pairing: l, phone: true, expectKey: phone.publicKey })).rejects.toMatchObject({ code: 'pairing-proof-failed' });
  expect(sent).toHaveLength(before);
  // Previewing and withdrawing need no bind key and vouch for nothing.
  await source.command('link', roomId, { pairing: l, phone: true, preview: true });
  await source.command('link', roomId, { pairing: l, phone: true, revoke: true });
  expect(sent.length).toBe(before + 2);
});

test('a proven phone that waits for the host gets a statement from this device for exactly its key; an unproven one gets none', async () => {
  const n = newSecret(), { link: l, bind } = await phoneKeys(n);
  const phone = await newKey(), planted = await newKey();
  let linked: Record<string, unknown> = {};
  const { source, roomId, sent, vouches } = sourceWith(action => action === 'link' ? { admitted: false, linked } : {});
  (source as unknown as { openPeers: Map<string, Record<string, unknown>> }).openPeers.get(roomId)!.ownMember = () => 'm-sam';
  linked = { ...planted, joinProof: await joinProof(bind, roomId, phone.publicKey) };
  await expect(source.command('link', roomId, { pairing: l, phone: true, bindKey: bind })).rejects.toMatchObject({ code: 'device-code-unverified' });
  expect(sent.some(c => c.payload.attest)).toBe(false);
  linked = { ...phone, requestId: 'request-1', joinProof: await joinProof(bind, roomId, phone.publicKey) };
  expect(await source.command('link', roomId, { pairing: l, phone: true, bindKey: bind })).toMatchObject({ admitted: false });
  const attest = sent.at(-1)!.payload.attest as { device: string; at: number; sig: string };
  expect(attest.device).toBe(phone.id);
  const me = await identity();
  const request = { id: 'request-1', kind: 'companion', device: phone, linkedMemberId: 'm-sam', attestation: { by: me.id, at: attest.at, sig: attest.sig } };
  const trusted = await companionRoster(roomId, 'm-sam', me, sign);
  expect(await verifyCompanionAttestation({ room: roomId, request, trusted, rosterVerified: true })).toBe(true);
  expect(await verifyCompanionAttestation({ room: roomId, request: { ...request, device: planted }, trusted, rosterVerified: true })).toBe(false);
  // Waiting for the host, nothing is vouched for by this device.
  await Bun.sleep(1);
  expect(vouches).toEqual([]);
});

test('a proven link from a device with no verified roster that lists it vouches for nothing, signs nothing, and says linked but not verified', async () => {
  const n = newSecret(), { link: l, bind } = await phoneKeys(n);
  const phone = await newKey();
  let admitted = true;
  const { source, roomId, sent, vouches } = sourceWith(action => action === 'link' ? { admitted, linked: { ...phone, requestId: 'request-1', joinProof: proof } } : {});
  const proof = await joinProof(bind, roomId, phone.publicKey);
  (source as unknown as { openPeers: Map<string, Record<string, unknown>> }).openPeers.get(roomId)!.ownMember = () => undefined;
  for (const waiting of [false, true]) {
    admitted = !waiting;
    await expect(source.command('link', roomId, { pairing: l, phone: true, bindKey: bind, expectKey: phone.publicKey })).rejects.toMatchObject({ code: 'device-code-unverified' });
  }
  await Bun.sleep(1);
  expect(vouches).toEqual([]);
  expect(sent.some(c => c.payload.attest)).toBe(false);
});

test('a phone linked into a room not open on this device is reported as linked but not confirmed, never as joined', async () => {
  const n = newSecret(), { link: l, bind } = await phoneKeys(n);
  const phone = await newKey();
  let admitted = true;
  const { source, roomId, sent } = sourceWith(action => action === 'link' ? { admitted, linked: { ...phone, requestId: 'request-1', joinProof: proof } } : {});
  const proof = await joinProof(bind, roomId, phone.publicKey);
  (source as unknown as { openPeers: Map<string, unknown> }).openPeers.clear();
  for (const waiting of [false, true]) {
    admitted = !waiting;
    await expect(source.command('link', roomId, { pairing: l, phone: true, bindKey: bind, expectKey: phone.publicKey })).rejects.toMatchObject({ code: 'device-linked-room-closed' });
  }
  expect(sent.some(c => c.payload.attest)).toBe(false);
  // A link that linked nothing is still only "not found" or the service's answer, as before.
  const { source: other, roomId: otherRoom } = sourceWith(action => action === 'link' ? { admitted: true } : {});
  (other as unknown as { openPeers: Map<string, unknown> }).openPeers.clear();
  await expect(other.command('link', otherRoom, { pairing: l, phone: true, bindKey: bind })).rejects.toMatchObject({ code: 'device-code-unverified' });
});

test("an agent link's secret goes to the page and the link's vouch, never to the room service; the host's confirmation stays local", async () => {
  const { source, roomId, sent, vouches, confirmed } = sourceWith(action => action === 'agent-invite' ? { token: 't'.repeat(43), joinKey: `${'S'.repeat(43)}&h=${'cd'.repeat(16)}` } : {});
  // The service's answer carries a secret of its own (one it knows, with a pin of its own after it): never used.
  const answer = await source.command('agent-invite', roomId, { name: 'Bot' });
  expect(answer.joinKey).toBe('K'.repeat(43));
  expect(JSON.stringify(sent)).not.toContain('K'.repeat(43));
  await Bun.sleep(1);
  expect(vouches).toEqual([{ agentLink: { name: 'Bot', key: 'K'.repeat(43) } }]);
  // Each device with the key and the member it was shown under; one without a member is not confirmed.
  await source.command('trust-confirm', roomId, { devices: [{ id: 'd1', publicKey: 'k1', member: { memberId: 'm1', role: 'human' } }, { id: 'd4', publicKey: 'k4' }, { id: 2 }, 'd3'] });
  expect(confirmed).toEqual([['d1']]);
  expect(sent.some(s => s.action === 'trust-confirm')).toBe(false);
});

test("a link secret in the service's answer is dropped when this device makes none", async () => {
  const { source, roomId } = sourceWith(action => action === 'agent-invite' ? { token: 't'.repeat(43), joinKey: 'S'.repeat(43) } : {});
  (source as unknown as { openPeers: Map<string, unknown> }).openPeers.clear();
  const answer = await source.command('agent-invite', roomId, { name: 'Bot' });
  expect(answer.joinKey).toBeUndefined();
  expect(answer.token).toBe('t'.repeat(43));
});

test("the desktop app linked under the key its proof binds is vouched for as checked; a swapped key, a missing proof or an id that is not the key's hash is refused, and the page never gets that device", async () => {
  const sync = crypto.getRandomValues(new Uint8Array(32));
  const app = await newKey();
  let linked: Record<string, unknown> = app;
  const { source, roomId, sent, vouches } = sourceWith(action => action === 'link' ? { admitted: true, linked } : {});
  const bindKey = await pairBindKey(sync, roomId);
  // The app's request carried the proof for its own key under the bind key; the service hands it back with the link.
  linked = { ...app, joinProof: await joinProof(bindKey, roomId, app.publicKey) };
  await source.command('link', roomId, { pairing: 'secret', bindKey });
  expect(JSON.stringify(sent[0]!.payload)).not.toContain(bindKey);
  await Bun.sleep(1);
  expect(vouches).toEqual([{ device: app, decided: true, bound: true }]);
  const appProof = linked.joinProof;
  const refused = async () => {
    await expect(source.command('link', roomId, { pairing: 'secret', bindKey })).rejects.toMatchObject({ code: 'device-code-unverified' });
    await Bun.sleep(1);
  };
  // The app's own key with no proof, as an app from the release asks (or as a service that strips the proof makes it
  // look): refused, and nothing is vouched for. Every current app proves its key; there is no unproven path.
  linked = app;
  await refused();
  expect(vouches).toHaveLength(1);
  // The service links a key of its own, with the app's proof copied, a proof it made under the pairing secret it saw,
  // or no proof at all; or answers with no device: refused, nothing is vouched for.
  const planted = await newKey();
  for (const joinProofGiven of [appProof, await joinProof(newJoinKey(), roomId, planted.publicKey), undefined]) {
    linked = { ...planted, ...(joinProofGiven ? { joinProof: joinProofGiven } : {}) };
    await refused();
  }
  // The app's own key and proof, under another device's id (the planted one, or one that is no key's hash): the id is
  // what the page shows and a vouch certifies, so the link is refused.
  for (const id of [planted.id, 'c'.repeat(64)]) {
    linked = { id, publicKey: app.publicKey, joinProof: await joinProof(bindKey, roomId, app.publicKey) };
    await refused();
  }
  // The same while the app waits for the host: refused, never handed to the page.
  linked = { id: planted.id, publicKey: app.publicKey, joinProof: await joinProof(bindKey, roomId, app.publicKey) };
  const waiting = sourceWith(action => action === 'link' ? { admitted: false, linked } : {});
  await expect(waiting.source.command('link', waiting.roomId, { pairing: 'secret', bindKey: await pairBindKey(sync, waiting.roomId) })).rejects.toMatchObject({ code: 'device-code-unverified' });
  expect(vouches).toHaveLength(1);
});

test("a request the host admits is vouched for only under the key it was shown with", async () => {
  const shown = { id: 'e'.repeat(64), publicKey: 'shown-key' };
  let current = shown;
  const { source, roomId, sent, vouches } = sourceWith(() => ({}));
  const peers = (source as unknown as { openPeers: Map<string, Record<string, unknown>> }).openPeers.get(roomId)!;
  peers.requestDevice = () => ({ ...current, member: { role: 'human' } });
  await source.command('decide', roomId, { requestId: 'r1', admit: true, expectKey: 'shown-key' });
  expect(sent[0]!.payload.expectKey).toBeUndefined();
  await Bun.sleep(1);
  expect(vouches).toEqual([{ device: { ...shown, member: { role: 'human' } }, decided: true, member: { role: 'human' } }]);
  // By the time the host clicks, the service lists another key under the request: admitted by the service, not vouched for.
  current = { id: 'f'.repeat(64), publicKey: 'swapped-key' };
  await source.command('decide', roomId, { requestId: 'r1', admit: true, expectKey: 'shown-key' });
  await Bun.sleep(1);
  expect(vouches).toHaveLength(1);
});

test('history for newcomers changes only through a room engine that signs the roster: without one the room service is never asked', async () => {
  const { source, roomId, sent } = sourceWith(() => ({}));
  // The engine here has no setNewcomers (a source without live peers, or one not wired for it).
  await expect(source.command('settings', roomId, { historyForNewcomers: true })).rejects.toMatchObject({ code: 'not-roster-host' });
  expect(sent).toHaveLength(0);
  // With no engine at all for the room, the same.
  await expect(source.command('settings', crypto.randomUUID(), { historyForNewcomers: false })).rejects.toMatchObject({ code: 'not-roster-host' });
  expect(sent).toHaveLength(0);
  // Other settings go to the service as before.
  await source.command('settings', roomId, { floor: 'open' });
  expect(sent.map(s => s.action)).toEqual(['settings']);
});

test('a room engine signs the setting first, and a refusal keeps it from the room service', async () => {
  const signed: string[] = [];
  let host = true;
  const { source, roomId, sent } = sourceWith(() => ({}));
  const peers = (source as unknown as { openPeers: Map<string, Record<string, unknown>> }).openPeers.get(roomId)!;
  peers.setNewcomers = async (mode: string) => {
    if (!host) throw Object.assign(new Error('Not the roster host.'), { code: 'not-roster-host' });
    signed.push(mode);
  };
  await source.command('settings', roomId, { historyForNewcomers: true });
  expect(signed).toEqual(['since']);
  expect(sent).toHaveLength(1);
  // The three choices by name; a room service from before them reads the on or off beside it.
  await source.command('settings', roomId, { newcomers: 'all' });
  expect(signed).toEqual(['since', 'all']);
  expect(sent[1]!.payload).toMatchObject({ newcomers: 'all', historyForNewcomers: true });
  host = false;
  await expect(source.command('settings', roomId, { historyForNewcomers: false })).rejects.toMatchObject({ code: 'not-roster-host' });
  expect(sent).toHaveLength(2);
});

test("while the host records no admission (its first roster from this release not taken yet), it admits, links and adds no agent link, before the room service hears of it; another person's device links, unvouched", async () => {
  const shown = await newKey();
  const { link, bind } = await phoneKeys(newSecret());
  let joinProofForRoom = '';
  const { source, roomId, sent, vouches } = sourceWith(action => action === 'link' ? { admitted: true, linked: { ...shown, joinProof: joinProofForRoom } } : action === 'agent-invite' ? { token: 't'.repeat(43) } : {});
  const engine = (source as unknown as { openPeers: Map<string, Record<string, unknown>> }).openPeers.get(roomId)!;
  joinProofForRoom = await joinProof(bind, roomId, shown.publicKey);
  let host = true;
  Object.assign(engine, {
    requestDevice: () => ({ ...shown, member: { role: 'human' } }),
    admissionsPaused: () => true,
    ownMember: () => undefined,
    refusesAdmission: () => host,
    // As BrowserPeers.vouch: nothing is recorded while admissions are paused.
    vouch: async () => {},
  });
  for (const [action, payload] of [['decide', { requestId: 'r1', admit: true }], ['agent-invite', { name: 'Bot' }], ['link', { pairing: 'secret', expectKey: 'shown-key' }], ['link', { code: '0123456789abcdef' }]] as const) {
    const refused = await source.command(action, roomId, payload).then(() => undefined, (e: unknown) => e);
    expect(refused).toMatchObject({ code: 'admission-roster-upgrading', message: 'The room’s device list is being upgraded. Try again in a moment.' });
  }
  await expect(source.command('trust-confirm', roomId, { devices: [] })).rejects.toMatchObject({ code: 'admission-roster-upgrading' });
  expect(sent).toEqual([]);
  // Declining and cancelling an agent link go ahead.
  await source.command('decide', roomId, { requestId: 'r1', admit: false });
  await source.command('agent-invite', roomId, { replaceMemberId: 'm-bot', cancel: true });
  // Another person's device links its own device and adds its agent link, unvouched.
  host = false;
  await expect(source.command('link', roomId, { pairing: link, bindKey: bind, expectKey: shown.publicKey })).rejects.toMatchObject({ code: 'device-code-unverified' });
  await source.command('agent-invite', roomId, { name: 'Bot' });
  expect(sent.map(s => s.action)).toEqual(['decide', 'agent-invite', 'link', 'agent-invite']);
  expect(vouches).toEqual([]);
});

type Kept = { code: string; salt: string; at: number };
// The source keeps and shows this device's code through device-code-view.ts, loaded on first use.
const codeKept = (_source: BrowserSource, deviceId: string, roomId: string): Promise<Kept | undefined> => keptDeviceCode(deviceId, roomId);
const ownView = (_source: BrowserSource, deviceId: string, roomId: string, status: Record<string, unknown>, now?: number) =>
  ownRequestView(deviceId, roomId, status as unknown as RoomStatus, now);

test('a companion makes its device code itself: the request carries what it derives and a room link proof in its own field, never the code', async () => {
  const { source, roomId, sent } = sourceWith(() => ({}));
  const self = await identity();
  const linkKey = newJoinKey();
  await source.command('request', roomId, { name: 'Companion device', kind: 'companion', joinKey: linkKey });
  const kept = (await codeKept(source, self.id, roomId))!;
  expect(kept.code).toMatch(DEVICE_CODE);
  const payload = sent[0]!.payload;
  expect(payload.code).toBeUndefined();
  expect(JSON.stringify(sent)).not.toContain(kept.code);
  expect(payload).toMatchObject({ codeSalt: kept.salt, codeAt: kept.at });
  expect(payload.lookup).toMatch(DEVICE_CODE_LOOKUP);
  const keys = await deviceCodeKeys(kept.code, { roomId, publicKey: self.publicKey, at: kept.at, salt: kept.salt });
  expect(payload.lookup).toBe(keys.lookup);
  expect(await verifyDeviceCodeProof(keys.proofKey, roomId, self.publicKey, payload.codeProof)).toBe(true);
  // The room link's proof goes beside it, so the host still sees the request came by its own link.
  expect(await verifyJoinProof(linkKey, roomId, self.publicKey, payload.proof)).toBe(true);
  // Kept on this device (a reload shows the same code), and each new request makes a new one.
  expect(await codeKept(new BrowserSource({} as BrowserApi), self.id, roomId)).toEqual(kept);
  await source.command('request', roomId, { name: 'Companion device', kind: 'companion' });
  expect((await codeKept(source, self.id, roomId))!.code).not.toBe(kept.code);
  // A person's request carries no code.
  await source.command('request', roomId, { name: 'Sam', kind: 'person' });
  expect(sent.at(-1)!.payload.lookup).toBeUndefined();
});

test('a companion keeps a new code only once the room service took the request: a failed request leaves the code shown before', async () => {
  let refuse = false;
  const { source, roomId } = sourceWith(action => { if (action === 'request' && refuse) throw new Error('offline'); return {}; });
  const self = await identity();
  await source.command('request', roomId, { name: 'Companion device', kind: 'companion' });
  const kept = await codeKept(source, self.id, roomId);
  refuse = true;
  await expect(source.command('request', roomId, { name: 'Companion device', kind: 'companion' })).rejects.toThrow('offline');
  expect(await codeKept(source, self.id, roomId)).toEqual(kept);
});

test('the companion stops showing its code after ten minutes by its own clock, however long the service says the request waits', async () => {
  const { source, roomId } = sourceWith(() => ({}));
  const self = await identity();
  await source.command('request', roomId, { name: 'Companion device', kind: 'companion' });
  const kept = (await codeKept(source, self.id, roomId))!;
  const pending = { roomId, request: { id: 'r', kind: 'companion', state: 'pending', expiresAt: kept.at + 3_600_000, device: {}, name: 'x', code: 'ffffffffffffffff' } };
  // The service's own code is dropped; this device's is shown.
  expect((await ownView(source, self.id, roomId, pending, kept.at + 1_000)).request).toMatchObject({ state: 'pending', code: kept.code });
  // Ten minutes later by this clock: expired here, with no code, though the service still reports it pending.
  const later = (await ownView(source, self.id, roomId, pending, kept.at + 10 * 60_000)).request!;
  expect(later.state).toBe('expired');
  expect(later.code).toBeUndefined();
  // Linked by a person (it waits for the host now): no code either way.
  expect((await ownView(source, self.id, roomId, { ...pending, request: { ...pending.request, linkedMemberId: 'm' } }, kept.at + 1_000)).request!.code).toBeUndefined();
});

test('the kept code is forgotten on a request under a pairing secret, on admission and when the room is forgotten', async () => {
  const { source, roomId } = sourceWith(() => ({}));
  const self = await identity();
  const pending = { roomId, request: { id: 'r', kind: 'companion', state: 'pending', expiresAt: Date.now() + 600_000, device: {}, name: 'x' } };
  // Under a pairing secret (the service strips the pairing from the status): the earlier code is not shown beside it.
  await source.command('request', roomId, { name: 'Companion device', kind: 'companion' });
  await source.command('request', roomId, { name: 'Companion device', kind: 'companion', pairing: 'a'.repeat(64) });
  expect(await codeKept(source, self.id, roomId)).toBeUndefined();
  expect((await ownView(source, self.id, roomId, pending)).request!.code).toBeUndefined();
  // Admitted.
  await source.command('request', roomId, { name: 'Companion device', kind: 'companion' });
  expect(await codeKept(source, self.id, roomId)).toBeDefined();
  await ownView(source, self.id, roomId, { roomId, memberId: 'm' });
  expect(await codeKept(source, self.id, roomId)).toBeUndefined();
  // The room forgotten on this browser.
  await source.command('request', roomId, { name: 'Companion device', kind: 'companion' });
  await source.forget(roomId);
  await Bun.sleep(5);
  expect(await codeKept(source, self.id, roomId)).toBeUndefined();
});

/** A device whose id is the hash of its key, as every device id is. */
async function keyed(name: string) {
  const publicKey = btoa(`device key ${name}`);
  return { id: await deviceId(publicKey), publicKey };
}

/** A room service for links by code: it lists the waiting requests and links by lookup; `answer` may swap what it says. */
function codeService(roomId: string, devices: { id: string; publicKey: string; ask: Kept }[]) {
  const attested: unknown[] = [];
  let answer: ((lookups: string[]) => Promise<Record<string, unknown>>) | undefined;
  const listed = () => devices.map(d => ({ deviceId: d.id, publicKey: d.publicKey, salt: d.ask.salt, at: d.ask.at }));
  const honest = async (lookups: string[]) => {
    for (const d of devices) {
      const asked = await deviceCodeRequest(d.ask, roomId, d.publicKey);
      if (lookups.includes(asked.lookup)) return { admitted: true, linked: { id: d.id, publicKey: d.publicKey, codeProof: asked.codeProof } };
    }
    throw Object.assign(new Error('Device code not found or expired.'), { status: 404, code: 'device-code-not-found' });
  };
  return {
    attested, listed,
    swap(next: typeof answer) { answer = next; },
    handle: async (action: string, payload: Record<string, unknown>) => {
      if (action !== 'link') return {};
      if (payload.codeRequests === true) return { codeRequests: listed() };
      if (payload.attest) { attested.push(payload.attest); return {}; }
      return (answer ?? honest)(payload.lookups as string[]);
    },
  };
}

test('a typed device code links by the lookups it makes for the waiting requests and vouches only for the key its device proved; anything else warns the person', async () => {
  const phone = { ...await keyed('phone'), ask: newDeviceCodeAsk() };
  const planted = await keyed('planted');
  const service = codeService('', []);
  let svc = service;
  const { source, roomId, sent, vouches } = sourceWith((action, payload) => svc.handle(action, payload) as unknown as Record<string, unknown>);
  svc = codeService(roomId, [phone, { ...await keyed('other'), ask: newDeviceCodeAsk() }]);
  const asked = await deviceCodeRequest(phone.ask, roomId, phone.publicKey);
  // Typed in upper case with spaces: the same code.
  await source.command('link', roomId, { code: ` ${phone.ask.code.slice(0, 8).toUpperCase()} ${phone.ask.code.slice(8)} ` });
  expect(sent[0]!.payload).toEqual({ codeRequests: true });
  expect((sent[1]!.payload.lookups as string[])).toContain(asked.lookup);
  expect((sent[1]!.payload.lookups as string[])).toHaveLength(2);
  expect(JSON.stringify(sent)).not.toContain(phone.ask.code);
  await Bun.sleep(1);
  expect(vouches).toEqual([{ device: { id: phone.id, publicKey: phone.publicKey }, decided: true, bound: true }]);
  const other = await deviceCodeRequest(newDeviceCodeAsk(), roomId, planted.publicKey);
  const elsewhere = await deviceCodeRequest(phone.ask, crypto.randomUUID(), phone.publicKey);
  const unverified: [string, Record<string, unknown>][] = [
    ['a swapped key', { admitted: true, linked: { ...planted, codeProof: asked.codeProof } }],
    ['a proof copied from another request', { admitted: true, linked: { ...planted, codeProof: other.codeProof } }],
    ['the right device with a proof for the same code in another room', { admitted: true, linked: { id: phone.id, publicKey: phone.publicKey, codeProof: elsewhere.codeProof } }],
    ['no proof', { admitted: true, linked: { id: phone.id, publicKey: phone.publicKey } }],
    ['no linked device', { admitted: true }],
    ['a device waiting for the host, swapped', { admitted: false, linked: { ...planted, codeProof: asked.codeProof } }],
    ['the right key and proof under another device id', { admitted: true, linked: { id: planted.id, publicKey: phone.publicKey, codeProof: asked.codeProof } }],
  ];
  for (const [, given] of unverified) {
    svc.swap(async () => given);
    await expect(source.command('link', roomId, { code: phone.ask.code })).rejects.toMatchObject({ code: 'device-code-unverified' });
  }
  svc.swap(undefined);
  // A wrong code: the honest service finds nothing, and that is a code not found.
  await expect(source.command('link', roomId, { code: newDeviceCode() })).rejects.toMatchObject({ code: 'device-code-not-found' });
  await Bun.sleep(1);
  expect(vouches).toHaveLength(1);
  // Something that is not a code never reaches the room service.
  const before = sent.length;
  await expect(source.command('link', roomId, { code: 'not a code' })).rejects.toMatchObject({ code: 'device-code-not-found' });
  expect(sent).toHaveLength(before);
});

test('a service that lists more waiting codes than the bound, or only stale ones, links nothing', async () => {
  let listed: unknown[] = [];
  const { source, roomId, sent } = sourceWith((action, payload) => action === 'link' && payload.codeRequests ? { codeRequests: listed } : { admitted: true });
  const ask = newDeviceCodeAsk();
  listed = Array.from({ length: MAX_CODE_REQUESTS + 1 }, (_, i) => ({ deviceId: `d${i}`, publicKey: `k${i}`, salt: newDeviceCodeAsk().salt, at: Date.now() }));
  await expect(source.command('link', roomId, { code: ask.code })).rejects.toMatchObject({ code: 'device-code-not-found' });
  listed = [{ deviceId: 'd', publicKey: 'k', salt: ask.salt, at: Date.now() - 30 * 60_000 }];
  await expect(source.command('link', roomId, { code: ask.code })).rejects.toMatchObject({ code: 'device-code-not-found' });
  expect(sent.filter(s => s.payload.lookups)).toHaveLength(0);
});

test('a page payload with what a code derives, without the code, is refused and never linked unbound', async () => {
  const { source, roomId, sent } = sourceWith(() => ({ admitted: true, linked: { id: 'd'.repeat(64), publicKey: 'planted-key' } }));
  for (const payload of [{ lookup: 'a'.repeat(64) }, { lookups: ['a'.repeat(64)] }, { codeRequests: true }, { attest: { device: 'x', at: 1, sig: 's' } }]) {
    await expect(source.command('link', roomId, payload)).rejects.toMatchObject({ code: 'device-code-not-found' });
  }
  await expect(source.command('request', roomId, { kind: 'person', name: 'Sam', codeProof: 'a'.repeat(64) })).rejects.toMatchObject({ code: 'device-code-not-found' });
  expect(sent).toHaveLength(0);
});

test('a proven device waiting for the host is not vouched for, and this device signs a statement for exactly that request, key, member and room', async () => {
  const phone = { ...await keyed('phone'), ask: newDeviceCodeAsk() };
  let svc = codeService('', []);
  const { source, roomId, vouches } = sourceWith((action, payload) => svc.handle(action, payload) as unknown as Record<string, unknown>);
  svc = codeService(roomId, [phone]);
  const asked = await deviceCodeRequest(phone.ask, roomId, phone.publicKey);
  svc.swap(async () => ({ admitted: false, linked: { id: phone.id, publicKey: phone.publicKey, requestId: 'request-1', codeProof: asked.codeProof } }));
  const peers = (source as unknown as { openPeers: Map<string, Record<string, unknown>> }).openPeers.get(roomId)!;
  peers.ownMember = () => 'member-sam';
  await source.command('link', roomId, { code: phone.ask.code });
  await Bun.sleep(1);
  expect(vouches).toHaveLength(0);
  expect(svc.attested).toHaveLength(1);
  const sent = svc.attested[0] as { device: string; at: number; sig: string };
  expect(sent.device).toBe(phone.id);
  const self = await identity();
  const request = { id: 'request-1', kind: 'companion', device: { id: phone.id, publicKey: phone.publicKey }, linkedMemberId: 'member-sam', attestation: { by: self.id, at: sent.at, sig: sent.sig } };
  const trusted = await companionRoster(roomId, 'member-sam', self, sign);
  expect(await verifyCompanionAttestation({ room: roomId, request, trusted, rosterVerified: true })).toBe(true);
  // Replayed for another request, another key, another member or another room: verifies for nothing.
  expect(await verifyCompanionAttestation({ room: roomId, request: { ...request, id: 'request-2' }, trusted, rosterVerified: true })).toBe(false);
  expect(await verifyCompanionAttestation({ room: roomId, request: { ...request, device: await keyed('planted') }, trusted, rosterVerified: true })).toBe(false);
  expect(await verifyCompanionAttestation({ room: roomId, request: { ...request, linkedMemberId: 'member-kim' }, trusted: await companionRoster(roomId, 'member-kim', self, sign), rosterVerified: true })).toBe(false);
  expect(await verifyCompanionAttestation({ room: crypto.randomUUID(), request, trusted, rosterVerified: true })).toBe(false);
  // Without a verified roster, or signed by a device the roster does not list under that member: nothing.
  expect(await verifyCompanionAttestation({ room: roomId, request, trusted, rosterVerified: false })).toBe(false);
  expect(await verifyCompanionAttestation({ room: roomId, request, trusted: await companionRoster(roomId, 'member-kim', self, sign), rosterVerified: true })).toBe(false);
  // A service answer that names no request gets no statement.
  svc.swap(async () => ({ admitted: false, linked: { id: phone.id, publicKey: phone.publicKey, codeProof: asked.codeProof } }));
  await source.command('link', roomId, { code: phone.ask.code });
  expect(svc.attested).toHaveLength(1);
});

test('the host admits a companion of a member as confirmed only on a statement it checked; otherwise by hand, for the key shown, unbound', async () => {
  const shown = { id: 'e'.repeat(64), publicKey: 'shown-key' };
  let attested = true;
  const { source, roomId, vouches } = sourceWith(() => ({}));
  const peers = (source as unknown as { openPeers: Map<string, Record<string, unknown>> }).openPeers.get(roomId)!;
  const member = { role: 'human', memberId: 'member-sam' };
  peers.requestDevice = () => ({ ...shown, member, companion: true, ...(attested ? { attested: true } : {}) });
  await source.command('decide', roomId, { requestId: 'r1', admit: true, expectKey: 'shown-key' });
  await Bun.sleep(1);
  expect(vouches.at(-1)).toMatchObject({ decided: true, bound: true, member });
  attested = false;
  // Without the fingerprint shown, an unconfirmed companion is not vouched for at all; with it, by hand and unbound.
  await source.command('decide', roomId, { requestId: 'r1', admit: true });
  await Bun.sleep(1);
  expect(vouches).toHaveLength(1);
  await source.command('decide', roomId, { requestId: 'r1', admit: true, expectKey: 'shown-key' });
  await Bun.sleep(1);
  expect(vouches).toHaveLength(2);
  expect(vouches.at(-1)).toEqual({ device: { ...shown, member, companion: true }, decided: true, member });
});

test('a device removal reaches the service when the browser cannot read local pairing storage', async () => {
  const { source, roomId, sent } = sourceWith(() => ({}));
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const id = 'a'.repeat(64);
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() { throw new DOMException('Storage is unavailable', 'SecurityError'); },
  });
  try {
    await source.command('remove', roomId, { deviceId: id });
    expect(sent).toContainEqual({ action: 'remove', payload: { deviceId: id } });
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});

test('removing the desktop app this browser paired with deletes its sync key and pinned key; removing any other device keeps them', async () => {
  const store = new Map<string, string>();
  const real = (globalThis as { localStorage?: unknown }).localStorage;
  (globalThis as { localStorage?: unknown }).localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
  try {
    const app = await newKey(), other = await newKey();
    const kept = JSON.stringify({ device: 'a'.repeat(64), key: encodeSecret(newSecret()), app: app.publicKey });
    store.set(SYNC_KEY, kept);
    const { source, roomId } = sourceWith(() => ({}));
    await source.command('remove', roomId, { deviceId: other.id });
    await source.command('remove', roomId, { memberId: 'm-other' });
    expect(store.get(SYNC_KEY)).toBe(kept);
    // Even if the room service refuses the removal: the person asked, so no later link under that key is made from here.
    const refusing = sourceWith(() => { throw Object.assign(new Error('no'), { status: 409 }); });
    await expect(refusing.source.command('remove', refusing.roomId, { deviceId: app.id })).rejects.toThrow();
    expect(store.has(SYNC_KEY)).toBe(false);
    // A pairing from before the pin names no app: a removal keeps it (the next checked link pins it).
    const unpinned = JSON.stringify({ device: 'a'.repeat(64), key: encodeSecret(newSecret()) });
    store.set(SYNC_KEY, unpinned);
    await source.command('remove', roomId, { deviceId: app.id });
    expect(store.get(SYNC_KEY)).toBe(unpinned);
  } finally { (globalThis as { localStorage?: unknown }).localStorage = real; }
});
