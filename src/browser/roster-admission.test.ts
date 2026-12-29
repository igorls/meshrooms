import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { fakeStorage, installFakeIndexedDB } from './test-indexeddb';
import { BrowserPeers, type SavedMessage } from './peers';
import { claimFence, identity, sign as localSign } from './storage';
import { buildHistoryHave, mayServeMessage as serveWith, type HistoryPacket, type ServeOptions } from './history-sync';
import { messageAudience, rosterAudienceUntil, rosterJoinedAt, rosterServeRule } from './history-roster';
import {
  exportRawPublicKey, generateEncKeyPair, hashRosterBody, signEncBinding, signRoster,
  MAX_ROSTER_MEMBERS, MAX_ROSTER_TIME, type DeviceCapability, type MemberJoin, type RosterEntry, type SignedRoster,
} from './relay-crypto';
import { signDelegatedEntry, signDeviceCapability, verifyDelegatedRosterEntry, verifyRoster } from './roster-crypto';
import { catchUpRoster, catchUpToRoster, resumeRosterAnchor } from './roster-check';
import { hostClockWarning, nextMemberJoins, rosterSignedAt, stampAdmissions } from './roster-stamp';
import { DEFAULT_ROOM_SETTINGS, type RoomStatus } from './protocol';

/**
 * Members-only history follows host-signed admission times (relay-crypto.ts RosterEntry.admittedAt, roster-trust.ts
 * stampAdmissions, history-sync.ts rosterJoinedAt): once a room has a roster, the room service's record of when someone
 * joined, and the join times it reports to authors, no longer decide which older messages a member is handed.
 */
installFakeIndexedDB();
/** mayServeMessage with the roster's rules, as a browser that holds a verified roster has them (roster-check.ts). */
const mayServeMessage = (...[entry, requester, status, self, roster, options]: Parameters<typeof serveWith>) =>
  serveWith(entry, requester, status, self, roster, { rosterRule: rosterServeRule, ...(options as ServeOptions | undefined) });
const records = fakeStorage.records;
beforeEach(() => { records.clear(); fakeStorage.writes = 0; fakeStorage.failWith = undefined; });

const OriginalPC = globalThis.RTCPeerConnection;
/** Enough of a connection for the engine to offer one; history here is driven over fake channels. */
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
const me = crypto.randomUUID(), them = crypto.randomUUID(), other = crypto.randomUUID(), newcomer = crypto.randomUUID();

type Dev = { id: string; publicKey: string; sign: (v: unknown) => Promise<string>; enc: string; encVersion: number; encSig: string; cap: DeviceCapability };
const keyPair = async () => {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']) as CryptoKeyPair;
  const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('base64');
  const id = Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(publicKey, 'base64'))).toString('hex');
  const sign = async (value: unknown) => Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey,
    new TextEncoder().encode(JSON.stringify(value)))).toString('base64');
  return { id, publicKey, sign };
};
const withEnc = async (k: { id: string; publicKey: string; sign: (v: unknown) => Promise<string> }): Promise<Dev> => {
  const enc = await exportRawPublicKey((await generateEncKeyPair(true)).publicKey);
  return { ...k, enc, encVersion: 1, encSig: await signEncBinding(k.sign, { room: roomId, deviceId: k.id, enc, encVersion: 1 }),
    // Every device of this release shows a capability (relay-crypto.ts, DeviceCapability).
    cap: await signDeviceCapability(k.sign, { room: roomId, deviceId: k.id, enc, encVersion: 1, at: 1 }) };
};
const local = await identity();
const self = async (): Promise<Dev> => ({ id: local.id, publicKey: local.publicKey, sign: localSign, enc: local.encPublicKey, encVersion: local.encVersion,
  encSig: await signEncBinding(localSign, { room: roomId, deviceId: local.id, enc: local.encPublicKey, encVersion: local.encVersion }),
  cap: await signDeviceCapability(localSign, { room: roomId, deviceId: local.id, enc: local.encPublicKey, encVersion: local.encVersion, at: 1 }) });
/** Another device, sorting above this one (so this engine offers it a connection). */
const fresh = async () => { for (;;) { const k = await keyPair(); if (k.id > local.id) return withEnc(k); } };

const entryOf = (d: Dev, memberId: string, admittedAt?: number): RosterEntry => ({
  id: d.id, sign: d.publicKey, enc: d.enc, encVersion: d.encVersion, encSig: d.encSig, memberId, role: 'human',
  ...(admittedAt !== undefined ? { admittedAt } : {}), cap: d.cap,
});
const recordOf = (d: Dev, memberId: string, admittedAt = 1, session?: string) =>
  ({ id: d.id, publicKey: d.publicKey, label: 'd', memberId, admittedAt, enc: d.enc, encVersion: d.encVersion, encSig: d.encSig, cap: d.cap, ...(session ? { session } : {}) });
/**
 * The member record a host would carry, unless `joins` says otherwise (null: none): when every device carries a time,
 * the members `prev` recorded, each at the earlier of its recorded time and its devices' times here, plus the members
 * listed here first, at their earliest device's time.
 */
function joinsFor(devices: RosterEntry[], prev?: SignedRoster): MemberJoin[] | undefined {
  if (!devices.length || devices.some(d => typeof d.admittedAt !== 'number' || d.admittedAt <= 0)) return undefined;
  // As an honest host records them (roster-stamp.ts): a member with no device left departs, one listed again rejoins.
  return nextMemberJoins(prev, devices).memberJoins;
}
/** The member record a host forging a device's time makes to go with it: the member joins no later than that device. */
function forgedJoins(devices: RosterEntry[], prev?: SignedRoster): MemberJoin[] | undefined {
  const joins = joinsFor(devices, prev);
  return joins?.map(j => {
    const times = devices.filter(d => d.memberId === j.id).map(d => d.admittedAt!);
    return times.length ? { id: j.id, at: Math.min(j.at, ...times) } : j;
  });
}
async function rosterBy(host: Dev, version: number, devices: RosterEntry[], options: { prev?: SignedRoster; at?: number; hostId?: string; removed?: { id: string; at: number; revoked: boolean }[]; joins?: MemberJoin[] | null; forge?: true } = {}) {
  const memberJoins = options.joins === null ? undefined : options.joins ?? (options.forge ? forgedJoins : joinsFor)(devices, options.prev);
  return signRoster({
    v: 1, room: roomId, version, prev: options.prev ? await hashRosterBody(options.prev.body) : '', at: options.at ?? 10_000 + version, host: options.hostId ?? host.id,
    devices: [...devices].sort((a, b) => a.id.localeCompare(b.id)), removed: options.removed ?? [], ...(memberJoins ? { memberJoins } : {}),
  }, host.sign);
}
const verify = (roster: SignedRoster, previous?: SignedRoster) => verifyRoster(roster, { roomId, ...(previous ? { previous } : {}) });
/** A device holding `anchor` that missed versions: it takes `target` only through every roster in between (roster-check.ts). */
const catchUp = (anchor: SignedRoster, host: Dev, steps: SignedRoster[], target = steps.at(-1)) =>
  catchUpRoster({ roomId, anchor, anchorHost: host.id, steps: steps.map(roster => ({ roster })), ...(target ? { target } : {}) });
const members = (joined: Record<string, number | undefined>) => Object.entries(joined).map(([id, joinedAt]) => ({ id, name: id.slice(0, 4), role: 'human' as const, ...(joinedAt !== undefined ? { joinedAt } : {}) }));
async function stored(author: Dev, memberId: string, text: string, fields: Record<string, unknown> = {}, receivedAt = 50_000): Promise<SavedMessage> {
  const body = { kind: 'message' as const, roomId, id: crypto.randomUUID(), deviceId: author.id, memberId, text, at: receivedAt, ...fields };
  return { packet: { body, signature: await author.sign(body) }, targets: [], receipts: [], receivedAt } as SavedMessage;
}

