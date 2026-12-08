// Round 7 (part A), inverted: a gap the room service claims puts the bridge in "needs a link" (or "host changed"), which
// holds it as an unverifiable newer roster does: it offers no connection (to a device the served roster removed, or to
// anyone), and it ends by itself once the service serves a chain that verifies from the kept roster.
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RTCPeerConnection } from 'werift';
import { base64, deviceId, encode, type RoomStatus } from '../../src/browser/protocol';
import { exportRawPublicKey, generateEncKeyPair, hashRosterBody, signEncBinding, signRoster, type RosterEntry, type SignFn, type SignedRoster } from '../../src/browser/relay-crypto';
import { signDeviceCapability } from '../../src/browser/roster-crypto';
import { BrowserAgent, PERSON_STATUS_FILE, RELINK_FILE, readJson, recordReanchorPin, relaySendOnce, relinkState, runBridge } from '../browser-agent';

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
  encSig: await signEncBinding(d.sign, { room: roomId, deviceId: d.id, enc: d.encPub, encVersion: 1 }),
  cap: await signDeviceCapability(d.sign, { room: roomId, deviceId: d.id, enc: d.encPub, encVersion: 1, at: 1 }), memberId: d.memberId, role: 'human',
});
const stubPc = () => ({
  connectionState: 'connecting', iceConnectionState: 'checking', signalingState: 'stable', localDescription: undefined, remoteDescription: undefined,
  onDataChannel: { subscribe() {} }, connectionStateChange: { subscribe() {} }, iceConnectionStateChange: { subscribe() {} },
  onIceCandidate: { subscribe() { return { unSubscribe() {} }; } },
  createDataChannel: () => ({ readyState: 'connecting', bufferedAmount: 0, bufferedAmountLowThreshold: 0, bufferedAmountLow: { subscribe() {} }, stateChanged: { subscribe() {} }, onMessage: { subscribe() {} }, send() {}, close() {} }),
  createOffer: async () => ({ type: 'offer', sdp: 'v=0\r\na=ice-ufrag:stub\r\n' }), createAnswer: async () => ({ type: 'answer', sdp: 'v=0\r\na=ice-ufrag:stub\r\n' }),
  async setLocalDescription(d: unknown) { (this as { localDescription?: unknown }).localDescription = d; },
  async setRemoteDescription(d: unknown) { (this as { remoteDescription?: unknown }).remoteDescription = d; }, setConfiguration: () => {}, close: async () => {},
}) as unknown as RTCPeerConnection;

