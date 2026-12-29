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

test('upgrade: a bridge on rosters kept before heads resumes, crosses to the first marked roster through the chain, relays, and takes no unmarked roster after, across a restart', async () => {
  const bridge = await lowestAgent(crypto.randomUUID(), false);
  const roomId = bridge.roomId, botMember = crypto.randomUUID(), hostMember = crypto.randomUUID(), samMember = crypto.randomUUID();
  const self = await bridge.ensureIdentity();
  const host = await deviceAbove(self.id, hostMember), sam = await deviceAbove(self.id, samMember);
  const entries = [await entryOf(roomId, host), await entryOf(roomId, sam), await agentEntry(bridge, botMember, 'agent')];
  const t0 = Date.now() - 3 * ROSTER_REFRESH_MS;
  const l1 = await legacyOf(roomId, host, entries, 1, t0), l2 = await legacyOf(roomId, host, entries, 2, t0 + 1, l1);
  // While the bridge was stopped: the host's last renewal before it upgraded, then its first one after.
  const l3 = await legacyOf(roomId, host, entries, 3, t0 + 2, l2);
  const m4 = await renewedOf(host, l3, Date.now() - 1_000);
  const kept = [l1, l2, l3, m4];
  // The room folder as the release before heads left it: the roster history, nothing beside it.
  writeFileSync(join(bridge.dir, 'roster-history.json'), JSON.stringify([l1, l2]));
  const enc = await bridge.encBinding();
  let current = l2;
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: botMember, ownerId: hostMember, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: samMember, name: 'Sam', role: 'human' }, { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember }],
    devices: [{ id: self.id, memberId: botMember, publicKey: self.publicKey, label: 'bot', admittedAt: 1, session: 's-self', ...enc }, listed(host, 's-host'), listed(sam, 's-sam')],
    roster: current,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const { relay, enqueued } = fakeRelay();
  (bridge as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => relay;
  const say = (text: string) => { const id = crypto.randomUUID(); writeFileSync(join(bridge.dir, 'outbox', `${Date.now()}-${id}.json`), JSON.stringify({ id, text })); };
  const relayed = (n: number) => enqueued.filter(e => e.kind === 'message' && e.recipients.includes(host.id) && e.recipients.includes(sam.id)).length >= n;
  const run = startBridge(bridge, status, {}, { chain: since => chainOf(kept)(since) });
  await until(() => run.polls() >= 3, 'the bridge running on its legacy anchor');
  expect(bridge.rosterHistory().at(-1)).toEqual(l2);
  // The service now presents the host's marked roster: reached through the legacy step before it.
  current = m4;
  await until(() => bridge.rosterHistory().at(-1)?.body.version === 4, 'the catch-up across the boundary');
  expect(run.chainAsks[0]).toBe(2);
  expect(bridge.rosterHistory().at(-1)?.head).toBe(m4.head);
  say('after the upgrade');
  await until(() => relayed(1), 'the message over the relay');
  // An unmarked roster offered afterwards (a renewal of the marked one, signed without a head): refused, then and after a restart.
  const l5 = await legacyOf(roomId, host, entries, 5, Date.now(), m4);
  kept.push(l5);
  current = l5;
  const at = run.polls();
  await until(() => run.polls() >= at + 5, 'more passes');
  expect(bridge.rosterHistory().at(-1)?.body.version).toBe(4);
  for (const stop of stops.splice(0)) await stop();
  const again = startBridge(bridge, status, {}, { chain: since => chainOf(kept)(since) });
  await until(() => again.polls() >= 5, 'the restarted bridge running');
  expect(bridge.rosterHistory().at(-1)?.body.version).toBe(4);
  say('after the restart');
  await until(() => relayed(2), 'the message after the restart');
}, 60_000);

test('upgrade: one-shot runs on a legacy anchor, kept on disk or sealed, go on until the host renews, then cross to the marked roster', async () => {
  for (const stateful of [true, false]) {
    const agent = new BrowserAgent(tempDir(), origin, crypto.randomUUID());
    const roomId = agent.roomId, botMember = crypto.randomUUID(), hostMember = crypto.randomUUID();
    const self = await agent.ensureIdentity();
    const host = await makeDevice(hostMember);
    const entries = [await entryOf(roomId, host), await agentEntry(agent, botMember, 'agent')];
    const t0 = Date.now() - 3 * ROSTER_REFRESH_MS;
    const l1 = await legacyOf(roomId, host, entries, 1, t0), l2 = await legacyOf(roomId, host, entries, 2, t0 + 1, l1);
    const m3 = await renewedOf(host, l2, Date.now() - 1_000), m4 = await renewedOf(host, m3, Date.now() - 500);
    let sealed: string | undefined;
    if (stateful) writeFileSync(join(agent.dir, 'roster-history.json'), JSON.stringify([l1, l2]));
    else sealed = await agent.sealState({ v: 1, verifiedRosterVersion: 2, verifiedRosterHash: await hashRosterBody(l2.body), highestRosterVersion: 2, pinnedHost: host.id, messages: [], taskOps: [], decisionOps: [], reactionOps: [], retractOps: [] });
    (agent as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => fakeRelay(sealed).relay;
    const enc = await agent.encBinding();
    let current = l2;
    (agent as unknown as { command: (action: string, payload?: any) => Promise<unknown> }).command = async (action, payload) => {
      if (action === 'status') return {
        roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: botMember, ownerId: hostMember, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
        members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember }],
        devices: [{ id: self.id, memberId: botMember, publicKey: self.publicKey, label: 'bot', admittedAt: 1, ...enc }, listed(host)],
        roster: current, settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
      };
      if (action === 'roster-chain') return chainOf([l1, l2, m3, m4])(payload.since, payload.include === true);
      return {};
    };
    // The legacy roster it holds, still current: taken as its anchor.
    await relayListenOnce(agent);
    // The host renewed twice since: crossed through the chain to the marked one.
    current = m4;
    await relayListenOnce(agent);
    if (stateful) expect(agent.rosterHistory().at(-1)?.head).toBe(m4.head);
  }
}, 60_000);

