import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RTCPeerConnection } from 'werift';
import { base64, deviceId, encode, type RoomStatus } from '../../src/browser/protocol';
import type { RelayClient, RelayClientOptions } from '../../src/browser/relay-client';
import {
  exportRawPublicKey, generateEncKeyPair, hashRosterBody, signEncBinding, signRoster,
  type RosterBody, type RosterEntry, type SignFn, type SignedRoster,
} from '../../src/browser/relay-crypto';
import { signDelegatedEntry, signDeviceCapability, verifyRoster } from '../../src/browser/roster-crypto';
import { BrowserAgent, LOCAL_REMOVALS_FILE, RELINK_FILE, buildNextHostRoster, RemovalsUnreadable, readLocalRemovals, recordLocalRemoval, relayListenOnce, relaySendOnce, runBridge } from '../browser-agent';
import { encryptRelayEnvelope } from '../../src/browser/relay-crypto';
import { TrustedDevices, exclusionsOf } from '../../src/browser/roster-trust';

/**
 * A host's own removals (recordLocalRemoval) and its trust (src/browser/roster-trust.ts TrustedDevices), round 6b: a
 * removal keeps out the devices it names, every device one of them certified, and every certified device of a member
 * removed whole, on the runner and on the one-shot paths, whether or not a roster naming the removal is signed. Whether
 * the runner hosts comes from the roster it verified. A removals record that cannot be read holds the runner.
 */

const origin = 'http://127.0.0.1:1';
const dirs: string[] = [];
const stops: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), 'mr-bridge-trust-')); dirs.push(dir); return dir; };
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
/** A device whose id sorts after `self`, so the bridge is the one to offer it a connection. */
async function deviceAbove(self: string, memberId: string, role: 'human' | 'agent' = 'human', operatorId?: string): Promise<Dev> {
  for (;;) { const d = await makeDevice(memberId, role, operatorId); if (d.id > self) return d; }
}
async function entryOf(roomId: string, dev: Dev): Promise<RosterEntry> {
  return {
    id: dev.id, sign: dev.signPub, enc: dev.encPub, encVersion: 1,
    encSig: await signEncBinding(dev.sign, { room: roomId, deviceId: dev.id, enc: dev.encPub, encVersion: 1 }),
    cap: await signDeviceCapability(dev.sign, { room: roomId, deviceId: dev.id, enc: dev.encPub, encVersion: 1, at: 1 }),
    memberId: dev.memberId, role: dev.role, ...(dev.operatorId ? { operatorId: dev.operatorId } : {}),
  };
}
async function agentEntry(agent: BrowserAgent, memberId: string, role: 'human' | 'agent'): Promise<RosterEntry> {
  const identity = await agent.ensureIdentity();
  return { id: identity.id, sign: identity.publicKey, ...await agent.encBinding(), memberId, role };
}
async function rosterOf(roomId: string, host: { id: string; sign: SignFn }, entries: RosterEntry[], version = 1, previous?: SignedRoster): Promise<SignedRoster> {
  return signRoster({
    v: 1, room: roomId, version, prev: previous ? await hashRosterBody(previous.body) : '', at: Date.now() + version, host: host.id,
    devices: [...entries].sort((a, b) => a.id.localeCompare(b.id)), removed: [],
  }, host.sign);
}
const listed = (dev: { id: string; signPub: string; memberId: string }, session?: string) =>
  ({ id: dev.id, memberId: dev.memberId, publicKey: dev.signPub, label: 'device', admittedAt: 1, ...(session ? { session } : {}) });

/** Of a few fresh agents, the one whose id sorts lowest: devices drawn above it come quickly. */
async function lowestAgent(roomId: string, person: boolean): Promise<BrowserAgent> {
  const made: { agent: BrowserAgent; id: string }[] = [];
  for (let i = 0; i < 4; i++) {
    const home = tempDir();
    const agent = new BrowserAgent(home, origin, roomId, person ? { person: { identityFile: join(home, 'identity.json') } } : {});
    made.push({ agent, id: (await agent.ensureIdentity()).id });
  }
  made.sort((a, b) => a.id.localeCompare(b.id));
  const agent = made[0]!.agent;
  mkdirSync(join(agent.dir, 'outbox'), { recursive: true });
  writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin, roomId }));
  return agent;
}

/** A connection that never connects: the bridge offers on it, and every packet then goes over the relay. */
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

/** A relay that is always connected and records what the bridge hands it. */
function fakeRelay(sealed?: string) {
  const enqueued: { kind: string; recipients: string[] }[] = [];
  const relay = {
    isConnected: () => true, statusLive: false, currentFileInFlightBytes: 0, pendingPrimaryCount: 0, abandonedCursors: 0, lastHeardAt: 0,
    queueStats: () => ({}), start() {}, stop() {}, reconnect() {}, watchStatus() {}, ackStatus() {}, ackCursor() {},
    getSealedState: async () => ({ state: sealed }), putSealedState: async () => ({}), drainOnce: async () => ({ frames: [] }), ackCursors: async () => {},
    enqueuePacket(packet: { kind?: unknown; body?: { kind?: unknown } }, opts: { recipients: { id: string }[] }) {
      enqueued.push({ kind: String(packet?.kind ?? packet?.body?.kind), recipients: opts.recipients.map(r => r.id) });
      return crypto.randomUUID();
    },
  };
  return { relay: relay as unknown as RelayClient, enqueued };
}

/** Runs `agent`'s bridge against a room service answering `status()`, recording the peers it signals. */
function startBridge(agent: BrowserAgent, status: () => RoomStatus, options: Parameters<typeof runBridge>[2] = {}, service: { chain?: (since: number) => unknown; publish?: (roster: SignedRoster) => unknown } = {}) {
  const signals: string[] = [], logs: string[] = [], published: SignedRoster[] = [], chainAsks: number[] = [];
  let polls = 0;
  (agent as unknown as { command: (action: string, payload?: any) => Promise<unknown> }).command = async (action, payload) => {
    if (action === 'status') { polls++; return status(); }
    if (action === 'signal') signals.push(payload.to);
    // As the room service answers a roster it took: with that roster.
    if (action === 'roster-publish') { published.push(payload.roster); return service.publish ? service.publish(payload.roster) : { roster: payload.roster }; }
    if (action === 'roster-chain') {
      chainAsks.push(payload.since);
      if (!service.chain) throw new Error('Not found');
      return service.chain(payload.since);
    }
    return {};
  };
  const abort = new AbortController();
  const loop = runBridge(agent, line => logs.push(line), {
    signal: abort.signal, pause: () => Bun.sleep(15), idlePollEvery: 1, gatherMs: 0, gatherDeadlineMs: 50, createPeerConnection: () => stubPc(), ...options,
  }).catch(error => error);
  stops.push(async () => { abort.abort(); await loop; });
  return { signals, logs, published, chainAsks, polls: () => polls };
}

