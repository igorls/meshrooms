import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RTCPeerConnection } from 'werift';
import { attachmentRef } from '../../src/browser/files';
import { historyChunks, selectHistoryEntries } from '../../src/browser/history-exchange';
import { rosterServeRule } from '../../src/browser/history-roster';
import { analyzeHistory, buildHistoryHave } from '../../src/browser/history-sync';
import { base64, DEFAULT_ROOM_SETTINGS, deviceId, encode, type RoomStatus } from '../../src/browser/protocol';
import type { RelayClient, RelayClientOptions } from '../../src/browser/relay-client';
import {
  encryptRelayEnvelope, exportRawPublicKey, generateEncKeyPair, hashRosterBody, signEncBinding, signRoster,
  type RelayEnvelope, type RosterEntry, type SignFn, type SignedRoster,
} from '../../src/browser/relay-crypto';
import { signDelegatedEntry, signDeviceCapability, verifyRoster } from '../../src/browser/roster-crypto';
import { nextMemberJoins } from '../../src/browser/roster-stamp';
import { BrowserAgent, buildNextHostRoster, runBridge, type Stored } from '../browser-agent';

/**
 * The agent bridge and host-signed admission times (src/browser/roster-trust.ts stampAdmissions, history-sync.ts
 * rosterJoinedAt): as a roster host it stamps them, as a member it refuses a roster that changes one (after a restart
 * and across a host transfer), signs its members-only audience from its roster, and serves members-only history by
 * roster join times rather than the join times the room service reports.
 */

const origin = 'http://127.0.0.1:1';
const dirs: string[] = [];
const stops: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), 'mr-bridge-admission-')); dirs.push(dir); return dir; };
const until = async (done: () => boolean, what = 'condition') => {
  for (const by = Date.now() + 20_000; !done();) { if (Date.now() > by) throw new Error(`timed out waiting for ${what}`); await Bun.sleep(20); }
};

type Dev = { id: string; signPub: string; sign: SignFn; encPub: string; memberId: string; role: 'human' | 'agent'; operatorId?: string };
async function makeDevice(memberId: string, role: 'human' | 'agent' = 'human', operatorId?: string): Promise<Dev> {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']) as CryptoKeyPair;
  const signPub = base64(await crypto.subtle.exportKey('raw', keys.publicKey));
  const enc = await generateEncKeyPair(false);
  const sign: SignFn = async value => base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, encode(value)));
  return { id: await deviceId(signPub), signPub, sign, encPub: await exportRawPublicKey(enc.publicKey), memberId, role, ...(operatorId ? { operatorId } : {}) };
}
async function deviceAbove(self: string, memberId: string): Promise<Dev> {
  for (;;) { const d = await makeDevice(memberId); if (d.id > self) return d; }
}
async function entryOf(roomId: string, dev: Dev, admittedAt?: number): Promise<RosterEntry> {
  return {
    id: dev.id, sign: dev.signPub, enc: dev.encPub, encVersion: 1,
    encSig: await signEncBinding(dev.sign, { room: roomId, deviceId: dev.id, enc: dev.encPub, encVersion: 1 }),
    cap: await signDeviceCapability(dev.sign, { room: roomId, deviceId: dev.id, enc: dev.encPub, encVersion: 1, at: 1 }),
    memberId: dev.memberId, role: dev.role, ...(dev.operatorId ? { operatorId: dev.operatorId } : {}),
    ...(admittedAt !== undefined ? { admittedAt } : {}),
  };
}
async function agentEntry(agent: BrowserAgent, memberId: string, operatorId: string, admittedAt?: number): Promise<RosterEntry> {
  const identity = await agent.ensureIdentity();
  return { id: identity.id, sign: identity.publicKey, ...await agent.encBinding(), memberId, role: 'agent', operatorId, ...(admittedAt !== undefined ? { admittedAt } : {}) };
}
/** The member record a host carries with timed entries (src/browser/roster-stamp.ts, nextMemberJoins). */
const joinsOf = (entries: RosterEntry[], previous?: SignedRoster) =>
  entries.length && entries.every(e => e.admittedAt !== undefined) ? { memberJoins: nextMemberJoins(previous, entries).memberJoins } : {};
/** Signed now by default: a roster the host has not renewed for a while holds what a bridge sends over the relay. */
async function rosterOf(roomId: string, signer: { id: string; sign: SignFn }, entries: RosterEntry[], version = 1, previous?: SignedRoster, options: { host?: string; at?: number; ownJoins?: true } = {}): Promise<SignedRoster> {
  return signRoster({
    v: 1, room: roomId, version, prev: previous ? await hashRosterBody(previous.body) : '', at: options.at ?? Date.now() + version, host: options.host ?? signer.id,
    devices: [...entries].sort((a, b) => a.id.localeCompare(b.id)), removed: [], ...joinsOf(entries, options.ownJoins ? undefined : previous),
  }, signer.sign);
}
const record = (e: RosterEntry, admittedAt = 1, session?: string) =>
  ({ id: e.id, memberId: e.memberId, publicKey: e.sign, label: 'device', admittedAt, enc: e.enc, encVersion: e.encVersion, encSig: e.encSig, ...(e.cap ? { cap: e.cap } : {}), ...(session ? { session } : {}) });
const times = (roster: SignedRoster) => Object.fromEntries(roster.body.devices.map(d => [d.id, d.admittedAt]));

