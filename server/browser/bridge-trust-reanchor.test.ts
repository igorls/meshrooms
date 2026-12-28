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
import {
  agentEntry, chainOf, cleanupTrust, deviceAbove, entryOf, fakeRelay, hostedRoom, joinsOf, kindsOf, legacyOf, listed, lowestAgent, makeDevice, oneRosterPerVersion, openablePc, origin, renewedOf, rosterOf, startBridge, stepBy, stops, stubPc, tempDir, transferredRoom, uncapped, until, withheldRemoval, type Dev,
} from './bridge-trust-kit';

afterEach(cleanupTrust);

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