/** A person bridge hosting a room of a guest member, whose device certified a phone; the service names the guest owner. */
async function guestRoom(options: { ownerIsGuest?: boolean } = {}) {
  const roomId = crypto.randomUUID(), deskMember = crypto.randomUUID(), guestMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, true);
  const self = await bridge.ensureIdentity();
  const guest = await deviceAbove(self.id, guestMember), phone = await deviceAbove(self.id, guestMember), later = await deviceAbove(self.id, guestMember);
  // The desk member's own laptop: someone the room's messages still go to after the removal.
  const laptop = await deviceAbove(self.id, deskMember);
  const deskEntry = await agentEntry(bridge, deskMember, 'human'), guestEntry = await entryOf(roomId, guest), laptopEntry = await entryOf(roomId, laptop);
  const v1 = await signRoster({ v: 1, room: roomId, version: 1, prev: '', at: Date.now(), host: self.id,
    devices: [deskEntry, guestEntry, laptopEntry].sort((a, b) => a.id.localeCompare(b.id)), removed: [] }, v => bridge.sign(v));
  bridge.recordVerifiedRoster(v1, self.id);
  // A certificate by the guest's device, against the roster the bridge holds (`against`, its first by default).
  const certified = async (d: Dev, against: SignedRoster = v1) => {
    const e = await entryOf(roomId, d);
    return { ...e, cert: await signDelegatedEntry(guest.sign, roomId, e, guest.id, { version: against.body.version, hash: await hashRosterBody(against.body) }) };
  };
  const delegations: RosterEntry[] = [await certified(phone)];
  const record = (e: RosterEntry) => ({ ...listed({ id: e.id, signPub: e.sign, memberId: e.memberId }, `s-${e.id.slice(0, 4)}`), enc: e.enc, encVersion: e.encVersion, encSig: e.encSig, ...(e.cap ? { cap: e.cap } : {}) });
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: deskMember,
    // The service's word on who owns the room: here another member's, which never decides whether this bridge hosts.
    ownerId: options.ownerIsGuest === false ? deskMember : guestMember,
    relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
    members: [{ id: deskMember, name: 'Desk', role: 'human' }, { id: guestMember, name: 'Guest', role: 'human' }],
    devices: [record(deskEntry), record(guestEntry), record(laptopEntry), ...delegations.map(record)], roster: v1, delegations,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const say = (text: string) => { const id = crypto.randomUUID(); writeFileSync(join(bridge.dir, 'outbox', `${Date.now()}-${id}.json`), JSON.stringify({ id, text })); };
  return { roomId, bridge, self, guest, phone, later, laptop, guestMember, deskMember, v1, delegations, certified, status, say };
}

