import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { fakeStorage, installFakeIndexedDB } from './test-indexeddb';
import { BrowserPeers } from './peers';
import { claimFence, identity, sign as localSign } from './storage';
import { buildHistoryHave, type HistoryPacket } from './history-sync';
import { peerHelloBody, verifyPeerHello, type PeerHelloView } from './peer-hello';
import {
  canonicalize, DEVICE_CAPABILITY_LEVEL, exportRawPublicKey, generateEncKeyPair, hasCapability, hashRosterBody, REQUIRED_DEVICE_CAPABILITY,
  signEncBinding, signRoster,
  type DeviceCapability, type MemberJoin, type RosterEntry, type SignedRoster,
} from './relay-crypto';
import { rosterUsable, signDelegatedEntry, signDeviceCapability, splitByCapability, verifyDelegatedRosterEntry, verifyDeviceCapability, verifyRoster } from './roster-crypto';
import { NO_ROSTER_CLAIM, TrustedDevices } from './roster-trust';
import { nextMemberJoins, stampAdmissions } from './roster-stamp';
import { acceptDelegations, listsDevice } from './roster-check';
import { deviceHasWorkspace } from './roster-workspace';
import { hostFailoverRoster, hostTransferRoster } from './roster-publish';
import type { RoomStatus } from './protocol';
import { buildTopicAssignOp, curationRoomContextFrom, foldTopicCuration, type TopicCurationState } from './topic-curation';

/**
 * Device capability statements (relay-crypto.ts DeviceCapability, roster-crypto.ts splitByCapability, roster-trust.ts TrustedDevices,
 * peers.ts): a roster entry without one at the required level is not listed for anything, the host keeps such a device
 * waiting with its admission time, and a device that presents one later is listed again without a new admission.
 */
installFakeIndexedDB();
const records = fakeStorage.records;
beforeEach(() => { records.clear(); fakeStorage.writes = 0; fakeStorage.failWith = undefined; });

const OriginalPC = globalThis.RTCPeerConnection;
class StubPC {
  connectionState = 'new'; iceConnectionState = 'new'; signalingState = 'stable'; iceGatheringState = 'complete';
  localDescription: { type: string; sdp: string; toJSON(): unknown } | null = null; remoteDescription: unknown = null;
  createDataChannel(label: string) { return { label, readyState: 'connecting', bufferedAmount: 0, bufferedAmountLowThreshold: 0, send() {}, close() {}, addEventListener() {}, removeEventListener() {} }; }
  async createOffer() { return { type: 'offer', sdp: 'v=0\r\na=ice-ufrag:stub\r\na=fingerprint:sha-256 AA\r\n' }; }
  async createAnswer() { return { type: 'answer', sdp: 'v=0\r\na=ice-ufrag:stub\r\na=fingerprint:sha-256 AA\r\n' }; }
  async setLocalDescription(d: { type: string; sdp: string }) { this.localDescription = { ...d, toJSON: () => ({ ...d }) }; }
  async setRemoteDescription(d: unknown) { this.remoteDescription = d; }
  addEventListener() {} removeEventListener() {}
  close() { this.connectionState = 'closed'; }
}
beforeEach(() => { (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = StubPC; });
afterEach(() => { (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = OriginalPC; });

const roomId = crypto.randomUUID();
const me = crypto.randomUUID(), them = crypto.randomUUID(), other = crypto.randomUUID();

type Dev = { id: string; publicKey: string; sign: (v: unknown) => Promise<string>; enc: string; encVersion: number; encSig: string; cap: DeviceCapability };
const keyPair = async () => {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']) as CryptoKeyPair;
  const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('base64');
  const id = Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(publicKey, 'base64'))).toString('hex');
  const sign = async (value: unknown) => Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey,
    new TextEncoder().encode(JSON.stringify(value)))).toString('base64');
  return { id, publicKey, sign };
};
const capOf = (k: { id: string; sign: (v: unknown) => Promise<string> }, enc: string, fields: { room?: string; deviceId?: string; encVersion?: number; level?: number; at?: number } = {}) =>
  signDeviceCapability(k.sign, { room: fields.room ?? roomId, deviceId: fields.deviceId ?? k.id, enc, encVersion: fields.encVersion ?? 1, at: fields.at ?? 1, ...(fields.level !== undefined ? { level: fields.level } : {}) });
const withEnc = async (k: { id: string; publicKey: string; sign: (v: unknown) => Promise<string> }): Promise<Dev> => {
  const enc = await exportRawPublicKey((await generateEncKeyPair(true)).publicKey);
  return { ...k, enc, encVersion: 1, encSig: await signEncBinding(k.sign, { room: roomId, deviceId: k.id, enc, encVersion: 1 }), cap: await capOf(k, enc) };
};
const local = await identity();
const self = async (): Promise<Dev> => ({ id: local.id, publicKey: local.publicKey, sign: localSign, enc: local.encPublicKey, encVersion: local.encVersion,
  encSig: await signEncBinding(localSign, { room: roomId, deviceId: local.id, enc: local.encPublicKey, encVersion: local.encVersion }),
  cap: await capOf({ id: local.id, sign: localSign }, local.encPublicKey, { encVersion: local.encVersion }) });
/** Another device, sorting above this one (so this engine offers it a connection). */
const fresh = async () => { for (;;) { const k = await keyPair(); if (k.id > local.id) return withEnc(k); } };

/** A roster entry: with the device's capability unless `cap` says otherwise (null: none). */
const entryOf = (d: Dev, memberId: string, admittedAt?: number, cap: DeviceCapability | null = d.cap): RosterEntry => ({
  id: d.id, sign: d.publicKey, enc: d.enc, encVersion: d.encVersion, encSig: d.encSig, memberId, role: 'human',
  ...(admittedAt !== undefined ? { admittedAt } : {}), ...(cap ? { cap } : {}),
});
const recordOf = (d: Dev, memberId: string, session?: string, cap: DeviceCapability | null = d.cap) =>
  ({ id: d.id, publicKey: d.publicKey, label: 'd', memberId, admittedAt: 1, enc: d.enc, encVersion: d.encVersion, encSig: d.encSig, ...(cap ? { cap } : {}), ...(session ? { session } : {}) });
function joinsFor(entries: RosterEntry[], prev?: SignedRoster): MemberJoin[] | undefined {
  if (!entries.length || entries.some(d => typeof d.admittedAt !== 'number')) return undefined;
  return nextMemberJoins(prev, entries).memberJoins;
}
async function rosterBy(host: Dev, version: number, devices: RosterEntry[], options: { prev?: SignedRoster; at?: number; hostId?: string; waiting?: RosterEntry[] } = {}) {
  const waiting = options.waiting ?? [];
  const memberJoins = joinsFor([...devices, ...waiting], options.prev);
  return signRoster({
    v: 1, room: roomId, version, prev: options.prev ? await hashRosterBody(options.prev.body) : '', at: options.at ?? 10_000 + version, host: options.hostId ?? host.id,
    devices: [...devices].sort((a, b) => a.id.localeCompare(b.id)), removed: [],
    ...(memberJoins ? { memberJoins } : {}), ...(waiting.length ? { waiting: [...waiting].sort((a, b) => a.id.localeCompare(b.id)) } : {}),
  }, host.sign);
}
const verify = (roster: SignedRoster, previous?: SignedRoster) => verifyRoster(roster, { roomId, ...(previous ? { previous } : {}) });
const members = (joined: Record<string, number>) => Object.entries(joined).map(([id, joinedAt]) => ({ id, name: id.slice(0, 4), role: 'human' as const, joinedAt }));