async function relinkRoom(options: { otherHost?: boolean } = {}) {
  const roomId = crypto.randomUUID(), hostM = crypto.randomUUID(), botM = crypto.randomUUID(), rM = crypto.randomUUID(), lM = crypto.randomUUID();
  // The bridge: the lowest of a few ids, so it is the one that offers to the others.
  let bridge!: BrowserAgent, self!: { id: string; publicKey: string };
  for (let i = 0, best = ''; i < 4; i++) {
    const home = mkdtempSync(join(tmpdir(), 'mr-relink-hold-')); dirs.push(home);
    const a = new BrowserAgent(home, origin, roomId, {}); const id = await a.ensureIdentity();
    if (!best || id.id < best) { best = id.id; bridge = a; self = id; }
  }
  mkdirSync(join(bridge.dir, 'outbox'), { recursive: true });
  writeFileSync(join(bridge.dir, 'room.json'), JSON.stringify({ origin, roomId }));
  const host = await makeDevice(hostM);
  let r: Dev; do { r = await makeDevice(rM); } while (r.id <= self.id);
  let l: Dev; do { l = await makeDevice(lM); } while (l.id <= self.id);
  const botEntry: RosterEntry = { id: self.id, sign: self.publicKey, ...await bridge.encBinding(), cap: await bridge.capability(), memberId: botM, role: 'agent' };
  const sorted = (e: RosterEntry[]) => [...e].sort((a, b) => a.id.localeCompare(b.id));
  const sign = async (version: number, prev: SignedRoster | undefined, devices: RosterEntry[], removed: unknown[] = []) => signRoster({
    v: 1, room: roomId, version, prev: prev ? await hashRosterBody(prev.body) : '', at: Date.now(), host: host.id, devices: sorted(devices), removed,
  } as never, host.sign);
  const [hostEntry, rEntry, lEntry] = [await entryOf(roomId, host), await entryOf(roomId, r), await entryOf(roomId, l)];
  const v1 = await sign(1, undefined, [hostEntry, botEntry, rEntry, lEntry]);
  const v2 = await sign(2, v1, [hostEntry, botEntry, rEntry, lEntry]);
  // The host's genuine newer roster: R removed (revoked).
  const v3 = await sign(3, v2, [hostEntry, botEntry, lEntry], [{ id: r.id, memberId: rM, person: true, at: Date.now(), revoked: true }]);
  // A roster a key of the service's own signed, served instead (the host-changed case).
  const forger = await makeDevice(hostM);
  const forged = await signRoster({ v: 1, room: roomId, version: 3, prev: 'a'.repeat(64), at: Date.now(), host: forger.id, devices: sorted([await entryOf(roomId, forger), botEntry, lEntry]), removed: [] } as never, forger.sign);
  const served = options.otherHost ? forged : v3;
  bridge.recordVerifiedRoster(v1, host.id);
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: botM, ownerId: hostM,
    members: [{ id: hostM, name: 'Host', role: 'human' }, { id: botM, name: 'Bot', role: 'agent', operatorId: hostM }, { id: rM, name: 'R', role: 'human' }, { id: lM, name: 'L', role: 'human' }],
    devices: [{ id: self.id, memberId: botM, publicKey: self.publicKey, label: 'bot', admittedAt: 1, session: 's-self' },
      { id: r.id, memberId: rM, publicKey: r.signPub, label: 'r', admittedAt: 1, session: 's-r' },
      { id: l.id, memberId: lM, publicKey: l.signPub, label: 'l', admittedAt: 1, session: 's-l' }],
    roster: served, settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const signals: string[] = [], logs: string[] = [];
  // The claimed gap: the answer from version 1 starts at version 3 ("version 2 is gone"), until the service stops lying.
  const svc = { lying: true };
  (bridge as unknown as { command: (a: string, p?: any) => Promise<unknown> }).command = async (action, payload) => {
    if (action === 'status') return status();
    if (action === 'signal') signals.push(`${payload.to}|${relinkState(bridge.dir)?.kind ?? 'none'}`);
    if (action === 'roster-chain') return svc.lying ? { steps: [{ roster: served }], complete: true } : { steps: [{ roster: v2 }, { roster: v3 }], complete: true };
    return {};
  };
  const abort = new AbortController();
  const loop = runBridge(bridge, line => logs.push(line), { signal: abort.signal, pause: () => Bun.sleep(15), idlePollEvery: 1, gatherMs: 0, gatherDeadlineMs: 50, createPeerConnection: () => stubPc(), hostPin: host.id.slice(0, 32), now: () => clock.at }).catch(e => e);
  stops.push(async () => { abort.abort(); await loop; });
  return { bridge, r, l, signals, svc, logs, forger, v1, v2, v3, status };
}
// The runner retries a catch-up ROSTER_CATCH_UP_RETRY_MS after a failed one: a clock the test moves on.
const clock = { at: Date.now() };

test('a claimed gap holds the bridge: no connection is offered while it needs a link, to a device the served roster removed or to anyone', async () => {
  const room = await relinkRoom();
  await until(() => relinkState(room.bridge.dir)?.kind === 'relink', 'the relink state');
  await Bun.sleep(400);
  expect(relinkState(room.bridge.dir)?.kind).toBe('relink');
  expect(room.bridge.rosterHistory().at(-1)!.body.version).toBe(1);
  expect(room.signals).toEqual([]);
}, 60_000);

test('the hold ends by itself once the service serves a chain that verifies from the kept roster: taken, no link needed, and the removed device gets nothing', async () => {
  const room = await relinkRoom();
  await until(() => relinkState(room.bridge.dir)?.kind === 'relink', 'the relink state');
  room.svc.lying = false;
  clock.at += 60_000;
  await until(() => room.bridge.rosterHistory().at(-1)!.body.version === 3, 'v3 taken through v2');
  await until(() => relinkState(room.bridge.dir) === undefined, 'the relink state dropped');
  await until(() => room.signals.some(s => s.startsWith(`${room.l.id}|`)), 'an offer to L once the hold ends');
  expect(room.signals.some(s => s.startsWith(`${room.r.id}|`))).toBe(false);
  expect(room.signals.every(s => s.endsWith('|none'))).toBe(true);
}, 60_000);