test('upgrade: a bridge hosting a room on rosters kept before heads, with no created mark, renews it as a marked roster with a head', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), alexMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, true);
  const self = await bridge.ensureIdentity();
  const alex = await deviceAbove(self.id, alexMember);
  const signer = { id: self.id, sign: (v: unknown) => bridge.sign(v) };
  const entries = [await agentEntry(bridge, hostMember, 'human'), await entryOf(roomId, alex)];
  const t0 = Date.now() - 3 * ROSTER_REFRESH_MS;
  const l1 = await legacyOf(roomId, signer, entries, 1, t0), l2 = await legacyOf(roomId, signer, entries, 2, t0 + 1, l1);
  writeFileSync(join(bridge.dir, 'roster-history.json'), JSON.stringify([l1, l2]));
  expect(existsSync(join(bridge.dir, 'created.json'))).toBe(false);
  const enc = await bridge.encBinding();
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: hostMember, ownerId: hostMember, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: alexMember, name: 'Alex', role: 'human' }],
    devices: [{ id: self.id, memberId: hostMember, publicKey: self.publicKey, label: 'host', admittedAt: 1, session: 's-self', ...enc }, listed(alex, 's-alex')],
    roster: l2,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  (bridge as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => fakeRelay().relay;
  const run = startBridge(bridge, status);
  await until(() => run.published.length > 0, 'the renewal');
  const m3 = run.published[0]!;
  expect(m3.body.version).toBe(3);
  expect(m3.body.hv).toBe(1);
  expect(typeof m3.head).toBe('string');
  expect(m3.body.prev).toBe(await hashRosterBody(l2.body));
  expect((await verifyRoster(m3, { roomId, previous: l2 })).ok).toBe(true);
}, 60_000);

