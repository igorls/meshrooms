import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RTCPeerConnection } from 'werift';
import { base64, deviceId, encode, type RoomStatus } from '../../src/browser/protocol';
import type { RelayClient, RelayClientOptions } from '../../src/browser/relay-client';
import { testRelay, type TestRelay } from '../../src/browser/test-relay-socket';
import { attachmentRef } from '../../src/browser/files';
import {
  canonicalize, encryptRelayEnvelope, exportRawPublicKey, generateEncKeyPair, hashRosterBody, signEncBinding, signRoster,
  type RelayEnvelope, type RosterEntry, type SignFn, type SignedRoster,
} from '../../src/browser/relay-crypto';
import { nextMemberJoins } from '../../src/browser/roster-stamp';
import { withAdmission } from '../../src/browser/roster-publish';
import { DEVICE_SHARE, shareMembers } from '../../src/browser/roster-workspace';
import { taskBody } from '../../src/browser/board';
import { MAX_ROSTER_HISTORY } from '../../src/browser/audit-trail';
import { castVote, decisionOpHash, foldDecisions, openDecision, type DecisionBody, type VoteBody } from '../../src/browser/decisions';
import { rosterKnown, signDelegatedEntry, signDeviceCapability, verifyDelegatedRosterEntry, verifyRoster } from '../../src/browser/roster-crypto';
import { VfsRoomEngine } from '../../src/browser/vfs/engine';
import { MemoryVfsStore } from '../../src/browser/vfs/store';
import { BrowserAgent, admissionsPaused, buildNextHostRoster, FLOOR_LOST_NOTICE, HISTORY_WANTED_FILE, LOST_ANCHOR_NOTICE, ROSTER_CATCH_UP_RETRY_MS, ROSTER_REFRESH_MS, localAdmissionBinding, localRemovalsFor, recordLocalRemoval, recordRoomCreated, readLocalAdmissions, readLocalRemovals, recordLocalAdmission, recordLocalAgent, relayListenOnce, relaySendOnce, runBridge, settleLocalAdmissions, pageTrust, readRunnerTrust } from '../browser-agent';
import { ROSTER_STALE_MS, TrustedDevices } from '../../src/browser/roster-trust';
import { signCompanionAttestation } from '../../src/browser/companion-attest';
import { answerPeerHello, fakeSdp } from '../../src/browser/test-peer-hello';
import { signOperatorResponse } from '../../src/browser/operator-requests';

/**
 * The bridge's trust in a room (src/browser/roster-trust.ts): once it holds a verified host-signed roster, or a host pin
 * waiting for one, only the roster's devices and those certified against it get a peer, relay delivery or documents;
 * device records whose id is not their key's hash are dropped; and the newest roster it verified is its anchor across
 * restarts.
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
/** The member record a host carries with timed entries (src/browser/roster-trust.ts, nextMemberJoins). */
const joinsOf = (entries: RosterEntry[], previous?: SignedRoster) =>
  entries.length && entries.every(e => e.admittedAt !== undefined) ? { memberJoins: nextMemberJoins(previous, entries).memberJoins } : {};
async function rosterOf(roomId: string, host: { id: string; sign: SignFn }, entries: RosterEntry[], version = 1, previous?: SignedRoster): Promise<SignedRoster> {
  return signRoster({
    v: 1, room: roomId, version, prev: previous ? await hashRosterBody(previous.body) : '', at: Date.now() + version, host: host.id,
    devices: [...entries].sort((a, b) => a.id.localeCompare(b.id)), removed: [], ...joinsOf(entries, previous),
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

test('a device the service lists without the roster gets no peer, relay delivery or document key, a substituted key is dropped, and a certified device is served', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), alexMember = crypto.randomUUID(), ghostMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, true);
  const self = await bridge.ensureIdentity();
  const alex = await deviceAbove(self.id, alexMember);
  // Alex's second device, which Alex's first certified against the roster while the host's own device was busy.
  const alex2 = await deviceAbove(self.id, alexMember);
  const ghost = await deviceAbove(self.id, ghostMember);
  // In the roster, but the service lists its id under another key (the ghost's).
  const swapped = await deviceAbove(self.id, alexMember);

  const roster = await rosterOf(roomId, { id: self.id, sign: v => bridge.sign(v) },
    [await agentEntry(bridge, hostMember, 'human'), await entryOf(roomId, alex), await entryOf(roomId, swapped)]);
  const alex2Entry = await entryOf(roomId, alex2);
  const cert = { ...alex2Entry, cert: await signDelegatedEntry(alex.sign, roomId, alex2Entry, alex.id, { version: 1, hash: await hashRosterBody(roster.body) }) };

  const engine = await VfsRoomEngine.open({
    roomId, selfMemberId: hostMember, selfDeviceId: self.id, selfRole: 'human', selfEncPrivateKey: await bridge.encPrivateKey(),
    sign: v => bridge.sign(v), isHost: true, store: await new MemoryVfsStore().openRoom(roomId),
  });
  stops.push(() => engine.close());
  await engine.bootstrapEpoch1(roster);

  const { relay, enqueued } = fakeRelay();
  (bridge as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => relay;
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: hostMember, ownerId: hostMember, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: alexMember, name: 'Alex', role: 'human' }, { id: ghostMember, name: 'Ghost', role: 'human' }],
    devices: [
      { id: self.id, memberId: hostMember, publicKey: self.publicKey, label: 'host', admittedAt: 1, session: 's-self' },
      listed(alex, 's-alex'), listed(alex2, 's-alex2'), listed(ghost, 's-ghost'),
      { ...listed(swapped, 's-swapped'), publicKey: ghost.signPub },
    ],
    roster, delegations: [cert],
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const run = startBridge(bridge, status, { vfs: engine });

  const recipients = () => new Set(enqueued.flatMap(e => e.recipients));
  const grantsTo = (id: string) => enqueued.some(e => e.kind === 'vfs-key-grant' && e.recipients.includes(id));
  await until(() => run.signals.includes(alex.id) && run.signals.includes(alex2.id), 'offers to the roster and certified devices');
  // The roster's devices hold the key through the epoch's own wraps; the certified device is granted it.
  await until(() => grantsTo(alex2.id), 'a document key for the certified device');
  await until(() => enqueued.some(e => e.kind === 'vfs-have' && e.recipients.includes(alex.id)) && enqueued.some(e => e.kind === 'vfs-have' && e.recipients.includes(alex2.id)), 'document sync with both');
  const id = crypto.randomUUID();
  writeFileSync(join(bridge.dir, 'outbox', `${Date.now()}-${id}.json`), JSON.stringify({ id, text: 'hello room' }));
  await until(() => enqueued.some(e => e.kind === 'message' && e.recipients.includes(alex.id) && e.recipients.includes(alex2.id)), 'the message over the relay');
  const settled = run.polls();
  await until(() => run.polls() >= settled + 5, 'more passes');

  // The ghost is in the service's list only: no connection, nothing over the relay, no document key.
  expect(run.signals).not.toContain(ghost.id);
  expect(recipients().has(ghost.id)).toBe(false);
  expect(grantsTo(ghost.id)).toBe(false);
  // The device listed under a key that is not its own is dropped as a record, so it gets nothing either.
  expect(run.signals).not.toContain(swapped.id);
  expect(recipients().has(swapped.id)).toBe(false);
  expect(run.logs.filter(line => line.includes(`device ${swapped.id.slice(0, 8)}: its id is not the hash of its key`))).toHaveLength(1);
  // Diagnostics name devices by a short id, never by key.
  expect(run.logs.some(line => line.includes(ghost.signPub) || line.includes(swapped.signPub))).toBe(false);
}, 60_000);

test('a pinned bridge with no roster trusts nobody, a roster from another host is refused, and a roster that leaves it out says so', async () => {
  const roomId = crypto.randomUUID(), botMember = crypto.randomUUID(), hostMember = crypto.randomUUID(), alexMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, false);
  const self = await bridge.ensureIdentity();
  const host = await makeDevice(hostMember);
  const impostor = await makeDevice(hostMember);
  const alex = await deviceAbove(self.id, alexMember);
  const botEntry = await agentEntry(bridge, botMember, 'agent');

  const forged = await rosterOf(roomId, impostor, [await entryOf(roomId, impostor), await entryOf(roomId, alex), botEntry]);
  const withoutBot = await rosterOf(roomId, host, [await entryOf(roomId, host), await entryOf(roomId, alex)]);
  const withBot = await rosterOf(roomId, host, [...withoutBot.body.devices, botEntry], 2, withoutBot);
  let roster: SignedRoster | undefined;

  const engine = await VfsRoomEngine.open({
    roomId, selfMemberId: botMember, selfDeviceId: self.id, selfRole: 'agent', selfEncPrivateKey: await bridge.encPrivateKey(),
    sign: v => bridge.sign(v), isHost: false, store: await new MemoryVfsStore().openRoom(roomId),
  });
  stops.push(() => engine.close());
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: botMember, ownerId: hostMember,
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: alexMember, name: 'Alex', role: 'human' }, { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember }],
    devices: [
      { id: self.id, memberId: botMember, publicKey: self.publicKey, label: 'bot', admittedAt: 1, session: 's-self' },
      listed(host), listed(impostor), listed(alex, 's-alex'),
    ],
    ...(roster ? { roster } : {}),
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const run = startBridge(bridge, status, { vfs: engine, hostPin: host.id.slice(0, 32) });

  // Pinned, no roster yet: the service's list is not enough for a connection.
  await until(() => run.polls() >= 6, 'passes without a roster');
  expect(run.signals).toEqual([]);
  expect(engine.epochState).toBe('waiting-for-roster');

  // A roster signed by a device that is not the pinned host is refused, and trusts nobody.
  roster = forged;
  await until(() => run.logs.some(line => line.startsWith('roster rejected')), 'the refusal');
  const refusedAt = run.polls();
  await until(() => run.polls() >= refusedAt + 5, 'more passes');
  expect(run.signals).toEqual([]);

  // The pinned host's roster, which does not list the bridge: not its first roster (the service could keep serving an
  // old one), so it trusts nobody yet, and says so.
  roster = withoutBot;
  await until(() => run.logs.some(line => line.includes('does not list this bridge')), 'the unlisted roster refused');
  const unlistedAt = run.polls();
  await until(() => run.polls() >= unlistedAt + 5, 'more passes');
  expect(run.signals).toEqual([]);
  expect(engine.epochState).toBe('waiting-for-roster');
  // The host's next roster lists it: taken, and the bridge connects to Alex.
  roster = withBot;
  await until(() => run.signals.includes(alex.id), 'an offer to a roster device');
  await until(() => engine.epochState === 'waiting-for-host', 'the roster that lists the bridge');
}, 60_000);

test('after a restart the saved roster is the anchor: an older roster, a fork of it and a roster from another host are refused', async () => {
  const roomId = crypto.randomUUID(), botMember = crypto.randomUUID(), hostMember = crypto.randomUUID(), alexMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, false);
  const self = await bridge.ensureIdentity();
  const host = await makeDevice(hostMember);
  const impostor = await makeDevice(hostMember);
  const alex = await deviceAbove(self.id, alexMember);
  const ghost = await deviceAbove(self.id, alexMember);
  const botEntry = await agentEntry(bridge, botMember, 'agent');
  const v1 = await rosterOf(roomId, host, [await entryOf(roomId, host), botEntry, await entryOf(roomId, ghost)]);
  const v2 = await rosterOf(roomId, host, [await entryOf(roomId, host), botEntry, await entryOf(roomId, alex)], 2, v1);
  const fork = await rosterOf(roomId, host, [await entryOf(roomId, host), botEntry, await entryOf(roomId, alex), await entryOf(roomId, ghost)], 2, v1);
  const foreign = await rosterOf(roomId, impostor, [await entryOf(roomId, impostor), botEntry, await entryOf(roomId, ghost)], 3, v2);
  // What the bridge verified before it stopped.
  bridge.recordVerifiedRoster(v2);

  let roster = v1;
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: botMember, ownerId: hostMember,
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: alexMember, name: 'Alex', role: 'human' }, { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember }],
    devices: [
      { id: self.id, memberId: botMember, publicKey: self.publicKey, label: 'bot', admittedAt: 1, session: 's-self' },
      listed(host), listed(alex, 's-alex'), listed(ghost, 's-ghost'),
    ],
    roster,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const run = startBridge(bridge, status);

  await until(() => run.logs.some(line => line.includes('roster rejected: version 1 is older than the version 2')), 'the older roster refused');
  await until(() => run.signals.includes(alex.id), 'an offer to a device of the saved roster');
  roster = fork;
  await until(() => run.logs.some(line => line.includes('roster rejected: version 2 differs')), 'the fork refused');
  roster = foreign;
  await until(() => run.logs.filter(line => line.startsWith('roster rejected: ')).length >= 3, 'the roster from another host refused');
  const settled = run.polls();
  await until(() => run.polls() >= settled + 5, 'more passes');
  // The ghost is in each refused roster only.
  expect(run.signals).not.toContain(ghost.id);
}, 60_000);

/** v1 hosted by `host`; v2 hands the room to Alex, signed by `host` (the host before). */
async function handoffRosters(roomId: string, host: Dev, alex: Dev, bot: RosterEntry) {
  const entries = [await entryOf(roomId, host), await entryOf(roomId, alex), bot];
  const v1 = await rosterOf(roomId, host, entries);
  const v2 = await signRoster({
    v: 1, room: roomId, version: 2, prev: await hashRosterBody(v1.body), at: Date.now() + 2, host: alex.id,
    devices: [...entries].sort((a, b) => a.id.localeCompare(b.id)), removed: [], ...joinsOf(entries, v1),
  }, host.sign);
  return { v1, v2 };
}

test('a restart right after a host transfer keeps the verified handoff roster as the anchor, and refuses the roster before it', async () => {
  for (const pinned of [false, true]) {
    const roomId = crypto.randomUUID(), botMember = crypto.randomUUID(), hostMember = crypto.randomUUID(), alexMember = crypto.randomUUID();
    const bridge = await lowestAgent(roomId, false);
    const self = await bridge.ensureIdentity();
    const host = await makeDevice(hostMember);
    const alex = await deviceAbove(self.id, alexMember);
    const { v1, v2 } = await handoffRosters(roomId, host, alex, await agentEntry(bridge, botMember, 'agent'));
    // What the bridge verified before it stopped: v1, then the handoff v2 against it.
    bridge.recordVerifiedRoster(v1);
    bridge.recordVerifiedRoster(v2);
    let roster = v2;
    const status = (): RoomStatus => ({
      roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: botMember, ownerId: alexMember,
      members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: alexMember, name: 'Alex', role: 'human' }, { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember }],
      devices: [{ id: self.id, memberId: botMember, publicKey: self.publicKey, label: 'bot', admittedAt: 1, session: 's-self' }, listed(host), listed(alex, 's-alex')],
      roster,
      settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
    } as RoomStatus);
    const run = startBridge(bridge, status, pinned ? { hostPin: host.id.slice(0, 32) } : {});
    await until(() => run.signals.includes(alex.id), 'an offer to a device of the handoff roster');
    expect(run.logs.filter(line => line.includes('saved roster ignored') || line.startsWith('roster rejected'))).toEqual([]);
    roster = v1;
    await until(() => run.logs.some(line => line.includes('roster rejected: version 1 is older than the version 2')), 'the roster before the handoff refused');
    for (const stop of stops.splice(0)) await stop();
  }
}, 60_000);

test('a kept handoff roster without the roster before it is no anchor for a bridge, and the roster before it is still refused', async () => {
  const roomId = crypto.randomUUID(), botMember = crypto.randomUUID(), hostMember = crypto.randomUUID(), alexMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, false);
  const self = await bridge.ensureIdentity();
  const host = await makeDevice(hostMember);
  const alex = await deviceAbove(self.id, alexMember);
  const { v1, v2 } = await handoffRosters(roomId, host, alex, await agentEntry(bridge, botMember, 'agent'));
  bridge.recordVerifiedRoster(v2);
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: botMember, ownerId: alexMember,
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: alexMember, name: 'Alex', role: 'human' }, { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember }],
    devices: [{ id: self.id, memberId: botMember, publicKey: self.publicKey, label: 'bot', admittedAt: 1, session: 's-self' }, listed(host), listed(alex, 's-alex')],
    roster: v1,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const run = startBridge(bridge, status);
  await until(() => run.logs.some(line => line.includes('saved roster ignored')), 'the unverifiable handoff roster set aside');
  await until(() => run.logs.some(line => line.includes('roster rejected: version 1 is older than the version 2')), 'the roster before it refused');
}, 60_000);

test('a one-shot run right after a host transfer verifies the handoff roster against the roster before it', async () => {
  const roomId = crypto.randomUUID(), botMember = crypto.randomUUID(), hostMember = crypto.randomUUID(), alexMember = crypto.randomUUID();
  const host = await makeDevice(hostMember), alex = await makeDevice(alexMember);
  const home = tempDir();
  const agent = new BrowserAgent(home, origin, roomId);
  const self = await agent.ensureIdentity();
  const { v1, v2 } = await handoffRosters(roomId, host, alex, await agentEntry(agent, botMember, 'agent'));
  agent.recordVerifiedRoster(v1);
  (agent as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => fakeRelay().relay;
  const enc = await agent.encBinding();
  let roster = v2;
  (agent as unknown as { command: (action: string) => Promise<unknown> }).command = async action => action === 'status' ? {
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: botMember, ownerId: alexMember, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: alexMember, name: 'Alex', role: 'human' }, { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember }],
    devices: [{ id: self.id, memberId: botMember, publicKey: self.publicKey, label: 'bot', admittedAt: 1, ...enc }, listed(host), listed(alex)],
    roster,
  } : {};
  await relayListenOnce(agent);
  expect(agent.rosterHistory().at(-1)).toEqual(v2);
  // And then again, from the handoff roster it kept.
  await relayListenOnce(agent);
  roster = v1;
  await expect(relayListenOnce(agent)).rejects.toThrow(/older than the version 2/);
}, 30_000);

test('a one-shot run refuses an older roster or a fork of the one it verified last, from its saved roster or its sealed state', async () => {
  const roomId = crypto.randomUUID(), botMember = crypto.randomUUID(), hostMember = crypto.randomUUID();
  const host = await makeDevice(hostMember);
  const other = await makeDevice(hostMember);
  const oneShot = async (stateful: boolean) => {
    const home = tempDir();
    const agent = new BrowserAgent(home, origin, roomId);
    const self = await agent.ensureIdentity();
    const botEntry = await agentEntry(agent, botMember, 'agent');
    const v1 = await rosterOf(roomId, host, [await entryOf(roomId, host), botEntry]);
    const v2 = await rosterOf(roomId, host, [await entryOf(roomId, host), botEntry], 2, v1);
    const fork = await rosterOf(roomId, host, [await entryOf(roomId, host), botEntry, await entryOf(roomId, other)], 2, v1);
    let sealed: string | undefined;
    if (stateful) agent.recordVerifiedRoster(v2);
    else sealed = await agent.sealState({ v: 1, verifiedRosterVersion: 2, verifiedRosterHash: await hashRosterBody(v2.body), highestRosterVersion: 2, messages: [], taskOps: [], decisionOps: [], reactionOps: [], retractOps: [] });
    (agent as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => fakeRelay(sealed).relay;
    let roster = v1;
    const enc = await agent.encBinding();
    (agent as unknown as { command: (action: string) => Promise<unknown> }).command = async action => action === 'status' ? {
      roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: botMember, ownerId: hostMember, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
      members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember }],
      devices: [{ id: self.id, memberId: botMember, publicKey: self.publicKey, label: 'bot', admittedAt: 1, ...enc }, listed(host)],
      roster,
    } : {};
    await expect(relayListenOnce(agent)).rejects.toThrow(stateful ? /older than the version 2/ : /rollback/i);
    roster = fork;
    await expect(relayListenOnce(agent)).rejects.toThrow(/differs from the roster this agent holds/);
  };
  await oneShot(true);
  await oneShot(false);
}, 30_000);

test('a host bridge does not list a device its roster revoked when the service lists it again', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), guestMember = crypto.randomUUID();
  const host = await makeDevice(hostMember), guest = await makeDevice(guestMember);
  // Rosters of this release carry admission times (src/browser/roster-trust.ts, stampAdmissions).
  const hostEntry = { ...await entryOf(roomId, host), admittedAt: 1 }, guestEntry = { ...await entryOf(roomId, guest), admittedAt: 1 };
  const v1 = await rosterOf(roomId, host, [hostEntry, guestEntry]);
  const v2 = await signRoster({
    v: 1, room: roomId, version: 2, prev: await hashRosterBody(v1.body), at: Date.now(), host: host.id,
    devices: [hostEntry], removed: [{ id: guest.id, at: Date.now() - 1_000, revoked: true }], ...joinsOf([hostEntry], v1),
  }, host.sign);
  const record = (e: RosterEntry) => ({ ...listed({ id: e.id, signPub: e.sign, memberId: e.memberId }), enc: e.enc, encVersion: e.encVersion, encSig: e.encSig, ...(e.cap ? { cap: e.cap } : {}) });
  const status = {
    roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: host.id, memberId: hostMember, ownerId: hostMember,
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: guestMember, name: 'Guest', role: 'human' }],
    devices: [record(hostEntry), record(guestEntry)],
  } as unknown as RoomStatus;
  // The same devices as v2 once the revoked one is left out: nothing to publish.
  expect(await buildNextHostRoster(status, host.id, v2, host.sign)).toBeUndefined();
  // Refreshed anyway after a while: still without it, and still revoked.
  const refreshed = await buildNextHostRoster(status, host.id, v2, host.sign, Date.now(), 0);
  expect(refreshed!.body.devices.map(d => d.id)).toEqual([host.id]);
  expect(refreshed!.body.removed).toEqual([{ id: guest.id, at: v2.body.removed[0]!.at, revoked: true }]);
});

test('a host bridge lists no device its roster did not list unless a certificate it accepted does, not even in its first roster', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), guestMember = crypto.randomUUID();
  const host = await makeDevice(hostMember), guest = await makeDevice(guestMember), planted = await makeDevice(guestMember);
  // Rosters of this release carry admission times (src/browser/roster-trust.ts, stampAdmissions).
  const hostEntry = { ...await entryOf(roomId, host), admittedAt: 1 }, guestEntry = { ...await entryOf(roomId, guest), admittedAt: 1 }, plantedEntry = await entryOf(roomId, planted);
  const record = (e: RosterEntry) => ({ ...listed({ id: e.id, signPub: e.sign, memberId: e.memberId }), enc: e.enc, encVersion: e.encVersion, encSig: e.encSig, ...(e.cap ? { cap: e.cap } : {}) });
  const status = {
    roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: host.id, memberId: hostMember, ownerId: hostMember,
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: guestMember, name: 'Guest', role: 'human' }],
    devices: [record(hostEntry), record(guestEntry), record(plantedEntry)],
  } as unknown as RoomStatus;
  // No roster yet: the first one lists this bridge's own device and those it admitted itself, not the service's list.
  const first = await buildNextHostRoster(status, host.id, undefined, host.sign);
  expect(first!.body.devices.map(d => d.id)).toEqual([host.id]);
  const admitted = await buildNextHostRoster(status, host.id, undefined, host.sign, Date.now(), undefined, d => d.id === guest.id);
  expect(admitted!.body.devices.map(d => d.id).sort()).toEqual([host.id, guest.id].sort());
  // After a roster: a device the service adds is left out, unless a certificate this bridge accepted vouches for it.
  const v1 = await rosterOf(roomId, host, [hostEntry, guestEntry]);
  // Unchanged once the planted device is left out: nothing to publish until the refresh is due, and then still without it.
  expect(await buildNextHostRoster(status, host.id, v1, host.sign)).toBeUndefined();
  const refreshed = await buildNextHostRoster(status, host.id, v1, host.sign, Date.now() + 10, 0);
  expect(refreshed!.body.devices.map(d => d.id).sort()).toEqual([host.id, guest.id].sort());
  const certified = await buildNextHostRoster(status, host.id, v1, host.sign, Date.now() + 10, 0, d => d.id === planted.id);
  expect(certified!.body.devices.map(d => d.id).sort()).toEqual([host.id, guest.id, planted.id].sort());
});

test('a bridge signs no roster as host on the service\'s word, and a roster it signed anyway is refused by every anchored or pinned device', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), deskMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, true);
  const self = await bridge.ensureIdentity();
  const host = await makeDevice(hostMember);
  const deskEntry = await agentEntry(bridge, deskMember, 'human');
  const v1 = await rosterOf(roomId, host, [await entryOf(roomId, host), deskEntry]);
  const deskRecord = { ...listed({ id: self.id, signPub: self.publicKey, memberId: deskMember }, 's-desk'), enc: deskEntry.enc, encVersion: deskEntry.encVersion, encSig: deskEntry.encSig };
  let roster: SignedRoster | undefined = v1;
  let lying = false;
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: deskMember,
    // The service names this desktop's member the owner and leaves the roster's host out of the room's devices.
    ownerId: lying ? deskMember : hostMember,
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: deskMember, name: 'Desk', role: 'human' }],
    devices: lying ? [deskRecord] : [listed(host), deskRecord],
    ...(roster ? { roster } : {}),
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const run = startBridge(bridge, status);
  await until(() => run.polls() >= 3, 'the first passes');
  lying = true;
  const from = run.polls();
  await until(() => run.polls() >= from + 12, 'passes with the service lying');
  expect(run.published).toEqual([]);

  // A roster a desktop signed as host anyway (what the bridge built before this check): an anchored device refuses it
  // (a new host is named only by the old host's signature), a device pinned to the host refuses it, and only a device
  // with neither, which takes whatever the service serves on first use, would take it.
  const lie = status();
  const usurped = await buildNextHostRoster(lie, self.id, v1, v => bridge.sign(v), Date.now(), 0, () => false);
  expect(usurped?.body.host).toBe(self.id);
  expect((await verifyRoster(usurped!, { roomId, previous: v1 })).ok).toBe(false);
  expect((await verifyRoster(usurped!, { roomId, previous: v1, expectedHostPin: host.id.slice(0, 32) })).ok).toBe(false);
  expect((await verifyRoster({ ...usurped!, body: { ...usurped!.body, version: 1, prev: '' } }, { roomId, expectedHostPin: host.id.slice(0, 32) })).ok).toBe(false);
}, 60_000);

test('a bridge with no roster starts none while the service serves one it cannot verify, and starts the first in a room that has none', async () => {
  const roomId = crypto.randomUUID(), deskMember = crypto.randomUUID(), otherMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, true);
  const self = await bridge.ensureIdentity();
  const other = await makeDevice(otherMember);
  const deskEntry = await agentEntry(bridge, deskMember, 'human');
  const theirs = await rosterOf(roomId, other, [await entryOf(roomId, other), deskEntry]);
  const unverifiable = { ...theirs, body: { ...theirs.body, at: theirs.body.at + 1 } };
  const deskRecord = { ...listed({ id: self.id, signPub: self.publicKey, memberId: deskMember }, 's-desk'), enc: deskEntry.enc, encVersion: deskEntry.encVersion, encSig: deskEntry.encSig };
  let roster: SignedRoster | undefined = unverifiable;
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: deskMember, ownerId: deskMember,
    members: [{ id: deskMember, name: 'Desk', role: 'human' }],
    devices: [deskRecord],
    ...(roster ? { roster } : {}),
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const run = startBridge(bridge, status);
  await until(() => run.polls() >= 12, 'passes with a roster it cannot verify');
  expect(run.published).toEqual([]);
  // No roster served, and this device did not make the room here (no ROOM_CREATED_FILE): it starts none.
  roster = undefined;
  const servedNoneAt = run.polls();
  await until(() => run.polls() >= servedNoneAt + 8, 'passes in a room without a roster');
  expect(run.published).toEqual([]);
  // The device that made the room starts the first one.
  recordRoomCreated(bridge.dir);
  await until(() => run.published.length > 0, 'the first roster');
  expect(run.published[0]!.body).toMatchObject({ version: 1, host: self.id, prev: '' });
}, 60_000);

