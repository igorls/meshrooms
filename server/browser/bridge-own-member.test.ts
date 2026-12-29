import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RTCPeerConnection } from 'werift';
import { base64, deviceId, encode, type RoomStatus } from '../../src/browser/protocol';
import type { RelayClient } from '../../src/browser/relay-client';
import { exportRawPublicKey, generateEncKeyPair, signEncBinding, signRoster, type RosterEntry, type SignFn, type SignedRoster } from '../../src/browser/relay-crypto';
import { nextMemberJoins } from '../../src/browser/roster-stamp';
import { signDeviceCapability } from '../../src/browser/roster-crypto';
import { BrowserAgent, HOST_CHANGED_FILE, NotOnRoster, PERSON_STATUS_FILE, RELINK_FILE, ownRosterMember, recordLocalAgent, recordReanchorPin, runBridge } from '../browser-agent';

/**
 * A person device's own member (ownRosterMember) and a host bridge past the room service's history, against the real
 * runner (runBridge) and a scripted room service that names another member as the host device's own.
 */

const origin = 'http://127.0.0.1:1';
const dirs: string[] = [];
const stops: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), 'mr-own-member-')); dirs.push(dir); return dir; };
const until = async (done: () => boolean, what = 'condition') => {
  for (const by = Date.now() + 20_000; !done();) { if (Date.now() > by) throw new Error(`timed out waiting for ${what}`); await Bun.sleep(20); }
};

type Dev = { id: string; signPub: string; sign: SignFn; encPub: string; memberId: string; role: 'human' | 'agent' };
async function makeDevice(memberId: string, role: 'human' | 'agent' = 'human'): Promise<Dev> {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']) as CryptoKeyPair;
  const signPub = base64(await crypto.subtle.exportKey('raw', keys.publicKey));
  const enc = await generateEncKeyPair(false);
  const sign: SignFn = async value => base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, encode(value)));
  return { id: await deviceId(signPub), signPub, sign, encPub: await exportRawPublicKey(enc.publicKey), memberId, role };
}
async function deviceAbove(self: string, memberId: string): Promise<Dev> { for (;;) { const d = await makeDevice(memberId); if (d.id > self) return d; } }
async function entryOf(roomId: string, dev: Dev, admittedAt?: number): Promise<RosterEntry> {
  return {
    id: dev.id, sign: dev.signPub, enc: dev.encPub, encVersion: 1,
    encSig: await signEncBinding(dev.sign, { room: roomId, deviceId: dev.id, enc: dev.encPub, encVersion: 1 }),
    cap: await signDeviceCapability(dev.sign, { room: roomId, deviceId: dev.id, enc: dev.encPub, encVersion: 1, at: 1 }),
    memberId: dev.memberId, role: dev.role, ...(admittedAt !== undefined ? { admittedAt } : {}),
  };
}
async function agentEntry(agent: BrowserAgent, memberId: string, role: 'human' | 'agent', admittedAt?: number): Promise<RosterEntry> {
  const identity = await agent.ensureIdentity();
  return { id: identity.id, sign: identity.publicKey, ...await agent.encBinding(), memberId, role, ...(admittedAt !== undefined ? { admittedAt } : {}) };
}
const listed = (dev: { id: string; signPub: string; memberId: string }, session?: string) =>
  ({ id: dev.id, memberId: dev.memberId, publicKey: dev.signPub, label: 'device', admittedAt: 1, ...(session ? { session } : {}) });