test('a one-shot run behind by more than one version catches up through the chain, from its saved roster or its sealed state', async () => {
  for (const stateful of [true, false]) {
    const home = tempDir();
    const agent = new BrowserAgent(home, origin, crypto.randomUUID());
    const { v1, v2, v3, status } = await transferredRoom(agent);
    let sealed: string | undefined;
    if (stateful) agent.recordVerifiedRoster(v1, v1.body.host);
    else sealed = await agent.sealState({ v: 1, verifiedRosterVersion: 1, verifiedRosterHash: await hashRosterBody(v1.body), highestRosterVersion: 1, pinnedHost: v1.body.host, messages: [], taskOps: [], decisionOps: [], reactionOps: [], retractOps: [] });
    (agent as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => fakeRelay(sealed).relay;
    let kept: SignedRoster[] = [v1, v3];
    const asks: unknown[] = [];
    (agent as unknown as { command: (action: string, payload?: any) => Promise<unknown> }).command = async (action, payload) => {
      if (action === 'status') return status(v3);
      if (action === 'roster-chain') { asks.push(payload); return chainOf(kept)(payload.since, payload.include === true); }
      return {};
    };
    // v2 withheld: refused.
    await expect(relayListenOnce(agent)).rejects.toThrow(/Roster verification failed: this agent holds roster version 1, the room service offers version 3/);
    kept = [v1, v2, v3];
    await relayListenOnce(agent);
    if (stateful) expect(agent.rosterHistory().map(r => r.body.version)).toEqual([1, 2, 3]);
    expect(asks[0]).toEqual(stateful ? { since: 1 } : { since: 1, include: true });
    if (!stateful) {
      // The roster the sealed state names is not what the service sends under its version: refused.
      const other = new BrowserAgent(tempDir(), origin, agent.roomId);
      const room2 = await transferredRoom(other);
      const sealed2 = await other.sealState({ v: 1, verifiedRosterVersion: 1, verifiedRosterHash: await hashRosterBody(room2.v1.body), highestRosterVersion: 1, messages: [], taskOps: [], decisionOps: [], reactionOps: [], retractOps: [] });
      (other as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => fakeRelay(sealed2).relay;
      (other as unknown as { command: (action: string, payload?: any) => Promise<unknown> }).command = async (action, payload) =>
        action === 'status' ? room2.status(room2.v3) : action === 'roster-chain' ? chainOf([v1, room2.v2, room2.v3])(payload.since, payload.include === true) : {};
      await expect(relayListenOnce(other)).rejects.toThrow(/did not send roster version 1, which this agent verified last/);
    }
  }
}, 60_000);

test('a one-shot run whose kept rosters cannot be read or do not verify refuses the room roster without a host pin, and takes only the pinned host with one (R6)', async () => {
  const home = tempDir();
  const agent = new BrowserAgent(home, origin, crypto.randomUUID());
  const { v1, v2, host, alex, status } = await transferredRoom(agent);
  (agent as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => fakeRelay().relay;
  let roster = v1;
  (agent as unknown as { command: (action: string) => Promise<unknown> }).command = async action => action === 'status' ? status(roster) : {};
  writeFileSync(join(agent.dir, 'roster-history.json'), '{not json');
  await expect(relayListenOnce(agent)).rejects.toThrow(/rosters this agent kept cannot be read, and it holds no host pin/);
  // Only the handoff kept, without the roster before it: no anchor, and not taken on its signature either.
  writeFileSync(join(agent.dir, 'roster-history.json'), JSON.stringify([v2]));
  await expect(relayListenOnce(agent)).rejects.toThrow(/rosters this agent kept do not verify, and it holds no host pin/);
  // With the host it last verified kept beside the history: only that host's roster, and the history starts again.
  agent.recordRosterAnchorHost(alex.id);
  writeFileSync(join(agent.dir, 'roster-history.json'), '{not json');
  await expect(relayListenOnce(agent)).rejects.toThrow(/Host pin mismatch/);
  agent.recordRosterAnchorHost(host.id);
  await relayListenOnce(agent);
  expect(agent.rosterHistory({ strict: true })).toEqual([v1]);
}, 30_000);

test("a person bridge tells its page which waiting companion requests carry a statement it checked, and none while its roster is stale", async () => {
  for (const stale of [false, true]) {
    const roomId = crypto.randomUUID(), me = crypto.randomUUID(), hostMember = crypto.randomUUID();
    const bridge = await lowestAgent(roomId, true);
    const self = await bridge.ensureIdentity();
    const host = await deviceAbove(self.id, hostMember), sam = await deviceAbove(self.id, me), tablet = await makeDevice(me);
    const entries = [await entryOf(roomId, host), await entryOf(roomId, sam), await agentEntry(bridge, me, 'human')];
    const roster = await signRoster({ v: 1, room: roomId, version: 1, prev: '', at: stale ? Date.now() - ROSTER_STALE_MS - 60_000 : Date.now(), host: host.id,
      devices: [...entries].sort((a, b) => a.id.localeCompare(b.id)), removed: [] }, host.sign);
    const attestation = await signCompanionAttestation(sam.sign, roomId, 'r1', me, { id: tablet.id, publicKey: tablet.signPub }, sam.id);
    const status = (): RoomStatus => ({
      roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: me, ownerId: hostMember,
      members: [{ id: me, name: 'Me', role: 'human' }, { id: hostMember, name: 'Host', role: 'human' }],
      devices: [listed({ id: self.id, signPub: self.publicKey, memberId: me }, 's-self'), listed(host, 's-host'), listed(sam, 's-sam')],
      requests: [{ id: 'r1', kind: 'companion', state: 'pending', name: 'Tablet', linkedMemberId: me, expiresAt: Date.now() + 600_000, device: { id: tablet.id, publicKey: tablet.signPub }, attestation }],
      roster,
      settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
    } as unknown as RoomStatus);
    const statusFile = () => { try { return JSON.parse(readFileSync(join(bridge.dir, 'status.json'), 'utf8')) as RoomStatus; } catch { return undefined; } };
    const run = startBridge(bridge, status);
    if (stale) {
      await until(() => statusFile()?.trust?.stale === true, 'the stale roster in status.json');
      const settled = run.polls();
      await until(() => run.polls() >= settled + 3, 'more passes');
      expect(statusFile()?.trust).not.toHaveProperty('attestedRequests');
    } else {
      await until(() => statusFile()?.trust?.attestedRequests?.includes('r1') === true, 'the checked statement in status.json');
    }
    // What the local API decides from, the runner's own file, says the same (RUNNER_TRUST_FILE).
    await until(() => JSON.stringify(readRunnerTrust(bridge.dir)?.trust) === JSON.stringify(statusFile()?.trust), 'the same trust in trust.json');
    expect(readRunnerTrust(bridge.dir)).toMatchObject({ memberId: me, requests: [expect.objectContaining({ id: 'r1' })] });
    for (const stop of stops.splice(0)) await stop();
  }
}, 60_000);

test('a bridge whose kept rosters are lost and that holds no host pin refuses every roster, says why, and stays so across a restart until a pinned link', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, true);
  const self = await bridge.ensureIdentity();
  const host = await deviceAbove(self.id, hostMember), other = await deviceAbove(self.id, hostMember);
  writeFileSync(join(bridge.dir, 'roster-history.json'), '{not json');
  const selfEntry: RosterEntry = { id: self.id, sign: self.publicKey, ...(await bridge.encBinding()), memberId: hostMember, role: 'human' };
  const real = await rosterOf(roomId, host, [await entryOf(roomId, host), selfEntry]);
  const made = await rosterOf(roomId, other, [await entryOf(roomId, other), selfEntry]);
  let roster = made;
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: hostMember, ownerId: hostMember,
    members: [{ id: hostMember, name: 'Host', role: 'human' }],
    devices: [listed({ id: self.id, signPub: self.publicKey, memberId: hostMember }, 's-self'), listed(host, 's-host'), listed(other, 's-other')],
    roster,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const statusFile = () => { try { return JSON.parse(readFileSync(join(bridge.dir, 'status.json'), 'utf8')) as RoomStatus; } catch { return undefined; } };
  for (const attempt of [made, real]) {
    roster = attempt;
    const run = startBridge(bridge, status);
    await until(() => run.logs.includes(LOST_ANCHOR_NOTICE), 'the lost anchor reported');
    await until(() => statusFile()?.trust?.lost === true, 'the lost anchor in status.json');
    const settled = run.polls();
    await until(() => run.polls() >= settled + 5, 'more passes');
    // Neither the made-up roster nor the real one, published nothing, and talks to nobody.
    expect(run.published).toEqual([]);
    expect(run.signals).toEqual([]);
    expect(statusFile()?.trust).toMatchObject({ waiting: true, lost: true });
    for (const stop of stops.splice(0)) await stop();
  }
  // A pinned link (a restart with the host's pin): only the pinned host's roster, and the history starts again.
  roster = made;
  const pinned = startBridge(bridge, status, { hostPin: host.id.slice(0, 32) });
  await until(() => pinned.logs.some(line => line.includes('Host pin mismatch')), 'the made-up roster refused under the pin');
  roster = real;
  await until(() => { try { return bridge.rosterHistory({ strict: true }).length === 1; } catch { return false; } }, 'the history started again');
  expect(bridge.rosterHistory({ strict: true })).toEqual([real]);
  expect(bridge.rosterAnchorHost()).toBe(host.id);
  // The runner writes the page's trust from its own roster (pageTrust): no longer the lost state.
  await until(() => { const shown = statusFile(); return !!shown && shown.trust?.lost === undefined && shown.trust?.host === host.id; }, 'the lost state cleared');
  for (const stop of stops.splice(0)) await stop();
  // And after a restart without the pin, it resumes at that roster.
  const after = startBridge(bridge, status);
  await until(() => after.signals.includes(host.id), 'an offer to the host after the restart');
  expect(after.logs).not.toContain(LOST_ANCHOR_NOTICE);
}, 90_000);

test('a bridge whose kept rosters are unreadable or gone stays pinned to the host it reached and starts no roster (R6)', async () => {
  for (const kept of ['{not json', '[]']) {
    const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), otherMember = crypto.randomUUID();
    const bridge = await lowestAgent(roomId, true);
    const self = await bridge.ensureIdentity();
    const host = await deviceAbove(self.id, hostMember), other = await deviceAbove(self.id, otherMember);
    bridge.recordRosterAnchorHost(host.id);
    writeFileSync(join(bridge.dir, 'roster-history.json'), kept);
    const mine = { id: self.id, signPub: self.publicKey, memberId: hostMember };
    const foreign = await rosterOf(roomId, other, [await entryOf(roomId, other), { id: self.id, sign: self.publicKey, ...(await bridge.encBinding()), memberId: hostMember, role: 'human' }]);
    let roster: SignedRoster | undefined = foreign;
    // The service says this bridge's member owns the room and lists a device of its own beside the real host.
    const status = (): RoomStatus => ({
      roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: hostMember, ownerId: hostMember,
      members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: otherMember, name: 'Other', role: 'human' }],
      devices: [{ ...listed(mine, 's-self'), ...{} }, listed(host, 's-host'), listed(other, 's-other')],
      ...(roster ? { roster } : {}),
      settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
    } as RoomStatus);
    const run = startBridge(bridge, status);
    await until(() => run.logs.some(line => line.startsWith('roster rejected')), 'the roster from another host refused');
    roster = undefined;
    const settled = run.polls();
    await until(() => run.polls() >= settled + 5, 'more passes');
    expect(run.published).toEqual([]);
    expect(run.signals).not.toContain(other.id);
    expect(run.signals).not.toContain(host.id);
    for (const stop of stops.splice(0)) await stop();
  }
}, 60_000);