test('a host bridge does not list a removed device again from an admission made before the removal; only a new admission brings it back', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), guestMember = crypto.randomUUID();
  const host = await makeDevice(hostMember), guest = await makeDevice(guestMember);
  const hostEntry = await entryOf(roomId, host), guestEntry = await entryOf(roomId, guest);
  const dir = tempDir();
  // Admitted from the app's page as a new person, then listed by the host's roster, then removed (not revoked).
  const admittedAt = Date.now() - 10_000;
  recordLocalAdmission(dir, { id: guest.id, publicKey: guest.signPub }, { bound: false, decided: true }, { role: 'human' }, admittedAt);
  const v1 = await rosterOf(roomId, host, [hostEntry, guestEntry]);
  const v2 = await signRoster({
    v: 1, room: roomId, version: 2, prev: await hashRosterBody(v1.body), at: Date.now() - 1_000, host: host.id,
    devices: [hostEntry], removed: [{ id: guest.id, at: Date.now() - 5_000, revoked: false }], ...joinsOf([hostEntry], v1),
  }, host.sign);
  const record = (e: RosterEntry) => ({ ...listed({ id: e.id, signPub: e.sign, memberId: e.memberId }), enc: e.enc, encVersion: e.encVersion, encSig: e.encSig, ...(e.cap ? { cap: e.cap } : {}) });
  // The service lists the removed device again, under the same key and member.
  const status = {
    roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: host.id, memberId: hostMember, ownerId: hostMember,
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: guestMember, name: 'Guest', role: 'human' }],
    devices: [record(hostEntry), record(guestEntry)],
  } as unknown as RoomStatus;
  const fromPage = (d: { id: string; publicKey: string; memberId: string }) => localAdmissionBinding(dir, d, status, v2) ?? false;
  const next = await buildNextHostRoster(status, host.id, v2, host.sign, Date.now(), 0, fromPage);
  expect(next!.body.devices.map(d => d.id)).toEqual([host.id]);
  expect(next!.body.removed.map(r => r.id)).toEqual([guest.id]);
  // The roster removed it after the admission: the record goes.
  settleLocalAdmissions(dir, v2, status);
  expect(readLocalAdmissions(dir)).toEqual([]);
  // The host admits it again from the page (a decision on its request): listed again, the removal cleared on purpose.
  recordLocalAdmission(dir, { id: guest.id, publicKey: guest.signPub }, { bound: false, decided: true }, { role: 'human' });
  const readmitted = await buildNextHostRoster(status, host.id, v2, host.sign, Date.now(), 0, fromPage);
  expect(readmitted!.body.devices.map(d => d.id).sort()).toEqual([host.id, guest.id].sort());
  expect(readmitted!.body.removed).toEqual([]);
  // Once a roster lists it, the record goes too.
  settleLocalAdmissions(dir, readmitted!, status);
  expect(readLocalAdmissions(dir)).toEqual([]);
});

test('a host bridge lists a device admitted from the page only as the member it was admitted as, and keeps the member its roster gives', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), guestMember = crypto.randomUUID(), newMember = crypto.randomUUID();
  const host = await makeDevice(hostMember), guest = await makeDevice(guestMember), joiner = await makeDevice(newMember), bot = await makeDevice('bot', 'agent', guestMember);
  const hostEntry = await entryOf(roomId, host), guestEntry = await entryOf(roomId, guest), joinerEntry = await entryOf(roomId, joiner), botEntry = await entryOf(roomId, bot);
  const v1 = await rosterOf(roomId, host, [hostEntry, guestEntry]);
  const dir = tempDir();
  // A request admitted as a new person, and a replacement admitted as the agent `bot` of the guest's.
  recordLocalAdmission(dir, { id: joiner.id, publicKey: joiner.signPub }, { bound: false }, { role: 'human' });
  recordLocalAdmission(dir, { id: bot.id, publicKey: bot.signPub }, { bound: false }, { memberId: 'bot', role: 'agent', operatorId: guestMember });
  const members = [{ id: hostMember, name: 'Host', role: 'human' }, { id: guestMember, name: 'Guest', role: 'human' }, { id: newMember, name: 'New', role: 'human' },
    { id: 'bot', name: 'Bot', role: 'agent', operatorId: guestMember }, { id: 'other-bot', name: 'Other', role: 'agent', operatorId: guestMember }];
  const record = (e: RosterEntry, memberId = e.memberId) => ({ ...listed({ id: e.id, signPub: e.sign, memberId }), enc: e.enc, encVersion: e.encVersion, encSig: e.encSig, ...(e.cap ? { cap: e.cap } : {}) });
  const build = async (devices: unknown[], ms = members, roster = v1) => {
    const status = { roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: host.id, memberId: hostMember, ownerId: hostMember, members: ms, devices } as unknown as RoomStatus;
    const next = await buildNextHostRoster(status, host.id, roster, host.sign, Date.now() + 10, 0, d => localAdmissionBinding(dir, d, status, roster) ?? false);
    return next!.body.devices;
  };
  const ids = (devices: RosterEntry[]) => devices.map(d => d.id).sort();
  // The new person's device re-presented under the host's own member, or under the guest's (members the roster already
  // has): not listed. The agent re-presented under another agent of the same operator: not listed.
  expect(ids(await build([record(hostEntry), record(guestEntry), record(joinerEntry, hostMember)]))).toEqual([host.id, guest.id].sort());
  expect(ids(await build([record(hostEntry), record(guestEntry), record(joinerEntry, guestMember)]))).toEqual([host.id, guest.id].sort());
  expect(ids(await build([record(hostEntry), record(guestEntry), record(botEntry, 'other-bot')]))).toEqual([host.id, guest.id].sort());
  // Role swap: the new member presented as an agent instead of a person. Operator swap: the agent under another operator.
  const asAgent = members.map(m => m.id === newMember ? { ...m, role: 'agent', operatorId: guestMember } : m);
  expect(ids(await build([record(hostEntry), record(guestEntry), record(joinerEntry)], asAgent))).toEqual([host.id, guest.id].sort());
  const otherOperator = members.map(m => m.id === 'bot' ? { ...m, operatorId: hostMember } : m);
  expect(ids(await build([record(hostEntry), record(guestEntry), record(botEntry)], otherOperator))).toEqual([host.id, guest.id].sort());
  // As admitted: both listed, under the member, role and operator they were admitted as.
  const listedAsAdmitted = await build([record(hostEntry), record(guestEntry), record(joinerEntry), record(botEntry)]);
  expect(ids(listedAsAdmitted)).toEqual([host.id, guest.id, joiner.id, bot.id].sort());
  expect(listedAsAdmitted.find(d => d.id === bot.id)).toMatchObject({ memberId: 'bot', role: 'agent', operatorId: guestMember });
  // A device the roster lists keeps its member when the service moves it, here the guest's device to the host's member.
  const moved = await build([record(hostEntry), record(guestEntry, hostMember)]);
  expect(moved.find(d => d.id === guest.id)).toMatchObject({ memberId: guestMember, role: 'human' });
});

test('a person bridge certifies the agents this machine put into the room by the key in their own folder, and no key the service names', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), meMember = crypto.randomUUID(), botMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, true);
  const self = await bridge.ensureIdentity();
  const host = await deviceAbove(self.id, hostMember);
  const bot = await deviceAbove(self.id, botMember, 'agent', meMember);
  const planted = await deviceAbove(self.id, botMember, 'agent', meMember);
  const roster = await rosterOf(roomId, host, [await entryOf(roomId, host), await agentEntry(bridge, meMember, 'human')]);
  const botEntry = await entryOf(roomId, bot), plantedEntry = await entryOf(roomId, planted), hostEntry = await entryOf(roomId, host);
  // The agent's key as its own folder on this machine gives it (server/agents.ts putIntoRoom).
  recordLocalAgent(bridge.dir, { id: bot.id, publicKey: bot.signPub }, { operatorId: meMember });
  const record = (e: RosterEntry, session: string) => ({ ...listed({ id: e.id, signPub: e.sign, memberId: e.memberId }, session), enc: e.enc, encVersion: e.encVersion, encSig: e.encSig, ...(e.cap ? { cap: e.cap } : {}) });
  let listedBot: RosterEntry = plantedEntry;
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: meMember, ownerId: hostMember,
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: meMember, name: 'Me', role: 'human' }, { id: botMember, name: 'Bot', role: 'agent', operatorId: meMember }],
    devices: [{ id: self.id, memberId: meMember, publicKey: self.publicKey, label: 'me', admittedAt: 1, session: 's-self' }, record(hostEntry, 's-host'), record(listedBot, 's-bot')],
    roster, settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as unknown as RoomStatus);
  const delegated: RosterEntry[] = [];
  const { relay } = fakeRelay();
  (bridge as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => relay;
  (bridge as unknown as { command: (action: string, payload?: any) => Promise<unknown> }).command = async (action, payload) => {
    if (action === 'status') return status();
    if (action === 'roster-delegate') delegated.push(payload.entry);
    return {};
  };
  const abort = new AbortController();
  const loop = runBridge(bridge, () => {}, { signal: abort.signal, pause: () => Bun.sleep(15), idlePollEvery: 1, gatherMs: 0, gatherDeadlineMs: 50, createPeerConnection: () => stubPc() }).catch(error => error);
  stops.push(async () => { abort.abort(); await loop; });
  // The service lists a key of its own under the agent's member: nothing is certified.
  await Bun.sleep(300);
  expect(delegated).toEqual([]);
  // The agent's own key: certified by this person's device, against the roster.
  listedBot = botEntry;
  await until(() => delegated.length > 0, 'a certificate for the local agent');
  expect(delegated[0]).toMatchObject({ id: bot.id, sign: bot.signPub, role: 'agent', operatorId: meMember, cert: { by: self.id, base: { version: 1 } } });
  expect(await verifyDelegatedRosterEntry(delegated[0], roster, roomId, { requireBase: true })).toEqual({ ok: true });
}, 30_000);

test('a held person bridge certifies nothing against the roster it holds; once the hold lifts it does', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), meMember = crypto.randomUUID(), botMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, true);
  const self = await bridge.ensureIdentity();
  const host = await deviceAbove(self.id, hostMember);
  const bot = await deviceAbove(self.id, botMember, 'agent', meMember);
  const entries = [await entryOf(roomId, host), await agentEntry(bridge, meMember, 'human')].sort((a, b) => a.id.localeCompare(b.id));
  // Held: the only roster there is has not been renewed for longer than ROSTER_STALE_MS (rosterHeld).
  const stale = await signRoster({ v: 1, room: roomId, version: 1, prev: '', at: Date.now() - ROSTER_STALE_MS - 60_000, host: host.id, devices: entries, removed: [] }, host.sign);
  let roster = stale;
  const botEntry = await entryOf(roomId, bot), hostEntry = await entryOf(roomId, host);
  recordLocalAgent(bridge.dir, { id: bot.id, publicKey: bot.signPub }, { operatorId: meMember });
  const record = (e: RosterEntry, session: string) => ({ ...listed({ id: e.id, signPub: e.sign, memberId: e.memberId }, session), enc: e.enc, encVersion: e.encVersion, encSig: e.encSig });
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: meMember, ownerId: hostMember,
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: meMember, name: 'Me', role: 'human' }, { id: botMember, name: 'Bot', role: 'agent', operatorId: meMember }],
    devices: [{ id: self.id, memberId: meMember, publicKey: self.publicKey, label: 'me', admittedAt: 1, session: 's-self' }, record(hostEntry, 's-host'), record(botEntry, 's-bot')],
    roster, settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as unknown as RoomStatus);
  const delegated: RosterEntry[] = [];
  const { relay } = fakeRelay();
  (bridge as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => relay;
  (bridge as unknown as { command: (action: string, payload?: any) => Promise<unknown> }).command = async (action, payload) => {
    if (action === 'status') return status();
    if (action === 'roster-delegate') delegated.push(payload.entry);
    return {};
  };
  const abort = new AbortController();
  const loop = runBridge(bridge, () => {}, { signal: abort.signal, pause: () => Bun.sleep(15), idlePollEvery: 1, gatherMs: 0, gatherDeadlineMs: 50, createPeerConnection: () => stubPc() }).catch(error => error);
  stops.push(async () => { abort.abort(); await loop; });
  await Bun.sleep(400);
  expect(delegated).toEqual([]);
  // The host renews the roster: the hold lifts, and the agent is certified against the new roster.
  roster = await rosterOf(roomId, host, entries, 2, stale);
  await until(() => delegated.length > 0, 'a certificate once the hold lifts');
  expect(delegated[0]).toMatchObject({ id: bot.id, cert: { by: self.id, base: { version: 2 } } });
  expect(await verifyDelegatedRosterEntry(delegated[0], roster, roomId, { requireBase: true })).toEqual({ ok: true });
}, 30_000);

test("the bridge's link parsers refuse a link that names its pin or its secret twice, or in a shape no link carries", async () => {
  const { parseConnectLink, parseRoomUrl } = await import('../browser-agent');
  const room = crypto.randomUUID(), token = 't'.repeat(43), key = 'K'.repeat(43), pin = 'ab'.repeat(16), other = 'cd'.repeat(16);
  expect(parseConnectLink(`https://example.test/agent/${room}#${token}&k=${key}&h=${pin}`)).toMatchObject({ token, joinKey: key, hostPin: pin });
  expect(parseRoomUrl(`https://example.test/r/${room}#k=${key}&h=${pin}`)).toMatchObject({ joinKey: key, hostPin: pin });
  for (const fragment of [`${token}&k=${key}&h=${pin}&h=${other}`, `${token}&h=${other}&k=${key}&h=${pin}`, `${token}&k=${key}&k=${'B'.repeat(43)}`,
    `${token}&k=${key}&h=${pin.slice(0, 8)}`, `${token}&k=${key}&h=${pin.slice(0, 16)}`, `${token}&h=${pin.toUpperCase()}`, `${token}&k=${key.slice(1)}&h=${pin}`]) {
    expect(() => parseConnectLink(`https://example.test/agent/${room}#${fragment}`)).toThrow('altered');
  }
  for (const fragment of [`k=${key}&h=${pin}&h=${other}`, `k=${key}&h=${pin.slice(0, 8)}`, `h=${pin.slice(0, 31)}`, `k=${key}x&h=${pin}`]) {
    expect(() => parseRoomUrl(`https://example.test/r/${room}#${fragment}`)).toThrow('altered');
  }
});

/** Rosters `from` signs after `prev`: its own (`to` itself) or a host transfer to `to`. */
async function stepBy(roomId: string, from: { sign: SignFn }, to: { id: string }, entries: RosterEntry[], prev: SignedRoster, removed: { id: string; at: number; revoked: boolean }[] = []) {
  return signRoster({ v: 1, room: roomId, version: prev.body.version + 1, prev: await hashRosterBody(prev.body), at: prev.body.at + 1, host: to.id,
    devices: [...entries].sort((a, b) => a.id.localeCompare(b.id)), removed, ...joinsOf(entries, prev) }, from.sign);
}
/** A `roster-chain` answer from the rosters a service keeps (those after `since`; `include` adds the one under it). */
const chainOf = (rosters: SignedRoster[]) => (since: number, include = false) =>
  ({ since, current: rosters.at(-1)!.body.version, steps: rosters.filter(r => r.body.version > since || (include && r.body.version === since)).map(roster => ({ roster })), complete: true });

/** A room where `host` hosted v1, handed the room to Alex in v2, and Alex signed v3 and v4, with this agent's entry in each. */
async function transferredRoom(agent: BrowserAgent) {
  const roomId = agent.roomId, botMember = crypto.randomUUID(), hostMember = crypto.randomUUID(), alexMember = crypto.randomUUID();
  const self = await agent.ensureIdentity();
  const host = await makeDevice(hostMember), alex = await deviceAbove(self.id, alexMember);
  const entries = [await entryOf(roomId, host), await entryOf(roomId, alex), await agentEntry(agent, botMember, 'agent')];
  const v1 = await rosterOf(roomId, host, entries);
  const v2 = await stepBy(roomId, host, alex, entries, v1);
  const v3 = await stepBy(roomId, alex, alex, entries, v2);
  const v4 = await stepBy(roomId, alex, alex, entries, v3);
  const enc = await agent.encBinding();
  const status = (roster: SignedRoster): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: botMember, ownerId: alexMember, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: alexMember, name: 'Alex', role: 'human' }, { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember }],
    devices: [{ id: self.id, memberId: botMember, publicKey: self.publicKey, label: 'bot', admittedAt: 1, session: 's-self', ...enc }, listed(host), listed(alex, 's-alex')],
    roster,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  return { roomId, self, host, alex, v1, v2, v3, v4, status, botMember };
}

test('a bridge offline across a host transfer catches up through every roster in between, and stays at its anchor while one is missing', async () => {
  const bridge = await lowestAgent(crypto.randomUUID(), false);
  const { alex, v1, v2, v3, status } = await transferredRoom(bridge);
  bridge.recordVerifiedRoster(v1);
  let kept: SignedRoster[] = [v1, v3], clock = Date.now();
  const run = startBridge(bridge, () => status(v3), { now: () => clock }, { chain: since => chainOf(kept)(since) });
  // v2 withheld: v3 is not taken on its signature, and the bridge says the roster could not be verified.
  await until(() => run.logs.some(line => line.startsWith('room roster could not be verified: this bridge holds version 1, the room service offers version 3')), 'the gap reported');
  expect(bridge.rosterHistory().at(-1)).toEqual(v1);
  expect(run.chainAsks[0]).toBe(1);
  // The service sends v2: every step verifies and the bridge reaches v3 at Alex, keeping the handoff beside it.
  kept = [v1, v2, v3];
  await Bun.sleep(100);
  expect(run.chainAsks).toEqual([1]);
  // Tried again once ROSTER_CATCH_UP_RETRY_MS has passed.
  clock += ROSTER_CATCH_UP_RETRY_MS;
  await until(() => bridge.rosterHistory().at(-1)?.body.version === 3, 'the catch-up to v3');
  expect(bridge.rosterHistory().map(r => r.body.version)).toEqual([1, 2, 3]);
  expect(bridge.rosterAnchorHost()).toBe(alex.id);
  await until(() => run.signals.includes(alex.id), 'an offer to the new host');
}, 60_000);

test('a bridge refuses a forged or reordered step, a fork, and an old host taking the room back after a transfer it missed', async () => {
  const cases: [string, (r: Awaited<ReturnType<typeof transferredRoom>>, x: Dev) => Promise<[SignedRoster, (since: number) => unknown]>][] = [
    ['forged', async (r, x) => { const f = await stepBy(r.roomId, x, x, [await entryOf(r.roomId, x)], r.v1); return [r.v3, () => ({ steps: [{ roster: f }, { roster: r.v3 }] })]; }],
    ['reordered', async r => [r.v3, () => ({ steps: [{ roster: r.v3 }, { roster: r.v2 }] })]],
    ['fork', async (r, x) => {
      const v2other = await stepBy(r.roomId, r.host, r.alex, [await entryOf(r.roomId, x), ...r.v1.body.devices], r.v1);
      return [await stepBy(r.roomId, r.alex, r.alex, v2other.body.devices, v2other), chainOf([r.v1, r.v2, r.v3])];
    }],
    ['retaken', async r => { const back = await stepBy(r.roomId, r.host, r.host, r.v2.body.devices, r.v2); return [back, chainOf([r.v1, r.v2, back])]; }],
  ];
  for (const [name, make] of cases) {
    const bridge = await lowestAgent(crypto.randomUUID(), false);
    const room = await transferredRoom(bridge);
    const x = await makeDevice(crypto.randomUUID());
    const [target, chain] = await make(room, x);
    bridge.recordVerifiedRoster(room.v1);
    const run = startBridge(bridge, () => room.status(target), {}, { chain });
    await until(() => run.logs.some(line => line.startsWith('room roster could not be verified')), `${name} reported`);
    expect([name, bridge.rosterHistory().at(-1)?.body.version]).toEqual([name, 1]);
    for (const stop of stops.splice(0)) await stop();
  }
}, 90_000);

test('a bridge restarted in the middle of a catch-up resumes from its anchor', async () => {
  const bridge = await lowestAgent(crypto.randomUUID(), false);
  const { v1, v2, v3, v4, status } = await transferredRoom(bridge);
  bridge.recordVerifiedRoster(v1);
  let answers = 0;
  const run = startBridge(bridge, () => status(v4), {}, { chain: () => { if (answers++) throw new Error('gone'); return { steps: [{ roster: v2 }], complete: false }; } });
  await until(() => run.logs.some(line => line.startsWith('room roster could not be verified')), 'the interrupted catch-up');
  for (const stop of stops.splice(0)) await stop();
  expect(bridge.rosterHistory().at(-1)).toEqual(v1);
  const again = startBridge(bridge, () => status(v4), {}, { chain: since => chainOf([v1, v2, v3, v4])(since) });
  await until(() => bridge.rosterHistory().at(-1)?.body.version === 4, 'the catch-up to v4');
  expect(again.chainAsks[0]).toBe(1);
}, 60_000);

/** A roster as releases before roster heads signed it: the canonical body alone, no head mark and no head. */
async function legacyOf(roomId: string, by: { id: string; sign: SignFn }, entries: RosterEntry[], version: number, at: number, previous?: SignedRoster): Promise<SignedRoster> {
  const body = canonicalize({ v: 1 as const, room: roomId, version, prev: previous ? await hashRosterBody(previous.body) : '', at, host: by.id,
    devices: [...entries].sort((a, b) => a.id.localeCompare(b.id)), removed: [] });
  return { body, signature: await by.sign(body) };
}
/** The upgraded host's next roster over the same devices: marked and with a head, as every roster is signed now. */
async function renewedOf(by: { sign: SignFn }, previous: SignedRoster, at: number): Promise<SignedRoster> {
  const { hv: _, ...body } = previous.body;
  return signRoster({ ...body, version: previous.body.version + 1, at, prev: await hashRosterBody(previous.body) }, by.sign);
}

test('upgrade: a bridge on rosters kept before heads resumes, crosses to the first marked roster through the chain, relays, and takes no unmarked roster after, across a restart', async () => {
  const bridge = await lowestAgent(crypto.randomUUID(), false);
  const roomId = bridge.roomId, botMember = crypto.randomUUID(), hostMember = crypto.randomUUID(), samMember = crypto.randomUUID();
  const self = await bridge.ensureIdentity();
  const host = await deviceAbove(self.id, hostMember), sam = await deviceAbove(self.id, samMember);
  const entries = [await entryOf(roomId, host), await entryOf(roomId, sam), await agentEntry(bridge, botMember, 'agent')];
  const t0 = Date.now() - 3 * ROSTER_REFRESH_MS;
  const l1 = await legacyOf(roomId, host, entries, 1, t0), l2 = await legacyOf(roomId, host, entries, 2, t0 + 1, l1);
  // While the bridge was stopped: the host's last renewal before it upgraded, then its first one after.
  const l3 = await legacyOf(roomId, host, entries, 3, t0 + 2, l2);
  const m4 = await renewedOf(host, l3, Date.now() - 1_000);
  const kept = [l1, l2, l3, m4];
  // The room folder as the release before heads left it: the roster history, nothing beside it.
  writeFileSync(join(bridge.dir, 'roster-history.json'), JSON.stringify([l1, l2]));
  const enc = await bridge.encBinding();
  let current = l2;
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: botMember, ownerId: hostMember, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: samMember, name: 'Sam', role: 'human' }, { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember }],
    devices: [{ id: self.id, memberId: botMember, publicKey: self.publicKey, label: 'bot', admittedAt: 1, session: 's-self', ...enc }, listed(host, 's-host'), listed(sam, 's-sam')],
    roster: current,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const { relay, enqueued } = fakeRelay();
  (bridge as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => relay;
  const say = (text: string) => { const id = crypto.randomUUID(); writeFileSync(join(bridge.dir, 'outbox', `${Date.now()}-${id}.json`), JSON.stringify({ id, text })); };
  const relayed = (n: number) => enqueued.filter(e => e.kind === 'message' && e.recipients.includes(host.id) && e.recipients.includes(sam.id)).length >= n;
  const run = startBridge(bridge, status, {}, { chain: since => chainOf(kept)(since) });
  await until(() => run.polls() >= 3, 'the bridge running on its legacy anchor');
  expect(bridge.rosterHistory().at(-1)).toEqual(l2);
  // The service now presents the host's marked roster: reached through the legacy step before it.
  current = m4;
  await until(() => bridge.rosterHistory().at(-1)?.body.version === 4, 'the catch-up across the boundary');
  expect(run.chainAsks[0]).toBe(2);
  expect(bridge.rosterHistory().at(-1)?.head).toBe(m4.head);
  say('after the upgrade');
  await until(() => relayed(1), 'the message over the relay');
  // An unmarked roster offered afterwards (a renewal of the marked one, signed without a head): refused, then and after a restart.
  const l5 = await legacyOf(roomId, host, entries, 5, Date.now(), m4);
  kept.push(l5);
  current = l5;
  const at = run.polls();
  await until(() => run.polls() >= at + 5, 'more passes');
  expect(bridge.rosterHistory().at(-1)?.body.version).toBe(4);
  for (const stop of stops.splice(0)) await stop();
  const again = startBridge(bridge, status, {}, { chain: since => chainOf(kept)(since) });
  await until(() => again.polls() >= 5, 'the restarted bridge running');
  expect(bridge.rosterHistory().at(-1)?.body.version).toBe(4);
  say('after the restart');
  await until(() => relayed(2), 'the message after the restart');
}, 60_000);

test('upgrade: one-shot runs on a legacy anchor, kept on disk or sealed, go on until the host renews, then cross to the marked roster', async () => {
  for (const stateful of [true, false]) {
    const agent = new BrowserAgent(tempDir(), origin, crypto.randomUUID());
    const roomId = agent.roomId, botMember = crypto.randomUUID(), hostMember = crypto.randomUUID();
    const self = await agent.ensureIdentity();
    const host = await makeDevice(hostMember);
    const entries = [await entryOf(roomId, host), await agentEntry(agent, botMember, 'agent')];
    const t0 = Date.now() - 3 * ROSTER_REFRESH_MS;
    const l1 = await legacyOf(roomId, host, entries, 1, t0), l2 = await legacyOf(roomId, host, entries, 2, t0 + 1, l1);
    const m3 = await renewedOf(host, l2, Date.now() - 1_000), m4 = await renewedOf(host, m3, Date.now() - 500);
    let sealed: string | undefined;
    if (stateful) writeFileSync(join(agent.dir, 'roster-history.json'), JSON.stringify([l1, l2]));
    else sealed = await agent.sealState({ v: 1, verifiedRosterVersion: 2, verifiedRosterHash: await hashRosterBody(l2.body), highestRosterVersion: 2, pinnedHost: host.id, messages: [], taskOps: [], decisionOps: [], reactionOps: [], retractOps: [] });
    (agent as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => fakeRelay(sealed).relay;
    const enc = await agent.encBinding();
    let current = l2;
    (agent as unknown as { command: (action: string, payload?: any) => Promise<unknown> }).command = async (action, payload) => {
      if (action === 'status') return {
        roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: botMember, ownerId: hostMember, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
        members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember }],
        devices: [{ id: self.id, memberId: botMember, publicKey: self.publicKey, label: 'bot', admittedAt: 1, ...enc }, listed(host)],
        roster: current, settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
      };
      if (action === 'roster-chain') return chainOf([l1, l2, m3, m4])(payload.since, payload.include === true);
      return {};
    };
    // The legacy roster it holds, still current: taken as its anchor.
    await relayListenOnce(agent);
    // The host renewed twice since: crossed through the chain to the marked one.
    current = m4;
    await relayListenOnce(agent);
    if (stateful) expect(agent.rosterHistory().at(-1)?.head).toBe(m4.head);
  }
}, 60_000);

test('upgrade: a bridge hosting a room on rosters kept before heads, with no created mark, renews it as a marked roster with a head', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), alexMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, true);
  const self = await bridge.ensureIdentity();
  const alex = await deviceAbove(self.id, alexMember);
  const signer = { id: self.id, sign: (v: unknown) => bridge.sign(v) };
  const entries = [await agentEntry(bridge, hostMember, 'human'), await entryOf(roomId, alex)];
  const t0 = Date.now() - 3 * ROSTER_REFRESH_MS;
  const l1 = await legacyOf(roomId, signer, entries, 1, t0), l2 = await legacyOf(roomId, signer, entries, 2, t0 + 1, l1);
  writeFileSync(join(bridge.dir, 'roster-history.json'), JSON.stringify([l1, l2]));
  expect(existsSync(join(bridge.dir, 'created.json'))).toBe(false);
  const enc = await bridge.encBinding();
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: hostMember, ownerId: hostMember, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: alexMember, name: 'Alex', role: 'human' }],
    devices: [{ id: self.id, memberId: hostMember, publicKey: self.publicKey, label: 'host', admittedAt: 1, session: 's-self', ...enc }, listed(alex, 's-alex')],
    roster: l2,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  (bridge as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => fakeRelay().relay;
  const run = startBridge(bridge, status);
  await until(() => run.published.length > 0, 'the renewal');
  const m3 = run.published[0]!;
  expect(m3.body.version).toBe(3);
  expect(m3.body.hv).toBe(1);
  expect(typeof m3.head).toBe('string');
  expect(m3.body.prev).toBe(await hashRosterBody(l2.body));
  expect((await verifyRoster(m3, { roomId, previous: l2 })).ok).toBe(true);
}, 60_000);