describe('a roster entry\'s admission time (relay-crypto.ts verifyRoster)', () => {
  test('a roster without admission times still verifies, and an entry field this release does not know is ignored, as peers from before admission times ignore admittedAt', async () => {
    const host = await fresh(), alex = await fresh();
    expect((await verify(await rosterBy(host, 1, [entryOf(host, them), entryOf(alex, other)]))).ok).toBe(true);
    const unknown = await rosterBy(host, 1, [{ ...entryOf(host, them), laterField: 'x' } as RosterEntry, entryOf(alex, other)]);
    expect((await verify(unknown)).ok).toBe(true);
    // The signature and the chained hash cover the field, so it cannot be added or changed on the way.
    const withTimes = await rosterBy(host, 1, [entryOf(host, them, 1000), entryOf(alex, other, 2000)]);
    expect((await verify(withTimes)).ok).toBe(true);
    const tampered = structuredClone(withTimes);
    tampered.body.devices.find(d => d.id === alex.id)!.admittedAt = 3000;
    expect(await verify(tampered)).toMatchObject({ ok: false, reason: 'Invalid host signature on roster' });
    expect(await verify(await rosterBy(host, 1, [entryOf(host, them, 0), entryOf(alex, other)]))).toMatchObject({ ok: false, reason: 'Malformed device roster entry' });
    expect(await verify(await rosterBy(host, 1, [{ ...entryOf(host, them), admittedAt: '5' } as unknown as RosterEntry]))).toMatchObject({ ok: false });
  });

  test('a later roster may not change or drop an admission time; a new device, a device listed again after a removal, and the first roster that adds times verify', async () => {
    const host = await fresh(), alex = await fresh(), late = await fresh();
    const v1 = await rosterBy(host, 1, [entryOf(host, them, 1000), entryOf(alex, other, 2000)], { at: 2000 });
    const changed = await rosterBy(host, 2, [entryOf(host, them, 1000), entryOf(alex, other, 1)], { prev: v1, forge: true });
    expect(await verify(changed, v1)).toMatchObject({ ok: false, reason: `Roster changes the admission time of device ${alex.id.slice(0, 8)}` });
    const dropped = await rosterBy(host, 2, [entryOf(host, them, 1000), entryOf(alex, other)], { prev: v1 });
    expect(await verify(dropped, v1)).toMatchObject({ ok: false, reason: 'Roster lists a device without an admission time' });
    const added = await rosterBy(host, 2, [entryOf(host, them, 1000), entryOf(alex, other, 2000), entryOf(late, newcomer, 9000)], { prev: v1, at: 9000 });
    expect((await verify(added, v1)).ok).toBe(true);
    // Removed, then listed again on a new decision: a new time is that device's new admission.
    const removed = await rosterBy(host, 3, [entryOf(host, them, 1000), entryOf(late, newcomer, 9000)], { prev: added, at: 9500, removed: [{ id: alex.id, at: 9500, revoked: false }] });
    expect((await verify(removed, added)).ok).toBe(true);
    const back = await rosterBy(host, 4, [entryOf(host, them, 1000), entryOf(alex, other, 12_000), entryOf(late, newcomer, 9000)], { prev: removed, at: 12_000 });
    expect((await verify(back, removed)).ok).toBe(true);
    // Listed again with a time from before the roster that removed it: refused.
    const backdatedReturn = await rosterBy(host, 4, [entryOf(host, them, 1000), entryOf(alex, other, 2000), entryOf(late, newcomer, 9000)], { prev: removed, at: 12_000 });
    expect(await verify(backdatedReturn, removed)).toMatchObject({ ok: false, reason: `Roster gives device ${alex.id.slice(0, 8)} an admission time from before it was listed` });
    // A roster from before admission times, then the first roster that carries them (trust on first use).
    const old = await rosterBy(host, 1, [entryOf(host, them), entryOf(alex, other)]);
    const upgraded = await rosterBy(host, 2, [entryOf(host, them, 1000), entryOf(alex, other, 2000)], { prev: old });
    expect((await verify(upgraded, old)).ok).toBe(true);
    // A verifier with no roster before it cannot compare, as with every other chain check.
    expect((await verify(changed)).ok).toBe(true);
  });

  test('a new device gets no time from before it was listed (a colluding or new host backdating a member), a roster may be signed before the one it follows, and times are all or none', async () => {
    const host = await fresh(), alex = await fresh(), late = await fresh(), extra = await fresh();
    const v1 = await rosterBy(host, 1, [entryOf(host, them, 1000), entryOf(alex, other, 2000), entryOf(late, newcomer, 9000)], { at: 9000 });
    // Another device under the newcomer's member with an old time would move that member's join time back to it.
    const backdated = await rosterBy(host, 2, [...v1.body.devices, entryOf(extra, newcomer, 1)], { prev: v1, at: 9500, forge: true });
    expect(await verify(backdated, v1)).toMatchObject({ ok: false, reason: `Roster gives device ${extra.id.slice(0, 8)} an admission time from before it was listed` });
    expect(rosterJoinedAt(backdated, newcomer)).toBe(1);
    // No later than the newest time the roster before carries, even if after it was signed.
    const notAfterNewest = await rosterBy(host, 2, [...v1.body.devices, entryOf(extra, newcomer, 9000)], { prev: v1, at: 9500 });
    expect((await verify(notAfterNewest, v1)).ok).toBe(false);
    expect((await verify(await rosterBy(host, 2, [...v1.body.devices, entryOf(extra, newcomer, 9001)], { prev: v1, at: 9500 }), v1)).ok).toBe(true);
    // A roster signed before the one it follows (its host's clock is behind, or the one before was ahead): admission
    // times carry the order, not `at`, so it verifies; a newcomer still comes after the newest admission time.
    expect((await verify(await rosterBy(host, 2, v1.body.devices, { prev: v1, at: 8999 }), v1)).ok).toBe(true);
    expect((await verify(await rosterBy(host, 2, [...v1.body.devices, entryOf(extra, other, 8999)], { prev: v1, at: 8999 }), v1)).ok).toBe(false);
    // Some devices with a time and some without: refused, even as a first roster.
    expect(await verify(await rosterBy(host, 1, [entryOf(host, them, 1000), entryOf(alex, other)]))).toMatchObject({ ok: false, reason: 'Roster lists a device without an admission time' });
  });

  test('a device that missed versions takes a newer roster only through the verified chain, and the admission rules hold at every step', async () => {
    const host = await fresh(), alex = await fresh(), late = await fresh(), extra = await fresh();
    const held = await rosterBy(host, 1, [entryOf(host, them, 1000), entryOf(alex, other, 2000), entryOf(late, newcomer, 9000)], { at: 9000 });
    const v2 = await rosterBy(host, 2, [...held.body.devices, entryOf(extra, newcomer, 9500)], { prev: held, at: 9500 });
    const v3 = await rosterBy(host, 3, v2.body.devices, { prev: v2, at: 9800 });
    // A roster that does not follow the one held is never compared with it on times alone.
    expect(await verify(v3, held)).toMatchObject({ ok: false, reason: 'Roster version 3 does not follow previous 1' });
    // Through every roster in between: reached.
    expect((await catchUp(held, host, [v2, v3])).reached).toBe(v3);
    // The service leaving a version out stops the walk at the roster held.
    const gap = await catchUp(held, host, [v3]);
    expect(gap.reached).toBe(held);
    expect(gap.reason).toContain('where version 2 was due');
    // A step rewriting a time, or listing a device new to the chain with a time from before it: the walk stops there.
    const rewritten = await rosterBy(host, 2, [entryOf(host, them, 1000), entryOf(alex, other, 2000), entryOf(late, newcomer, 1)], { at: 9800, prev: held, forge: true });
    expect((await catchUp(held, host, [rewritten])).reason).toContain(`Roster changes the admission time of device ${late.id.slice(0, 8)}`);
    const backdated = await rosterBy(host, 2, [...held.body.devices, entryOf(extra, newcomer, 5000)], { at: 9800, prev: held, forge: true });
    expect((await catchUp(held, host, [backdated])).reason).toContain(`Roster gives device ${extra.id.slice(0, 8)} an admission time from before it was listed`);
    // A device that held a roster without times takes the first roster with times it sees on first use.
    const untimed = await rosterBy(host, 1, [entryOf(host, them), entryOf(alex, other)], { at: 9000 });
    expect((await verify(await rosterBy(host, 2, [entryOf(host, them, 1000), entryOf(alex, other, 2000), entryOf(extra, newcomer, 5000)], { at: 9800, prev: untimed }), untimed)).ok).toBe(true);
  });

  test('the roster records every member it has listed with its join time; a later roster may not drop one or change its time, and a new member is never admitted under one', async () => {
    const { bindingHolds } = await import('./roster-trust');
    const host = await fresh(), gone = await fresh(), late = await fresh();
    const departed = crypto.randomUUID();
    const v1 = await rosterBy(host, 1, [entryOf(host, them, 1000), entryOf(gone, departed, 1500)], { at: 1500 });
    expect(v1.body.memberJoins).toEqual([{ id: them, at: 1000 }, { id: departed, at: 1500 }].sort((a, b) => (a.id < b.id ? -1 : 1)));
    expect((await verify(v1)).ok).toBe(true);
    const removal = { prev: v1, at: 8000, removed: [{ id: gone.id, at: 8000, revoked: true }] };
    expect(await verify(await rosterBy(host, 2, [entryOf(host, them, 1000)], { ...removal, joins: [{ id: them, at: 1000 }] }), v1))
      .toMatchObject({ ok: false, reason: 'Roster drops a member an earlier roster recorded' });
    const next = nextMemberJoins(v1, [entryOf(host, them, 1000)], them, { at: 8000 });
    expect(await verify(await rosterBy(host, 2, [entryOf(host, them, 1000)], { ...removal, joins: next.memberJoins.map(j => (j.id === departed ? { ...j, at: 1400 } : j)) }), v1))
      .toMatchObject({ ok: false, reason: `Roster changes the join time of member ${departed.slice(0, 8)}` });
    // The member left with no device departs, in this roster, and the roster says when; leaving that out is refused.
    expect(next.memberJoins).toEqual([{ id: them, at: 1000 }, { id: departed, at: 1500, left: { version: 2, at: 8000 } }].sort((a, b) => (a.id < b.id ? -1 : 1)));
    expect(await verify(await rosterBy(host, 2, [entryOf(host, them, 1000)], { ...removal, joins: v1.body.memberJoins! }), v1))
      .toMatchObject({ ok: false, reason: `Roster records member ${departed.slice(0, 8)} with no device and no departure` });
    for (const left of [{ version: 1, at: 8000 }, { version: 2, at: 1500 }, { version: 3, at: 8000 }]) {
      expect((await verify(await rosterBy(host, 2, [entryOf(host, them, 1000)], { ...removal, joins: next.memberJoins.map(j => (j.id === departed ? { ...j, left } : j)) }), v1)).ok).toBe(false);
    }
    const v2 = await rosterBy(host, 2, next.entries, { ...removal, joins: next.memberJoins });
    expect((await verify(v2, v1)).ok).toBe(true);
    // A new person (no member id decided) the service lists under the departed member's id: not a new member.
    const status = { members: members({ [them]: 1000, [departed]: 1 }) } as unknown as RoomStatus;
    expect(bindingHolds({ role: 'human' }, { memberId: departed }, status.members, v2)).toBe(false);
    expect(bindingHolds({ role: 'human' }, { memberId: departed }, status.members, { body: { ...v2.body, memberJoins: undefined } })).toBe(true);
    const fresh2 = crypto.randomUUID();
    expect(bindingHolds({ role: 'human' }, { memberId: fresh2 }, members({ [fresh2]: 1 }), v2)).toBe(true);
    // Without a roster to check against, a new person matches no member at all, not even one the service calls new: which
    // members the room has would be the service's word. A known member still matches itself.
    for (const named of [them, departed, fresh2]) expect(bindingHolds({ role: 'human' }, { memberId: named }, members({ [them]: 1000, [departed]: 1, [fresh2]: 1 }), undefined)).toBe(false);
    expect(bindingHolds({ role: 'human', memberId: them }, { memberId: them }, members({ [them]: 1000 }), undefined)).toBe(true);
    expect(bindingHolds({ role: 'human', memberId: them }, { memberId: fresh2 }, members({ [fresh2]: 1 }), undefined)).toBe(false);
    // A record that leaves out a listed member, records one as joining after its device, or a new member with a time
    // from before it was listed: refused. Times without a record, or a record without times: refused.
    expect(await verify(await rosterBy(host, 3, [entryOf(host, them, 1000), entryOf(late, newcomer, 9000)], { prev: v2, at: 9000, joins: v2.body.memberJoins! }), v2))
      .toMatchObject({ ok: false, reason: 'Roster member join times leave out a listed member' });
    expect(await verify(await rosterBy(host, 3, [entryOf(host, them, 1000), entryOf(late, newcomer, 9000)], { prev: v2, at: 9000, joins: [...v2.body.memberJoins!, { id: newcomer, at: 9001 }].sort((a, b) => (a.id < b.id ? -1 : 1)) }), v2))
      .toMatchObject({ ok: false, reason: `Roster records member ${newcomer.slice(0, 8)} as joining after its device was admitted` });
    expect(await verify(await rosterBy(host, 3, [entryOf(host, them, 1000), entryOf(late, newcomer, 9000)], { prev: v2, at: 9000, joins: [...v2.body.memberJoins!, { id: newcomer, at: 1200 }].sort((a, b) => (a.id < b.id ? -1 : 1)) }), v2))
      .toMatchObject({ ok: false, reason: `Roster gives member ${newcomer.slice(0, 8)} a join time from before it was listed` });
    expect(await verify(await rosterBy(host, 1, [entryOf(host, them, 1000)], { joins: null }))).toMatchObject({ ok: false, reason: 'Roster carries admission times without member join times' });
    expect(await verify(await rosterBy(host, 1, [entryOf(host, them)], { joins: [{ id: them, at: 1000 }] }))).toMatchObject({ ok: false, reason: 'Roster carries member join times without admission times' });
    // A device the host lists under the departed member later starts a new membership, at its own admission time: it
    // gets nothing from before, the member's own old messages included. Keeping the old time is refused.
    const v3 = await rosterBy(host, 3, [entryOf(host, them, 1000), entryOf(late, departed, 9000)], { prev: v2, at: 9000 });
    expect((await verify(v3, v2)).ok).toBe(true);
    expect(v3.body.memberJoins!.find(j => j.id === departed)).toEqual({ id: departed, at: 9000 });
    const old = await stored(gone, departed, 'departed member message', { visibility: 'members', audienceUntil: 1500, audienceRoster: 1 }, 5000);
    expect(mayServeMessage(old, late.id, status, them, v3, { selfDeviceId: host.id })).toBe(false);
    for (const joins of [v2.body.memberJoins!.map(j => (j.id === departed ? { id: departed, at: 1500 } : j)), v2.body.memberJoins!.map(j => (j.id === departed ? { id: departed, at: 2000 } : j))]) {
      expect(await verify(await rosterBy(host, 3, [entryOf(host, them, 1000), entryOf(late, departed, 9000)], { prev: v2, at: 9000, joins }), v2))
        .toMatchObject({ ok: false, reason: `Roster lists member ${departed.slice(0, 8)} again with a join time from before it departed` });
    }
  });

  test('N4: the member record never drops anyone: at its most a new member stays out, and a roster that only removes still publishes', async () => {
    const host = await fresh(), late = await fresh(), gone = await fresh();
    // Members recorded before (departed: they have no device in the roster).
    const filler = Array.from({ length: MAX_ROSTER_MEMBERS - 2 }, (_, i) => ({ id: `m${String(i).padStart(5, '0')}`, at: 500 + i, left: { version: 1, at: 9000 } }));
    const joins = [...filler, { id: them, at: 100 }, { id: other, at: 200 }].sort((a, b) => (a.id < b.id ? -1 : 1));
    const v1 = await rosterBy(host, 1, [entryOf(host, them, 1000), entryOf(gone, other, 2000)], { at: 10_000, joins });
    expect((await verify(v1)).ok).toBe(true);
    // A record past the most: refused.
    expect(await verify(await rosterBy(host, 1, [entryOf(host, them, 1000)], { joins: [...joins, { id: 'zzzz', at: 9 }] }))).toMatchObject({ ok: false, reason: 'Malformed roster member join times' });
    // A new member when the record is full: kept out of the roster, nothing dropped, and the roster verifies.
    const stamped = stampAdmissions([entryOf(host, them), entryOf(gone, other), entryOf(late, 'zzzz-new')], { current: v1, now: 20_000, serviceTime: () => 1 });
    const next = nextMemberJoins(v1, stamped, them);
    expect(next.refused).toEqual(['zzzz-new']);
    expect(next.entries.map(e => e.id).sort()).toEqual([host.id, gone.id].sort());
    expect(next.memberJoins).toEqual(v1.body.memberJoins!);
    const v2 = await rosterBy(host, 2, next.entries, { prev: v1, at: 20_000, joins: next.memberJoins });
    expect((await verify(v2, v1)).ok).toBe(true);
    // Removing a device (a compromised one, say) still publishes.
    const removing = nextMemberJoins(v2, [entryOf(host, them, 1000)], them);
    const v3 = await rosterBy(host, 3, removing.entries, { prev: v2, at: 21_000, joins: removing.memberJoins, removed: [{ id: gone.id, at: 21_000, revoked: true }] });
    expect((await verify(v3, v2)).ok).toBe(true);
    // A first roster from a room service reporting more members than the record holds: the host's own member is kept.
    const many = Array.from({ length: MAX_ROSTER_MEMBERS + 1 }, (_, i) => ({ ...entryOf(late, `x${String(i).padStart(5, '0')}`, 1 + i) }));
    const genesis = nextMemberJoins(undefined, [...many, entryOf(host, 'zz-host', 99_999)], 'zz-host');
    expect(genesis.memberJoins.length).toBe(MAX_ROSTER_MEMBERS);
    expect(genesis.memberJoins.some(j => j.id === 'zz-host')).toBe(true);
    expect(genesis.refused.length).toBe(2);
  });

  test('a host transfer carries admission times: neither the handoff roster nor the new host may change one', async () => {
    const host = await fresh(), alex = await fresh();
    const v1 = await rosterBy(host, 1, [entryOf(host, them, 1000), entryOf(alex, other, 2000)]);
    const handoffChanging = await rosterBy(host, 2, [entryOf(host, them, 1000), entryOf(alex, other, 1)], { prev: v1, hostId: alex.id, forge: true });
    expect(await verify(handoffChanging, v1)).toMatchObject({ ok: false, reason: `Roster changes the admission time of device ${alex.id.slice(0, 8)}` });
    const handoff = await rosterBy(host, 2, v1.body.devices, { prev: v1, hostId: alex.id });
    expect((await verify(handoff, v1)).ok).toBe(true);
    const rewritten = await rosterBy(alex, 3, [entryOf(host, them, 5000), entryOf(alex, other, 2000)], { prev: handoff });
    expect(await verify(rewritten, handoff)).toMatchObject({ ok: false, reason: `Roster changes the admission time of device ${host.id.slice(0, 8)}` });
    const carried = await rosterBy(alex, 3, handoff.body.devices, { prev: handoff });
    expect((await verify(carried, handoff)).ok).toBe(true);
    // After a restart the kept chain resumes at the handoff, and the rewrite is still refused against it.
    const resumed = await resumeRosterAnchor({ roomId, history: [v1, handoff] });
    expect(resumed.roster).toEqual(handoff);
    expect((await verify(rewritten, resumed.roster)).ok).toBe(false);
  });

  test('a certificate carrying an admission time is refused: its signature does not cover one', async () => {
    const host = await fresh(), phone = await fresh();
    const roster = await rosterBy(host, 1, [entryOf(host, them, 1000)]);
    const subject = entryOf(phone, them);
    const cert = await signDelegatedEntry(host.sign, roomId, subject, host.id, { version: 1, hash: await hashRosterBody(roster.body) });
    expect(await verifyDelegatedRosterEntry({ ...subject, cert }, roster, roomId, { requireBase: true })).toEqual({ ok: true });
    expect(await verifyDelegatedRosterEntry({ ...subject, admittedAt: 1, cert }, roster, roomId, { requireBase: true }))
      .toEqual({ ok: false, reason: 'A certificate carries no admission time' });
  });
});