test('a host the service presents in place of the known one holds the bridge too, and nothing it prints offers the served fingerprint for --new-host', async () => {
  const room = await relinkRoom({ otherHost: true });
  await until(() => relinkState(room.bridge.dir)?.kind === 'hostChanged', 'the host-changed state');
  await Bun.sleep(400);
  expect(room.signals).toEqual([]);
  const served = room.forger.id;
  const said = room.logs.join(' | ');
  expect(said).toContain('--new-host');
  expect(said).not.toContain(served.slice(0, 16));
  // The operator command's own refusals name it neither.
  let refusal = '';
  try { recordReanchorPin(room.bridge.dir, served.slice(0, 32)); } catch (error) { refusal = (error as Error).message; }
  expect(refusal).toContain('--new-host');
  expect(refusal).not.toContain(served.slice(0, 16));
  try { recordReanchorPin(room.bridge.dir, room.l.id.slice(0, 32), { newHost: true }); } catch (error) { refusal = (error as Error).message; }
  expect(refusal).toContain('has to come from the host directly');
  expect(refusal).not.toContain(served.slice(0, 16));
}, 60_000);

test('a one-shot command holds too while the runner says it needs a link: refused on the roster it held, and the state ends once a newer roster verifies along the chain', async () => {
  const room = await relinkRoom();
  await until(() => relinkState(room.bridge.dir)?.kind === 'relink', 'the relink state');
  for (const stop of stops.splice(0)) await stop();
  let served: SignedRoster = room.v1;
  const sentTo: string[] = [];
  const agent = room.bridge as unknown as { command: (a: string, p?: any) => Promise<unknown>; createRelayClient: (o: any) => Promise<unknown> };
  agent.command = async (action, payload) => {
    if (action === 'status') return { ...room.status(), roster: served };
    if (action === 'roster-chain') return { steps: [room.v2, room.v3].filter(r => r.body.version > payload.since).map(roster => ({ roster })), complete: true };
    return {};
  };
  agent.createRelayClient = async o => ({
    getSealedState: async () => ({}), putSealedState: async () => {}, drainOnce: async () => ({ frames: [], cursor: 0 }), start() {}, stop() {}, ackCursor() {},
    enqueuePacket(_p: unknown, opts: { recipients: { id: string }[] }) { sentTo.push(...opts.recipients.map(e => e.id).filter(id => o.mayReceive?.(id) ?? true)); queueMicrotask(() => o.onAccepted?.()); return 'x'; },
  });
  await expect(relaySendOnce(room.bridge, { text: 'held', requestId: crypto.randomUUID(), waitReceiptMs: 0 })).rejects.toMatchObject({ code: 'ROSTER_RELINK' });
  expect(sentTo).toEqual([]);
  served = room.v3;
  await relaySendOnce(room.bridge, { text: 'after', requestId: crypto.randomUUID(), waitReceiptMs: 0 });
  expect(relinkState(room.bridge.dir)).toBeUndefined();
  expect(sentTo).toContain(room.l.id);
  expect(sentTo).not.toContain(room.r.id);
}, 60_000);

test('round 8: a hold that starts after a one-shot verified its roster is read as the frame leaves: nothing goes and the send fails at once with ROSTER_RELINK', async () => {
  const room = await relinkRoom();
  await until(() => relinkState(room.bridge.dir)?.kind === 'relink', 'the relink state');
  for (const stop of stops.splice(0)) await stop();
  rmSync(join(room.bridge.dir, RELINK_FILE), { force: true });
  expect(relinkState(room.bridge.dir)).toBeUndefined();
  const sentTo: string[] = [], options: { held?: () => boolean }[] = [];
  const agent = room.bridge as unknown as { command: (a: string, p?: any) => Promise<unknown>; createRelayClient: (o: any) => Promise<unknown> };
  agent.command = async action => (action === 'status' ? { ...room.status(), roster: room.v1 } : {});
  agent.createRelayClient = async o => {
    options.push(o);
    return {
      getSealedState: async () => ({}), putSealedState: async () => {}, drainOnce: async () => ({ frames: [], cursor: 0 }), start() {}, stop() {}, ackCursor() {},
      // The runner records that it needs a link once the one-shot holds its roster; the frame is then handed off, as the
      // relay client does at its final handoff and at each retry, only if nothing holds it.
      enqueuePacket(_p: unknown, opts: { recipients: { id: string }[] }) {
        writeFileSync(join(room.bridge.dir, RELINK_FILE), JSON.stringify({ version: 1, offered: 3, host: room.v1.body.host }));
        const handoff = () => {
          if (o.held?.()) { setTimeout(handoff, 50); return; }
          sentTo.push(...opts.recipients.map(e => e.id).filter(id => o.mayReceive?.(id) ?? true));
          o.onAccepted?.();
        };
        setTimeout(handoff, 0);
        return 'x';
      },
    };
  };
  const started = Date.now();
  await expect(relaySendOnce(room.bridge, { text: 'held meanwhile', requestId: crypto.randomUUID(), waitReceiptMs: 0 })).rejects.toMatchObject({ code: 'ROSTER_RELINK' });
  expect(Date.now() - started).toBeLessThan(5_000);
  await Bun.sleep(200);
  expect(sentTo).toEqual([]);
  // Both relay clients the one-shot made (the verification's, which sends a listen's receipts, and the send's) read it.
  expect(options.length).toBe(2);
  for (const o of options) expect(o.held?.()).toBe(true);
}, 60_000);