test('the highest roster version a bridge accepted outlives its history: an older roster from the pinned host is refused after the history is lost, and an unreadable mark refuses every roster', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), goneMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, false);
  const self = await bridge.ensureIdentity();
  const host = await deviceAbove(self.id, hostMember), gone = await deviceAbove(self.id, goneMember);
  const selfEntry: RosterEntry = { id: self.id, sign: self.publicKey, ...(await bridge.encBinding()), memberId: crypto.randomUUID(), role: 'agent', operatorId: hostMember };
  // v3 still lists a device the host removed by v5.
  const withGone = [await entryOf(roomId, host), await entryOf(roomId, gone), selfEntry], without = [await entryOf(roomId, host), selfEntry];
  const v1 = await rosterOf(roomId, host, withGone), v2 = await rosterOf(roomId, host, withGone, 2, v1), v3 = await rosterOf(roomId, host, withGone, 3, v2);
  const v4 = await rosterOf(roomId, host, without, 4, v3), v5 = await rosterOf(roomId, host, without, 5, v4), v6 = await rosterOf(roomId, host, without, 6, v5);
  let roster = v5;
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: selfEntry.memberId, ownerId: hostMember,
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: goneMember, name: 'Gone', role: 'human' }, { id: selfEntry.memberId, name: 'Bot', role: 'agent', operatorId: hostMember }],
    devices: [listed({ id: self.id, signPub: self.publicKey, memberId: selfEntry.memberId }, 's-self'), listed(host, 's-host'), listed(gone, 's-gone')],
    roster,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const pin = { hostPin: host.id.slice(0, 32) };
  const first = startBridge(bridge, status, pin);
  await until(() => bridge.rosterHighWater() === 5, 'v5 accepted and the mark kept');
  for (const stop of stops.splice(0)) await stop();
  expect(JSON.parse(readFileSync(join(bridge.dir, 'roster-anchor.json'), 'utf8'))).toEqual({ host: host.id, highest: 5, marked: true });
  expect(first.logs.filter(line => line.startsWith('roster rejected'))).toEqual([]);

  // The history is lost; the service offers v3, which the pinned host did sign, and which still lists the removed device.
  for (const kept of ['{not json', '[]']) {
    writeFileSync(join(bridge.dir, 'roster-history.json'), kept);
    roster = v3;
    const run = startBridge(bridge, status, pin);
    await until(() => run.logs.some(line => line.includes('roster rejected: version 3 is older than the version 5')), 'v3 refused under the floor');
    const settled = run.polls();
    await until(() => run.polls() >= settled + 3, 'more passes');
    expect(run.signals).not.toContain(gone.id);
    expect(bridge.rosterHighWater()).toBe(5);
    expect(readFileSync(join(bridge.dir, 'roster-history.json'), 'utf8')).toBe(kept);
    for (const stop of stops.splice(0)) await stop();
  }

  // The mark itself unreadable, with no kept roster that verifies: every roster is refused, even a newer one from the pinned host.
  writeFileSync(join(bridge.dir, 'roster-anchor.json'), '{not json');
  roster = v6;
  const blind = startBridge(bridge, status, pin);
  await until(() => blind.logs.includes(FLOOR_LOST_NOTICE), 'the lost floor reported');
  const settled = blind.polls();
  await until(() => blind.polls() >= settled + 5, 'more passes');
  expect(blind.signals).toEqual([]);
  expect(readFileSync(join(bridge.dir, 'roster-anchor.json'), 'utf8')).toBe('{not json');
  for (const stop of stops.splice(0)) await stop();
}, 90_000);

test('a one-shot run keeps the floor across a lost history: an older roster from the pinned host is refused, and an unreadable mark refuses the run', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID();
  const agent = new BrowserAgent(tempDir(), origin, roomId);
  const self = await agent.ensureIdentity();
  const host = await makeDevice(hostMember);
  const enc = await agent.encBinding();
  const selfEntry: RosterEntry = { id: self.id, sign: self.publicKey, ...enc, memberId: crypto.randomUUID(), role: 'agent', operatorId: hostMember };
  const entries = [await entryOf(roomId, host), selfEntry];
  const v1 = await rosterOf(roomId, host, entries), v2 = await rosterOf(roomId, host, entries, 2, v1), v3 = await rosterOf(roomId, host, entries, 3, v2);
  const v4 = await rosterOf(roomId, host, entries, 4, v3), v5 = await rosterOf(roomId, host, entries, 5, v4);
  agent.recordVerifiedRoster(v5, host.id);
  expect(agent.rosterHighWater()).toBe(5);
  (agent as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => fakeRelay().relay;
  let roster = v3;
  const status = () => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: selfEntry.memberId, ownerId: hostMember,
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: selfEntry.memberId, name: 'Bot', role: 'agent', operatorId: hostMember }],
    devices: [{ id: self.id, memberId: selfEntry.memberId, publicKey: self.publicKey, label: 'bot', admittedAt: 1, ...enc }, listed(host)],
    roster, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  });
  (agent as unknown as { command: (action: string) => Promise<unknown> }).command = async action => action === 'status' ? status() : {};
  writeFileSync(join(agent.dir, 'roster-history.json'), '{not json');
  await expect(relayListenOnce(agent)).rejects.toThrow(/version 3 < minVersion 5/);
  expect(readFileSync(join(agent.dir, 'roster-history.json'), 'utf8')).toBe('{not json');
  // A history that is not the chain any more (only v2 kept): the floor still holds.
  writeFileSync(join(agent.dir, 'roster-history.json'), JSON.stringify([v2]));
  await expect(relayListenOnce(agent)).rejects.toThrow(/version 3 < minVersion 5/);
  // Never made the history even when asked directly.
  expect(() => agent.replaceRosterHistory(v3, host.id)).toThrow('below version 5');
  // The mark unreadable: the run is refused before any roster is looked at.
  writeFileSync(join(agent.dir, 'roster-anchor.json'), '{not json');
  roster = v5;
  await expect(relayListenOnce(agent)).rejects.toThrow(/highest roster version this agent accepted cannot be read/);
}, 30_000);