test('a one-shot run behind by more than one version catches up through the chain, from its saved roster or its sealed state', async () => {
  for (const stateful of [true, false]) {
    const home = tempDir();
    const agent = new BrowserAgent(home, origin, crypto.randomUUID());
    const { v1, v2, v3, status } = await transferredRoom(agent);
    let sealed: string | undefined;
    if (stateful) agent.recordVerifiedRoster(v1, v1.body.host);
    else sealed = await agent.sealState({ v: 1, verifiedRosterVersion: 1, verifiedRosterHash: await hashRosterBody(v1.body), highestRosterVersion: 1, pinnedHost: v1.body.host, messages: [], taskOps: [], decisionOps: [], reactionOps: [], retractOps: [] });
    (agent as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => fakeRelay(sealed).relay;
    let kept: SignedRoster[] = [v1, v3];
    const asks: unknown[] = [];
    (agent as unknown as { command: (action: string, payload?: any) => Promise<unknown> }).command = async (action, payload) => {
      if (action === 'status') return status(v3);
      if (action === 'roster-chain') { asks.push(payload); return chainOf(kept)(payload.since, payload.include === true); }
      return {};
    };
    // v2 withheld: refused.
    await expect(relayListenOnce(agent)).rejects.toThrow(/Roster verification failed: this agent holds roster version 1, the room service offers version 3/);
    kept = [v1, v2, v3];
    await relayListenOnce(agent);
    if (stateful) expect(agent.rosterHistory().map(r => r.body.version)).toEqual([1, 2, 3]);
    expect(asks[0]).toEqual(stateful ? { since: 1 } : { since: 1, include: true });
    if (!stateful) {
      // The roster the sealed state names is not what the service sends under its version: refused.
      const other = new BrowserAgent(tempDir(), origin, agent.roomId);
      const room2 = await transferredRoom(other);
      const sealed2 = await other.sealState({ v: 1, verifiedRosterVersion: 1, verifiedRosterHash: await hashRosterBody(room2.v1.body), highestRosterVersion: 1, messages: [], taskOps: [], decisionOps: [], reactionOps: [], retractOps: [] });
      (other as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => fakeRelay(sealed2).relay;
      (other as unknown as { command: (action: string, payload?: any) => Promise<unknown> }).command = async (action, payload) =>
        action === 'status' ? room2.status(room2.v3) : action === 'roster-chain' ? chainOf([v1, room2.v2, room2.v3])(payload.since, payload.include === true) : {};
      await expect(relayListenOnce(other)).rejects.toThrow(/did not send roster version 1, which this agent verified last/);
    }
  }
}, 60_000);

test('a one-shot run whose kept rosters cannot be read or do not verify refuses the room roster without a host pin, and takes only the pinned host with one (R6)', async () => {
  const home = tempDir();
  const agent = new BrowserAgent(home, origin, crypto.randomUUID());
  const { v1, v2, host, alex, status } = await transferredRoom(agent);
  (agent as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => fakeRelay().relay;
  let roster = v1;
  (agent as unknown as { command: (action: string) => Promise<unknown> }).command = async action => action === 'status' ? status(roster) : {};
  writeFileSync(join(agent.dir, 'roster-history.json'), '{not json');
  await expect(relayListenOnce(agent)).rejects.toThrow(/rosters this agent kept cannot be read, and it holds no host pin/);
  // Only the handoff kept, without the roster before it: no anchor, and not taken on its signature either.
  writeFileSync(join(agent.dir, 'roster-history.json'), JSON.stringify([v2]));
  await expect(relayListenOnce(agent)).rejects.toThrow(/rosters this agent kept do not verify, and it holds no host pin/);
  // With the host it last verified kept beside the history: only that host's roster, and the history starts again.
  agent.recordRosterAnchorHost(alex.id);
  writeFileSync(join(agent.dir, 'roster-history.json'), '{not json');
  await expect(relayListenOnce(agent)).rejects.toThrow(/Host pin mismatch/);
  agent.recordRosterAnchorHost(host.id);
  await relayListenOnce(agent);
  expect(agent.rosterHistory({ strict: true })).toEqual([v1]);
}, 30_000);

test("a person bridge tells its page which waiting companion requests carry a statement it checked, and none while its roster is stale", async () => {
  for (const stale of [false, true]) {
    const roomId = crypto.randomUUID(), me = crypto.randomUUID(), hostMember = crypto.randomUUID();
    const bridge = await lowestAgent(roomId, true);
    const self = await bridge.ensureIdentity();
    const host = await deviceAbove(self.id, hostMember), sam = await deviceAbove(self.id, me), tablet = await makeDevice(me);
    const entries = [await entryOf(roomId, host), await entryOf(roomId, sam), await agentEntry(bridge, me, 'human')];
    const roster = await signRoster({ v: 1, room: roomId, version: 1, prev: '', at: stale ? Date.now() - ROSTER_STALE_MS - 60_000 : Date.now(), host: host.id,
      devices: [...entries].sort((a, b) => a.id.localeCompare(b.id)), removed: [] }, host.sign);
    const attestation = await signCompanionAttestation(sam.sign, roomId, 'r1', me, { id: tablet.id, publicKey: tablet.signPub }, sam.id);
    const status = (): RoomStatus => ({
      roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: me, ownerId: hostMember,
      members: [{ id: me, name: 'Me', role: 'human' }, { id: hostMember, name: 'Host', role: 'human' }],
      devices: [listed({ id: self.id, signPub: self.publicKey, memberId: me }, 's-self'), listed(host, 's-host'), listed(sam, 's-sam')],
      requests: [{ id: 'r1', kind: 'companion', state: 'pending', name: 'Tablet', linkedMemberId: me, expiresAt: Date.now() + 600_000, device: { id: tablet.id, publicKey: tablet.signPub }, attestation }],
      roster,
      settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
    } as unknown as RoomStatus);
    const statusFile = () => { try { return JSON.parse(readFileSync(join(bridge.dir, 'status.json'), 'utf8')) as RoomStatus; } catch { return undefined; } };
    const run = startBridge(bridge, status);
    if (stale) {
      await until(() => statusFile()?.trust?.stale === true, 'the stale roster in status.json');
      const settled = run.polls();
      await until(() => run.polls() >= settled + 3, 'more passes');
      expect(statusFile()?.trust).not.toHaveProperty('attestedRequests');
    } else {
      await until(() => statusFile()?.trust?.attestedRequests?.includes('r1') === true, 'the checked statement in status.json');
    }
    // What the local API decides from, the runner's own file, says the same (RUNNER_TRUST_FILE).
    await until(() => JSON.stringify(readRunnerTrust(bridge.dir)?.trust) === JSON.stringify(statusFile()?.trust), 'the same trust in trust.json');
    expect(readRunnerTrust(bridge.dir)).toMatchObject({ memberId: me, requests: [expect.objectContaining({ id: 'r1' })] });
    for (const stop of stops.splice(0)) await stop();
  }
}, 60_000);

test('a bridge whose kept rosters are lost and that holds no host pin refuses every roster, says why, and stays so across a restart until a pinned link', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, true);
  const self = await bridge.ensureIdentity();
  const host = await deviceAbove(self.id, hostMember), other = await deviceAbove(self.id, hostMember);
  writeFileSync(join(bridge.dir, 'roster-history.json'), '{not json');
  const selfEntry: RosterEntry = { id: self.id, sign: self.publicKey, ...(await bridge.encBinding()), memberId: hostMember, role: 'human' };
  const real = await rosterOf(roomId, host, [await entryOf(roomId, host), selfEntry]);
  const made = await rosterOf(roomId, other, [await entryOf(roomId, other), selfEntry]);
  let roster = made;
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: hostMember, ownerId: hostMember,
    members: [{ id: hostMember, name: 'Host', role: 'human' }],
    devices: [listed({ id: self.id, signPub: self.publicKey, memberId: hostMember }, 's-self'), listed(host, 's-host'), listed(other, 's-other')],
    roster,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const statusFile = () => { try { return JSON.parse(readFileSync(join(bridge.dir, 'status.json'), 'utf8')) as RoomStatus; } catch { return undefined; } };
  for (const attempt of [made, real]) {
    roster = attempt;
    const run = startBridge(bridge, status);
    await until(() => run.logs.includes(LOST_ANCHOR_NOTICE), 'the lost anchor reported');
    await until(() => statusFile()?.trust?.lost === true, 'the lost anchor in status.json');
    const settled = run.polls();
    await until(() => run.polls() >= settled + 5, 'more passes');
    // Neither the made-up roster nor the real one, published nothing, and talks to nobody.
    expect(run.published).toEqual([]);
    expect(run.signals).toEqual([]);
    expect(statusFile()?.trust).toMatchObject({ waiting: true, lost: true });
    for (const stop of stops.splice(0)) await stop();
  }
  // A pinned link (a restart with the host's pin): only the pinned host's roster, and the history starts again.
  roster = made;
  const pinned = startBridge(bridge, status, { hostPin: host.id.slice(0, 32) });
  await until(() => pinned.logs.some(line => line.includes('Host pin mismatch')), 'the made-up roster refused under the pin');
  roster = real;
  await until(() => { try { return bridge.rosterHistory({ strict: true }).length === 1; } catch { return false; } }, 'the history started again');
  expect(bridge.rosterHistory({ strict: true })).toEqual([real]);
  expect(bridge.rosterAnchorHost()).toBe(host.id);
  // The runner writes the page's trust from its own roster (pageTrust): no longer the lost state.
  await until(() => { const shown = statusFile(); return !!shown && shown.trust?.lost === undefined && shown.trust?.host === host.id; }, 'the lost state cleared');
  for (const stop of stops.splice(0)) await stop();
  // And after a restart without the pin, it resumes at that roster.
  const after = startBridge(bridge, status);
  await until(() => after.signals.includes(host.id), 'an offer to the host after the restart');
  expect(after.logs).not.toContain(LOST_ANCHOR_NOTICE);
}, 90_000);

test('a bridge whose kept rosters are unreadable or gone stays pinned to the host it reached and starts no roster (R6)', async () => {
  for (const kept of ['{not json', '[]']) {
    const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), otherMember = crypto.randomUUID();
    const bridge = await lowestAgent(roomId, true);
    const self = await bridge.ensureIdentity();
    const host = await deviceAbove(self.id, hostMember), other = await deviceAbove(self.id, otherMember);
    bridge.recordRosterAnchorHost(host.id);
    writeFileSync(join(bridge.dir, 'roster-history.json'), kept);
    const mine = { id: self.id, signPub: self.publicKey, memberId: hostMember };
    const foreign = await rosterOf(roomId, other, [await entryOf(roomId, other), { id: self.id, sign: self.publicKey, ...(await bridge.encBinding()), memberId: hostMember, role: 'human' }]);
    let roster: SignedRoster | undefined = foreign;
    // The service says this bridge's member owns the room and lists a device of its own beside the real host.
    const status = (): RoomStatus => ({
      roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: hostMember, ownerId: hostMember,
      members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: otherMember, name: 'Other', role: 'human' }],
      devices: [{ ...listed(mine, 's-self'), ...{} }, listed(host, 's-host'), listed(other, 's-other')],
      ...(roster ? { roster } : {}),
      settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
    } as RoomStatus);
    const run = startBridge(bridge, status);
    await until(() => run.logs.some(line => line.startsWith('roster rejected')), 'the roster from another host refused');
    roster = undefined;
    const settled = run.polls();
    await until(() => run.polls() >= settled + 5, 'more passes');
    expect(run.published).toEqual([]);
    expect(run.signals).not.toContain(other.id);
    expect(run.signals).not.toContain(host.id);
    for (const stop of stops.splice(0)) await stop();
  }
}, 60_000);

test('the highest roster version a bridge accepted outlives its history: an older roster from the pinned host is refused after the history is lost, and an unreadable mark refuses every roster', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), goneMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, false);
  const self = await bridge.ensureIdentity();
  const host = await deviceAbove(self.id, hostMember), gone = await deviceAbove(self.id, goneMember);
  const selfEntry: RosterEntry = { id: self.id, sign: self.publicKey, ...(await bridge.encBinding()), memberId: crypto.randomUUID(), role: 'agent', operatorId: hostMember };
  // v3 still lists a device the host removed by v5.
  const withGone = [await entryOf(roomId, host), await entryOf(roomId, gone), selfEntry], without = [await entryOf(roomId, host), selfEntry];
  const v1 = await rosterOf(roomId, host, withGone), v2 = await rosterOf(roomId, host, withGone, 2, v1), v3 = await rosterOf(roomId, host, withGone, 3, v2);
  const v4 = await rosterOf(roomId, host, without, 4, v3), v5 = await rosterOf(roomId, host, without, 5, v4), v6 = await rosterOf(roomId, host, without, 6, v5);
  let roster = v5;
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: selfEntry.memberId, ownerId: hostMember,
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: goneMember, name: 'Gone', role: 'human' }, { id: selfEntry.memberId, name: 'Bot', role: 'agent', operatorId: hostMember }],
    devices: [listed({ id: self.id, signPub: self.publicKey, memberId: selfEntry.memberId }, 's-self'), listed(host, 's-host'), listed(gone, 's-gone')],
    roster,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const pin = { hostPin: host.id.slice(0, 32) };
  const first = startBridge(bridge, status, pin);
  await until(() => bridge.rosterHighWater() === 5, 'v5 accepted and the mark kept');
  for (const stop of stops.splice(0)) await stop();
  expect(JSON.parse(readFileSync(join(bridge.dir, 'roster-anchor.json'), 'utf8'))).toEqual({ host: host.id, highest: 5, marked: true });
  expect(first.logs.filter(line => line.startsWith('roster rejected'))).toEqual([]);

  // The history is lost; the service offers v3, which the pinned host did sign, and which still lists the removed device.
  for (const kept of ['{not json', '[]']) {
    writeFileSync(join(bridge.dir, 'roster-history.json'), kept);
    roster = v3;
    const run = startBridge(bridge, status, pin);
    await until(() => run.logs.some(line => line.includes('roster rejected: version 3 is older than the version 5')), 'v3 refused under the floor');
    const settled = run.polls();
    await until(() => run.polls() >= settled + 3, 'more passes');
    expect(run.signals).not.toContain(gone.id);
    expect(bridge.rosterHighWater()).toBe(5);
    expect(readFileSync(join(bridge.dir, 'roster-history.json'), 'utf8')).toBe(kept);
    for (const stop of stops.splice(0)) await stop();
  }

  // The mark itself unreadable, with no kept roster that verifies: every roster is refused, even a newer one from the pinned host.
  writeFileSync(join(bridge.dir, 'roster-anchor.json'), '{not json');
  roster = v6;
  const blind = startBridge(bridge, status, pin);
  await until(() => blind.logs.includes(FLOOR_LOST_NOTICE), 'the lost floor reported');
  const settled = blind.polls();
  await until(() => blind.polls() >= settled + 5, 'more passes');
  expect(blind.signals).toEqual([]);
  expect(readFileSync(join(bridge.dir, 'roster-anchor.json'), 'utf8')).toBe('{not json');
  for (const stop of stops.splice(0)) await stop();
}, 90_000);

test('a one-shot run keeps the floor across a lost history: an older roster from the pinned host is refused, and an unreadable mark refuses the run', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID();
  const agent = new BrowserAgent(tempDir(), origin, roomId);
  const self = await agent.ensureIdentity();
  const host = await makeDevice(hostMember);
  const enc = await agent.encBinding();
  const selfEntry: RosterEntry = { id: self.id, sign: self.publicKey, ...enc, memberId: crypto.randomUUID(), role: 'agent', operatorId: hostMember };
  const entries = [await entryOf(roomId, host), selfEntry];
  const v1 = await rosterOf(roomId, host, entries), v2 = await rosterOf(roomId, host, entries, 2, v1), v3 = await rosterOf(roomId, host, entries, 3, v2);
  const v4 = await rosterOf(roomId, host, entries, 4, v3), v5 = await rosterOf(roomId, host, entries, 5, v4);
  agent.recordVerifiedRoster(v5, host.id);
  expect(agent.rosterHighWater()).toBe(5);
  (agent as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => fakeRelay().relay;
  let roster = v3;
  const status = () => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: selfEntry.memberId, ownerId: hostMember,
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: selfEntry.memberId, name: 'Bot', role: 'agent', operatorId: hostMember }],
    devices: [{ id: self.id, memberId: selfEntry.memberId, publicKey: self.publicKey, label: 'bot', admittedAt: 1, ...enc }, listed(host)],
    roster, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  });
  (agent as unknown as { command: (action: string) => Promise<unknown> }).command = async action => action === 'status' ? status() : {};
  writeFileSync(join(agent.dir, 'roster-history.json'), '{not json');
  await expect(relayListenOnce(agent)).rejects.toThrow(/version 3 < minVersion 5/);
  expect(readFileSync(join(agent.dir, 'roster-history.json'), 'utf8')).toBe('{not json');
  // A history that is not the chain any more (only v2 kept): the floor still holds.
  writeFileSync(join(agent.dir, 'roster-history.json'), JSON.stringify([v2]));
  await expect(relayListenOnce(agent)).rejects.toThrow(/version 3 < minVersion 5/);
  // Never made the history even when asked directly.
  expect(() => agent.replaceRosterHistory(v3, host.id)).toThrow('below version 5');
  // The mark unreadable: the run is refused before any roster is looked at.
  writeFileSync(join(agent.dir, 'roster-anchor.json'), '{not json');
  roster = v5;
  await expect(relayListenOnce(agent)).rejects.toThrow(/highest roster version this agent accepted cannot be read/);
}, 30_000);

test('a host bridge stamps a removal with its own time, never the service\'s, and drops an admission the removal ends (R3)', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), newMember = crypto.randomUUID();
  const host = await makeDevice(hostMember), x = await makeDevice(newMember);
  const hostEntry = await entryOf(roomId, host), xEntry = await entryOf(roomId, x);
  const dir = tempDir();
  // 1. The host admits X from its page.
  recordLocalAdmission(dir, { id: x.id, publicKey: x.signPub }, { bound: false }, { role: 'human' }, Date.now() - 10_000);
  const v1 = await rosterOf(roomId, host, [hostEntry]);
  const record = (e: RosterEntry) => ({ ...listed({ id: e.id, signPub: e.sign, memberId: e.memberId }), enc: e.enc, encVersion: e.encVersion, encSig: e.encSig });
  const members = [{ id: hostMember, name: 'Host', role: 'human' }, { id: newMember, name: 'New', role: 'human' }];
  const base = { roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: host.id, memberId: hostMember, ownerId: hostMember, members };
  // 3. The service reports X retired an hour ago (backdated to before the admission).
  const retired = { ...base, devices: [record(hostEntry)], formerDevices: [{ ...listed(x), retiredAt: Date.now() - 3_600_000, revoked: true }] } as unknown as RoomStatus;
  const fromPage = (s: RoomStatus, r?: SignedRoster) => (d: { id: string; publicKey: string; memberId: string }) => localAdmissionBinding(dir, d, s, r) ?? false;
  const v2 = await buildNextHostRoster(retired, host.id, v1, host.sign, Date.now(), 0, fromPage(retired, v1));
  const removal = v2!.body.removed.find(r => r.id === x.id)!;
  expect(removal.at).toBeGreaterThan(Date.now() - 60_000);
  expect(removal.revoked).toBe(true);
  // 4. The service lists X again: it stays out, whatever the times say.
  const back = { ...base, devices: [record(hostEntry), record(xEntry)] } as unknown as RoomStatus;
  const v3 = await buildNextHostRoster(back, host.id, v2!, host.sign, Date.now() + 10, 0, fromPage(back, v2!));
  expect((v3 ?? v2!).body.devices.map(d => d.id)).toEqual([host.id]);
  expect((v3 ?? v2!).body.removed.find(r => r.id === x.id)?.at).toBe(removal.at);
}, 30_000);

test('a roster its host has not renewed for a while holds the bridge: it signs nothing, its outbox waits unsigned, and it all goes out once a newer roster verifies (R5)', async () => {
  const roomId = crypto.randomUUID(), botMember = crypto.randomUUID(), hostMember = crypto.randomUUID(), alexMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, false);
  const self = await bridge.ensureIdentity();
  const host = await makeDevice(hostMember);
  const alex = await deviceAbove(self.id, alexMember);
  const entries = [await entryOf(roomId, host), await entryOf(roomId, alex), await agentEntry(bridge, botMember, 'agent')].sort((a, b) => a.id.localeCompare(b.id));
  const old = await signRoster({ v: 1, room: roomId, version: 1, prev: '', at: Date.now() - ROSTER_STALE_MS - 60_000, host: host.id, devices: entries, removed: [] }, host.sign);
  const renewed = await signRoster({ v: 1, room: roomId, version: 2, prev: await hashRosterBody(old.body), at: Date.now(), host: host.id, devices: entries, removed: [] }, host.sign);
  let roster = old;
  const { relay, enqueued } = fakeRelay();
  (bridge as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => relay;
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: false, deviceId: self.id, memberId: botMember, ownerId: hostMember, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: alexMember, name: 'Alex', role: 'human' }, { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember }],
    devices: [{ id: self.id, memberId: botMember, publicKey: self.publicKey, label: 'bot', admittedAt: 1, session: 's-self' }, listed(host), listed(alex, 's-alex')],
    roster,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const run = startBridge(bridge, status);

  await until(() => run.logs.some(line => line.includes('has not been renewed')), 'the stale roster reported');
  const id = crypto.randomUUID(), taskId = crypto.randomUUID();
  const queued = [`${Date.now()}-${id}.json`, `${Date.now()}-${taskId}.json`];
  writeFileSync(join(bridge.dir, 'outbox', queued[0]!), JSON.stringify({ id, text: 'while the host is away' }));
  writeFileSync(join(bridge.dir, 'outbox', queued[1]!), JSON.stringify({ type: 'task', id: taskId, taskId, change: { title: 'while the host is away' } }));
  const at = run.polls();
  await until(() => run.polls() >= at + 8, 'more passes');
  // Held, it signs nothing: the message and the task wait in the outbox as written, unsigned (src/browser/peers.ts authorHeld).
  for (const file of queued) expect(existsSync(join(bridge.dir, 'outbox', file))).toBe(true);
  expect(bridge.taskOps()).toEqual([]);
  expect(bridge.messages().some(m => m.packet.body.text === 'while the host is away')).toBe(false);
  // Nothing went over the relay, no connection was offered (N1), and the notice was given once.
  expect(enqueued.filter(e => e.kind === 'message')).toEqual([]);
  expect(run.signals).toEqual([]);
  expect(run.logs.filter(line => line.includes('has not been renewed'))).toHaveLength(1);
  // The host renews it: the message that waited goes out, and the roster's device gets an offer.
  roster = renewed;
  await until(() => enqueued.some(e => e.kind === 'message' && e.recipients.includes(alex.id)), 'the waiting message over the relay');
  await until(() => run.signals.includes(alex.id), 'an offer once the hold ends');
  await until(() => bridge.taskOps().length === 1, 'the waiting task signed');
}, 60_000);

test('a bridge refuses a roster dated more than ten minutes ahead of its clock, says so, and takes one within that', async () => {
  const roomId = crypto.randomUUID(), botMember = crypto.randomUUID(), hostMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, false);
  const self = await bridge.ensureIdentity();
  const host = await makeDevice(hostMember);
  const entries = [await entryOf(roomId, host), await agentEntry(bridge, botMember, 'agent')].sort((a, b) => a.id.localeCompare(b.id));
  const ahead = await signRoster({ v: 1, room: roomId, version: 1, prev: '', at: Date.now() + 11 * 60_000, host: host.id, devices: entries, removed: [] }, host.sign);
  const near = await signRoster({ v: 1, room: roomId, version: 1, prev: '', at: Date.now() + 5 * 60_000, host: host.id, devices: entries, removed: [] }, host.sign);
  let roster = ahead;
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: false, deviceId: self.id, memberId: botMember, ownerId: hostMember,
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember }],
    devices: [{ id: self.id, memberId: botMember, publicKey: self.publicKey, label: 'bot', admittedAt: 1, session: 's-self' }, listed(host)],
    roster,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const run = startBridge(bridge, status);
  await until(() => run.logs.some(line => line.includes('ahead of this computer\'s clock')), 'the ahead roster reported');
  expect(existsSync(join(bridge.dir, 'roster-history.json')) ? readFileSync(join(bridge.dir, 'roster-history.json'), 'utf8') : '').not.toContain(ahead.signature);
  roster = near;
  await until(() => existsSync(join(bridge.dir, 'roster-history.json')) && readFileSync(join(bridge.dir, 'roster-history.json'), 'utf8').includes(near.signature), 'the roster within the window kept');
}, 60_000);

test('a person device tells the desktop app\'s page its roster is stale, until a renewed one verifies, and never passes on a trust the service sent', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), deskMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, true);
  const self = await bridge.ensureIdentity();
  const host = await makeDevice(hostMember);
  const deskEntry = await agentEntry(bridge, deskMember, 'human');
  const entries = [await entryOf(roomId, host), deskEntry].sort((a, b) => a.id.localeCompare(b.id));
  const old = await signRoster({ v: 1, room: roomId, version: 1, prev: '', at: Date.now() - ROSTER_STALE_MS - 60_000, host: host.id, devices: entries, removed: [] }, host.sign);
  const renewed = await signRoster({ v: 1, room: roomId, version: 2, prev: await hashRosterBody(old.body), at: Date.now(), host: host.id, devices: entries, removed: [] }, host.sign);
  let roster = old;
  const deskRecord = { ...listed({ id: self.id, signPub: self.publicKey, memberId: deskMember }, 's-desk'), enc: deskEntry.enc, encVersion: deskEntry.encVersion, encSig: deskEntry.encSig };
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: false, deviceId: self.id, memberId: deskMember, ownerId: hostMember,
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: deskMember, name: 'Desk', role: 'human' }],
    devices: [deskRecord, listed(host)],
    roster,
    // What the service has no say in: the page would build its share link from `invite`.
    trust: { unconfirmed: [], waiting: true, invite: 'k=from-the-service&h=' + 'f'.repeat(32) },
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as unknown as RoomStatus);
  const shown = () => { try { return JSON.parse(readFileSync(join(bridge.dir, 'status.json'), 'utf8')) as { roster?: SignedRoster; trust?: unknown }; } catch { return undefined; } };
  startBridge(bridge, status);
  await until(() => shown()?.roster?.body.version === 1, 'the status with the stale roster');
  expect(shown()!.trust).toEqual({ unconfirmed: [], stale: true, held: true });
  roster = renewed;
  await until(() => shown()?.roster?.body.version === 2, 'the status with the renewed roster');
  // Renewed: what the runner itself checked (pageTrust), never `stale` and never the service's invite.
  const renewedTrust = shown()!.trust as { stale?: unknown; invite?: string; ownMember?: string; hostMember?: string };
  expect(renewedTrust).not.toHaveProperty('stale');
  expect(renewedTrust).toMatchObject({ unconfirmed: [], ownMember: deskMember, hostMember });
  expect(renewedTrust.invite).not.toContain('from-the-service');
}, 60_000);