async function lowestAgent(roomId: string): Promise<BrowserAgent> {
  const made: { agent: BrowserAgent; id: string }[] = [];
  for (let i = 0; i < 4; i++) {
    const agent = new BrowserAgent(tempDir(), origin, roomId);
    made.push({ agent, id: (await agent.ensureIdentity()).id });
  }
  made.sort((a, b) => a.id.localeCompare(b.id));
  const agent = made[0]!.agent;
  mkdirSync(join(agent.dir, 'outbox'), { recursive: true });
  writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin, roomId }));
  return agent;
}
function stubPc(): RTCPeerConnection {
  const channel = () => ({
    readyState: 'connecting', bufferedAmount: 0, bufferedAmountLowThreshold: 0,
    bufferedAmountLow: { subscribe() {} }, stateChanged: { subscribe() {} }, onMessage: { subscribe() {} }, send() {}, close() {},
  });
  return {
    connectionState: 'connecting', iceConnectionState: 'checking', signalingState: 'stable', localDescription: undefined, remoteDescription: undefined,
    onDataChannel: { subscribe() {} }, connectionStateChange: { subscribe() {} }, iceConnectionStateChange: { subscribe() {} },
    onIceCandidate: { subscribe() { return { unSubscribe() {} }; } },
    createDataChannel: channel,
    createOffer: async () => ({ type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=ice-ufrag:stub\r\n' }),
    createAnswer: async () => ({ type: 'answer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=ice-ufrag:stub\r\n' }),
    async setLocalDescription(d: unknown) { (this as { localDescription?: unknown }).localDescription = d; },
    async setRemoteDescription(d: unknown) { (this as { remoteDescription?: unknown }).remoteDescription = d; }, setConfiguration: () => {}, close: async () => {},
  } as unknown as RTCPeerConnection;
}
/** A relay that is always connected, records the packets the bridge hands it, and lets the test deliver envelopes. */
function fakeRelay(agent: BrowserAgent) {
  const enqueued: { packet: any; recipients: string[] }[] = [];
  let deliver: RelayClientOptions['onEnvelope'] | undefined;
  const relay = {
    isConnected: () => true, statusLive: false, currentFileInFlightBytes: 0, pendingPrimaryCount: 0, abandonedCursors: 0, lastHeardAt: 0,
    queueStats: () => ({}), start() {}, stop() {}, reconnect() {}, watchStatus() {}, ackStatus() {}, ackCursor() {},
    getSealedState: async () => ({ state: undefined }), putSealedState: async () => ({}), drainOnce: async () => ({ frames: [] }), ackCursors: async () => {},
    enqueuePacket(packet: unknown, opts: { recipients: { id: string }[] }) {
      enqueued.push({ packet, recipients: opts.recipients.map(r => r.id) });
      return crypto.randomUUID();
    },
  };
  (agent as unknown as { createRelayClient: (o: Partial<RelayClientOptions>) => Promise<RelayClient> }).createRelayClient = async options => {
    deliver = options.onEnvelope;
    return relay as unknown as RelayClient;
  };
  let cursor = 0;
  return {
    enqueued,
    ready: () => !!deliver,
    send: (envelope: RelayEnvelope) => { cursor++; void deliver!(envelope, { cursor } as never); },
  };
}
function startBridge(agent: BrowserAgent, status: () => RoomStatus) {
  const signals: string[] = [], logs: string[] = [];
  let polls = 0;
  (agent as unknown as { command: (action: string, payload?: any) => Promise<unknown> }).command = async (action, payload) => {
    if (action === 'status') { polls++; return status(); }
    if (action === 'signal') signals.push(payload.to);
    return {};
  };
  const abort = new AbortController();
  const loop = runBridge(agent, line => logs.push(line), {
    signal: abort.signal, pause: () => Bun.sleep(15), idlePollEvery: 1, gatherMs: 0, gatherDeadlineMs: 50, createPeerConnection: () => stubPc(),
  }).catch(error => error);
  stops.push(async () => { abort.abort(); await loop; });
  return { signals, logs, polls: () => polls };
}
const settings = { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true, historyForNewcomers: false };

test('a host bridge stamps admission times: the first roster from the service once, then carried, and its own clock for a device it lists later whatever the service says', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), guestMember = crypto.randomUUID(), lateMember = crypto.randomUUID();
  const host = await makeDevice(hostMember), guest = await makeDevice(guestMember), late = await makeDevice(lateMember);
  const hostEntry = await entryOf(roomId, host), guestEntry = await entryOf(roomId, guest), lateEntry = await entryOf(roomId, late);
  const statusAt = (joined: Record<string, number>, devices: RosterEntry[]) => ({
    roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: host.id, memberId: hostMember, ownerId: hostMember,
    members: Object.entries(joined).map(([id, joinedAt]) => ({ id, name: id.slice(0, 4), role: 'human', joinedAt })),
    devices: devices.map(e => record(e)),
  } as unknown as RoomStatus);
  // The first roster: the service's join times, never later than the host's clock.
  const first = (await buildNextHostRoster(statusAt({ [hostMember]: 1000, [guestMember]: 1e15 }, [hostEntry, guestEntry]), host.id, undefined, host.sign, 50_000, undefined, () => true))!;
  expect(times(first)).toEqual({ [host.id]: 1000, [guest.id]: 50_000 });
  // A device certified later, which the service says joined at the room's start: the host's clock, after the roster before.
  const backdated = statusAt({ [hostMember]: 1, [guestMember]: 1, [lateMember]: 1 }, [hostEntry, guestEntry, lateEntry]);
  const second = (await buildNextHostRoster(backdated, host.id, first, host.sign, 60_000, undefined, d => d.id === late.id))!;
  expect(times(second)).toEqual({ [host.id]: 1000, [guest.id]: 50_000, [late.id]: 60_000 });
  expect((await verifyRoster(second, { roomId, previous: first })).ok).toBe(true);
  // With the host's clock behind the roster before, the newcomer still comes after it.
  const behind = (await buildNextHostRoster(backdated, host.id, first, host.sign, 20_000, undefined, d => d.id === late.id))!;
  expect(behind.body.devices.find(d => d.id === late.id)!.admittedAt).toBe(50_001);
  // Nothing changed: nothing to publish.
  expect(await buildNextHostRoster(backdated, host.id, second, host.sign, 61_000, undefined, d => d.id === late.id)).toBeUndefined();
});