/** A person bridge whose identity sorts first among a few, so it offers to every peer. */
async function lowestAgent(roomId: string): Promise<BrowserAgent> {
  const made: { agent: BrowserAgent; id: string }[] = [];
  for (let i = 0; i < 4; i++) {
    const home = tempDir();
    const agent = new BrowserAgent(home, origin, roomId, { person: { identityFile: join(home, 'identity.json') } });
    made.push({ agent, id: (await agent.ensureIdentity()).id });
  }
  made.sort((a, b) => a.id.localeCompare(b.id));
  const agent = made[0]!.agent;
  mkdirSync(join(agent.dir, 'outbox'), { recursive: true });
  writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin, roomId }));
  return agent;
}
function stubPc(): RTCPeerConnection {
  const channel = () => ({ readyState: 'connecting', bufferedAmount: 0, bufferedAmountLowThreshold: 0, bufferedAmountLow: { subscribe() {} }, stateChanged: { subscribe() {} }, onMessage: { subscribe() {} }, send() {}, close() {} });
  return {
    connectionState: 'connecting', iceConnectionState: 'checking', signalingState: 'stable', localDescription: undefined, remoteDescription: undefined,
    onDataChannel: { subscribe() {} }, connectionStateChange: { subscribe() {} }, iceConnectionStateChange: { subscribe() {} },
    onIceCandidate: { subscribe() { return { unSubscribe() {} }; } }, createDataChannel: channel,
    createOffer: async () => ({ type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=ice-ufrag:stub\r\n' }),
    createAnswer: async () => ({ type: 'answer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=ice-ufrag:stub\r\n' }),
    async setLocalDescription(d: unknown) { (this as { localDescription?: unknown }).localDescription = d; },
    async setRemoteDescription(d: unknown) { (this as { remoteDescription?: unknown }).remoteDescription = d; }, setConfiguration: () => {}, close: async () => {},
  } as unknown as RTCPeerConnection;
}
/** A relay that is always connected and records every packet the bridge hands it. */
function fakeRelay() {
  const enqueued: { kind: string; recipients: string[] }[] = [];
  const relay = {
    isConnected: () => true, statusLive: false, currentFileInFlightBytes: 0, pendingPrimaryCount: 0, abandonedCursors: 0, lastHeardAt: 0,
    queueStats: () => ({}), start() {}, stop() {}, reconnect() {}, watchStatus() {}, ackStatus() {}, ackCursor() {},
    getSealedState: async () => ({ state: undefined }), putSealedState: async () => ({}), drainOnce: async () => ({ frames: [] }), ackCursors: async () => {},
    enqueuePacket(packet: { kind?: unknown; body?: Record<string, unknown> }, opts: { recipients: { id: string }[] }) {
      enqueued.push({ kind: String(packet?.kind ?? packet?.body?.kind), recipients: opts.recipients.map(r => r.id) });
      return crypto.randomUUID();
    },
  };
  return { relay: relay as unknown as RelayClient, enqueued };
}
function startBridge(agent: BrowserAgent, status: () => RoomStatus, chain?: (since: number) => unknown) {
  const published: SignedRoster[] = [];
  let polls = 0;
  (agent as unknown as { command: (action: string, payload?: any) => Promise<unknown> }).command = async (action, payload) => {
    if (action === 'status') { polls++; return status(); }
    if (action === 'roster-publish') { published.push(payload.roster); return { roster: payload.roster }; }
    if (action === 'roster-chain') { if (!chain) throw new Error('Not found'); return chain(payload.since); }
    return {};
  };
  const abort = new AbortController();
  const loop = runBridge(agent, () => {}, {
    signal: abort.signal, pause: () => Bun.sleep(15), idlePollEvery: 1, gatherMs: 0, gatherDeadlineMs: 50, createPeerConnection: () => stubPc(),
  }).catch(error => error);
  stops.push(async () => { abort.abort(); await loop; });
  return { published, polls: () => polls };
}
const queue = (bridge: BrowserAgent, text: string) => {
  const id = crypto.randomUUID();
  writeFileSync(join(bridge.dir, 'outbox', `${Date.now()}-${id}.json`), JSON.stringify({ id, text }));
};
const readMembers = (agent: BrowserAgent) => existsSync(join(agent.dir, 'members.json')) ? JSON.parse(readFileSync(join(agent.dir, 'members.json'), 'utf8')) : undefined;

/**
 * A person bridge hosting the room on `v1`, signed by itself, listing itself and Alex. The room service may name Alex's
 * member as the host device's own (`serviceMemberOfSelf`), may serve `v5`, a roster this bridge signed itself and no
 * longer keeps, saying the ones in between are gone (`servedOwnNewer`), and may list an agent.
 */
async function hostRoom(opts: { serviceMemberOfSelf?: 'host' | 'alex'; pastHistory?: 'relink' | 'hostChanged'; servedOwnNewer?: boolean; ownLink?: boolean; bot?: () => Dev | undefined; botOperator?: () => string | undefined }) {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), alexMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId);
  const self = await bridge.ensureIdentity();
  const alex = await deviceAbove(self.id, alexMember);
  const sign = ((v: unknown) => bridge.sign(v)) as SignFn;
  const entries = [await agentEntry(bridge, hostMember, 'human', 1000), await entryOf(roomId, alex, 2000)];
  const body = (version: number, at: number) => ({ v: 1, room: roomId, version, prev: version === 1 ? '' : 'a'.repeat(64), at, host: self.id,
    devices: [...entries].sort((a, b) => a.id.localeCompare(b.id)), removed: [], memberJoins: nextMemberJoins(undefined, entries).memberJoins });
  const v1 = await signRoster(body(1, Date.now() - 20 * 60_000) as never, sign);
  const v5 = opts.servedOwnNewer ? await signRoster(body(5, Date.now()) as never, sign) : undefined;
  writeFileSync(join(bridge.dir, 'roster-history.json'), JSON.stringify([v1]));
  writeFileSync(join(bridge.dir, 'created.json'), JSON.stringify({ at: Date.now() }));
  if (opts.pastHistory === 'relink') writeFileSync(join(bridge.dir, RELINK_FILE), JSON.stringify({ version: 1, offered: 5, host: self.id }));
  if (opts.pastHistory === 'hostChanged') writeFileSync(join(bridge.dir, HOST_CHANGED_FILE), JSON.stringify({ version: 1, offered: 5, anchored: self.id, served: alex.id }));
  // Its operator opens a room link of the host this bridge holds the room under: itself.
  if (opts.ownLink) recordReanchorPin(bridge.dir, self.id);
  const enc = await bridge.encBinding();
  let botBinding: RosterEntry | undefined;
  const { relay, enqueued } = fakeRelay();
  (bridge as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => relay;
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: opts.serviceMemberOfSelf === 'alex' ? alexMember : hostMember, ownerId: hostMember,
    relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: alexMember, name: 'Alex', role: 'human' },
      ...(opts.bot?.() ? [{ id: opts.bot()!.memberId, name: 'Bot', role: 'agent', operatorId: opts.botOperator?.() }] : [])],
    devices: [{ id: self.id, memberId: hostMember, publicKey: self.publicKey, label: 'host', admittedAt: 1, session: 's-self', ...enc }, listed(alex, 's-alex'),
      ...(opts.bot?.() ? [{ ...listed(opts.bot()!, 's-bot'), enc: opts.bot()!.encPub, encVersion: 1, encSig: botBinding?.encSig, cap: botBinding?.cap }] : [])],
    roster: v5 ?? v1,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const setBot = async (b: Dev) => { botBinding = await entryOf(roomId, b); };
  // The service no longer keeps the rosters between v1 and v5.
  const run = startBridge(bridge, status, v5 ? () => ({ steps: [{ roster: v5 }], complete: false }) : undefined);
  return { bridge, run, enqueued, ids: { hostMember, alexMember }, self, alex, roomId, setBot, v5 };
}

