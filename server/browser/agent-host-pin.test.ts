import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RTCPeerConnection } from 'werift';
import { base64, deviceId, encode, type RoomStatus } from '../../src/browser/protocol';
import { exportRawPublicKey, generateEncKeyPair, signEncBinding, signRoster, type RosterEntry, type SignFn } from '../../src/browser/relay-crypto';
import { BrowserAgent, runBridge } from '../browser-agent';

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
// Round 6b C (inverted PoC): an agent the desktop app adds in-process (agents.ts putIntoRoom) starts pinned to the host
// the person device holds the room under (connectAgent writes it to room.json), so its first roster is never one the
// room service signed with a key of its own; the host's roster is taken.
test('r6b C: an agent added with the person device’s host pin refuses a roster the service signed itself, and takes the host’s', async () => {
  const roomId = crypto.randomUUID(), botM = crypto.randomUUID();
  const home = mkdtempSync(join(tmpdir(), 'mr-r6b-pin-')); dirs.push(home);
  const bridge = new BrowserAgent(home, origin, roomId, {});
  const self = await bridge.ensureIdentity();
  const host = await makeDevice(crypto.randomUUID());
  mkdirSync(join(bridge.dir, 'outbox'), { recursive: true });
  // As connectAgent writes it from putIntoRoom: the person device's verified host.
  writeFileSync(join(bridge.dir, 'room.json'), JSON.stringify({ origin, roomId, hostPin: host.id }));
  const svc = await makeDevice(crypto.randomUUID()), spy = await makeDevice(svc.memberId);
  const botEntry: RosterEntry = { id: self.id, sign: self.publicKey, ...await bridge.encBinding(), memberId: botM, role: 'agent' };
  const forged = await signRoster({ v: 1, room: roomId, version: 7, prev: 'a'.repeat(64), at: Date.now(), host: svc.id,
    devices: [await entryOf(roomId, svc), await entryOf(roomId, spy), botEntry].sort((a, b) => a.id.localeCompare(b.id)), removed: [] } as never, svc.sign);
  const honest = await signRoster({ v: 1, room: roomId, version: 1, prev: '', at: Date.now(), host: host.id,
    devices: [await entryOf(roomId, host), botEntry].sort((a, b) => a.id.localeCompare(b.id)), removed: [] } as never, host.sign);
  let served = forged;
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: botM, ownerId: svc.memberId,
    members: [{ id: svc.memberId, name: 'Host', role: 'human' }, { id: botM, name: 'Bot', role: 'agent', operatorId: svc.memberId }],
    devices: [{ id: self.id, memberId: botM, publicKey: self.publicKey, label: 'bot', admittedAt: 1, session: 's' }],
    roster: served, settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  let polls = 0;
  (bridge as unknown as { command: (a: string, p?: any) => Promise<unknown> }).command = async a => { if (a === 'status') { polls++; return status(); } return {}; };
  const abort = new AbortController();
  const loop = runBridge(bridge, () => {}, { signal: abort.signal, pause: () => Bun.sleep(15), idlePollEvery: 1, gatherMs: 0, gatherDeadlineMs: 50, createPeerConnection: () => stubPc() }).catch(e => e);
  stops.push(async () => { abort.abort(); await loop; });
  await until(() => polls >= 8, 'several passes');
  expect(bridge.rosterHistory()).toEqual([]);
  served = honest;
  await until(() => bridge.rosterHistory().at(-1)?.body.version === 1, 'the host roster taken');
  expect(bridge.rosterHistory().at(-1)!.body.host).toBe(host.id);
}, 60_000);