test('a host bridge signs at its own clock after a roster signed far ahead, keeps the member record, and keeps a replaced device\'s member at its join time', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), guestMember = crypto.randomUUID(), lateMember = crypto.randomUUID();
  const host = await makeDevice(hostMember), guest = await makeDevice(guestMember), guestNew = await makeDevice(guestMember), late = await makeDevice(lateMember);
  const hostEntry = await entryOf(roomId, host), guestEntry = await entryOf(roomId, guest), guestNewEntry = await entryOf(roomId, guestNew), lateEntry = await entryOf(roomId, late);
  const year = 365 * 24 * 3600_000, now = 1_800_000_000_000;
  const statusOf = (devices: RosterEntry[]) => ({
    roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: host.id, memberId: hostMember, ownerId: hostMember,
    members: [{ id: hostMember, name: 'Host', role: 'human', joinedAt: 1000 }, { id: guestMember, name: 'Guest', role: 'human', joinedAt: 2000 }, { id: lateMember, name: 'Late', role: 'human', joinedAt: 1 }],
    devices: devices.map(e => record(e)),
  } as unknown as RoomStatus);
  // The first roster was signed while this bridge's clock ran a year ahead.
  const first = (await buildNextHostRoster(statusOf([hostEntry, guestEntry]), host.id, undefined, host.sign, now + year, undefined, () => true))!;
  expect(first.body.at).toBe(now + year);
  // The room's first roster gives every member it lists the workspace.
  expect(first.body.memberJoins).toEqual([{ id: hostMember, at: 1000, workspace: true as const }, { id: guestMember, at: 2000, workspace: true as const }].sort((a, b) => (a.id < b.id ? -1 : 1)));
  // Clock fixed: nothing changed, but a roster ahead of the clock is replaced, at the clock's time, and verifies.
  const back = (await buildNextHostRoster(statusOf([hostEntry, guestEntry]), host.id, first, host.sign, now))!;
  expect(back.body.at).toBe(now);
  expect((await verifyRoster(back, { roomId, previous: first })).ok).toBe(true);
  expect(await buildNextHostRoster(statusOf([hostEntry, guestEntry]), host.id, back, host.sign, now + 1000)).toBeUndefined();
  const sameMember = (d: { id: string }) => (d.id === guestNew.id ? { memberId: guestMember, role: 'human' as const } : d.id === late.id);
  // The guest replaces their only device in one step: the new one certified as the same member as the old one goes.
  const swapped = (await buildNextHostRoster({ ...statusOf([hostEntry, guestNewEntry]), formerDevices: [{ id: guest.id, retiredAt: now + 2000 }] } as unknown as RoomStatus,
    host.id, back, host.sign, now + 2000, undefined, sameMember))!;
  expect((await verifyRoster(swapped, { roomId, previous: back })).ok).toBe(true);
  expect(swapped.body.memberJoins).toEqual(back.body.memberJoins);
  expect(swapped.body.devices.find(d => d.id === guestNew.id)!.admittedAt).toBe(now + 2000);
  // Removed first, with no device left (departed, the record says when), then a new one in a later roster: a new
  // membership at the new device's time, whatever binding brought it in; a newcomer alongside comes after the departure.
  const replaced = (await buildNextHostRoster({ ...statusOf([hostEntry]), formerDevices: [{ id: guest.id, retiredAt: now + 2000 }] } as unknown as RoomStatus, host.id, back, host.sign, now + 2000))!;
  expect((await verifyRoster(replaced, { roomId, previous: back })).ok).toBe(true);
  expect(replaced.body.memberJoins!.find(j => j.id === guestMember)).toEqual({ id: guestMember, at: 2000, left: { version: replaced.body.version, at: now + 2000 }, workspace: true });
  const again = (await buildNextHostRoster(statusOf([hostEntry, guestNewEntry, lateEntry]), host.id, replaced, host.sign, now + 3000, undefined, sameMember))!;
  expect((await verifyRoster(again, { roomId, previous: replaced })).ok).toBe(true);
  expect(again.body.memberJoins!.find(j => j.id === guestMember)).toEqual({ id: guestMember, at: now + 3000 });
  expect(again.body.devices.find(d => d.id === guestNew.id)!.admittedAt).toBe(now + 3000);
  expect(again.body.memberJoins!.find(j => j.id === lateMember)!.at).toBe(now + 3000);
});

test('a removal the host records itself, while the room service still lists the device, makes the same departure as one the service reports', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), guestMember = crypto.randomUUID();
  const host = await makeDevice(hostMember), guest = await makeDevice(guestMember);
  const hostEntry = await entryOf(roomId, host), guestEntry = await entryOf(roomId, guest);
  const now = 1_800_000_000_000;
  const status = {
    roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: host.id, memberId: hostMember, ownerId: hostMember,
    members: [{ id: hostMember, name: 'Host', role: 'human', joinedAt: 1000 }, { id: guestMember, name: 'Guest', role: 'human', joinedAt: 2000 }],
    devices: [record(hostEntry), record(guestEntry)],
  } as unknown as RoomStatus;
  const first = (await buildNextHostRoster(status, host.id, undefined, host.sign, now, undefined, () => true))!;
  // The service ignores the removal and keeps listing the guest's only device; the host recorded it at now + 500.
  const local = (await buildNextHostRoster(status, host.id, first, host.sign, now + 1000, undefined, () => false, undefined, [{ id: guest.id, at: now + 500 }]))!;
  expect((await verifyRoster(local, { roomId, previous: first })).ok).toBe(true);
  expect(local.body.devices.map(d => d.id)).toEqual([host.id]);
  expect(local.body.removed).toEqual([{ id: guest.id, at: now + 500, revoked: true, memberId: guestMember, person: true, cut: true }]);
  // The same departure as when the service reports the removal.
  const reported = (await buildNextHostRoster({ ...status, devices: [record(hostEntry)], formerDevices: [{ id: guest.id, retiredAt: now + 500 }] } as unknown as RoomStatus,
    host.id, first, host.sign, now + 1000))!;
  expect(local.body.memberJoins).toEqual(reported.body.memberJoins);
  expect(local.body.memberJoins!.find(j => j.id === guestMember)).toEqual({ id: guestMember, at: 2000, left: { version: 2, at: now + 1000 }, workspace: true });
});