// Round 10 M1, inverted: the status file carries the room service's word, and what this device acts on as its own member
// is the roster's.
test("the member this device acts as is the one its roster lists it under, while the room service names another; the status file keeps the service's word", async () => {
  const r = await hostRoom({ serviceMemberOfSelf: 'alex' });
  const statusPath = join(r.bridge.dir, PERSON_STATUS_FILE);
  await until(() => existsSync(statusPath) && readMembers(r.bridge)?.memberId !== undefined, 'status.json and members.json');
  expect(JSON.parse(readFileSync(statusPath, 'utf8')).memberId).toBe(r.ids.alexMember);
  expect(readMembers(r.bridge).memberId).toBe(r.ids.hostMember);
  expect(ownRosterMember(r.bridge.dir, r.self.id, r.bridge.rosterHistory({ strict: true }).at(-1))).toBe(r.ids.hostMember);
  // A roster that lists this device as no person (not at all, or as an agent) answers nothing: never the service's word.
  const kept = r.bridge.rosterHistory({ strict: true }).at(-1)!;
  const without = { ...kept, body: { ...kept.body, devices: kept.body.devices.filter(d => d.id !== r.self.id) } };
  const asAgent = { ...kept, body: { ...kept.body, devices: kept.body.devices.map(d => d.id === r.self.id ? { ...d, role: 'agent' as const } : d) } };
  for (const roster of [without, asAgent]) expect(() => ownRosterMember(r.bridge.dir, r.self.id, roster)).toThrow(NotOnRoster);
  // With no roster at all (a room's first host before its first roster), the service's word is all there is.
  expect(ownRosterMember(r.bridge.dir, r.self.id, undefined)).toBe(r.ids.alexMember);
}, 60_000);