test('a host bridge stamps a removal with its own time, never the service\'s, and drops an admission the removal ends (R3)', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), newMember = crypto.randomUUID();
  const host = await makeDevice(hostMember), x = await makeDevice(newMember);
  const hostEntry = await entryOf(roomId, host), xEntry = await entryOf(roomId, x);
  const dir = tempDir();
  // 1. The host admits X from its page.
  recordLocalAdmission(dir, { id: x.id, publicKey: x.signPub }, { bound: false }, { role: 'human' }, Date.now() - 10_000);
  const v1 = await rosterOf(roomId, host, [hostEntry]);
  const record = (e: RosterEntry) => ({ ...listed({ id: e.id, signPub: e.sign, memberId: e.memberId }), enc: e.enc, encVersion: e.encVersion, encSig: e.encSig });
  const members = [{ id: hostMember, name: 'Host', role: 'human' }, { id: newMember, name: 'New', role: 'human' }];
  const base = { roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: host.id, memberId: hostMember, ownerId: hostMember, members };
  // 3. The service reports X retired an hour ago (backdated to before the admission).
  const retired = { ...base, devices: [record(hostEntry)], formerDevices: [{ ...listed(x), retiredAt: Date.now() - 3_600_000, revoked: true }] } as unknown as RoomStatus;
  const fromPage = (s: RoomStatus, r?: SignedRoster) => (d: { id: string; publicKey: string; memberId: string }) => localAdmissionBinding(dir, d, s, r) ?? false;
  const v2 = await buildNextHostRoster(retired, host.id, v1, host.sign, Date.now(), 0, fromPage(retired, v1));
  const removal = v2!.body.removed.find(r => r.id === x.id)!;
  expect(removal.at).toBeGreaterThan(Date.now() - 60_000);
  expect(removal.revoked).toBe(true);
  // 4. The service lists X again: it stays out, whatever the times say.
  const back = { ...base, devices: [record(hostEntry), record(xEntry)] } as unknown as RoomStatus;
  const v3 = await buildNextHostRoster(back, host.id, v2!, host.sign, Date.now() + 10, 0, fromPage(back, v2!));
  expect((v3 ?? v2!).body.devices.map(d => d.id)).toEqual([host.id]);
  expect((v3 ?? v2!).body.removed.find(r => r.id === x.id)?.at).toBe(removal.at);
}, 30_000);

test('a roster its host has not renewed for a while holds the bridge: it signs nothing, its outbox waits unsigned, and it all goes out once a newer roster verifies (R5)', async () => {
  const roomId = crypto.randomUUID(), botMember = crypto.randomUUID(), hostMember = crypto.randomUUID(), alexMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, false);
  const self = await bridge.ensureIdentity();
  const host = await makeDevice(hostMember);
  const alex = await deviceAbove(self.id, alexMember);
  const entries = [await entryOf(roomId, host), await entryOf(roomId, alex), await agentEntry(bridge, botMember, 'agent')].sort((a, b) => a.id.localeCompare(b.id));
  const old = await signRoster({ v: 1, room: roomId, version: 1, prev: '', at: Date.now() - ROSTER_STALE_MS - 60_000, host: host.id, devices: entries, removed: [] }, host.sign);
  const renewed = await signRoster({ v: 1, room: roomId, version: 2, prev: await hashRosterBody(old.body), at: Date.now(), host: host.id, devices: entries, removed: [] }, host.sign);
  let roster = old;
  const { relay, enqueued } = fakeRelay();
  (bridge as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => relay;
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: false, deviceId: self.id, memberId: botMember, ownerId: hostMember, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: alexMember, name: 'Alex', role: 'human' }, { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember }],
    devices: [{ id: self.id, memberId: botMember, publicKey: self.publicKey, label: 'bot', admittedAt: 1, session: 's-self' }, listed(host), listed(alex, 's-alex')],
    roster,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const run = startBridge(bridge, status);

  await until(() => run.logs.some(line => line.includes('has not been renewed')), 'the stale roster reported');
  const id = crypto.randomUUID(), taskId = crypto.randomUUID();
  const queued = [`${Date.now()}-${id}.json`, `${Date.now()}-${taskId}.json`];
  writeFileSync(join(bridge.dir, 'outbox', queued[0]!), JSON.stringify({ id, text: 'while the host is away' }));
  writeFileSync(join(bridge.dir, 'outbox', queued[1]!), JSON.stringify({ type: 'task', id: taskId, taskId, change: { title: 'while the host is away' } }));
  const at = run.polls();
  await until(() => run.polls() >= at + 8, 'more passes');
  // Held, it signs nothing: the message and the task wait in the outbox as written, unsigned (src/browser/peers.ts authorHeld).
  for (const file of queued) expect(existsSync(join(bridge.dir, 'outbox', file))).toBe(true);
  expect(bridge.taskOps()).toEqual([]);
  expect(bridge.messages().some(m => m.packet.body.text === 'while the host is away')).toBe(false);
  // Nothing went over the relay, no connection was offered (N1), and the notice was given once.
  expect(enqueued.filter(e => e.kind === 'message')).toEqual([]);
  expect(run.signals).toEqual([]);
  expect(run.logs.filter(line => line.includes('has not been renewed'))).toHaveLength(1);
  // The host renews it: the message that waited goes out, and the roster's device gets an offer.
  roster = renewed;
  await until(() => enqueued.some(e => e.kind === 'message' && e.recipients.includes(alex.id)), 'the waiting message over the relay');
  await until(() => run.signals.includes(alex.id), 'an offer once the hold ends');
  await until(() => bridge.taskOps().length === 1, 'the waiting task signed');
}, 60_000);