describe('a capability statement (relay-crypto.ts)', () => {
  test('binds the room, the device, its encryption key and the level: another room\'s, another device\'s, an earlier key\'s, an edited or a forged one does not verify', async () => {
    const a = await fresh(), b = await fresh();
    const input = { room: roomId, deviceId: a.id, enc: a.enc, encVersion: 1 };
    expect(await verifyDeviceCapability(a.publicKey, input, a.cap)).toBe(true);
    expect(a.cap.level).toBe(DEVICE_CAPABILITY_LEVEL);
    expect(await verifyDeviceCapability(a.publicKey, input, await capOf(a, a.enc, { room: crypto.randomUUID() }))).toBe(false);
    expect(await verifyDeviceCapability(a.publicKey, input, await capOf(a, a.enc, { deviceId: b.id }))).toBe(false);
    expect(await verifyDeviceCapability(a.publicKey, input, await capOf(a, b.enc))).toBe(false);
    expect(await verifyDeviceCapability(a.publicKey, input, await capOf(a, a.enc, { encVersion: 2 }))).toBe(false);
    // Signed by another device's key (the host's or the room service's, say), or replayed from another device.
    expect(await verifyDeviceCapability(a.publicKey, input, await capOf(b, a.enc, { deviceId: a.id }))).toBe(false);
    expect(await verifyDeviceCapability(a.publicKey, input, b.cap)).toBe(false);
    expect(await verifyDeviceCapability(a.publicKey, input, { ...a.cap, level: a.cap.level + 1 })).toBe(false);
    expect(await verifyDeviceCapability(a.publicKey, input, { ...a.cap, at: a.cap.at + 1 })).toBe(false);
    expect(await verifyDeviceCapability(a.publicKey, input, { ...a.cap, level: 0 })).toBe(false);
    expect(await verifyDeviceCapability(a.publicKey, input, undefined)).toBe(false);
    // A level below the one required does not count.
    expect(hasCapability({ cap: a.cap })).toBe(true);
    expect(hasCapability({ cap: a.cap }, REQUIRED_DEVICE_CAPABILITY + 1)).toBe(false);
    expect(hasCapability({})).toBe(false);
  });

  test('a roster entry\'s statement is checked with the roster; a roster is usable only when every device it lists shows one; waiting devices are checked and kept apart', async () => {
    const host = await fresh(), a = await fresh(), b = await fresh();
    const good = await rosterBy(host, 1, [entryOf(host, them, 1000), entryOf(a, me, 2000)]);
    expect((await verify(good)).ok).toBe(true);
    expect(rosterUsable(good)).toBe(true);
    // Another device's statement copied onto an entry, or one for another room: the roster is refused.
    expect(await verify(await rosterBy(host, 1, [entryOf(host, them, 1000), entryOf(a, me, 2000, b.cap)]))).toMatchObject({ ok: false, reason: `Device ${a.id} has an invalid capability statement` });
    expect((await verify(await rosterBy(host, 1, [entryOf(host, them, 1000), entryOf(a, me, 2000, await capOf(a, a.enc, { room: crypto.randomUUID() }))]))).ok).toBe(false);
    // A roster from a host on an older release: verifies, but is not usable.
    const old = await rosterBy(host, 1, [entryOf(host, them, 1000, null), entryOf(a, me, 2000, null)]);
    expect((await verify(old)).ok).toBe(true);
    expect(rosterUsable(old)).toBe(false);
    // Waiting devices: no certificate, not twice, and the host is never one.
    const waiting = await rosterBy(host, 1, [entryOf(host, them, 1000)], { waiting: [entryOf(a, me, 2000, null)] });
    expect((await verify(waiting)).ok).toBe(true);
    expect(rosterUsable(waiting)).toBe(true);
    expect(await verify(await rosterBy(host, 1, [entryOf(host, them, 1000), entryOf(a, me, 2000)], { waiting: [entryOf(a, me, 2000, null)] }))).toMatchObject({ ok: false, reason: `Device ${a.id} appears twice in the roster` });
    expect(await verify(await rosterBy(host, 1, [entryOf(a, me, 2000)], { hostId: host.id, waiting: [entryOf(host, them, 1000, null)] }))).toMatchObject({ ok: false, reason: 'Roster host is not present in devices' });
    const cert = await signDelegatedEntry(host.sign, roomId, entryOf(b, me), host.id);
    expect(await verify(await rosterBy(host, 1, [entryOf(host, them, 1000)], { waiting: [{ ...entryOf(b, me, 3000, null), cert }] }))).toMatchObject({ ok: false, reason: 'Malformed waiting roster entry' });
    // A waiting device keeps its admission time like a listed one, and its member is recorded.
    expect(await verify(await rosterBy(host, 2, [entryOf(host, them, 1000), entryOf(a, me, 2000)], { prev: waiting, at: 12_000 }), waiting)).toMatchObject({ ok: true });
    expect(await verify(await rosterBy(host, 2, [entryOf(host, them, 1000), entryOf(a, me, 5000)], { prev: waiting, at: 12_000 }), waiting))
      .toMatchObject({ ok: false, reason: `Roster changes the admission time of device ${a.id.slice(0, 8)}` });
  });
});

describe('who is trusted, and the host\'s split (roster-trust.ts)', () => {
  test('a device without a statement at the required level is trusted with nothing, listed or certified', async () => {
    const host = await fresh(), a = await fresh(), b = await fresh(), c = await fresh();
    const roster = await rosterBy(host, 1, [entryOf(host, them, 1000), entryOf(a, me, 2000)], { waiting: [entryOf(b, other, 3000, null)] });
    const trust = new TrustedDevices(roster, [], true);
    expect(trust.has(host.id) && trust.has(a.id)).toBe(true);
    expect(trust.has(b.id)).toBe(false);
    // A certified device: trusted with the statement its record relays, not without.
    const subject = entryOf(c, them, undefined, null);
    const cert = await signDelegatedEntry(host.sign, roomId, subject, host.id, { version: 1, hash: await hashRosterBody(roster.body) });
    const candidates = [{ ...subject, cert }];
    const withCap = await acceptDelegations({ roomId, roster, candidates, devices: [{ ...recordOf(c, them) }], members: members({ [them]: 1 }) });
    expect(new TrustedDevices(roster, withCap.entries, true).has(c.id)).toBe(true);
    const without = await acceptDelegations({ roomId, roster, candidates, devices: [{ ...recordOf(c, them, undefined, null) }], members: members({ [them]: 1 }) });
    expect(new TrustedDevices(roster, without.entries, true).has(c.id)).toBe(false);
    // A statement for another device in its record is not taken.
    const replayed = await acceptDelegations({ roomId, roster, candidates, devices: [{ ...recordOf(c, them, undefined, a.cap) }], members: members({ [them]: 1 }) });
    expect(new TrustedDevices(roster, replayed.entries, true).has(c.id)).toBe(false);
    // A roster that is not usable anchors trust and admits nobody.
    expect(new TrustedDevices(undefined, [], true).has(host.id)).toBe(false);
  });

  test('the host lists a device by a valid statement only: forged, another room\'s, another device\'s or a dropped one leave it waiting, and a statement it already carries is kept', async () => {
    const host = await fresh(), a = await fresh(), b = await fresh();
    const entries = [entryOf(host, them, 1000, null), entryOf(a, me, 2000, null), entryOf(b, other, 3000, null)];
    const offered = (caps: Record<string, unknown>) => (id: string) => caps[id];
    const split = (caps: Record<string, unknown>, current?: SignedRoster) => splitByCapability(entries, { roomId, current, offered: offered(caps) });
    const ids = (list: RosterEntry[]) => list.map(e => e.id).sort();
    expect(ids((await split({ [host.id]: host.cap, [a.id]: a.cap })).devices)).toEqual([host.id, a.id].sort());
    expect(ids((await split({ [host.id]: host.cap, [a.id]: a.cap })).waiting)).toEqual([b.id]);
    // Forged (edited), for another room, another device's, or signed by the host for it: waiting.
    for (const bad of [{ ...a.cap, at: 2 }, await capOf(a, a.enc, { room: crypto.randomUUID() }), b.cap, await capOf(host, a.enc, { deviceId: a.id })]) {
      expect(ids((await split({ [host.id]: host.cap, [a.id]: bad })).waiting)).toEqual([a.id, b.id].sort());
    }
    // Once a roster carries a's statement, the service dropping it from a's record changes nothing.
    const current = await rosterBy(host, 1, [entryOf(host, them, 1000), entryOf(a, me, 2000)], { waiting: [entryOf(b, other, 3000, null)] });
    expect(ids((await split({ [host.id]: host.cap }, current)).devices)).toEqual([host.id, a.id].sort());
    // A newer statement at the same level does not replace the carried one; a statement for a new key does.
    const newer = await capOf(a, a.enc, { at: 99 });
    expect((await split({ [host.id]: host.cap, [a.id]: newer }, current)).devices.find(e => e.id === a.id)!.cap).toEqual(a.cap);
  });

  test('a device that presents a statement later is listed again with its admission time and member, without a new admission', async () => {
    const host = await fresh(), a = await fresh();
    const v1 = await rosterBy(host, 1, [entryOf(host, them, 1000)], { waiting: [entryOf(a, me, 2000, null)], at: 2000 });
    const stamped = stampAdmissions([entryOf(host, them, undefined, null), entryOf(a, me, undefined, null)], { current: v1, now: 50_000, serviceTime: () => 1 });
    expect(stamped.map(e => e.admittedAt)).toEqual([1000, 2000]);
    const recorded = nextMemberJoins(v1, stamped, them);
    const { devices, waiting } = await splitByCapability(recorded.entries, { roomId, current: v1, offered: id => (id === host.id ? host.cap : id === a.id ? a.cap : undefined) });
    expect(waiting).toEqual([]);
    const v2 = await signRoster({ v: 1, room: roomId, version: 2, prev: await hashRosterBody(v1.body), at: 50_000, host: host.id, devices, removed: [], memberJoins: recorded.memberJoins }, host.sign);
    expect((await verify(v2, v1)).ok).toBe(true);
    expect(v2.body.devices.find(d => d.id === a.id)).toMatchObject({ admittedAt: 2000, memberId: me, cap: a.cap });
  });
});