describe('the host\'s admission times (roster-trust.ts stampAdmissions)', () => {
  test('the first roster takes the service\'s times once, never later than the host\'s clock, and the host\'s clock without one', async () => {
    const a = entryOf(await fresh(), them), b = entryOf(await fresh(), other), c = entryOf(await fresh(), newcomer);
    const told: Record<string, number | undefined> = { [them]: 1000, [other]: 5e15, [newcomer]: undefined };
    const out = stampAdmissions([a, b, c], { now: 20_000, serviceTime: e => told[e.memberId] });
    expect(out.map(e => e.admittedAt)).toEqual([1000, 20_000, 20_000]);
  });

  test('later rosters carry the times; a device listed for the first time takes the host\'s clock, after the roster before, whatever the service says', async () => {
    const a = await fresh(), n = await fresh();
    const current = await rosterBy(a, 4, [entryOf(a, them, 1000)], { at: 10_000 });
    const backdated = () => 1;
    expect(stampAdmissions([entryOf(a, them), entryOf(n, newcomer)], { current, now: 20_000, serviceTime: backdated }).map(e => e.admittedAt)).toEqual([1000, 20_000]);
    // A host clock behind the roster's `at` but after every admission: its clock (`at` is no floor).
    expect(stampAdmissions([entryOf(a, them), entryOf(n, newcomer)], { current, now: 5_000, serviceTime: backdated }).map(e => e.admittedAt)).toEqual([1000, 5_000]);
    // A host clock behind the newest admission time: the newcomer still comes after it.
    const later = await rosterBy(a, 5, [entryOf(a, them, 1000), entryOf(await fresh(), other, 12_000)], { at: 10_000 });
    expect(stampAdmissions([entryOf(n, newcomer)], { current: later, now: 5_000, serviceTime: backdated })[0]!.admittedAt).toBe(12_001);
    // A host clock that ran ahead once: later newcomers stay after that time, one millisecond apart if need be.
    const ahead = await rosterBy(a, 5, [entryOf(a, them, 1000), entryOf(await fresh(), other, 7e12)], { at: 10_000 });
    expect(stampAdmissions([entryOf(n, newcomer)], { current: ahead, now: 20_000, serviceTime: backdated })[0]!.admittedAt).toBe(7e12 + 1);
    // A clock past the latest roster time is read as that time.
    // A clock at or past the latest roster time is read as just before it (a time at it leaves no later one).
    expect(stampAdmissions([entryOf(n, newcomer)], { now: 9e15, serviceTime: () => undefined })[0]!.admittedAt).toBe(MAX_ROSTER_TIME - 1);
  });

  test('the first roster after an upgrade takes the service\'s time once for devices it listed already, never later than that roster', async () => {
    const a = await fresh(), b = await fresh(), n = await fresh();
    const old = await rosterBy(a, 7, [entryOf(a, them), entryOf(b, other)], { at: 10_000 });
    const told: Record<string, number> = { [them]: 3000, [other]: 50_000, [newcomer]: 1 };
    const out = stampAdmissions([entryOf(a, them), entryOf(b, other), entryOf(n, newcomer)], { current: old, now: 20_000, serviceTime: e => told[e.memberId] });
    expect(out.map(e => e.admittedAt)).toEqual([3000, 10_000, 20_000]);
  });

  test('at the upgrade, a kept roster without the member bounds the service\'s time from below; one listing it throughout leaves it bounded above only; an honest time is unchanged; later rosters keep the times', async () => {
    const host = await fresh(), carol = await fresh(), dana = await fresh();
    // Kept rosters from before admission times: Carol (them) from v3 on, Dana (other) in all of them.
    const v1 = await rosterBy(host, 1, [entryOf(host, me), entryOf(dana, other)], { at: 1000 });
    const v2 = await rosterBy(host, 2, [entryOf(host, me), entryOf(dana, other)], { prev: v1, at: 2000 });
    const v3 = await rosterBy(host, 3, [entryOf(host, me), entryOf(carol, them), entryOf(dana, other)], { prev: v2, at: 3000 });
    const v4 = await rosterBy(host, 4, [entryOf(host, me), entryOf(carol, them), entryOf(dana, other)], { prev: v3, at: 4000 });
    const kept = [v1, v2, v3, v4];
    const stamp = (told: Record<string, number>) => stampAdmissions([entryOf(host, me), entryOf(carol, them), entryOf(dana, other)],
      { current: v4, now: 5000, serviceTime: e => told[e.memberId], kept }).map(e => e.admittedAt);
    // Backdated: Carol's time is raised to v2's, the newest kept roster without her; Dana, in every kept roster, keeps
    // the service's time; nobody is later than v4.
    expect(stamp({ [me]: 500, [them]: 1, [other]: 1 })).toEqual([500, 2000, 1]);
    expect(stamp({ [me]: 500, [them]: 9000, [other]: 9000 })).toEqual([500, 4000, 4000]);
    // Honest: unchanged.
    expect(stamp({ [me]: 500, [them]: 2500, [other]: 800 })).toEqual([500, 2500, 800]);
    // Without the kept rosters, as before.
    expect(stampAdmissions([entryOf(carol, them)], { current: v4, now: 5000, serviceTime: () => 1 })[0]!.admittedAt).toBe(1);
    // The first roster with times verifies on v4 and every later roster keeps them, whatever the service says then.
    const v5 = await rosterBy(host, 5, [entryOf(host, me, 500), entryOf(carol, them, 2000), entryOf(dana, other, 1)], { prev: v4, at: 5000 });
    expect((await verify(v5, v4)).ok).toBe(true);
    const again = stampAdmissions([entryOf(host, me), entryOf(carol, them), entryOf(dana, other)], { current: v5, now: 6000, serviceTime: () => 1, kept: [...kept, v5] });
    expect(again.map(e => e.admittedAt)).toEqual([500, 2000, 1]);
  });

  test('a newcomer admitted after the upgrade cannot be backdated any number of rosters later', async () => {
    const host = await fresh(), author = await fresh(), late = await fresh();
    const v1 = await rosterBy(host, 1, [entryOf(host, me, 1000), entryOf(author, them, 1000)], { at: 1000 });
    // The host admits the newcomer by its clock, whatever the service says.
    const [stampedLate] = stampAdmissions([entryOf(late, newcomer)], { current: v1, now: 11_000, serviceTime: () => 1, kept: [v1] });
    expect(stampedLate!.admittedAt).toBe(11_000);
    // Far more rosters later than any device keeps, the roster still records that time; the service backdates the join.
    let prev = await rosterBy(host, 2, [entryOf(host, me, 1000), entryOf(author, them, 1000), entryOf(late, newcomer, 11_000)], { prev: v1, at: 11_000 });
    for (let v = 3; v <= 70; v++) prev = await rosterBy(host, v, prev.body.devices.map(d => ({ ...d })), { prev, at: 11_000 + v });
    expect(rosterJoinedAt(prev, newcomer)).toBe(11_000);
    const status = { roomId, title: 'R', epoch: 'e', hostOnline: true, members: members({ [me]: 1000, [them]: 1000, [newcomer]: 1 }),
      devices: [recordOf(host, me), recordOf(author, them), recordOf(late, newcomer, 1)] } as unknown as RoomStatus;
    const signed = await stored(author, them, 'before the newcomer', { visibility: 'members', audienceUntil: 1000, audienceRoster: 1 }, 5000);
    const legacy = await stored(author, them, 'before the newcomer, no roster audience', { visibility: 'members' }, 5000);
    expect(mayServeMessage(signed, late.id, status, me, prev, { selfDeviceId: host.id })).toBe(false);
    expect(mayServeMessage(legacy, late.id, status, me, prev, { selfDeviceId: host.id })).toBe(false);
  });

  test('first-use trust is not triggered again: once the roster carries times, a listed device without one takes the clock of the host, not the time from the service', async () => {
    const a = await fresh(), b = await fresh();
    // Such a roster is refused by verifiers (times are all or none); the host does not trust the service for it either.
    const mixed = await rosterBy(a, 7, [entryOf(a, them, 1000), entryOf(b, other)], { at: 10_000 });
    expect((await verify(mixed)).ok).toBe(false);
    const out = stampAdmissions([entryOf(a, them), entryOf(b, other)], { current: mixed, now: 20_000, serviceTime: () => 1 });
    expect(out.map(e => e.admittedAt)).toEqual([1000, 20_000]);
  });
});

