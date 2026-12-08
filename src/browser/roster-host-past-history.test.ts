import { beforeEach, expect, test } from 'bun:test';
import { fakeStorage, installFakeIndexedDB } from './test-indexeddb';
import { BrowserPeers } from './peers';
import { claimFence, identity as browserIdentity, sign as browserSign } from './storage';
import { exportRawPublicKey, generateEncKeyPair, signEncBinding, signRoster, type RosterBody, type SignedRoster } from './relay-crypto';
import { signDeviceCapability } from './roster-crypto';

/**
 * A browser device that hosts the roster it holds, past the room service's history (rosterPastHistory): it signs no
 * roster, so it never ends its own hold by adopting one; a room link of its own takes its newest roster back.
 */

installFakeIndexedDB();
beforeEach(() => { fakeStorage.records.clear(); fakeStorage.failReads.clear(); fakeStorage.failWith = undefined; });

async function otherDev(roomId: string, memberId: string) {
  const keys = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])) as CryptoKeyPair;
  const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('base64');
  const id = Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(publicKey, 'base64'))).toString('hex');
  const sign = async (v: unknown) => Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, new TextEncoder().encode(JSON.stringify(v)))).toString('base64');
  const enc = await exportRawPublicKey((await generateEncKeyPair(false)).publicKey);
  return { id, publicKey, sign, enc, encVersion: 1, memberId,
    encSig: await signEncBinding(sign, { room: roomId, deviceId: id, enc, encVersion: 1 }),
    cap: await signDeviceCapability(sign, { room: roomId, deviceId: id, enc, encVersion: 1, at: 1 }) };
}

/** This device, hosting `v1`, which lists it, another member and X; `served` is what the room service serves. */
async function hostingDevice() {
  const roomId = crypto.randomUUID(), ownMember = crypto.randomUUID(), otherMember = crypto.randomUUID(), xMember = crypto.randomUUID();
  const me = await browserIdentity();
  const self = { id: me.id, publicKey: me.publicKey, sign: browserSign, enc: me.encPublicKey, encVersion: me.encVersion, memberId: ownMember,
    encSig: await signEncBinding(browserSign, { room: roomId, deviceId: me.id, enc: me.encPublicKey, encVersion: me.encVersion }),
    cap: await signDeviceCapability(browserSign, { room: roomId, deviceId: me.id, enc: me.encPublicKey, encVersion: me.encVersion, at: 1 }) };
  const other = await otherDev(roomId, otherMember), x = await otherDev(roomId, xMember);
  type D = typeof other;
  const entry = (d: D) => ({ id: d.id, memberId: d.memberId, sign: d.publicKey, enc: d.enc, encVersion: d.encVersion, encSig: d.encSig, cap: d.cap, role: 'human' as const });
  const body = (host: string, version: number, devs: D[], at: number, removed: { id: string; at: number; revoked: boolean }[] = []) =>
    ({ v: 1, room: roomId, version, prev: version === 1 ? '' : 'a'.repeat(64), at, host, devices: devs.map(entry).sort((a, b) => a.id.localeCompare(b.id)), removed } as RosterBody);
  const v1 = await signRoster(body(self.id, 1, [self as D, other, x], Date.now() - 20 * 60_000), browserSign);
  const published: SignedRoster[] = [];
  let served: SignedRoster = v1;
  const api = { command: async (action: string, _room: string, payload: any) => {
    // The rosters between the one this device holds and the one served are gone.
    if (action === 'roster-chain') return { steps: [{ roster: served }], complete: false };
    if (action === 'roster-publish') { published.push(payload.roster); throw Object.assign(new Error('A newer roster is already in place.'), { status: 409 }); }
    return {};
  } };
  const peers = new BrowserPeers(api as never, roomId, self.id, 's', () => {}, () => {}) as any;
  peers.fenced(await claimFence(`owner:${self.id}:${roomId}`));
  await peers.load();
  Object.assign(peers, { rosterAnchor: v1, verifiedRoster: v1, highestRosterVersion: 1, pinnedHost: self.id, rosterHistoryCache: [v1] });
  const rec = (d: D, s: string) => ({ id: d.id, publicKey: d.publicKey, label: 'd', memberId: d.memberId, admittedAt: 1, session: s, enc: d.enc, encVersion: d.encVersion, encSig: d.encSig, cap: d.cap });
  const status = () => ({ roomId, title: 'R', epoch: 'e', hostOnline: true, deviceId: self.id, memberId: ownMember, ownerId: ownMember, roster: served,
    members: [{ id: ownMember, name: 'Me', role: 'human' }, { id: otherMember, name: 'Other', role: 'human' }],
    devices: [rec(self as D, 's-self'), rec(other, 's-other')] });
  const settle = async () => { for (let i = 0; i < 25; i++) await Bun.sleep(20); };
  return { roomId, self, other, x, v1, peers, published, status, settle, body, entry,
    serve: (roster: SignedRoster) => { served = roster; } };
}

// Round 10 S1, inverted: the hold set as verifyIncomingRoster sets it for a device that does not host (a host is never
// given it: judgePastHistory ignores a roster under another key), and the host signs nothing while it lasts.
test('a host held as if its room changed host signs no roster, and stays held', async () => {
  const h = await hostingDevice();
  const newHost = await otherDev(h.roomId, crypto.randomUUID());
  h.serve(await signRoster(h.body(newHost.id, 5, [h.self as never, newHost], Date.now(), [{ id: h.x.id, at: Date.now() - 60_000, revoked: true }]), newHost.sign));
  h.peers.rosterHostChanged = { anchored: h.self.id, served: newHost.id };
  for (let i = 0; i < 2; i++) { await h.peers.update(h.status()); await h.settle(); }
  expect(h.published).toEqual([]);
  expect(h.peers.rosterHostChanged).toBeDefined();
  expect(h.peers.authorHeld()).toBe(true);
  expect(h.peers.rosterAnchor).toBe(h.v1);
  await h.peers.close();
});

// Round 10 P1 on a browser: the service serves a roster this device signed itself and no longer keeps (its own kept
// rosters fell behind), saying the ones in between are gone.
test('a host whose own newer roster the room service serves past its history signs none; a room link of its own takes that roster back', async () => {
  const h = await hostingDevice();
  const v5 = await signRoster(h.body(h.self.id, 5, [h.self as never, h.other], Date.now(), [{ id: h.x.id, at: Date.now() - 60_000, revoked: true }]), browserSign);
  h.serve(v5);
  for (let i = 0; i < 2; i++) { await h.peers.update(h.status()); await h.settle(); }
  expect(h.peers.rosterRelink).toBe(true);
  expect(h.published).toEqual([]);
  expect(h.peers.authorHeld()).toBe(true);
  expect(h.peers.trust.has(h.x.id)).toBe(true);
  // Its own room link, opened on this device: the roster it signed is taken back, X stays out, and the hold ends.
  h.peers.freshPin = h.self.id;
  h.peers.rosterCatchUp = undefined;
  await h.peers.update(h.status());
  await h.settle();
  expect(h.peers.rosterRelink).toBe(false);
  expect(h.peers.rosterHistoryCache.map((r: SignedRoster) => r.body.version)[0]).toBe(5);
  expect(h.peers.trust.has(h.x.id)).toBe(false);
  // Its host again, it signs on from that roster, never from the one it held before.
  expect(h.published.length).toBeGreaterThan(0);
  expect(h.published.every((r: SignedRoster) => r.body.version > 5 && !r.body.devices.some(d => d.id === h.x.id))).toBe(true);
  await h.peers.close();
});
