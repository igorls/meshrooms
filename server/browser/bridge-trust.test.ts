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
import {
  agentEntry, chainOf, cleanupTrust, deviceAbove, entryOf, fakeRelay, hostedRoom, joinsOf, kindsOf, legacyOf, listed, lowestAgent, makeDevice, oneRosterPerVersion, openablePc, origin, renewedOf, rosterOf, startBridge, stepBy, stops, stubPc, tempDir, transferredRoom, uncapped, until, withheldRemoval, type Dev,
} from './bridge-trust-kit';

afterEach(cleanupTrust);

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

