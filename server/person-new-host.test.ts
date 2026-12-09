// Issue #424, desktop: the person device's room is held on a change of host (its runner could not check one: the room
// service no longer keeps the rosters between, and serves one another host signed). The person vouches for the new host
// by the fingerprint the host read out to them outside the room, with a room link of that host the app opened for the
// room: once, within ten minutes, only on a match (person.ts takeNewHost). The runner then takes the served roster as a
// bridge's `reanchor --new-host` would, and the room is held under the new host from then on, across restarts.
import { expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RTCPeerConnection } from 'werift';
import { base64, deviceId, encode, type RoomStatus } from '../src/browser/protocol';
import { exportRawPublicKey, generateEncKeyPair, signEncBinding, signRoster, type RosterEntry, type SignFn, type SignedRoster } from '../src/browser/relay-crypto';
import { HOST_LINK_MS } from '../src/browser/host-link';
import { BrowserAgent, HOST_CHANGED_FILE, REANCHOR_FILE, relinkState, runBridge } from './browser-agent';
import { HOST_LINK_FILE, HOST_VOUCHED_FILE, initPerson, keepHostLink, personAgent, personRoomStatus, recordPersonRoom, takeNewHost, takeNewHostSettled } from './person';
import { cleanups, folders, until, usePersonSandbox } from './person-test-kit';

usePersonSandbox();

const origin = 'http://127.0.0.1:1';
type Dev = { id: string; signPub: string; sign: SignFn; encPub: string; memberId: string };
async function makeDevice(memberId: string): Promise<Dev> {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']) as CryptoKeyPair;
  const signPub = base64(await crypto.subtle.exportKey('raw', keys.publicKey));
  const enc = await generateEncKeyPair(false);
  const sign: SignFn = async v => base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, encode(v)));
  return { id: await deviceId(signPub), signPub, sign, encPub: await exportRawPublicKey(enc.publicKey), memberId };
}
const stubPc = () => ({
  connectionState: 'connecting', iceConnectionState: 'checking', signalingState: 'stable',
  onDataChannel: { subscribe() {} }, connectionStateChange: { subscribe() {} }, iceConnectionStateChange: { subscribe() {} },
  onIceCandidate: { subscribe() { return { unSubscribe() {} }; } },
  createDataChannel: () => ({ readyState: 'connecting', bufferedAmount: 0, bufferedAmountLowThreshold: 0, bufferedAmountLow: { subscribe() {} }, stateChanged: { subscribe() {} }, onMessage: { subscribe() {} }, send() {}, close() {} }),
  createOffer: async () => ({ type: 'offer', sdp: 'v=0\r\n' }), createAnswer: async () => ({ type: 'answer', sdp: 'v=0\r\n' }),
  async setLocalDescription() {}, async setRemoteDescription() {}, setConfiguration: () => {}, close: async () => {},
}) as unknown as RTCPeerConnection;
/** The person's runner against a room service that answers `status()` and, for the rosters between, `chain`. */
function startRunner(agent: BrowserAgent, status: () => RoomStatus, chain: (since: number) => unknown) {
  const logs: string[] = [];
  (agent as unknown as { command: (a: string, p?: any) => Promise<unknown> }).command = async (action, payload) => {
    if (action === 'status') return status();
    if (action === 'roster-chain') return chain(payload.since);
    return {};
  };
  const abort = new AbortController();
  const loop = runBridge(agent, l => logs.push(l), { signal: abort.signal, pause: () => Bun.sleep(15), idlePollEvery: 1, gatherMs: 0, gatherDeadlineMs: 50, createPeerConnection: () => stubPc() }).catch(e => e);
  const stop = async () => { abort.abort(); await loop; };
  cleanups.push(() => { void stop(); });
  return { logs, stop };
}
const readJson = (path: string): any => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return undefined; } };
/** A fingerprint as a host reads it out: groups of four, capitals. */
const readOut = (id: string) => (id.slice(0, 32).toUpperCase().match(/.{4}/g) ?? []).join(' ');