describe('join time and audience from the roster (history-sync.ts)', () => {
  test('a member joins at the time the roster records for it; a roster without times gives none; the author\'s audience is the newest join time recorded, whatever the clock', async () => {
    const host = await fresh(), alex = await fresh(), phone = await fresh(), late = await fresh();
    const roster = await rosterBy(host, 3, [entryOf(host, them, 1000), entryOf(alex, me, 2000), entryOf(phone, me, 6000), entryOf(late, newcomer, 9000)]);
    expect(rosterJoinedAt(roster, me)).toBe(2000);
    expect(rosterJoinedAt(roster, newcomer)).toBe(9000);
    expect(rosterJoinedAt(roster, other)).toBeUndefined();
    expect(rosterAudienceUntil(roster)).toBe(9000);
    // A member the roster records but no longer lists counts for the audience too: it joined within it.
    const departed = await rosterBy(host, 4, [entryOf(host, them, 1000)], { prev: roster, at: 12_000 });
    expect(rosterAudienceUntil(departed)).toBe(9000);
    const mixed = await rosterBy(host, 3, [entryOf(host, them, 1000), entryOf(alex, me)]);
    expect(rosterJoinedAt(mixed, me)).toBeUndefined();
    expect(rosterAudienceUntil(mixed)).toBeUndefined();
    // The service reports an inflated join time: the author signs the roster's.
    const status = { members: members({ [them]: 1, [me]: 2000, [newcomer]: 9e15 }), devices: [] } as Pick<RoomStatus, 'members' | 'devices'>;
    expect(messageAudience(status, roster)).toEqual({ audienceUntil: 9000, audienceRoster: 3 });
    // The service's audience is used only with a roster without times: a roster with some but not all is refused, so
    // an author never holds one, and a message signed so carries no `audienceRoster` and falls under the older rule.
    expect((await verify(mixed)).ok).toBe(false);
    expect(messageAudience(status, mixed)).toEqual({ audienceUntil: 9e15 });
    expect(messageAudience(status, undefined)).toEqual({ audienceUntil: 9e15 });
  });

  test('serving: a backdated newcomer, an inflated audience, a certificate-only device, a roster without times, and a room without a roster', async () => {
    const host = await fresh(), alex = await fresh(), phone = await fresh(), late = await fresh(), certOnly = await fresh(), otherDev = await fresh();
    const roster = await rosterBy(host, 2, [entryOf(host, them, 1000), entryOf(alex, me, 2000), entryOf(phone, me, 6000), entryOf(otherDev, other, 1500), entryOf(late, newcomer, 9000)]);
    // The service backdates the newcomer to the room's start.
    const status = {
      members: members({ [them]: 1000, [me]: 2000, [other]: 1500, [newcomer]: 1 }),
      devices: [host, alex, phone, late, certOnly, otherDev].map(d => recordOf(d, d === host ? them : d === late ? newcomer : d === otherDev ? other : me)),
    } as unknown as RoomStatus;
    const before = await stored(host, them, 'before the newcomer', { visibility: 'members', audienceUntil: 2000, audienceRoster: 1 });
    const after = await stored(host, them, 'after the newcomer', { visibility: 'members', audienceUntil: 9000, audienceRoster: 2 });
    // Signed before rosters carried admission times (written at 5000, before the newcomer was listed at 9000), one
    // against a join time the service inflated, one with no audience at all.
    const inflated = await stored(host, them, 'old audience', { visibility: 'members', audienceUntil: 9e15 }, 5000);
    const legacy = await stored(host, them, 'no audience at all', { visibility: 'members' }, 5000);
    const open = await stored(host, them, 'room message', { visibility: 'room' });
    // This device is Alex's (member `me`): with a roster, which member it is comes from the roster, by its device id.
    const served = (device: Dev, selfMember: string, r: SignedRoster | null = roster, held = [before, after, inflated, legacy, open]) =>
      held.filter(m => mayServeMessage(m, device.id, status, selfMember, r ?? undefined, { selfDeviceId: alex.id })).map(m => m.packet.body.text);

    // The newcomer: no members-only message from before the host listed it, whatever audience the service had signed.
    expect(served(late, me)).toEqual(['after the newcomer', 'room message']);
    // A member already admitted when the old messages were written keeps them.
    expect(served(otherDev, me)).toEqual(['before the newcomer', 'after the newcomer', 'old audience', 'no audience at all', 'room message']);
    // This device's own member: everything it holds as that member.
    expect(served(phone, me)).toEqual(['before the newcomer', 'after the newcomer', 'old audience', 'no audience at all', 'room message']);
    // A device present only by a certificate (not listed by the roster) is served nothing.
    expect(served(certOnly, me)).toEqual([]);

    // Old messages written after the newcomer was listed reach it; the time used is the author's signed one, capped by
    // when this device stored the message, so an author clock far ahead does not widen the audience.
    const later = await stored(host, them, 'old, written later', { visibility: 'members', audienceUntil: 1 }, 20_000);
    const farFuture = await stored(host, them, 'old, stamped far ahead', { visibility: 'members', at: 9e12 }, 5000);
    const unstamped = await stored(host, them, 'old, no receipt time', { visibility: 'members' }, 20_000);
    delete (unstamped as { receivedAt?: number }).receivedAt;
    const replicated = { ...(await stored(host, them, 'old, replicated', { visibility: 'members' }, 20_000)), replicated: true as const };
    expect(served(late, me, roster, [later, farFuture, unstamped, replicated])).toEqual(['old, written later']);
    expect(served(otherDev, me, roster, [later, farFuture, unstamped, replicated])).toEqual(['old, written later', 'old, stamped far ahead']);

    // A member with any listed device lacking an admission time has no join time, so gets no old message either.
    const partial = await rosterBy(host, 2, [...roster.body.devices, entryOf(certOnly, newcomer)]);
    expect(rosterJoinedAt(partial, newcomer)).toBeUndefined();
    expect(served(late, me, partial, [later, after, open])).toEqual(['room message']);

    // A roster without admission times: no members-only history for another member, only for this device's own.
    const old = await rosterBy(host, 1, roster.body.devices.map(({ admittedAt: _a, ...e }) => e));
    expect(served(otherDev, me, old)).toEqual(['room message']);
    expect(served(phone, me, old)).toEqual(['before the newcomer', 'after the newcomer', 'old audience', 'no audience at all', 'room message']);
    // No roster: as before, the service's join times decide, so its backdating counts there; but a message whose audience
    // was signed against a roster goes to no other member, and none does once the room is known to have had a roster.
    expect(served(late, me, null)).toEqual(['old audience', 'no audience at all', 'room message']);
    expect([before, after, inflated, legacy, open].filter(m => mayServeMessage(m, late.id, status, me, undefined, { rosterRequired: true })).map(m => m.packet.body.text)).toEqual(['room message']);
  });

  test("one rule for join times: with a verified roster, the time it signs governs and the service's joinedAt is not read, earlier or later, timed or not", async () => {
    const host = await fresh(), early = await fresh(), late = await fresh();
    const timed = await rosterBy(host, 3, [entryOf(host, them, 1000), entryOf(early, other, 1500), entryOf(late, newcomer, 9000)]);
    const msgs = [
      await stored(host, them, 'signed audience', { visibility: 'members', audienceUntil: 1500, audienceRoster: 2 }, 5000),
      await stored(host, them, 'legacy', { visibility: 'members' }, 5000),
    ];
    const statusSaying = (joined: Record<string, number>) => ({ members: members(joined), devices: [host, early, late].map(d => recordOf(d, d === host ? them : d === early ? other : newcomer)) }) as unknown as RoomStatus;
    const served = (device: Dev, status: RoomStatus, roster: SignedRoster | undefined) =>
      msgs.filter(m => mayServeMessage(m, device.id, status, them, roster, { selfDeviceId: host.id })).map(m => m.packet.body.text);
    for (const joined of [{ [them]: 1, [other]: 1, [newcomer]: 1 }, { [them]: 1e15, [other]: 1e15, [newcomer]: 1e15 }]) {
      // The signed times govern whatever the service says: the newcomer (9000) gets neither, the early member (1500) both.
      expect(served(late, statusSaying(joined), timed)).toEqual([]);
      expect(served(early, statusSaying(joined), timed)).toEqual(['signed audience', 'legacy']);
    }
    // A verified roster that signs no times (which this release's hosts never sign) gives another member no join time,
    // so the service's backdating gets the newcomer nothing, nor anyone else.
    const untimed = await rosterBy(host, 3, timed.body.devices.map(({ admittedAt: _a, ...e }) => e), { joins: null });
    const backdated = statusSaying({ [them]: 1, [other]: 1, [newcomer]: 1 });
    expect(served(late, backdated, untimed)).toEqual([]);
    expect(served(early, backdated, untimed)).toEqual([]);
    // Only a room with no roster at all goes by the service's word.
    expect(served(late, backdated, undefined)).toEqual(['legacy']);
  });
});