test('a bridge refuses a roster dated more than ten minutes ahead of its clock, says so, and takes one within that', async () => {
  const roomId = crypto.randomUUID(), botMember = crypto.randomUUID(), hostMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, false);
  const self = await bridge.ensureIdentity();
  const host = await makeDevice(hostMember);
  const entries = [await entryOf(roomId, host), await agentEntry(bridge, botMember, 'agent')].sort((a, b) => a.id.localeCompare(b.id));
  const ahead = await signRoster({ v: 1, room: roomId, version: 1, prev: '', at: Date.now() + 11 * 60_000, host: host.id, devices: entries, removed: [] }, host.sign);
  const near = await signRoster({ v: 1, room: roomId, version: 1, prev: '', at: Date.now() + 5 * 60_000, host: host.id, devices: entries, removed: [] }, host.sign);
  let roster = ahead;
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: false, deviceId: self.id, memberId: botMember, ownerId: hostMember,
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: botMember, name: 'Bot', role: 'agent', operatorId: hostMember }],
    devices: [{ id: self.id, memberId: botMember, publicKey: self.publicKey, label: 'bot', admittedAt: 1, session: 's-self' }, listed(host)],
    roster,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  const run = startBridge(bridge, status);
  await until(() => run.logs.some(line => line.includes('ahead of this computer\'s clock')), 'the ahead roster reported');
  expect(existsSync(join(bridge.dir, 'roster-history.json')) ? readFileSync(join(bridge.dir, 'roster-history.json'), 'utf8') : '').not.toContain(ahead.signature);
  roster = near;
  await until(() => existsSync(join(bridge.dir, 'roster-history.json')) && readFileSync(join(bridge.dir, 'roster-history.json'), 'utf8').includes(near.signature), 'the roster within the window kept');
}, 60_000);

test('a person device tells the desktop app\'s page its roster is stale, until a renewed one verifies, and never passes on a trust the service sent', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), deskMember = crypto.randomUUID();
  const bridge = await lowestAgent(roomId, true);
  const self = await bridge.ensureIdentity();
  const host = await makeDevice(hostMember);
  const deskEntry = await agentEntry(bridge, deskMember, 'human');
  const entries = [await entryOf(roomId, host), deskEntry].sort((a, b) => a.id.localeCompare(b.id));
  const old = await signRoster({ v: 1, room: roomId, version: 1, prev: '', at: Date.now() - ROSTER_STALE_MS - 60_000, host: host.id, devices: entries, removed: [] }, host.sign);
  const renewed = await signRoster({ v: 1, room: roomId, version: 2, prev: await hashRosterBody(old.body), at: Date.now(), host: host.id, devices: entries, removed: [] }, host.sign);
  let roster = old;
  const deskRecord = { ...listed({ id: self.id, signPub: self.publicKey, memberId: deskMember }, 's-desk'), enc: deskEntry.enc, encVersion: deskEntry.encVersion, encSig: deskEntry.encSig };
  const status = (): RoomStatus => ({
    roomId, epoch: 'e1', hostOnline: false, deviceId: self.id, memberId: deskMember, ownerId: hostMember,
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: deskMember, name: 'Desk', role: 'human' }],
    devices: [deskRecord, listed(host)],
    roster,
    // What the service has no say in: the page would build its share link from `invite`.
    trust: { unconfirmed: [], waiting: true, invite: 'k=from-the-service&h=' + 'f'.repeat(32) },
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as unknown as RoomStatus);
  const shown = () => { try { return JSON.parse(readFileSync(join(bridge.dir, 'status.json'), 'utf8')) as { roster?: SignedRoster; trust?: unknown }; } catch { return undefined; } };
  startBridge(bridge, status);
  await until(() => shown()?.roster?.body.version === 1, 'the status with the stale roster');
  expect(shown()!.trust).toEqual({ unconfirmed: [], stale: true, held: true, newcomers: { mode: 'after' } });
  roster = renewed;
  await until(() => shown()?.roster?.body.version === 2, 'the status with the renewed roster');
  // Renewed: what the runner itself checked (pageTrust), never `stale` and never the service's invite.
  const renewedTrust = shown()!.trust as { stale?: unknown; invite?: string; ownMember?: string; hostMember?: string };
  expect(renewedTrust).not.toHaveProperty('stale');
  expect(renewedTrust).toMatchObject({ unconfirmed: [], ownMember: deskMember, hostMember });
  expect(renewedTrust.invite).not.toContain('from-the-service');
}, 60_000);


test('withheld removal: an informed device\'s signed relay envelope moves the bridge to the newer roster, from the room service\'s chain, and the removal takes effect', async () => {
  const room = await withheldRemoval();
  const run = startBridge(room.bridge, room.status, {}, { chain: since => ({ steps: since === 1 ? [{ roster: room.v2 }] : [], complete: true }) });
  await until(() => run.signals.includes(room.gone.id) && !!room.envelope(), 'the bridge connected on v1');
  await room.envelope()!(await room.informedEnvelope(), { cursor: 9 });
  await until(() => run.chainAsks.includes(1), 'the catch-up asked of the room service');
  room.say('after the catch-up');
  await until(() => room.enqueued.some(e => e.kind === 'message'), 'the message over the relay');
  const sent = room.enqueued.find(e => e.kind === 'message')!;
  expect(sent.recipients).toContain(room.alex.id);
  expect(sent.recipients).not.toContain(room.gone.id);
}, 60_000);

test('withheld removal: the room service withholds the chain too, so the bridge stays behind and holds, until the service serves the newer roster', async () => {
  const room = await withheldRemoval();
  const run = startBridge(room.bridge, room.status);
  await until(() => run.signals.includes(room.gone.id) && !!room.envelope(), 'the bridge connected on v1');
  await room.envelope()!(await room.informedEnvelope(), { cursor: 9 });
  await until(() => run.logs.some(line => line.includes('newer than this bridge\'s version 1')), 'the behind notice');
  // Held: the envelope stays unacknowledged, and nothing goes out.
  expect(room.acked).not.toContain(9);
  room.say('while behind');
  const at = run.polls();
  await until(() => run.polls() >= at + 6, 'more passes');
  expect(room.enqueued.filter(e => e.kind === 'message')).toEqual([]);
  const offersBefore = run.signals.length;
  await until(() => run.polls() >= at + 10, 'more passes');
  expect(run.signals.length).toBe(offersBefore);
  // The service serves v2: caught up, and what waited goes out without the removed device.
  room.serve(room.v2);
  await until(() => room.enqueued.some(e => e.kind === 'message'), 'the waiting message');
  expect(room.enqueued.find(e => e.kind === 'message')!.recipients).not.toContain(room.gone.id);
}, 60_000);