test('PoC r6b A1 inverted: a host bridge\'s removal of a member keeps out the devices that member\'s device certified, before and after it, and the bridge signs the removal whatever owner the service names', async () => {
  const room = await guestRoom();
  const { relay, enqueued } = fakeRelay();
  (room.bridge as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => relay;
  const run = startBridge(room.bridge, room.status);
  room.say('before');
  await until(() => enqueued.some(e => e.kind === 'message'), 'the first message');
  expect(enqueued.find(e => e.kind === 'message')!.recipients).toEqual(expect.arrayContaining([room.guest.id, room.phone.id]));
  // As the local API records it: resolved from the roster the bridge holds (by now its own, listing the phone too).
  const held = room.bridge.rosterHistory().at(-1)!;
  recordLocalRemoval(room.bridge.dir, room.self.id, { memberId: room.guestMember }, held);
  expect(JSON.parse(readFileSync(join(room.bridge.dir, LOCAL_REMOVALS_FILE), 'utf8')).every((r: { member?: string }) => r.member === room.guestMember)).toBe(true);
  // After the removal, the removed member's device certifies another device.
  room.delegations.push(await room.certified(room.later, held));
  const at = run.polls();
  await until(() => run.polls() >= at + 5, 'more passes');
  const sent = enqueued.length;
  room.say('after the removal');
  await until(() => enqueued.slice(sent).some(e => e.kind === 'message'), 'the second message');
  const after = enqueued.slice(sent).find(e => e.kind === 'message')!.recipients;
  expect(after).not.toContain(room.guest.id);
  expect(after).not.toContain(room.phone.id);
  expect(after).not.toContain(room.later.id);
  expect(after).toContain(room.laptop.id);
  // Whether it hosts comes from its roster, not the service's ownerId: it signs the roster that names the removal.
  await until(() => run.published.some(r => r.body.removed.some(x => x.id === room.guest.id)), 'a roster naming the removal');
  const signed = run.published.find(r => r.body.removed.some(x => x.id === room.guest.id))!;
  expect(signed.body.devices.map(d => d.id)).not.toEqual(expect.arrayContaining([room.guest.id]));
  expect(signed.body.devices.some(d => d.id === room.phone.id || d.id === room.later.id)).toBe(false);
}, 60_000);

test('r6b A1 (one-shot): a one-shot send from the hosting person device addresses neither a removed device nor any device it certified or certified for its member', async () => {
  const room = await guestRoom();
  (room.bridge as unknown as { command: (action: string) => Promise<unknown> }).command = async action => action === 'status' ? room.status() : {};
  const send = async () => {
    const sentTo: string[] = [];
    (room.bridge as unknown as { createRelayClient: (o: RelayClientOptions) => Promise<unknown> }).createRelayClient = async o => ({
      getSealedState: async () => ({}), putSealedState: async () => {}, drainOnce: async () => ({ frames: [] }), start() {}, stop() {}, ackCursor() {},
      enqueuePacket(_packet: unknown, opts: { recipients: { id: string }[] }) {
        // As the relay client asks while the frame leaves (mayReceive), then accepts it.
        sentTo.push(...opts.recipients.map(r => r.id).filter(id => o.mayReceive?.(id) ?? true));
        queueMicrotask(() => (o.onAccepted as (() => void) | undefined)?.());
        return 'x';
      },
    });
    await relaySendOnce(room.bridge, { text: 'hello', requestId: crypto.randomUUID(), waitReceiptMs: 0 });
    return sentTo;
  };
  expect(await send()).toEqual(expect.arrayContaining([room.guest.id, room.phone.id]));
  recordLocalRemoval(room.bridge.dir, room.self.id, { memberId: room.guestMember }, room.v1);
  room.delegations.push(await room.certified(room.later));
  const to = await send();
  expect(to).toContain(room.laptop.id);
  expect(to).not.toContain(room.guest.id);
  expect(to).not.toContain(room.phone.id);
  expect(to).not.toContain(room.later.id);
}, 60_000);

test('r6b A1 (trust): certified devices are out when their certifier is removed, or when their member, or their operator, is removed whole; roster devices only by their own id', async () => {
  const roomId = crypto.randomUUID(), hostM = crypto.randomUUID(), guestM = crypto.randomUUID(), botM = crypto.randomUUID(), otherM = crypto.randomUUID();
  const host = await makeDevice(hostM), guest = await makeDevice(guestM), other = await makeDevice(otherM);
  const roster = await rosterOf(roomId, host, [await entryOf(roomId, host), await entryOf(roomId, guest), await entryOf(roomId, other)]);
  const base = { version: 1, hash: await hashRosterBody(roster.body) };
  const cert = async (d: Dev, by: Dev) => { const e = await entryOf(roomId, d); return { ...e, cert: await signDelegatedEntry(by.sign, roomId, e, by.id, base) }; };
  const phone = await cert(await makeDevice(guestM), guest), bot = await cert(await makeDevice(botM, 'agent', guestM), guest);
  const hostCertified = await cert(await makeDevice(guestM), host), friend = await cert(await makeDevice(otherM), other);
  const delegated = [phone, bot, hostCertified, friend];
  const all = new TrustedDevices(roster, delegated, true);
  expect(all.entries.length).toBe(7);
  // The guest's device removed (a device removal): it, and what it certified, are out; a certificate by the host for the
  // guest's member stays (the member was not removed).
  const byDevice = new TrustedDevices(roster, delegated, true, exclusionsOf([{ id: guest.id, at: 1 }], host.id));
  expect(byDevice.has(guest.id)).toBe(false);
  expect(byDevice.has(phone.id)).toBe(false);
  expect(byDevice.has(bot.id)).toBe(false);
  expect(byDevice.has(hostCertified.id)).toBe(true);
  expect(byDevice.has(friend.id)).toBe(true);
  // The guest member removed whole: every certified device of it, or of an agent it operates, whoever certified it.
  const byMember = new TrustedDevices(roster, delegated, true, exclusionsOf([{ id: guest.id, at: 1, member: guestM }], host.id));
  expect(byMember.has(hostCertified.id)).toBe(false);
  expect(byMember.has(bot.id)).toBe(false);
  expect(byMember.has(friend.id)).toBe(true);
  expect(byMember.has(other.id)).toBe(true);
  expect(byMember.has(host.id)).toBe(true);
}, 30_000);

test('r6b removals.json: written whole; a record that cannot be parsed stops the runner addressing anyone and signing, says so, and a one-shot send refuses', async () => {
  const room = await guestRoom({ ownerIsGuest: false });
  recordLocalRemoval(room.bridge.dir, room.self.id, { deviceId: room.phone.id }, room.v1);
  expect(readLocalRemovals(room.bridge.dir).map(r => r.id)).toEqual([room.phone.id]);
  writeFileSync(join(room.bridge.dir, LOCAL_REMOVALS_FILE), '[{"id":');
  expect(() => readLocalRemovals(room.bridge.dir)).toThrow(RemovalsUnreadable);
  // Recording another removal over it is refused too: the removals it held are not dropped by an overwrite.
  expect(() => recordLocalRemoval(room.bridge.dir, room.self.id, { deviceId: room.later.id }, room.v1)).toThrow(RemovalsUnreadable);
  expect(readFileSync(join(room.bridge.dir, LOCAL_REMOVALS_FILE), 'utf8')).toBe('[{"id":');
  (room.bridge as unknown as { command: (action: string) => Promise<unknown> }).command = async action => action === 'status' ? room.status() : {};
  (room.bridge as unknown as { createRelayClient: (o: RelayClientOptions) => Promise<unknown> }).createRelayClient = async o => ({
    getSealedState: async () => ({}), putSealedState: async () => {}, drainOnce: async () => ({ frames: [] }), start() {}, stop() {}, ackCursor() {},
    enqueuePacket() { queueMicrotask(() => (o.onAccepted as (() => void) | undefined)?.()); return 'x'; },
  });
  await expect(relaySendOnce(room.bridge, { text: 'hello', requestId: crypto.randomUUID(), waitReceiptMs: 0 })).rejects.toMatchObject({ code: 'REMOVALS_UNREADABLE' });
  const { relay, enqueued } = fakeRelay();
  (room.bridge as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => relay;
  const run = startBridge(room.bridge, room.status);
  room.say('held');
  await until(() => run.logs.some(l => l.includes(`${LOCAL_REMOVALS_FILE}, the removals its host recorded, cannot be read`)), 'the runner says why');
  const at = run.polls();
  await until(() => run.polls() >= at + 5, 'more passes');
  expect(enqueued.filter(e => e.kind === 'message')).toEqual([]);
  expect(run.published).toEqual([]);
  // Restored: it sends again, and the phone stays out.
  writeFileSync(join(room.bridge.dir, LOCAL_REMOVALS_FILE), JSON.stringify([{ id: room.phone.id, at: Date.now() }]));
  await until(() => enqueued.some(e => e.kind === 'message'), 'the message sent');
  expect(enqueued.find(e => e.kind === 'message')!.recipients).not.toContain(room.phone.id);
  expect(existsSync(join(room.bridge.dir, LOCAL_REMOVALS_FILE))).toBe(true);
}, 60_000);

// Round 7: the runner's relay client holds while removals.json cannot be read (held), not only narrows (mayReceive).
test('removals.json unreadable: the runner\u2019s relay client is held, so frames already queued wait, and released once it reads again', async () => {
  const room = await guestRoom({ ownerIsGuest: false });
  let given: RelayClientOptions | undefined;
  const { relay } = fakeRelay();
  (room.bridge as unknown as { createRelayClient: (o: RelayClientOptions) => Promise<RelayClient> }).createRelayClient = async o => { given = o; return relay; };
  startBridge(room.bridge, room.status);
  await until(() => !!given, 'the relay client');
  expect(given!.held?.()).toBe(false);
  writeFileSync(join(room.bridge.dir, LOCAL_REMOVALS_FILE), '[{"id":');
  await Bun.sleep(5);
  expect(given!.held?.()).toBe(true);
  // The device itself would still pass mayReceive: the hold, not trust, is what keeps queued frames in.
  expect(given!.mayReceive?.(room.laptop.id)).toBe(true);
  writeFileSync(join(room.bridge.dir, LOCAL_REMOVALS_FILE), JSON.stringify([]));
  await Bun.sleep(5);
  expect(given!.held?.()).toBe(false);
}, 60_000);

/**
 * A one-shot send through the device's real relay client over a test relay (test-relay-socket.ts): the first dispatch is
 * left unanswered, `between` runs, then the socket drops and the client sends the frame again, judging its recipients
 * as it leaves (R8-8: a real retry, not a call to mayReceive). The recipients of the first frame, and of the retry.
 */
async function sendThroughRealRetry(bot: BrowserAgent, between: () => void): Promise<{ first: string[]; retry: string[] }> {
  const { testRelay } = await import('../../src/browser/test-relay-socket');
  const relay = testRelay();
  relay.accepting = false;
  const fetch = async (input: string | URL | Request) => {
    const path = String(input);
    if (path.endsWith('/state')) return Response.json({ state: null, updatedAt: null });
    if (path.endsWith('/poll')) return Response.json({ frames: [] });
    return Response.json({ session: 's' });
  };
  const sending = relaySendOnce(bot, { text: 'hello', requestId: crypto.randomUUID(), waitReceiptMs: 0,
    relayOptions: { WebSocket: relay.WebSocket, fetch, wssUpgradeTimeoutMs: 60_000, reconnectBaseMs: 5, reconnectMaxMs: 20, heartbeatIntervalMs: 60_000 } });
  await until(() => relay.frames.length === 1, 'the first dispatch');
  between();
  relay.accepting = true;
  relay.drop();
  await sending;
  expect(relay.frames.length).toBe(2);
  return { first: relay.since(0)[0]!.to, retry: relay.since(1)[0]!.to };
}

// Round 7: every one-shot path judges recipients from the verified view as it is when a frame leaves (oneShotMayReceive).
test('one-shot listen: receipts go only to devices of the verified view at dispatch: nobody before it is verified, never a delegation that does not verify, and not a device removed meanwhile', async () => {
  const room = await guestRoom();
  // A delegation the service lists whose certificate was not made by a device of the roster: never trusted.
  const stranger = await makeDevice(room.guestMember), forged = await deviceAbove(room.self.id, room.guestMember);
  const forgedEntry = await entryOf(room.roomId, forged);
  room.delegations.push({ ...forgedEntry, cert: await signDelegatedEntry(stranger.sign, room.roomId, forgedEntry, stranger.id, { version: 1, hash: await hashRosterBody(room.v1.body) }) });
  (room.bridge as unknown as { command: (action: string) => Promise<unknown> }).command = async action => action === 'status' ? room.status() : {};
  let given: RelayClientOptions | undefined;
  const early: boolean[] = [];
  (room.bridge as unknown as { createRelayClient: (o: RelayClientOptions) => Promise<unknown> }).createRelayClient = async o => {
    given = o;
    return {
      // Asked before the roster is verified: nobody yet.
      getSealedState: async () => { early.push(!!o.mayReceive?.(room.guest.id), !!o.mayReceive?.(room.laptop.id)); return {}; },
      putSealedState: async () => {}, drainOnce: async () => ({ frames: [], cursor: 0 }), sendOnce: async () => ({ accepted: [], rejected: [] }),
      ackCursors: async () => {}, start() {}, stop() {}, ackCursor() {},
    };
  };
  await relayListenOnce(room.bridge, {});
  const may = (id: string) => !!given!.mayReceive?.(id);
  expect(early).toEqual([false, false]);
  expect(may(room.guest.id)).toBe(true);
  expect(may(room.phone.id)).toBe(true);
  expect(may(room.laptop.id)).toBe(true);
  expect(may(forged.id)).toBe(false);
  expect(may(stranger.id)).toBe(false);
  // The host removes the guest member while the receipts wait: they no longer go to it or to what it certified.
  recordLocalRemoval(room.bridge.dir, room.self.id, { memberId: room.guestMember }, room.v1);
  expect(may(room.guest.id)).toBe(false);
  expect(may(room.phone.id)).toBe(false);
  expect(may(room.laptop.id)).toBe(true);
  // A removals record that cannot be read: nobody.
  writeFileSync(join(room.bridge.dir, LOCAL_REMOVALS_FILE), '[{"id":');
  expect(may(room.laptop.id)).toBe(false);
}, 60_000);

test('one-shot send on a device that does not host: a retry after this device kept a newer verified roster that removed a recipient does not address it', async () => {
  const roomId = crypto.randomUUID(), hostM = crypto.randomUUID(), botM = crypto.randomUUID(), rM = crypto.randomUUID();
  const host = await makeDevice(hostM), r = await makeDevice(rM), stay = await makeDevice(hostM);
  const home = tempDir();
  const bot = new BrowserAgent(home, origin, roomId, {});
  const self = await bot.ensureIdentity();
  mkdirSync(join(bot.dir, 'outbox'), { recursive: true });
  writeFileSync(join(bot.dir, 'room.json'), JSON.stringify({ origin, roomId }));
  const botEntry = await agentEntry(bot, botM, 'agent');
  const hostEntry = await entryOf(roomId, host), rEntry = await entryOf(roomId, r), stayEntry = await entryOf(roomId, stay);
  const v1 = await rosterOf(roomId, host, [hostEntry, { ...botEntry, operatorId: hostM }, rEntry, stayEntry]);
  const v2 = await signRoster({ v: 1, room: roomId, version: 2, prev: await hashRosterBody(v1.body), at: Date.now() + 5, host: host.id,
    devices: [hostEntry, { ...botEntry, operatorId: hostM }, stayEntry].sort((a, b) => a.id.localeCompare(b.id)),
    removed: [{ id: r.id, memberId: rM, at: Date.now(), revoked: true }] } as RosterBody, host.sign);
  bot.recordVerifiedRoster(v1, host.id);
  const record = (e: RosterEntry) => ({ ...listed({ id: e.id, signPub: e.sign, memberId: e.memberId }, `s-${e.id.slice(0, 4)}`), enc: e.enc, encVersion: e.encVersion, encSig: e.encSig });
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: botM, ownerId: hostM, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
    members: [{ id: hostM, name: 'Host', role: 'human' }, { id: botM, name: 'Bot', role: 'agent', operatorId: hostM }, { id: rM, name: 'R', role: 'human' }],
    devices: [record({ ...botEntry, operatorId: hostM }), record(hostEntry), record(rEntry), record(stayEntry)], roster: v1,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  (bot as unknown as { command: (action: string) => Promise<unknown> }).command = async action => action === 'status' ? status() : {};
  // The first dispatch goes unanswered; then another process of this device verifies and keeps v2, which removed R,
  // before the relay client's retry.
  const { first, retry } = await sendThroughRealRetry(bot, () => bot.recordVerifiedRoster(v2, host.id));
  expect(first).toEqual(expect.arrayContaining([r.id, stay.id, host.id]));
  expect(retry).toEqual(expect.arrayContaining([stay.id, host.id]));
  expect(retry).not.toContain(r.id);
  // Kept rosters that cannot be read when a frame leaves might hold a newer one that removed anyone: nobody is addressed
  // (read strictly, never as holding none).
  const { oneShotMayReceive } = await import('../browser-agent');
  const view = { roster: v2, trust: new TrustedDevices(v2) };
  expect(oneShotMayReceive(bot, view, self.id)(stay.id)).toBe(true);
  writeFileSync(join(bot.dir, 'roster-history.json'), '{not json');
  expect(oneShotMayReceive(bot, view, self.id)(stay.id)).toBe(false);
  expect(oneShotMayReceive(bot, view, self.id)(host.id)).toBe(false);
}, 60_000);

test('round 8: a one-shot retry on a device that does not host counts a delegated recipient only under the roster its certificate was made for, not because its signer is still listed', async () => {
  const roomId = crypto.randomUUID(), hostM = crypto.randomUUID(), botM = crypto.randomUUID();
  const host = await makeDevice(hostM), stay = await makeDevice(hostM), phone = await makeDevice(hostM);
  const home = tempDir();
  const bot = new BrowserAgent(home, origin, roomId, {});
  const self = await bot.ensureIdentity();
  mkdirSync(join(bot.dir, 'outbox'), { recursive: true });
  writeFileSync(join(bot.dir, 'room.json'), JSON.stringify({ origin, roomId }));
  const botEntry = { ...await agentEntry(bot, botM, 'agent'), operatorId: hostM };
  const hostEntry = await entryOf(roomId, host), stayEntry = await entryOf(roomId, stay), phoneEntry = await entryOf(roomId, phone);
  const v1 = await rosterOf(roomId, host, [hostEntry, botEntry, stayEntry]);
  // The host's next roster: the same devices, the certifier (stay) still listed, the phone still not.
  const v2 = await signRoster({ v: 1, room: roomId, version: 2, prev: await hashRosterBody(v1.body), at: Date.now() + 5, host: host.id,
    devices: [hostEntry, botEntry, stayEntry].sort((a, b) => a.id.localeCompare(b.id)), removed: [] } as RosterBody, host.sign);
  // The phone, certified by another device of the host's member against v1.
  const delegated = { ...phoneEntry, cert: await signDelegatedEntry(stay.sign, roomId, phoneEntry, stay.id, { version: 1, hash: await hashRosterBody(v1.body) }) };
  bot.recordVerifiedRoster(v1, host.id);
  const record = (e: RosterEntry) => ({ ...listed({ id: e.id, signPub: e.sign, memberId: e.memberId }, `s-${e.id.slice(0, 4)}`), enc: e.enc, encVersion: e.encVersion, encSig: e.encSig });
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: botM, ownerId: hostM, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
    members: [{ id: hostM, name: 'Host', role: 'human' }, { id: botM, name: 'Bot', role: 'agent', operatorId: hostM }],
    devices: [record(botEntry), record(hostEntry), record(stayEntry), record(phoneEntry)], roster: v1, delegations: [delegated],
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  (bot as unknown as { command: (action: string) => Promise<unknown> }).command = async action => action === 'status' ? status() : {};
  // Another process of this device verifies and keeps v2 before the relay client's retry: the phone's certificate was
  // made for v1.
  const { first, retry } = await sendThroughRealRetry(bot, () => bot.recordVerifiedRoster(v2, host.id));
  expect(first).toEqual(expect.arrayContaining([phone.id, stay.id, host.id]));
  expect(retry).toEqual(expect.arrayContaining([stay.id, host.id]));
  expect(retry).not.toContain(phone.id);
}, 60_000);

// Round 7 (8): whether a removal was a revocation (the service's flag, or the one the host signed from it) never decides
// whether a removed device is listed again: only an admission of that key by this host since the removal does.
test('a host bridge lists a removed device again only on its own admission of that key since the removal, revoked or not, whatever the service reports', async () => {
  const { recordLocalAdmission, localAdmissionBinding } = await import('../browser-agent');
  for (const revoked of [true, false]) {
    const roomId = crypto.randomUUID(), host = await makeDevice(crypto.randomUUID()), guest = await makeDevice(crypto.randomUUID());
    const hostEntry = await entryOf(roomId, host), guestEntry = await entryOf(roomId, guest);
    const removedAt = Date.now() - 5_000;
    const r2 = await signRoster({ v: 1, room: roomId, version: 2, prev: 'a'.repeat(64), at: Date.now() - 5_000, host: host.id,
      devices: [hostEntry], removed: [{ id: guest.id, at: removedAt, revoked, memberId: guest.memberId, person: true }] } as RosterBody, host.sign);
    const record = (d: Dev, e: RosterEntry) => ({ id: d.id, publicKey: d.signPub, memberId: d.memberId, label: 'd', admittedAt: 1, enc: e.enc, encVersion: 1, encSig: e.encSig, cap: e.cap });
    const status = { roomId, members: [{ id: host.memberId, name: 'H', role: 'human' }, { id: guest.memberId, name: 'G', role: 'human' }],
      devices: [record(host, hostEntry), record(guest, guestEntry)],
      // The flag flipped by the service.
      formerDevices: [{ id: guest.id, memberId: guest.memberId, publicKey: guest.signPub, retiredAt: removedAt, ...(revoked ? {} : { revoked: true }) }] } as never;
    const dir = tempDir();
    const certified = (d: { id: string; publicKey: string; memberId: string }) => localAdmissionBinding(dir, d, status, r2) ?? false;
    const without = await buildNextHostRoster(status, host.id, r2, host.sign, Date.now(), 0, certified);
    expect(without?.body.devices.some(d => d.id === guest.id) ?? false).toBe(false);
    recordLocalAdmission(dir, { id: guest.id, publicKey: guest.signPub }, { bound: true, decided: true }, { memberId: guest.memberId, role: 'human' });
    const readmitted = await buildNextHostRoster(status, host.id, r2, host.sign, Date.now(), 0, certified);
    expect(readmitted?.body.devices.some(d => d.id === guest.id)).toBe(true);
  }
});

// Round 6b (inverted PoC B): a removal the host signs names the member the device stood under in its own roster.
test('a host signs the member and whether it was a person\u2019s into a new removal, from its own roster, and a malformed one does not verify', async () => {
  const roomId = crypto.randomUUID(), host = await makeDevice(crypto.randomUUID()), guest = await makeDevice(crypto.randomUUID());
  const r1 = await signRoster({ v: 1, room: roomId, version: 1, prev: '', at: Date.now(), host: host.id,
    devices: [await entryOf(roomId, host), await entryOf(roomId, guest)].sort((a, b) => a.id.localeCompare(b.id)), removed: [] }, host.sign);
  const hostEntry = await entryOf(roomId, host);
  const status = { roomId, devices: [{ id: host.id, publicKey: host.signPub, memberId: host.memberId, enc: host.encPub, encVersion: 1, encSig: hostEntry.encSig, cap: hostEntry.cap }],
    formerDevices: [{ id: guest.id, memberId: 'SERVICE-CHOICE', publicKey: guest.signPub }] } as never;
  const next = await buildNextHostRoster(status, host.id, r1, host.sign, Date.now() + 1000, 0, () => false, undefined, [], false, new Set([guest.id]));
  expect(next?.body.removed).toEqual([{ id: guest.id, at: expect.any(Number), revoked: false, cut: true, memberId: guest.memberId, person: true }]);
  expect((await verifyRoster(next!, { roomId, previous: r1, minVersion: 2 })).ok).toBe(true);
  const tampered = await signRoster({ ...next!.body, removed: [{ id: guest.id, at: 1, revoked: false, person: true }] } as RosterBody, host.sign);
  expect(await verifyRoster(tampered, { roomId, previous: r1, minVersion: 2 })).toMatchObject({ ok: false, reason: 'Malformed removed roster entry' });
});

// Round 9 (L1, and the receipt-only batch): a one-shot listen that a hold catches while it commits (the runner wrote the
// relink record meanwhile) fails with ROSTER_RELINK with the inbox not acknowledged and the listen cursor not moved, so
// the next listen, once the hold ends, returns what it took. The hold is read afresh before anything is committed, after
// the receipts (also when the batch has no receipt of its own to send), and once the acknowledgement is signed.
test('round 9: a one-shot listen caught by a hold while it commits leaves the inbox and its cursor as they were, receipts or none, and the next listen returns the message', async () => {
  for (const at of ['receipts', 'state', 'ack'] as const) {
    const room = await guestRoom();
    (room.bridge as unknown as { command: (action: string) => Promise<unknown> }).command = async action => action === 'status' ? room.status() : {};
    const botEntry = (await room.bridge.ensureIdentity(), { id: room.self.id, sign: room.self.publicKey, ...await room.bridge.encBinding(), memberId: room.deskMember, role: 'human' as const });
    const msgId = crypto.randomUUID();
    // 'receipts': a message, which this device answers with a receipt. Otherwise only an incoming delivery receipt,
    // which it answers with nothing: the hold starts as its state is stored, or as its acknowledgement is signed.
    const body = at === 'receipts'
      ? { kind: 'message', roomId: room.roomId, id: msgId, deviceId: room.guest.id, memberId: room.guestMember, text: 'please do X', at: Date.now(), visibility: 'members', seq: 1 }
      : { kind: 'receipt', roomId: room.roomId, id: msgId, deviceId: room.guest.id };
    const env = await encryptRelayEnvelope({ body, signature: await room.guest.sign(body) }, {
      room: room.roomId, from: room.guest.id, id: crypto.randomUUID(), seq: 1, rosterVersion: 1, lane: 'primary', recipients: [botEntry as never], sign: room.guest.sign,
    });
    let holding = true, acked = 0, sent = 0;
    const startHold = () => { if (holding) writeFileSync(join(room.bridge.dir, RELINK_FILE), JSON.stringify({ version: 1, offered: 9, host: room.self.id })); };
    (room.bridge as unknown as { createRelayClient: (o: RelayClientOptions) => Promise<unknown> }).createRelayClient = async o => ({
      getSealedState: async () => ({}),
      putSealedState: async () => { if (at === 'state') startHold(); },
      drainOnce: async () => ({ frames: [{ envelope: env, cursor: 1 }], cursor: 1 }),
      // As the real client: asked as the receipts leave.
      sendOnce: async (envs: { id: string }[]) => {
        if (at === 'receipts') startHold();
        if (o.held?.()) return { accepted: [], rejected: envs.map(e => ({ id: e.id, reason: 'withdrawn' })) };
        sent += envs.length;
        return { accepted: envs.map(e => e.id), rejected: [] };
      },
      // As the real client: `mayAck` asked once the request is signed.
      ackInboxCursor: async (_cursor: number, mayAck?: () => boolean) => {
        if (at === 'ack') startHold();
        if (mayAck && !mayAck()) throw new Error('not sent');
        acked++;
      },
      nextSeq: (() => { let n = 0; return () => ++n; })(), ackCursors: async () => {}, start() {}, stop() {}, ackCursor() {},
    });
    const first = await relayListenOnce(room.bridge, {}).then(() => undefined, (e: { code?: string }) => e.code);
    expect([at, first]).toEqual([at, 'ROSTER_RELINK']);
    expect([at, acked, sent]).toEqual([at, 0, 0]);
    expect(room.bridge.listenCursor()).toBeUndefined();
    // The hold ends; the inbox still holds the frame, as it was not acknowledged.
    rmSync(join(room.bridge.dir, RELINK_FILE), { force: true });
    holding = false;
    const second = await relayListenOnce(room.bridge, {}) as { messages?: { id: string }[] };
    expect(acked).toBe(1);
    if (at === 'receipts') {
      expect((second.messages ?? []).some(m => m.id === msgId)).toBe(true);
      expect(sent).toBe(1);
    }
    expect(room.bridge.listenCursor()).toBeDefined();
  }
}, 60_000);

/**
 * Round 10: a removal decision is applied once. A host bridge removes a device and admits it again; once a roster it
 * signed lists it, that admission ends the earlier removal, so a restart (or another settle pass) does not bring the
 * removal back. A removal decided after the admission still wins, and when both wait in the local records at a start,
 * the order the host decided them in orders them, not the dates its clock gave them.
 */
async function readmissionRoom(sameMember: boolean) {
  const { recordLocalAdmission } = await import('../browser-agent');
  const roomId = crypto.randomUUID(), deskMember = crypto.randomUUID(), guestMember = crypto.randomUUID(), newMember = crypto.randomUUID();
  const home = tempDir();
  const make = () => {
    const agent = new BrowserAgent(home, origin, roomId, { person: { identityFile: join(home, 'identity.json') } });
    mkdirSync(join(agent.dir, 'outbox'), { recursive: true });
    writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin, roomId }));
    return agent;
  };
  const bridge = make();
  const self = await bridge.ensureIdentity();
  const guest = await deviceAbove(self.id, guestMember);
  const deskEntry = await agentEntry(bridge, deskMember, 'human'), guestEntry = await entryOf(roomId, guest);
  const v1 = await signRoster({ v: 1, room: roomId, version: 1, prev: '', at: Date.now(), host: self.id,
    devices: [deskEntry, guestEntry].sort((a, b) => a.id.localeCompare(b.id)), removed: [] }, v => bridge.sign(v));
  bridge.recordVerifiedRoster(v1, self.id);
  const svc = { served: v1, guestListed: true, guestMember: guestMember as string };
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: deskMember, ownerId: deskMember,
    members: [{ id: deskMember, name: 'Desk', role: 'human' }, { id: svc.guestMember, name: 'Guest', role: 'human' }],
    devices: [
      // Capability statements shown (RosterEntry.cap), so a device listed again is listed, not kept waiting.
      { ...listed({ id: self.id, signPub: deskEntry.sign, memberId: deskMember }, 's-desk'), enc: deskEntry.enc, encVersion: deskEntry.encVersion, encSig: deskEntry.encSig, cap: deskEntry.cap },
      ...(svc.guestListed ? [{ ...listed({ id: guest.id, signPub: guest.signPub, memberId: svc.guestMember }, 's-guest'), enc: guestEntry.enc, encVersion: 1, encSig: guestEntry.encSig, cap: guestEntry.cap }] : []),
    ],
    roster: svc.served,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const service = { publish: (r: SignedRoster) => { svc.served = r; return { roster: r }; } };
  const admit = (at = Date.now()) => {
    if (!sameMember) svc.guestMember = newMember;
    svc.guestListed = true;
    recordLocalAdmission(bridge.dir, { id: guest.id, publicKey: guest.signPub }, { bound: true, decided: true }, sameMember ? { memberId: guestMember, role: 'human' } : { role: 'human' }, at);
  };
  const lists = (r: SignedRoster | undefined) => !!r?.body.devices.some(d => d.id === guest.id);
  const removes = (r: SignedRoster | undefined) => !!r?.body.removed.some(x => x.id === guest.id);
  return { bridge, make, self, guest, v1, svc, status, service, admit, lists, removes };
}