// A removed device comes back only on the host's own admission of that key since the removal (fix/roster-authority):
// its admission time and its member's join are that admission's, never the ones it had before it was removed.
test('a device the host lists again after a removal, revoked or not, takes the time of its new admission and a new join, never the ones it had before', async () => {
  const { recordLocalAdmission, localAdmissionBinding } = await import('../browser-agent');
  for (const revoked of [true, false]) {
    const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), guestMember = crypto.randomUUID();
    const host = await makeDevice(hostMember), guest = await makeDevice(guestMember);
    const hostEntry = await entryOf(roomId, host), guestEntry = await entryOf(roomId, guest);
    const t0 = Date.now() - 60_000;
    const status = {
      roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: host.id, memberId: hostMember, ownerId: hostMember,
      members: [{ id: hostMember, name: 'Host', role: 'human', joinedAt: 1000 }, { id: guestMember, name: 'Guest', role: 'human', joinedAt: 2000 }],
      devices: [record(hostEntry), record(guestEntry)],
    } as unknown as RoomStatus;
    const first = (await buildNextHostRoster(status, host.id, undefined, host.sign, t0, undefined, () => true))!;
    expect(times(first)[guest.id]).toBe(2000);
    const gone = { ...status, devices: [record(hostEntry)], formerDevices: [{ id: guest.id, retiredAt: t0 + 500, ...(revoked ? { revoked: true } : {}) }] } as unknown as RoomStatus;
    const removed = (await buildNextHostRoster(gone, host.id, first, host.sign, t0 + 1000))!;
    expect(removed.body.removed.map(r => r.id)).toEqual([guest.id]);
    expect(removed.body.memberJoins!.find(j => j.id === guestMember)?.left).toBeDefined();
    // The service lists the guest again under its old join time: not listed until the host admits that key again.
    const dir = tempDir();
    const certified = (d: { id: string; publicKey: string; memberId: string }) => localAdmissionBinding(dir, d, status, removed) ?? false;
    const without = await buildNextHostRoster(status, host.id, removed, host.sign, t0 + 2000, 0, certified);
    expect(without?.body.devices.some(d => d.id === guest.id) ?? false).toBe(false);
    recordLocalAdmission(dir, { id: guest.id, publicKey: guest.signPub }, { bound: true, decided: true }, { memberId: guestMember, role: 'human' });
    const at = Date.now();
    const relisted = (await buildNextHostRoster(status, host.id, removed, host.sign, at, 0, certified))!;
    expect((await verifyRoster(relisted, { roomId, previous: removed })).ok).toBe(true);
    const again = times(relisted)[guest.id]!;
    expect(again).toBeGreaterThanOrEqual(at);
    expect(relisted.body.memberJoins!.find(j => j.id === guestMember)).toEqual({ id: guestMember, at: again });
    // The host's own time and join are carried as they were.
    expect(times(relisted)[host.id]).toBe(1000);
  }
});

// The workspace tick follows the same rule: a device the host lists again after a removal has the room's documents and
// canvas only if the admission that lists it again shares them; a tick from before the removal is not carried.
test('a device admitted with the workspace shared, removed and admitted again without it, comes back without the workspace', async () => {
  const { recordLocalAdmission, localAdmissionBinding, admissionShares } = await import('../browser-agent');
  for (const revoked of [true, false]) {
    const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), guestMember = crypto.randomUUID();
    const host = await makeDevice(hostMember), guest = await makeDevice(guestMember);
    const hostEntry = await entryOf(roomId, host), guestEntry = await entryOf(roomId, guest);
    const t0 = Date.now() - 60_000;
    const alone = {
      roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: host.id, memberId: hostMember, ownerId: hostMember,
      members: [{ id: hostMember, name: 'Host', role: 'human', joinedAt: 1000 }],
      devices: [record(hostEntry)],
    } as unknown as RoomStatus;
    const status = { ...alone, members: [...alone.members!, { id: guestMember, name: 'Guest', role: 'human', joinedAt: 2000 }], devices: [record(hostEntry), record(guestEntry)] } as unknown as RoomStatus;
    const dir = tempDir();
    const certified = (r: SignedRoster) => (d: { id: string; publicKey: string; memberId: string }) => localAdmissionBinding(dir, d, status, r) ?? false;
    const build = (s: RoomStatus, r: SignedRoster | undefined, at: number, c: Parameters<typeof buildNextHostRoster>[6]) =>
      buildNextHostRoster(s, host.id, r, host.sign, at, 0, c, undefined, [], false, new Set(), () => undefined, [], 'after', new Set(admissionShares(dir)));
    const first = (await build(alone, undefined, t0, () => true))!;
    // Admitted with the tick: its member has the workspace.
    recordLocalAdmission(dir, { id: guest.id, publicKey: guest.signPub }, { bound: true, decided: true }, { memberId: guestMember, role: 'human' }, t0 + 100, undefined, { workspace: true });
    const shared = (await build(status, first, t0 + 200, certified(first)))!;
    expect(shared.body.memberJoins!.find(j => j.id === guestMember)?.workspace).toBe(true);
    // Removed.
    const gone = { ...alone, formerDevices: [{ id: guest.id, retiredAt: t0 + 500, ...(revoked ? { revoked: true } : {}) }] } as unknown as RoomStatus;
    const removed = (await build(gone, shared, t0 + 1000, () => false))!;
    expect(removed.body.removed.map(r => r.id)).toEqual([guest.id]);
    // Admitted again, without the tick: the newest admission is the one that counts, and it shares nothing.
    recordLocalAdmission(dir, { id: guest.id, publicKey: guest.signPub }, { bound: true, decided: true }, { memberId: guestMember, role: 'human' });
    expect(admissionShares(dir)).toEqual([]);
    const at = Date.now();
    const relisted = (await build(status, removed, at, certified(removed)))!;
    expect(relisted.body.devices.some(d => d.id === guest.id)).toBe(true);
    const join = relisted.body.memberJoins!.find(j => j.id === guestMember)!;
    expect(join.at).toBeGreaterThanOrEqual(at);
    expect(join.workspace).toBeUndefined();
    // The host keeps it.
    expect(relisted.body.memberJoins!.find(j => j.id === hostMember)?.workspace).toBe(true);
  }
});

