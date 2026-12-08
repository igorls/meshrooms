// Round 7 (part B), inverted: a person bridge's VFS host role is the verified roster's (its host device is this one),
// judged again at every roster it takes, never the room service's ownerId: a service naming another owner does not keep
// the real host from starting epoch 1 or from rotating after a removal.
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RTCPeerConnection } from 'werift';
import { base64, deviceId, encode, type RoomStatus } from '../../src/browser/protocol';
import { exportRawPublicKey, generateEncKeyPair, signEncBinding, signRoster, type RosterEntry, type SignFn } from '../../src/browser/relay-crypto';
import { BrowserAgent, recordLocalRemoval, runBridge } from '../browser-agent';
import { openBridgeVfsRuntime } from '../vfs-runtime';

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

test('a host bridge whose service names another owner still starts epoch 1, and rotates after it removes a device', async () => {
  const roomId = crypto.randomUUID(), hostM = crypto.randomUUID(), otherM = crypto.randomUUID();
  const home = mkdtempSync(join(tmpdir(), 'mr-vfs-host-role-')); dirs.push(home);
  const bridge = new BrowserAgent(home, origin, roomId, { person: { identityFile: join(home, 'identity.json') } });
  const self = await bridge.ensureIdentity();
  mkdirSync(join(bridge.dir, 'outbox'), { recursive: true });
  writeFileSync(join(bridge.dir, 'room.json'), JSON.stringify({ origin, roomId }));
  const other = await makeDevice(otherM);
  const enc = await bridge.encBinding(), otherEntry = await entryOf(roomId, other);
  const selfEntry: RosterEntry = { id: self.id, sign: self.publicKey, ...enc, memberId: hostM, role: 'human' };
  const roster = await signRoster({ v: 1, room: roomId, version: 1, prev: '', at: Date.now(), host: self.id,
    devices: [selfEntry, otherEntry].sort((a, b) => a.id.localeCompare(b.id)), removed: [] } as never, v => bridge.sign(v));
  bridge.recordVerifiedRoster(roster, self.id);
  let served = roster;
  // The service says the other member owns the room, on every answer.
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: hostM, ownerId: otherM,
    members: [{ id: hostM, name: 'Host', role: 'human' }, { id: otherM, name: 'Other', role: 'human' }],
    devices: [{ id: self.id, memberId: hostM, publicKey: self.publicKey, label: 'host', admittedAt: 1, session: 's', ...enc }, { id: other.id, memberId: otherM, publicKey: other.signPub, label: 'o', admittedAt: 1, enc: otherEntry.enc, encVersion: otherEntry.encVersion, encSig: otherEntry.encSig }],
    roster: served, settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  (bridge as unknown as { command: (a: string, p?: any) => Promise<unknown> }).command = async (action, payload) => {
    if (action === 'status') return status();
    if (action === 'roster-publish') { served = payload.roster; return { roster: payload.roster }; }
    return {};
  };
  let engine: { keyring: { activeEpoch: number } } | undefined;
  const abort = new AbortController();
  const loop = runBridge(bridge, () => {}, { signal: abort.signal, pause: () => Bun.sleep(15), idlePollEvery: 1, gatherMs: 0, gatherDeadlineMs: 50,
    createPeerConnection: () => stubPc(), hostPin: self.id.slice(0, 32), vfsEnabled: true,
    openVfsRuntime: async (opts: any) => { const rt = await openBridgeVfsRuntime(opts); engine = rt.engine as never; return rt; } } as never).catch(e => e);
  stops.push(async () => { abort.abort(); await loop; });
  await until(() => engine?.keyring.activeEpoch === 1, 'epoch 1 started by the roster host');
  // The host removes the other device: its next roster names the removal, and the documents rotate to epoch 2.
  recordLocalRemoval(bridge.dir, self.id, { deviceId: other.id }, roster);
  await until(() => bridge.rosterHistory().at(-1)!.body.removed.some(r => r.id === other.id), 'the removal signed');
  await until(() => engine!.keyring.activeEpoch === 2, 'the rotation after the removal');
}, 60_000);

// The upgrade wait (feat/roster-capability): a bridge whose newest roster is from before capabilities holds no verified
// roster, but a roster exists, so the document host role is that roster's, never the service's ownerId.
test('in the upgrade wait, a person bridge the service names as owner opens its documents as a member: the host role is the kept roster\'s', async () => {
  const roomId = crypto.randomUUID(), hostM = crypto.randomUUID(), selfM = crypto.randomUUID();
  const home = mkdtempSync(join(tmpdir(), 'mr-vfs-host-role-')); dirs.push(home);
  const bridge = new BrowserAgent(home, origin, roomId, { person: { identityFile: join(home, 'identity.json') } });
  const self = await bridge.ensureIdentity();
  mkdirSync(join(bridge.dir, 'outbox'), { recursive: true });
  writeFileSync(join(bridge.dir, 'room.json'), JSON.stringify({ origin, roomId }));
  const host = await makeDevice(hostM);
  const enc = await bridge.encBinding(), hostEntry = await entryOf(roomId, host);
  const selfEntry: RosterEntry = { id: self.id, sign: self.publicKey, ...enc, memberId: selfM, role: 'human' };
  // Signed by a host on a release before capabilities: no entry carries a capability statement.
  const legacy = await signRoster({ v: 1, room: roomId, version: 1, prev: '', at: Date.now(), host: host.id,
    devices: [selfEntry, hostEntry].sort((a, b) => a.id.localeCompare(b.id)), removed: [] } as never, host.sign);
  bridge.recordVerifiedRoster(legacy, host.id);
  // The service says this device's member owns the room.
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: selfM, ownerId: selfM,
    members: [{ id: hostM, name: 'Host', role: 'human' }, { id: selfM, name: 'Self', role: 'human' }],
    devices: [{ id: self.id, memberId: selfM, publicKey: self.publicKey, label: 'self', admittedAt: 1, session: 's', ...enc }, { id: host.id, memberId: hostM, publicKey: host.signPub, label: 'h', admittedAt: 1, enc: hostEntry.enc, encVersion: hostEntry.encVersion, encSig: hostEntry.encSig }],
    roster: legacy, settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  (bridge as unknown as { command: (a: string, p?: any) => Promise<unknown> }).command = async action => (action === 'status' ? status() : {});
  const opened: boolean[] = [];
  const abort = new AbortController();
  const loop = runBridge(bridge, () => {}, { signal: abort.signal, pause: () => Bun.sleep(15), idlePollEvery: 1, gatherMs: 0, gatherDeadlineMs: 50,
    createPeerConnection: () => stubPc(), hostPin: host.id.slice(0, 32), vfsEnabled: true,
    openVfsRuntime: async (opts: any) => { opened.push(opts.isHost); return openBridgeVfsRuntime(opts); } } as never).catch(e => e);
  stops.push(async () => { abort.abort(); await loop; });
  await until(() => opened.length > 0, 'the documents opened');
  expect(opened).toEqual([false]);
  expect(bridge.rosterHistory().at(-1)!.body.host).toBe(host.id);
}, 60_000);