for (const sameMember of [true, false]) {
  test(`round 10 (bridge host): removed, admitted again${sameMember ? '' : ' as a new person'}, restarted: still listed, no roster removes it again, nothing turns the key`, async () => {
    const room = await readmissionRoom(sameMember);
    const { readLocalAdmissions } = await import('../browser-agent');
    const run = startBridge(room.bridge, room.status, {}, room.service);
    recordLocalRemoval(room.bridge.dir, room.self.id, { deviceId: room.guest.id }, room.v1);
    room.svc.guestListed = false;
    await until(() => room.removes(room.svc.served) && !room.lists(room.svc.served), 'a roster removing the device');
    await Bun.sleep(5);
    room.admit();
    await until(() => room.lists(room.svc.served), 'a roster listing it again');
    await until(() => readLocalAdmissions(room.bridge.dir).length === 0 && !readLocalRemovals(room.bridge.dir).some(r => r.id === room.guest.id), 'the admission taken up, ending the removal');
    const listedAt = room.svc.served.body.version;
    // Another settle pass, then a restart of the host on the same folder.
    const at = run.polls();
    await until(() => run.polls() >= at + 10, 'more passes');
    await stops.splice(0).reduce((p, stop) => p.then(() => stop()), Promise.resolve());
    const restarted = room.make();
    const run2 = startBridge(restarted, room.status, {}, room.service);
    await until(() => run2.polls() >= 20, 'passes after the restart');
    expect(room.lists(room.svc.served)).toBe(true);
    expect(room.removes(room.svc.served)).toBe(false);
    expect(run2.published.some(r => room.removes(r) || !room.lists(r))).toBe(false);
    expect(room.svc.served.body.version).toBe(listedAt);
    // With no removal in the roster, nothing is due for a key turn.
    const { keyRotationDue } = await import('../../src/browser/protocol');
    expect(keyRotationDue(room.svc.served.body.removed, [], { hasRotatedRevoked: () => false, hasTurnedForRemoval: () => false })).toEqual({ revoked: [], retired: [] });
  }, 60_000);
}