test('a host bridge\'s first roster after an upgrade takes the service\'s times once, never later than the roster before', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), guestMember = crypto.randomUUID();
  const host = await makeDevice(hostMember), guest = await makeDevice(guestMember);
  const hostEntry = await entryOf(roomId, host), guestEntry = await entryOf(roomId, guest);
  const old = await rosterOf(roomId, host, [hostEntry, guestEntry], 1, undefined, { at: 40_000 });
  const status = {
    roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: host.id, memberId: hostMember, ownerId: hostMember,
    members: [{ id: hostMember, name: 'Host', role: 'human', joinedAt: 2000 }, { id: guestMember, name: 'Guest', role: 'human', joinedAt: 45_000 }],
    devices: [record(hostEntry), record(guestEntry)],
  } as unknown as RoomStatus;
  const upgraded = (await buildNextHostRoster(status, host.id, old, host.sign, 50_000))!;
  expect(times(upgraded)).toEqual({ [host.id]: 2000, [guest.id]: 40_000 });
  expect((await verifyRoster(upgraded, { roomId, previous: old })).ok).toBe(true);
});

test('the first roster after an upgrade names the member of a device it removes, and later rosters keep that removal as signed', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), guestMember = crypto.randomUUID();
  const host = await makeDevice(hostMember), guest = await makeDevice(guestMember);
  const hostEntry = await entryOf(roomId, host), guestEntry = await entryOf(roomId, guest);
  const old = await rosterOf(roomId, host, [hostEntry, guestEntry], 1, undefined, { at: 40_000 });
  const status = {
    roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: host.id, memberId: hostMember, ownerId: hostMember,
    members: [{ id: hostMember, name: 'Host', role: 'human', joinedAt: 2000 }],
    devices: [record(hostEntry)], formerDevices: [{ id: guest.id, retiredAt: 45_000, revoked: true }],
  } as unknown as RoomStatus;
  const upgraded = (await buildNextHostRoster(status, host.id, old, host.sign, 50_000, undefined, () => false, undefined, [], false, new Set([guest.id])))!;
  expect(upgraded.body.removed).toEqual([{ id: guest.id, at: 50_000, revoked: true, memberId: guestMember, person: true, cut: true }]);
  expect(times(upgraded)).toEqual({ [host.id]: 2000 });
  expect((await verifyRoster(upgraded, { roomId, previous: old })).ok).toBe(true);
  const next = (await buildNextHostRoster(status, host.id, upgraded, host.sign, 60_000, 0, () => false))!;
  expect(next.body.removed).toEqual(upgraded.body.removed);
  expect((await verifyRoster(next, { roomId, previous: upgraded })).ok).toBe(true);
});

test('a bridge refuses a roster that changes an admission time after a restart, and across a host transfer', async () => {
  for (const transfer of [false, true]) {
    const roomId = crypto.randomUUID(), botMember = crypto.randomUUID(), hostMember = crypto.randomUUID(), alexMember = crypto.randomUUID();
    const bridge = await lowestAgent(roomId);
    const self = await bridge.ensureIdentity();
    const host = await makeDevice(hostMember), alex = await deviceAbove(self.id, alexMember), added = await deviceAbove(self.id, alexMember);
    const base = [await entryOf(roomId, host, 1000), await entryOf(roomId, alex, 2000), await agentEntry(bridge, botMember, hostMember, 1500)];
    const v1 = await rosterOf(roomId, host, base, 1, undefined, { at: 2000 });
    // What the bridge verified before it stopped: v1, and with a transfer the handoff to Alex (signed by the host before).
    bridge.recordVerifiedRoster(v1);
    let anchor = v1, signer: Dev = host;
    if (transfer) {
      anchor = await rosterOf(roomId, host, base, 2, v1, { host: alex.id, at: 2000 });
      bridge.recordVerifiedRoster(anchor, alex.id);
      signer = alex;
    }
    const version = anchor.body.version + 1;
    // Signed now, so the bridge does not hold them as stale (roster-trust.ts ROSTER_STALE_MS): admission times, not `at`, carry the order.
    const signedAt = Date.now();
    const rewritten = await rosterOf(roomId, signer, [await entryOf(roomId, host, 1000), await entryOf(roomId, alex, 1), base[2]!], version, anchor, { at: signedAt, ownJoins: true });
    const carried = await rosterOf(roomId, signer, [...base, await entryOf(roomId, added, 9000)], version, anchor, { at: signedAt });
    let roster = rewritten;
    const status = (): RoomStatus => ({
      roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: botMember, ownerId: transfer ? alexMember : hostMember,
      members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: alexMember, name: 'Alex', role: 'human' }, { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember }],
      devices: [record(base[2]!, 1, 's-self'), record(base[0]!), record(base[1]!, 1, 's-alex'), record(carried.body.devices.find(d => d.id === added.id)!, 1, 's-added')],
      roster, settings,
    } as unknown as RoomStatus);
    const run = startBridge(bridge, status);
    await until(() => run.logs.some(line => line === `roster rejected: Roster changes the admission time of device ${alex.id.slice(0, 8)}`), 'the rewrite refused');
    expect(run.signals).not.toContain(added.id);
    roster = carried;
    await until(() => run.signals.includes(added.id), 'the roster that carries the times');
    for (const stop of stops.splice(0)) await stop();
  }
}, 60_000);