describe('review findings on admission times', () => {
  test('N1: new devices are floored at every time the roster before carries, not at its `at`, at every step of a catch-up', async () => {
    const host = await fresh(), alex = await fresh(), late = await fresh();
    // A host clock behind: alex was admitted at 14 999 while the rosters were signed at 10 000.
    const v0 = await rosterBy(host, 1, [entryOf(host, them, 1000), entryOf(alex, other, 14_999)], { at: 10_000 });
    const v1 = await rosterBy(host, 2, v0.body.devices, { prev: v0, at: 10_000 });
    expect((await verify(v1, v0)).ok).toBe(true);
    const v2 = await rosterBy(host, 3, v1.body.devices, { prev: v1, at: 10_000 });
    // A newcomer placed at 10 001, before alex: refused whether the verifier holds v2 or catches up from v1.
    const v3 = await rosterBy(host, 4, [...v1.body.devices, entryOf(late, newcomer, 10_001)], { prev: v2, at: 10_000 });
    expect((await verify(v3, v2)).ok).toBe(false);
    expect((await catchUp(v1, host, [v2, v3])).reason).toContain(`Roster gives device ${late.id.slice(0, 8)} an admission time from before it was listed`);
    // After alex's time, accepted both ways; a message signed against v1 (audience 14 999) does not reach the newcomer.
    const honest = await rosterBy(host, 4, [...v1.body.devices, entryOf(late, newcomer, 15_000)], { prev: v2, at: 10_000 });
    expect((await verify(honest, v2)).ok).toBe(true);
    expect((await catchUp(v1, host, [v2, honest])).reached).toBe(honest);
    const msg = await stored(host, them, 'signed against v1', { visibility: 'members', ...messageAudience(undefined, v1) }, 12_000);
    expect(msg.packet.body.audienceUntil).toBe(14_999);
    const status = { members: members({ [them]: 1000, [other]: 1, [newcomer]: 1 }), devices: [] } as unknown as RoomStatus;
    expect(mayServeMessage(msg, late.id, status, them, honest, { selfDeviceId: host.id })).toBe(false);
    expect(mayServeMessage(msg, alex.id, status, them, honest, { selfDeviceId: host.id })).toBe(true);
  });

  test('N2: a device removed and listed again with its old time in versions a device missed is refused on the way', async () => {
    const host = await fresh(), alex = await fresh();
    const v1 = await rosterBy(host, 1, [entryOf(host, them, 1000), entryOf(alex, other, 2000)], { at: 2000 });
    const v2 = await rosterBy(host, 2, [entryOf(host, them, 1000)], { prev: v1, at: 3000, removed: [{ id: alex.id, at: 3000, revoked: false }] });
    // Listed again in v3 with the time it had before the removal, as if it had never left.
    const v3 = await rosterBy(host, 3, [entryOf(host, them, 1000), entryOf(alex, other, 2000)], { prev: v2, at: 4000, forge: true });
    const walked = await catchUp(v1, host, [v2, v3]);
    expect(walked.reached).toBe(v2);
    expect(walked.reason).toContain(`Roster gives device ${alex.id.slice(0, 8)} an admission time from before it was listed`);
    // Offered directly to a device holding v1, without v2: never taken.
    expect((await verify(v3, v1)).ok).toBe(false);
    // Listed again at a new time: reached, and alex's member starts again at that time.
    const back = await rosterBy(host, 3, [entryOf(host, them, 1000), entryOf(alex, other, 5000)], { prev: v2, at: 5000 });
    expect((await catchUp(v1, host, [v2, back])).reached).toBe(back);
    expect(rosterJoinedAt(back, other)).toBe(5000);
  });

  test('R3-A2: a member admitted in versions a device missed cannot be shown to it with an earlier join time', async () => {
    const host = await fresh(), alex = await fresh(), late = await fresh();
    const held = await rosterBy(host, 1, [entryOf(host, them, 1000), entryOf(alex, other, 2000)], { at: 2000 });
    // The real admission in v2, at 5000.
    const v2 = await rosterBy(host, 2, [...held.body.devices, entryOf(late, newcomer, 5000)], { prev: held, at: 5000 });
    // A colluding host signs a v3 that shows the newcomer at 3000: above the held roster's floor, before its real time.
    const forged = await rosterBy(host, 3, [...held.body.devices, entryOf(late, newcomer, 3000)], { prev: v2, at: 6000, forge: true });
    const walked = await catchUp(held, host, [v2, forged]);
    expect(walked.reached).toBe(v2);
    expect(walked.reason).toContain(`Roster changes the admission time of device ${late.id.slice(0, 8)}`);
    // Without v2 it is not taken at all: the chain does not reach it.
    expect((await verify(forged, held)).ok).toBe(false);
    expect((await catchUp(held, host, [forged])).reached).toBe(held);
    // A forged chain that leaves v2 out and chains to the roster held is refused as the wrong version.
    const shortcut = await rosterBy(host, 3, [...held.body.devices, entryOf(late, newcomer, 3000)], { prev: held, at: 6000 });
    expect((await catchUp(held, host, [shortcut])).reached).toBe(held);
  });

  test('a catch-up to the signed claim of a device (roster gossip) checks admission times at every step, as one to the roster the service serves does', async () => {
    const host = await fresh(), alex = await fresh(), late = await fresh();
    const held = await rosterBy(host, 1, [entryOf(host, them, 1000), entryOf(alex, other, 2000)], { at: 2000 });
    const v2 = await rosterBy(host, 2, [...held.body.devices, entryOf(late, newcomer, 5000)], { prev: held, at: 5000 });
    const forged = await rosterBy(host, 3, [...held.body.devices, entryOf(late, newcomer, 3000)], { prev: v2, at: 6000, forge: true });
    // A listed device claims v3 (its version and body hash); the steps come from the room service.
    const claim = { v: 3, h: await hashRosterBody(forged.body) };
    const caught = await catchUpToRoster({ roomId, anchor: held, anchorHost: host.id, target: claim,
      fetch: async () => ({ steps: [{ roster: v2 }, { roster: forged }], complete: true }) });
    expect(caught.reached).toBeUndefined();
    expect(caught.reason).toContain(`Roster changes the admission time of device ${late.id.slice(0, 8)}`);
    // The honest v3 is reached through the same path.
    const honest = await rosterBy(host, 3, v2.body.devices, { prev: v2, at: 6000 });
    const ok = await catchUpToRoster({ roomId, anchor: held, anchorHost: host.id, target: { v: 3, h: await hashRosterBody(honest.body) },
      fetch: async () => ({ steps: [{ roster: v2 }, { roster: honest }], complete: true }) });
    expect(ok.reached).toBe(honest);
  });

  test('R3-A1: a departed member brought back by a binding to its id starts a new membership: the newcomer gets neither the gap nor the member\'s old messages', async () => {
    const { bindingHolds } = await import('./roster-trust');
    const host = await fresh(), gone = await fresh(), alex = await fresh(), late = await fresh();
    const F = crypto.randomUUID();
    const v1 = await rosterBy(host, 1, [entryOf(host, them, 1000), entryOf(gone, F, 2000), entryOf(alex, other, 3000)], { at: 3000 });
    // F's only device is removed: the roster records F as departed, in this version, after everything before it.
    const removed = [{ id: gone.id, at: 4000, revoked: true }];
    const left = nextMemberJoins(v1, [entryOf(host, them, 1000), entryOf(alex, other, 3000)], them, { at: 4000 });
    expect(left.memberJoins.find(j => j.id === F)).toEqual({ id: F, at: 2000, left: { version: 2, at: 4000 } });
    const v2 = await rosterBy(host, 2, left.entries, { prev: v1, at: 4000, removed, joins: left.memberJoins });
    expect((await verify(v2, v1)).ok).toBe(true);
    // The roster the review built, with F still recorded as a member and no device: refused.
    expect(await verify(await rosterBy(host, 2, left.entries, { prev: v1, at: 4000, removed, joins: v1.body.memberJoins! }), v1))
      .toMatchObject({ ok: false, reason: `Roster records member ${F.slice(0, 8)} with no device and no departure` });
    // The service presents a newcomer as another device of F (a companion request, a device shown for confirmation, a
    // typed code), with F's old join time; the binding to F's id still holds, but it is a new membership.
    const status = { members: members({ [them]: 1000, [other]: 3000, [F]: 2000 }), devices: [] } as unknown as RoomStatus;
    expect(bindingHolds({ role: 'human', memberId: F }, { memberId: F }, status.members, v2)).toBe(true);
    const stamped = stampAdmissions([entryOf(host, them), entryOf(alex, other), entryOf(late, F)], { current: v2, now: 9000, serviceTime: () => 2000 });
    const rec = nextMemberJoins(v2, stamped, them, { at: 9000 });
    expect(rec.memberJoins.find(j => j.id === F)).toEqual({ id: F, at: 9000 });
    const v3 = await rosterBy(host, 3, rec.entries, { prev: v2, at: 9000, removed, joins: rec.memberJoins });
    expect((await verify(v3, v2)).ok).toBe(true);
    expect(rosterJoinedAt(v3, F)).toBe(9000);
    const gap = await stored(alex, other, 'written while F was gone', { visibility: 'members', ...messageAudience(status, v2) }, 6000);
    const fOld = await stored(gone, F, 'F old message', { visibility: 'members', audienceUntil: 3000, audienceRoster: 1 }, 3500);
    const fLegacy = await stored(gone, F, 'F old message, no roster audience', { visibility: 'members' }, 3500);
    for (const m of [gap, fOld, fLegacy]) expect(mayServeMessage(m, late.id, status, them, v3, { selfDeviceId: host.id })).toBe(false);
    // A host (or one colluding with the service) that keeps F's old time, or drops the departure, is refused.
    const keepOld = v3.body.memberJoins!.map(j => (j.id === F ? { id: F, at: 2000 } : j));
    expect(await verify(await rosterBy(host, 3, rec.entries, { prev: v2, at: 9000, removed, joins: keepOld }), v2))
      .toMatchObject({ ok: false, reason: `Roster lists member ${F.slice(0, 8)} again with a join time from before it departed` });
    const atDeparture = v3.body.memberJoins!.map(j => (j.id === F ? { id: F, at: 4000 } : j));
    expect((await verify(await rosterBy(host, 3, [entryOf(host, them, 1000), entryOf(alex, other, 3000), entryOf(late, F, 4000)], { prev: v2, at: 9000, removed, joins: atDeparture }), v2)).ok).toBe(false);
    // Once departed, the record stays as it is until a device is listed again: a later roster may not move or drop it.
    for (const changed of [v2.body.memberJoins!.map(j => (j.id === F ? { id: F, at: 2000 } : j)), v2.body.memberJoins!.map(j => (j.id === F ? { ...j, left: { version: 3, at: 5000 } } : j))]) {
      expect((await verify(await rosterBy(host, 3, left.entries, { prev: v2, at: 5000, removed, joins: changed }), v2)).ok).toBe(false);
    }
    expect((await verify(await rosterBy(host, 3, left.entries, { prev: v2, at: 5000, removed, joins: v2.body.memberJoins! }), v2)).ok).toBe(true);
  });

  test('R3-A1: replacing a device in one roster step keeps the member\'s time; removing it in one roster and listing a new one in a later one does not', async () => {
    const host = await fresh(), oldPhone = await fresh(), newPhone = await fresh(), tablet = await fresh();
    const v1 = await rosterBy(host, 1, [entryOf(host, them, 1000), entryOf(oldPhone, me, 2000)], { at: 2000 });
    // Same step: the new phone listed and the old one removed in one roster.
    const same = await rosterBy(host, 2, [entryOf(host, them, 1000), entryOf(newPhone, me, 5000)], { prev: v1, at: 5000, removed: [{ id: oldPhone.id, at: 5000, revoked: false }] });
    expect((await verify(same, v1)).ok).toBe(true);
    expect(rosterJoinedAt(same, me)).toBe(2000);
    // Another device of the member stays while one is replaced: the time stays too.
    const v1b = await rosterBy(host, 1, [entryOf(host, them, 1000), entryOf(oldPhone, me, 2000), entryOf(tablet, me, 2500)], { at: 2500 });
    const gone = await rosterBy(host, 2, [entryOf(host, them, 1000), entryOf(tablet, me, 2500)], { prev: v1b, at: 4000, removed: [{ id: oldPhone.id, at: 4000, revoked: false }] });
    const back = await rosterBy(host, 3, [entryOf(host, them, 1000), entryOf(tablet, me, 2500), entryOf(newPhone, me, 6000)], { prev: gone, at: 6000, removed: gone.body.removed });
    expect((await verify(gone, v1b)).ok && (await verify(back, gone)).ok).toBe(true);
    expect(rosterJoinedAt(back, me)).toBe(2000);
    // Separate steps with no device in between: departed, and the new phone starts a new membership at its own time.
    const departed = await rosterBy(host, 2, [entryOf(host, them, 1000)], { prev: v1, at: 4000, removed: [{ id: oldPhone.id, at: 4000, revoked: false }] });
    expect((await verify(departed, v1)).ok).toBe(true);
    expect(departed.body.memberJoins!.find(j => j.id === me)!.left).toEqual({ version: 2, at: 2001 });
    const returned = await rosterBy(host, 3, [entryOf(host, them, 1000), entryOf(newPhone, me, 6000)], { prev: departed, at: 6000, removed: departed.body.removed });
    expect((await verify(returned, departed)).ok).toBe(true);
    expect(rosterJoinedAt(returned, me)).toBe(6000);
    const mine = await stored(oldPhone, me, 'my own message from before', { visibility: 'members', ...messageAudience(undefined, v1) }, 3000);
    const status = { members: members({ [them]: 1000, [me]: 2000 }), devices: [] } as unknown as RoomStatus;
    expect(mayServeMessage(mine, newPhone.id, status, them, returned, { selfDeviceId: host.id })).toBe(false);
    // A device that missed the departure, holding v1, reaches the return only through it: at the new time. A chain that
    // brings the member back with its old time stops at the departure.
    expect((await catchUp(v1, host, [departed, returned])).reached).toBe(returned);
    const keepsOld = await rosterBy(host, 3, [entryOf(host, them, 1000), entryOf(newPhone, me, 6000)], { prev: departed, at: 6000, removed: departed.body.removed,
      joins: [{ id: them, at: 1000 }, { id: me, at: 2000 }].sort((a, b) => (a.id < b.id ? -1 : 1)) });
    expect((await catchUp(v1, host, [departed, keepsOld])).reached).toBe(departed);
  });

  test('a member whose devices all wait for a capability has not departed, and a roster that says it has is refused', async () => {
    const host = await fresh(), phone = await fresh();
    const v1 = await rosterBy(host, 1, [entryOf(host, them, 1000), entryOf(phone, me, 2000)], { at: 2000 });
    const { cap: _cap, ...waitingPhone } = entryOf(phone, me, 2000);
    const known = [entryOf(host, them, 1000), waitingPhone];
    const joins = nextMemberJoins(v1, known).memberJoins!;
    expect(joins.find(j => j.id === me)).toEqual({ id: me, at: 2000 });
    const bodyOf = (memberJoins: MemberJoin[]) => ({
      v: 1 as const, room: roomId, version: 2, prev: '', at: 3000, host: host.id,
      devices: [entryOf(host, them, 1000)], waiting: [waitingPhone], removed: [], memberJoins,
    });
    const waiting = await signRoster({ ...bodyOf(joins), prev: await hashRosterBody(v1.body) }, host.sign);
    expect((await verify(waiting, v1)).ok).toBe(true);
    expect(rosterJoinedAt(waiting, me)).toBe(2000);
    const forged = joins.map(j => (j.id === me ? { ...j, left: { version: 2, at: 2001 } } : j));
    const departed = await signRoster({ ...bodyOf(forged), prev: await hashRosterBody(v1.body) }, host.sign);
    expect(await verify(departed, v1)).toMatchObject({ ok: false, reason: expect.stringContaining('which it records as departed') });
  });

  test('a time at the latest a roster may carry is refused (it would leave no later time), and a host clock there does not sign', async () => {
    const host = await fresh();
    expect(await verify(await rosterBy(host, 1, [entryOf(host, them, MAX_ROSTER_TIME)], { at: 1000 }))).toMatchObject({ ok: false });
    expect((await verify(await rosterBy(host, 1, [entryOf(host, them, MAX_ROSTER_TIME - 1)], { at: 1000 }))).ok).toBe(true);
    expect(hostClockWarning(undefined, MAX_ROSTER_TIME)).toContain('not signing');
    expect(hostClockWarning(undefined, MAX_ROSTER_TIME - 1)).toBeUndefined();
  });

  // vouch() (peers.ts) still takes the member a device is admitted under from the room service's status.memberId. The
  // pairing branch replaces that with this device's own member as its verified roster lists it; that change lands when
  // the branches are merged. Until then the member of a vouch made here is the service's word, which R3-A1 bounds
  // (a departed member's id brings no old history) but does not close.
  test.todo('INTEGRATION (pairing branch): vouch() binds the member this device\'s verified roster lists it under, never status.memberId');

  test('N3a: a roster time past the bound is refused, and a roster signed far ahead does not stop later admissions', async () => {
    const host = await fresh(), late = await fresh(), late2 = await fresh();
    expect(await verify(await rosterBy(host, 1, [entryOf(host, them, 1000)], { at: 1e300 }))).toMatchObject({ ok: false, reason: 'Invalid roster timestamp' });
    expect(await verify(await rosterBy(host, 1, [entryOf(host, them, MAX_ROSTER_TIME + 1)], { at: 5000 }))).toMatchObject({ ok: false, reason: 'Malformed roster member join times' });
    const v1 = await rosterBy(host, 1, [entryOf(host, them, 1000)], { at: MAX_ROSTER_TIME });
    expect((await verify(v1)).ok).toBe(true);
    let current = v1;
    for (const [i, dev] of [late, late2].entries()) {
      const now = Date.now() + i;
      const stamped = stampAdmissions([...current.body.devices, entryOf(dev, `${newcomer}-${i}`)], { current, now, serviceTime: () => 1 });
      const recorded = nextMemberJoins(current, stamped, them);
      const next = await rosterBy(host, current.body.version + 1, recorded.entries, { prev: current, at: rosterSignedAt(now), joins: recorded.memberJoins });
      expect(await verify(next, current)).toMatchObject({ ok: true });
      expect(next.body.at).toBe(now);
      current = next;
    }
    // An admission time at the bound leaves no room for another, but no host clock gets there: one reading past it is
    // taken as the bound, and the host refuses to sign at all (hostClockWarning).
    expect(hostClockWarning(v1, MAX_ROSTER_TIME + 1)).toContain('not signing');
  });

  test('N3b: one far-ahead host clock reading: later newcomers still get members-only messages written after they joined, their own included', async () => {
    const host = await fresh(), early = await fresh(), late = await fresh(), late2 = await fresh();
    const year = 365 * 24 * 3600_000;
    // The host clock ran a year ahead once, signing a roster and admitting a device then.
    const v1 = await rosterBy(host, 1, [entryOf(host, them, 1000), entryOf(early, other, Date.now() + year)], { at: Date.now() + year });
    expect((await verify(v1)).ok).toBe(true);
    expect(hostClockWarning(await rosterBy(host, 1, [entryOf(host, them, 1000)], { at: 5000 }), Date.now())).toContain('more than 30 days');
    // Fixed now: the next roster is signed at the real time, and a newcomer is placed just after the far-ahead admission.
    const now = Date.now() + 60_000;
    const stamped = stampAdmissions([entryOf(host, them), entryOf(early, other), entryOf(late, newcomer), entryOf(late2, newcomer)], { current: v1, now, serviceTime: () => 1 });
    const recorded = nextMemberJoins(v1, stamped, them);
    const v2 = await rosterBy(host, 2, recorded.entries, { prev: v1, at: rosterSignedAt(now), joins: recorded.memberJoins });
    expect((await verify(v2, v1)).ok).toBe(true);
    expect(v2.body.at).toBe(now);
    expect(rosterJoinedAt(v2, newcomer)).toBe(v1.body.memberJoins!.find(j => j.id === other)!.at + 1);
    const after = await stored(host, them, 'written after the newcomer joined', { visibility: 'members', ...messageAudience(undefined, v2) }, now + 1000);
    const own = await stored(late, newcomer, 'newcomer own message', { visibility: 'members', ...messageAudience(undefined, v2) }, now + 2000);
    const before = await stored(host, them, 'written before the newcomer joined', { visibility: 'members', ...messageAudience(undefined, v1) }, now - 1000);
    const status = { members: members({ [them]: 1000, [newcomer]: 1, [other]: 1 }), devices: [] } as unknown as RoomStatus;
    expect(mayServeMessage(after, late.id, status, them, v2, { selfDeviceId: host.id })).toBe(true);
    expect(mayServeMessage(own, late2.id, status, them, v2, { selfDeviceId: host.id })).toBe(true);
    expect(mayServeMessage(before, late.id, status, them, v2, { selfDeviceId: host.id })).toBe(false);
  });

  test('N5: a person who replaces their only device in one roster step keeps their members-only history, their own messages included', async () => {
    const host = await fresh(), oldPhone = await fresh(), newPhone = await fresh(), late = await fresh();
    const v1 = await rosterBy(host, 1, [entryOf(host, them, 1000), entryOf(oldPhone, me, 2000)], { at: 2000 });
    // The host admits the new phone as the same member (a link it vouched for, or its own decision by hand), and the
    // old one goes in the same roster: the member never had no device, so it keeps its time.
    const v3 = await rosterBy(host, 2, [entryOf(host, them, 1000), entryOf(newPhone, me, 20_000), entryOf(late, newcomer, 20_001)], { prev: v1, at: 20_001, removed: [{ id: oldPhone.id, at: 20_000, revoked: false }] });
    expect((await verify(v3, v1)).ok).toBe(true);
    expect(rosterJoinedAt(v3, me)).toBe(2000);
    expect(v3.body.devices.find(d => d.id === newPhone.id)!.admittedAt).toBe(20_000);
    const mine = await stored(oldPhone, me, 'my own message', { visibility: 'members', ...messageAudience(undefined, v1) }, 5000);
    const theirs = await stored(host, them, 'written to me', { visibility: 'members', ...messageAudience(undefined, v1) }, 5000);
    const legacyMine = await stored(oldPhone, me, 'my own message, no roster audience', { visibility: 'members' }, 5000);
    const status = { members: members({ [them]: 1000, [me]: 2000, [newcomer]: 1 }), devices: [] } as unknown as RoomStatus;
    for (const m of [mine, theirs, legacyMine]) expect(mayServeMessage(m, newPhone.id, status, them, v3, { selfDeviceId: host.id })).toBe(true);
    // The newcomer admitted at the same time joined after them.
    for (const m of [mine, theirs, legacyMine]) expect(mayServeMessage(m, late.id, status, them, v3, { selfDeviceId: host.id })).toBe(false);
  });
});