/** A room where the host's roster v2 removed `gone`, while the service keeps serving v1 (the withheld removal). */
async function withheldRemoval(options: { at?: number } = {}) {
  const roomId = crypto.randomUUID(), botMember = crypto.randomUUID(), hostMember = crypto.randomUUID(), alexMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, false);
  const self = await bridge.ensureIdentity();
  const host = await makeDevice(hostMember);
  const alex = await deviceAbove(self.id, alexMember), gone = await deviceAbove(self.id, alexMember);
  const botEntry = await agentEntry(bridge, botMember, 'agent');
  const kept = [await entryOf(roomId, host), await entryOf(roomId, alex), botEntry];
  const v1 = options.at === undefined ? await rosterOf(roomId, host, [...kept, await entryOf(roomId, gone)])
    : await signRoster({ v: 1, room: roomId, version: 1, prev: '', at: options.at, host: host.id, devices: [...kept, await entryOf(roomId, gone)].sort((a, b) => a.id.localeCompare(b.id)), removed: [] }, host.sign);
  const v2 = await signRoster({ v: 1, room: roomId, version: 2, prev: await hashRosterBody(v1.body), at: Date.now(), host: host.id,
    devices: [...kept].sort((a, b) => a.id.localeCompare(b.id)), removed: [{ id: gone.id, at: Date.now(), revoked: true }] }, host.sign);
  const { relay, enqueued } = fakeRelay();
  let onEnvelope: ((envelope: RelayEnvelope, meta: { cursor?: number }) => unknown) | undefined;
  const acked: number[] = [];
  (relay as unknown as { ackCursor: (c: number) => void }).ackCursor = c => { acked.push(c); };
  (bridge as unknown as { createRelayClient: (o: { onEnvelope: typeof onEnvelope }) => Promise<RelayClient> }).createRelayClient = async o => { onEnvelope = o.onEnvelope; return relay; };
  let roster = v1;
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: botMember, ownerId: hostMember, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: alexMember, name: 'Alex', role: 'human' }, { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember }],
    devices: [{ id: self.id, memberId: botMember, publicKey: self.publicKey, label: 'bot', admittedAt: 1, session: 's-self' }, listed(host), listed(alex, 's-alex'), listed(gone, 's-gone')],
    roster,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  /** The host's device (informed) sends anything over the relay: its envelope names v2 by version and hash. */
  const informedEnvelope = async () => encryptRelayEnvelope({ kind: 'some-later-kind' }, {
    room: roomId, from: host.id, id: crypto.randomUUID(), seq: 1, rosterVersion: 2, rosterHash: await hashRosterBody(v2.body), rosterHead: v2.head,
    lane: 'primary', recipients: [botEntry], sign: host.sign,
  });
  /** A device the roster lists (Alex's) claims whatever it likes in its own signed envelope. */
  const insiderEnvelope = async (rosterVersion: number, rosterHash: string, rosterHead?: string) => encryptRelayEnvelope({ kind: 'some-later-kind' }, {
    room: roomId, from: alex.id, id: crypto.randomUUID(), seq: 1, rosterVersion, rosterHash, ...(rosterHead ? { rosterHead } : {}),
    lane: 'primary', recipients: [botEntry], sign: alex.sign,
  });
  const say = (text: string) => { const id = crypto.randomUUID(); writeFileSync(join(bridge.dir, 'outbox', `${Date.now()}-${id}.json`), JSON.stringify({ id, text })); };
  return { bridge, roomId, botEntry, alex, gone, v1, v2, enqueued, acked, status, informedEnvelope, insiderEnvelope, say, envelope: () => onEnvelope, serve: (r: SignedRoster) => { roster = r; } };
}

test('withheld removal: an informed device\'s signed relay envelope moves the bridge to the newer roster, from the room service\'s chain, and the removal takes effect', async () => {
  const room = await withheldRemoval();
  const run = startBridge(room.bridge, room.status, {}, { chain: since => ({ steps: since === 1 ? [{ roster: room.v2 }] : [], complete: true }) });
  await until(() => run.signals.includes(room.gone.id) && !!room.envelope(), 'the bridge connected on v1');
  await room.envelope()!(await room.informedEnvelope(), { cursor: 9 });
  await until(() => run.chainAsks.includes(1), 'the catch-up asked of the room service');
  room.say('after the catch-up');
  await until(() => room.enqueued.some(e => e.kind === 'message'), 'the message over the relay');
  const sent = room.enqueued.find(e => e.kind === 'message')!;
  expect(sent.recipients).toContain(room.alex.id);
  expect(sent.recipients).not.toContain(room.gone.id);
}, 60_000);

test('withheld removal: the room service withholds the chain too, so the bridge stays behind and holds, until the service serves the newer roster', async () => {
  const room = await withheldRemoval();
  const run = startBridge(room.bridge, room.status);
  await until(() => run.signals.includes(room.gone.id) && !!room.envelope(), 'the bridge connected on v1');
  await room.envelope()!(await room.informedEnvelope(), { cursor: 9 });
  await until(() => run.logs.some(line => line.includes('newer than this bridge\'s version 1')), 'the behind notice');
  // Held: the envelope stays unacknowledged, and nothing goes out.
  expect(room.acked).not.toContain(9);
  room.say('while behind');
  const at = run.polls();
  await until(() => run.polls() >= at + 6, 'more passes');
  expect(room.enqueued.filter(e => e.kind === 'message')).toEqual([]);
  const offersBefore = run.signals.length;
  await until(() => run.polls() >= at + 10, 'more passes');
  expect(run.signals.length).toBe(offersBefore);
  // The service serves v2: caught up, and what waited goes out without the removed device.
  room.serve(room.v2);
  await until(() => room.enqueued.some(e => e.kind === 'message'), 'the waiting message');
  expect(room.enqueued.find(e => e.kind === 'message')!.recipients).not.toContain(room.gone.id);
}, 60_000);

test('a runner restarted while behind starts held from the room folder, before it sends or offers anything, until the service serves the newer roster', async () => {
  const room = await withheldRemoval();
  const holdFile = join(room.bridge.dir, 'roster-hold.json');
  const run = startBridge(room.bridge, room.status);
  await until(() => run.signals.includes(room.gone.id) && !!room.envelope(), 'the bridge connected on v1');
  await room.envelope()!(await room.informedEnvelope(), { cursor: 9 });
  await until(() => run.logs.some(line => line.includes("newer than this bridge's version 1")), 'the behind notice');
  expect(JSON.parse(readFileSync(holdFile, 'utf8'))).toMatchObject({ behind: { claim: { v: 2, s: room.v2.head }, failed: expect.any(String) } });
  for (const stop of stops.splice(0)) await stop();
  // Restarted, the service still serving v1 and withholding the chain: held from the first pass.
  room.say('after the restart');
  const again = startBridge(room.bridge, room.status);
  await until(() => again.polls() >= 8, 'passes after the restart');
  expect(again.signals).toEqual([]);
  expect(room.enqueued.filter(e => e.kind === 'message')).toEqual([]);
  await until(() => again.logs.some(line => line.includes("newer than this bridge's version 1")), 'the behind notice again');
  // The service serves v2: caught up, the hold ends and is no longer kept, and what waited goes out without the removed device.
  room.serve(room.v2);
  await until(() => room.enqueued.some(e => e.kind === 'message'), 'the waiting message');
  expect(room.enqueued.find(e => e.kind === 'message')!.recipients).not.toContain(room.gone.id);
  await until(() => !existsSync(holdFile), 'the hold forgotten');
}, 60_000);

test('an insider\'s claim the host did not sign holds nothing: no head, a garbage head, an older head relabelled, or a fork without the host\'s head', async () => {
  const room = await withheldRemoval();
  const run = startBridge(room.bridge, room.status, {}, { chain: () => ({ steps: [], complete: true }) });
  await until(() => run.signals.includes(room.gone.id) && !!room.envelope(), 'the bridge connected on v1');
  const h1 = await hashRosterBody(room.v1.body);
  let cursor = 20;
  for (const envelope of [
    await room.insiderEnvelope(9, 'a'.repeat(64)),
    await room.insiderEnvelope(9, 'a'.repeat(64), 'A'.repeat(88)),
    await room.insiderEnvelope(9, h1, room.v1.head),
    await room.insiderEnvelope(1, 'b'.repeat(64), room.v1.head),
    await room.insiderEnvelope(1, 'b'.repeat(64)),
  ]) await room.envelope()!(envelope, { cursor: ++cursor });
  // Taken as ordinary envelopes, and the bridge keeps working on v1.
  await until(() => room.acked.includes(cursor), 'the envelopes acknowledged');
  room.say('still working');
  await until(() => room.enqueued.some(e => e.kind === 'message'), 'the message over the relay');
  expect(run.logs.filter(line => line.includes('newer than this bridge') || line.includes('another room roster'))).toEqual([]);
  // An unproven newer claim earns one look at the room service from that device, not one per envelope.
  expect(run.chainAsks.length).toBe(1);
}, 60_000);

/** A connection whose channels the test opens, as bridge-runner.test.ts helloRig makes them. */
function openablePc() {
  const sub = <T,>() => ({ handlers: [] as ((v: T) => void)[], subscribe(fn: (v: T) => void) { this.handlers.push(fn); }, fire(v: T) { for (const fn of this.handlers) fn(v); } });
  type Ch = { label: string; readyState: string; bufferedAmount: number; bufferedAmountLowThreshold: number; sent: string[]; send(d: string): void; close(): void;
    stateChanged: ReturnType<typeof sub<string>>; onMessage: ReturnType<typeof sub<string>>; bufferedAmountLow: ReturnType<typeof sub<void>> };
  const pcs: any[] = [];
  const create = () => {
    const pc: any = {
      connectionState: 'connected', iceConnectionState: 'connected', signalingState: 'stable', localDescription: null, remoteDescription: null, closed: false, channels: [] as Ch[],
      onDataChannel: sub<Ch>(), connectionStateChange: sub<string>(), iceConnectionStateChange: sub<string>(),
      onIceCandidate: { subscribe() { return { unSubscribe() {} }; } },
      createDataChannel(label: string) {
        const ch: Ch = { label, readyState: 'connecting', bufferedAmount: 0, bufferedAmountLowThreshold: 0, sent: [],
          send(d) { this.sent.push(d); }, close() { this.readyState = 'closed'; },
          stateChanged: sub<string>(), onMessage: sub<string>(), bufferedAmountLow: sub<void>() };
        pc.channels.push(ch);
        return ch;
      },
      async createOffer() { return { type: 'offer', sdp: fakeSdp('runner1', 'AA') }; },
      async createAnswer() { return { type: 'answer', sdp: fakeSdp('runner1', 'AA') }; },
      async setLocalDescription(d: unknown) { pc.localDescription = d; },
      async setRemoteDescription(d: unknown) { pc.remoteDescription = d; },
      setConfiguration() {},
      async close() { pc.closed = true; pc.connectionState = 'closed'; },
    };
    pcs.push(pc);
    return pc as RTCPeerConnection;
  };
  return { pcs, create };
}
const kindsOf = (sent: string[]) => sent.map(raw => { try { return JSON.parse(raw).kind as unknown; } catch { return undefined; } });

test('L1: held while the catch-up still runs (the soft hold), nothing leaves on a bridge\'s open channel, whatever sends it; once the chain verifies, the hold ends', async () => {
  const room = await withheldRemoval();
  // Only the removed device has a session: the one connection the bridge makes is to it.
  const status = (): RoomStatus => {
    const s = room.status();
    return { ...s, devices: s.devices!.map(d => d.id === room.alex.id ? { id: d.id, memberId: d.memberId, publicKey: d.publicKey, label: d.label, admittedAt: d.admittedAt } : d) } as RoomStatus;
  };
  let release: (answer: unknown) => void = () => {};
  const { pcs, create } = openablePc();
  const run = startBridge(room.bridge, status, { createPeerConnection: create as never }, { chain: () => new Promise(resolve => { release = resolve; }) });
  await until(() => pcs.length >= 1 && !!pcs[0].localDescription && !!room.envelope(), 'the offer to the removed device');
  const pc = pcs[0], [primary, files] = pc.channels;
  const peerSdp = fakeSdp('peer1', 'BB');
  pc.remoteDescription = { type: 'answer', sdp: peerSdp };
  for (const ch of [primary, files]) { ch.readyState = 'open'; ch.stateChanged.fire('open'); }
  await until(() => kindsOf(primary.sent).includes('peer-hello'), 'the hello');
  await answerPeerHello({
    helloText: primary.sent[kindsOf(primary.sent).indexOf('peer-hello')]!, room: room.roomId, self: { id: room.gone.id, sign: room.gone.sign }, selfSession: 's-gone',
    localSdp: peerSdp, remoteSdp: pc.localDescription.sdp, send: (text: string) => primary.onMessage.fire(text),
  });
  await until(() => kindsOf(primary.sent).includes('peer-ready') && kindsOf(primary.sent).length > 2, 'the connection bound');
  // The host's device claims v2 in its signed envelope; the service stalls the chain: the soft hold.
  await room.envelope()!(await room.informedEnvelope(), { cursor: 9 });
  await until(() => run.chainAsks.includes(1), 'the catch-up asked of the room service');
  const before = primary.sent.length;
  expect(() => primary.send('{}')).toThrow();
  expect(() => files.send('{}')).toThrow();
  room.say('while behind');
  const at = run.polls();
  await until(() => run.polls() >= at + 6, 'more passes');
  expect(primary.sent.length).toBe(before);
  expect(pc.closed).toBe(false);
  expect(room.enqueued.filter(e => e.kind === 'message')).toEqual([]);
  // The service sends the chain: caught up, the hold ends, and what waited goes out without the removed device.
  release({ steps: [{ roster: room.v2 }], complete: true });
  await until(() => room.enqueued.some(e => e.kind === 'message'), 'the waiting message');
  expect(room.enqueued.find(e => e.kind === 'message')!.recipients).not.toContain(room.gone.id);
}, 60_000);

test('L2: while behind, a relay envelope from a device the bridge does not trust yet stays unacknowledged (the newer roster may list it); otherwise it is acknowledged', async () => {
  const room = await withheldRemoval();
  const run = startBridge(room.bridge, room.status);
  await until(() => !!room.envelope() && run.polls() >= 2, 'the relay');
  const newcomer = await makeDevice(crypto.randomUUID());
  const fromNewcomer = () => encryptRelayEnvelope({ kind: 'some-later-kind' }, {
    room: room.roomId, from: newcomer.id, id: crypto.randomUUID(), seq: 1, rosterVersion: 2, lane: 'primary', recipients: [room.botEntry], sign: newcomer.sign,
  });
  await room.envelope()!(await fromNewcomer(), { cursor: 5 });
  expect(room.acked).toContain(5);
  await room.envelope()!(await room.informedEnvelope(), { cursor: 9 });
  await until(() => run.logs.some(line => line.includes('newer than this bridge\'s version 1')), 'the behind notice');
  await room.envelope()!(await fromNewcomer(), { cursor: 10 });
  await Bun.sleep(50);
  expect(room.acked).not.toContain(10);
}, 60_000);

test('L3: a bridge whose clock runs two days behind holds when the service serves a newer roster that verifies but is dated ahead, until the clock is right and the roster is accepted', async () => {
  const day = 86_400_000;
  let skew = 2 * day;
  const room = await withheldRemoval({ at: Date.now() - 2 * day });
  const run = startBridge(room.bridge, room.status, { now: () => Date.now() - skew });
  await until(() => run.polls() >= 2, 'the first passes on v1');
  room.serve(room.v2);
  await until(() => run.logs.some(line => line.includes('ahead of this computer\'s clock')), 'the ahead notice');
  room.say('while the clock is wrong');
  const at = run.polls();
  await until(() => run.polls() >= at + 6, 'more passes');
  expect(room.enqueued.filter(e => e.kind === 'message')).toEqual([]);
  // The clock is set right: v2 is accepted, and what waited goes out without the removed device.
  skew = 0;
  await until(() => room.enqueued.some(e => e.kind === 'message'), 'the waiting message');
  expect(room.enqueued.find(e => e.kind === 'message')!.recipients).not.toContain(room.gone.id);
}, 60_000);

test('M1 (a documented limit): a stateless agent keeps no floor, so a room service that withholds its sealed state and shows an older roster that lists it within the staleness window is believed; minRosterVersion from outside prevents it', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), agentMember = crypto.randomUUID(), goneMember = crypto.randomUUID();
  const host = await makeDevice(hostMember), gone = await makeDevice(goneMember);
  const maker = new BrowserAgent(tempDir(), origin, roomId);
  const secret = await maker.exportKeySecret(host.id.slice(0, 32));
  const stateless = () => BrowserAgent.fromEnvSecret(secret, roomId);
  const probe = stateless(), me = await probe.ensureIdentity();
  const agentRow = { ...await agentEntry(probe, agentMember, 'agent'), operatorId: hostMember };
  const devices = [await entryOf(roomId, host), agentRow, await entryOf(roomId, gone)].sort((a, b) => a.id.localeCompare(b.id));
  const day = 86_400_000, now = Date.now();
  // v4 (two days old) lists `gone`; v5, a day old, removed it, and the service never shows it.
  const v4 = await signRoster({ v: 1, room: roomId, version: 4, prev: 'a'.repeat(64), at: now - 2 * day, host: host.id, devices, removed: [] }, host.sign);
  const record = (e: RosterEntry, session?: string) => ({ id: e.id, publicKey: e.sign, label: 'd', memberId: e.memberId, admittedAt: 1, enc: e.enc, encVersion: e.encVersion, encSig: e.encSig, ...(session ? { session } : {}) });
  const status = {
    roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: me.id, memberId: agentMember, ownerId: hostMember, relayUrl: 'ws://relay.invalid',
    settings: { floor: 'open' },
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: agentMember, name: 'Bot', role: 'agent', operatorId: hostMember }, { id: goneMember, name: 'Gone', role: 'human' }],
    devices: devices.map(e => record(e, e.id === gone.id ? 's-gone' : undefined)), roster: v4,
  };
  const sentTo: string[][] = [];
  const serviced = () => {
    const agent = stateless();
    (agent as any).command = async (action: string) => {
      if (action === 'status') return structuredClone(status);
      if (action === 'roster-chain') throw Object.assign(new Error('not found'), { status: 404 });
      return {};
    };
    (agent as any).createRelayClient = async (opts: any) => ({
      getSealedState: async () => ({}), putSealedState: async () => {}, drainOnce: async () => ({ frames: [] }), start() {}, stop() {}, ackCursor() {},
      enqueuePacket(_packet: unknown, o: any) { sentTo.push(o.recipients.map((r: RosterEntry) => r.id)); queueMicrotask(() => opts.onAccepted?.()); return 'x'; },
    });
    return agent;
  };
  // The documented limit (SECURITY.md, the bridge guide): the removal can take up to the staleness window to reach it.
  const res = await relaySendOnce(serviced(), { text: 'plan for tomorrow', requestId: crypto.randomUUID(), waitReceiptMs: 0 });
  expect(res).toMatchObject({ accepted: true });
  expect(sentTo).toEqual([expect.arrayContaining([gone.id])]);
  // The minimum roster version passed from outside refuses the older roster, and nothing is sent.
  const err = await relaySendOnce(serviced(), { text: 'plan for tomorrow', requestId: crypto.randomUUID(), waitReceiptMs: 0, minRosterVersion: 5 }).catch(e => e as Error & { code?: string });
  expect((err as Error & { code?: string }).code).toBe('INVALID_ROSTER');
  expect(sentTo.length).toBe(1);
}, 30_000);

test('F4: board and retraction operations relayed to the bridge verify against the roster\'s signer, never the room service\'s device records', async () => {
  const roomId = crypto.randomUUID(), botMember = crypto.randomUUID(), hostMember = crypto.randomUUID(), alexMember = crypto.randomUUID(), ghostMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, false);
  const self = await bridge.ensureIdentity();
  const host = await makeDevice(hostMember), alex = await makeDevice(alexMember), ghost = await makeDevice(ghostMember);
  const botEntry = await agentEntry(bridge, botMember, 'agent');
  const roster = await rosterOf(roomId, host, [await entryOf(roomId, host), await entryOf(roomId, alex), botEntry]);
  const { relay } = fakeRelay();
  let onEnvelope: ((envelope: RelayEnvelope, meta: { cursor?: number }) => unknown) | undefined;
  (bridge as unknown as { createRelayClient: (o: { onEnvelope: typeof onEnvelope }) => Promise<RelayClient> }).createRelayClient = async o => { onEnvelope = o.onEnvelope; return relay; };
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: botMember, ownerId: hostMember, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: alexMember, name: 'Alex', role: 'human' }, { id: ghostMember, name: 'Ghost', role: 'human' },
      { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember }],
    // The service lists a ghost the roster does not: its signed operations count for nothing.
    devices: [{ id: self.id, memberId: botMember, publicKey: self.publicKey, label: 'bot', admittedAt: 1, session: 's-self' }, listed(host), listed(alex), listed(ghost)],
    roster,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const run = startBridge(bridge, status);
  await until(() => !!onEnvelope && run.polls() >= 3, 'the relay');
  const signed = async (dev: Dev, body: Record<string, unknown>) => ({ body, signature: await dev.sign(body) });
  const ghostTask = await signed(ghost, taskBody({ roomId, deviceId: ghost.id, memberId: ghostMember, change: { title: 'from the ghost' } }) as unknown as Record<string, unknown>);
  const alexTask = await signed(alex, taskBody({ roomId, deviceId: alex.id, memberId: alexMember, change: { title: 'from alex' } }) as unknown as Record<string, unknown>);
  const retract = (dev: Dev) => signed(dev, { kind: 'retract', roomId, id: crypto.randomUUID(), deviceId: dev.id, memberId: dev.memberId, at: Date.now(), target: crypto.randomUUID() });
  const ghostRetract = await retract(ghost), alexRetract = await retract(alex);
  const fromAlex = async (packet: unknown) => encryptRelayEnvelope(packet, {
    room: roomId, from: alex.id, id: crypto.randomUUID(), seq: 1, rosterVersion: 1, lane: 'primary', recipients: [botEntry], sign: alex.sign,
  });
  await onEnvelope!(await fromAlex({ kind: 'board', roomId, ops: [ghostTask, alexTask] }), { cursor: 1 });
  await onEnvelope!(await fromAlex({ kind: 'retractions', roomId, ops: [ghostRetract, alexRetract] }), { cursor: 2 });
  await until(() => bridge.taskOps().length > 0 && bridge.retractOps().length > 0, 'the operations taken');
  await Bun.sleep(100);
  expect(bridge.taskOps().map(p => p.body.deviceId)).toEqual([alex.id]);
  expect(bridge.retractOps().map(p => p.body.deviceId)).toEqual([alex.id]);
}, 60_000);

test('vote attribution: a decision or vote counts for the member the verified roster binds its signing device to; one claiming another member is refused, never re-attributed, whatever the room service lists', async () => {
  const roomId = crypto.randomUUID(), botMember = crypto.randomUUID(), hostMember = crypto.randomUUID(), alexMember = crypto.randomUUID(), ghostMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, false);
  const self = await bridge.ensureIdentity();
  const host = await makeDevice(hostMember), alex = await makeDevice(alexMember);
  const botEntry = await agentEntry(bridge, botMember, 'agent');
  const roster = await rosterOf(roomId, host, [await entryOf(roomId, host), await entryOf(roomId, alex), botEntry]);
  const { relay } = fakeRelay();
  let onEnvelope: ((envelope: RelayEnvelope, meta: { cursor?: number }) => unknown) | undefined;
  (bridge as unknown as { createRelayClient: (o: { onEnvelope: typeof onEnvelope }) => Promise<RelayClient> }).createRelayClient = async o => { onEnvelope = o.onEnvelope; return relay; };
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: botMember, ownerId: hostMember, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: alexMember, name: 'Alex', role: 'human' }, { id: ghostMember, name: 'Ghost', role: 'human' },
      { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember }],
    // The room service lists Alex's device under another member: that is never whom its votes count for.
    devices: [{ id: self.id, memberId: botMember, publicKey: self.publicKey, label: 'bot', admittedAt: 1, session: 's-self' }, listed(host), listed({ ...alex, memberId: ghostMember })],
    roster,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const run = startBridge(bridge, status);
  await until(() => !!onEnvelope && run.polls() >= 3, 'the relay');
  const signed = async (body: DecisionBody | VoteBody) => ({ body, signature: await alex.sign(body) });
  const room = { ownerId: hostMember, members: [{ id: hostMember }, { id: alexMember }, { id: ghostMember }] };
  const genuine = openDecision({ roomId, deviceId: alex.id, memberId: alexMember, question: 'Ship it?', options: ['Yes', 'No'] });
  // Signed by Alex's device, claiming the member the service lists it under.
  const asGhost = openDecision({ roomId, deviceId: alex.id, memberId: ghostMember, question: 'Ghost’s?', options: ['Yes', 'No'] });
  const open = foldDecisions([genuine], room)[0]!;
  const vote = castVote({ roomId, deviceId: alex.id, memberId: alexMember }, open, 'o1');
  const voteAsHost = castVote({ roomId, deviceId: alex.id, memberId: hostMember }, open, 'o2');
  const voteAsGhost = castVote({ roomId, deviceId: alex.id, memberId: ghostMember }, open, 'o2');
  const ops = [await signed(genuine), await signed(asGhost), await signed(voteAsHost), await signed(voteAsGhost), await signed(vote)];
  await onEnvelope!(await encryptRelayEnvelope({ kind: 'decisions', roomId, ops }, {
    room: roomId, from: alex.id, id: crypto.randomUUID(), seq: 1, rosterVersion: 1, lane: 'primary', recipients: [botEntry], sign: alex.sign,
  }), { cursor: 1 });
  await until(() => bridge.decisionOps().length >= 2, 'the decision taken');
  await Bun.sleep(100);
  expect(bridge.decisionOps().map(p => [p.body.kind, p.body.id, p.body.memberId])).toEqual([['decision', genuine.id, alexMember], ['vote', vote.id, alexMember]]);
  // One vote, Alex's: the forged ones neither count nor become Alex's.
  expect(bridge.decisions().find(d => d.id === genuine.decisionId)?.votes.map(v => v.memberId)).toEqual([alexMember]);
}, 60_000);

test('re-close bound: a member reusing a counted vote’s id leaves the bridge’s close standing, so it signs one close, not one per pass; a counted member’s own later vote reopens it once, and the bridge closes it again counting that vote', async () => {
  const roomId = crypto.randomUUID(), botMember = crypto.randomUUID(), hostMember = crypto.randomUUID(), alexMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, false);
  const self = await bridge.ensureIdentity();
  // Alex's device id sorts below the host's, so under a bare-id lookup its reused id would win the tie (the attack's best case).
  const host = await makeDevice(hostMember);
  let alex = await makeDevice(alexMember);
  while (alex.id > host.id) alex = await makeDevice(alexMember);
  const botEntry = await agentEntry(bridge, botMember, 'agent');
  const roster = await rosterOf(roomId, host, [await entryOf(roomId, host), await entryOf(roomId, alex), botEntry]);
  const { relay } = fakeRelay();
  let onEnvelope: ((envelope: RelayEnvelope, meta: { cursor?: number }) => unknown) | undefined;
  (bridge as unknown as { createRelayClient: (o: { onEnvelope: typeof onEnvelope }) => Promise<RelayClient> }).createRelayClient = async o => { onEnvelope = o.onEnvelope; return relay; };
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: botMember, ownerId: hostMember, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: alexMember, name: 'Alex', role: 'human' }, { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember }],
    devices: [{ id: self.id, memberId: botMember, publicKey: self.publicKey, label: 'bot', admittedAt: 1, session: 's-self' }, listed(host), listed(alex)],
    roster,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  // The agent's own open decision, already in its log.
  const asked = openDecision({ roomId, deviceId: self.id, memberId: botMember, question: 'Ship it?', options: ['Yes', 'No'] });
  writeFileSync(join(bridge.dir, 'decisions.json'), JSON.stringify([{ body: asked, signature: await bridge.sign(asked), seq: 1 }]));
  const room = { ownerId: hostMember, members: [{ id: hostMember }, { id: alexMember }, { id: botMember, role: 'agent' as const, operatorId: hostMember }] };
  const open = foldDecisions([asked], room)[0]!;
  const hostVote = castVote({ roomId, deviceId: host.id, memberId: hostMember }, open, 'o1');
  const alexVote = castVote({ roomId, deviceId: alex.id, memberId: alexMember }, open, 'o1');
  let seq = 0;
  const relayed = async (bodies: { body: DecisionBody | VoteBody; by: Dev }[]) => onEnvelope!(await encryptRelayEnvelope({ kind: 'decisions', roomId, ops: await Promise.all(bodies.map(async ({ body, by }) => ({ body, signature: await by.sign(body) }))) }, {
    room: roomId, from: alex.id, id: crypto.randomUUID(), seq: ++seq, rosterVersion: 1, lane: 'primary', recipients: [botEntry], sign: alex.sign,
  }), { cursor: seq });
  const closes = () => bridge.decisionOps().filter(p => p.body.kind === 'decision' && p.body.decisionId === asked.decisionId && p.body.state === 'closed');
  const run = startBridge(bridge, status);
  await until(() => !!onEnvelope && run.polls() >= 3, 'the relay');
  // Both people vote Yes: the result can no longer change, so the agent closes it.
  await relayed([{ body: hostVote, by: host }, { body: alexVote, by: alex }]);
  await until(() => closes().length === 1, 'the close');
  expect(bridge.decisions().find(d => d.id === asked.decisionId)).toMatchObject({ state: 'closed', verified: true });
  // The round-3 attack: Alex signs a vote on a throwaway decision of its own, reusing the id of the host's counted vote.
  const throwaway = openDecision({ roomId, deviceId: alex.id, memberId: alexMember, question: 'Throwaway', options: ['A', 'B'] });
  const reused = { ...castVote({ roomId, deviceId: alex.id, memberId: alexMember }, foldDecisions([throwaway], room)[0]!, 'o1'), id: hostVote.id };
  await relayed([{ body: throwaway, by: alex }, { body: reused, by: alex }]);
  await until(() => bridge.decisionOps().some(p => p.body.id === reused.id && p.body.memberId === alexMember), 'the reused id taken');
  // Many passes later: still the one close, and the decision still shows closed.
  const after = run.polls();
  await until(() => run.polls() >= after + 15, 'more passes');
  expect(closes()).toHaveLength(1);
  expect(bridge.decisions().find(d => d.id === asked.decisionId)).toMatchObject({ state: 'closed', verified: true });
  // A counted member's own newer vote sets the close aside (the close rule as on main: a close pins each person's latest
  // vote), so the bridge closes it again, once, counting the change.
  const changed = castVote({ roomId, deviceId: host.id, memberId: hostMember }, open, 'o2', '', 2);
  await relayed([{ body: changed, by: host }]);
  await until(() => closes().length === 2, 'the close after the change');
  const later = run.polls();
  await until(() => run.polls() >= later + 15, 'more passes');
  expect(closes()).toHaveLength(2);
  expect(bridge.decisions().find(d => d.id === asked.decisionId)).toMatchObject({ state: 'closed', verified: true, uncounted: 0 });
  expect((closes().at(-1)!.body as DecisionBody).counted).toContainEqual({ vote: changed.id, hash: decisionOpHash(changed), memberId: hostMember, optionId: 'o2' });
}, 60_000);