describe('a certificate counts only from a device with the capability (relay-crypto.ts verifyDelegatedRosterEntry)', () => {
  // The certifier is a person's device (the member's own), certifying another device of that member: the shape an old
  // app's pairing takes when a room service gets it to certify the service's own key.
  const certify = async (by: Dev, roster: SignedRoster, subject: RosterEntry) =>
    ({ ...subject, cert: await signDelegatedEntry(by.sign, roomId, subject, by.id, { version: roster.body.version, hash: await hashRosterBody(roster.body) }) });

  test('accepted from a listed device with the capability; ignored from a listed device without it or below the level, by members and by the host alike', async () => {
    const host = await fresh(), phone = await fresh(), newcomer = await fresh();
    const subject = entryOf(newcomer, me);
    const records = [recordOf(host, them), recordOf(phone, me), recordOf(newcomer, me)];
    const memberList = members({ [them]: 1, [me]: 2 });
    // With the capability: accepted, by the check and by the trust every device (the host's included) computes.
    const good = await rosterBy(host, 1, [entryOf(host, them, 1000), entryOf(phone, me, 2000)]);
    const cert = await certify(phone, good, subject);
    expect(await verifyDelegatedRosterEntry(cert, good, roomId, { requireBase: true })).toEqual({ ok: true });
    const accepted = await acceptDelegations({ roomId, roster: good, candidates: [cert], devices: records, members: memberList });
    expect(accepted.entries.map(e => e.id)).toEqual([newcomer.id]);
    expect(new TrustedDevices(good, accepted.entries, true).has(newcomer.id)).toBe(true);
    // The same certification from the same device listed without the capability (a roster from a host on an older
    // release): it counts as absent.
    const old = await rosterBy(host, 1, [entryOf(host, them, 1000, null), entryOf(phone, me, 2000, null)]);
    const oldCert = await certify(phone, old, subject);
    expect(await verifyDelegatedRosterEntry(oldCert, old, roomId, { requireBase: true })).toEqual({ ok: false, reason: 'Certifier has not shown a capability statement' });
    expect((await acceptDelegations({ roomId, roster: old, candidates: [oldCert], devices: records, members: memberList })).entries).toEqual([]);
    // Listed with a level below the one required (as when a release raises it): absent too.
    expect(await verifyDelegatedRosterEntry(cert, good, roomId, { requireBase: true, requiredCapability: DEVICE_CAPABILITY_LEVEL + 1 }))
      .toEqual({ ok: false, reason: 'Certifier has not shown a capability statement' });
  });

  test('a device cannot raise its own level in what another device sees without a new entry the host signs', async () => {
    const host = await fresh(), phone = await fresh(), newcomer = await fresh();
    const required = DEVICE_CAPABILITY_LEVEL + 1;
    const subject = entryOf(newcomer, me);
    const v1 = await rosterBy(host, 1, [entryOf(host, them, 1000), entryOf(phone, me, 2000)]);
    // The phone signs a statement at the higher level and the room service relays it: its roster entry is unchanged.
    const higher = await capOf(phone, phone.enc, { level: required, at: 5 });
    expect(await verifyDeviceCapability(phone.publicKey, { room: roomId, deviceId: phone.id, enc: phone.enc, encVersion: 1 }, higher)).toBe(true);
    const records = [recordOf(host, them), recordOf(phone, me, undefined, higher), recordOf(newcomer, me)];
    expect(await verifyDelegatedRosterEntry(await certify(phone, v1, subject), v1, roomId, { requireBase: true, requiredCapability: required }))
      .toEqual({ ok: false, reason: 'Certifier has not shown a capability statement' });
    // An entry carrying the higher statement but not signed by the host is no roster at all.
    const forged = { ...v1, body: { ...v1.body, devices: v1.body.devices.map(d => (d.id === phone.id ? { ...d, cap: higher } : d)) } };
    expect((await verify(forged)).ok).toBe(false);
    // The host's next roster carries the statement (its split takes a strictly higher level): now it counts.
    const split = await splitByCapability(v1.body.devices.map(d => ({ ...d })), { roomId, current: v1, offered: id => records.find(r => r.id === id)?.cap });
    expect(split.devices.find(d => d.id === phone.id)!.cap).toEqual(higher);
    const v2 = await signRoster({ ...v1.body, version: 2, prev: await hashRosterBody(v1.body), at: v1.body.at + 1, devices: split.devices }, host.sign);
    expect((await verify(v2, v1)).ok).toBe(true);
    expect(await verifyDelegatedRosterEntry(await certify(phone, v2, subject), v2, roomId, { requireBase: true, requiredCapability: required })).toEqual({ ok: true });
  });
});

describe('the peer hello carries the level (peer-hello.ts)', () => {
  test('a hello without the level, or below it, is refused', async () => {
    const a = await fresh(), b = await fresh();
    const sdp = (fp: string, ufrag: string) => `v=0\r\na=ice-ufrag:${ufrag}\r\na=fingerprint:sha-256 ${fp}\r\n`;
    const viewA: PeerHelloView = { room: roomId, self: a.id, selfSession: 'sa', peer: b.id, peerSession: 'sb', localSdp: sdp('AA', 'ua'), remoteSdp: sdp('BB', 'ub') };
    const viewB: PeerHelloView = { room: roomId, self: b.id, selfSession: 'sb', peer: a.id, peerSession: 'sa', localSdp: sdp('BB', 'ub'), remoteSdp: sdp('AA', 'ua') };
    const body = peerHelloBody(viewA)!;
    expect(body.cap).toBe(DEVICE_CAPABILITY_LEVEL);
    expect(await verifyPeerHello({ kind: 'peer-hello', body, signature: await a.sign(body) }, viewB, a.publicKey)).toEqual({ ok: true, roster: NO_ROSTER_CLAIM });
    const { cap: _c, ...older } = body;
    expect(await verifyPeerHello({ kind: 'peer-hello', body: older, signature: await a.sign(older) }, viewB, a.publicKey)).toEqual({ ok: false, reason: 'no-capability' });
    const below = { ...body, cap: REQUIRED_DEVICE_CAPABILITY - 1 };
    expect(await verifyPeerHello({ kind: 'peer-hello', body: below, signature: await a.sign(below) }, viewB, a.publicKey)).toEqual({ ok: false, reason: 'no-capability' });
    // The level is signed: raising it on the way breaks the signature.
    const raised = { ...body, cap: body.cap + 1 };
    expect(await verifyPeerHello({ kind: 'peer-hello', body: raised, signature: await a.sign(body) }, viewB, a.publicKey)).toEqual({ ok: false, reason: 'bad-signature' });
  });
});