/** Robin's person device holds the room under `host` (joined from its pinned link); the service serves `served` by `newHost`. */
async function heldRoom(options: { listsMe?: boolean } = {}) {
  const { home } = folders();
  await initPerson(home);
  const roomId = crypto.randomUUID(), hostM = crypto.randomUUID(), meM = crypto.randomUUID();
  const host = await makeDevice(hostM), newHost = await makeDevice(hostM);
  recordPersonRoom({ roomId, origin, kind: 'person', name: 'Robin', joinedAt: Date.now() }, home, host.id.slice(0, 32));
  const agent = personAgent(roomId, home);
  const self = await agent.ensureIdentity();
  const meEntry: RosterEntry = { id: self.id, sign: self.publicKey, ...await agent.encBinding(), memberId: meM, role: 'human' };
  const entryOf = async (d: Dev): Promise<RosterEntry> => ({ id: d.id, sign: d.signPub, enc: d.encPub, encVersion: 1,
    encSig: await signEncBinding(d.sign, { room: roomId, deviceId: d.id, enc: d.encPub, encVersion: 1 }), memberId: d.memberId, role: 'human' });
  const sign = async (by: Dev, version: number, devices: RosterEntry[]) => signRoster({
    v: 1, room: roomId, version, prev: version === 1 ? '' : 'a'.repeat(64), at: Date.now(), host: by.id, devices: [...devices].sort((a, b) => a.id.localeCompare(b.id)), removed: [],
  } as never, by.sign);
  const v1 = await sign(host, 1, [await entryOf(host), await entryOf(newHost), meEntry]);
  agent.recordVerifiedRoster(v1, host.id);
  const served = await sign(newHost, 50, [await entryOf(newHost), ...(options.listsMe === false ? [] : [meEntry])]);
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: meM, ownerId: hostM,
    members: [{ id: hostM, name: 'Alex', role: 'human' }, { id: meM, name: 'Robin', role: 'human' }],
    devices: [{ id: self.id, memberId: meM, publicKey: self.publicKey, label: 'Meshrooms app', admittedAt: 1, session: 's' }],
    roster: served, settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  // The service says the rosters after version 1 are gone: its answer starts at version 3.
  const gone = () => ({ steps: [{ roster: { ...served, body: { ...served.body, version: 3 } } }], complete: false });
  return { home, roomId, agent, host, newHost, served, status, gone };
}

test('desktop: a room held on a change of host takes the new host only on a link the app opened and the fingerprint the person typed; then the hold ends and stays ended across a restart', async () => {
  const room = await heldRoom();
  const run = startRunner(room.agent, room.status, room.gone);
  await until(() => existsSync(join(room.agent.dir, HOST_CHANGED_FILE)));
  await until(() => !!room.agent.members().memberId);
  expect(relinkState(room.agent.dir)).toEqual({ kind: 'hostChanged', anchored: room.host.id, served: room.newHost.id });
  // The page is told of the hold, and that no link it could vouch with was opened.
  const shown = await until(() => personRoomStatus(room.agent)?.trust?.hostChanged);
  expect(shown).toEqual({ anchored: room.host.id, served: room.newHost.id, hasFreshHostLink: false });
  const pinned = () => readJson(join(room.agent.dir, 'room.json'))?.hostPin;
  expect(pinned()).toBe(room.host.id.slice(0, 32));

  // The service's host alone, with no link opened: never taken.
  expect(takeNewHost(room.agent, readOut(room.newHost.id))).toEqual({ ok: false, code: 'no-link' });
  // A link opened more than ten minutes ago: expired.
  keepHostLink(room.agent, room.newHost.id.slice(0, 32), Date.now() - HOST_LINK_MS - 1_000);
  expect(personRoomStatus(room.agent)?.trust?.hostChanged?.hasFreshHostLink).toBe(false);
  expect(takeNewHost(room.agent, readOut(room.newHost.id))).toEqual({ ok: false, code: 'link-expired' });
  // The new host's link opened now (joinRoom keeps it): nothing changes by itself, and the page may vouch.
  keepHostLink(room.agent, room.newHost.id.slice(0, 32));
  expect(personRoomStatus(room.agent)?.trust?.hostChanged?.hasFreshHostLink).toBe(true);
  expect(pinned()).toBe(room.host.id.slice(0, 32));
  expect(existsSync(join(room.agent.dir, REANCHOR_FILE))).toBe(false);
  // A fingerprint that does not match the link: nothing recorded, no host named, the link still usable.
  const wrong = takeNewHost(room.agent, room.host.id);
  expect(wrong).toEqual({ ok: false, code: 'fingerprint-mismatch' });
  expect(takeNewHost(room.agent, 'not a fingerprint')).toEqual({ ok: false, code: 'fingerprint-mismatch' });
  expect(existsSync(join(room.agent.dir, REANCHOR_FILE))).toBe(false);
  expect(readJson(join(room.agent.dir, HOST_LINK_FILE))).not.toHaveProperty('used');

  // The fingerprint the host read out: recorded, the link spent, and the runner takes the served roster under the new
  // host at its next pass, which is the answer the page gets: the hold is over.
  expect(await takeNewHostSettled(room.agent, readOut(room.newHost.id))).toEqual({ ok: true, hostFingerprint: room.newHost.id.slice(0, 32) });
  expect(readJson(join(room.agent.dir, HOST_LINK_FILE))).toMatchObject({ used: true });
  expect(readJson(join(room.agent.dir, HOST_VOUCHED_FILE))).toEqual([{ at: expect.any(Number), from: room.host.id, host: room.newHost.id.slice(0, 32), linkAt: expect.any(Number) }]);
  expect(existsSync(join(room.agent.dir, HOST_CHANGED_FILE))).toBe(false);
  expect(room.agent.rosterHistory().at(-1)?.body.host).toBe(room.newHost.id);
  expect(room.agent.rosterHistory().map(r => r.body.version)).toEqual([50]);
  expect(existsSync(join(room.agent.dir, REANCHOR_FILE))).toBe(false);
  expect(pinned()).toBe(room.newHost.id);
  await until(() => personRoomStatus(room.agent)?.trust && !personRoomStatus(room.agent)?.trust?.hostChanged && !personRoomStatus(room.agent)?.trust?.held);
  expect(run.logs.some(l => l.includes('the new host its operator named'))).toBe(true);
  expect(takeNewHost(room.agent, readOut(room.newHost.id))).toEqual({ ok: false, code: 'not-held' });
  await run.stop();

  // A restart: the room is held under the new host (room.json, the kept chain), and nothing holds it.
  const again = personAgent(room.roomId, room.home);
  expect(again.hostPin).toBe(room.newHost.id);
  const restarted = startRunner(again, room.status, room.gone);
  await until(() => personRoomStatus(again)?.trust && !personRoomStatus(again)?.trust?.hostChanged && !personRoomStatus(again)?.trust?.held ? true : undefined);
  await Bun.sleep(200);
  expect(again.rosterHistory().at(-1)?.body.host).toBe(room.newHost.id);
  expect(relinkState(again.dir)).toBeUndefined();
  expect(restarted.logs.some(l => l.includes('Roster verification failed'))).toBe(false);
  await restarted.stop();
}, 60_000);