test('a bridge closes the decisions of the member its verified roster gives it, whatever member the room service names', async () => {
  const roomId = crypto.randomUUID(), botMember = crypto.randomUUID(), hostMember = crypto.randomUUID(), alexMember = crypto.randomUUID();
  const serviceMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, false);
  const self = await bridge.ensureIdentity();
  const host = await makeDevice(hostMember), alex = await makeDevice(alexMember);
  const botEntry = await agentEntry(bridge, botMember, 'agent');
  const roster = await rosterOf(roomId, host, [await entryOf(roomId, host), await entryOf(roomId, alex), botEntry]);
  const { relay } = fakeRelay();
  let onEnvelope: ((envelope: RelayEnvelope, meta: { cursor?: number }) => unknown) | undefined;
  (bridge as unknown as { createRelayClient: (o: { onEnvelope: typeof onEnvelope }) => Promise<RelayClient> }).createRelayClient = async o => { onEnvelope = o.onEnvelope; return relay; };
  // The service names this device another member than the roster does.
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: serviceMember, ownerId: hostMember, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: alexMember, name: 'Alex', role: 'human' }, { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember },
      { id: serviceMember, name: 'Other', role: 'agent', operatorId: hostMember }],
    devices: [{ id: self.id, memberId: serviceMember, publicKey: self.publicKey, label: 'bot', admittedAt: 1, session: 's-self' }, listed(host), listed(alex)],
    roster,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const room = { ownerId: hostMember, members: [{ id: hostMember }, { id: alexMember }, { id: botMember, role: 'agent' as const, operatorId: hostMember }] };
  // One open decision of the roster's member, one of the service's.
  const mine = openDecision({ roomId, deviceId: self.id, memberId: botMember, question: 'Ship it?', options: ['Yes', 'No'] });
  const theirs = openDecision({ roomId, deviceId: self.id, memberId: serviceMember, question: 'Theirs?', options: ['Yes', 'No'] });
  writeFileSync(join(bridge.dir, 'decisions.json'), JSON.stringify([{ body: mine, signature: await bridge.sign(mine), seq: 1 }, { body: theirs, signature: await bridge.sign(theirs), seq: 2 }]));
  const votes = (d: DecisionBody) => [host, alex].map(by => ({ body: castVote({ roomId, deviceId: by.id, memberId: by === host ? hostMember : alexMember }, foldDecisions([d], room)[0]!, 'o1'), by }));
  const all = [...votes(mine), ...votes(theirs)];
  const run = startBridge(bridge, status);
  await until(() => !!onEnvelope && run.polls() >= 3, 'the relay');
  await onEnvelope!(await encryptRelayEnvelope({ kind: 'decisions', roomId, ops: await Promise.all(all.map(async ({ body, by }) => ({ body, signature: await by.sign(body) }))) }, {
    room: roomId, from: alex.id, id: crypto.randomUUID(), seq: 1, rosterVersion: 1, lane: 'primary', recipients: [botEntry], sign: alex.sign,
  }), { cursor: 1 });
  const closes = (d: DecisionBody) => bridge.decisionOps().filter(p => p.body.kind === 'decision' && p.body.decisionId === d.decisionId && p.body.state === 'closed');
  await until(() => closes(mine).length === 1, 'its own decision closed');
  expect(closes(mine)[0]!.body.memberId).toBe(botMember);
  const after = run.polls();
  await until(() => run.polls() >= after + 5, 'more passes');
  expect(closes(theirs)).toHaveLength(0);
}, 60_000);

test('a bridge that never held a roster for the room opens its workspace, as before rosters; one waiting on a host pin does not (review round 5)', async () => {
  for (const pinned of [false, true]) {
    const roomId = crypto.randomUUID(), botMember = crypto.randomUUID(), hostMember = crypto.randomUUID();
    const bridge = await lowestAgent(roomId, false);
    const self = await bridge.ensureIdentity();
    const host = await makeDevice(hostMember);
    const opened: string[] = [];
    const status = (): RoomStatus => ({
      roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: botMember, ownerId: hostMember,
      members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember }],
      devices: [{ id: self.id, memberId: botMember, publicKey: self.publicKey, label: 'bot', admittedAt: 1, session: 's-self' }, listed(host)],
      settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
    } as RoomStatus);
    const run = startBridge(bridge, status, {
      vfsEnabled: true,
      openVfsRuntime: async o => { opened.push(o.selfDeviceId); throw new Error('stopped here by the test'); },
      ...(pinned ? { hostPin: host.id.slice(0, 32) } : {}),
    });
    if (pinned) {
      await until(() => run.polls() >= 8, 'passes');
      expect(opened).toEqual([]);
    } else {
      await until(() => opened.length > 0, 'the workspace opened');
      expect(opened[0]).toBe(self.id);
    }
    for (const stop of stops.splice(0)) await stop();
  }
}, 60_000);

test('F7: a host bridge\'s removal holds whatever the room service does: resolved from its own roster when asked, the next roster removes the member\'s devices and nobody else, and the bridge says the service still lists one', async () => {
  const roomId = crypto.randomUUID(), deskMember = crypto.randomUUID(), guestMember = crypto.randomUUID(), alexMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, true);
  const self = await bridge.ensureIdentity();
  const guest = await makeDevice(guestMember), guestPhone = await makeDevice(guestMember), alex = await makeDevice(alexMember);
  const deskEntry = await agentEntry(bridge, deskMember, 'human'), guestEntry = await entryOf(roomId, guest);
  const phoneEntry = await entryOf(roomId, guestPhone), alexEntry = await entryOf(roomId, alex);
  const v1 = await signRoster({ v: 1, room: roomId, version: 1, prev: '', at: Date.now(), host: self.id,
    devices: [deskEntry, guestEntry, phoneEntry, alexEntry].sort((a, b) => a.id.localeCompare(b.id)), removed: [] }, v => bridge.sign(v));
  bridge.recordVerifiedRoster(v1, self.id);
  const record = (e: RosterEntry, memberId = e.memberId) => ({ ...listed({ id: e.id, signPub: e.sign, memberId }, 's'), enc: e.enc, encVersion: e.encVersion, encSig: e.encSig });
  // The page asked the local API to remove the member (local-api.ts): resolved now, from the roster this host verified.
  recordLocalRemoval(bridge.dir, self.id, { memberId: guestMember }, v1);
  expect(JSON.parse(readFileSync(join(bridge.dir, 'removals.json'), 'utf8')).map((r: { id: string }) => r.id).sort()).toEqual([guest.id, guestPhone.id].sort());
  // A service that ignores `remove`: it keeps listing the guest's laptop, leaves the guest's phone out of its list, and
  // names Alex's honest device as the removed member's.
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: deskMember, ownerId: deskMember,
    members: [{ id: deskMember, name: 'Desk', role: 'human' }, { id: guestMember, name: 'Guest', role: 'human' }, { id: alexMember, name: 'Alex', role: 'human' }],
    devices: [record(deskEntry), record(guestEntry), record(alexEntry, guestMember)], roster: v1,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const run = startBridge(bridge, status);
  await until(() => run.published.length > 0, 'the next roster');
  const next = run.published.at(-1)!;
  expect(next.body.version).toBe(2);
  // Both of the guest's devices are removed and revoked; Alex's device is not, whatever the service names it under.
  expect(next.body.devices.some(d => d.id === alex.id) || !next.body.removed.some(r => r.id === alex.id)).toBe(true);
  expect(next.body.removed.some(r => r.id === alex.id)).toBe(false);
  expect(next.body.devices.some(d => d.id === guest.id || d.id === guestPhone.id)).toBe(false);
  expect([...next.body.removed].sort((a, b) => a.id.localeCompare(b.id))).toEqual([guest.id, guestPhone.id].sort().map(id => ({ id, at: expect.any(Number), revoked: true, cut: true, memberId: guestMember, person: true })));
  expect((await verifyRoster(next, { roomId, previous: v1, expectedHostPin: self.id })).ok).toBe(true);
  await until(() => run.logs.some(line => line.includes(`still lists device ${guest.id.slice(0, 8)}`)), 'the warning');
}, 60_000);

/** The entry as a host on an older release lists it: without a capability statement (src/browser/relay-crypto.ts, DeviceCapability). */
const uncapped = ({ cap: _cap, ...entry }: RosterEntry): RosterEntry => entry;

test('member updated first: a bridge holding a roster from a host on an older release trusts nobody by it; the updated host\'s roster lists devices by their capability, and one without it waits and gets nothing', async () => {
  const roomId = crypto.randomUUID(), botMember = crypto.randomUUID(), hostMember = crypto.randomUUID(), alexMember = crypto.randomUUID(), carolMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, false);
  const self = await bridge.ensureIdentity();
  const host = await makeDevice(hostMember);
  const alex = await deviceAbove(self.id, alexMember), carol = await deviceAbove(self.id, carolMember);
  const botEntry = await agentEntry(bridge, botMember, 'agent');
  const hostEntry = await entryOf(roomId, host), alexEntry = await entryOf(roomId, alex), carolEntry = await entryOf(roomId, carol);
  // From the host before it updated: no statements, no admission times.
  const v1 = await rosterOf(roomId, host, [uncapped(hostEntry), uncapped(alexEntry), uncapped(carolEntry), uncapped(botEntry)]);
  let roster = v1;
  const { relay, enqueued } = fakeRelay();
  (bridge as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => relay;
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: botMember, ownerId: hostMember, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: alexMember, name: 'Alex', role: 'human' }, { id: carolMember, name: 'Carol', role: 'human' }, { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember }],
    devices: [
      { id: self.id, memberId: botMember, publicKey: self.publicKey, label: 'bot', admittedAt: 1, session: 's-self', enc: botEntry.enc, encVersion: botEntry.encVersion, encSig: botEntry.encSig, cap: botEntry.cap },
      listed(host), listed(alex, 's-alex'), listed(carol, 's-carol'),
    ],
    roster,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const run = startBridge(bridge, status);
  const recipients = () => new Set(enqueued.flatMap(e => e.recipients));
  await until(() => run.logs.some(line => line.includes('without a capability statement')), 'the notice');
  const id = crypto.randomUUID();
  writeFileSync(join(bridge.dir, 'outbox', `${Date.now()}-${id}.json`), JSON.stringify({ id, text: 'members only' }));
  const settled = run.polls();
  await until(() => run.polls() >= settled + 6, 'more passes');
  expect(run.signals).toEqual([]);
  expect(recipients().size).toBe(0);
  expect(run.logs.filter(line => line.includes('without a capability statement'))).toHaveLength(1);
  // The host updates: its roster lists Carol (who updated too) and keeps Alex waiting with the time it gives.
  const timed = (e: RosterEntry, at: number) => ({ ...e, admittedAt: at });
  const listedNow = [timed(hostEntry, 1000), timed(carolEntry, 3000), timed(botEntry, 4000)], waiting = [timed(uncapped(alexEntry), 2000)];
  roster = await signRoster({
    v: 1, room: roomId, version: 2, prev: await hashRosterBody(v1.body), at: Date.now(), host: host.id,
    devices: [...listedNow].sort((a, b) => a.id.localeCompare(b.id)), removed: [], waiting,
    memberJoins: nextMemberJoins(undefined, [...listedNow, ...waiting]).memberJoins,
  }, host.sign);
  await until(() => run.signals.includes(carol.id), 'an offer to the device with the capability');
  await until(() => enqueued.some(e => e.kind === 'message' && e.recipients.includes(carol.id)), 'the message to it');
  const after = run.polls();
  await until(() => run.polls() >= after + 5, 'more passes');
  expect(run.signals).not.toContain(alex.id);
  expect(recipients().has(alex.id)).toBe(false);
}, 60_000);

test('a one-shot run refuses to send or read by a roster from a host on an older release, and says why', async () => {
  const roomId = crypto.randomUUID(), botMember = crypto.randomUUID(), hostMember = crypto.randomUUID();
  const host = await makeDevice(hostMember);
  const agent = new BrowserAgent(tempDir(), origin, roomId);
  const self = await agent.ensureIdentity();
  const botEntry = await agentEntry(agent, botMember, 'agent');
  const old = await rosterOf(roomId, host, [uncapped(await entryOf(roomId, host)), uncapped(botEntry)]);
  (agent as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => fakeRelay().relay;
  const enc = await agent.encBinding();
  const profiles: unknown[] = [];
  (agent as unknown as { command: (action: string, payload?: unknown) => Promise<unknown> }).command = async (action, payload) => {
    if (action === 'profile') profiles.push(payload);
    return action === 'status' ? {
      roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: botMember, ownerId: hostMember, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
      members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember }],
      devices: [{ id: self.id, memberId: botMember, publicKey: self.publicKey, label: 'bot', admittedAt: 1, enc: enc.enc, encVersion: enc.encVersion, encSig: enc.encSig }, listed(host)],
      roster: old,
    } : {};
  };
  await expect(relayListenOnce(agent)).rejects.toMatchObject({ code: 'ROSTER_WITHOUT_CAPABILITY' });
  // It still shows the service its statement, so the host lists it once it updates.
  expect(profiles).toEqual([expect.objectContaining({ cap: enc.cap })]);
}, 30_000);

test('host updated first: a host bridge keeps a device without a capability statement waiting with its time, refuses forged, other rooms\' and other devices\' statements, and lists it again without a new admission once it shows its own', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), guestMember = crypto.randomUUID();
  const host = await makeDevice(hostMember), guest = await makeDevice(guestMember), other = await makeDevice(guestMember);
  const hostEntry = await entryOf(roomId, host), guestEntry = await entryOf(roomId, guest);
  // The roster from before this release, from this host itself.
  const old = await rosterOf(roomId, host, [uncapped(hostEntry), uncapped(guestEntry)], 1, undefined);
  const record = (e: RosterEntry, cap?: unknown) => ({ ...listed({ id: e.id, signPub: e.sign, memberId: e.memberId }), enc: e.enc, encVersion: e.encVersion, encSig: e.encSig, ...(cap ? { cap } : {}) });
  const status = (guestCap?: unknown, hostCap: unknown = hostEntry.cap) => ({
    roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: host.id, memberId: hostMember, ownerId: hostMember,
    members: [{ id: hostMember, name: 'Host', role: 'human', joinedAt: 1000 }, { id: guestMember, name: 'Guest', role: 'human', joinedAt: 2000 }],
    devices: [record(hostEntry, hostCap), record(guestEntry, guestCap)],
  } as unknown as RoomStatus);
  const notAdmitted = () => false;
  // A host whose own statement the service does not relay, and that was given none, publishes nothing.
  expect(await buildNextHostRoster(status(undefined, null), host.id, old, host.sign, 50_000, undefined, notAdmitted)).toBeUndefined();
  const v2 = (await buildNextHostRoster(status(), host.id, old, host.sign, 50_000, undefined, notAdmitted))!;
  expect(v2.body.devices.map(d => d.id)).toEqual([host.id]);
  expect(v2.body.waiting).toEqual([expect.objectContaining({ id: guest.id, memberId: guestMember })]);
  const guestTime = v2.body.waiting![0]!.admittedAt;
  expect(typeof guestTime).toBe('number');
  // Forged (edited), for another room, another device's, or signed by the host for it: still waiting, nothing new to sign.
  for (const bad of [{ ...guestEntry.cap!, at: guestEntry.cap!.at + 1 },
    await signDeviceCapability(guest.sign, { room: crypto.randomUUID(), deviceId: guest.id, enc: guest.encPub, encVersion: 1, at: 1 }),
    (await entryOf(roomId, other)).cap, hostEntry.cap,
    await signDeviceCapability(host.sign, { room: roomId, deviceId: guest.id, enc: guest.encPub, encVersion: 1, at: 1 })]) {
    expect(await buildNextHostRoster(status(bad), host.id, v2, host.sign, 60_000, undefined, notAdmitted)).toBeUndefined();
  }
  // Its own statement: listed again, the same time and member, with no admission at all.
  const v3 = (await buildNextHostRoster(status(guestEntry.cap), host.id, v2, host.sign, 60_000, undefined, notAdmitted))!;
  expect(v3.body.devices.find(d => d.id === guest.id)).toMatchObject({ admittedAt: guestTime, memberId: guestMember, cap: guestEntry.cap });
  expect(v3.body.waiting).toBeUndefined();
  // The service dropping it again changes nothing: the roster carries it.
  expect(await buildNextHostRoster(status(undefined), host.id, v3, host.sign, 61_000, undefined, notAdmitted)).toBeUndefined();
});

test('upgrade from the released format: a member bridge holding a host roster from before this release trusts and sends nothing and says it waits; the updated host lists itself and keeps the rest waiting with the service\'s join times, taken once; each device is listed once it shows its statement; an old-format roster is refused after', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), aliceMember = crypto.randomUUID(), botMember = crypto.randomUUID(), carolMember = crypto.randomUUID();
  // This bridge is the desktop app of Alice, a member with a second device; the host's member operates an agent; Carol never updates.
  const bridge = await lowestAgent(roomId, true);
  const self = await bridge.ensureIdentity();
  const host = await makeDevice(hostMember);
  const alex2 = await deviceAbove(self.id, aliceMember), bot = await deviceAbove(self.id, botMember, 'agent', hostMember), carol = await deviceAbove(self.id, carolMember);
  const selfEntry = await agentEntry(bridge, aliceMember, 'human');
  const [hostEntry, alex2Entry, botEntry, carolEntry] = await Promise.all([host, alex2, bot, carol].map(d => entryOf(roomId, d)));
  // The kept rosters, as the released code writes them (roster-history.json: no head mark or head, times, member record
  // or statements).
  const released = [selfEntry, hostEntry, alex2Entry, botEntry, carolEntry].map(uncapped);
  const v4 = await legacyOf(roomId, host, released, 4, Date.now() + 4);
  const v5 = await legacyOf(roomId, host, released, 5, Date.now() + 5, v4);
  expect(v5.body.memberJoins).toBeUndefined();
  expect(v5.body.hv).toBeUndefined();
  writeFileSync(join(bridge.dir, 'roster-history.json'), JSON.stringify([v4, v5]));

  // The host's side (buildNextHostRoster, as its bridge runs it): the service's times, taken once and never later than v5.
  const later = v5.body.at + 3_600_000;
  const record = (e: RosterEntry, cap?: unknown) => ({ ...listed({ id: e.id, signPub: e.sign, memberId: e.memberId }, `s-${e.id.slice(0, 4)}`), enc: e.enc, encVersion: e.encVersion, encSig: e.encSig, ...(cap ? { cap } : {}) });
  const hostView = (caps: Record<string, unknown>, aliceJoined: number) => ({
    roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: host.id, memberId: hostMember, ownerId: hostMember,
    members: [{ id: hostMember, name: 'Host', role: 'human', joinedAt: 2000 }, { id: aliceMember, name: 'Alice', role: 'human', joinedAt: aliceJoined },
      { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember, joinedAt: 3000 }, { id: carolMember, name: 'Carol', role: 'human' }],
    // The service has no time at all for Carol: none on her member record, none on her device's.
    devices: [hostEntry, selfEntry, alex2Entry, botEntry, carolEntry].map(e => record(uncapped(e), caps[e.id]))
      .map(d => (d.id === carol.id ? (({ admittedAt: _a, ...rest }) => rest)(d) : d)),
  } as unknown as RoomStatus);
  const notAdmitted = () => false;
  const v6 = (await buildNextHostRoster(hostView({}, later), host.id, v5, host.sign, Date.now() + 1000, undefined, notAdmitted, hostEntry.cap))!;
  expect((await verifyRoster(v6, { roomId, previous: v5 })).ok).toBe(true);
  // The first roster of this release is marked and carries a head (relay-crypto.ts signRoster).
  expect(v6.body.hv).toBe(1);
  expect(typeof v6.head).toBe('string');
  expect(v6.body.devices.map(d => d.id)).toEqual([host.id]);
  const anchorAt = v5.body.at;
  const timesOf = (r: SignedRoster) => Object.fromEntries([...r.body.devices, ...(r.body.waiting ?? [])].map(d => [d.id, d.admittedAt]));
  expect(timesOf(v6)).toEqual({ [host.id]: 2000, [self.id]: anchorAt, [alex2.id]: anchorAt, [bot.id]: 3000, [carol.id]: anchorAt });
  expect(Object.fromEntries(v6.body.memberJoins!.map(j => [j.id, j.at]))).toEqual({ [hostMember]: 2000, [aliceMember]: anchorAt, [botMember]: 3000, [carolMember]: anchorAt });
  expect(v6.body.waiting!.map(d => d.id).sort()).toEqual([self.id, alex2.id, bot.id, carol.id].sort());
  // This bridge and the agent show their statements; the service now says Alice joined at 1: nothing moves.
  const v7 = (await buildNextHostRoster(hostView({ [self.id]: selfEntry.cap, [bot.id]: botEntry.cap }, 1), host.id, v6, host.sign, Date.now() + 2000, undefined, notAdmitted, hostEntry.cap))!;
  expect((await verifyRoster(v7, { roomId, previous: v6 })).ok).toBe(true);
  expect(v7.body.devices.map(d => d.id).sort()).toEqual([host.id, self.id, bot.id].sort());
  expect(v7.body.waiting!.map(d => d.id).sort()).toEqual([alex2.id, carol.id].sort());
  expect(timesOf(v7)).toEqual(timesOf(v6));
  expect(v7.body.memberJoins).toEqual(v6.body.memberJoins);
  // An old-format roster after it does not verify, even where a verifier still takes rosters from before heads.
  const old8 = await legacyOf(roomId, host, released, 8, Date.now() + 8, v7);
  expect(await verifyRoster(old8, { roomId, previous: v7 })).toEqual({ ok: false, reason: 'Roster has no head' });
  expect((await verifyRoster(old8, { roomId, previous: v7, legacy: true })).ok).toBe(false);

  // This bridge's side.
  let roster = v5;
  let shownCap: unknown;
  const { relay, enqueued } = fakeRelay();
  (bridge as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => relay;
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: aliceMember, ownerId: hostMember, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: aliceMember, name: 'Alice', role: 'human' }, { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember }, { id: carolMember, name: 'Carol', role: 'human' }],
    devices: [
      { id: self.id, memberId: aliceMember, publicKey: self.publicKey, label: 'desk', admittedAt: 1, session: 's-self', enc: selfEntry.enc, encVersion: selfEntry.encVersion, encSig: selfEntry.encSig, ...(shownCap ? { cap: shownCap } : {}) },
      listed(host, 's-host'), listed(alex2, 's-alex2'), listed(bot, 's-bot'), listed(carol, 's-carol'),
    ],
    roster,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const run = startBridge(bridge, status);
  const service = (bridge as unknown as { command: (action: string, payload?: any) => Promise<unknown> }).command;
  (bridge as unknown as { command: (action: string, payload?: any) => Promise<unknown> }).command = async (action, payload) => {
    // The room service keeps the statement this bridge shows with its key (`profile`).
    if (action === 'profile' && payload?.cap) shownCap = payload.cap;
    return service(action, payload);
  };
  const statusFile = () => { try { return JSON.parse(readFileSync(join(bridge.dir, 'status.json'), 'utf8')) as RoomStatus; } catch { return undefined; } };
  const recipients = () => new Set(enqueued.flatMap(e => e.recipients));
  const post = (text: string) => { const id = crypto.randomUUID(); writeFileSync(join(bridge.dir, 'outbox', `${Date.now()}-${id}.json`), JSON.stringify({ id, text })); };
  await until(() => run.logs.some(line => line.includes('without a capability statement')), 'the notice');
  await until(() => !!shownCap, 'its statement shown to the service');
  await until(() => statusFile()?.trust?.waiting === true, 'waiting in status.json');
  post('on the old roster');
  const settled = run.polls();
  await until(() => run.polls() >= settled + 6, 'more passes');
  expect(run.signals).toEqual([]);
  expect(recipients().size).toBe(0);
  // The updated host's first roster lists only the host: this bridge still waits, and sends nothing to the waiting devices.
  roster = v6;
  const atV6 = run.polls();
  await until(() => run.polls() >= atV6 + 6, 'more passes');
  expect(statusFile()?.trust?.waiting).toBe(true);
  for (const id of [alex2.id, bot.id, carol.id]) {
    expect(run.signals).not.toContain(id);
    expect(recipients().has(id)).toBe(false);
  }
  // Listed: messages flow to the devices listed, and only to them.
  roster = v7;
  await until(() => run.signals.includes(bot.id), 'an offer to the agent');
  await until(() => enqueued.some(e => e.kind === 'message' && e.recipients.includes(bot.id)), 'the message to the agent');
  await until(() => { const trust = statusFile()?.trust; return trust?.ownMember === aliceMember && trust.host === host.id && !trust.waiting; }, 'listed by the upgraded host');
  // An old-format roster offered after is refused; this bridge keeps v7 and keeps sending by it.
  roster = old8;
  await until(() => run.logs.some(line => line.includes('roster rejected') && line.includes('Roster has no head')), 'the refusal');
  const sentBefore = enqueued.filter(e => e.kind === 'message').length;
  post('after the old roster');
  await until(() => enqueued.filter(e => e.kind === 'message' && e.recipients.includes(bot.id)).length > 0 && enqueued.filter(e => e.kind === 'message').length > sentBefore, 'the next message');
  for (const id of [alex2.id, carol.id]) {
    expect(run.signals).not.toContain(id);
    expect(recipients().has(id)).toBe(false);
  }
}, 90_000);

// Upgrade from the released runner (origin/main at 45d29b12): what it kept in a room folder is room.json
// ({ origin, roomId }, no host pin) and its verified rosters in roster-history.json, an array of signed rosters. It kept
// no admissions (its host listed every device the room service listed with a valid key binding), no created mark,
// anchor host or floor.
async function releasedRoom(person: boolean) {
  const roomId = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, person);
  const self = await bridge.ensureIdentity();
  const keep = (rosters: SignedRoster[]) => writeFileSync(join(bridge.dir, 'roster-history.json'), JSON.stringify(rosters));
  return { roomId, bridge, self, keep };
}
const recordOfEntry = (e: RosterEntry, memberId = e.memberId) => ({ ...listed({ id: e.id, signPub: e.sign, memberId }, 's'), enc: e.enc, encVersion: e.encVersion, encSig: e.encSig });