test('round 10 (bridge host): removed, admitted again, removed again, restarted: it stays removed, whatever the service lists', async () => {
  const room = await readmissionRoom(true);
  const run = startBridge(room.bridge, room.status, {}, room.service);
  recordLocalRemoval(room.bridge.dir, room.self.id, { deviceId: room.guest.id }, room.v1);
  await until(() => room.removes(room.svc.served), 'the first removal');
  await Bun.sleep(5);
  room.admit();
  await until(() => room.lists(room.svc.served), 'listed again');
  await until(() => !readLocalRemovals(room.bridge.dir).some(r => r.id === room.guest.id), 'the first removal ended');
  await Bun.sleep(5);
  recordLocalRemoval(room.bridge.dir, room.self.id, { deviceId: room.guest.id }, room.svc.served);
  await until(() => room.removes(room.svc.served) && !room.lists(room.svc.served), 'the second removal');
  void run;
  await stops.splice(0).reduce((p, stop) => p.then(() => stop()), Promise.resolve());
  const run2 = startBridge(room.make(), room.status, {}, room.service);
  await until(() => run2.polls() >= 20, 'passes after the restart');
  expect(room.lists(room.svc.served)).toBe(false);
  expect(run2.published.some(r => room.lists(r))).toBe(false);
}, 60_000);