describe('the browser engine (peers.ts)', () => {
  const statusWith = (fields: Record<string, unknown>) => ({
    roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: local.id, memberId: me, ownerId: them,
    members: members({ [me]: 2000, [them]: 1000, [other]: 3000 }), settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true, historyForNewcomers: false }, ...fields,
  });
  // The rosters here are signed at 10 s into the epoch: a clock near it keeps them from going stale (roster-trust.ts ROSTER_STALE_MS).
  async function engineWith(clock: { now: number } = { now: 30_000 }, answer: (action: string, payload: any) => unknown = () => ({}), prepare?: () => void) {
    const calls: { action: string; payload: any }[] = [];
    const api = { command: async (action: string, _room: string, payload: unknown) => { calls.push({ action, payload }); return answer(action, payload); } };
    const engine = new BrowserPeers(api as never, roomId, local.id, 'local-session', () => {}, () => {},
      undefined, undefined, undefined, undefined, undefined, () => clock.now) as any;
    engine.fenced(await claimFence(`owner:${local.id}:${roomId}`));
    // This device made the room: only that one starts its first roster (peers.ts maybePublishRoster).
    records.set(`room-created:${local.id}:${roomId}`, 1);
    prepare?.();
    await engine.load();
    const published = () => calls.filter(c => c.action === 'roster-publish').map(c => c.payload.roster as SignedRoster);
    const until = async (done: () => boolean) => { const end = Date.now() + 20_000; while (!done() && Date.now() < end) await Bun.sleep(5); };
    return { engine, calls, published, until };
  }
  async function ask(engine: any, deviceId: string): Promise<string[]> {
    const sent: string[] = [];
    let deliver: ((event: { data: string }) => void) | undefined;
    const channel = {
      readyState: 'open', bufferedAmount: 0, bufferedAmountLowThreshold: 0, addEventListener() {}, removeEventListener() {}, close() {},
      send(data: string) { sent.push(data); },
      set onmessage(fn: (event: { data: string }) => void) { deliver = fn; }, get onmessage() { return deliver!; },
    };
    const peer = { pc: { connectionState: 'connected', iceConnectionState: 'connected', close() {} }, session: `s-${deviceId.slice(0, 6)}`, started: Date.now(), sent: new Map(), resync: { sent() {}, request() {}, due: () => false } };
    engine.peers.set(deviceId, peer);
    engine.channelVerified(peer, deviceId, channel);
    deliver!({ data: JSON.stringify(buildHistoryHave(roomId, [])) });
    await Bun.sleep(60);
    return sent.map(raw => JSON.parse(raw)).filter((p: { kind?: string }) => p.kind === 'history').flatMap((p: HistoryPacket) => p.entries.map(e => e.body.text));
  }
  const stored = async (author: Dev, memberId: string, text: string, seq: number) => {
    const body = { kind: 'message' as const, roomId, id: crypto.randomUUID(), deviceId: author.id, memberId, text, at: 20_000, seq, visibility: 'members' as const, audienceUntil: 9e12, audienceRoster: 1 };
    return { packet: { body, signature: await author.sign(body) }, targets: [], receipts: [], receivedAt: 20_000 };
  };

  test('this device publishes its statement with its key, and again for a new key', async () => {
    const me1 = await self();
    const { engine, calls, until } = await engineWith();
    await engine.update(statusWith({ relayUrl: 'wss://relay.test', devices: [recordOf(me1, me, 's-me', null)] }));
    await until(() => calls.some(c => c.action === 'profile'));
    const profile = calls.find(c => c.action === 'profile')!.payload;
    expect(await verifyDeviceCapability(local.publicKey, { room: roomId, deviceId: local.id, enc: profile.enc, encVersion: profile.encVersion }, profile.cap)).toBe(true);
    // Once the service relays it, nothing more is sent.
    const count = calls.filter(c => c.action === 'profile').length;
    engine.lastEncPublishAt = 0;
    await engine.update(statusWith({ relayUrl: 'wss://relay.test', devices: [recordOf(me1, me, 's-me', profile.cap)] }));
    await Bun.sleep(50);
    expect(calls.filter(c => c.action === 'profile').length).toBe(count);
    await engine.close();
  });

  test('host updated first: devices without a statement wait, keep their time, get nothing, and are listed again when they present one', async () => {
    const me1 = await self(), guest = await fresh();
    const clock = { now: 50_000 };
    // The room's roster from before this release: no statements at all (and no admission times).
    const old = await rosterBy(me1, 1, [entryOf(me1, me, undefined, null), entryOf(guest, them, undefined, null)], { at: 40_000 });
    const { engine, published, until } = await engineWith(clock);
    expect(rosterUsable(old)).toBe(false);
    const status = (guestCap: DeviceCapability | null) => statusWith({ ownerId: me, roster: published().at(-1) ?? old, members: members({ [me]: 2000, [them]: 3000 }),
      devices: [recordOf(me1, me, 's-me'), recordOf(guest, them, 's-guest', guestCap)] });
    await engine.update(status(null));
    await until(() => published().length === 1 && !engine.publishingRoster);
    const v2 = published()[0]!;
    expect((await verify(v2, old)).ok).toBe(true);
    expect(v2.body.devices.map(d => d.id)).toEqual([me1.id]);
    expect(v2.body.waiting).toEqual([expect.objectContaining({ id: guest.id, memberId: them, admittedAt: 3000 })]);
    expect(engine.verifiedRoster).toEqual(v2);
    // The waiting device is no peer, recipient or history requester.
    expect(engine.trust.has(guest.id)).toBe(false);
    engine.messages.push(await stored(me1, me, 'members only', 1));
    expect(await ask(engine, guest.id)).toEqual([]);
    // It updates and presents its statement: listed again, same time, no new admission (no vouch was made).
    clock.now = 60_000;
    engine.lastRosterPublishAt = 0;
    for (let i = 0; i < 20 && published().length < 2; i++) { await engine.update(status(guest.cap)); await Bun.sleep(50); await until(() => published().length === 2 || !engine.publishingRoster); }
    const v3 = published()[1]!;
    expect((await verify(v3, v2)).ok).toBe(true);
    expect(v3.body.devices.find(d => d.id === guest.id)).toMatchObject({ admittedAt: 3000, memberId: them, cap: guest.cap });
    expect(v3.body.waiting).toBeUndefined();
    await until(() => engine.verifiedRoster === v3 || engine.verifiedRoster?.body.version === 3);
    expect(engine.trust.has(guest.id)).toBe(true);
    expect(await ask(engine, guest.id)).toEqual(['members only']);
    await engine.close();
  });

  test('member updated first: a roster from a host on an older release is kept, trusts nobody, and this device serves and sends nothing until the host updates', async () => {
    const me1 = await self(), host = await fresh(), otherDev = await fresh();
    const { engine } = await engineWith();
    const old = await rosterBy(host, 1, [entryOf(me1, me, 2000, null), entryOf(host, them, 1000, null), entryOf(otherDev, other, 1500, null)], { at: 2000 });
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host', null), recordOf(otherDev, other, 's-other', null)];
    await engine.update(statusWith({ roster: old, devices }));
    expect(engine.rosterAnchor).toEqual(old);
    expect(engine.verifiedRoster).toBeUndefined();
    expect(engine.trust.anchored).toBe(true);
    expect(engine.trust.has(host.id) || engine.trust.has(otherDev.id)).toBe(false);
    engine.messages.push(await stored(me1, me, 'members only', 1));
    expect(await ask(engine, otherDev.id)).toEqual([]);
    expect(engine.relayRecipients?.() ?? []).toEqual([]);
    // A forged roster is still refused against the kept one; the host's updated roster is taken and used.
    const updated = await rosterBy(host, 2, [entryOf(me1, me, 2000), entryOf(host, them, 1000)], { prev: old, at: 9000, waiting: [entryOf(otherDev, other, 1500, null)] });
    await engine.update(statusWith({ roster: updated, devices }));
    expect(engine.verifiedRoster).toEqual(updated);
    expect(engine.trust.has(host.id)).toBe(true);
    expect(engine.trust.has(otherDev.id)).toBe(false);
    expect(await ask(engine, host.id)).toEqual(['members only']);
    expect(await ask(engine, otherDev.id)).toEqual([]);
    await engine.close();
  });

  test('during the upgrade wait, topic curation takes members\' roles from the kept roster, not from the room service', async () => {
    const me1 = await self(), host = await fresh(), bot = await fresh();
    const botMember = crypto.randomUUID(), target = crypto.randomUUID();
    const { engine } = await engineWith();
    const old = await rosterBy(host, 1, [entryOf(me1, me, 2000, null), entryOf(host, them, 1000, null), { ...entryOf(bot, botMember, 1500, null), role: 'agent', operatorId: them }], { at: 2000 });
    // The service lists the agent's member as a person.
    await engine.update(statusWith({ roster: old, members: members({ [me]: 2000, [them]: 1000, [botMember]: 1500 }),
      devices: [recordOf(me1, me), recordOf(host, them, 's-host', null), recordOf(bot, botMember, 's-bot', null)] }));
    expect(engine.rosterAnchor).toEqual(old);
    expect(engine.verifiedRoster).toBeUndefined();
    // Held ops on one message: a person's, then the agent's with a higher revision.
    const person = buildTopicAssignOp({ roomId, deviceId: host.id, memberId: them, targetKind: 'message', targetId: target, topicTag: 'people', revision: 1 });
    const agent = buildTopicAssignOp({ roomId, deviceId: bot.id, memberId: botMember, targetKind: 'message', targetId: target, topicTag: 'agents', revision: 2 });
    const held = [person, agent];
    await engine.loadCurationMod();
    // Taken at the service's word, the agent would count as a person and its later op would win.
    expect(foldTopicCuration(held, curationRoomContextFrom(undefined, engine.status)).assignments.get(`message:${target}`)).toMatchObject({ topicTag: 'agents' });
    engine.curationOps = held.map(body => ({ body, signature: 's' }));
    engine.curationLoaded = true;
    const states: TopicCurationState[] = [];
    engine.topicCurationChanged = (state: TopicCurationState) => states.push(state);
    engine.notifyCuration();
    expect(states.at(-1)!.assignments.get(`message:${target}`)).toMatchObject({ topicTag: 'people', by: them, byRole: 'human', lockedByHuman: true });
    await engine.close();
  });

  test('the room service dropping or replaying statements only leaves a device unlisted', async () => {
    const me1 = await self(), guest = await fresh(), third = await fresh();
    const clock = { now: 50_000 };
    const { engine, published, until } = await engineWith(clock);
    const status = (guestCap: unknown, thirdCap: unknown) => statusWith({ ownerId: me, roster: published().at(-1), members: members({ [me]: 2000, [them]: 3000, [other]: 4000 }),
      devices: [recordOf(me1, me, 's-me'), { ...recordOf(guest, them, 's-guest', null), ...(guestCap ? { cap: guestCap } : {}) }, { ...recordOf(third, other, 's-third', null), ...(thirdCap ? { cap: thirdCap } : {}) }] });
    // Both admitted by the host (the first roster lists the host and the devices it admitted, roster-publish.ts).
    engine.status = status(undefined, undefined);
    for (const d of [guest, third]) await engine.vouch({ device: { id: d.id, publicKey: d.publicKey }, decided: true, member: { role: 'human' } });
    // Replayed: the guest's statement on the third device's record, and an edited one on the guest's.
    await engine.update(status({ ...guest.cap, at: 7 }, guest.cap));
    await until(() => published().length === 1 && !engine.publishingRoster);
    const v1 = published()[0]!;
    // A new person admitted before the first roster waits for a roster to check its member against (bindingHolds).
    expect(v1.body.devices.map(d => d.id)).toEqual([me1.id]);
    expect(v1.body.waiting ?? []).toEqual([]);
    // These are the verified host's decisions, following its first signed roster.
    for (const d of [guest, third]) await engine.vouch({ device: { id: d.id, publicKey: d.publicKey }, decided: true, member: { role: 'human' } });
    engine.lastRosterPublishAt = 0;
    await engine.update(status({ ...guest.cap, at: 7 }, guest.cap));
    await until(() => published().length === 2 && !engine.publishingRoster);
    const v2 = published()[1]!;
    expect(v2.body.devices.map(d => d.id)).toEqual([me1.id]);
    expect(v2.body.waiting!.map(d => d.id).sort()).toEqual([guest.id, third.id].sort());
    await engine.close();
  });

  /**
   * A roster as the released code writes it, before this release: no head mark or head, admission times, member record,
   * waiting list or statements.
   */
  const releasedRoster = async (host: Dev, version: number, devices: RosterEntry[], prev: SignedRoster | undefined, at: number): Promise<SignedRoster> => {
    const body = canonicalize({
      v: 1 as const, room: roomId, version, prev: prev ? await hashRosterBody(prev.body) : '', at, host: host.id,
      devices: devices.map(({ admittedAt: _a, cap: _c, ...e }) => e).sort((a, b) => a.id.localeCompare(b.id)), removed: [],
    });
    return { body, signature: await host.sign(body) };
  };
  /** A members-only message `author` signed at `at`. */
  const storedAt = async (author: Dev, memberId: string, text: string, seq: number, at: number) => {
    const body = { kind: 'message' as const, roomId, id: crypto.randomUUID(), deviceId: author.id, memberId, text, at, seq, visibility: 'members' as const, audienceUntil: 9e12, audienceRoster: 1 };
    return { packet: { body, signature: await author.sign(body) }, targets: [], receipts: [], receivedAt: at };
  };
  const ids = (entries: readonly { id: string }[] | undefined) => (entries ?? []).map(e => e.id).sort();
  const timesOf = (r: SignedRoster) => Object.fromEntries([...r.body.devices, ...(r.body.waiting ?? [])].map(d => [d.id, d.admittedAt]));

  test('upgrade from the released format, on the host\'s device: kept rosters from before this release trust nobody; its first roster lists itself, keeps the rest waiting with the service\'s join times taken once, lists each device once it shows its statement, and an old-format roster is refused after', async () => {
    const me1 = await self(), them1 = await fresh(), them2 = await fresh(), bot = await fresh(), carol = await fresh();
    const botMember = crypto.randomUUID();
    const botEntry: RosterEntry = { ...entryOf(bot, botMember), role: 'agent', operatorId: me };
    const releasedDevices = [entryOf(me1, me), entryOf(them1, them), entryOf(them2, them), botEntry, entryOf(carol, other)];
    const v4 = await releasedRoster(me1, 4, releasedDevices, undefined, 39_000);
    const v5 = await releasedRoster(me1, 5, releasedDevices, v4, 40_000);
    const clock = { now: 45_000 };
    const { engine, calls, published, until } = await engineWith(clock, undefined, () => {
      // Kept as the released code keeps them, which never wrote the created-here mark either.
      records.set(`roster-history:${local.id}:${roomId}`, [v4, v5]);
      records.delete(`room-created:${local.id}:${roomId}`);
    });
    expect(engine.rosterAnchor).toEqual(v5);
    expect(engine.verifiedRoster).toBeUndefined();
    expect(engine.trust.anchored).toBe(true);
    expect(engine.trust.entries).toEqual([]);
    engine.messages.push(await storedAt(me1, me, 'members only', 1, 44_000));
    expect(await ask(engine, them1.id)).toEqual([]);
    expect(engine.relayRecipients()).toEqual([]);
    // The service's view: records without statements, as the released service keeps them. Them joined after v5 was
    // signed (by the service's word), the agent has its own time, and Carol's member has none at all.
    const memberList = (themAt: number) => [
      { id: me, name: 'me', role: 'human', joinedAt: 2000 }, { id: them, name: 'them', role: 'human', joinedAt: themAt },
      { id: botMember, name: 'bot', role: 'agent', operatorId: me, joinedAt: 3000 }, { id: other, name: 'carol', role: 'human' },
    ];
    const noTime = (r: ReturnType<typeof recordOf>) => (({ admittedAt: _a, ...rest }) => rest)(r);
    const status = (caps: Record<string, DeviceCapability>, themAt: number) => statusWith({
      ownerId: me, relayUrl: 'wss://relay.test', roster: published().at(-1) ?? v5, members: memberList(themAt),
      devices: [recordOf(me1, me, 's-me', null), recordOf(them1, them, 's-t1', caps[them1.id] ?? null), recordOf(them2, them, 's-t2', caps[them2.id] ?? null),
        recordOf(bot, botMember, 's-bot', caps[bot.id] ?? null), noTime(recordOf(carol, other, 's-carol', null))],
    });
    await engine.update(status({}, 41_000));
    await until(() => published().length === 1 && !engine.publishingRoster);
    const v6 = published()[0]!;
    expect(v6.body.version).toBe(6);
    // The first roster of this release is marked and carries a head (relay-crypto.ts signRoster).
    expect(v5.body.hv).toBeUndefined();
    expect(v6.body.hv).toBe(1);
    expect(typeof v6.head).toBe('string');
    expect((await verifyRoster(v6, { roomId, previous: v5, legacy: true })).ok).toBe(true);
    expect(ids(v6.body.devices)).toEqual([me1.id]);
    expect(ids(v6.body.waiting)).toEqual(ids([them1, them2, bot, carol]));
    // Its own statement went to the service with its key (`profile`), and is in its own entry.
    expect(calls.some(c => c.action === 'profile' && c.payload.cap)).toBe(true);
    expect(v6.body.devices[0]!.cap).toBeDefined();
    // Join times: the service's, never later than v5 was signed; that bound for a member it has no time for.
    expect(timesOf(v6)).toEqual({ [me1.id]: 2000, [them1.id]: 40_000, [them2.id]: 40_000, [bot.id]: 3000, [carol.id]: 40_000 });
    expect(Object.fromEntries(v6.body.memberJoins!.map(j => [j.id, j.at]))).toEqual({ [me]: 2000, [them]: 40_000, [botMember]: 3000, [other]: 40_000 });
    // The room's documents and canvas (roster-workspace.ts): every member the released roster listed keeps them, with
    // history for newcomers off; a member admitted from now on gets them only by the host's share.
    expect(v6.body.historyForNewcomers).toBeUndefined();
    expect(v6.body.memberJoins!.every(j => j.workspace === true)).toBe(true);
    expect(engine.verifiedRoster).toEqual(v6);
    expect(engine.trust.has(them1.id)).toBe(false);
    expect(await ask(engine, them1.id)).toEqual([]);
    // One device of them shows its statement: the next roster lists it, same time, and it gets members-only history.
    clock.now = 46_000;
    const step = async (caps: Record<string, DeviceCapability>, themAt: number, count: number) => {
      engine.lastRosterPublishAt = 0;
      for (let i = 0; i < 20 && published().length < count; i++) { await engine.update(status(caps, themAt)); await Bun.sleep(50); await until(() => published().length === count || !engine.publishingRoster); }
      await until(() => published().length === count);
      return published()[count - 1]!;
    };
    const v7 = await step({ [them1.id]: them1.cap }, 41_000, 2);
    expect((await verify(v7, v6)).ok).toBe(true);
    expect(ids(v7.body.devices)).toEqual(ids([me1, them1]));
    expect(ids(v7.body.waiting)).toEqual(ids([them2, bot, carol]));
    await until(() => engine.verifiedRoster?.body.version === 7);
    expect(engine.trust.has(them1.id)).toBe(true);
    expect(ids(engine.relayRecipients())).toEqual([them1.id]);
    expect(await ask(engine, them1.id)).toEqual(['members only']);
    // The rest of them and the agent follow; the service now says them joined at 1: nothing moves.
    clock.now = 47_000;
    const v8 = await step({ [them1.id]: them1.cap, [them2.id]: them2.cap, [bot.id]: bot.cap }, 1, 3);
    expect((await verify(v8, v7)).ok).toBe(true);
    expect(ids(v8.body.devices)).toEqual(ids([me1, them1, them2, bot]));
    expect(ids(v8.body.waiting)).toEqual([carol.id]);
    expect(timesOf(v8)).toEqual(timesOf(v6));
    expect(v8.body.memberJoins).toEqual(v6.body.memberJoins);
    // Listed devices of those members have them; Carol's, still waiting for the host's roster, not yet.
    expect([them1, them2, bot].every(d => deviceHasWorkspace(v8, d.id))).toBe(true);
    expect(deviceHasWorkspace(v8, carol.id)).toBe(false);
    await until(() => engine.verifiedRoster?.body.version === 8);
    // Them's first device may be reached over the channel `ask` opened (WebRTC first); the others over the relay.
    expect(ids(engine.relayRecipients()).filter(id => id !== them1.id)).toEqual(ids([them2, bot]));
    // An old-format roster, even one this host's key signed, is refused after.
    const old9 = await releasedRoster(me1, 9, releasedDevices, v8, 47_500);
    // Refused as unmarked after a marked roster, even where a verifier still takes rosters from before heads.
    expect((await verify(old9, v8)).ok).toBe(false);
    expect((await verifyRoster(old9, { roomId, previous: v8, legacy: true })).ok).toBe(false);
    await engine.update(statusWith({ ...status({ [them1.id]: them1.cap, [them2.id]: them2.cap, [bot.id]: bot.cap }, 1), roster: old9 }));
    expect(engine.rosterAnchor).not.toEqual(old9);
    expect(engine.verifiedRoster?.body.version).toBe(8);
    expect(engine.trust.has(them2.id)).toBe(true);
    await engine.close();
  });

  test('upgrade from the released format: the first roster names the member of a device it removes, from the kept roster, never the service\'s; later rosters keep that removal as signed', async () => {
    const me1 = await self(), them1 = await fresh(), carol = await fresh();
    const releasedDevices = [entryOf(me1, me), entryOf(them1, them), entryOf(carol, other)];
    const v4 = await releasedRoster(me1, 4, releasedDevices, undefined, 39_000);
    const v5 = await releasedRoster(me1, 5, releasedDevices, v4, 40_000);
    const clock = { now: 45_000 };
    const { engine, published, until } = await engineWith(clock, undefined, () => {
      records.set(`roster-history:${local.id}:${roomId}`, [v4, v5]);
      records.delete(`room-created:${local.id}:${roomId}`);
    });
    expect(engine.rosterAnchor).toEqual(v5);
    expect(engine.verifiedRoster).toBeUndefined();
    // Carol's device left while the room waited; the service names it under a member of its choosing.
    const status = () => statusWith({
      ownerId: me, relayUrl: 'wss://relay.test', roster: published().at(-1) ?? v5,
      members: [{ id: me, name: 'me', role: 'human', joinedAt: 2000 }, { id: them, name: 'them', role: 'human', joinedAt: 3000 }],
      devices: [recordOf(me1, me, 's-me', null), recordOf(them1, them, 's-t1', them1.cap)],
      formerDevices: [{ id: carol.id, publicKey: carol.publicKey, memberId: 'SERVICE-CHOICE', role: 'agent', retiredAt: 41_000 }],
    });
    await engine.update(status());
    await until(() => published().length === 1 && !engine.publishingRoster);
    const v6 = published()[0]!;
    expect(v6.body.hv).toBe(1);
    expect((await verifyRoster(v6, { roomId, previous: v5, legacy: true })).ok).toBe(true);
    expect(v6.body.removed).toEqual([{ id: carol.id, at: expect.any(Number), revoked: false, cut: true, memberId: other, person: true }]);
    // Them's device leaves next: the roster the host signs on top keeps Carol's removal as signed, and names them.
    clock.now = 46_000;
    engine.lastRosterPublishAt = 0;
    const gone = () => statusWith({ ...status(), devices: [recordOf(me1, me, 's-me', null)],
      formerDevices: [...(status() as RoomStatus).formerDevices!, { id: them1.id, publicKey: them1.publicKey, memberId: 'SERVICE-CHOICE', retiredAt: 45_500 }] });
    for (let i = 0; i < 20 && published().length < 2; i++) { await engine.update(gone()); await Bun.sleep(50); await until(() => published().length === 2 || !engine.publishingRoster); }
    const v7 = published()[1]!;
    expect(v7.body.version).toBe(7);
    expect((await verify(v7, v6)).ok).toBe(true);
    expect(v7.body.removed.find(r => r.id === carol.id)).toEqual(v6.body.removed[0]);
    expect(v7.body.removed.find(r => r.id === them1.id)).toMatchObject({ memberId: them, person: true });
    await engine.close();
  });

  test('the upgrade wait: a removal the host asks for applies at once, without a verified roster, and its first roster leaves the device out and names its member, whatever the service still lists', async () => {
    const me1 = await self(), them1 = await fresh(), carol = await fresh();
    const releasedDevices = [entryOf(me1, me), entryOf(them1, them), entryOf(carol, other)];
    const v4 = await releasedRoster(me1, 4, releasedDevices, undefined, 39_000);
    const v5 = await releasedRoster(me1, 5, releasedDevices, v4, 40_000);
    const clock = { now: 45_000 };
    const { engine, published, until } = await engineWith(clock, undefined, () => {
      records.set(`roster-history:${local.id}:${roomId}`, [v4, v5]);
      records.delete(`room-created:${local.id}:${roomId}`);
    });
    expect(engine.admissionsPaused()).toBe(true);
    await engine.noteRemoval({ deviceId: carol.id });
    expect(engine.localRemovals.map((r: { id: string }) => r.id)).toEqual([carol.id]);
    // Nothing signed by the removal itself, and nothing recorded as an admission meanwhile.
    expect(published()).toEqual([]);
    expect(engine.vouches).toEqual([]);
    await engine.update(statusWith({
      ownerId: me, relayUrl: 'wss://relay.test', roster: v5,
      members: [{ id: me, name: 'me', role: 'human', joinedAt: 2000 }, { id: them, name: 'them', role: 'human', joinedAt: 3000 }, { id: other, name: 'carol', role: 'human', joinedAt: 3000 }],
      devices: [recordOf(me1, me, 's-me', null), recordOf(them1, them, 's-t1', them1.cap), recordOf(carol, other, 's-c', carol.cap)],
    }));
    await until(() => published().length === 1 && !engine.publishingRoster);
    const v6 = published()[0]!;
    expect((await verifyRoster(v6, { roomId, previous: v5, legacy: true })).ok).toBe(true);
    expect(ids(v6.body.devices)).toEqual(ids([me1, them1]));
    expect(v6.body.removed).toEqual([{ id: carol.id, at: expect.any(Number), revoked: true, cut: true, memberId: other, person: true }]);
    await engine.close();
  });

  test('upgrade from the released format, on a member\'s device: it trusts and sends nothing on the kept roster, shows its statement, says it waits until the host lists it, then sends; an old-format roster is refused after', async () => {
    const me1 = await self(), me2 = await fresh(), host = await fresh(), bot = await fresh();
    const botMember = crypto.randomUUID();
    const botEntry: RosterEntry = { ...entryOf(bot, botMember), role: 'agent', operatorId: them };
    const releasedDevices = [entryOf(host, them), entryOf(me1, me), entryOf(me2, me), botEntry];
    const v4 = await releasedRoster(host, 4, releasedDevices, undefined, 24_000);
    const v5 = await releasedRoster(host, 5, releasedDevices, v4, 25_000);
    const { engine, calls, until } = await engineWith(undefined, undefined, () => {
      records.set(`roster-history:${local.id}:${roomId}`, [v4, v5]);
      records.delete(`room-created:${local.id}:${roomId}`);
    });
    const devices = (caps: Record<string, DeviceCapability>) => [recordOf(host, them, 's-host', caps[host.id] ?? null), recordOf(me1, me, 's-me', caps[me1.id] ?? null),
      recordOf(me2, me, 's-me2', caps[me2.id] ?? null), recordOf(bot, botMember, 's-bot', caps[bot.id] ?? null)];
    const status = (roster: SignedRoster, caps: Record<string, DeviceCapability> = {}) =>
      statusWith({ relayUrl: 'wss://relay.test', roster, devices: devices(caps), members: members({ [me]: 2000, [them]: 1000, [botMember]: 3000 }) });
    engine.messages.push(await storedAt(me1, me, 'members only', 1, 26_000));
    await engine.update(status(v5));
    expect(engine.rosterAnchor).toEqual(v5);
    expect(engine.verifiedRoster).toBeUndefined();
    expect(engine.trust.entries).toEqual([]);
    expect(engine.relayRecipients()).toEqual([]);
    expect(await ask(engine, host.id)).toEqual([]);
    expect((await engine.prepareStatus(status(v5))).trust).toMatchObject({ waiting: true });
    // It shows the service its statement, so the host can list it once the host's device has updated.
    await until(() => calls.some(c => c.action === 'profile' && c.payload.cap));
    const shown = calls.find(c => c.action === 'profile' && c.payload.cap)!.payload;
    expect(await verifyDeviceCapability(local.publicKey, { room: roomId, deviceId: local.id, enc: shown.enc, encVersion: shown.encVersion }, shown.cap)).toBe(true);
    // The host's first roster after updating: only the host listed, this device and the rest waiting.
    const timed = (e: RosterEntry, at: number, cap: DeviceCapability | null) => ({ ...e, admittedAt: at, ...(cap ? { cap } : {}) });
    const bare = (e: RosterEntry) => (({ cap: _c, ...rest }) => rest)(e);
    const v6 = await rosterBy(host, 6, [timed(entryOf(host, them), 1000, host.cap)], { prev: v5, at: 26_000,
      waiting: [timed(bare(entryOf(me1, me)), 2000, null), timed(bare(entryOf(me2, me)), 2000, null), timed(bare(botEntry), 3000, null)] });
    await engine.update(status(v6, { [host.id]: host.cap }));
    expect(engine.verifiedRoster).toEqual(v6);
    expect(engine.trust.has(host.id)).toBe(true);
    expect(engine.trust.has(local.id)).toBe(false);
    expect((await engine.prepareStatus(status(v6, { [host.id]: host.cap }))).trust).toMatchObject({ waiting: true });
    expect(await ask(engine, bot.id)).toEqual([]);
    // Listed: no longer waiting; the host and the listed agent get its messages, the other device still waits.
    const v7 = await rosterBy(host, 7, [timed(entryOf(host, them), 1000, host.cap), timed({ ...entryOf(me1, me), cap: shown.cap, enc: shown.enc, encVersion: shown.encVersion, encSig: shown.encSig }, 2000, shown.cap), timed(botEntry, 3000, bot.cap)],
      { prev: v6, at: 27_000, waiting: [timed(bare(entryOf(me2, me)), 2000, null)] });
    await engine.update(status(v7, { [host.id]: host.cap, [me1.id]: shown.cap, [bot.id]: bot.cap }));
    expect(engine.verifiedRoster).toEqual(v7);
    expect(engine.trust.has(local.id)).toBe(true);
    expect((await engine.prepareStatus(status(v7, { [host.id]: host.cap, [me1.id]: shown.cap, [bot.id]: bot.cap }))).trust?.waiting).toBeUndefined();
    expect(ids(engine.relayRecipients())).toEqual(ids([host, bot]));
    expect(await ask(engine, host.id)).toEqual(['members only']);
    expect(await ask(engine, me2.id)).toEqual([]);
    // An old-format roster from the host's key after it is refused: the device keeps v7.
    const old8 = await releasedRoster(host, 8, releasedDevices, v7, 28_000);
    await engine.update(status(old8, { [host.id]: host.cap, [me1.id]: shown.cap, [bot.id]: bot.cap }));
    expect(engine.rosterAnchor).toEqual(v7);
    expect(engine.verifiedRoster).toEqual(v7);
    // The host may be reached over the channel `ask` opened; the agent over the relay; the waiting device not at all.
    expect(ids(engine.relayRecipients()).filter(id => id !== host.id)).toEqual([bot.id]);
    await engine.close();
  });

  test('a host transfer carries the waiting devices', async () => {
    const me1 = await self(), next = await fresh(), guest = await fresh();
    const { engine, calls } = await engineWith({ now: 30_000 }, (action, payload) =>
      action === 'roster-publish' ? { roster: payload.roster } : {});
    const v1 = await rosterBy(me1, 1, [entryOf(me1, me, 1000), entryOf(next, me, 1500)], { waiting: [entryOf(guest, them, 2000, null)], at: 2000 });
    await engine.update(statusWith({ ownerId: me, roster: v1, devices: [recordOf(me1, me), recordOf(next, me, 's-next'), recordOf(guest, them, 's-guest', null)] }));
    expect(engine.verifiedRoster).toEqual(v1);
    const handoff = await engine.publishHostTransfer(next.id);
    expect(handoff.body.waiting).toEqual(v1.body.waiting);
    expect((await verify(handoff, v1)).ok).toBe(true);
    expect(calls.some(c => c.action === 'roster-publish')).toBe(true);
    await engine.close();
  });

  /**
   * The one-time upgrade wait on the host's device, from the state the released code leaves: its kept rosters (no head
   * mark, times, member record or statements) and nothing of admissions (it keeps no vouches). The room service keeps
   * the host from signing (it serves the host's device without its encryption key; naming another owner no longer
   * does, as the kept roster names the host), then lets it sign and lists a newcomer's device under `named`: an
   * existing member, or a fresh member id. `kept`: a vouch already stored for the newcomer, as a new person.
   */
  const upgradeWait = async (named: 'them' | 'fresh', kept: boolean) => {
    const me1 = await self(), them1 = await fresh(), nc = await fresh();
    const freshMember = crypto.randomUUID(), ncMember = named === 'them' ? them : freshMember;
    const v4 = await releasedRoster(me1, 4, [entryOf(me1, me), entryOf(them1, them)], undefined, 39_000);
    const v5 = await releasedRoster(me1, 5, [entryOf(me1, me), entryOf(them1, them)], v4, 40_000);
    const clock = { now: 45_000 };
    const vouchesKey = `roster-vouches:${local.id}:${roomId}`;
    const { engine, published, until } = await engineWith(clock, undefined, () => {
      records.set(`roster-history:${local.id}:${roomId}`, [v4, v5]);
      records.delete(`room-created:${local.id}:${roomId}`);
      if (kept) records.set(vouchesKey, [{ at: 44_000, device: { id: nc.id, publicKey: nc.publicKey }, decided: true, bound: true, member: { role: 'human' } }]);
    });
    const memberList = [{ id: me, name: 'me', role: 'human', joinedAt: 2000 }, { id: them, name: 'them', role: 'human', joinedAt: 1000 },
      ...(named === 'fresh' ? [{ id: freshMember, name: 'carol', role: 'human', joinedAt: 50_000 }] : [])];
    const base = { relayUrl: 'wss://relay.test', roster: v5, members: memberList };
    await engine.update(statusWith({ ...base, ownerId: them, devices: [{ ...recordOf(me1, me, 's-me', null), enc: undefined }, recordOf(them1, them, 's-t1', null)] }));
    await Bun.sleep(100);
    // Held: the anchor is the kept roster, nothing is trusted by it, and nothing was signed.
    expect(engine.rosterAnchor).toEqual(v5);
    expect(engine.verifiedRoster).toBeUndefined();
    expect(published()).toEqual([]);
    // The host records no admission and refuses one (source.ts command refuses it before the service hears of it).
    expect(engine.admissionsPaused()).toBe(true);
    expect(engine.refusesAdmission()).toBe(true);
    const before = structuredClone(engine.vouches);
    await engine.vouch({ device: { id: nc.id, publicKey: nc.publicKey }, decided: true, bound: true, member: { role: 'human' } });
    await expect(engine.confirmDevices([{ id: nc.id, publicKey: nc.publicKey, member: { memberId: them, role: 'human' } }])).rejects.toMatchObject({ code: 'admission-roster-upgrading' });
    expect(engine.vouches).toEqual(before);
    expect(records.get(vouchesKey)).toEqual(kept ? before : undefined);
    const oldBody = { kind: 'message' as const, roomId, id: crypto.randomUUID(), deviceId: me1.id, memberId: me, text: 'written at 44000, before the newcomer was admitted', at: 44_000, seq: 1, visibility: 'members' as const, audienceUntil: 44_000, audienceRoster: 5 };
    engine.messages.push({ packet: { body: oldBody, signature: await me1.sign(oldBody) }, targets: [], receipts: [], receivedAt: 44_000 });
    clock.now = 50_000;
    const status = (roster: SignedRoster) => statusWith({ ...base, roster, ownerId: me, devices: [recordOf(me1, me, 's-me', null), recordOf(them1, them, 's-t1', them1.cap), recordOf(nc, ncMember, 's-nc', nc.cap)] });
    await engine.update(status(v5));
    await until(() => published().length === 1 && !engine.publishingRoster);
    const v6 = published()[0]!;
    await until(() => engine.verifiedRoster?.body.version === 6);
    expect(engine.admissionsPaused()).toBe(false);
    const listed = (r: SignedRoster | undefined) => [...(r?.body.devices ?? []), ...(r?.body.waiting ?? [])].find(d => d.id === nc.id);
    return { engine, nc, v6, ncEntry: listed(v6), listed, status, published, until, freshMember, vouchesKey };
  };

  test('the upgrade wait, from the released state: the host admits no one; the service naming the newcomer under an existing member gets it listed under none, now or after', async () => {
    const { engine, nc, v6, ncEntry, listed, status, published, until } = await upgradeWait('them', false);
    expect(ncEntry).toBeUndefined();
    expect(v6.body.memberJoins!.some(j => j.id === them)).toBe(true);
    expect(await ask(engine, nc.id)).toEqual([]);
    // Admitted again after the wait, as a new person: the service's member is one the roster records, so never listed.
    await engine.vouch({ device: { id: nc.id, publicKey: nc.publicKey }, decided: true, bound: true, member: { role: 'human' } });
    expect(engine.vouches).toHaveLength(1);
    for (let i = 0; i < 5; i++) { engine.lastRosterPublishAt = 0; await engine.update(status(published().at(-1)!)); await Bun.sleep(30); await until(() => !engine.publishingRoster); }
    expect(published().map(listed).filter(Boolean)).toEqual([]);
    expect(engine.vouches[0].member.memberId).toBeUndefined();
    expect(await ask(engine, nc.id)).toEqual([]);
    await engine.close();
  });

  test('the upgrade wait, from the released state: the host admits no one; a newcomer under a new member is admitted once the wait ends, with its own join time and nothing older', async () => {
    const { engine, nc, ncEntry, listed, status, published, until, freshMember } = await upgradeWait('fresh', false);
    expect(ncEntry).toBeUndefined();
    await engine.vouch({ device: { id: nc.id, publicKey: nc.publicKey }, decided: true, bound: true, member: { role: 'human' } });
    engine.lastRosterPublishAt = 0;
    for (let i = 0; i < 20 && published().length < 2; i++) { await engine.update(status(published().at(-1)!)); await Bun.sleep(50); await until(() => published().length === 2 || !engine.publishingRoster); }
    await until(() => published().length === 2);
    const v7 = published()[1]!;
    expect(listed(v7)).toMatchObject({ memberId: freshMember, admittedAt: 50_000 });
    expect(v7.body.memberJoins!.find(j => j.id === freshMember)?.at).toBe(50_000);
    await until(() => engine.verifiedRoster?.body.version === 7);
    expect(await ask(engine, nc.id)).toEqual([]);
    await engine.close();
  });

  test('a vouch already stored when the wait starts is judged against the kept roster: never under a member it lists, under a new member as before', async () => {
    const them = await upgradeWait('them', true);
    expect(them.ncEntry).toBeUndefined();
    expect(them.engine.vouches[0].member.memberId).toBeUndefined();
    expect(await ask(them.engine, them.nc.id)).toEqual([]);
    await them.engine.close();
    records.clear();
    const fresh = await upgradeWait('fresh', true);
    expect(fresh.ncEntry).toMatchObject({ memberId: fresh.freshMember });
    expect(await ask(fresh.engine, fresh.nc.id)).toEqual([]);
    await fresh.engine.close();
  });
});