test('upgrade: a host bridge that kept its rosters keeps every device they list, keeps what it admitted by hand, and lists no device it never admitted', async () => {
  const { roomId, bridge, self, keep } = await releasedRoom(true);
  const deskMember = crypto.randomUUID(), guestMember = crypto.randomUUID(), newMember = crypto.randomUUID(), otherMember = crypto.randomUUID();
  const guest = await makeDevice(guestMember), joiner = await makeDevice(newMember), stranger = await makeDevice(otherMember);
  const deskEntry = await agentEntry(bridge, deskMember, 'human'), guestEntry = await entryOf(roomId, guest);
  const joinerEntry = await entryOf(roomId, joiner), strangerEntry = await entryOf(roomId, stranger);
  const v1 = await signRoster({ v: 1, room: roomId, version: 1, prev: '', at: Date.now() - 60_000, host: self.id,
    devices: [deskEntry, guestEntry].sort((a, b) => a.id.localeCompare(b.id)), removed: [] }, v => bridge.sign(v));
  keep([v1]);
  // A by-hand admission without `asHost` or `bound`, as a runner from before `asHost` kept it: a host that held its
  // roster all along is no arrival (roster-check.ts hostArrival), so it is kept and listed.
  recordLocalAdmission(bridge.dir, { id: joiner.id, publicKey: joiner.signPub }, { bound: false }, { role: 'human' });
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: deskMember, ownerId: deskMember,
    members: [{ id: deskMember, name: 'Desk', role: 'human' }, { id: guestMember, name: 'Guest', role: 'human' },
      { id: newMember, name: 'New', role: 'human' }, { id: otherMember, name: 'Other', role: 'human' }],
    devices: [recordOfEntry(deskEntry), recordOfEntry(guestEntry), { ...recordOfEntry(joinerEntry), cap: joinerEntry.cap }, recordOfEntry(strangerEntry)], roster: v1,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const run = startBridge(bridge, status);
  await until(() => run.published.length > 0, 'the next roster');
  const next = run.published.at(-1)!;
  expect(next.body.version).toBe(2);
  expect(next.body.devices.map(d => d.id).sort()).toEqual([self.id, guest.id, joiner.id].sort());
  expect((await verifyRoster(next, { roomId, previous: v1, expectedHostPin: self.id })).ok).toBe(true);
  expect(run.logs.filter(line => /roster rejected|roster-lost|kept rosters/i.test(line))).toEqual([]);
}, 60_000);

test('upgrade: a member bridge that kept its rosters keeps its place: its page is told its own member and host, and nothing waits', async () => {
  const { roomId, bridge, self, keep } = await releasedRoom(true);
  const deskMember = crypto.randomUUID(), hostMember = crypto.randomUUID();
  const host = await makeDevice(hostMember);
  const deskEntry = await agentEntry(bridge, deskMember, 'human'), hostEntry = await entryOf(roomId, host);
  const v1 = await rosterOf(roomId, host, [deskEntry, hostEntry]);
  keep([v1]);
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: deskMember, ownerId: hostMember,
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: deskMember, name: 'Desk', role: 'human' }],
    devices: [recordOfEntry(deskEntry), recordOfEntry(hostEntry)], roster: v1,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const shown = () => { try { return JSON.parse(readFileSync(join(bridge.dir, 'status.json'), 'utf8')) as { trust?: Record<string, unknown> }; } catch { return undefined; } };
  const run = startBridge(bridge, status);
  await until(() => !!shown()?.trust, 'the status');
  expect(shown()!.trust).toMatchObject({ unconfirmed: [], ownMember: deskMember, hostMember, host: host.id });
  expect(shown()!.trust).not.toHaveProperty('waiting');
  expect(shown()!.trust).not.toHaveProperty('lost');
  expect(run.published).toEqual([]);
  // What the local API decides from says the same (RUNNER_TRUST_FILE): the release wrote no such file.
  await until(() => readRunnerTrust(bridge.dir)?.trust?.ownMember === deskMember, 'trust.json');
  expect(readRunnerTrust(bridge.dir)?.trust).toMatchObject({ ownMember: deskMember, hostMember });
  expect(run.logs.filter(line => /roster rejected|roster-lost|kept rosters/i.test(line))).toEqual([]);
}, 60_000);

test('the app page is told which devices the runner trusts on a certificate alone, not listed by the roster yet', () => {
  // Only what the runner's own trust says: a roster that lists `listed` and `self`, and a certificate for `certified`.
  const entry = (id: string) => ({ id, sign: `k-${id}`, enc: 'e', encVersion: 1, encSig: 's', cap: { level: 1, at: 1, sig: 'c' }, memberId: 'm', role: 'human' as const });
  const roster = { body: { v: 1, room: 'r', version: 1, prev: '', at: 1, host: 'self', devices: [entry('self'), entry('listed')], removed: [] }, signature: 'x' };
  const trust = new TrustedDevices(roster as never, [{ ...entry('certified'), cert: { by: 'self', roster: 1, sig: 's' } } as never]);
  const status = { roomId: 'r', memberId: 'm', devices: ['self', 'listed', 'certified', 'stranger'].map(id => ({ id, publicKey: `k-${id}`, memberId: 'm', label: '', admittedAt: 1 })) } as unknown as RoomStatus;
  expect(pageTrust(status, trust, 'self')).toMatchObject({ unconfirmed: ['stranger'], certified: ['certified'] });
  expect(pageTrust({ ...status, devices: status.devices!.slice(0, 2) }, trust, 'self')?.certified).toBeUndefined();
});

/**
 * A host bridge's room, with a room service that fails every roster-publish (`fail`), answers with the roster it holds
 * (`old`), or takes a roster only as the next one after the one it holds (`take`), as the lobby does.
 */
async function hostedRoom(options: { gone?: boolean; legacy?: number; at?: number; bob?: boolean } = {}) {
  const roomId = crypto.randomUUID(), deskMember = crypto.randomUUID(), alexMember = crypto.randomUUID(), bobMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, true);
  const self = await bridge.ensureIdentity();
  const alex = await deviceAbove(self.id, alexMember), gone = await deviceAbove(self.id, alexMember), bob = await deviceAbove(self.id, bobMember);
  // Timed entries, as this release's host signs them (the service's time, 1, from `listed`).
  const deskEntry = { ...await agentEntry(bridge, deskMember, 'human'), admittedAt: 1 }, alexEntry = { ...await entryOf(roomId, alex), admittedAt: 1 }, goneEntry = { ...await entryOf(roomId, gone), admittedAt: 1 }, bobEntry = { ...await entryOf(roomId, bob), admittedAt: 1 };
  const v1Devices = [deskEntry, alexEntry, ...(options.gone ? [goneEntry] : []), ...(options.bob ? [bobEntry] : [])].sort((a, b) => a.id.localeCompare(b.id));
  // With `legacy`, v1 is as the release before head marks signed it, at that date: no mark, no head, no times, no statements.
  const v1 = options.legacy !== undefined
    ? await legacyOf(roomId, { id: self.id, sign: v => bridge.sign(v) }, v1Devices.map(({ admittedAt: _, ...e }) => uncapped(e)), 1, options.legacy)
    : await signRoster({ v: 1, room: roomId, version: 1, prev: '', at: options.at ?? Date.now(), host: self.id,
      devices: v1Devices, removed: [], ...joinsOf(v1Devices) }, v => bridge.sign(v));
  bridge.recordVerifiedRoster(v1, self.id);
  const record = (e: RosterEntry, session = 's') => ({ ...listed({ id: e.id, signPub: e.sign, memberId: e.memberId }, session), enc: e.enc, encVersion: e.encVersion, encSig: e.encSig });
  const svc = { mode: 'fail' as 'fail' | 'old' | 'take', stored: v1, kept: [v1] as SignedRoster[], listGone: !!options.gone };
  const publish = async (roster: SignedRoster) => {
    if (svc.mode === 'fail') throw new Error('Service unavailable');
    if (svc.mode === 'old') return { roster: svc.stored };
    const verdict = await verifyRoster(roster, { roomId, previous: svc.stored, legacy: true });
    if (!verdict.ok) throw new Error(`Invalid roster: ${verdict.reason}`);
    svc.stored = roster;
    svc.kept.push(roster);
    return { roster };
  };
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: deskMember, ownerId: deskMember, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
    members: [{ id: deskMember, name: 'Desk', role: 'human' }, { id: alexMember, name: 'Alex', role: 'human' }, ...(options.bob ? [{ id: bobMember, name: 'Bob', role: 'human' }] : [])],
    devices: [record(deskEntry, 's-self'), record(alexEntry, 's-alex'), ...(svc.listGone ? [record(goneEntry, 's-gone')] : []), ...(options.bob ? [record(bobEntry, 's-bob')] : [])], roster: svc.stored,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const say = (text: string, attachments?: unknown[]) => { const id = crypto.randomUUID(); writeFileSync(join(bridge.dir, 'outbox', `${Date.now()}-${id}.json`), JSON.stringify({ id, text, ...(attachments ? { attachments } : {}) })); return id; };
  const plan = (title: string) => { const id = crypto.randomUUID(); writeFileSync(join(bridge.dir, 'outbox', `${Date.now()}-${id}.json`), JSON.stringify({ type: 'task', id, taskId: id, change: { title } })); return id; };
  return { roomId, bridge, self, alex, gone, bob, v1, svc, publish, status, say, plan, deskMember, alexMember };
}
const oneRosterPerVersion = async (rosters: SignedRoster[]) => {
  const versions = new Map<number, Set<string>>();
  for (const r of rosters) versions.set(r.body.version, (versions.get(r.body.version) ?? new Set()).add(await hashRosterBody(r.body)));
  return [...versions.values()].every(hashes => hashes.size === 1);
};

test('a host bridge adopts the roster it signs at once, sends the same one again while the service fails it or answers with the old one, and never signs that version twice (PoC r4 fork)', async () => {
  const room = await hostedRoom();
  // A clock that moves on with every reading, so each pass is past the 2 s between publishes.
  let clock = Date.now() + ROSTER_REFRESH_MS + 60_000;
  const run = startBridge(room.bridge, room.status, { now: () => (clock += 250) }, { publish: room.publish });
  await until(() => run.published.length >= 4, 'the renewal sent several times');
  // Adopted when signed: the history has it, the service does not.
  const v2 = run.published[0]!;
  expect(v2.body.version).toBe(2);
  expect(room.bridge.rosterHistory().at(-1)!.signature).toBe(v2.signature);
  expect(JSON.parse(readFileSync(join(room.bridge.dir, 'roster-unpublished.json'), 'utf8')).map((r: SignedRoster) => r.signature)).toEqual([v2.signature]);
  await until(() => run.logs.some(line => line.includes('is not accepting this room\'s device list from this bridge')), 'the status line');
  // Due again meanwhile: no renewal is signed while v2 waits.
  clock += ROSTER_REFRESH_MS + 60_000;
  room.svc.mode = 'old';
  const at = run.published.length;
  await until(() => run.published.length >= at + 3, 'more deliveries');
  expect(await oneRosterPerVersion(run.published)).toBe(true);
  expect(run.published.every(r => r.signature === v2.signature)).toBe(true);
  room.svc.mode = 'take';
  await until(() => room.svc.stored.signature === v2.signature, 'the service takes v2');
  await until(() => !existsSync(join(room.bridge.dir, 'roster-unpublished.json')), 'the record cleared');
  // Taken, it renews again on its own schedule, chained on what it adopted.
  clock += ROSTER_REFRESH_MS + 60_000;
  await until(() => room.svc.stored.body.version === 3, 'the next renewal taken');
  expect(room.svc.kept.map(r => r.body.version)).toEqual([1, 2, 3]);
  expect(await oneRosterPerVersion(run.published)).toBe(true);
}, 60_000);

test('a runner restarted between signing a roster and delivering it adopts it again from the room folder and sends that one, never another under its version', async () => {
  const room = await hostedRoom();
  let clock = Date.now() + ROSTER_REFRESH_MS + 60_000;
  const run = startBridge(room.bridge, room.status, { now: () => (clock += 250) }, { publish: room.publish });
  await until(() => run.published.length >= 1, 'the renewal signed');
  const v2 = run.published[0]!;
  for (const stop of stops.splice(0)) await stop();
  // Stopped before the history was written: only the record of what it signed has v2.
  writeFileSync(join(room.bridge.dir, 'roster-history.json'), JSON.stringify([room.v1]));
  const again = startBridge(room.bridge, room.status, { now: () => (clock += 250) }, { publish: room.publish });
  await until(() => again.published.length >= 2, 'v2 sent again');
  expect(again.published.every(r => r.signature === v2.signature)).toBe(true);
  expect(room.bridge.rosterHistory().at(-1)!.signature).toBe(v2.signature);
  room.svc.mode = 'take';
  await until(() => room.svc.stored.signature === v2.signature, 'the service takes v2');
  expect(await oneRosterPerVersion([...run.published, ...again.published])).toBe(true);
}, 60_000);

test('a companion the host admits while the service refuses its rosters is trusted by the host at once, chained on the unsent roster, and reaches the members only when the service takes both in order', async () => {
  const room = await hostedRoom();
  // Alex's companion device, which the host admitted from its page (its request carried Alex's statement).
  const companion = await deviceAbove(room.self.id, room.alex.memberId), companionEntry = await entryOf(room.roomId, companion);
  let listCompanion = false;
  const status = (): RoomStatus => {
    const s = room.status();
    return listCompanion ? { ...s, devices: [...s.devices!, { ...listed(companion, 's-companion'),
      enc: companionEntry.enc, encVersion: companionEntry.encVersion, encSig: companionEntry.encSig, cap: companionEntry.cap }] } : s;
  };
  const shown = () => { try { return JSON.parse(readFileSync(join(room.bridge.dir, 'status.json'), 'utf8')) as RoomStatus; } catch { return undefined; } };
  let clock = Date.now() + ROSTER_REFRESH_MS + 60_000;
  const run = startBridge(room.bridge, status, { now: () => (clock += 250) }, { publish: room.publish });
  // The service refuses the renewal: v2 waits unsent.
  await until(() => run.published.length >= 1, 'the renewal signed');
  const v2 = run.published[0]!;
  expect(v2.body.version).toBe(2);
  // Now the host admits the companion, the service lists it, and it keeps refusing every roster write.
  recordLocalAdmission(room.bridge.dir, { id: companion.id, publicKey: companion.signPub }, { bound: true, asHost: true }, { memberId: room.alex.memberId, role: 'human' });
  listCompanion = true;
  const unsent = () => { try { return JSON.parse(readFileSync(join(room.bridge.dir, 'roster-unpublished.json'), 'utf8')) as SignedRoster[]; } catch { return []; } };
  await until(() => unsent().length === 2, 'the roster that lists the companion signed and kept unsent');
  const v3 = unsent()[1]!;
  expect(unsent()[0]!.signature).toBe(v2.signature);
  // Signed on top of the unsent v2, never on what the service holds, and adopted at once: the host trusts the companion.
  expect(v3.body.version).toBe(3);
  expect(v3.body.prev).toBe(await hashRosterBody(v2.body));
  expect(v3.body.devices.map(d => d.id)).toContain(companion.id);
  // Kept first, then adopted: the history has it once the adoption ends.
  await until(() => room.bridge.rosterHistory().at(-1)?.signature === v3.signature, 'v3 adopted');
  await until(() => !!shown()?.trust && (shown()!.devices ?? []).some(d => d.id === companion.id) && !shown()!.trust!.unconfirmed.includes(companion.id), 'the host\'s page trusts the companion');
  // Delivered in order: while the service refuses v2, v3 is never sent ahead of it.
  await until(() => run.logs.some(line => line.includes('roster version 2 and 1 after it')), 'the status line');
  expect(run.published.every(r => r.body.version === 2)).toBe(true);
  // Meanwhile the service still serves v1: a member's device (Alex's) holding it shows the companion as waiting for the
  // host, and the companion itself waits to be listed. Nothing is taken on the service's word.
  expect(room.svc.stored.body.version).toBe(1);
  const served = { ...status(), memberId: room.alex.memberId }, atV1 = new TrustedDevices(room.v1, []);
  expect(pageTrust(served, atV1, room.alex.id)?.unconfirmed).toEqual([companion.id]);
  expect(pageTrust(served, atV1, companion.id)).toMatchObject({ waiting: true });
  // The service takes them: v2, then v3, in order, and the record of unsent rosters clears.
  room.svc.mode = 'take';
  await until(() => room.svc.stored.body.version === 3, 'the service takes v3');
  expect(room.svc.kept.map(r => r.body.version)).toEqual([1, 2, 3]);
  expect(room.svc.stored.signature).toBe(v3.signature);
  await until(() => !existsSync(join(room.bridge.dir, 'roster-unpublished.json')), 'the record cleared');
  expect(await oneRosterPerVersion(run.published)).toBe(true);
  // A member's device verifies the chain from v1 in order, and then trusts the companion.
  const step2 = await verifyRoster(room.svc.kept[1]!, { roomId: room.roomId, previous: room.v1, expectedHostPin: room.self.id });
  const step3 = await verifyRoster(room.svc.kept[2]!, { roomId: room.roomId, previous: room.svc.kept[1]!, expectedHostPin: room.self.id });
  expect([step2.ok, step3.ok]).toEqual([true, true]);
  expect(pageTrust(served, new TrustedDevices(v3, []), room.alex.id)?.unconfirmed).toEqual([]);
  const page = pageTrust(served, new TrustedDevices(v3, []), companion.id);
  expect(page).not.toHaveProperty('waiting');
  const admission = v3.body.devices.find(entry => entry.id === companion.id)?.admittedAt;
  expect(admission).toBeGreaterThan(0);
  expect(page?.deviceAdmissions?.[companion.id]).toBe(admission);
  expect(pageTrust(served, atV1, room.alex.id)?.deviceAdmissions?.[companion.id]).toBeUndefined();
}, 60_000);