test('a runner restarted while behind starts held from the room folder, before it sends or offers anything, until the service serves the newer roster', async () => {
  const room = await withheldRemoval();
  const holdFile = join(room.bridge.dir, 'roster-hold.json');
  const run = startBridge(room.bridge, room.status);
  await until(() => run.signals.includes(room.gone.id) && !!room.envelope(), 'the bridge connected on v1');
  await room.envelope()!(await room.informedEnvelope(), { cursor: 9 });
  await until(() => run.logs.some(line => line.includes("newer than this bridge's version 1")), 'the behind notice');
  expect(JSON.parse(readFileSync(holdFile, 'utf8'))).toMatchObject({ behind: { claim: { v: 2, s: room.v2.head }, failed: expect.any(String) } });
  for (const stop of stops.splice(0)) await stop();
  // Restarted, the service still serving v1 and withholding the chain: held from the first pass.
  room.say('after the restart');
  const again = startBridge(room.bridge, room.status);
  await until(() => again.polls() >= 8, 'passes after the restart');
  expect(again.signals).toEqual([]);
  expect(room.enqueued.filter(e => e.kind === 'message')).toEqual([]);
  await until(() => again.logs.some(line => line.includes("newer than this bridge's version 1")), 'the behind notice again');
  // The service serves v2: caught up, the hold ends and is no longer kept, and what waited goes out without the removed device.
  room.serve(room.v2);
  await until(() => room.enqueued.some(e => e.kind === 'message'), 'the waiting message');
  expect(room.enqueued.find(e => e.kind === 'message')!.recipients).not.toContain(room.gone.id);
  await until(() => !existsSync(holdFile), 'the hold forgotten');
}, 60_000);

test('an insider\'s claim the host did not sign holds nothing: no head, a garbage head, an older head relabelled, or a fork without the host\'s head', async () => {
  const room = await withheldRemoval();
  const run = startBridge(room.bridge, room.status, {}, { chain: () => ({ steps: [], complete: true }) });
  await until(() => run.signals.includes(room.gone.id) && !!room.envelope(), 'the bridge connected on v1');
  const h1 = await hashRosterBody(room.v1.body);
  let cursor = 20;
  for (const envelope of [
    await room.insiderEnvelope(9, 'a'.repeat(64)),
    await room.insiderEnvelope(9, 'a'.repeat(64), 'A'.repeat(88)),
    await room.insiderEnvelope(9, h1, room.v1.head),
    await room.insiderEnvelope(1, 'b'.repeat(64), room.v1.head),
    await room.insiderEnvelope(1, 'b'.repeat(64)),
  ]) await room.envelope()!(envelope, { cursor: ++cursor });
  // Taken as ordinary envelopes, and the bridge keeps working on v1.
  await until(() => room.acked.includes(cursor), 'the envelopes acknowledged');
  room.say('still working');
  await until(() => room.enqueued.some(e => e.kind === 'message'), 'the message over the relay');
  expect(run.logs.filter(line => line.includes('newer than this bridge') || line.includes('another room roster'))).toEqual([]);
  // An unproven newer claim earns one look at the room service from that device, not one per envelope.
  expect(run.chainAsks.length).toBe(1);
}, 60_000);


test('L1: held while the catch-up still runs (the soft hold), nothing leaves on a bridge\'s open channel, whatever sends it; once the chain verifies, the hold ends', async () => {
  const room = await withheldRemoval();
  // Only the removed device has a session: the one connection the bridge makes is to it.
  const status = (): RoomStatus => {
    const s = room.status();
    return { ...s, devices: s.devices!.map(d => d.id === room.alex.id ? { id: d.id, memberId: d.memberId, publicKey: d.publicKey, label: d.label, admittedAt: d.admittedAt } : d) } as RoomStatus;
  };
  let release: (answer: unknown) => void = () => {};
  const { pcs, create } = openablePc();
  const run = startBridge(room.bridge, status, { createPeerConnection: create as never }, { chain: () => new Promise(resolve => { release = resolve; }) });
  await until(() => pcs.length >= 1 && !!pcs[0].localDescription && !!room.envelope(), 'the offer to the removed device');
  const pc = pcs[0], [primary, files] = pc.channels;
  const peerSdp = fakeSdp('peer1', 'BB');
  pc.remoteDescription = { type: 'answer', sdp: peerSdp };
  for (const ch of [primary, files]) { ch.readyState = 'open'; ch.stateChanged.fire('open'); }
  await until(() => kindsOf(primary.sent).includes('peer-hello'), 'the hello');
  await answerPeerHello({
    helloText: primary.sent[kindsOf(primary.sent).indexOf('peer-hello')]!, room: room.roomId, self: { id: room.gone.id, sign: room.gone.sign }, selfSession: 's-gone',
    localSdp: peerSdp, remoteSdp: pc.localDescription.sdp, send: (text: string) => primary.onMessage.fire(text),
  });
  await until(() => kindsOf(primary.sent).includes('peer-ready') && kindsOf(primary.sent).length > 2, 'the connection bound');
  // The host's device claims v2 in its signed envelope; the service stalls the chain: the soft hold.
  await room.envelope()!(await room.informedEnvelope(), { cursor: 9 });
  await until(() => run.chainAsks.includes(1), 'the catch-up asked of the room service');
  const before = primary.sent.length;
  expect(() => primary.send('{}')).toThrow();
  expect(() => files.send('{}')).toThrow();
  room.say('while behind');
  const at = run.polls();
  await until(() => run.polls() >= at + 6, 'more passes');
  expect(primary.sent.length).toBe(before);
  expect(pc.closed).toBe(false);
  expect(room.enqueued.filter(e => e.kind === 'message')).toEqual([]);
  // The service sends the chain: caught up, the hold ends, and what waited goes out without the removed device.
  release({ steps: [{ roster: room.v2 }], complete: true });
  await until(() => room.enqueued.some(e => e.kind === 'message'), 'the waiting message');
  expect(room.enqueued.find(e => e.kind === 'message')!.recipients).not.toContain(room.gone.id);
}, 60_000);