describe('a member gets the earlier history when it joins or never (roster-newcomers.ts)', () => {
  test('a roster that adds a member with it verifies; one that gives it to a member already there does not', async () => {
    const host = await fresh(), a = await fresh(), hostEntry = entryOf(host, them, 1000);
    const next = async (prev: SignedRoster, devices: RosterEntry[], joins: MemberJoin[]) => signRoster({
      v: 1, room: roomId, version: prev.body.version + 1, prev: await hashRosterBody(prev.body), at: prev.body.at + 1, host: host.id,
      devices: [...devices].sort((x, y) => x.id.localeCompare(y.id)), removed: [], memberJoins: [...joins].sort((x, y) => (x.id < y.id ? -1 : 1)),
    }, host.sign);
    const v1 = await rosterBy(host, 1, [hostEntry]), first = v1.body.memberJoins!;
    const both = [hostEntry, entryOf(a, me, 2000)];
    const withIt = await next(v1, both, [...first, { id: me, at: 2000, history: true }]);
    expect((await verify(withIt, v1)).ok).toBe(true);
    const without = await next(v1, both, [...first, { id: me, at: 2000 }]);
    expect((await verify(without, v1)).ok).toBe(true);
    const later = await next(without, both, [...first, { id: me, at: 2000, history: true }]);
    expect(await verify(later, without)).toMatchObject({ ok: false, reason: expect.stringContaining('the earlier history after it joined') });
    const bad = await next(v1, both, [...first, { id: me, at: 2000, history: 5 as never }]);
    expect(await verify(bad, v1)).toMatchObject({ ok: false, reason: 'Malformed roster history share' });
  });

  test('handing the room to another host, or to another device of the host, keeps the setting and who joined with it', async () => {
    const host = await fresh(), a = await fresh(), devices = [entryOf(host, them, 1000), entryOf(a, me, 2000)].sort((x, y) => x.id.localeCompare(y.id));
    const joins: MemberJoin[] = [{ id: them, at: 1000 }, { id: me, at: 2000, history: true as const }].sort((x, y) => (x.id < y.id ? -1 : 1));
    for (const setting of [{ newcomersSeeAll: 5000 }, { historyForNewcomers: true as const, historySince: 6000 }, {}]) {
      const v1 = await signRoster({ v: 1, room: roomId, version: 1, prev: '', at: Date.now(), host: host.id, devices, removed: [], memberJoins: joins, ...setting }, host.sign);
      const { historyForNewcomers, historySince, newcomersSeeAll, memberJoins, host: next } = (await hostTransferRoster(roomId, v1, a.id, Date.now(), host.sign)).body;
      expect({ next, memberJoins, set: JSON.parse(JSON.stringify({ historyForNewcomers, historySince, newcomersSeeAll })) }).toEqual({ next: a.id, memberJoins: joins, set: setting });
      expect((await verify(await hostTransferRoster(roomId, v1, a.id, Date.now(), host.sign), v1)).ok).toBe(true);
      expect((await hostFailoverRoster(roomId, v1, a.id, Date.now(), a.sign)).body).toMatchObject({ host: a.id, memberJoins: joins, ...setting });
    }
  });
});