test('a host bridge\'s own removal changes whom it sends to at once, while the service fails the roster and drops the device from its list (PoC r4 host removal)', async () => {
  const room = await hostedRoom({ gone: true });
  const { relay, enqueued } = fakeRelay();
  (room.bridge as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => relay;
  const run = startBridge(room.bridge, room.status, {}, { publish: room.publish });
  room.say('before the removal');
  await until(() => enqueued.some(e => e.kind === 'message'), 'the first message');
  expect(enqueued.find(e => e.kind === 'message')!.recipients).toContain(room.gone.id);
  // The page asks the local API to remove the device; the service drops it from its list but fails every roster-publish.
  recordLocalRemoval(room.bridge.dir, room.self.id, { deviceId: room.gone.id }, room.v1);
  room.svc.listGone = false;
  await until(() => run.published.some(r => r.body.removed.some(e => e.id === room.gone.id)), 'the removal signed');
  await until(() => room.bridge.rosterHistory().at(-1)!.body.version === 2, 'the removal adopted');
  const sent = enqueued.length;
  room.say('after the removal');
  await until(() => enqueued.slice(sent).some(e => e.kind === 'message'), 'the second message');
  expect(enqueued.slice(sent).filter(e => e.kind === 'message').every(e => !e.recipients.includes(room.gone.id))).toBe(true);
  expect(room.svc.stored.signature).toBe(room.v1.signature);
  await until(() => run.logs.some(line => line.includes('is not accepting this room\'s device list from this bridge')), 'the status line');
}, 60_000);

for (const restart of [false, true]) {
  test(`upgrade: a host bridge adopts its first marked roster while the service refuses it, signs the next change on top of it with the times it signed, and the service takes both in order${restart ? ', across a restart between signing and delivery' : ''}`, async () => {
    const signedAt = Date.now() - 60_000;
    const room = await hostedRoom({ gone: true, legacy: signedAt });
    // The service's join times: the desk's before the legacy roster, Alex's after it (capped at the roster's date).
    let joined: Record<string, number> = { [room.deskMember]: 5000, [room.alexMember]: signedAt + 600_000 };
    const status = (): RoomStatus => { const s = room.status(); return { ...s, members: (s.members ?? []).map(m => ({ ...m, joinedAt: joined[m.id] })) } as RoomStatus; };
    // The devices that show no capability statement yet wait (RosterBody.waiting), with their times.
    const times = (r: SignedRoster) => Object.fromEntries([...r.body.devices, ...(r.body.waiting ?? [])].map(d => [d.id, d.admittedAt]));
    const run = startBridge(room.bridge, status, {}, { publish: room.publish });
    await until(() => run.published.length >= 1, 'the first marked roster signed');
    const v2 = run.published[0]!;
    expect(v2.body).toMatchObject({ version: 2, hv: 1, prev: await hashRosterBody(room.v1.body) });
    expect(typeof v2.head).toBe('string');
    expect(times(v2)).toEqual({ [room.self.id]: 5000, [room.alex.id]: signedAt, [room.gone.id]: signedAt });
    expect((await verifyRoster(v2, { roomId: room.roomId, previous: room.v1, legacy: true })).ok).toBe(true);
    // Adopted when signed, kept as unsent; the service still has the legacy roster.
    await until(() => room.bridge.rosterHistory().at(-1)!.signature === v2.signature, 'v2 adopted');
    expect(JSON.parse(readFileSync(join(room.bridge.dir, 'roster-unpublished.json'), 'utf8')).map((r: SignedRoster) => r.signature)).toEqual([v2.signature]);
    expect(room.svc.stored.signature).toBe(room.v1.signature);
    let sent = run.published;
    if (restart) {
      for (const stop of stops.splice(0)) await stop();
      // Stopped before the history was written: only the record of what it signed has v2.
      writeFileSync(join(room.bridge.dir, 'roster-history.json'), JSON.stringify([room.v1]));
      const again = startBridge(room.bridge, status, {}, { publish: room.publish });
      await until(() => again.published.length >= 1, 'v2 sent again');
      expect(room.bridge.rosterHistory().at(-1)!.signature).toBe(v2.signature);
      sent = again.published;
    }
    // The service now reports other join times: v2 is sent as signed.
    joined = { [room.deskMember]: 1, [room.alexMember]: 1 };
    const at = sent.length;
    await until(() => sent.length >= at + 2, 'more deliveries');
    expect(sent.every(r => r.signature === v2.signature)).toBe(true);
    // A removal while v2 is unsent: signed on top of it, v2's times carried.
    recordLocalRemoval(room.bridge.dir, room.self.id, { deviceId: room.gone.id }, v2);
    room.svc.listGone = false;
    // Adopted at once; the service gets it only after v2, which it still refuses.
    await until(() => room.bridge.rosterHistory().at(-1)!.body.version === 3, 'the removal signed and adopted');
    const v3 = room.bridge.rosterHistory().at(-1)!;
    expect(sent.every(r => r.signature === v2.signature)).toBe(true);
    expect(v3.body).toMatchObject({ hv: 1, prev: await hashRosterBody(v2.body) });
    expect(times(v3)).toEqual({ [room.self.id]: 5000, [room.alex.id]: signedAt });
    expect(JSON.parse(readFileSync(join(room.bridge.dir, 'roster-unpublished.json'), 'utf8')).map((r: SignedRoster) => r.body.version)).toEqual([2, 3]);
    // The service takes them in order, as signed.
    room.svc.mode = 'take';
    await until(() => room.svc.stored.signature === v3.signature, 'the service takes v3');
    expect(room.svc.kept.map(r => r.signature)).toEqual([room.v1.signature, v2.signature, v3.signature]);
    await until(() => !existsSync(join(room.bridge.dir, 'roster-unpublished.json')), 'the record cleared');
    expect(await oneRosterPerVersion([...run.published, ...sent])).toBe(true);
  }, 60_000);
}

test('upgrade: a host bridge passes the rosters it keeps, so a member a kept roster leaves out joins no earlier than that roster', async () => {
  const signedAt = Date.now() - 60_000;
  const room = await hostedRoom({ legacy: signedAt });
  const by = { id: room.self.id, sign: (v: unknown) => room.bridge.sign(v) };
  // Kept rosters from before admission times: Alex is listed from the second on.
  const [deskEntry, alexEntry] = [room.v1.body.devices.find(d => d.id === room.self.id)!, room.v1.body.devices.find(d => d.id === room.alex.id)!];
  const k1 = await legacyOf(room.roomId, by, [deskEntry], 1, signedAt - 120_000);
  const k2 = await legacyOf(room.roomId, by, [deskEntry, alexEntry], 2, signedAt, k1);
  writeFileSync(join(room.bridge.dir, 'roster-history.json'), JSON.stringify([k1, k2]));
  room.svc.stored = k2;
  room.svc.kept = [k1, k2];
  expect(room.bridge.rosterHistory().map(r => r.body.version)).toEqual([1, 2]);
  // The service backdates both members.
  const status = (): RoomStatus => { const s = room.status(); return { ...s, members: (s.members ?? []).map(m => ({ ...m, joinedAt: 1 })) } as RoomStatus; };
  const run = startBridge(room.bridge, status, {}, { publish: room.publish });
  await until(() => run.published.length >= 1, 'the first roster with times');
  const v3 = run.published[0]!;
  expect(v3.body.version).toBe(3);
  // Alex shows no capability statement here, so it waits (RosterBody.waiting) with the time it is stamped.
  expect(Object.fromEntries(rosterKnown(v3.body).map(d => [d.id, d.admittedAt]))).toEqual({ [room.self.id]: 1, [room.alex.id]: signedAt - 120_000 });
  expect((await verifyRoster(v3, { roomId: room.roomId, previous: k2, legacy: true })).ok).toBe(true);
}, 60_000);

test('upgrade: a host bridge whose kept rosters cannot be read signs no first roster with times, rather than the service\'s join times unbounded from below', async () => {
  const signedAt = Date.now() - 60_000;
  const room = await hostedRoom({ legacy: signedAt });
  room.svc.mode = 'take';
  // Held from the start by its own removals record (unreadable), so it signs nothing until that reads again.
  writeFileSync(join(room.bridge.dir, 'removals.json'), '{not a list');
  // The service backdates both members.
  const status = (): RoomStatus => { const s = room.status(); return { ...s, members: (s.members ?? []).map(m => ({ ...m, joinedAt: 1 })) } as RoomStatus; };
  const run = startBridge(room.bridge, status, {}, { publish: room.publish });
  await until(() => run.logs.some(line => line.includes('removals.json')), 'held on its removals');
  // Meanwhile the rosters it keeps (the legacy one it resumed at) are lost to a corrupt file; then the hold lifts.
  writeFileSync(join(room.bridge.dir, 'roster-history.json'), '{not json');
  writeFileSync(join(room.bridge.dir, 'removals.json'), '[]');
  await until(() => run.logs.some(line => line.includes('the rosters it keeps cannot be read')), 'the refusal said');
  await Bun.sleep(300);
  expect(run.published).toEqual([]);
  expect(room.svc.stored.signature).toBe(room.v1.signature);
  // Readable again: the first roster with times is signed, bounded by the kept roster as on any upgrade.
  writeFileSync(join(room.bridge.dir, 'roster-history.json'), JSON.stringify([room.v1]));
  await until(() => run.published.length >= 1, 'the first roster with times');
  expect(run.published[0]!.body.version).toBe(2);
}, 60_000);

// A removal and a later admission of the same device, both the host's own decisions: the device comes back with a fresh
// admission time and the removal ends, and a restart neither removes it again nor gives it its old time back. With
// `legacy`, the removal is signed in the first roster with times, the one that ends the upgrade wait.
for (const legacy of [true, false]) {
  test(`a host bridge that removes a device and admits it again lists it with a fresh time, ends the removal, and keeps both across a restart${legacy ? ' (removal signed in the roster that ends the upgrade wait)' : ''}`, async () => {
    const signedAt = Date.now() - 60_000;
    const room = await hostedRoom({ gone: true, ...(legacy ? { legacy: signedAt } : {}) });
    room.svc.mode = 'take';
    expect(admissionsPaused(room.v1)).toBe(legacy);
    // The service lists the device throughout, its capability statement shown: its listing never undoes the removal.
    const goneEntry = await entryOf(room.roomId, room.gone);
    const status = (): RoomStatus => { const s = room.status(); return { ...s, devices: (s.devices ?? []).map(d => (d.id === room.gone.id ? { ...d, cap: goneEntry.cap } : d)) } as RoomStatus; };
    let skew = 0;
    const clock = { now: () => Date.now() + skew };
    const listed = (r: SignedRoster) => r.body.devices.find(d => d.id === room.gone.id);
    recordLocalRemoval(room.bridge.dir, room.self.id, { deviceId: room.gone.id }, room.v1);
    const run = startBridge(room.bridge, status, clock, { publish: room.publish });
    await until(() => run.published.some(r => r.body.removed.some(e => e.id === room.gone.id)), 'the removal signed');
    const v2 = run.published.find(r => r.body.removed.some(e => e.id === room.gone.id))!;
    const removedAt = v2.body.removed.find(e => e.id === room.gone.id)!.at;
    expect(v2.body.version).toBe(2);
    expect(rosterKnown(v2.body).some(d => d.id === room.gone.id)).toBe(false);
    expect(admissionsPaused(v2)).toBe(false);
    // The host admits the device again, after the removal.
    await Bun.sleep(5);
    recordLocalAdmission(room.bridge.dir, { id: room.gone.id, publicKey: goneEntry.sign }, { bound: true, decided: true }, { memberId: room.alexMember, role: 'human' });
    await until(() => run.published.some(r => !!listed(r)), 'the device listed again');
    const v3 = run.published.find(r => !!listed(r))!;
    const at = listed(v3)!.admittedAt!;
    expect(at).toBeGreaterThan(removedAt);
    expect(at).toBeGreaterThan(Math.max(...rosterKnown(v2.body).map(d => d.admittedAt ?? 0)));
    expect(v3.body.removed.some(e => e.id === room.gone.id)).toBe(false);
    // Taken up: the removal it reversed ends, and the admission is dropped.
    await until(() => readLocalRemovals(room.bridge.dir).length === 0 && readLocalAdmissions(room.bridge.dir).length === 0, 'the removal ended');
    // Restarted, and due to renew: the device stays listed with the time it was given again, and nothing removes it.
    for (const stop of stops.splice(0)) await stop();
    skew += ROSTER_REFRESH_MS + 60_000;
    const again = startBridge(room.bridge, status, clock, { publish: room.publish });
    await until(() => again.published.some(r => r.body.version > v3.body.version), 'a renewal after the restart');
    const v4 = again.published.find(r => r.body.version > v3.body.version)!;
    expect(listed(v4)?.admittedAt).toBe(at);
    expect(v4.body.removed.some(e => e.id === room.gone.id)).toBe(false);
    expect(localRemovalsFor(room.bridge.dir, room.self.id)).toEqual([]);
  }, 60_000);
}

// Round 10: the readmission recorded while the bridge is stopped, after the removal was signed and with the host's clock
// set back an hour meanwhile; the bridge restarts before any roster lists the device again.
test('a host bridge restarted between a readmission and the next roster lists the device again with a fresh time and ends the removal, a clock set back in between notwithstanding', async () => {
  const room = await hostedRoom({ gone: true });
  room.svc.mode = 'take';
  const goneEntry = await entryOf(room.roomId, room.gone);
  const status = (): RoomStatus => { const s = room.status(); return { ...s, devices: (s.devices ?? []).map(d => (d.id === room.gone.id ? { ...d, cap: goneEntry.cap } : d)) } as RoomStatus; };
  const listed = (r: SignedRoster) => r.body.devices.find(d => d.id === room.gone.id);
  recordLocalRemoval(room.bridge.dir, room.self.id, { deviceId: room.gone.id }, room.v1);
  const run = startBridge(room.bridge, status, {}, { publish: room.publish });
  await until(() => run.published.some(r => r.body.removed.some(e => e.id === room.gone.id)), 'the removal signed');
  const v2 = run.published.find(r => r.body.removed.some(e => e.id === room.gone.id))!;
  const removedAt = v2.body.removed.find(e => e.id === room.gone.id)!.at;
  for (const stop of stops.splice(0)) await stop();
  // Stopped: the host admits the device again, its clock an hour behind the removal's.
  recordLocalAdmission(room.bridge.dir, { id: room.gone.id, publicKey: goneEntry.sign }, { bound: true, decided: true }, { memberId: room.alexMember, role: 'human' }, Date.now() - 3_600_000, v2);
  expect(localRemovalsFor(room.bridge.dir, room.self.id)).toEqual([]);
  const again = startBridge(room.bridge, status, {}, { publish: room.publish });
  await until(() => again.published.some(r => !!listed(r)), 'the device listed again after the restart');
  const v3 = again.published.find(r => !!listed(r))!;
  expect(listed(v3)!.admittedAt!).toBeGreaterThan(removedAt);
  expect(v3.body.removed.some(e => e.id === room.gone.id)).toBe(false);
  await until(() => readLocalRemovals(room.bridge.dir).length === 0 && readLocalAdmissions(room.bridge.dir).length === 0, 'the removal ended');
}, 60_000);

test('a hold the former host proved past its handoff ends when the bridge takes the handoff: it is proved again under the new host', async () => {
  const bridge = await lowestAgent(crypto.randomUUID(), false);
  const room = await transferredRoom(bridge);
  bridge.recordVerifiedRoster(room.v1);
  const { relay } = fakeRelay();
  let onEnvelope: ((envelope: RelayEnvelope, meta: { cursor?: number }) => unknown) | undefined;
  (bridge as unknown as { createRelayClient: (o: { onEnvelope: typeof onEnvelope }) => Promise<RelayClient> }).createRelayClient = async o => { onEnvelope = o.onEnvelope; return relay; };
  let served = room.v1;
  const run = startBridge(bridge, () => room.status(served));
  await until(() => !!onEnvelope, 'the relay');
  // The former host signs a head for a version 5 it has no authority over after v2.
  const forged = await stepBy(room.roomId, room.host, room.host, room.v1.body.devices, room.v4);
  const botEntry = room.v1.body.devices.find(d => d.id === room.self.id)!;
  await onEnvelope!(await encryptRelayEnvelope({ kind: 'some-later-kind' }, {
    room: room.roomId, from: room.host.id, id: crypto.randomUUID(), seq: 1, rosterVersion: 5, rosterHash: await hashRosterBody(forged.body), rosterHead: forged.head,
    lane: 'primary', recipients: [botEntry], sign: room.host.sign,
  }), { cursor: 3 });
  await until(() => run.logs.some(line => line.includes('holds room roster version 5, newer than this bridge\'s version 1')), 'held on the claim');
  expect(JSON.parse(readFileSync(join(bridge.dir, 'roster-hold.json'), 'utf8'))).toMatchObject({ behind: { claim: { v: 5 } } });
  // The service serves the handoff: taken, and the claim, which does not prove under Alex, no longer holds.
  served = room.v2;
  await until(() => bridge.rosterHistory().at(-1)?.body.version === 2, 'the handoff taken');
  await until(() => !existsSync(join(bridge.dir, 'roster-hold.json')), 'the hold dropped');
}, 60_000);

test('what the person asked for on the host bridge\'s page while a pass was signing lands in the next roster, across a runner restart too: history on, then off', async () => {
  const room = await hostedRoom();
  room.svc.mode = 'take';
  const asked = (file: string, value: Record<string, unknown>) => writeFileSync(join(room.bridge.dir, file), JSON.stringify(value));
  const stored = () => room.svc.stored;
  // Asked against the roster before v1 (v0): a pass already signing then signed v1 without it.
  asked(HISTORY_WANTED_FILE, { on: true, rosterVersion: 0 });
  startBridge(room.bridge, room.status, {}, { publish: room.publish });
  await until(() => stored().body.version === 2, 'history on signed');
  expect(stored().body.historyForNewcomers).toBe(true);
  await until(() => !existsSync(join(room.bridge.dir, HISTORY_WANTED_FILE)), 'the request done with');
  await stops.pop()!();
  // The runner stopped while history off was asked against v1, the roster before the one it signed last.
  asked(HISTORY_WANTED_FILE, { on: false, rosterVersion: 1 });
  startBridge(room.bridge, room.status, {}, { publish: room.publish });
  await until(() => stored().body.version === 3, 'history off signed');
  expect(stored().body.historyForNewcomers).toBeUndefined();
  expect(stored().body.memberJoins!.every(j => j.workspace === true)).toBe(true);
  await until(() => !existsSync(join(room.bridge.dir, HISTORY_WANTED_FILE)), 'the request done with');
}, 60_000);

test('a device admitted again without the share box keeps no earlier share, on the browser host and the bridge alike', () => {
  // The host ticks the share for device D as one member, then admits D again, as member P, without the tick.
  const D = { id: 'd'.repeat(64), publicKey: 'pk-d' }, P = '11111111-1111-4111-8111-111111111111';
  const host = { host: true, bound: false, memberId: 'host' };
  const first = withAdmission([], { device: D, decided: true, member: { role: 'human' }, workspace: true }, { ...host, at: 1 })!;
  expect(first[0]!.workspace).toBe(true);
  const second = withAdmission(first, { device: D, decided: true, member: { role: 'human', memberId: P } }, { ...host, at: 2 })!;
  expect(second).toHaveLength(1);
  expect(second[0]!.member).toEqual({ role: 'human', memberId: P });
  expect(second[0]!.workspace).toBeUndefined();
  // Nothing then shares the workspace with P by the device.
  const byDevice = second.flatMap(v => v.workspace && v.device ? [DEVICE_SHARE + v.device.id] : []);
  expect([...shareMembers(byDevice, [{ id: D.id, memberId: P }])]).toEqual([]);
  // The same member again without the tick drops it too; with the tick it comes back.
  const sameAgain = withAdmission(first, { device: D, decided: true, member: { role: 'human' } }, { ...host, at: 3 })!;
  expect(sameAgain[0]!.workspace).toBeUndefined();
  expect(withAdmission(sameAgain, { device: D, decided: true, member: { role: 'human' }, workspace: true }, { ...host, at: 4 })![0]!.workspace).toBe(true);

  // The bridge host's record follows the newest admission the same way.
  const dir = tempDir();
  recordLocalAdmission(dir, D, { bound: false, decided: true }, { role: 'human' }, Date.now(), undefined, true);
  expect(readLocalAdmissions(dir)[0]!.workspace).toBe(true);
  recordLocalAdmission(dir, D, { bound: false, decided: true }, { role: 'human', memberId: P }, Date.now());
  expect(readLocalAdmissions(dir)).toHaveLength(1);
  expect(readLocalAdmissions(dir)[0]!.workspace).toBeUndefined();
});

/** `room`'s status with Alex's `wakeable` flag flipped on every read, as a service that wants rosters signed would. */
const flipping = (room: Awaited<ReturnType<typeof hostedRoom>>) => {
  let reads = 0;
  return (): RoomStatus => {
    const s = room.status();
    const on = reads++ % 2 === 1;
    return { ...s, devices: s.devices!.map(d => d.id === room.alex.id ? { ...d, ...(on ? { wakeable: true } : {}) } : d) };
  };
};

test('PoC r5 (bridge): a service flipping a device\'s wakeable flag while it fails every publish makes the host bridge sign nothing; a removal is then signed and stops traffic to the device', async () => {
  const room = await hostedRoom({ gone: true });
  const { relay, enqueued } = fakeRelay();
  (room.bridge as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => relay;
  let clock = Date.now();
  // A clock that moves, but not so far in eighty passes that the roster falls due for its renewal (this release's bridge
  // reads its clock more often per pass).
  const run = startBridge(room.bridge, flipping(room), { now: () => (clock += 100) }, { publish: room.publish });
  await until(() => run.polls() >= 80, 'eighty flipped statuses');
  expect(run.published).toEqual([]);
  expect(room.bridge.rosterHistory().at(-1)!.signature).toBe(room.v1.signature);
  expect(existsSync(join(room.bridge.dir, 'roster-unpublished.json'))).toBe(false);
  recordLocalRemoval(room.bridge.dir, room.self.id, { deviceId: room.gone.id }, room.v1);
  await until(() => room.bridge.rosterHistory().at(-1)!.body.version === 2, 'the removal signed and adopted');
  expect(room.bridge.rosterHistory().at(-1)!.body.removed.map(r => r.id)).toEqual([room.gone.id]);
  room.say('after the removal');
  await until(() => enqueued.some(e => e.kind === 'message'), 'the message');
  expect(enqueued.filter(e => e.kind === 'message').every(e => !e.recipients.includes(room.gone.id))).toBe(true);
}, 60_000);

test('a service dropping and re-listing a device on every read, with every publish failing, gets one roster from a host bridge: the device stays out until someone admits it again', async () => {
  for (const reported of [false, true]) {
    const room = await hostedRoom({ gone: true });
    let reads = 0;
    // Every other read leaves the device out (and, the second time round, also reports it as a former device).
    const status = (): RoomStatus => {
      room.svc.listGone = reads++ % 2 === 1;
      const s = room.status();
      return room.svc.listGone || !reported ? s
        : { ...s, formerDevices: [{ id: room.gone.id, memberId: room.v1.body.devices.find(d => d.id === room.gone.id)!.memberId, publicKey: room.gone.signPub, retiredAt: Date.now() }] } as RoomStatus;
    };
    let clock = Date.now();
    const run = startBridge(room.bridge, status, { now: () => (clock += 250) }, { publish: room.publish });
    await until(() => run.polls() >= 80, 'eighty statuses');
    const history = room.bridge.rosterHistory();
    // One roster, for the drop; the device the service lists again is not signed back in.
    expect(history.at(-1)!.body.version).toBe(2);
    expect(history.at(-1)!.body.devices.some(d => d.id === room.gone.id)).toBe(false);
    expect(new Set(run.published.map(r => r.body.version))).toEqual(new Set([2]));
    for (const stop of stops.splice(0)) await stop();
  }
}, 120_000);

test('ten minutes of a service flipping wakeable with every publish failing make a host bridge sign no more rosters than ten quiet minutes (only the renewal)', async () => {
  const signedIn = async (flip: boolean) => {
    const room = await hostedRoom();
    const start = Date.now();
    let clock = start;
    const run = startBridge(room.bridge, flip ? flipping(room) : room.status, { now: () => (clock += 1_000) }, { publish: room.publish });
    await until(() => clock > start + 10 * 60_000, 'ten minutes on the bridge\'s clock');
    for (const stop of stops.splice(0)) await stop();
    return { signed: room.bridge.rosterHistory().at(-1)!.body.version - 1, sent: new Set(run.published.map(r => r.signature)).size };
  };
  const quiet = await signedIn(false), flipped = await signedIn(true);
  expect(quiet).toEqual({ signed: 1, sent: 1 });
  expect(flipped).toEqual(quiet);
}, 120_000);

test(`a host bridge's removal at ${MAX_ROSTER_HISTORY} unsent rosters signs nothing, stays full, and still stops traffic to the device`, async () => {
  const room = await hostedRoom({ gone: true });
  // MAX_ROSTER_HISTORY rosters this bridge signed and the service never took, from a runner that stopped meanwhile.
  const chain: SignedRoster[] = [];
  let prev = room.v1;
  for (let i = 0; i < MAX_ROSTER_HISTORY; i++) { prev = await stepBy(room.roomId, { sign: v => room.bridge.sign(v) }, room.self, room.v1.body.devices, prev); chain.push(prev); }
  writeFileSync(join(room.bridge.dir, 'roster-unpublished.json'), JSON.stringify(chain));
  const { relay, enqueued } = fakeRelay();
  (room.bridge as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => relay;
  const run = startBridge(room.bridge, room.status, {}, { publish: room.publish });
  await until(() => run.logs.some(line => line.includes(`has not taken the last ${MAX_ROSTER_HISTORY} rosters`)), 'the full notice');
  expect(room.bridge.rosterHistory().at(-1)!.signature).toBe(chain.at(-1)!.signature);
  room.say('before the removal');
  await until(() => enqueued.some(e => e.kind === 'message'), 'the first message');
  expect(enqueued.find(e => e.kind === 'message')!.recipients).toContain(room.gone.id);
  recordLocalRemoval(room.bridge.dir, room.self.id, { deviceId: room.gone.id }, room.v1);
  const polled = run.polls();
  await until(() => run.polls() >= polled + 3, 'a few passes');
  const sent = enqueued.length;
  room.say('after the removal');
  await until(() => enqueued.slice(sent).some(e => e.kind === 'message'), 'the second message');
  expect(enqueued.slice(sent).filter(e => e.kind === 'message').every(e => !e.recipients.includes(room.gone.id))).toBe(true);
  // Nothing signed: the newest roster is still the last of the kept ones, and nothing past it was sent.
  expect(room.bridge.rosterHistory().at(-1)!.signature).toBe(chain.at(-1)!.signature);
  expect(run.published.every(r => r.body.version <= MAX_ROSTER_HISTORY + 1)).toBe(true);
}, 60_000);

test('r5 L1 (bridge): an answer naming only a high version, or a served roster that is a version alone, delivers nothing; the roster itself does', async () => {
  const room = await hostedRoom();
  let answer: (roster: SignedRoster) => unknown = () => ({ roster: { body: { version: 1e9 } } });
  let served: unknown = room.v1;
  let clock = Date.now() + ROSTER_REFRESH_MS + 60_000;
  const run = startBridge(room.bridge, () => ({ ...room.status(), roster: served as SignedRoster }), { now: () => (clock += 250) }, { publish: r => answer(r) });
  await until(() => run.logs.some(line => line.includes('is not accepting this room\'s device list from this bridge')), 'the status line');
  const v2 = run.published[0]!;
  expect(JSON.parse(readFileSync(join(room.bridge.dir, 'roster-unpublished.json'), 'utf8')).map((r: SignedRoster) => r.signature)).toEqual([v2.signature]);
  answer = () => ({});
  served = { ...v2, body: { ...v2.body, version: 1e9 } };
  const at = run.published.length;
  await until(() => run.published.length >= at + 3, 'more deliveries');
  expect(existsSync(join(room.bridge.dir, 'roster-unpublished.json'))).toBe(true);
  answer = r => ({ roster: r });
  await until(() => !existsSync(join(room.bridge.dir, 'roster-unpublished.json')), 'delivered on the roster itself');
  expect(run.published.every(r => r.signature === v2.signature)).toBe(true);
}, 60_000);

test('r5 L1 (bridge): the older-roster notice is held back only for the very roster the bridge kept, not for anything under its version', async () => {
  const room = await hostedRoom();
  let served: SignedRoster = room.v1;
  let clock = Date.now() + ROSTER_REFRESH_MS + 60_000;
  const run = startBridge(room.bridge, () => ({ ...room.status(), roster: served }), { now: () => (clock += 250) }, { publish: room.publish });
  await until(() => run.published.length >= 3, 'v2 sent several times');
  expect(run.logs.some(line => line.includes('roster rejected: version 1 is older'))).toBe(false);
  served = { ...room.v1, body: { ...room.v1.body, at: room.v1.body.at + 1 } };
  await until(() => run.logs.some(line => line.includes('roster rejected: version 1 is older')), 'the older-roster notice');
}, 60_000);

test('r5 L3 (bridge): a claim from the new host heard before the bridge takes the handoff holds it once it does, though the service withholds the roster after', async () => {
  const bridge = await lowestAgent(crypto.randomUUID(), false);
  const room = await transferredRoom(bridge);
  bridge.recordVerifiedRoster(room.v1);
  const { relay } = fakeRelay();
  let onEnvelope: ((envelope: RelayEnvelope, meta: { cursor?: number }) => unknown) | undefined;
  (bridge as unknown as { createRelayClient: (o: { onEnvelope: typeof onEnvelope }) => Promise<RelayClient> }).createRelayClient = async o => { onEnvelope = o.onEnvelope; return relay; };
  let served = room.v1;
  const run = startBridge(bridge, () => room.status(served), {}, { chain: since => chainOf([room.v1, room.v2])(since) });
  await until(() => !!onEnvelope, 'the relay');
  const botEntry = room.v1.body.devices.find(d => d.id === room.self.id)!;
  await onEnvelope!(await encryptRelayEnvelope({ kind: 'some-later-kind' }, {
    room: room.roomId, from: room.alex.id, id: crypto.randomUUID(), seq: 1, rosterVersion: 3, rosterHash: await hashRosterBody(room.v3.body), rosterHead: room.v3.head,
    lane: 'primary', recipients: [botEntry], sign: room.alex.sign,
  }), { cursor: 3 });
  // Unproven under the old host: no hold, and the one catch-up it earns finds only the handoff.
  await until(() => run.chainAsks.length >= 1, 'the one catch-up');
  expect(existsSync(join(bridge.dir, 'roster-hold.json'))).toBe(false);
  served = room.v2;
  await until(() => bridge.rosterHistory().at(-1)?.body.version === 2, 'the handoff taken');
  await until(() => existsSync(join(bridge.dir, 'roster-hold.json')), 'held on the claim, judged again');
  expect(JSON.parse(readFileSync(join(bridge.dir, 'roster-hold.json'), 'utf8'))).toMatchObject({ behind: { claim: { v: 3 }, from: room.alex.id } });
}, 60_000);

test('r5 (removal pending, bridge): a removal of a member takes out a device admitted here for it that no roster lists yet, as the browser does', async () => {
  const roomId = crypto.randomUUID(), deskMember = crypto.randomUUID(), guestMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, true);
  const self = await bridge.ensureIdentity();
  const guest = await makeDevice(guestMember), pending = await makeDevice(guestMember);
  const deskEntry = await agentEntry(bridge, deskMember, 'human'), guestEntry = await entryOf(roomId, guest), pendingEntry = await entryOf(roomId, pending);
  const v1 = await signRoster({ v: 1, room: roomId, version: 1, prev: '', at: Date.now(), host: self.id,
    devices: [deskEntry, guestEntry].sort((a, b) => a.id.localeCompare(b.id)), removed: [] }, v => bridge.sign(v));
  recordLocalAdmission(bridge.dir, { id: pending.id, publicKey: pending.signPub }, { bound: true }, { memberId: guestMember, role: 'human' });
  recordLocalRemoval(bridge.dir, self.id, { memberId: guestMember }, v1);
  expect(localRemovalsFor(bridge.dir, self.id).map(r => r.id).sort()).toEqual([guest.id, pending.id].sort());
  const record = (e: RosterEntry) => ({ ...listed({ id: e.id, signPub: e.sign, memberId: e.memberId }, 's'), enc: e.enc, encVersion: e.encVersion, encSig: e.encSig });
  const status = {
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: deskMember, ownerId: deskMember,
    members: [{ id: deskMember, name: 'Desk', role: 'human' }, { id: guestMember, name: 'Guest', role: 'human' }],
    devices: [record(deskEntry), record(pendingEntry)], roster: v1,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus;
  const next = await buildNextHostRoster(status, self.id, v1, v => bridge.sign(v), Date.now(), undefined,
    d => localAdmissionBinding(bridge.dir, d, status, v1) ?? false, undefined, localRemovalsFor(bridge.dir, self.id));
  expect(next!.body.devices.map(d => d.id)).toEqual([self.id]);
  expect(next!.body.removed.map(r => r.id).sort()).toEqual([guest.id, pending.id].sort());
});

test('r5 (bridge, at once): a removal recorded after the pass read its trust, every roster write refused, takes effect before that pass sends: a message, a task and a file offer go to the others only', async () => {
  const room = await hostedRoom({ gone: true, at: Date.now() - ROSTER_REFRESH_MS - 60_000 });
  const { relay, enqueued } = fakeRelay();
  (room.bridge as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => relay;
  const bytes = new TextEncoder().encode('notes for the room');
  room.bridge.files.add(bytes);
  const ref = await attachmentRef(bytes, 'notes.txt');
  let mark = -1;
  // The renewal this pass signs reaches the service after the pass worked out its trust: the removal is recorded then,
  // and the work queued, as the local API does while the runner is mid-pass. The service refuses the roster.
  const publish = async () => {
    if (mark < 0) {
      mark = enqueued.length;
      recordLocalRemoval(room.bridge.dir, room.self.id, { deviceId: room.gone.id }, room.v1);
      room.say('after the removal');
      room.say('a file after the removal', [ref]);
      room.plan('a plan after the removal');
    }
    throw new Error('Service unavailable');
  };
  startBridge(room.bridge, room.status, {}, { publish });
  await until(() => mark >= 0, 'the renewal sent');
  await until(() => enqueued.slice(mark).filter(e => e.kind === 'message').length >= 2 && enqueued.slice(mark).some(e => e.kind === 'task'), 'the message, the file and the task');
  const sent = enqueued.slice(mark);
  expect(sent.some(e => e.recipients.includes(room.gone.id))).toBe(false);
  expect(sent.filter(e => e.kind === 'message' || e.kind === 'task').every(e => e.recipients.includes(room.alex.id))).toBe(true);
}, 60_000);

/**
 * The bridge's relay client, real, over `relay` (test-relay-socket.ts): one message dispatched and left unanswered (it goes
 * again after the socket drops: a retry), then a message and a task queued while the transport is blocked; `remove` takes
 * `gone` out; the transport opens and the socket drops. Every frame reaches the others, none names `gone`.
 */
async function bridgeAcross(bridge: BrowserAgent, relay: TestRelay, say: (text: string) => string, plan: ((title: string) => string) | undefined, gone: string, stay: string[], remove: () => Promise<void>) {
  /** The message and task frames handed to the relay client, in order. */
  const queued: string[] = [];
  (bridge as unknown as { createRelayClient: (o: Partial<RelayClientOptions>) => Promise<RelayClient> }).createRelayClient = async o => {
    const client = await BrowserAgent.prototype.createRelayClient.call(bridge, { ...o, WebSocket: relay.WebSocket, wssUpgradeTimeoutMs: 60_000, reconnectBaseMs: 5, reconnectMaxMs: 20, heartbeatIntervalMs: 60_000 });
    const enqueue = client.enqueuePacket.bind(client);
    client.enqueuePacket = (packet, options) => {
      const id = enqueue(packet, options);
      const kind = (packet as { body?: { kind?: unknown } })?.body?.kind;
      if (kind === 'message' || kind === 'task') queued.push(id);
      return id;
    };
    return client;
  };
  return {
    queued,
    async run() {
      await until(() => relay.sockets.length > 0 && relay.sockets.at(-1)!.readyState === 1, 'the relay socket');
      relay.accepting = false;
      let mark = queued.length;
      say('in flight when the device is removed');
      await until(() => queued.length > mark && relay.frames.some(f => f.id === queued[mark]), 'the first frame in flight');
      const ours = [queued[mark]];
      expect(Object.keys(relay.frames.find(f => f.id === queued[mark])!.to)).toContain(gone);
      relay.held = true;
      mark = queued.length;
      say('waiting when the device is removed');
      plan?.('waiting when the device is removed');
      await until(() => queued.length >= mark + (plan ? 2 : 1), 'the waiting frames queued');
      ours.push(...queued.slice(mark));
      await remove();
      const from = relay.frames.length;
      relay.accepting = true;
      relay.held = false;
      relay.drop();
      await until(() => ours.every(id => relay.since(from).some(f => f.id === id)), 'every frame sent again or for the first time');
      const sent = relay.since(from);
      expect(sent.some(f => f.to.includes(gone))).toBe(false);
      for (const id of ours) expect(sent.find(f => f.id === id)!.to).toEqual([...stay].sort());
    },
  };
}

test('r5 (bridge, dispatch): the host removes a device, every roster write refused: the frames queued and the one in flight go to the two others only', async () => {
  const room = await hostedRoom({ gone: true, bob: true });
  const relay = testRelay();
  const across = await bridgeAcross(room.bridge, relay, room.say, room.plan, room.gone.id, [room.alex.id, room.bob.id], async () => {
    recordLocalRemoval(room.bridge.dir, room.self.id, { deviceId: room.gone.id }, room.v1);
  });
  startBridge(room.bridge, room.status, {}, { publish: room.publish });
  await across.run();
}, 60_000);

test('r5 (bridge, dispatch): a bridge adopts the host\'s roster that removes a device: the frames queued and the one in flight go to the two others only', async () => {
  const room = await withheldRemoval();
  const relay = testRelay();
  const host = room.v1.body.host;
  const across = await bridgeAcross(room.bridge, relay, text => { room.say(text); return text; }, undefined, room.gone.id, [host, room.alex.id], async () => {
    room.serve(room.v2);
    await until(() => room.bridge.rosterHistory().at(-1)!.body.version === 2, 'v2 adopted');
  });
  startBridge(room.bridge, room.status);
  await across.run();
}, 60_000);

/**
 * R6 (bridge): an agent's operator request is answered only by a device the roster lists under its operator. The room
 * service lists another person's device under the operator; that device's answer over its WebRTC channel is ignored,
 * and the operator's own device's answer over the same kind of channel settles the request.
 */
async function operatorRoom(lying: boolean) {
  const roomId = crypto.randomUUID(), hostM = crypto.randomUUID(), opM = crypto.randomUUID(), xM = crypto.randomUUID(), botM = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, false);
  const self = await bridge.ensureIdentity();
  const host = await makeDevice(hostM);
  const op = await deviceAbove(self.id, opM), x = await deviceAbove(self.id, xM);
  const bot = { ...await agentEntry(bridge, botM, 'agent'), operatorId: opM };
  const roster = await rosterOf(roomId, host, [await entryOf(roomId, host), await entryOf(roomId, op), await entryOf(roomId, x), bot]);
  return { roomId, bridge, self, host, op, x, opM, xM, botM, roster, lying };
}
async function answerOverWebRtc(room: Awaited<ReturnType<typeof operatorRoom>>, responder: Dev) {
  const { roomId, bridge, self, host, op, x, opM, xM, botM, roster } = room;
  // Only the responder has a session: the one connection the bridge makes is to it.
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: botM, ownerId: host.memberId,
    members: [{ id: host.memberId, name: 'Host', role: 'human' }, { id: opM, name: 'Op', role: 'human' }, { id: xM, name: 'X', role: 'human' }, { id: botM, name: 'Bot', role: 'agent', operatorId: opM }],
    devices: [{ id: self.id, memberId: botM, publicKey: self.publicKey, label: 'bot', admittedAt: 1, session: 's-self' }, listed(host),
      listed(op, responder === op ? 's-op' : undefined),
      // The lie: the service lists X's device under the operator.
      { ...listed(x, responder === x ? 's-x' : undefined), memberId: room.lying ? opM : xM }],
    roster,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const { relay } = fakeRelay();
  (bridge as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => relay;
  const { pcs, create } = openablePc();
  startBridge(bridge, status, { createPeerConnection: create as never, hostPin: host.id.slice(0, 32) });
  await until(() => pcs.length >= 1 && !!pcs[0].localDescription, 'the offer to the responder');
  const pc = pcs[0], [primary, files] = pc.channels;
  const peerSdp = fakeSdp('peer1', 'BB');
  pc.remoteDescription = { type: 'answer', sdp: peerSdp };
  for (const ch of [primary, files]) { ch.readyState = 'open'; ch.stateChanged.fire('open'); }
  await until(() => kindsOf(primary.sent).includes('peer-hello'), 'the hello');
  await answerPeerHello({
    helloText: primary.sent[kindsOf(primary.sent).indexOf('peer-hello')]!, room: roomId, self: { id: responder.id, sign: responder.sign }, selfSession: responder === op ? 's-op' : 's-x',
    localSdp: peerSdp, remoteSdp: pc.localDescription.sdp, send: (text: string) => primary.onMessage.fire(text),
  });
  await until(() => kindsOf(primary.sent).includes('peer-ready'), 'the connection bound');
  // The agent asks its operator (the outbox; the runner signs it and keeps it pending).
  const { askOperatorBrowser } = await import('../browser-agent');
  await until(() => bridge.members().members.some(m => m.id === botM && m.operatorId === opM), 'the members written');
  const asked = await askOperatorBrowser(bridge, { wait: false, draft: { title: 'run rm -rf build', summary: 'dangerous', requestKind: 'approval' }, pollMs: 20 });
  const record = () => bridge.operatorRequestRecord(asked.requestId);
  await until(() => record()?.status === 'pending', 'the request pending');
  const options = record()!.request.options;
  const answer = await signOperatorResponse({ kind: 'operator-response', roomId, requestId: asked.requestId, agentDeviceId: self.id, operatorId: opM,
    responderDeviceId: responder.id, optionId: options[0]!.id, at: Date.now() }, responder.sign, responder.signPub);
  primary.onMessage.fire(JSON.stringify(answer));
  return { record };
}

test('r6 (bridge): a device the service lists under the agent\'s operator, but the roster under another member, answers over WebRTC: the request stays pending', async () => {
  const room = await operatorRoom(true);
  const { record } = await answerOverWebRtc(room, room.x);
  await Bun.sleep(400);
  expect(record()?.status).toBe('pending');
}, 60_000);

test('r6 (bridge, honest): the operator\'s own device answers over WebRTC: the request is answered', async () => {
  const room = await operatorRoom(true);
  const { record } = await answerOverWebRtc(room, room.op);
  await until(() => record()?.status === 'answered', 'the answer taken');
}, 60_000);

/**
 * Re-anchoring a bridge past the history the room service keeps: the service serves version 2,050 and its chain from
 * version 1 starts at version 2,047, so the catch-up fails on the service's answer. The bridge takes the served roster
 * only on a room link from the host its operator opened for it (reanchor.json, used once, before it expires), never on
 * the service's word, and never a roster without a head once it held one.
 */
async function reanchorRoom(options: { legacyAnchor?: boolean; legacyServed?: boolean; mainShaped?: boolean } = {}) {
  const roomId = crypto.randomUUID(), hostM = crypto.randomUUID(), botM = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, false);
  const self = await bridge.ensureIdentity();
  const host = await makeDevice(hostM);
  const entries = [await entryOf(roomId, host), await agentEntry(bridge, botM, 'agent')].sort((a, b) => a.id.localeCompare(b.id));
  const legacy = async (version: number): Promise<SignedRoster> => {
    const body = canonicalize({ v: 1, room: roomId, version, prev: version === 1 ? '' : 'a'.repeat(64), at: Date.now() + version, host: host.id, devices: entries, removed: [] });
    return { body, signature: await host.sign(body) } as SignedRoster;
  };
  const marked = (version: number) => signRoster({ v: 1, room: roomId, version, prev: version === 1 ? '' : 'a'.repeat(64), at: Date.now() + version, host: host.id, devices: entries, removed: [] }, host.sign);
  const v1 = options.legacyAnchor ? await legacy(1) : await marked(1);
  const served = options.legacyServed ? await legacy(2050) : await marked(2050);
  if (options.mainShaped) {
    // As a bridge on main leaves it: a legacy history and an anchor file with no mark.
    writeFileSync(join(bridge.dir, 'roster-history.json'), JSON.stringify([v1]));
    writeFileSync(join(bridge.dir, 'roster-anchor.json'), JSON.stringify({ host: host.id, highest: 1 }));
  } else {
    bridge.recordVerifiedRoster(v1, host.id);
  }
  const kept = Array.from({ length: 4 }, (_, i) => ({ roster: { ...served, body: { ...served.body, version: 2047 + i } } }));
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: botM, ownerId: hostM,
    members: [{ id: hostM, name: 'Host', role: 'human' }, { id: botM, name: 'Bot', role: 'agent', operatorId: hostM }],
    devices: [{ id: self.id, memberId: botM, publicKey: self.publicKey, label: 'bot', admittedAt: 1, session: 's-self' }, listed(host)],
    roster: served,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const start = () => startBridge(bridge, status, { hostPin: host.id.slice(0, 32) }, { chain: async () => ({ steps: kept, complete: false }) });
  /** Runs the bridge until it says it needs a link (or the host changed), then stops it. */
  const relinked = async () => {
    const { needsRelink } = await import('../browser-agent');
    start();
    await until(() => needsRelink(bridge.dir), 'the bridge says it needs a link');
    for (const stop of stops.splice(0)) await stop();
  };
  return { roomId, bridge, host, served, start, relinked, marked, newest: () => bridge.rosterHistory().at(-1)!.body.version };
}

test('re-anchor (bridge): without a link the bridge keeps its roster and says it needs one; a link from the host, used once, brings it back and clears the holds it settles', async () => {
  const room = await reanchorRoom();
  const { recordReanchorPin, needsRelink } = await import('../browser-agent');
  const first = room.start();
  await until(() => needsRelink(room.bridge.dir), 'the bridge says it needs a link');
  expect(first.logs.some(line => line.includes('meshrooms-agent reanchor'))).toBe(true);
  expect(room.newest()).toBe(1);
  // The service alone never brings it back, however many passes.
  const at = first.polls();
  await until(() => first.polls() >= at + 5, 'more passes');
  expect(room.newest()).toBe(1);
  for (const stop of stops.splice(0)) await stop();
  // A hold kept from before that the re-anchored roster settles is cleared with it.
  writeFileSync(join(room.bridge.dir, 'roster-hold.json'), JSON.stringify({ ahead: 9 }));
  recordReanchorPin(room.bridge.dir, room.host.id.slice(0, 32));
  room.start();
  await until(() => room.newest() === 2050, 'the served roster taken from the link');
  expect(room.bridge.rosterHistory().map(r => r.body.version)).toEqual([2050]);
  expect(existsSync(join(room.bridge.dir, 'reanchor.json'))).toBe(false);
  expect(needsRelink(room.bridge.dir)).toBe(false);
  await until(() => !existsSync(join(room.bridge.dir, 'roster-hold.json')) || readFileSync(join(room.bridge.dir, 'roster-hold.json'), 'utf8').trim() === '', 'the hold cleared');
}, 60_000);

test('re-anchor (bridge): a hold naming a version above the re-anchored roster survives it (R4)', async () => {
  const room = await reanchorRoom();
  const { recordReanchorPin } = await import('../browser-agent');
  await room.relinked();
  writeFileSync(join(room.bridge.dir, 'roster-hold.json'), JSON.stringify({ ahead: 3000 }));
  recordReanchorPin(room.bridge.dir, room.host.id.slice(0, 32));
  const run = room.start();
  await until(() => room.newest() === 2050, 'the served roster taken from the link');
  const at = run.polls();
  await until(() => run.polls() >= at + 3, 'more passes');
  expect(JSON.parse(readFileSync(join(room.bridge.dir, 'roster-hold.json'), 'utf8'))).toMatchObject({ ahead: 3000 });
}, 60_000);

test('re-anchor (bridge): a proven claim naming a version above the re-anchored roster survives it, and keeps the bridge held (R4, claim hold)', async () => {
  const room = await reanchorRoom();
  const { recordReanchorPin } = await import('../browser-agent');
  const { hashRosterBody } = await import('../../src/browser/relay-crypto');
  await room.relinked();
  // The host's own device says, under the host's head signature, that it holds version 3000.
  const v3000 = await room.marked(3000);
  const claim = { v: 3000, h: await hashRosterBody(v3000.body), s: v3000.head };
  writeFileSync(join(room.bridge.dir, 'roster-hold.json'), JSON.stringify({ behind: { claim, from: room.host.id } }));
  recordReanchorPin(room.bridge.dir, room.host.id.slice(0, 32));
  const run = room.start();
  await until(() => room.newest() === 2050, 'the served roster taken from the link');
  const at = run.polls();
  await until(() => run.polls() >= at + 3, 'more passes');
  expect(JSON.parse(readFileSync(join(room.bridge.dir, 'roster-hold.json'), 'utf8'))).toMatchObject({ behind: { claim: { v: 3000 }, from: room.host.id } });
}, 60_000);

test('re-anchor (bridge): a link from another host is refused with nothing recorded; one past its ten minutes, or refused when used, brings nothing back', async () => {
  const room = await reanchorRoom();
  const { recordReanchorPin, needsRelink, REANCHOR_FILE } = await import('../browser-agent');
  // Before the bridge says it needs a link, nothing is recorded, not even the host's own pin.
  expect(() => recordReanchorPin(room.bridge.dir, room.host.id.slice(0, 32))).toThrow('does not need a link');
  await room.relinked();
  const other = (await makeDevice(crypto.randomUUID())).id.slice(0, 32);
  expect(() => recordReanchorPin(room.bridge.dir, other)).toThrow('names another host');
  expect(() => recordReanchorPin(room.bridge.dir, other, { newHost: true })).toThrow('names another host');
  expect(existsSync(join(room.bridge.dir, REANCHOR_FILE))).toBe(false);
  // A record the runner refuses when it uses it (here: written by hand for another host) is gone after that pass.
  writeFileSync(join(room.bridge.dir, REANCHOR_FILE), JSON.stringify({ pin: other, until: Date.now() + 60_000 }));
  const run = room.start();
  await until(() => run.logs.some(line => line.startsWith('roster rejected: version 2050 could not be taken')), 'the other host refused');
  expect(existsSync(join(room.bridge.dir, REANCHOR_FILE))).toBe(false);
  expect(needsRelink(room.bridge.dir)).toBe(true);
  for (const stop of stops.splice(0)) await stop();
  recordReanchorPin(room.bridge.dir, room.host.id.slice(0, 32), { now: Date.now() - 11 * 60_000 });
  const again = room.start();
  const at = again.polls();
  await until(() => again.polls() >= at + 5, 'more passes');
  expect(room.newest()).toBe(1);
}, 60_000);

test('re-anchor (bridge, upgrade): a bridge left as main leaves it (legacy roster, no mark) comes back on a link, onto a legacy roster or one with a head', async () => {
  const { recordReanchorPin } = await import('../browser-agent');
  for (const legacyServed of [true, false]) {
    const room = await reanchorRoom({ legacyAnchor: true, legacyServed, mainShaped: true });
    expect(room.bridge.rosterMarked()).toBe(false);
    await room.relinked();
    recordReanchorPin(room.bridge.dir, room.host.id.slice(0, 32));
    room.start();
    await until(() => room.newest() === 2050, 'the served roster taken');
    expect(room.bridge.rosterMarked()).toBe(!legacyServed);
    for (const stop of stops.splice(0)) await stop();
  }
}, 60_000);

test('re-anchor (bridge, downgrade): once it held a roster with a head, one without is no reason to need a link, its history lost or not, and no link can be recorded for it', async () => {
  const { recordReanchorPin, needsRelink } = await import('../browser-agent');
  for (const historyLost of [false, true]) {
    const room = await reanchorRoom({ legacyServed: true });
    // Its history lost meanwhile: the mark kept in roster-anchor.json still says so.
    if (historyLost) writeFileSync(join(room.bridge.dir, 'roster-history.json'), JSON.stringify([]));
    expect(room.bridge.rosterMarked()).toBe(true);
    const run = room.start();
    await until(() => run.logs.some(line => line.startsWith('roster rejected') && line.includes('no head')), 'the legacy roster refused');
    const at = run.polls();
    await until(() => run.polls() >= at + 5, 'more passes');
    // A served roster that does not verify is no reason to relink (R5), so no link can be recorded for it.
    expect(needsRelink(room.bridge.dir)).toBe(false);
    expect(() => recordReanchorPin(room.bridge.dir, room.host.id.slice(0, 32))).toThrow('does not need a link');
    expect(room.bridge.rosterHistory().map(r => r.body.version)).toEqual(historyLost ? [] : [1]);
    for (const stop of stops.splice(0)) await stop();
  }
}, 60_000);

test('reanchor is the operator\'s: refused in a wake; it records a link only for the host the bridge holds the room under while it needs one, and a new host only on its typed fingerprint', async () => {
  const kit = await import('./bridge-runner-kit');
  const r = kit.room();
  const { agentCli } = await import('../agent-cli');
  const { RELINK_FILE, HOST_CHANGED_FILE } = await import('../browser-agent');
  const pin = 'ab'.repeat(16), other = 'cd'.repeat(16), key = 'K'.repeat(43);
  const link = `http://127.0.0.1:1/r/${kit.roomId}#k=${key}&h=${pin}`, otherLink = `http://127.0.0.1:1/r/${kit.roomId}#k=${key}&h=${other}`;
  const saved = ['MESHROOMS_AGENT_HOME', 'MESHROOMS_WAKE_ROOM', 'MESHROOMS_WAKE_DIR'].map(k => [k, process.env[k]] as const);
  const recorded = () => existsSync(join(r.agent.dir, 'reanchor.json'));
  try {
    process.env.MESHROOMS_AGENT_HOME = r.home; delete process.env.MESHROOMS_WAKE_ROOM; delete process.env.MESHROOMS_WAKE_DIR;
    await expect(agentCli(['reanchor', '--room', kit.roomId, '--link', `http://127.0.0.1:1/r/${kit.roomId}#k=${key}`])).rejects.toThrow('no host pin');
    await expect(agentCli(['reanchor', '--room', kit.roomId, '--link', `http://127.0.0.1:1/r/${crypto.randomUUID()}#k=${key}&h=${pin}`])).rejects.toThrow('another room');
    // Not stuck: nothing to record.
    await expect(agentCli(['reanchor', '--room', kit.roomId, '--link', link])).rejects.toThrow('does not need a link');
    expect(recorded()).toBe(false);
    // Stuck behind the service's history under the same host: its link is recorded, for ten minutes.
    writeFileSync(join(r.agent.dir, RELINK_FILE), JSON.stringify({ version: 1, offered: 3000, host: pin + 'ef'.repeat(16) }));
    expect(await agentCli(['reanchor', '--room', kit.roomId, '--link', link])).toMatchObject({ reanchor: 'recorded' });
    expect(r.agent.reanchorPin()).toEqual({ pin });
    expect(r.agent.reanchorPin(Date.now() + 11 * 60_000)).toBeUndefined();
    rmSync(join(r.agent.dir, 'reanchor.json'));
    // Another host's link, with or without --new-host, is refused while the bridge needs its own host's link.
    await expect(agentCli(['reanchor', '--room', kit.roomId, '--link', otherLink])).rejects.toThrow('names another host');
    await expect(agentCli(['reanchor', '--room', kit.roomId, '--link', otherLink, '--new-host', other])).rejects.toThrow('names another host');
    expect(recorded()).toBe(false);
    // The host changed while it was away: a link alone is refused; --new-host must be typed and be the link's pin.
    rmSync(join(r.agent.dir, RELINK_FILE));
    writeFileSync(join(r.agent.dir, HOST_CHANGED_FILE), JSON.stringify({ version: 1, offered: 3000, anchored: pin + 'ef'.repeat(16), served: other + '12'.repeat(16) }));
    await expect(agentCli(['reanchor', '--room', kit.roomId, '--link', otherLink])).rejects.toThrow('--new-host');
    await expect(agentCli(['reanchor', '--room', kit.roomId, '--link', otherLink, '--new-host', pin])).rejects.toThrow('does not match this link');
    await expect(agentCli(['reanchor', '--room', kit.roomId, '--link', link, '--new-host', pin])).rejects.toThrow('has to come from the host directly');
    await expect(agentCli(['reanchor', '--room', kit.roomId, '--link', otherLink, '--new-host', 'zz'])).rejects.toThrow('fingerprint');
    expect(recorded()).toBe(false);
    const spaced = (other.match(/.{4}/g) ?? []).join(' ').toUpperCase();
    expect(await agentCli(['reanchor', '--room', kit.roomId, '--link', otherLink, '--new-host', spaced])).toMatchObject({ reanchor: 'recorded', newHost: other });
    expect(r.agent.reanchorPin()).toEqual({ pin: other, newHost: true });
    rmSync(join(r.agent.dir, 'reanchor.json'));
    process.env.MESHROOMS_WAKE_ROOM = kit.roomId;
    await expect(agentCli(['reanchor', '--room', kit.roomId, '--link', otherLink, '--new-host', other])).rejects.toThrow("isn't available to an agent the room watcher woke");
    expect(recorded()).toBe(false);
  } finally {
    for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(r.home, { recursive: true, force: true });
  }
});

// Round 9 (from the review's test): the bridge's certifyLocalAdmissions asks rosterHeld() again after signing a
// certificate and before roster-delegate. Here the hold (a stale roster, by the runner's clock) starts while the
// certificate is signed: that certificate is never sent; once the hold lifts, a later pass certifies.
test('round 9: a hold that starts while the certificate is signed stops roster-delegate; the next pass after it certifies', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), meMember = crypto.randomUUID(), botMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, true);
  const self = await bridge.ensureIdentity();
  const host = await deviceAbove(self.id, hostMember);
  const bot = await deviceAbove(self.id, botMember, 'agent', meMember);
  const roster = await rosterOf(roomId, host, [await entryOf(roomId, host), await agentEntry(bridge, meMember, 'human')]);
  const botEntry = await entryOf(roomId, bot), hostEntry = await entryOf(roomId, host);
  recordLocalAgent(bridge.dir, { id: bot.id, publicKey: bot.signPub }, { operatorId: meMember });
  const record = (e: RosterEntry, session: string) => ({ ...listed({ id: e.id, signPub: e.sign, memberId: e.memberId }, session), enc: e.enc, encVersion: e.encVersion, encSig: e.encSig });
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: meMember, ownerId: hostMember,
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: meMember, name: 'Me', role: 'human' }, { id: botMember, name: 'Bot', role: 'agent', operatorId: meMember }],
    devices: [{ id: self.id, memberId: meMember, publicKey: self.publicKey, label: 'me', admittedAt: 1, session: 's-self' }, record(hostEntry, 's-host'), record(botEntry, 's-bot')],
    roster, settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as unknown as RoomStatus);
  const delegated: RosterEntry[] = [];
  const { relay } = fakeRelay();
  (bridge as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => relay;
  (bridge as unknown as { command: (action: string, payload?: any) => Promise<unknown> }).command = async (action, payload) => {
    if (action === 'status') return status();
    if (action === 'roster-delegate') delegated.push(payload.entry);
    return {};
  };
  // The runner's clock jumps past the staleness window exactly while the first certificate is signed, then comes back.
  let offset = 0, certSigns = 0;
  const realSign = bridge.sign.bind(bridge);
  (bridge as unknown as { sign: (v: unknown) => Promise<string> }).sign = async (v: unknown) => {
    const s = await realSign(v as never);
    if ((v as { kind?: unknown })?.kind === 'roster-cert' && ++certSigns === 1) {
      offset = ROSTER_STALE_MS + 3_600_000;
      setTimeout(() => { offset = 0; }, 0);
    }
    return s;
  };
  const abort = new AbortController();
  const loop = runBridge(bridge, () => {}, { signal: abort.signal, now: () => Date.now() + offset, pause: () => Bun.sleep(15), idlePollEvery: 1, gatherMs: 0, gatherDeadlineMs: 50, createPeerConnection: () => stubPc() }).catch(error => error);
  stops.push(async () => { abort.abort(); await loop; });
  await until(() => certSigns >= 1, 'the first certificate signed');
  await until(() => delegated.length > 0, 'a certificate sent on a later pass');
  // The first one signed was not sent: it took a second signing for the one that went.
  expect(certSigns).toBeGreaterThanOrEqual(2);
  expect(delegated.length).toBe(1);
  expect(delegated[0]).toMatchObject({ id: bot.id, cert: { by: self.id, base: { version: 1 } } });
}, 30_000);