// Round 10 M2, inverted: the host adds its own agent while the service names another member as the host device's.
test("the host's own agent is recorded as operated by the roster's member, so the room service naming another as its operator lists it nowhere", async () => {
  let bot: Dev | undefined; let operator: string | undefined;
  const r = await hostRoom({ serviceMemberOfSelf: 'alex', bot: () => bot, botOperator: () => operator });
  await until(() => existsSync(join(r.bridge.dir, PERSON_STATUS_FILE)), 'status.json');
  // As agents.ts putIntoRoom takes it.
  const operatorId = ownRosterMember(r.bridge.dir, r.self.id, r.bridge.rosterHistory({ strict: true }).at(-1))!;
  expect(operatorId).toBe(r.ids.hostMember);
  bot = await makeDevice(crypto.randomUUID(), 'agent');
  await r.setBot(bot);
  recordLocalAgent(r.bridge.dir, { id: bot.id, publicKey: bot.signPub }, { operatorId }, Date.now(), { workspace: true });
  const listing = () => r.run.published.flatMap(p => p.body.devices).filter(d => d.id === bot!.id);
  // The service says Alex operates it: the admission does not hold, and no roster lists it.
  operator = r.ids.alexMember;
  const at = r.run.polls();
  await until(() => r.run.polls() >= at + 15, 'passes');
  expect(listing()).toEqual([]);
  // The service lists it as the host's agent: listed so.
  operator = r.ids.hostMember;
  await until(() => listing().length > 0, 'a roster listing the agent');
  expect(listing().every(d => d.operatorId === r.ids.hostMember)).toBe(true);
}, 60_000);

// Round 10 P1, inverted: a host bridge waiting for a room link signs nothing, so it never lifts its own hold.
test('a host bridge past the room service\'s history signs no roster and stays held; a room link of its own takes its newest roster back', async () => {
  const held = await hostRoom({ pastHistory: 'relink', servedOwnNewer: true });
  const at = held.run.polls();
  await until(() => held.run.polls() >= at + 15, 'passes');
  queue(held.bridge, 'while held');
  await until(() => held.run.polls() >= at + 25, 'more passes');
  expect(held.run.published).toEqual([]);
  expect(existsSync(join(held.bridge.dir, RELINK_FILE))).toBe(true);
  expect(held.enqueued.some(e => e.kind === 'message')).toBe(false);
  // The way out, which the room service cannot give or keep from it: its operator opens a room link of its own.
  const back = await hostRoom({ pastHistory: 'relink', servedOwnNewer: true, ownLink: true });
  await until(() => !existsSync(join(back.bridge.dir, RELINK_FILE)) && back.bridge.rosterHistory().at(-1)?.body.version === 5, 'the roster taken back');
  queue(back.bridge, 'after the link');
  await until(() => back.enqueued.some(e => e.kind === 'message'), 'the message relayed');
}, 60_000);

// Round 10 P2, the residual: a host is never put in the host-changed hold today (a roster under another key is ignored,
// judgePastHistory), so only a record an earlier build left says so; it ends as the host signs its next roster.
test('a host-changed record a host bridge is no longer given ends when the host signs its next roster', async () => {
  const r = await hostRoom({ pastHistory: 'hostChanged' });
  await until(() => r.run.published.length > 0 && !existsSync(join(r.bridge.dir, HOST_CHANGED_FILE)), 'the host signing');
}, 60_000);