test('round 8 (R8-1): the bridge that hosts the room ignores a roster under another key past a claimed gap: no host-changed state, no hold, and it still offers to its members', async () => {
  const roomId = crypto.randomUUID(), hostM = crypto.randomUUID(), lM = crypto.randomUUID();
  let bridge!: BrowserAgent, self!: { id: string; publicKey: string };
  for (let i = 0, best = ''; i < 4; i++) {
    const home = mkdtempSync(join(tmpdir(), 'mr-r8-host-')); dirs.push(home);
    const a = new BrowserAgent(home, origin, roomId, {}); const id = await a.ensureIdentity();
    if (!best || id.id < best) { best = id.id; bridge = a; self = id; }
  }
  mkdirSync(join(bridge.dir, 'outbox'), { recursive: true });
  writeFileSync(join(bridge.dir, 'room.json'), JSON.stringify({ origin, roomId }));
  let l: Dev; do { l = await makeDevice(lM); } while (l.id <= self.id);
  const selfEntry: RosterEntry = { id: self.id, sign: self.publicKey, ...await bridge.encBinding(), memberId: hostM, role: 'human' };
  const sorted = (e: RosterEntry[]) => [...e].sort((a, b) => a.id.localeCompare(b.id));
  const v1 = await signRoster({ v: 1, room: roomId, version: 1, prev: '', at: Date.now(), host: self.id, devices: sorted([selfEntry, await entryOf(roomId, l)]), removed: [] } as never, v => bridge.sign(v));
  bridge.recordVerifiedRoster(v1, self.id);
  const forger = await makeDevice(crypto.randomUUID());
  const forged = await signRoster({ v: 1, room: roomId, version: 5, prev: 'a'.repeat(64), at: Date.now(), host: forger.id, devices: sorted([await entryOf(roomId, forger), selfEntry]), removed: [] } as never, forger.sign);
  const signals: string[] = [], logs: string[] = [];
  (bridge as unknown as { command: (a: string, p?: any) => Promise<unknown> }).command = async (action, payload) => {
    if (action === 'status') return {
      roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: hostM, ownerId: hostM,
      members: [{ id: hostM, name: 'Host', role: 'human' }, { id: lM, name: 'L', role: 'human' }],
      devices: [{ id: self.id, memberId: hostM, publicKey: self.publicKey, label: 'host', admittedAt: 1, session: 's-self' },
        { id: l.id, memberId: lM, publicKey: l.signPub, label: 'l', admittedAt: 1, session: 's-l' }],
      roster: forged, settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
    } as RoomStatus;
    if (action === 'signal') signals.push(payload.to);
    if (action === 'roster-chain') return { steps: [{ roster: forged }], complete: true };
    return {};
  };
  const abort = new AbortController();
  const loop = runBridge(bridge, line => logs.push(line), { signal: abort.signal, pause: () => Bun.sleep(15), idlePollEvery: 1, gatherMs: 0, gatherDeadlineMs: 50, createPeerConnection: () => stubPc(), hostPin: self.id.slice(0, 32) }).catch(e => e);
  stops.push(async () => { abort.abort(); await loop; });
  await until(() => logs.some(line => line.includes('roster rejected: version 5')), 'the forged roster refused');
  await until(() => signals.includes(l.id), 'an offer to L');
  expect(relinkState(bridge.dir)).toBeUndefined();
  expect(bridge.rosterHistory().at(-1)!.body.host).toBe(self.id);
  expect(logs.join(' | ')).not.toContain('--new-host');
}, 60_000);