test('a bridge signs its audience from its roster, and serves a backdated newcomer no members-only history from before the host listed it, an old message with an inflated audience only to members admitted when it was written, and nothing to a certificate-only device', async () => {
  const roomId = crypto.randomUUID(), botMember = crypto.randomUUID(), hostMember = crypto.randomUUID(), alexMember = crypto.randomUUID(), newMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId);
  const self = await bridge.ensureIdentity();
  const host = await makeDevice(hostMember), alex = await makeDevice(alexMember), late = await makeDevice(newMember), certOnly = await makeDevice(alexMember);
  const botEntry = await agentEntry(bridge, botMember, hostMember, 1000);
  const v1 = await rosterOf(roomId, host, [await entryOf(roomId, host, 1000), await entryOf(roomId, alex, 2000), await entryOf(roomId, late, 9000), botEntry]);
  const certEntry = await entryOf(roomId, certOnly);
  const cert = await signDelegatedEntry(alex.sign, roomId, certEntry, alex.id, { version: 1, hash: await hashRosterBody(v1.body) });

  // What the bridge holds: members-only messages from Alex before and after the newcomer was listed (at 9000), old ones
  // signed before rosters carried admission times against a join time the service inflated (written before the
  // newcomer, after it, and stamped far ahead by the author's clock though stored before it), and a room message.
  const message = async (text: string, seq: number, fields: Record<string, unknown>, receivedAt = 20_000 + seq): Promise<Stored> => {
    const body = { kind: 'message' as const, roomId, id: crypto.randomUUID(), deviceId: alex.id, memberId: alexMember, text, at: receivedAt, seq, ...fields };
    return { packet: { body, signature: await alex.sign(body) }, targets: [self.id], receipts: [], receivedAt } as Stored;
  };
  writeFileSync(join(bridge.dir, 'messages.json'), JSON.stringify([
    await message('before the newcomer', 1, { visibility: 'members', audienceUntil: 2000, audienceRoster: 1 }),
    await message('old inflated audience', 2, { visibility: 'members', audienceUntil: 9e15 }, 5000),
    await message('old, written later', 5, { visibility: 'members', audienceUntil: 9e15 }),
    await message('old, stamped far ahead', 6, { visibility: 'members', audienceUntil: 9e15, at: 9e12 }, 5001),
    await message('room message', 3, { visibility: 'room' }),
    await message('after the newcomer', 4, { visibility: 'members', audienceUntil: 9000, audienceRoster: 1 }),
  ]));

  const relay = fakeRelay(bridge);
  // The service backdates the newcomer and inflates the host's join time.
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: botMember, ownerId: hostMember, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
    members: [
      { id: hostMember, name: 'Host', role: 'human', joinedAt: 9e15 }, { id: alexMember, name: 'Alex', role: 'human', joinedAt: 2000 },
      { id: newMember, name: 'New', role: 'human', joinedAt: 1 }, { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember, joinedAt: 1000 },
    ],
    devices: [record(botEntry, 1000, 's-self'), ...v1.body.devices.filter(d => d.id !== self.id).map(d => record(d, 1, `s-${d.id.slice(0, 6)}`)), record(certEntry, 1, 's-cert')],
    roster: v1, delegations: [{ ...certEntry, cert }], settings,
  } as unknown as RoomStatus);
  const run = startBridge(bridge, status);
  await until(() => relay.ready() && run.polls() >= 3, 'the relay');

  let id = 0;
  const askAs = async (dev: Dev) => relay.send(await encryptRelayEnvelope(buildHistoryHave(roomId, []), {
    room: roomId, from: dev.id, id: `hist-${++id}`, seq: 1, rosterVersion: 1, lane: 'primary', recipients: [botEntry], sign: dev.sign,
  }));
  const servedTo = (dev: Dev) => relay.enqueued
    .filter(e => e.packet?.kind === 'history' && e.recipients.includes(dev.id))
    .flatMap(e => (e.packet.entries as { body: { text: string } }[]).map(x => x.body.text)).sort();

  await askAs(certOnly);
  await askAs(late);
  await askAs(host);
  await until(() => servedTo(late).length > 0 && servedTo(host).length > 0, 'history for the newcomer and the host');
  expect(servedTo(late)).toEqual(['after the newcomer', 'old, written later', 'room message']);
  expect(servedTo(host)).toEqual(['after the newcomer', 'before the newcomer', 'old inflated audience', 'old, stamped far ahead', 'old, written later', 'room message']);
  const settled = run.polls();
  await until(() => run.polls() >= settled + 3, 'more passes');
  expect(servedTo(certOnly)).toEqual([]);

  // What the bridge itself signs: the newest roster join time (the newcomer's), not the host's inflated one.
  const outId = crypto.randomUUID();
  writeFileSync(join(bridge.dir, 'outbox', `${Date.now()}-${outId}.json`), JSON.stringify({ id: outId, text: 'members from the bridge' }));
  await until(() => bridge.messages().some(m => m.packet.body.id === outId), 'the bridge\'s message');
  expect(bridge.messages().find(m => m.packet.body.id === outId)!.packet.body).toMatchObject({ visibility: 'members', audienceUntil: 9000, audienceRoster: 1 });
}, 60_000);

