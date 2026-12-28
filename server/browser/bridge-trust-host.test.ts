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


