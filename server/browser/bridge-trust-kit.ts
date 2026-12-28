/**
 * Shared test harness for bridge-trust*.test.ts: device/roster factories, stub/openable peer connections,
 * fake relay, startBridge runner helper, and shared room fixtures.
 */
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


export const origin = 'http://127.0.0.1:1';
export const dirs: string[] = [];
export const stops: (() => void | Promise<void>)[] = [];
export async function cleanupTrust() {
  for (const stop of stops.splice(0)) await stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}
export const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), 'mr-bridge-trust-')); dirs.push(dir); return dir; };
export const until = async (done: () => boolean, what = 'condition') => {
  for (const by = Date.now() + 20_000; !done();) { if (Date.now() > by) throw new Error(`timed out waiting for ${what}`); await Bun.sleep(20); }
};

export type Dev = { id: string; signPub: string; sign: SignFn; encPub: string; memberId: string; role: 'human' | 'agent'; operatorId?: string };

export async function makeDevice(memberId: string, role: 'human' | 'agent' = 'human', operatorId?: string): Promise<Dev> {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']) as CryptoKeyPair;
  const signPub = base64(await crypto.subtle.exportKey('raw', keys.publicKey));
  const enc = await generateEncKeyPair(false);
  const sign: SignFn = async value => base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, encode(value)));
  return { id: await deviceId(signPub), signPub, sign, encPub: await exportRawPublicKey(enc.publicKey), memberId, role, ...(operatorId ? { operatorId } : {}) };
}
/** A device whose id sorts after `self`, so the bridge is the one to offer it a connection. */
export async function deviceAbove(self: string, memberId: string, role: 'human' | 'agent' = 'human', operatorId?: string): Promise<Dev> {
  for (;;) { const d = await makeDevice(memberId, role, operatorId); if (d.id > self) return d; }
}
export async function entryOf(roomId: string, dev: Dev): Promise<RosterEntry> {
  return {
    id: dev.id, sign: dev.signPub, enc: dev.encPub, encVersion: 1,
    encSig: await signEncBinding(dev.sign, { room: roomId, deviceId: dev.id, enc: dev.encPub, encVersion: 1 }),
    cap: await signDeviceCapability(dev.sign, { room: roomId, deviceId: dev.id, enc: dev.encPub, encVersion: 1, at: 1 }),
    memberId: dev.memberId, role: dev.role, ...(dev.operatorId ? { operatorId: dev.operatorId } : {}),
  };
}
export async function agentEntry(agent: BrowserAgent, memberId: string, role: 'human' | 'agent'): Promise<RosterEntry> {
  const identity = await agent.ensureIdentity();
  return { id: identity.id, sign: identity.publicKey, ...await agent.encBinding(), memberId, role };
}
/** The member record a host carries with timed entries (src/browser/roster-trust.ts, nextMemberJoins). */
export const joinsOf = (entries: RosterEntry[], previous?: SignedRoster) =>
  entries.length && entries.every(e => e.admittedAt !== undefined) ? { memberJoins: nextMemberJoins(previous, entries).memberJoins } : {};
export async function rosterOf(roomId: string, host: { id: string; sign: SignFn }, entries: RosterEntry[], version = 1, previous?: SignedRoster): Promise<SignedRoster> {
  return signRoster({
    v: 1, room: roomId, version, prev: previous ? await hashRosterBody(previous.body) : '', at: Date.now() + version, host: host.id,
    devices: [...entries].sort((a, b) => a.id.localeCompare(b.id)), removed: [], ...joinsOf(entries, previous),
  }, host.sign);
}
export const listed = (dev: { id: string; signPub: string; memberId: string }, session?: string) =>
  ({ id: dev.id, memberId: dev.memberId, publicKey: dev.signPub, label: 'device', admittedAt: 1, ...(session ? { session } : {}) });