for (const order of ['admitted after the removal', 'removed after the admission'] as const) {
  test(`round 10 (bridge host): a removal and an admission both waiting at a start, ${order}: the later decision holds`, async () => {
    const { recordLocalAdmission } = await import('../browser-agent');
    const room = await readmissionRoom(true);
    const t = Date.now() - 60_000;
    // Recorded in the order decided, each dated by a clock that disagrees with that order (set back before the second
    // decision): the order of the host's decisions holds, not the dates (round 10, r10-2a and r10-2b).
    if (order === 'admitted after the removal') {
      recordLocalRemoval(room.bridge.dir, room.self.id, { deviceId: room.guest.id }, room.v1, t + 1_000);
      recordLocalAdmission(room.bridge.dir, { id: room.guest.id, publicKey: room.guest.signPub }, { bound: true, decided: true }, { memberId: room.svc.guestMember, role: 'human' }, t);
    } else {
      recordLocalAdmission(room.bridge.dir, { id: room.guest.id, publicKey: room.guest.signPub }, { bound: true, decided: true }, { memberId: room.svc.guestMember, role: 'human' }, t + 1_000);
      recordLocalRemoval(room.bridge.dir, room.self.id, { deviceId: room.guest.id }, room.v1, t);
    }
    const run = startBridge(room.bridge, room.status, {}, room.service);
    await until(() => run.polls() >= 20, 'passes');
    if (order === 'admitted after the removal') {
      expect(room.lists(room.svc.served)).toBe(true);
      expect(run.published.some(r => room.removes(r))).toBe(false);
      await stops.splice(0).reduce((p, stop) => p.then(() => stop()), Promise.resolve());
      const run2 = startBridge(room.make(), room.status, {}, room.service);
      await until(() => run2.polls() >= 20, 'passes after a restart');
      expect(run2.published.some(r => room.removes(r))).toBe(false);
      expect(room.lists(room.svc.served)).toBe(true);
    } else {
      await until(() => room.removes(room.svc.served), 'a roster removing it');
      expect(room.lists(room.svc.served)).toBe(false);
    }
  }, 60_000);
}