describe('the browser engine (peers.ts)', () => {
  const statusWith = (fields: Record<string, unknown>) => ({
    roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: local.id, memberId: me, ownerId: them,
    members: members({ [me]: 2000, [them]: 1000 }), settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true, historyForNewcomers: false }, ...fields,
  });
  // The engine's clock sits just after the rosters these tests sign, so none of them is stale (roster-trust.ts ROSTER_STALE_MS).
  async function engineWith(clock: { now: number } = { now: 30_000 }, chain: SignedRoster[] = []) {
    const errors: string[] = [];
    // This device made the room, so it starts the first roster when it hosts one (peers.ts maybePublishRoster).
    records.set(`room-created:${local.id}:${roomId}`, 1);
    const calls: { action: string; payload: any }[] = [];
    // The room service's kept rosters, for a device that missed versions (`roster-chain`).
    const api = { command: async (action: string, _room: string, payload: any) => {
      calls.push({ action, payload });
      if (action === 'roster-chain') return { roomId, since: payload.since, steps: chain.filter(r => r.body.version > payload.since).map(roster => ({ roster })), complete: true };
      return {};
    } };
    const engine = new BrowserPeers(api as never, roomId, local.id, 'local-session', () => {}, m => errors.push(m),
      undefined, undefined, undefined, undefined, undefined, () => clock.now) as any;
    engine.fenced(await claimFence(`owner:${local.id}:${roomId}`));
    await engine.load();
    const published = () => calls.filter(c => c.action === 'roster-publish').map(c => c.payload.roster as SignedRoster);
    const until = async (done: () => boolean) => { const end = Date.now() + 20_000; while (!done() && Date.now() < end) await Bun.sleep(5); };
    return { engine, errors, calls, published, until };
  }
  /** Asks `engine` for history as `deviceId` over a fake verified channel, and returns the texts it serves. */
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

  test('the host stamps admission times: the first roster from the service once, then its own clock, so a newcomer the service backdates is listed when the host lists it', async () => {
    const me1 = await self(), guest = await fresh(), late = await fresh();
    const clock = { now: 50_000 };
    const { engine, published, until } = await engineWith(clock);
    const devices = [recordOf(me1, me, 1, 's-me'), recordOf(guest, them, 2500, 's-guest')];
    // The first roster lists the host and the devices it admitted (roster-publish.ts), not whatever the service lists.
    engine.status = statusWith({ ownerId: me, members: members({ [me]: 2000, [them]: 1e15 }), devices });
    await engine.vouch({ device: { id: guest.id, publicKey: guest.publicKey }, decided: true, member: { role: 'human' } });
    // No roster yet: the first one takes the service's join times (members' joinedAt), never later than the host's clock.
    // A new person admitted before it waits for a roster to check its member against (bindingHolds): the next one.
    await engine.update(statusWith({ ownerId: me, members: members({ [me]: 2000, [them]: 1e15 }), devices }));
    await until(() => published().length === 1 && !engine.publishingRoster);
    const v1 = published()[0]!;
    expect(Object.fromEntries(v1.body.devices.map(d => [d.id, d.admittedAt]))).toEqual({ [me1.id]: 2000 });
    expect(engine.verifiedRoster).toEqual(v1);
    // Once the host is established, its decision binds the member against this roster.
    await engine.vouch({ device: { id: guest.id, publicKey: guest.publicKey }, decided: true, member: { role: 'human' } });
    engine.lastRosterPublishAt = 0;
    await engine.update(statusWith({ ownerId: me, roster: v1, members: members({ [me]: 2000, [them]: 1e15 }), devices }));
    await until(() => published().length === 2 && !engine.publishingRoster);
    const v2 = published()[1]!;
    expect(Object.fromEntries(v2.body.devices.map(d => [d.id, d.admittedAt]))).toEqual({ [me1.id]: 2000, [guest.id]: 50_000 });
    expect(engine.verifiedRoster).toEqual(v2);
    // A new person the host admits, whom the service lists as having joined at the room's start.
    clock.now = 60_000;
    await engine.vouch({ device: { id: late.id, publicKey: late.publicKey }, decided: true, member: { role: 'human' } });
    engine.lastRosterPublishAt = 0;
    const next = statusWith({ ownerId: me, roster: v2, members: members({ [me]: 1, [them]: 1, [newcomer]: 1 }), devices: [...devices, recordOf(late, newcomer, 1, 's-late')] });
    for (let i = 0; i < 20 && published().length < 3; i++) { await engine.update(next); await Bun.sleep(50); await until(() => published().length === 3 || !engine.publishingRoster); }
    await until(() => published().length === 3);
    const v3 = published()[2]!;
    expect(Object.fromEntries(v3.body.devices.map(d => [d.id, d.admittedAt]))).toEqual({ [me1.id]: 2000, [guest.id]: 50_000, [late.id]: 60_000 });
    expect((await verify(v3, v2)).ok).toBe(true);
    await engine.close();
  });

  test('the first roster after an upgrade takes the service\'s times once, and later rosters keep them whatever the service says', async () => {
    const me1 = await self(), guest = await fresh(), late = await fresh();
    const clock = { now: 50_000 };
    // A roster this device signed before rosters carried admission times.
    const old = await rosterBy(me1, 1, [entryOf(me1, me), entryOf(guest, them)], { at: 40_000 });
    const { engine, published, until } = await engineWith(clock);
    const devices = [recordOf(me1, me, 1, 's-me'), recordOf(guest, them, 1, 's-guest')];
    await engine.update(statusWith({ ownerId: me, roster: old, members: members({ [me]: 2000, [them]: 3000 }), devices }));
    await until(() => published().length === 1 && !engine.publishingRoster);
    const v2 = published()[0]!;
    expect(v2.body.version).toBe(2);
    expect(Object.fromEntries(v2.body.devices.map(d => [d.id, d.admittedAt]))).toEqual({ [me1.id]: 2000, [guest.id]: 3000 });
    // From then on the service backdating anyone changes nothing: the next roster carries the same times.
    clock.now = 60_000;
    await engine.vouch({ device: { id: late.id, publicKey: late.publicKey }, decided: true, member: { role: 'human' } });
    engine.lastRosterPublishAt = 0;
    const next = statusWith({ ownerId: me, roster: v2, members: members({ [me]: 1, [them]: 1, [newcomer]: 1 }), devices: [...devices, recordOf(late, newcomer, 1, 's-late')] });
    for (let i = 0; i < 20 && published().length < 2; i++) { await engine.update(next); await Bun.sleep(50); await until(() => published().length === 2 || !engine.publishingRoster); }
    await until(() => published().length === 2);
    expect(Object.fromEntries(published()[1]!.body.devices.map(d => [d.id, d.admittedAt]))).toEqual({ [me1.id]: 2000, [guest.id]: 3000, [late.id]: 60_000 });
    await engine.close();
  });

  test('the host\'s page passes the rosters it keeps: at the upgrade, a member a kept roster leaves out joins no earlier than that roster', async () => {
    const me1 = await self(), guest = await fresh();
    const clock = { now: 50_000 };
    // Kept rosters from before admission times: the guest is listed from the second on.
    const k1 = await rosterBy(me1, 1, [entryOf(me1, me)], { at: 30_000 });
    const k2 = await rosterBy(me1, 2, [entryOf(me1, me), entryOf(guest, them)], { prev: k1, at: 40_000 });
    records.set(`roster-history:${local.id}:${roomId}`, [k1, k2]);
    const { engine, published, until } = await engineWith(clock);
    expect(engine.rosterHistory().map((r: SignedRoster) => r.body.version)).toEqual([1, 2]);
    const devices = [recordOf(me1, me, 1, 's-me'), recordOf(guest, them, 1, 's-guest')];
    // The service backdates both members to the room's start.
    await engine.update(statusWith({ ownerId: me, roster: k2, members: members({ [me]: 2000, [them]: 3000 }), devices }));
    await until(() => published().length === 1 && !engine.publishingRoster);
    const v3 = published()[0]!;
    expect(v3.body.version).toBe(3);
    expect(Object.fromEntries(v3.body.devices.map(d => [d.id, d.admittedAt]))).toEqual({ [me1.id]: 2000, [guest.id]: 30_000 });
    expect((await verify(v3, k2)).ok).toBe(true);
    await engine.close();
  });

  test('a newcomer the service backdates gets no members-only history from before the host listed it, an old message with an inflated audience goes only to members admitted when it was written, and a certificate-only device gets nothing', async () => {
    const me1 = await self(), host = await fresh(), otherDev = await fresh(), phone = await fresh(), late = await fresh(), certOnly = await fresh();
    const { engine } = await engineWith();
    const v1 = await rosterBy(host, 1, [entryOf(me1, me, 2000), entryOf(host, them, 1000), entryOf(otherDev, other, 1500)], { at: 2000 });
    const baseDevices = [recordOf(me1, me), recordOf(host, them, 1, 's-host'), recordOf(otherDev, other, 1, 's-other')];
    // The service reports an inflated join time for someone: the author's audience still comes from the roster.
    await engine.update(statusWith({ roster: v1, members: members({ [me]: 2000, [them]: 1000, [other]: 9e15 }), devices: baseDevices }));
    expect(engine.verifiedRoster).toEqual(v1);
    await engine.send('members before the newcomer');
    const sent = engine.messages.at(-1).packet.body;
    expect(sent).toMatchObject({ visibility: 'members', audienceUntil: 2000, audienceRoster: 1 });
    // Older messages from another member, signed against a join time the service inflated: one written before the
    // newcomer is listed (at 9000), one after.
    engine.messages.push(await stored(otherDev, other, 'old inflated audience', { visibility: 'members', audienceUntil: 9e15, seq: 1 }, 5000));
    engine.messages.push(await stored(otherDev, other, 'old, written later', { visibility: 'members', audienceUntil: 9e15, seq: 2 }, 20_000));

    // The host lists a newcomer (and a phone of this device's member) later; the service backdates the newcomer.
    const v2 = await rosterBy(host, 2, [...v1.body.devices, entryOf(late, newcomer, 9000), entryOf(phone, me, 9000)], { prev: v1, at: 9000 });
    const delegatedEntry = entryOf(certOnly, them);
    const cert = await signDelegatedEntry(host.sign, roomId, delegatedEntry, host.id, { version: 2, hash: await hashRosterBody(v2.body) });
    const devices = [...baseDevices, recordOf(late, newcomer, 1, 's-late'), recordOf(phone, me, 1, 's-phone'), recordOf(certOnly, them, 1, 's-cert')];
    await engine.update(statusWith({ roster: v2, members: members({ [me]: 2000, [them]: 1000, [other]: 1500, [newcomer]: 1 }), devices, delegations: [{ ...delegatedEntry, cert }] }));
    expect(engine.verifiedRoster).toEqual(v2);
    expect(engine.trust.has(certOnly.id)).toBe(true);
    await engine.send('members after the newcomer');
    expect(engine.messages.at(-1).packet.body).toMatchObject({ audienceUntil: 9000, audienceRoster: 2 });

    expect((await ask(engine, late.id)).sort()).toEqual(['members after the newcomer', 'old, written later']);
    expect((await ask(engine, host.id)).sort()).toEqual(['members after the newcomer', 'members before the newcomer', 'old inflated audience', 'old, written later']);
    expect((await ask(engine, phone.id)).sort()).toEqual(['members after the newcomer', 'members before the newcomer', 'old inflated audience', 'old, written later']);
    expect(await ask(engine, certOnly.id)).toEqual([]);
    await engine.close();
  });

  test('the room service misreporting which member this device is changes nothing: with a roster, this device\'s member is the one the roster lists it under (history, files, offers, lite mode)', async () => {
    const me1 = await self(), host = await fresh(), otherDev = await fresh(), late = await fresh();
    const { engine } = await engineWith();
    const v1 = await rosterBy(host, 1, [entryOf(me1, me, 2000), entryOf(host, them, 1000), entryOf(otherDev, other, 1500)], { at: 2000 });
    const baseDevices = [recordOf(me1, me), recordOf(host, them, 1, 's-host'), recordOf(otherDev, other, 1, 's-other')];
    await engine.update(statusWith({ roster: v1, members: members({ [me]: 2000, [them]: 1000, [other]: 1500 }), devices: baseDevices }));
    await engine.send('secret before the newcomer');
    expect(engine.messages.at(-1).packet.body).toMatchObject({ audienceRoster: 1 });
    const sha = 'ab'.repeat(32), manifest = 'cd'.repeat(32);
    const attachment = { id: 'f1', name: 'f.txt', type: 'text/plain', size: 1, sha256: sha };
    const offer = { id: 'o1', name: 'big.bin', type: 'application/octet-stream', size: 1, pieceSize: 1, pieces: 1, manifest };
    engine.messages.push(await stored(otherDev, other, 'other secret before', { visibility: 'members', audienceUntil: 1500, audienceRoster: 1, seq: 1, attachments: [attachment], offers: [offer] }, 5000));
    engine.messages.push({ ...(await stored(otherDev, other, 'replicated secret', { visibility: 'members', seq: 2 }, 5000)), replicated: true });
    const v2 = await rosterBy(host, 2, [...v1.body.devices, entryOf(late, newcomer, 9000)], { prev: v1, at: 9000 });
    const devices = [...baseDevices, recordOf(late, newcomer, 1, 's-late')];
    const mems = members({ [me]: 2000, [them]: 1000, [other]: 1500, [newcomer]: 9000 });
    await engine.update(statusWith({ roster: v2, members: mems, devices }));
    expect(engine.verifiedRoster).toEqual(v2);
    expect(await ask(engine, late.id)).toEqual([]);
    // The service now says this device is the newcomer's member.
    await engine.update(statusWith({ roster: v2, memberId: newcomer, members: mems, devices }));
    expect(await ask(engine, late.id)).toEqual([]);
    expect(engine.files.o.referenced(sha, late.id)).toBeUndefined();
    expect(engine.direct.o.offered(manifest, late.id)).toBeUndefined();
    // This device's own member by the roster (another device of `me`'s) still gets the file.
    expect(engine.files.o.referenced(sha, host.id)).toEqual(attachment);
    // Lite mode keeps file references with the receipt time and the replicated mark, so the same rule applies there.
    engine.lite = true;
    engine.index[sha] = { size: 1 };
    engine.trackLiteLoadedMessage(engine.messages.find((m: SavedMessage) => m.packet.body.text === 'other secret before'));
    expect(engine.liteFileRefs.get(sha)[0]).toMatchObject({ receivedAt: 5000 });
    expect(engine.files.o.referenced(sha, late.id)).toBeUndefined();
    expect(engine.files.o.referenced(sha, host.id)).toEqual(attachment);
    engine.lite = false;
    await engine.close();
  });

  test('a device that holds no roster serves no other member a message whose audience was signed against one, and none at all once it knows the room has a roster', async () => {
    const me1 = await self(), host = await fresh(), late = await fresh();
    const { engine } = await engineWith();
    const baseDevices = [recordOf(me1, me), recordOf(host, them, 1, 's-host')];
    await engine.update(statusWith({ members: members({ [me]: 2000, [them]: 1000 }), devices: baseDevices }));
    expect(engine.verifiedRoster).toBeUndefined();
    engine.messages.push(await stored(host, them, 'plain members message', { visibility: 'members', seq: 1 }, 5000));
    await engine.update(statusWith({ members: members({ [me]: 2000, [them]: 1000, [newcomer]: 1 }), devices: [...baseDevices, recordOf(late, newcomer, 1, 's-late')] }));
    // A room never known to have a roster: the service's join times decide, as before.
    expect(await ask(engine, late.id)).toEqual(['plain members message']);
    engine.messages.push(await stored(host, them, 'host-signed audience secret', { visibility: 'members', audienceUntil: 2000, audienceRoster: 4, seq: 2 }, 5000));
    expect(await ask(engine, late.id)).toEqual([]);
    await engine.close();
  });

  test('a device that missed a roster version catches up through it, and refuses a roster that rewrites an admission time', async () => {
    const me1 = await self(), host = await fresh(), late = await fresh();
    const chain: SignedRoster[] = [];
    const { engine } = await engineWith(undefined, chain);
    const v1 = await rosterBy(host, 1, [entryOf(me1, me, 2000), entryOf(host, them, 1000), entryOf(late, newcomer, 9000)], { at: 9000 });
    const v2 = await rosterBy(host, 2, v1.body.devices, { prev: v1, at: 9100 });
    const devices = [recordOf(me1, me), recordOf(host, them, 1, 's-host'), recordOf(late, newcomer, 1, 's-late')];
    await engine.update(statusWith({ roster: v1, devices, members: members({ [me]: 2000, [them]: 1000, [newcomer]: 9000 }) }));
    expect(engine.verifiedRoster).toEqual(v1);
    const v3 = await rosterBy(host, 3, [entryOf(me1, me, 2000), entryOf(host, them, 1000), entryOf(late, newcomer, 1)], { prev: v2, at: 9200, forge: true });
    chain.push(v1, v2, v3);
    await engine.update(statusWith({ roster: v3, devices, members: members({ [me]: 2000, [them]: 1000, [newcomer]: 9000 }) }));
    expect(engine.verifiedRoster?.body.version).toBe(1);
    // The honest version 3 is taken.
    const honest = await rosterBy(host, 3, v1.body.devices, { prev: v2, at: 9200 });
    chain.splice(2, 1, honest);
    engine.rosterCatchUp = undefined;
    await engine.update(statusWith({ roster: honest, devices, members: members({ [me]: 2000, [them]: 1000, [newcomer]: 9000 }) }));
    expect(engine.verifiedRoster).toEqual(honest);
    await engine.close();
  });

  test('after a reload, a roster that changes an admission time is refused, across a host transfer too', async () => {
    const me1 = await self(), host = await fresh(), next = await fresh();
    const v1 = await rosterBy(host, 1, [entryOf(me1, me, 2000), entryOf(host, them, 1000), entryOf(next, them, 1500)]);
    const handoff = await rosterBy(host, 2, v1.body.devices, { prev: v1, hostId: next.id });
    const devices = [recordOf(me1, me), recordOf(host, them, 1, 's-host'), recordOf(next, them, 1, 's-next')];
    const first = await engineWith();
    await first.engine.update(statusWith({ roster: v1, devices }));
    await first.engine.update(statusWith({ roster: handoff, devices }));
    expect(first.engine.verifiedRoster).toEqual(handoff);
    await first.engine.close();

    const again = await engineWith();
    expect(again.engine.verifiedRoster).toEqual(handoff);
    // The new host backdates this device's member.
    const rewritten = await rosterBy(next, 3, [entryOf(me1, me, 1), entryOf(host, them, 1000), entryOf(next, them, 1500)], { prev: handoff, forge: true });
    await again.engine.update(statusWith({ roster: rewritten, devices }));
    expect(again.engine.verifiedRoster).toEqual(handoff);
    expect(again.errors.some(e => e.includes(`Roster changes the admission time of device ${me1.id.slice(0, 8)}`))).toBe(true);
    const carried = await rosterBy(next, 3, handoff.body.devices, { prev: handoff });
    await again.engine.update(statusWith({ roster: carried, devices }));
    expect(again.engine.verifiedRoster).toEqual(carried);
    await again.engine.close();
  });

  test('a room without a roster keeps the service\'s join times, as before', async () => {
    const me1 = await self(), host = await fresh(), late = await fresh();
    const { engine } = await engineWith();
    await engine.update(statusWith({ members: members({ [me]: 2000, [them]: 1000 }), devices: [recordOf(me1, me), recordOf(host, them, 1, 's-host')] }));
    expect(engine.verifiedRoster).toBeUndefined();
    await engine.send('members, no roster');
    const body = engine.messages.at(-1).packet.body;
    expect(body.audienceUntil).toBe(2000);
    expect(body.audienceRoster).toBeUndefined();
    // A newcomer the service records as joined before the message is served it: the service decides there.
    await engine.update(statusWith({ members: members({ [me]: 2000, [them]: 1000, [newcomer]: 1500 }), devices: [recordOf(me1, me), recordOf(host, them, 1, 's-host'), recordOf(late, newcomer, 1500, 's-late')] }));
    expect(await ask(engine, late.id)).toEqual(['members, no roster']);
    await engine.update(statusWith({ members: members({ [me]: 2000, [them]: 1000, [newcomer]: 2500 }), devices: [recordOf(me1, me), recordOf(host, them, 1, 's-host'), recordOf(late, newcomer, 2500, 's-late')] }));
    expect(await ask(engine, late.id)).toEqual([]);
    await engine.close();
  });

  test('a history setting asked for here before any roster is dropped once a roster another device hosts is adopted', async () => {
    const me1 = await self(), host = await fresh();
    const { engine } = await engineWith();
    const devices = [recordOf(me1, me), recordOf(host, them, 1, 's-host')];
    // Another member owns the room: this device signs no first roster, so the wish waits in memory.
    await engine.update(statusWith({ members: members({ [me]: 2000, [them]: 1000 }), devices }));
    await engine.setNewcomers('since');
    expect(engine.historyWanted).toEqual({ mode: 'since', version: 0 });
    const v1 = await rosterBy(host, 1, [entryOf(me1, me, 2000), entryOf(host, them, 1000)], { at: 2000 });
    await engine.update(statusWith({ roster: v1, members: members({ [me]: 2000, [them]: 1000 }), devices }));
    expect(engine.verifiedRoster).toEqual(v1);
    expect(engine.historyWanted).toBeUndefined();
    await expect(engine.setNewcomers('since')).rejects.toMatchObject({ code: 'not-roster-host' });
    await engine.close();
  });

  test('a member\'s page shows the history setting from the verified roster, whatever the service sends, `settings` left out included', async () => {
    const me1 = await self(), host = await fresh();
    const { engine } = await engineWith();
    const entries = [entryOf(me1, me, 2000), entryOf(host, them, 1000)];
    const off = await rosterBy(host, 1, entries, { at: 2000 });
    const on = await signRoster({ ...(await rosterBy(host, 2, entries, { prev: off, at: 3000 })).body, historyForNewcomers: true }, host.sign);
    const devices = [recordOf(me1, me), recordOf(host, them, 1, 's-host')];
    const serviceOn = { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true, historyForNewcomers: true };
    const shown = async (roster: SignedRoster, settings: unknown) => {
      await engine.update(statusWith({ roster, members: members({ [me]: 2000, [them]: 1000 }), devices, settings }));
      return engine.status.settings;
    };
    // The roster says off: the service saying on, or leaving `settings` out, shows off.
    expect((await shown(off, serviceOn)).historyForNewcomers).toBe(false);
    expect(await shown(off, undefined)).toEqual({ ...DEFAULT_ROOM_SETTINGS, newcomers: 'after' });
    // The roster says on: shown on whatever the service sends, with the default rules for the rest when it sends none.
    expect((await shown(on, { ...serviceOn, historyForNewcomers: false })).historyForNewcomers).toBe(true);
    expect(await shown(on, undefined)).toEqual({ ...DEFAULT_ROOM_SETTINGS, historyForNewcomers: true, newcomers: 'since' });
    await engine.close();
  });
});

describe('history for newcomers in the roster (state-boundary.ts)', () => {
  test('the host signs it with the rest; only `true` is a value, and nobody else can set it', async () => {
    const host = await fresh(), alex = await fresh();
    const base = await rosterBy(host, 1, [entryOf(host, them), entryOf(alex, other)]);
    const withHistory = (value: unknown, by = host) => signRoster({ ...base.body, historyForNewcomers: value } as never, by.sign);
    expect((await verify(await withHistory(true))).ok).toBe(true);
    for (const value of [false, 'yes', 1, null]) {
      expect(await verify(await withHistory(value))).toMatchObject({ ok: false, reason: 'Malformed roster history setting' });
    }
    // Turned on by anyone but the host (the room service included, which cannot sign): the roster does not verify.
    expect((await verify({ ...base, body: { ...base.body, historyForNewcomers: true } })).ok).toBe(false);
    expect((await verify(await withHistory(true, alex))).ok).toBe(false);
  });
});