test('L2: while behind, a relay envelope from a device the bridge does not trust yet stays unacknowledged (the newer roster may list it); otherwise it is acknowledged', async () => {
  const room = await withheldRemoval();
  const run = startBridge(room.bridge, room.status);
  await until(() => !!room.envelope() && run.polls() >= 2, 'the relay');
  const newcomer = await makeDevice(crypto.randomUUID());
  const fromNewcomer = () => encryptRelayEnvelope({ kind: 'some-later-kind' }, {
    room: room.roomId, from: newcomer.id, id: crypto.randomUUID(), seq: 1, rosterVersion: 2, lane: 'primary', recipients: [room.botEntry], sign: newcomer.sign,
  });
  await room.envelope()!(await fromNewcomer(), { cursor: 5 });
  expect(room.acked).toContain(5);
  await room.envelope()!(await room.informedEnvelope(), { cursor: 9 });
  await until(() => run.logs.some(line => line.includes('newer than this bridge\'s version 1')), 'the behind notice');
  await room.envelope()!(await fromNewcomer(), { cursor: 10 });
  await Bun.sleep(50);
  expect(room.acked).not.toContain(10);
}, 60_000);

test('L3: a bridge whose clock runs two days behind holds when the service serves a newer roster that verifies but is dated ahead, until the clock is right and the roster is accepted', async () => {
  const day = 86_400_000;
  let skew = 2 * day;
  const room = await withheldRemoval({ at: Date.now() - 2 * day });
  const run = startBridge(room.bridge, room.status, { now: () => Date.now() - skew });
  await until(() => run.polls() >= 2, 'the first passes on v1');
  room.serve(room.v2);
  await until(() => run.logs.some(line => line.includes('ahead of this computer\'s clock')), 'the ahead notice');
  room.say('while the clock is wrong');
  const at = run.polls();
  await until(() => run.polls() >= at + 6, 'more passes');
  expect(room.enqueued.filter(e => e.kind === 'message')).toEqual([]);
  // The clock is set right: v2 is accepted, and what waited goes out without the removed device.
  skew = 0;
  await until(() => room.enqueued.some(e => e.kind === 'message'), 'the waiting message');
  expect(room.enqueued.find(e => e.kind === 'message')!.recipients).not.toContain(room.gone.id);
}, 60_000);

test('M1 (a documented limit): a stateless agent keeps no floor, so a room service that withholds its sealed state and shows an older roster that lists it within the staleness window is believed; minRosterVersion from outside prevents it', async () => {
  const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), agentMember = crypto.randomUUID(), goneMember = crypto.randomUUID();
  const host = await makeDevice(hostMember), gone = await makeDevice(goneMember);
  const maker = new BrowserAgent(tempDir(), origin, roomId);
  const secret = await maker.exportKeySecret(host.id.slice(0, 32));
  const stateless = () => BrowserAgent.fromEnvSecret(secret, roomId);
  const probe = stateless(), me = await probe.ensureIdentity();
  const agentRow = { ...await agentEntry(probe, agentMember, 'agent'), operatorId: hostMember };
  const devices = [await entryOf(roomId, host), agentRow, await entryOf(roomId, gone)].sort((a, b) => a.id.localeCompare(b.id));
  const day = 86_400_000, now = Date.now();
  // v4 (two days old) lists `gone`; v5, a day old, removed it, and the service never shows it.
  const v4 = await signRoster({ v: 1, room: roomId, version: 4, prev: 'a'.repeat(64), at: now - 2 * day, host: host.id, devices, removed: [] }, host.sign);
  const record = (e: RosterEntry, session?: string) => ({ id: e.id, publicKey: e.sign, label: 'd', memberId: e.memberId, admittedAt: 1, enc: e.enc, encVersion: e.encVersion, encSig: e.encSig, ...(session ? { session } : {}) });
  const status = {
    roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: me.id, memberId: agentMember, ownerId: hostMember, relayUrl: 'ws://relay.invalid',
    settings: { floor: 'open' },
    members: [{ id: hostMember, name: 'Host', role: 'human' }, { id: agentMember, name: 'Bot', role: 'agent', operatorId: hostMember }, { id: goneMember, name: 'Gone', role: 'human' }],
    devices: devices.map(e => record(e, e.id === gone.id ? 's-gone' : undefined)), roster: v4,
  };
  const sentTo: string[][] = [];
  const serviced = () => {
    const agent = stateless();
    (agent as any).command = async (action: string) => {
      if (action === 'status') return structuredClone(status);
      if (action === 'roster-chain') throw Object.assign(new Error('not found'), { status: 404 });
      return {};
    };
    (agent as any).createRelayClient = async (opts: any) => ({
      getSealedState: async () => ({}), putSealedState: async () => {}, drainOnce: async () => ({ frames: [] }), start() {}, stop() {}, ackCursor() {},
      enqueuePacket(_packet: unknown, o: any) { sentTo.push(o.recipients.map((r: RosterEntry) => r.id)); queueMicrotask(() => opts.onAccepted?.()); return 'x'; },
    });
    return agent;
  };
  // The documented limit (SECURITY.md, the bridge guide): the removal can take up to the staleness window to reach it.
  const res = await relaySendOnce(serviced(), { text: 'plan for tomorrow', requestId: crypto.randomUUID(), waitReceiptMs: 0 });
  expect(res).toMatchObject({ accepted: true });
  expect(sentTo).toEqual([expect.arrayContaining([gone.id])]);
  // The minimum roster version passed from outside refuses the older roster, and nothing is sent.
  const err = await relaySendOnce(serviced(), { text: 'plan for tomorrow', requestId: crypto.randomUUID(), waitReceiptMs: 0, minRosterVersion: 5 }).catch(e => e as Error & { code?: string });
  expect((err as Error & { code?: string }).code).toBe('INVALID_ROSTER');
  expect(sentTo.length).toBe(1);
}, 30_000);