test('a bridge the room service misreports as another member serves by the member its roster lists it under: history and files', async () => {
  const roomId = crypto.randomUUID(), botMember = crypto.randomUUID(), hostMember = crypto.randomUUID(), alexMember = crypto.randomUUID(), newMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId);
  const self = await bridge.ensureIdentity();
  const host = await makeDevice(hostMember), alex = await makeDevice(alexMember), late = await makeDevice(newMember);
  const botEntry = await agentEntry(bridge, botMember, hostMember, 1000);
  const v1 = await rosterOf(roomId, host, [await entryOf(roomId, host, 1000), await entryOf(roomId, alex, 2000), await entryOf(roomId, late, 9000), botEntry]);
  const bytes = new TextEncoder().encode('a members-only file');
  const ref = await attachmentRef(bytes, 'notes.txt');
  bridge.files.add(bytes);
  const message = async (text: string, seq: number, fields: Record<string, unknown>, receivedAt: number): Promise<Stored> => {
    const body = { kind: 'message' as const, roomId, id: crypto.randomUUID(), deviceId: alex.id, memberId: alexMember, text, at: receivedAt, seq, ...fields };
    return { packet: { body, signature: await alex.sign(body) }, targets: [self.id], receipts: [], receivedAt } as Stored;
  };
  writeFileSync(join(bridge.dir, 'messages.json'), JSON.stringify([
    await message('before the newcomer', 1, { visibility: 'members', audienceUntil: 2000, audienceRoster: 1, attachments: [ref] }, 5000),
    { ...(await message('replicated before', 2, { visibility: 'members' }, 5000)), replicated: true },
    await message('after the newcomer', 3, { visibility: 'members', audienceUntil: 9000, audienceRoster: 1 }, 9500),
  ]));
  const relay = fakeRelay(bridge);
  // The service tells the bridge it is the newcomer's member.
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: newMember, ownerId: hostMember, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
    members: [
      { id: hostMember, name: 'Host', role: 'human', joinedAt: 1000 }, { id: alexMember, name: 'Alex', role: 'human', joinedAt: 2000 },
      { id: newMember, name: 'New', role: 'human', joinedAt: 1 }, { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember, joinedAt: 1000 },
    ],
    devices: [record(botEntry, 1000, 's-self'), ...v1.body.devices.filter(d => d.id !== self.id).map(d => record(d, 1, `s-${d.id.slice(0, 6)}`))],
    roster: v1, settings,
  } as unknown as RoomStatus);
  const run = startBridge(bridge, status);
  await until(() => relay.ready() && run.polls() >= 3, 'the relay');

  let id = 0;
  const sendAs = async (dev: Dev, packet: unknown, lane: 'primary' | 'file') => relay.send(await encryptRelayEnvelope(packet, {
    room: roomId, from: dev.id, id: `m-${++id}`, seq: id, rosterVersion: 1, lane, recipients: [botEntry], sign: dev.sign,
  }));
  const to = (dev: Dev, kind: string) => relay.enqueued.filter(e => e.packet?.kind === kind && e.recipients.includes(dev.id));
  await sendAs(late, buildHistoryHave(roomId, []), 'primary');
  await sendAs(host, buildHistoryHave(roomId, []), 'primary');
  await until(() => to(late, 'history').length > 0 && to(host, 'history').length > 0, 'history for the newcomer and the host');
  const texts = (dev: Dev) => to(dev, 'history').flatMap(e => (e.packet.entries as { body: { text: string } }[]).map(x => x.body.text)).sort();
  expect(texts(late)).toEqual(['after the newcomer']);
  expect(texts(host)).toEqual(['after the newcomer', 'before the newcomer']);
  // Files follow the messages that name them.
  await sendAs(late, { kind: 'file-want', roomId, sha256: ref.sha256, offset: 0 }, 'file');
  await sendAs(host, { kind: 'file-want', roomId, sha256: ref.sha256, offset: 0 }, 'file');
  await until(() => to(host, 'file-chunk').length > 0 || to(host, 'file-done').length > 0, 'the file for the host');
  const settled = run.polls();
  await until(() => run.polls() >= settled + 3, 'more passes');
  expect(to(late, 'file-chunk')).toEqual([]);
  expect(to(late, 'file-done')).toEqual([]);
}, 60_000);

test('a bridge\'s status file shows the history setting from its verified roster, whatever the service sends, `settings` left out included', async () => {
  const roomId = crypto.randomUUID(), meMember = crypto.randomUUID(), hostMember = crypto.randomUUID();
  const home = tempDir();
  const bridge = new BrowserAgent(home, origin, roomId, { person: { identityFile: join(home, 'person.json') } });
  writeFileSync(join(bridge.dir, 'room.json'), JSON.stringify({ origin, roomId }));
  const self = await bridge.ensureIdentity();
  const host = await makeDevice(hostMember);
  const mine: RosterEntry = { id: self.id, sign: self.publicKey, ...await bridge.encBinding(), memberId: meMember, role: 'human', admittedAt: 1500 };
  const entries = [await entryOf(roomId, host, 1000), mine];
  const off = await rosterOf(roomId, host, entries, 1, undefined, { at: 2000 });
  const on = await signRoster({ ...(await rosterOf(roomId, host, entries, 2, off, { at: 3000 })).body, historyForNewcomers: true }, host.sign);
  let roster = off, sent: Record<string, unknown> | undefined = { ...settings, historyForNewcomers: true };
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: meMember, ownerId: hostMember,
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: meMember, name: 'Me', role: 'human' }],
    devices: [record(entries[1]!, 1, 's-self'), record(entries[0]!)],
    roster, ...(sent ? { settings: sent } : {}),
  } as unknown as RoomStatus);
  const file = join(bridge.dir, 'status.json');
  const shown = () => existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as RoomStatus) : undefined;
  startBridge(bridge, status);
  // The roster says off: the service saying on shows off, at the top and in the rules.
  await until(() => shown()?.roster?.body.version === 1, 'the status file');
  expect(shown()).toMatchObject({ historyForNewcomers: false, settings: { historyForNewcomers: false } });
  // The service leaves `settings` out: the rules are still there, the setting from the roster.
  sent = undefined;
  await until(() => shown()?.settings !== undefined && JSON.stringify(shown()!.settings) === JSON.stringify({ ...DEFAULT_ROOM_SETTINGS, newcomers: 'after' }), 'the rules without settings from the service');
  // The roster turns it on: shown on whatever the service sends, or leaves out.
  roster = on;
  await until(() => shown()?.settings?.historyForNewcomers === true && shown()?.historyForNewcomers === true, 'history on from the roster');
  sent = { ...settings, historyForNewcomers: false };
  await until(() => shown()?.settings?.floor === 'open', 'the service\'s rules');
  expect(shown()).toMatchObject({ historyForNewcomers: true, settings: { historyForNewcomers: true } });
}, 60_000);