describe('the workspace share is signed into the roster and never taken back (roster-workspace.ts)', () => {
  const step = async (host: Dev, prev: SignedRoster, devices: RosterEntry[], joins: MemberJoin[]) => signRoster({
    v: 1, room: roomId, version: prev.body.version + 1, prev: await hashRosterBody(prev.body), at: prev.body.at + 1, host: host.id,
    devices: [...devices].sort((a, b) => a.id.localeCompare(b.id)), removed: [], memberJoins: joins,
  }, host.sign);
  test('a roster that shares it verifies; one that takes it back, or carries a malformed share, does not', async () => {
    const host = await fresh(), a = await fresh();
    const devices = [entryOf(host, them, 1000), entryOf(a, me, 2000)];
    const v1 = await rosterBy(host, 1, devices);
    const shared = v1.body.memberJoins!.map(j => (j.id === me ? { ...j, workspace: true as const } : j));
    const v2 = await step(host, v1, devices, shared);
    expect((await verify(v2, v1)).ok).toBe(true);
    const v3 = await step(host, v2, devices, v1.body.memberJoins!);
    expect(await verify(v3, v2)).toMatchObject({ ok: false, reason: expect.stringContaining('takes the workspace') });
    const bad = await step(host, v1, devices, v1.body.memberJoins!.map(j => ({ ...j, workspace: 'yes' as never })));
    expect(await verify(bad, v1)).toMatchObject({ ok: false, reason: 'Malformed roster workspace share' });
  });
});