test('round 9 (C): a desktop host that ignores a roster under another key says so on the room page (status.json trust.ignoredRoster), with no hold', async () => {
  const roomId = crypto.randomUUID(), hostM = crypto.randomUUID(), lM = crypto.randomUUID();
  let bridge!: BrowserAgent, self!: { id: string; publicKey: string };
  for (let i = 0, best = ''; i < 4; i++) {
    const home = mkdtempSync(join(tmpdir(), 'mr-r9-person-host-')); dirs.push(home);
    const a = new BrowserAgent(home, origin, roomId, { person: { identityFile: join(home, 'identity.json') } }); const id = await a.ensureIdentity();
    if (!best || id.id < best) { best = id.id; bridge = a; self = id; }
  }
  mkdirSync(join(bridge.dir, 'outbox'), { recursive: true });
  writeFileSync(join(bridge.dir, 'room.json'), JSON.stringify({ origin, roomId }));
  let l: Dev; do { l = await makeDevice(lM); } while (l.id <= self.id);
  const selfEntry: RosterEntry = { id: self.id, sign: self.publicKey, ...await bridge.encBinding(), memberId: hostM, role: 'human' };
  const sorted = (e: RosterEntry[]) => [...e].sort((a, b) => a.id.localeCompare(b.id));
  const v1 = await signRoster({ v: 1, room: roomId, version: 1, prev: '', at: Date.now(), host: self.id, devices: sorted([selfEntry, await entryOf(roomId, l)]), removed: [] } as never, v => bridge.sign(v));
  bridge.recordVerifiedRoster(v1, self.id);
  const forger = await makeDevice(crypto.randomUUID());
  const forged = await signRoster({ v: 1, room: roomId, version: 5, prev: 'a'.repeat(64), at: Date.now(), host: forger.id, devices: sorted([await entryOf(roomId, forger), selfEntry]), removed: [] } as never, forger.sign);
  const signals: string[] = [], logs: string[] = [];
  (bridge as unknown as { command: (a: string, p?: any) => Promise<unknown> }).command = async (action, payload) => {
    if (action === 'status') return {
      roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: hostM, ownerId: hostM,
      members: [{ id: hostM, name: 'Host', role: 'human' }, { id: lM, name: 'L', role: 'human' }],
      devices: [{ id: self.id, memberId: hostM, publicKey: self.publicKey, label: 'host', admittedAt: 1, session: 's-self' },
        { id: l.id, memberId: lM, publicKey: l.signPub, label: 'l', admittedAt: 1, session: 's-l' }],
      roster: forged, settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
    } as RoomStatus;
    if (action === 'signal') signals.push(payload.to);
    if (action === 'roster-chain') return { steps: [{ roster: forged }], complete: true };
    return {};
  };
  const abort = new AbortController();
  const loop = runBridge(bridge, line => logs.push(line), { signal: abort.signal, pause: () => Bun.sleep(15), idlePollEvery: 1, gatherMs: 0, gatherDeadlineMs: 50, createPeerConnection: () => stubPc(), hostPin: self.id.slice(0, 32) }).catch(e => e);
  stops.push(async () => { abort.abort(); await loop; });
  await until(() => logs.some(line => line.includes('roster rejected: version 5')), 'the forged roster refused');
  await until(() => signals.includes(l.id), 'an offer to L');
  await until(() => !!readJson<{ trust?: { ignoredRoster?: unknown } }>(join(bridge.dir, PERSON_STATUS_FILE), {} as never)?.trust?.ignoredRoster, 'the note on the room page');
  const trust = readJson<{ trust?: Record<string, unknown> }>(join(bridge.dir, PERSON_STATUS_FILE), {} as never)!.trust!;
  expect(trust.ignoredRoster).toBe(true);
  expect(trust.held).toBeUndefined();
  expect(trust.hostChanged).toBeUndefined();
  expect(trust.relink).toBeUndefined();
  expect(relinkState(bridge.dir)).toBeUndefined();
}, 60_000);