test('a person\'s status file says who made whom the host, by the signed roster alone', async () => {
  const roomId = crypto.randomUUID(), [hostMember, meMember, samMember] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const home = tempDir();
  const bridge = new BrowserAgent(home, origin, roomId, { person: { identityFile: join(home, 'person.json') } });
  writeFileSync(join(bridge.dir, 'room.json'), JSON.stringify({ origin, roomId }));
  const self = await bridge.ensureIdentity();
  const host = await makeDevice(hostMember), sam = await makeDevice(samMember);
  const mine: RosterEntry = { id: self.id, sign: self.publicKey, ...await bridge.encBinding(), memberId: meMember, role: 'human', admittedAt: 1500 };
  const entries = [await entryOf(roomId, host, 1000), await entryOf(roomId, sam, 1200), mine];
  const first = await rosterOf(roomId, host, entries, 1, undefined, { at: 2000 });
  const handed = await signRoster({ ...(await rosterOf(roomId, host, entries, 2, first, { at: 3000 })).body, host: sam.id }, host.sign, { transfer: true });
  let roster = first, ownerId = hostMember;
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: meMember, ownerId,
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: samMember, name: 'Sam', role: 'human' }, { id: meMember, name: 'Me', role: 'human' }],
    devices: [record(entries[2]!, 1, 's-self'), record(entries[0]!), record(entries[1]!)],
    roster, settings,
  } as unknown as RoomStatus);
  const file = join(bridge.dir, 'status.json');
  const shown = () => existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as RoomStatus) : undefined;
  startBridge(bridge, status);
  await until(() => shown()?.roster?.body.version === 1, 'the status file');
  // The service naming another host by itself hands nothing over.
  ownerId = samMember;
  await Bun.sleep(300);
  expect([shown()?.ownerId, shown()?.trust?.handovers]).toEqual([hostMember, undefined]);
  roster = handed;
  await until(() => shown()?.trust?.handovers !== undefined, 'the handover');
  expect([shown()?.ownerId, shown()?.trust?.handovers]).toEqual([samMember, [{ id: 'host:2', at: 3000, from: hostMember, to: samMember }]]);
}, 60_000);

test('a bridge keeps its active body-digest slice across paginated history responses until the terminal page (#419)', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), botMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId);
  const self = await bridge.ensureIdentity();
  const host = await deviceAbove(self.id, hostMember);
  const hostEntry = await entryOf(roomId, host, 1000);
  const botEntry = await agentEntry(bridge, botMember, hostMember, 1000);
  const v1 = await signRoster({ ...(await rosterOf(roomId, host, [hostEntry, botEntry], 1)).body, historyForNewcomers: true }, host.sign);
  bridge.recordVerifiedRoster(v1);

  const conflictId = crypto.randomUUID();
  const bodyA = { kind: 'message' as const, roomId, id: conflictId, deviceId: host.id, memberId: hostMember, text: 'promise A', at: 3000, seq: 1, visibility: 'room' as const };
  const bodyB = { kind: 'message' as const, roomId, id: conflictId, deviceId: host.id, memberId: hostMember, text: 'promise B', at: 3001, seq: 1, visibility: 'room' as const };
  const shared: Stored[] = [];
  for (let i = 0; i < 40; i++) {
    const body = { kind: 'message' as const, roomId, id: crypto.randomUUID(), deviceId: host.id, memberId: hostMember, text: `same-${i}`, at: 3100 + i, seq: 2 + i, visibility: 'room' as const };
    shared.push({ packet: { body, signature: await host.sign(body) }, targets: [], receipts: [], receivedAt: 3100 + i } as Stored);
  }
  // Bridge holds bodyB + 40 matching messages (<= 128 total, so no `moreHashes` flag on page 1);
  // Host holds bodyA (oldest receivedAt, landing on Page 2) + 40 matching messages + 64 newer missing messages filling Page 1 (`more: true, nextCursor`).
  writeFileSync(join(bridge.dir, 'messages.json'), JSON.stringify([
    { packet: { body: bodyB, signature: await host.sign(bodyB) }, targets: [], receipts: [], receivedAt: 3000 },
    ...shared,
  ]));
  const page1Missing: Stored[] = [];
  for (let i = 0; i < 64; i++) {
    const body = { kind: 'message' as const, roomId, id: crypto.randomUUID(), deviceId: host.id, memberId: hostMember, text: `missing-${i}`, at: 5000 + i, seq: 42 + i, visibility: 'room' as const };
    page1Missing.push({ packet: { body, signature: await host.sign(body) }, targets: [], receipts: [], receivedAt: 5000 + i } as Stored);
  }
  const hostHeld: Stored[] = [
    { packet: { body: bodyA, signature: await host.sign(bodyA) }, targets: [], receipts: [], receivedAt: 3000 } as Stored,
    ...shared,
    ...page1Missing,
  ];

  const relay = fakeRelay(bridge);
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: botMember, ownerId: hostMember, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
    members: [
      { id: hostMember, name: 'Host', role: 'human', joinedAt: 1000 },
      { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember, joinedAt: 1000 },
    ],
    devices: [record(botEntry, 1000, 's-self'), record(hostEntry, 1000, 's-host')],
    roster: v1, settings: { ...DEFAULT_ROOM_SETTINGS, historyForNewcomers: true },
  } as unknown as RoomStatus);
  startBridge(bridge, status);

  let envSeq = 0, pagesServed = 0;
  const processed = new Set<object>();
  await until(() => {
    const haves = relay.enqueued.filter(e => e.packet?.kind === 'history-have' && e.recipients.includes(host.id));
    for (const item of haves) {
      if (processed.has(item)) continue;
      processed.add(item);
      const page = selectHistoryEntries(hostHeld, item.packet, self.id, status(), hostMember, undefined, v1, undefined, { selfDeviceId: host.id, rosterRule: rosterServeRule });
      pagesServed++;
      void (async () => {
        const chunks = page.entries.length
          ? historyChunks(roomId, page.entries, page.more, page.nextCursor)
          : (item.packet.cursor || item.packet.moreHashes ? [{ kind: 'history' as const, roomId, entries: [], done: true as const }] : []);
        for (const chunk of chunks) {
          relay.send(await encryptRelayEnvelope(chunk, {
            room: roomId, from: host.id, id: `h-${++envSeq}`, seq: envSeq, rosterVersion: 1, lane: 'primary', recipients: [botEntry], sign: host.sign,
          }));
        }
      })();
    }
    const stored = bridge.messages();
    return stored.length === 105 && analyzeHistory(stored).equivocatingMessageIds.has(conflictId);
  }, 'bridge paginated conflict discovery');

  expect(pagesServed).toBeGreaterThanOrEqual(2);
  const conflicted = bridge.messages().find(m => m.packet.body.id === conflictId) as Stored | undefined;
  expect(conflicted?.packet.body.text).toBe('promise B');
  expect(conflicted?.conflict?.body.text).toBe('promise A');
}, 30_000);