describe('the first roster must list the device (roster-check.ts listsDevice)', () => {
  test('a device the roster keeps waiting for a capability is not listed, nor one a waiting device certifies', async () => {
    const host = await fresh(), waiting = await fresh(), newcomer = await fresh(), old = await fresh();
    const v1 = await rosterBy(host, 1, [entryOf(host, them, 1), entryOf(old, me, 1, null)], { waiting: [entryOf(waiting, me, 1, null)] });
    expect(await listsDevice(v1, roomId, host.id, undefined)).toBe(true);
    expect(await listsDevice(v1, roomId, waiting.id, undefined)).toBe(false);
    // A certificate counts only from a device listed with the capability (roster-crypto.ts verifyDelegatedRosterEntry).
    const subject = entryOf(newcomer, me);
    const cert = async (by: Dev) => ({ ...subject, cert: await signDelegatedEntry(by.sign, roomId, subject, by.id, { version: 1, hash: await hashRosterBody(v1.body) }) });
    expect(await listsDevice(v1, roomId, newcomer.id, [await cert(waiting)])).toBe(false);
    expect(await listsDevice(v1, roomId, newcomer.id, [await cert(old)])).toBe(false);
    expect(await listsDevice(v1, roomId, newcomer.id, [await cert(host)])).toBe(true);
    // A device an older host listed without one is listed: that roster anchors the chain, though it is trusted with nothing.
    expect(await listsDevice(v1, roomId, old.id, undefined)).toBe(true);
    expect(rosterUsable(v1)).toBe(false);
  });
});
