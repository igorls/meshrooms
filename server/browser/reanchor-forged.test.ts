// Round 6 (re-anchor), inverted: the room service cannot put a bridge whose history it still keeps into the "needs a link"
// state by serving a far-ahead roster another key signed, and no room link moves the bridge onto that key's roster: not
// one opened by the operator (`meshrooms-agent reanchor`), not the person app's join. Only the operator typing the new
// host's fingerprint (`reanchor --new-host`) would, and only once the service says it no longer keeps the rosters between.
import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RTCPeerConnection } from 'werift';
import { base64, deviceId, encode, type RoomStatus } from '../../src/browser/protocol';
import { exportRawPublicKey, generateEncKeyPair, hashRosterBody, signEncBinding, signRoster, type RosterEntry, type SignFn, type SignedRoster } from '../../src/browser/relay-crypto';
import { BrowserAgent, HOST_CHANGED_FILE, REANCHOR_FILE, needsRelink, recordReanchorPin, relinkState, runBridge } from '../browser-agent';

const origin = 'http://127.0.0.1:1';
const dirs: string[] = [], stops: (() => Promise<void>)[] = [];
afterEach(async () => { for (const s of stops.splice(0)) await s(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const until = async (done: () => boolean, what: string) => {
  for (const by = Date.now() + 30_000; !done();) { if (Date.now() > by) throw new Error(`timed out waiting for ${what}`); await Bun.sleep(20); }
};
type Dev = { id: string; signPub: string; sign: SignFn; encPub: string; memberId: string };
async function makeDevice(memberId: string): Promise<Dev> {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']) as CryptoKeyPair;
  const signPub = base64(await crypto.subtle.exportKey('raw', keys.publicKey));
  const enc = await generateEncKeyPair(false);
  const sign: SignFn = async v => base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, encode(v)));
  return { id: await deviceId(signPub), signPub, sign, encPub: await exportRawPublicKey(enc.publicKey), memberId };
}
const entryOf = async (roomId: string, d: Dev): Promise<RosterEntry> => ({
  id: d.id, sign: d.signPub, enc: d.encPub, encVersion: 1,
  encSig: await signEncBinding(d.sign, { room: roomId, deviceId: d.id, enc: d.encPub, encVersion: 1 }), memberId: d.memberId, role: 'human',
});
const stubPc = () => ({
  connectionState: 'connecting', iceConnectionState: 'checking', signalingState: 'stable',
  onDataChannel: { subscribe() {} }, connectionStateChange: { subscribe() {} }, iceConnectionStateChange: { subscribe() {} },
  onIceCandidate: { subscribe() { return { unSubscribe() {} }; } },
  createDataChannel: () => ({ readyState: 'connecting', bufferedAmount: 0, bufferedAmountLowThreshold: 0, bufferedAmountLow: { subscribe() {} }, stateChanged: { subscribe() {} }, onMessage: { subscribe() {} }, send() {}, close() {} }),
  createOffer: async () => ({ type: 'offer', sdp: 'v=0\r\n' }), createAnswer: async () => ({ type: 'answer', sdp: 'v=0\r\n' }),
  async setLocalDescription() {}, async setRemoteDescription() {}, setConfiguration: () => {}, close: async () => {},
}) as unknown as RTCPeerConnection;
function startBridge(agent: BrowserAgent, status: () => RoomStatus, hostPin: string, chain: (since: number) => unknown) {
  const logs: string[] = [];
  let polls = 0;
  (agent as unknown as { command: (a: string, p?: any) => Promise<unknown> }).command = async (action, payload) => {
    if (action === 'status') { polls++; return status(); }
    if (action === 'roster-chain') return chain(payload.since);
    return {};
  };
  const abort = new AbortController();
  const loop = runBridge(agent, l => logs.push(l), { signal: abort.signal, pause: () => Bun.sleep(15), idlePollEvery: 1, gatherMs: 0, gatherDeadlineMs: 50, createPeerConnection: () => stubPc(), hostPin }).catch(e => e);
  stops.push(async () => { abort.abort(); await loop; });
  return { logs, polls: () => polls };
}

async function forgedRoom() {
  const roomId = crypto.randomUUID(), hostM = crypto.randomUUID(), botM = crypto.randomUUID();
  const home = mkdtempSync(join(tmpdir(), 'mr-reanchor-forged-')); dirs.push(home);
  const bridge = new BrowserAgent(home, origin, roomId, {});
  const self = await bridge.ensureIdentity();
  mkdirSync(join(bridge.dir, 'outbox'), { recursive: true });
  writeFileSync(join(bridge.dir, 'room.json'), JSON.stringify({ origin, roomId }));
  const host = await makeDevice(hostM), removed = await makeDevice(crypto.randomUUID());
  const attacker = await makeDevice(crypto.randomUUID()), attackerDev = await makeDevice(attacker.memberId);
  const botEntry: RosterEntry = { id: self.id, sign: self.publicKey, ...await bridge.encBinding(), memberId: botM, role: 'agent' };
  const sorted = (e: RosterEntry[]) => [...e].sort((a, b) => a.id.localeCompare(b.id));
  const sign = async (by: Dev, version: number, devices: RosterEntry[], prev?: SignedRoster, removedList: unknown[] = []) => signRoster({
    v: 1, room: roomId, version, prev: prev ? await hashRosterBody(prev.body) : version === 1 ? '' : 'a'.repeat(64), at: Date.now(), host: by.id, devices: sorted(devices), removed: removedList,
  } as never, by.sign);
  // The real chain: v1 lists host, bot and R; v2 (the host's removal of R) is honest and available.
  const v1 = await sign(host, 1, [await entryOf(roomId, host), botEntry, await entryOf(roomId, removed)]);
  const v2 = await sign(host, 2, [await entryOf(roomId, host), botEntry], v1, [{ id: removed.id, memberId: removed.memberId, at: Date.now(), revoked: true }]);
  bridge.recordVerifiedRoster(v1, host.id);
  // The service's own roster: signed by a key the attacker holds, far ahead, listing the bot, R and an attacker device.
  const forged = await sign(attacker, 50, [await entryOf(roomId, attacker), await entryOf(roomId, attackerDev), botEntry, await entryOf(roomId, removed)]);
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: botM, ownerId: hostM,
    members: [{ id: hostM, name: 'Host', role: 'human' }, { id: botM, name: 'Bot', role: 'agent', operatorId: hostM }],
    devices: [{ id: self.id, memberId: botM, publicKey: self.publicKey, label: 'bot', admittedAt: 1, session: 's' }],
    roster: forged, settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  return { bridge, host, attacker, attackerDev, removed, v1, v2, forged, status };
}

test('r6 (bridge): with the honest chain available, a far-ahead roster another key signed is no reason to need a link, and no link can be recorded for it', async () => {
  const room = await forgedRoom();
  // Nothing is past the service's history: it answers the honest chain, complete, which does not reach "version 50".
  const run = startBridge(room.bridge, room.status, room.host.id.slice(0, 32), () => ({ steps: [{ roster: room.v1 }, { roster: room.v2 }], complete: true }));
  await until(() => run.logs.some(l => l.startsWith('room roster could not be verified: this bridge holds version 1, the room service offers version 50')), 'the bridge says it is behind');
  const at = run.polls();
  await until(() => run.polls() >= at + 5, 'more passes');
  expect(needsRelink(room.bridge.dir)).toBe(false);
  expect(run.logs.some(l => l.includes('meshrooms-agent reanchor'))).toBe(false);
  // What person.ts joinRoom or `meshrooms-agent reanchor --link` would record: refused, nothing recorded.
  expect(() => recordReanchorPin(room.bridge.dir, room.attacker.id.slice(0, 32))).toThrow('does not need a link');
  expect(existsSync(join(room.bridge.dir, REANCHOR_FILE))).toBe(false);
  expect(room.bridge.rosterHistory().map(r => r.body.version)).toEqual([1]);
  expect(room.bridge.rosterHistory()[0].body.host).toBe(room.host.id);
}, 60_000);

test('r6 (bridge): when the service says it no longer keeps the rosters between, the other key\'s roster is a change of host: no link brings it, only the operator\'s typed fingerprint could', async () => {
  const room = await forgedRoom();
  // The service claims the rosters after version 1 are gone (its answer starts at version 3).
  const gone = () => ({ steps: [{ roster: { ...room.forged, body: { ...room.forged.body, version: 3 } } }], complete: false });
  const run = startBridge(room.bridge, room.status, room.host.id.slice(0, 32), gone);
  await until(() => existsSync(join(room.bridge.dir, HOST_CHANGED_FILE)), 'the bridge says the host changed');
  expect(relinkState(room.bridge.dir)).toEqual({ kind: 'hostChanged', anchored: room.host.id, served: room.attacker.id });
  // The log names the host it keeps and how its operator could take a new one, never the fingerprint the service serves.
  expect(run.logs.some(l => l.includes('cannot tell whether the host really changed') && l.includes(room.host.id.slice(0, 32)) && l.includes('--new-host'))).toBe(true);
  expect(run.logs.some(l => l.includes(room.attacker.id.slice(0, 32)))).toBe(false);
  for (const s of stops.splice(0)) await s();
  // A room link naming the other key, opened by the operator or by the person app's join: refused, nothing recorded.
  expect(() => recordReanchorPin(room.bridge.dir, room.attacker.id.slice(0, 32))).toThrow('--new-host');
  expect(existsSync(join(room.bridge.dir, REANCHOR_FILE))).toBe(false);
  // A record written by hand without the operator's fingerprint is refused when used, and goes.
  writeFileSync(join(room.bridge.dir, REANCHOR_FILE), JSON.stringify({ pin: room.attacker.id.slice(0, 32), until: Date.now() + 60_000 }));
  const again = startBridge(room.bridge, room.status, room.host.id.slice(0, 32), gone);
  await until(() => !existsSync(join(room.bridge.dir, REANCHOR_FILE)), 'the record used');
  const at = again.polls();
  await until(() => again.polls() >= at + 3, 'more passes');
  const kept = room.bridge.rosterHistory().at(-1)!.body;
  expect(kept.version).toBe(1);
  expect(kept.host).toBe(room.host.id);
  expect(kept.devices.some(d => d.id === room.attackerDev.id)).toBe(false);
}, 60_000);