test('desktop: a match on a roster the runner must not take (it does not list this device) leaves the room as it was, held under the host kept', async () => {
  const room = await heldRoom({ listsMe: false });
  const run = startRunner(room.agent, room.status, room.gone);
  await until(() => existsSync(join(room.agent.dir, HOST_CHANGED_FILE)));
  await until(() => !!room.agent.members().memberId);
  keepHostLink(room.agent, room.newHost.id.slice(0, 32));
  // The runner uses the record once and refuses the roster, and the page is told: still held under the host kept, the
  // pin as it was, naming no host.
  const answer = await takeNewHostSettled(room.agent, room.newHost.id.slice(0, 32));
  expect(answer).toMatchObject({ ok: false, code: 'failed' });
  expect(JSON.stringify(answer)).not.toContain(room.newHost.id.slice(0, 8));
  expect(existsSync(join(room.agent.dir, REANCHOR_FILE))).toBe(false);
  expect(relinkState(room.agent.dir)).toEqual({ kind: 'hostChanged', anchored: room.host.id, served: room.newHost.id });
  expect(room.agent.rosterHistory().at(-1)?.body.host).toBe(room.host.id);
  expect(readJson(join(room.agent.dir, 'room.json'))?.hostPin).toBe(room.host.id.slice(0, 32));
  expect(personRoomStatus(room.agent)?.trust?.hostChanged?.hasFreshHostLink).toBe(false);
  expect(takeNewHost(room.agent, room.newHost.id.slice(0, 32))).toEqual({ ok: false, code: 'already-used' });
  await run.stop();
}, 60_000);

test('desktop: a link pinned to another host than the one the service presents is refused when the person vouches, and names no host', async () => {
  const room = await heldRoom();
  const run = startRunner(room.agent, room.status, room.gone);
  await until(() => existsSync(join(room.agent.dir, HOST_CHANGED_FILE)));
  await until(() => !!room.agent.members().memberId);
  const third = await makeDevice(crypto.randomUUID());
  keepHostLink(room.agent, third.id.slice(0, 32));
  const answer = takeNewHost(room.agent, readOut(third.id));
  expect(answer).toMatchObject({ ok: false, code: 'failed' });
  expect(JSON.stringify(answer)).not.toContain(room.newHost.id.slice(0, 8));
  expect(JSON.stringify(answer)).not.toContain(third.id.slice(0, 8));
  expect(existsSync(join(room.agent.dir, REANCHOR_FILE))).toBe(false);
  expect(readJson(join(room.agent.dir, HOST_VOUCHED_FILE))).toBeUndefined();
  expect(takeNewHost(room.agent, readOut(third.id))).toEqual({ ok: false, code: 'already-used' });
  await run.stop();
}, 60_000);

test('desktop: with no runner to answer in time, what was recorded stands: the runner takes it when it runs, within the link\'s ten minutes', async () => {
  const room = await heldRoom();
  const run = startRunner(room.agent, room.status, room.gone);
  await until(() => existsSync(join(room.agent.dir, HOST_CHANGED_FILE)));
  await until(() => !!room.agent.members().memberId);
  await run.stop();
  keepHostLink(room.agent, room.newHost.id.slice(0, 32));
  expect(await takeNewHostSettled(room.agent, readOut(room.newHost.id), { waitMs: 300 })).toEqual({ ok: true, hostFingerprint: room.newHost.id.slice(0, 32) });
  expect(room.agent.reanchorPin()).toEqual({ pin: room.newHost.id.slice(0, 32), newHost: true });
  expect(relinkState(room.agent.dir)?.kind).toBe('hostChanged');
  const again = startRunner(personAgent(room.roomId, room.home), room.status, room.gone);
  await until(() => !existsSync(join(room.agent.dir, HOST_CHANGED_FILE)) && room.agent.rosterHistory().at(-1)?.body.host === room.newHost.id);
  expect(readJson(join(room.agent.dir, 'room.json'))?.hostPin).toBe(room.newHost.id);
  await again.stop();
}, 60_000);