/** Of a few fresh agents, the one whose id sorts lowest: devices drawn above it come quickly. */
export async function lowestAgent(roomId: string, person: boolean): Promise<BrowserAgent> {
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
export function stubPc(): RTCPeerConnection {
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
export function fakeRelay(sealed?: string) {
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
export function startBridge(agent: BrowserAgent, status: () => RoomStatus, options: Parameters<typeof runBridge>[2] = {}, service: { chain?: (since: number) => unknown; publish?: (roster: SignedRoster) => unknown } = {}) {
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

/** Rosters `from` signs after `prev`: its own (`to` itself) or a host transfer to `to`. */
export async function stepBy(roomId: string, from: { sign: SignFn }, to: { id: string }, entries: RosterEntry[], prev: SignedRoster, removed: { id: string; at: number; revoked: boolean }[] = []) {
  return signRoster({ v: 1, room: roomId, version: prev.body.version + 1, prev: await hashRosterBody(prev.body), at: prev.body.at + 1, host: to.id,
    devices: [...entries].sort((a, b) => a.id.localeCompare(b.id)), removed, ...joinsOf(entries, prev) }, from.sign);
}
/** A `roster-chain` answer from the rosters a service keeps (those after `since`; `include` adds the one under it). */
export const chainOf = (rosters: SignedRoster[]) => (since: number, include = false) =>
  ({ since, current: rosters.at(-1)!.body.version, steps: rosters.filter(r => r.body.version > since || (include && r.body.version === since)).map(roster => ({ roster })), complete: true });

/** A room where `host` hosted v1, handed the room to Alex in v2, and Alex signed v3 and v4, with this agent's entry in each. */
export async function transferredRoom(agent: BrowserAgent) {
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


/** A roster as releases before roster heads signed it: the canonical body alone, no head mark and no head. */
export async function legacyOf(roomId: string, by: { id: string; sign: SignFn }, entries: RosterEntry[], version: number, at: number, previous?: SignedRoster): Promise<SignedRoster> {
  const body = canonicalize({ v: 1 as const, room: roomId, version, prev: previous ? await hashRosterBody(previous.body) : '', at, host: by.id,
    devices: [...entries].sort((a, b) => a.id.localeCompare(b.id)), removed: [] });
  return { body, signature: await by.sign(body) };
}
/** The upgraded host's next roster over the same devices: marked and with a head, as every roster is signed now. */
export async function renewedOf(by: { sign: SignFn }, previous: SignedRoster, at: number): Promise<SignedRoster> {
  const { hv: _, ...body } = previous.body;
  return signRoster({ ...body, version: previous.body.version + 1, at, prev: await hashRosterBody(previous.body) }, by.sign);
}


/** A room where the host's roster v2 removed `gone`, while the service keeps serving v1 (the withheld removal). */
export async function withheldRemoval(options: { at?: number } = {}) {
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


/** A connection whose channels the test opens, as bridge-runner.test.ts helloRig makes them. */
export function openablePc() {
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
export const kindsOf = (sent: string[]) => sent.map(raw => { try { return JSON.parse(raw).kind as unknown; } catch { return undefined; } });


/** The entry as a host on an older release lists it: without a capability statement (src/browser/relay-crypto.ts, DeviceCapability). */
export const uncapped = ({ cap: _cap, ...entry }: RosterEntry): RosterEntry => entry;


/**
 * A host bridge's room, with a room service that fails every roster-publish (`fail`), answers with the roster it holds
 * (`old`), or takes a roster only as the next one after the one it holds (`take`), as the lobby does.
 */
export async function hostedRoom(options: { gone?: boolean; legacy?: number; at?: number; bob?: boolean } = {}) {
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
export const oneRosterPerVersion = async (rosters: SignedRoster[]) => {
  const versions = new Map<number, Set<string>>();
  for (const r of rosters) versions.set(r.body.version, (versions.get(r.body.version) ?? new Set()).add(await hashRosterBody(r.body)));
  return [...versions.values()].every(hashes => hashes.size === 1);
};