test('tasks, reactions, retractions, and topic curation on a bridge converge by lowest signed-body hash regardless of arrival order, and task keys scope by signer (#419)', async () => {
  const { foldBoard } = await import('../../src/browser/board');
  const { isRetracted } = await import('../../src/browser/retractions');
  const { buildTopicAssignOp, effectiveTopicTag } = await import('../../src/browser/topic-curation');
  const { supersedes } = await import('../../src/browser/op-choice');

  const roomId = crypto.randomUUID(), botMember = crypto.randomUUID(), hostMember = crypto.randomUUID(), alexMember = crypto.randomUUID();
  const host = await makeDevice(hostMember), alex = await makeDevice(alexMember);

  const sharedTaskOpId = crypto.randomUUID();
  const taskA = { ...taskBody({ roomId, deviceId: alex.id, memberId: alexMember, change: { title: 'Board Alpha', status: 'todo' } }), id: sharedTaskOpId, visibility: 'room' as const };
  const taskB = { ...taskA, title: 'Board Beta', status: 'doing' as const };
  const hostTaskSameId = { ...taskBody({ roomId, deviceId: host.id, memberId: hostMember, change: { title: 'Host Task' } }), id: sharedTaskOpId, visibility: 'room' as const };
  const lowerTask = supersedes({ body: taskA }, { body: taskB }) ? taskB : taskA;

  const msgLive = { kind: 'message' as const, roomId, id: crypto.randomUUID(), deviceId: alex.id, memberId: alexMember, text: 'hello bridge', at: 1000, visibility: 'room' as const, seq: 1 };
  const msgDel = { ...msgLive, id: crypto.randomUUID(), text: 'delete me', seq: 2 };

  const reactId = crypto.randomUUID();
  const reactA = { kind: 'reaction' as const, roomId, id: reactId, deviceId: alex.id, memberId: alexMember, messageId: msgLive.id, emoji: '👍' as const, revision: 1, at: 1100, visibility: 'room' as const };
  const reactB = { ...reactA, emoji: '🎉' as const };
  const lowerReact = supersedes({ body: reactA }, { body: reactB }) ? reactB : reactA;

  const retractId = crypto.randomUUID(), decoyTarget = crypto.randomUUID();
  const retractReal = { kind: 'retract' as const, roomId, id: retractId, deviceId: alex.id, memberId: alexMember, at: 1200, target: msgDel.id, visibility: 'room' as const };
  let retractDecoy = { ...retractReal, target: decoyTarget, at: 1201 };
  for (let t = 1201; !supersedes({ body: retractDecoy }, { body: retractReal }); t++) retractDecoy = { ...retractDecoy, at: t };

  const curId = crypto.randomUUID();
  const curA = { ...buildTopicAssignOp({ roomId, deviceId: alex.id, memberId: alexMember, id: curId, targetKind: 'message', targetId: msgLive.id, topicTag: 'alpha', revision: 1, at: 1300 }), visibility: 'room' as const };
  const curB = { ...curA, topicTag: 'beta' };
  const lowerCur = supersedes({ body: curA }, { body: curB }) ? curB : curA;

  for (const forward of [true, false]) {
    const bridge = await lowestAgent(roomId, false);
    const self = await bridge.ensureIdentity();
    const botEntry = await agentEntry(bridge, botMember, 'agent');
    const roster = await rosterOf(roomId, host, [await entryOf(roomId, host), await entryOf(roomId, alex), botEntry]);
    const { relay } = fakeRelay();
    let onEnvelope: ((envelope: RelayEnvelope, meta: { cursor?: number }) => unknown) | undefined;
    (bridge as unknown as { createRelayClient: (o: { onEnvelope: typeof onEnvelope }) => Promise<RelayClient> }).createRelayClient = async o => { onEnvelope = o.onEnvelope; return relay; };
    const status = (): RoomStatus => ({
      roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: botMember, ownerId: hostMember, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
      members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: alexMember, name: 'Alex', role: 'human' }, { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember }],
      devices: [{ id: self.id, memberId: botMember, publicKey: self.publicKey, label: 'bot', admittedAt: 1, session: 's-self' }, listed(host), listed(alex)],
      roster,
      settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
    } as RoomStatus);

    let seq = 0;
    const sendFrom = async (sender: Dev, packet: unknown) => onEnvelope!(await encryptRelayEnvelope(packet, {
      room: roomId, from: sender.id, id: crypto.randomUUID(), seq: ++seq, rosterVersion: 1, lane: 'primary', recipients: [botEntry], sign: sender.sign,
    }), { cursor: seq });
    const signBy = async <T extends object>(sender: Dev, body: T) => ({ body, signature: await sender.sign(body) });

    const run = startBridge(bridge, status);
    await until(() => !!onEnvelope && run.polls() >= 2, 'the relay');

    await sendFrom(alex, await signBy(alex, msgLive));
    await sendFrom(alex, await signBy(alex, msgDel));
    await until(() => bridge.messages().length === 2, 'initial messages');

    const tasks = forward ? [taskA, taskB] : [taskB, taskA];
    const reacts = forward ? [reactA, reactB] : [reactB, reactA];
    const retracts = forward ? [retractDecoy, retractReal] : [retractReal, retractDecoy];
    const curations = forward ? [curA, curB] : [curB, curA];

    await sendFrom(host, { kind: 'board', roomId, ops: [await signBy(host, hostTaskSameId)] });
    await sendFrom(alex, { kind: 'board', roomId, ops: [await signBy(alex, tasks[0])] });
    await sendFrom(alex, { kind: 'reactions', roomId, ops: [await signBy(alex, reacts[0])] });
    await sendFrom(alex, { kind: 'retractions', roomId, ops: [await signBy(alex, retracts[0])] });
    await sendFrom(alex, { kind: 'topic-curation', roomId, ops: [await signBy(alex, curations[0])] });
    await until(() => bridge.taskOps().length === 2 && bridge.reactionOps().length === 1 && bridge.retractOps().length === 1 && bridge.topicCurationOps().length === 1, 'first ops');

    // Deliver the second body via sync envelopes (simulating peer resync), then resend both in reverse order.
    await sendFrom(alex, { kind: 'board', roomId, ops: [await signBy(alex, tasks[1])] });
    await sendFrom(alex, { kind: 'reactions', roomId, ops: [await signBy(alex, reacts[1])] });
    await sendFrom(alex, { kind: 'retractions', roomId, ops: [await signBy(alex, retracts[1])] });
    await sendFrom(alex, { kind: 'topic-curation', roomId, ops: [await signBy(alex, curations[1])] });
    await sendFrom(alex, { kind: 'board', roomId, ops: [await signBy(alex, tasks[0]), await signBy(alex, tasks[1])] });

    await until(() => foldBoard(bridge.taskOps().map(p => p.body)).some(t => t.title === lowerTask.title)
      && bridge.reactionChips()[0]?.emoji === lowerReact.emoji
      && isRetracted(bridge.messages().find(m => m.packet.body.id === msgDel.id)!)
      && effectiveTopicTag(bridge.topicCurationState(), 'message', msgLive.id, undefined) === lowerCur.topicTag, 'converged state');

    expect(foldBoard(bridge.taskOps().map(p => p.body)).map(t => t.title).sort()).toEqual([lowerTask.title, 'Host Task'].sort());
    const taskSeqs = bridge.taskOps().map(p => p.seq);
    expect(taskSeqs).toEqual([...taskSeqs].sort((a, b) => a - b));
    expect(new Set(taskSeqs).size).toBe(taskSeqs.length);
    expect(bridge.reactionChips()).toEqual([{ messageId: msgLive.id, emoji: lowerReact.emoji, memberIds: [alexMember] }]);
    expect(bridge.retractOps().filter(p => p.body.target === msgDel.id).map(p => p.body)).toEqual([retractReal]);
    expect(bridge.topicCurationOps().map(p => p.body)).toEqual([lowerCur]);

    for (const stop of stops.splice(0)) await stop();
  }
}, 90_000);