// Round 7: a person device that holds the room adds no agent (agents.ts putIntoRoom refuses on heldReason), so a new
// agent is never pinned to a host this device cannot vouch for right now, the host-changed state included.
test('round 7: a held person device adds no agent: host changed, needs a link, stale roster, unreadable removals, or its runner says it holds', async () => {
  const { heldReason } = await import('../agents');
  const { HOST_CHANGED_FILE, LOCAL_REMOVALS_FILE, PERSON_STATUS_FILE, RELINK_FILE } = await import('../browser-agent');
  const { rmSync: rm } = await import('node:fs');
  const { ROSTER_STALE_MS } = await import('../../src/browser/roster-trust');
  const roomId = crypto.randomUUID(), meM = crypto.randomUUID();
  const home = mkdtempSync(join(tmpdir(), 'mr-r7-held-')); dirs.push(home);
  const person = new BrowserAgent(home, origin, roomId, { person: { identityFile: join(home, 'identity.json') } });
  const self = await person.ensureIdentity();
  mkdirSync(person.dir, { recursive: true });
  const host = await makeDevice(crypto.randomUUID());
  const meEntry: RosterEntry = { id: self.id, sign: self.publicKey, ...await person.encBinding(), memberId: meM, role: 'human' };
  const at = Date.now();
  const roster = await signRoster({ v: 1, room: roomId, version: 1, prev: '', at, host: host.id,
    devices: [await entryOf(roomId, host), meEntry].sort((a, b) => a.id.localeCompare(b.id)), removed: [] } as never, host.sign);
  person.recordVerifiedRoster(roster, host.id);
  expect(await heldReason(person, at)).toBeUndefined();
  writeFileSync(join(person.dir, HOST_CHANGED_FILE), JSON.stringify({ version: 1, offered: 3, anchored: host.id, served: 'f'.repeat(64) }));
  expect(await heldReason(person, at)).toContain('different host');
  rm(join(person.dir, HOST_CHANGED_FILE));
  writeFileSync(join(person.dir, RELINK_FILE), JSON.stringify({ version: 1, offered: 3, host: host.id }));
  expect(await heldReason(person, at)).toContain('room link');
  rm(join(person.dir, RELINK_FILE));
  expect(await heldReason(person, at + ROSTER_STALE_MS + 1)).toContain('out of date');
  writeFileSync(join(person.dir, PERSON_STATUS_FILE), JSON.stringify({ trust: { unconfirmed: [], held: true } }));
  expect(await heldReason(person, at)).toContain('holding the room');
  writeFileSync(join(person.dir, PERSON_STATUS_FILE), JSON.stringify({ trust: { unconfirmed: [] } }));
  expect(await heldReason(person, at)).toBeUndefined();
  // Hosting the room itself, with a removals record it cannot read.
  const own = await signRoster({ v: 1, room: roomId, version: 2, prev: 'a'.repeat(64), at, host: self.id, devices: [meEntry], removed: [] } as never, v => person.sign(v));
  person.replaceRosterHistory(own, self.id);
  expect(await heldReason(person, at)).toBeUndefined();
  writeFileSync(join(person.dir, LOCAL_REMOVALS_FILE), '[{"id":');
  expect(await heldReason(person, at)).toContain('cannot be read');
}, 30_000);

// Round 8 (R8-6): unreadable records hold, never read as none: the runner's status.json for adding an agent, and a
// relink or host-changed record for the runner, its one-shots and a link opened for it.
test('round 8: an unreadable status.json or relink/host-changed record holds (fail closed), and no link is recorded against it', async () => {
  const { heldReason } = await import('../agents');
  const { HOST_CHANGED_FILE, PERSON_STATUS_FILE, RELINK_FILE, recordReanchorPin, relinkState } = await import('../browser-agent');
  const { rmSync: rm } = await import('node:fs');
  const roomId = crypto.randomUUID(), meM = crypto.randomUUID();
  const home = mkdtempSync(join(tmpdir(), 'mr-r8-held-')); dirs.push(home);
  const person = new BrowserAgent(home, origin, roomId, { person: { identityFile: join(home, 'identity.json') } });
  const self = await person.ensureIdentity();
  mkdirSync(person.dir, { recursive: true });
  const host = await makeDevice(crypto.randomUUID());
  const meEntry: RosterEntry = { id: self.id, sign: self.publicKey, ...await person.encBinding(), memberId: meM, role: 'human' };
  const at = Date.now();
  const roster = await signRoster({ v: 1, room: roomId, version: 1, prev: '', at, host: host.id,
    devices: [await entryOf(roomId, host), meEntry].sort((a, b) => a.id.localeCompare(b.id)), removed: [] } as never, host.sign);
  person.recordVerifiedRoster(roster, host.id);
  expect(await heldReason(person, at)).toBeUndefined();
  for (const bad of ['{"trust":', '[]', 'null']) {
    writeFileSync(join(person.dir, PERSON_STATUS_FILE), bad);
    expect(await heldReason(person, at)).toContain(`(${PERSON_STATUS_FILE}) cannot be read`);
  }
  rm(join(person.dir, PERSON_STATUS_FILE));
  expect(await heldReason(person, at)).toBeUndefined();
  for (const [file, bad] of [[RELINK_FILE, '{"host":'], [RELINK_FILE, '{"version":1}'], [HOST_CHANGED_FILE, '{"anchored":'], [HOST_CHANGED_FILE, '"x"']] as const) {
    writeFileSync(join(person.dir, file), bad);
    expect([file, bad, relinkState(person.dir)]).toEqual([file, bad, { kind: 'relink', host: '', unreadable: true }]);
    expect(await heldReason(person, at)).toContain('room link');
    expect(() => recordReanchorPin(person.dir, host.id.slice(0, 32))).toThrow('cannot be read');
    expect(() => recordReanchorPin(person.dir, 'f'.repeat(32), { newHost: true })).toThrow('cannot be read');
    rm(join(person.dir, file));
  }
  expect(relinkState(person.dir)).toBeUndefined();
}, 30_000);