// A removal no roster names yet (the room service refuses the host's rosters) is not undone by "Confirm their device":
// the page is told the device is removed, a confirmation of it is refused, and an admission recorded as a confirmation
// (not a decision) neither lists it nor ends the removal, live or after a restart. The way back is a decision: the
// device's new request admitted.
test('a removal no roster names yet: a confirmation by hand does not bring the device back, also after a restart; admitting its request does', async () => {
  const { recordLocalAdmission, readLocalAdmissions, pageTrust, localRemovalsFor } = await import('../browser-agent');
  const { TrustedDevices, exclusionsOf } = await import('../../src/browser/roster-trust');
  const room = await readmissionRoom(true);
  let refuse = true;
  const service = { publish: (r: SignedRoster) => { if (refuse) throw Object.assign(new Error('refused'), { status: 409 }); return room.service.publish(r); } };
  const run = startBridge(room.bridge, room.status, {}, service);
  recordLocalRemoval(room.bridge.dir, room.self.id, { deviceId: room.guest.id }, room.v1);
  const at0 = run.polls();
  await until(() => run.polls() >= at0 + 15, 'passes with rosters refused');
  expect(room.removes(room.svc.served)).toBe(false);
  // The page: removed, not waiting to be confirmed (server/local-api.ts refuses a confirmation of it).
  const told = pageTrust(room.status(), new TrustedDevices(room.svc.served, [], true, exclusionsOf(localRemovalsFor(room.bridge.dir, room.self.id), room.self.id)), room.self.id);
  expect(told?.removedDevices).toContain(room.guest.id);
  // A confirmation recorded anyway (as trust-confirm records one): no decision.
  await Bun.sleep(5);
  recordLocalAdmission(room.bridge.dir, { id: room.guest.id, publicKey: room.guest.signPub }, { bound: false, asHost: true }, { memberId: room.svc.guestMember, role: 'human' });
  refuse = false;
  // The removal reaches a roster once the service takes one: the confirmation does not stop it.
  await until(() => room.removes(room.svc.served), 'a roster removing the device');
  const at1 = run.polls();
  await until(() => run.polls() >= at1 + 20, 'passes');
  expect(room.lists(room.svc.served)).toBe(false);
  expect(readLocalRemovals(room.bridge.dir).some(r => r.id === room.guest.id)).toBe(true);
  await stops.splice(0).reduce((p, stop) => p.then(() => stop()), Promise.resolve());
  const run2 = startBridge(room.make(), room.status, {}, room.service);
  await until(() => run2.polls() >= 20, 'passes after a restart');
  expect(room.lists(room.svc.served)).toBe(false);
  expect(run2.published.some(r => room.lists(r))).toBe(false);
  // The honest way back: the device asks again and the host admits its request (a decision, after the removal).
  await Bun.sleep(5);
  recordLocalAdmission(room.bridge.dir, { id: room.guest.id, publicKey: room.guest.signPub }, { bound: false, asHost: true, decided: true }, { memberId: room.svc.guestMember, role: 'human' });
  await until(() => room.lists(room.svc.served), 'a roster listing it again');
  await until(() => readLocalAdmissions(room.bridge.dir).length === 0 && !readLocalRemovals(room.bridge.dir).some(r => r.id === room.guest.id), 'the admission taken up, ending the removal');
}, 60_000);
