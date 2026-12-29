/**
 * Issue #363 Part 3 / AC2: Multi-device host roster failover.
 *
 * Covers:
 * 1. Verifier & authority rules (`verifyRoster`, `canDeviceFailoverHost`, `catchUpRoster`, `resumeRosterAnchor`,
 *    `proveClaim`, `judgePastHistory`, `verifiedPriorHosts`).
 * 2. Strict rejection of delegated host devices, host agents, non-host humans (including forged memberId),
 *    removed host devices, waiting devices, key/member mutations, and `tv: 1` on self-failover.
 * 3. Browser failover when original `prevBody.host` is offline/lost: surviving non-delegated host device publishes
 *    `N+1`, admits a new device, and immediately enables relay + VFS key grants.
 * 4. Removing the lost original host device + VFS key rotation (with revocation cutoff) from the surviving host device,
 *    including removing a lost legacy v2 original host device.
 * 5. Concurrent publish from two host devices -> `409 stale-roster` convergence without local forks or host ping-pong,
 *    online-host debounce (`HOST_FAILOVER_ONLINE_DEBOUNCE_MS`), and `pendingCas` single-candidate persistence across 5xx/reload.
 * 6. Capability gate (`roomSupportsHostFailover`): legacy v2 peer blocks failover publishing (while verifier still accepts
 *    valid failover rosters); all-capable peers enable failover automatically.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import { fakeStorage, installFakeIndexedDB } from './test-indexeddb';
import { BrowserPeers, ROSTER_REFRESH_MS } from './peers';
import {
  DEVICE_CAPABILITY_LEVEL,
  exportRawPublicKey,
  generateEncKeyPair,
  hashRosterBody,
  signEncBinding,
  signRoster,
  type DeviceCapability,
  type RemovedRosterEntry,
  type RosterBody,
  type RosterEntry,
  type SignedRoster,
} from './relay-crypto';
import {
  authorizedHostSignKeys,
  canDeviceFailoverHost,
  roomSupportsHostFailover,
  signDelegatedEntry,
  signDeviceCapability,
  verifyRoster,
} from './roster-crypto';
import {
  catchUpToRoster,
  judgePastHistory,
  proveClaim,
  recentRosterTransfers,
  resumeRosterAnchor,
  verifiedPriorHosts,
} from './roster-check';
import { HOST_FAILOVER_ONLINE_DEBOUNCE_MS, type RosterClaim } from './roster-trust';
import { nextMemberJoins } from './roster-stamp';
import { claimFence, identity, sign as localSign } from './storage';
import { VfsRoomEngine } from './vfs/engine';
import { MemoryVfsStore } from './vfs/store';
import type { RoomStatus } from './protocol';

installFakeIndexedDB();

const roomId = crypto.randomUUID();
const hostMember = crypto.randomUUID();
const guestMember = crypto.randomUUID();
const agentMember = crypto.randomUUID();
const thirdMember = crypto.randomUUID();

type TestDev = {
  id: string;
  publicKey: string;
  sign: (v: unknown) => Promise<string>;
  enc: string;
  encPrivate: CryptoKey;
  encVersion: number;
  encSig: string;
  cap: DeviceCapability;
};

async function makeDev(): Promise<TestDev> {
  const keys = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])) as CryptoKeyPair;
  const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('base64');
  const id = Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(publicKey, 'base64'))).toString('hex');
  const sign = async (value: unknown) =>
    Buffer.from(
      await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, new TextEncoder().encode(JSON.stringify(value))),
    ).toString('base64');
  const encPair = await generateEncKeyPair(false);
  const enc = await exportRawPublicKey(encPair.publicKey);
  const encSig = await signEncBinding(sign, { room: roomId, deviceId: id, enc, encVersion: 1 });
  const cap = await signDeviceCapability(sign, { room: roomId, deviceId: id, enc, encVersion: 1, at: 1 });
  return { id, publicKey, sign, enc, encPrivate: encPair.privateKey, encVersion: 1, encSig, cap };
}

const local = await identity();
async function localDev(): Promise<TestDev> {
  const encSig = await signEncBinding(localSign, {
    room: roomId,
    deviceId: local.id,
    enc: local.encPublicKey,
    encVersion: local.encVersion,
  });
  const cap = await signDeviceCapability(localSign, {
    room: roomId,
    deviceId: local.id,
    enc: local.encPublicKey,
    encVersion: local.encVersion,
    at: 1,
  });
  return {
    id: local.id,
    publicKey: local.publicKey,
    sign: localSign,
    enc: local.encPublicKey,
    encPrivate: local.encKeys.privateKey,
    encVersion: local.encVersion,
    encSig,
    cap,
  };
}

function entryOf(
  d: TestDev,
  memberId: string,
  opts: { role?: 'human' | 'agent'; operatorId?: string; admittedAt?: number; cap?: DeviceCapability | null; cert?: RosterEntry['cert'] } = {},
): RosterEntry {
  const cap = opts.cap === undefined ? d.cap : opts.cap;
  return {
    id: d.id,
    sign: d.publicKey,
    enc: d.enc,
    encVersion: d.encVersion,
    encSig: d.encSig,
    memberId,
    role: opts.role ?? 'human',
    ...(opts.operatorId ? { operatorId: opts.operatorId } : {}),
    ...(opts.admittedAt !== undefined ? { admittedAt: opts.admittedAt } : {}),
    ...(cap ? { cap } : {}),
    ...(opts.cert ? { cert: opts.cert } : {}),
  };
}

function recordOf(
  d: TestDev,
  memberId: string,
  opts: { session?: string; hostFailover?: boolean; cap?: DeviceCapability | null } = {},
) {
  const cap = opts.cap === undefined ? d.cap : opts.cap;
  return {
    id: d.id,
    publicKey: d.publicKey,
    label: 'Device',
    memberId,
    admittedAt: 1,
    enc: d.enc,
    encVersion: d.encVersion,
    encSig: d.encSig,
    ...(cap ? { cap } : {}),
    ...(opts.session ? { session: opts.session } : {}),
    ...(opts.hostFailover ? { hostFailover: true as const } : {}),
  };
}

async function buildRoster(
  signer: TestDev,
  hostId: string,
  version: number,
  devices: RosterEntry[],
  opts: {
    prev?: SignedRoster;
    at?: number;
    removed?: RemovedRosterEntry[];
    waiting?: RosterEntry[];
    transfer?: boolean;
    historyForNewcomers?: true;
  } = {},
): Promise<SignedRoster> {
  const at = opts.at ?? 10_000 + version * 1000;
  const timed = devices.map((d, idx) => ({ ...d, admittedAt: d.admittedAt ?? 100 + idx })).sort((a, b) => a.id.localeCompare(b.id));
  const waiting = (opts.waiting ?? [])
    .map((d, idx) => ({ ...d, admittedAt: d.admittedAt ?? 500 + idx }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const recorded = nextMemberJoins(opts.prev, [...timed, ...waiting], hostMember, { at });
  const body: RosterBody = {
    v: 1,
    room: roomId,
    version,
    prev: opts.prev ? await hashRosterBody(opts.prev.body) : version > 1 ? 'a'.repeat(64) : '',
    at,
    host: hostId,
    devices: timed,
    removed: opts.removed ?? [],
    memberJoins: recorded.memberJoins,
    ...(waiting.length ? { waiting } : {}),
    ...(opts.historyForNewcomers ? { historyForNewcomers: true as const } : {}),
  };
  return signRoster(body, signer.sign, opts.transfer ? { transfer: true } : undefined);
}

const until = async (done: () => boolean) => {
  for (let i = 0; i < 400 && !done(); i++) await Bun.sleep(5);
};

beforeEach(() => {
  fakeStorage.records.clear();
  fakeStorage.failReads.clear();
  fakeStorage.failWith = undefined;
});

describe('multi-device host failover verifier & authority rules (#363)', () => {
  test('accepts same-member non-delegated human self-failover (including removing old host) and updates chain/catch-up/resume/proveClaim', async () => {
    const hostA = await makeDev();
    const hostB = await makeDev();
    const guest = await makeDev();
    const newcomer = await makeDev();
    const t0 = 1_750_000_000_000;

    const v1 = await buildRoster(hostA, hostA.id, 1, [
      entryOf(hostA, hostMember, { admittedAt: 100 }),
      entryOf(hostB, hostMember, { admittedAt: 200 }),
      entryOf(guest, guestMember, { admittedAt: 300 }),
    ], { at: t0 });

    expect(canDeviceFailoverHost(v1.body, hostB.id)?.id).toBe(hostB.id);
    expect(canDeviceFailoverHost(v1.body, hostA.id)).toBeUndefined();
    expect(canDeviceFailoverHost(v1.body, guest.id)).toBeUndefined();
    expect(authorizedHostSignKeys(v1)).toEqual([hostA.publicKey, hostB.publicKey]);

    // hostB claims body.host in v2 while admitting newcomer AND removing lost hostA.
    const v2 = await buildRoster(hostB, hostB.id, 2, [
      entryOf(hostB, hostMember, { admittedAt: 200 }),
      entryOf(guest, guestMember, { admittedAt: 300 }),
      entryOf(newcomer, thirdMember, { admittedAt: 400 }),
    ], {
      prev: v1,
      at: t0 + 5_000,
      removed: [{ id: hostA.id, at: t0 + 5_000, revoked: true, memberId: hostMember, person: true, cut: true }],
    });

    // Verifies against v1 even when expectedHostPin pins hostA (prevBody.host).
    const res = await verifyRoster(v2, { roomId, previous: v1, expectedHostPin: hostA.id.slice(0, 32) });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.hostDeviceId).toBe(hostB.id);
      expect(res.hostPublicKey).toBe(hostB.publicKey);
    }

    // Standalone v2 with expectedHostPin still pinning hostA (no previous!) is strictly rejected.
    expect((await verifyRoster(v2, { roomId, expectedHostPin: hostA.id.slice(0, 32) })).ok).toBe(false);

    // Further updates v3 signed by hostB chain cleanly; lost hostA is now removed and cannot fail back over.
    const v3 = await buildRoster(hostB, hostB.id, 3, v2.body.devices, {
      prev: v2,
      at: t0 + 10_000,
      removed: v2.body.removed,
    });
    expect((await verifyRoster(v3, { roomId, previous: v2, expectedHostPin: hostB.id })).ok).toBe(true);

    const hostARetake = await buildRoster(hostA, hostA.id, 3, [
      entryOf(hostA, hostMember, { admittedAt: 500 }),
      entryOf(hostB, hostMember, { admittedAt: 200 }),
      entryOf(guest, guestMember, { admittedAt: 300 }),
      entryOf(newcomer, thirdMember, { admittedAt: 400 }),
    ], { prev: v2, at: t0 + 10_000 });
    expect((await verifyRoster(hostARetake, { roomId, previous: v2, expectedHostPin: hostB.id })).ok).toBe(false);

    // Offline peer anchored at v1 catches up across v1 -> v2 (failover) -> v3 and preserves handoff pair.
    const caught = await catchUpToRoster({
      roomId,
      anchor: v1,
      anchorHost: hostA.id,
      target: v3,
      now: t0 + 12_000,
      fetch: async since => ({
        steps: [v1, v2, v3].filter(r => r.body.version > since).map(roster => ({ roster })),
        complete: true,
      }),
    });
    expect(caught.reached?.signature).toBe(v3.signature);
    expect(caught.host).toBe(hostB.id);
    expect(caught.handoffs?.map(r => r.body.version)).toEqual([1, 2]);

    // Prior host chain records hostA's tenure [1, 1] and hostB's tenure from version 2.
    const chain = verifiedPriorHosts({ roster: v3, history: [v1, v2] });
    expect(chain.currentHostFromVersion).toBe(2);
    expect(chain.trustedPriorHosts?.[hostA.id]).toEqual([
      { signPublicKey: hostA.publicKey, fromVersion: 1, toVersion: 1 },
    ]);

    // Resume after reload works both with anchorHost=hostB and with legacy linkPin=hostA.
    const resumed = await resumeRosterAnchor({ roomId, history: [v1, v2, v3], anchorHost: hostB.id });
    expect(resumed.roster?.signature).toBe(v3.signature);
    expect(resumed.host).toBe(hostB.id);
    const resumedPin = await resumeRosterAnchor({ roomId, history: [v1, v2, v3], linkPin: hostA.id.slice(0, 32) });
    expect(resumedPin.roster?.signature).toBe(v3.signature);
    expect(resumedPin.host).toBe(hostB.id);

    // proveClaim: peer at v1 proves claims for v2 and v3 signed by hostB directly (zero transfer bytes needed),
    // AND proves v5 after hostB later explicitly transfers (tv: 1) to guest (another member) at v4!
    const claimV2: RosterClaim = { v: 2, h: await hashRosterBody(v2.body), s: v2.head! };
    const claimV3: RosterClaim = { v: 3, h: await hashRosterBody(v3.body), s: v3.head! };
    expect(await proveClaim(roomId, v1, claimV2, new Map())).toBe(true);
    expect(await proveClaim(roomId, v1, claimV3, new Map())).toBe(true);

    const v4Transfer = await buildRoster(hostB, guest.id, 4, v3.body.devices, {
      prev: v3,
      at: t0 + 15_000,
      removed: v3.body.removed,
      transfer: true,
    });
    expect((await verifyRoster(v4Transfer, { roomId, previous: v3, expectedHostPin: hostB.id })).ok).toBe(true);
    const v5Guest = await buildRoster(guest, guest.id, 5, v4Transfer.body.devices, {
      prev: v4Transfer,
      at: t0 + 20_000,
      removed: v4Transfer.body.removed,
    });
    const transfers = await recentRosterTransfers(v5Guest, [v1, v2, v3, v4Transfer, v5Guest], t0 + 21_000);
    expect(transfers?.map(t => t.v)).toEqual([4]);
    const claimV5: RosterClaim = { v: 5, h: await hashRosterBody(v5Guest.body), s: v5Guest.head!, t: transfers };
    expect(await proveClaim(roomId, v1, claimV5, new Map())).toBe(true);

    // Once v2 removed hostA, hostA cannot prove a claim against v2!
    const forgedByRemovedA = await buildRoster(hostA, hostA.id, 4, v2.body.devices, { at: t0 + 16_000 });
    expect(
      await proveClaim(roomId, v2, { v: 4, h: await hashRosterBody(forgedByRemovedA.body), s: forgedByRemovedA.head! }, new Map()),
    ).toBe(false);

    // Once host transferred to guestMember at v4, neither hostB nor hostA can prove claims against v4!
    const forgedByFormerB = await buildRoster(hostB, hostB.id, 6, v4Transfer.body.devices, { at: t0 + 25_000 });
    expect(
      await proveClaim(roomId, v4Transfer, { v: 6, h: await hashRosterBody(forgedByFormerB.body), s: forgedByFormerB.head! }, new Map()),
    ).toBe(false);
  });

  test('strictly rejects delegated host device, host agent, non-host human (even forging memberId), removed host device, waiting device, and tv:1 self-failover', async () => {
    const hostA = await makeDev();
    const hostB = await makeDev();
    const delegatedHost = await makeDev();
    const hostAgent = await makeDev();
    const agentUnderHostMember = await makeDev();
    const guest = await makeDev();
    const waitingHost = await makeDev();
    const removedHost = await makeDev();
    const t0 = 1_750_000_000_000;

    const baseDelegated = entryOf(delegatedHost, hostMember, { admittedAt: 210 });
    const cert = await signDelegatedEntry(hostA.sign, roomId, baseDelegated, hostA.id);
    const delegatedEntry: RosterEntry = { ...baseDelegated, cert };

    const v1 = await buildRoster(hostA, hostA.id, 1, [
      entryOf(hostA, hostMember, { admittedAt: 100 }),
      entryOf(hostB, hostMember, { admittedAt: 200 }),
      delegatedEntry,
      entryOf(hostAgent, agentMember, { role: 'agent', operatorId: hostMember, admittedAt: 220 }),
      entryOf(agentUnderHostMember, hostMember, { role: 'agent', operatorId: hostMember, admittedAt: 230 }),
      entryOf(guest, guestMember, { admittedAt: 150 }),
    ], {
      at: t0,
      waiting: [entryOf(waitingHost, hostMember, { admittedAt: 250, cap: null })],
      removed: [{ id: removedHost.id, at: t0 - 1000, revoked: true, memberId: hostMember, person: true }],
    });
    expect((await verifyRoster(v1, { roomId })).ok).toBe(true);

    // Authority helper strictly allows ONLY hostB.
    expect(canDeviceFailoverHost(v1.body, hostB.id)?.id).toBe(hostB.id);
    expect(canDeviceFailoverHost(v1.body, delegatedHost.id)).toBeUndefined();
    expect(canDeviceFailoverHost(v1.body, hostAgent.id)).toBeUndefined();
    expect(canDeviceFailoverHost(v1.body, agentUnderHostMember.id)).toBeUndefined();
    expect(canDeviceFailoverHost(v1.body, guest.id)).toBeUndefined();
    expect(canDeviceFailoverHost(v1.body, waitingHost.id)).toBeUndefined();
    expect(canDeviceFailoverHost(v1.body, removedHost.id)).toBeUndefined();
    expect(authorizedHostSignKeys(v1)).toEqual([hostA.publicKey, hostB.publicKey]);

    // 1. Delegated host device (stripping its own cert in N+1 to try to become host) -> REJECTED.
    const byDelegated = await buildRoster(delegatedHost, delegatedHost.id, 2, [
      entryOf(hostA, hostMember, { admittedAt: 100 }),
      entryOf(hostB, hostMember, { admittedAt: 200 }),
      entryOf(delegatedHost, hostMember, { admittedAt: 210 }),
      entryOf(guest, guestMember, { admittedAt: 150 }),
    ], { prev: v1, at: t0 + 1000, waiting: v1.body.waiting, removed: v1.body.removed });
    expect((await verifyRoster(byDelegated, { roomId, previous: v1 })).ok).toBe(false);

    // 2. Host's agent device (both under its own agentMember and even if listed under hostMember) -> REJECTED.
    const byHostAgent = await buildRoster(hostAgent, hostAgent.id, 2, [
      entryOf(hostA, hostMember, { admittedAt: 100 }),
      entryOf(hostAgent, agentMember, { role: 'agent', operatorId: hostMember, admittedAt: 220 }),
    ], { prev: v1, at: t0 + 1000, waiting: v1.body.waiting, removed: v1.body.removed });
    expect((await verifyRoster(byHostAgent, { roomId, previous: v1 })).ok).toBe(false);

    const byAgentUnderHost = await buildRoster(agentUnderHostMember, agentUnderHostMember.id, 2, [
      entryOf(hostA, hostMember, { admittedAt: 100 }),
      entryOf(agentUnderHostMember, hostMember, { role: 'human', admittedAt: 230 }),
    ], { prev: v1, at: t0 + 1000, waiting: v1.body.waiting, removed: v1.body.removed });
    expect((await verifyRoster(byAgentUnderHost, { roomId, previous: v1 })).ok).toBe(false);

    // 3. Non-host human member, even forging memberId = hostMember in N+1 -> REJECTED.
    const byGuestForged = await buildRoster(guest, guest.id, 2, [
      entryOf(hostA, hostMember, { admittedAt: 100 }),
      entryOf(guest, hostMember, { admittedAt: 240 }),
    ], { prev: v1, at: t0 + 1000, waiting: v1.body.waiting, removed: v1.body.removed });
    expect((await verifyRoster(byGuestForged, { roomId, previous: v1 })).ok).toBe(false);

    // 4. Waiting host device (lacking capability in prevBody.devices) -> REJECTED.
    const byWaiting = await buildRoster(waitingHost, waitingHost.id, 2, [
      entryOf(hostA, hostMember, { admittedAt: 100 }),
      entryOf(waitingHost, hostMember, { admittedAt: 250 }),
    ], { prev: v1, at: t0 + 1000, removed: v1.body.removed });
    expect((await verifyRoster(byWaiting, { roomId, previous: v1 })).ok).toBe(false);

    // 5. Removed host device re-adding itself -> REJECTED.
    const byRemoved = await buildRoster(removedHost, removedHost.id, 2, [
      entryOf(hostA, hostMember, { admittedAt: 100 }),
      entryOf(removedHost, hostMember, { admittedAt: 900 }),
    ], { prev: v1, at: t0 + 1000, waiting: v1.body.waiting });
    expect((await verifyRoster(byRemoved, { roomId, previous: v1 })).ok).toBe(false);

    // 6. Valid failover device hostB mutating its own memberId -> REJECTED.
    const mutatedMember = await buildRoster(hostB, hostB.id, 2, [
      entryOf(hostA, hostMember, { admittedAt: 100 }),
      entryOf(hostB, guestMember, { admittedAt: 200 }),
    ], { prev: v1, at: t0 + 1000, waiting: v1.body.waiting, removed: v1.body.removed });
    expect(await verifyRoster(mutatedMember, { roomId, previous: v1 })).toMatchObject({
      ok: false,
      reason: 'Failover host member or role changed',
    });

    // 7. Valid failover device hostB attaching tv: 1 transfer mark -> REJECTED.
    const withTv = await buildRoster(hostB, hostB.id, 2, [
      entryOf(hostA, hostMember, { admittedAt: 100 }),
      entryOf(hostB, hostMember, { admittedAt: 200 }),
    ], { prev: v1, at: t0 + 1000, waiting: v1.body.waiting, removed: v1.body.removed, transfer: true });
    expect(await verifyRoster(withTv, { roomId, previous: v1 })).toMatchObject({
      ok: false,
      reason: 'Roster transfer statement requires previous host signature',
    });

    // 8. None of the unauthorized devices can prove a claim against v1.
    for (const attacker of [delegatedHost, hostAgent, agentUnderHostMember, guest, waitingHost, removedHost]) {
      const fake = await buildRoster(attacker, attacker.id, 2, [entryOf(attacker, hostMember, { admittedAt: 999 })], { at: t0 + 2000 });
      expect(await proveClaim(roomId, v1, { v: 2, h: await hashRosterBody(fake.body), s: fake.head! }, new Map())).toBe(false);
    }
  });

  test('judgePastHistory treats a same-member failover host past history retention as hostChanged instead of silently ignoring it', async () => {
    const hostA = await makeDev();
    const hostB = await makeDev();
    const outsider = await makeDev();
    const t0 = 1_750_000_000_000;

    const v1 = await buildRoster(hostA, hostA.id, 1, [
      entryOf(hostA, hostMember, { admittedAt: 100 }),
      entryOf(hostB, hostMember, { admittedAt: 200 }),
    ], { at: t0 });
    const v5000ByB = await buildRoster(hostB, hostB.id, 5000, [
      entryOf(hostA, hostMember, { admittedAt: 100 }),
      entryOf(hostB, hostMember, { admittedAt: 200 }),
    ], { at: t0 + 60_000 });
    const v5000ByOutsider = await buildRoster(outsider, outsider.id, 5000, [
      entryOf(hostA, hostMember, { admittedAt: 100 }),
      entryOf(outsider, guestMember, { admittedAt: 200 }),
    ], { at: t0 + 60_000 });

    const pastB = await judgePastHistory({
      roomId,
      incoming: v5000ByB,
      anchor: v1,
      anchoredHost: hostA.id,
      highest: 1,
      everMarked: true,
      selfId: hostA.id,
      now: t0 + 61_000,
    });
    expect(pastB).toEqual({ kind: 'hostChanged', anchored: hostA.id, served: hostB.id });

    const pastOutsider = await judgePastHistory({
      roomId,
      incoming: v5000ByOutsider,
      anchor: v1,
      anchoredHost: hostA.id,
      highest: 1,
      everMarked: true,
      selfId: hostA.id,
      now: t0 + 61_000,
    });
    expect(pastOutsider).toMatchObject({ kind: 'unverified', host: true });
  });
});

describe('browser multi-device host failover integration (BrowserPeers)', () => {
  async function makeBrowserEngine(
    api: unknown,
    now: () => number,
    opts: { vfs?: VfsRoomEngine } = {},
  ) {
    const errors: string[] = [];
    const engine = new BrowserPeers(api as never, roomId, local.id, 'session-self', () => {}, m => errors.push(m)) as any;
    engine.now = now;
    engine.fenced(await claimFence(`owner:${local.id}:${roomId}`));
    await engine.load();
    if (opts.vfs) engine.setVfsEngine(opts.vfs, { manageEpochs: true, allowBootstrapEpoch1: true });
    return { engine, errors };
  }

  async function pass(engine: any, status: RoomStatus) {
    engine.lastRosterPublishAt = 0;
    await engine.update(status);
    await until(() => !engine.publishingRoster);
  }

  test('failover when original host is offline: surviving host browser publishes N+1, admits newcomer, enables relay + VFS grants immediately', async () => {
    const meDev = await localDev();
    const hostA = await makeDev();
    const newcomer = await makeDev();
    let clock = 1_750_000_000_000;

    const v1 = await buildRoster(hostA, hostA.id, 1, [
      entryOf(hostA, hostMember, { admittedAt: 100 }),
      entryOf(meDev, hostMember, { admittedAt: 200 }),
    ], { at: clock });

    let stored: SignedRoster = v1;
    const published: SignedRoster[] = [];
    const api = {
      command: async (action: string, _room: string, payload: any) => {
        if (action === 'roster-publish') {
          published.push(payload.roster);
          const check = await verifyRoster(payload.roster, { roomId, previous: stored, legacy: true });
          if (!check.ok) throw Object.assign(new Error(`Invalid roster: ${check.reason}`), { status: 400 });
          stored = payload.roster;
          return { roster: stored };
        }
        return {};
      },
    };

    const store = new MemoryVfsStore();
    const vfs = await VfsRoomEngine.open({
      store: await store.openRoom(roomId),
      roomId,
      selfMemberId: hostMember,
      selfDeviceId: meDev.id,
      selfSignPublicKey: meDev.publicKey,
      selfRole: 'human',
      selfEncPrivateKey: meDev.encPrivate,
      selfEncVersion: meDev.encVersion,
      sign: meDev.sign,
      isHost: false,
      now: () => clock,
    });
    const { engine } = await makeBrowserEngine(api, () => clock, { vfs });
    const relayEnqueued: { recipients: string[]; packet: any }[] = [];
    const fakeRelay = {
      isConnected: () => true,
      pendingPrimaryCount: 0,
      currentFileInFlightBytes: 0,
      start() {},
      stop() {},
      ackCursor() {},
      enqueuePacket(packet: unknown, opts: any) {
        relayEnqueued.push({ recipients: opts.recipients.map((r: RosterEntry) => r.id), packet });
        return crypto.randomUUID();
      },
    };
    engine.relayClient = fakeRelay;
    engine.createRelayClient = () => fakeRelay;

    const baseStatus = (extraDevices: any[] = []): RoomStatus => ({
      roomId,
      title: 'Room',
      epoch: 'e1',
      hostOnline: true,
      deviceId: meDev.id,
      memberId: hostMember,
      ownerId: hostMember,
      relayUrl: 'wss://relay.test/api/relay/v1',
      members: [
        { id: hostMember, name: 'Host', role: 'human', joinedAt: 100 },
        ...(extraDevices.length ? [{ id: guestMember, name: 'Guest', role: 'human' as const, joinedAt: 300 }] : []),
      ],
      devices: [
        // hostA is OFFLINE (no session) but supports hostFailover.
        recordOf(hostA, hostMember, { hostFailover: true }),
        recordOf(meDev, hostMember, { session: 's-me', hostFailover: true }),
        ...extraDevices,
      ],
      roster: stored,
    });

    // Adopt v1: nothing changed and v1 is fresh -> NO failover published (zero ping-pong!).
    await pass(engine, baseStatus());
    expect(published).toHaveLength(0);
    expect(engine.verifiedRoster.body.host).toBe(hostA.id);

    // Surviving host admits newcomer while hostA is offline -> immediate CAS failover to v2!
    clock += 3_000;
    await engine.vouch({
      device: { id: newcomer.id, publicKey: newcomer.publicKey },
      decided: true,
      bound: true,
      member: { memberId: guestMember, role: 'human' },
      workspace: true,
    });
    await pass(engine, baseStatus([recordOf(newcomer, guestMember, { session: 's-new', hostFailover: true })]));

    expect(published).toHaveLength(1);
    expect(stored.body.version).toBe(2);
    expect(stored.body.host).toBe(meDev.id);
    expect(stored.body.devices.some(d => d.id === newcomer.id)).toBe(true);
    expect(engine.verifiedRoster.body.version).toBe(2);
    expect(engine.verifiedRoster.body.host).toBe(meDev.id);
    expect(engine.trust.has(newcomer.id)).toBe(true);

    // VFS Epoch 1 bootstrapped immediately under the new roster host and delivered over relay!
    await until(() => vfs.keyring.activeEpoch === 1);
    expect(vfs.keyring.activeEpoch).toBe(1);
    expect(vfs.keyring.getRecord(1)?.header.body.hostDeviceId).toBe(meDev.id);
    await engine.send('welcome newcomer');
    engine.flush();
    expect(relayEnqueued.some(e => e.recipients.includes(newcomer.id))).toBe(true);

    await engine.close();
  });

  test('removing lost original host device (even legacy v2) + VFS key rotation from surviving host device', async () => {
    const meDev = await localDev();
    const hostA = await makeDev();
    const guest = await makeDev();
    let clock = 1_750_000_000_000;

    const v1 = await buildRoster(hostA, hostA.id, 1, [
      entryOf(hostA, hostMember, { admittedAt: 100 }),
      entryOf(meDev, hostMember, { admittedAt: 200 }),
      entryOf(guest, guestMember, { admittedAt: 300 }),
    ], { at: clock, historyForNewcomers: true });

    let stored: SignedRoster = v1;
    const api = {
      command: async (action: string, _room: string, payload: any) => {
        if (action === 'roster-publish') {
          const check = await verifyRoster(payload.roster, { roomId, previous: stored, legacy: true });
          if (!check.ok) throw Object.assign(new Error(`Invalid roster: ${check.reason}`), { status: 400 });
          stored = payload.roster;
          return { roster: stored };
        }
        return {};
      },
    };

    // Host A originally bootstrapped VFS Epoch 1 and granted it to meDev before being lost.
    const hostAVfs = await VfsRoomEngine.open({
      store: await new MemoryVfsStore().openRoom(roomId),
      roomId,
      selfMemberId: hostMember,
      selfDeviceId: hostA.id,
      selfSignPublicKey: hostA.publicKey,
      selfRole: 'human',
      selfEncPrivateKey: hostA.encPrivate,
      selfEncVersion: 1,
      sign: hostA.sign,
      isHost: true,
      now: () => clock,
    });
    const boot1 = await hostAVfs.bootstrapEpoch1(v1);

    const meVfs = await VfsRoomEngine.open({
      store: await new MemoryVfsStore().openRoom(roomId),
      roomId,
      selfMemberId: hostMember,
      selfDeviceId: meDev.id,
      selfSignPublicKey: meDev.publicKey,
      selfRole: 'human',
      selfEncPrivateKey: meDev.encPrivate,
      selfEncVersion: meDev.encVersion,
      sign: meDev.sign,
      isHost: false,
      now: () => clock,
    });
    for (const pkt of boot1.packets) {
      if (pkt.kind === 'vfs-key-epoch') await meVfs.acceptKeyEpoch(pkt, { roster: v1, currentHostFromVersion: 1 });
      if (pkt.kind === 'vfs-key-wrap') await meVfs.acceptKeyWrap(pkt, { roster: v1, currentHostFromVersion: 1 });
    }
    expect(meVfs.keyring.activeEpoch).toBe(1);

    const { engine } = await makeBrowserEngine(api, () => clock, { vfs: meVfs });
    // Note: lost hostA had NO hostFailover flag (legacy v2 device!), while meDev and guest have hostFailover: true.
    const beforeRemovalStatus: RoomStatus = {
      roomId,
      title: 'Room',
      epoch: 'e1',
      hostOnline: true,
      deviceId: meDev.id,
      memberId: hostMember,
      ownerId: hostMember,
      members: [
        { id: hostMember, name: 'Host', role: 'human', joinedAt: 100 },
        { id: guestMember, name: 'Guest', role: 'human', joinedAt: 300 },
      ],
      devices: [
        recordOf(hostA, hostMember, { hostFailover: false }),
        recordOf(meDev, hostMember, { session: 's-me', hostFailover: true }),
        recordOf(guest, guestMember, { session: 's-guest', hostFailover: true }),
      ],
      roster: stored,
    };

    await pass(engine, beforeRemovalStatus);
    expect(stored.body.version).toBe(1);

    // User removes the lost hostA from meDev -> immediately excluded from trust, capability gate skips removed hostA,
    // meDev publishes v2 claiming host and removing hostA, and VFS rotates to Epoch 2!
    clock += 5_000;
    await engine.noteRemoval({ deviceId: hostA.id });
    expect(engine.trust.has(hostA.id)).toBe(false);

    await pass(engine, {
      ...beforeRemovalStatus,
      devices: [
        recordOf(meDev, hostMember, { session: 's-me', hostFailover: true }),
        recordOf(guest, guestMember, { session: 's-guest', hostFailover: true }),
      ],
      formerDevices: [{ id: hostA.id, publicKey: hostA.publicKey, memberId: hostMember, role: 'human', retiredAt: clock, revoked: true }],
      roster: stored,
    });

    expect(stored.body.version).toBe(2);
    expect(stored.body.host).toBe(meDev.id);
    expect(stored.body.devices.some(d => d.id === hostA.id)).toBe(false);
    expect(stored.body.removed).toEqual([
      expect.objectContaining({ id: hostA.id, revoked: true, memberId: hostMember, person: true, cut: true }),
    ]);

    await until(() => meVfs.keyring.activeEpoch === 2);
    expect(meVfs.keyring.activeEpoch).toBe(2);
    expect(meVfs.keyring.getRecord(2)?.header.body.hostDeviceId).toBe(meDev.id);
    expect(meVfs.keyring.getRecord(2)?.header.body.revocationCutoffs?.[hostA.id]).toBeDefined();

    await engine.close();
  });

  test('capability gate: legacy v2 peer blocks failover publishing, while all-capable room engages failover automatically', async () => {
    const meDev = await localDev();
    const hostA = await makeDev();
    const legacyGuest = await makeDev();
    let clock = 1_750_000_000_000;

    const v1 = await buildRoster(hostA, hostA.id, 1, [
      entryOf(hostA, hostMember, { admittedAt: 100 }),
      entryOf(meDev, hostMember, { admittedAt: 200 }),
      entryOf(legacyGuest, guestMember, { admittedAt: 300 }),
    ], { at: clock - ROSTER_REFRESH_MS - 60_000 });

    let stored = v1;
    const published: SignedRoster[] = [];
    const api = {
      command: async (action: string, _room: string, payload: any) => {
        if (action === 'roster-publish') {
          published.push(payload.roster);
          stored = payload.roster;
          return { roster: stored };
        }
        return {};
      },
    };
    const { engine } = await makeBrowserEngine(api, () => clock);

    const statusLegacy = (guestCapable: boolean): RoomStatus => ({
      roomId,
      title: 'Room',
      epoch: 'e1',
      hostOnline: true,
      deviceId: meDev.id,
      memberId: hostMember,
      ownerId: hostMember,
      members: [
        { id: hostMember, name: 'Host', role: 'human', joinedAt: 100 },
        { id: guestMember, name: 'Guest', role: 'human', joinedAt: 300 },
      ],
      devices: [
        recordOf(hostA, hostMember, { hostFailover: true }),
        recordOf(meDev, hostMember, { session: 's-me', hostFailover: true }),
        recordOf(legacyGuest, guestMember, { session: 's-g', hostFailover: guestCapable }),
      ],
      roster: stored,
    });

    // Legacy v2 peer lacks hostFailover -> gate blocks failover even though hostA is offline and v1 is due for refresh.
    expect(roomSupportsHostFailover(statusLegacy(false), meDev.id)).toBe(false);
    await pass(engine, statusLegacy(false));
    expect(published).toHaveLength(0);
    expect(stored.body.version).toBe(1);

    // Legacy peer upgrades and advertises hostFailover: true -> failover engages automatically!
    expect(roomSupportsHostFailover(statusLegacy(true), meDev.id)).toBe(true);
    await pass(engine, statusLegacy(true));
    expect(published).toHaveLength(1);
    expect(stored.body.version).toBe(2);
    expect(stored.body.host).toBe(meDev.id);

    await engine.close();
  });

  test('online-host debounce defers while prev.host is visibly online, takes over after debounce if unresponsive, and never ping-pongs', async () => {
    const meDev = await localDev();
    const hostA = await makeDev();
    let clock = 1_750_000_000_000;

    const v1 = await buildRoster(hostA, hostA.id, 1, [
      entryOf(hostA, hostMember, { admittedAt: 100 }),
      entryOf(meDev, hostMember, { admittedAt: 200 }),
    ], { at: clock - ROSTER_REFRESH_MS - 60_000 });

    let stored = v1;
    const published: SignedRoster[] = [];
    const api = {
      command: async (action: string, _room: string, payload: any) => {
        if (action === 'roster-publish') {
          published.push(payload.roster);
          stored = payload.roster;
          return { roster: stored };
        }
        return {};
      },
    };
    const { engine } = await makeBrowserEngine(api, () => clock);

    const statusOnlineHost = (): RoomStatus => ({
      roomId,
      title: 'Room',
      epoch: 'e1',
      hostOnline: true,
      deviceId: meDev.id,
      memberId: hostMember,
      ownerId: hostMember,
      members: [{ id: hostMember, name: 'Host', role: 'human', joinedAt: 100 }],
      devices: [
        recordOf(hostA, hostMember, { session: 's-hostA', hostFailover: true }),
        recordOf(meDev, hostMember, { session: 's-me', hostFailover: true }),
      ],
      roster: stored,
    });

    // t = 0: hostA is visibly online -> secondary host defers!
    await pass(engine, statusOnlineHost());
    expect(published).toHaveLength(0);

    // t = debounce - 1s: still defers!
    clock += HOST_FAILOVER_ONLINE_DEBOUNCE_MS - 1_000;
    await pass(engine, statusOnlineHost());
    expect(published).toHaveLength(0);

    // t = debounce + 1s: hostA stayed unresponsive -> secondary host takes over via CAS!
    clock += 2_000;
    await pass(engine, statusOnlineHost());
    expect(published).toHaveLength(1);
    expect(stored.body.version).toBe(2);
    expect(stored.body.host).toBe(meDev.id);

    // Subsequent polls with nothing changed publish nothing (no ping-pong!).
    clock += 3_000;
    await pass(engine, statusOnlineHost());
    expect(published).toHaveLength(1);

    await engine.close();
  });

  test('concurrent CAS race (409 stale-roster) converges cleanly without local fork, and 5xx retries exact pendingCas across reload', async () => {
    const meDev = await localDev();
    const hostA = await makeDev();
    const hostC = await makeDev();
    const newcomer = await makeDev();
    let clock = 1_750_000_000_000;

    const v1 = await buildRoster(hostA, hostA.id, 1, [
      entryOf(hostA, hostMember, { admittedAt: 100 }),
      entryOf(meDev, hostMember, { admittedAt: 200 }),
      entryOf(hostC, hostMember, { admittedAt: 250 }),
    ], { at: clock - ROSTER_REFRESH_MS - 60_000 });

    // First test 409 stale-roster: hostC wins v2 concurrently while meDev tries to publish v2.
    const v2ByC = await buildRoster(hostC, hostC.id, 2, v1.body.devices, { prev: v1, at: clock });
    let stored: SignedRoster = v1;
    let mode: 'stale-409' | '503' | 'take' = 'stale-409';
    const attempted: SignedRoster[] = [];

    const api = {
      command: async (action: string, _room: string, payload: any) => {
        if (action === 'roster-publish') {
          attempted.push(payload.roster);
          if (mode === 'stale-409') {
            stored = v2ByC;
            throw Object.assign(new Error('A newer roster was already published. Refresh and try again.'), {
              status: 409,
              code: 'stale-roster',
            });
          }
          if (mode === '503') {
            throw Object.assign(new Error('Service unavailable'), { status: 503 });
          }
          const check = await verifyRoster(payload.roster, { roomId, previous: stored, legacy: true });
          if (!check.ok) throw Object.assign(new Error(`Invalid roster: ${check.reason}`), { status: 400 });
          stored = payload.roster;
          return { roster: stored };
        }
        return {};
      },
    };

    const { engine } = await makeBrowserEngine(api, () => clock);
    const makeStatus = (extra: any[] = []): RoomStatus => ({
      roomId,
      title: 'Room',
      epoch: 'e1',
      hostOnline: true,
      deviceId: meDev.id,
      memberId: hostMember,
      ownerId: hostMember,
      members: [
        { id: hostMember, name: 'Host', role: 'human', joinedAt: 100 },
        ...(extra.length ? [{ id: guestMember, name: 'Guest', role: 'human' as const, joinedAt: 300 }] : []),
      ],
      devices: [
        recordOf(hostA, hostMember, { hostFailover: true }),
        recordOf(meDev, hostMember, { session: 's-me', hostFailover: true }),
        recordOf(hostC, hostMember, { hostFailover: true }),
        ...extra,
      ],
      roster: stored,
    });

    // meDev tries to publish v2 -> gets 409 stale-roster. Because CAS-first did NOT adopt v2_me, anchor stays v1!
    await pass(engine, makeStatus());
    expect(attempted).toHaveLength(1);
    expect(attempted[0]!.body.version).toBe(2);
    expect(engine.verifiedRoster.body.version).toBe(1);
    expect(engine.rosterFork).toBeUndefined();

    // Next status delivers hostC's winning v2 -> meDev adopts v2 cleanly, clears pendingCas, does NOT publish v3!
    mode = 'take';
    clock += 3_000;
    await pass(engine, makeStatus());
    expect(engine.verifiedRoster.signature).toBe(v2ByC.signature);
    expect(engine.verifiedRoster.body.host).toBe(hostC.id);
    expect(engine.pendingCas).toBeUndefined();
    expect(attempted).toHaveLength(1);

    // Now meDev has a pending admission while hostC is offline, AND coordinator transiently returns 503!
    mode = '503';
    clock += 3_000;
    await engine.vouch({
      device: { id: newcomer.id, publicKey: newcomer.publicKey },
      decided: true,
      bound: true,
      member: { memberId: guestMember, role: 'human' },
    });
    const withNewcomer = makeStatus([recordOf(newcomer, guestMember, { session: 's-n', hostFailover: true })]);
    await pass(engine, withNewcomer);
    expect(attempted).toHaveLength(2);
    const v3Sig = attempted[1]!.signature;
    expect(attempted[1]!.body.version).toBe(3);
    expect(engine.verifiedRoster.body.version).toBe(2);

    // Reload browser before delivery succeeds -> must retry the EXACT SAME v3 signature (never sign a conflicting v3)!
    await engine.close();
    const reloaded = await makeBrowserEngine(api, () => clock);
    clock += 5_000;
    await pass(reloaded.engine, withNewcomer);
    expect(attempted).toHaveLength(3);
    expect(attempted[2]!.signature).toBe(v3Sig);

    // Coordinator recovers -> exact v3 commits and is adopted cleanly!
    mode = 'take';
    clock += 5_000;
    await pass(reloaded.engine, withNewcomer);
    expect(attempted).toHaveLength(4);
    expect(attempted[3]!.signature).toBe(v3Sig);
    expect(stored.signature).toBe(v3Sig);
    expect(reloaded.engine.verifiedRoster.signature).toBe(v3Sig);
    expect(reloaded.engine.pendingCas).toBeUndefined();
    expect(reloaded.engine.trust.has(newcomer.id)).toBe(true);

    await reloaded.engine.close();
  });

  test('prev.host holds and refuses to send or sign when it hears a proven failover claim from a co-host while the service withholds v2, and failover companion holds on removalsUnreadable', async () => {
    const meDev = await localDev();
    const hostB = await makeDev();
    const guest = await makeDev();
    let clock = 1_750_000_000_000;

    // meDev is the current host (v1.body.host === meDev.id); hostB is its non-delegated co-host; guest is an admitted peer.
    const v1 = await buildRoster(meDev, meDev.id, 1, [
      entryOf(meDev, hostMember, { admittedAt: 100 }),
      entryOf(hostB, hostMember, { admittedAt: 200 }),
      entryOf(guest, guestMember, { admittedAt: 300 }),
    ], { at: clock });

    // hostB fails over to v2 removing guest; the coordinator maliciously withholds v2 (serves v1 and empty roster-chain).
    const v2ByB = await buildRoster(hostB, hostB.id, 2, [
      entryOf(meDev, hostMember, { admittedAt: 100 }),
      entryOf(hostB, hostMember, { admittedAt: 200 }),
    ], {
      prev: v1,
      at: clock + 2_000,
      removed: [{ id: guest.id, at: clock + 2_000, revoked: true, memberId: guestMember, person: true }],
    });
    const v2Hash = await hashRosterBody(v2ByB.body);

    let served: SignedRoster = v1;
    let serveChain = false;
    const published: SignedRoster[] = [];
    const api = {
      command: async (action: string, _room: string, payload: any) => {
        if (action === 'roster-publish') {
          published.push(payload.roster);
          return { roster: payload.roster };
        }
        if (action === 'status') return makeStatus();
        if (action === 'roster-chain') {
          return { steps: serveChain ? [{ full: v2ByB }] : [], head: served, oldest: 1 };
        }
        return {};
      },
    };
    const makeStatus = (): RoomStatus => ({
      roomId,
      title: 'Hold Test',
      epoch: 'e1',
      hostOnline: true,
      deviceId: meDev.id,
      memberId: hostMember,
      ownerId: hostMember,
      relayUrl: 'wss://relay.test/api/relay/v1',
      members: [
        { id: hostMember, name: 'Host', role: 'human', joinedAt: 100 },
        { id: guestMember, name: 'Guest', role: 'human', joinedAt: 300 },
      ],
      devices: [
        recordOf(meDev, hostMember, { session: 's-me', hostFailover: true }),
        recordOf(hostB, hostMember, { session: 's-b', hostFailover: true }),
        recordOf(guest, guestMember, { session: 's-g', hostFailover: true }),
      ],
      roster: served,
    });

    const { engine } = await makeBrowserEngine(api, () => clock);
    const relayEnqueued: { recipients: string[] }[] = [];
    const fakeRelay = {
      isConnected: () => true,
      pendingPrimaryCount: 0,
      currentFileInFlightBytes: 0,
      start() {},
      stop() {},
      ackCursor() {},
      enqueuePacket(_packet: unknown, opts: any) {
        relayEnqueued.push({ recipients: opts.recipients.map((r: RosterEntry) => r.id) });
        return crypto.randomUUID();
      },
    };
    engine.relayClient = fakeRelay;
    engine.createRelayClient = () => fakeRelay;

    await pass(engine, makeStatus());
    expect(engine.verifiedRoster.body.host).toBe(meDev.id);
    expect(engine.rosterHeld()).toBe(false);
    relayEnqueued.length = 0;

    // meDev hears hostB's proven claim for v2 while coordinator withholds v2!
    await engine.noteClaim(hostB.id, { v: 2, h: v2Hash, s: v2ByB.head! });
    await until(() => !!engine.rosterBehind);
    expect(engine.rosterHeld()).toBe(true);
    expect(engine.authorHeld()).toBe(true);
    await expect(engine.send('must not reach removed guest')).rejects.toMatchObject({ code: 'room-held' });
    engine.flush();
    expect(relayEnqueued).toHaveLength(0);

    // Even when v1 becomes due for renewal, held prev.host MUST NOT sign a conflicting v2!
    clock += ROSTER_REFRESH_MS + 10_000;
    await pass(engine, makeStatus());
    expect(published).toHaveLength(0);

    // Once coordinator stops withholding and serves v2, prev.host catches up cleanly and clears the hold.
    served = v2ByB;
    serveChain = true;
    clock += 5_000;
    await pass(engine, makeStatus());
    expect(engine.verifiedRoster.signature).toBe(v2ByB.signature);
    expect(engine.rosterHeld()).toBe(false);
    expect(engine.trust.has(guest.id)).toBe(false);
    await engine.close();

    // Failover-eligible companion host browser (`meDev !== v2.body.host`) MUST ALSO hold when localRemovals is unreadable!
    const companionV1 = await buildRoster(hostB, hostB.id, 1, [
      entryOf(hostB, hostMember, { admittedAt: 100 }),
      entryOf(meDev, hostMember, { admittedAt: 200 }),
    ], { at: clock });
    const compStatus: RoomStatus = {
      roomId,
      title: 'Companion Removals Hold',
      epoch: 'e1',
      hostOnline: true,
      deviceId: meDev.id,
      memberId: hostMember,
      ownerId: hostMember,
      members: [{ id: hostMember, name: 'Host', role: 'human', joinedAt: 100 }],
      devices: [
        recordOf(hostB, hostMember, { hostFailover: true }),
        recordOf(meDev, hostMember, { session: 's-me', hostFailover: true }),
      ],
      roster: companionV1,
    };
    fakeStorage.records.clear();
    fakeStorage.records.set(`roster-removals:${meDev.id}:${roomId}`, 'corrupt-not-an-array');
    const comp = await makeBrowserEngine({ command: async () => ({}) }, () => clock);
    await pass(comp.engine, compStatus);
    expect(comp.engine.removalsUnreadable).toBe(true);
    expect(comp.engine.rosterHeld()).toBe(true);
    await comp.engine.close();
  });

  test('publishHostTransfer refuses against pendingCas and uses CAS-first in multi-device failover rooms (no local fork on 409)', async () => {
    const meDev = await localDev();
    const hostB = await makeDev();
    const guest = await makeDev();
    let clock = 1_750_000_000_000;

    const v1 = await buildRoster(meDev, meDev.id, 1, [
      entryOf(meDev, hostMember, { admittedAt: 100 }),
      entryOf(hostB, hostMember, { admittedAt: 200 }),
      entryOf(guest, guestMember, { admittedAt: 300 }),
    ], { at: clock });
    const v2ByB = await buildRoster(hostB, hostB.id, 2, [
      entryOf(meDev, hostMember, { admittedAt: 100 }),
      entryOf(hostB, hostMember, { admittedAt: 200 }),
      entryOf(guest, guestMember, { admittedAt: 300 }),
    ], { prev: v1, at: clock + 1_000 });

    let stored: SignedRoster = v1;
    let publishMode: '503' | '409' | 'ok' = '503';
    const attempts: SignedRoster[] = [];
    const api = {
      command: async (action: string, _room: string, payload: any) => {
        if (action === 'roster-publish') {
          attempts.push(payload.roster);
          if (publishMode === '503') throw Object.assign(new Error('transient 503'), { status: 503 });
          if (publishMode === '409') {
            stored = v2ByB;
            throw Object.assign(new Error('A newer roster was already published. Refresh and try again.'), { status: 409, code: 'stale-roster' });
          }
          stored = payload.roster;
          return { roster: stored };
        }
        return {};
      },
    };
    const makeStatus = (): RoomStatus => ({
      roomId,
      title: 'Transfer CAS',
      epoch: 'e1',
      hostOnline: true,
      deviceId: meDev.id,
      memberId: hostMember,
      ownerId: hostMember,
      members: [
        { id: hostMember, name: 'Host', role: 'human', joinedAt: 100 },
        { id: guestMember, name: 'Guest', role: 'human', joinedAt: 300 },
      ],
      devices: [
        recordOf(meDev, hostMember, { session: 's-me', hostFailover: true }),
        recordOf(hostB, hostMember, { session: 's-b', hostFailover: true }),
        recordOf(guest, guestMember, { session: 's-g', hostFailover: true }),
      ],
      roster: stored,
    });

    const { engine } = await makeBrowserEngine(api, () => clock);
    await pass(engine, makeStatus());

    // 1. Create an undelivered pendingCas at v2 via a transient 503 refresh.
    clock += ROSTER_REFRESH_MS + 10_000;
    await pass(engine, makeStatus());
    expect(engine.pendingCas?.body.version).toBe(2);
    expect(attempts).toHaveLength(1);

    // Calling publishHostTransfer while pendingCas exists MUST refuse (no self-equivocation!).
    await expect(engine.publishHostTransfer(guest.id)).rejects.toMatchObject({ code: 'host-transfer-unsent' });
    expect(attempts).toHaveLength(1);

    // Deliver the pendingCas refresh so v2 commits cleanly, then reset to a clean v1-style base with meDev hosting.
    publishMode = 'ok';
    clock += 3_000;
    await pass(engine, makeStatus());
    expect(engine.pendingCas).toBeUndefined();
    expect(engine.verifiedRoster.body.version).toBe(2);

    // 2. Concurrent multi-device CAS race on publishHostTransfer: coordinator returns 409 stale-roster because hostB won v3!
    const v3ByB = await buildRoster(hostB, hostB.id, 3, [
      entryOf(meDev, hostMember, { admittedAt: 100 }),
      entryOf(hostB, hostMember, { admittedAt: 200 }),
      entryOf(guest, guestMember, { admittedAt: 300 }),
    ], { prev: stored, at: clock + 2_000 });
    publishMode = '409';
    const prevApi = api.command;
    api.command = async (action: string, room: string, payload: any) => {
      if ((action === 'transfer-host' || action === 'roster-publish') && publishMode === '409') {
        expect(action).toBe('transfer-host');
        expect(payload.memberId).toBe(guestMember);
        expect(payload.expectedPrevVersion).toBe(2);
        expect(payload.roster?.body?.tv).toBe(1);
        attempts.push(payload.roster);
        stored = v3ByB;
        throw Object.assign(new Error('A newer roster was already published. Refresh and try again.'), { status: 409, code: 'stale-roster' });
      }
      return prevApi(action, room, payload);
    };

    await expect(engine.publishHostTransfer(guest.id)).rejects.toMatchObject({ code: 'host-transfer-unsent' });
    // MUST NOT have adopted the lost transfer locally (zero local fork)!
    expect(engine.verifiedRoster.body.version).toBe(2);
    expect(engine.verifiedRoster.body.host).toBe(meDev.id);
    expect(engine.rosterFork).toBeUndefined();

    // Next status brings hostB's winning v3 -> meDev adopts v3 cleanly and clears pendingCas without forking!
    clock += 3_000;
    await pass(engine, makeStatus());
    expect(engine.verifiedRoster.signature).toBe(v3ByB.signature);
    expect(engine.verifiedRoster.body.host).toBe(hostB.id);
    expect(engine.pendingCas).toBeUndefined();
    expect(engine.rosterFork).toBeUndefined();
    await engine.close();
  });

  test('publishOwnKey retries advertising hostFailover after a transient profile error and stops looping once accepted by a legacy server', async () => {
    const meDev = await localDev();
    let clock = 1_750_000_000_000;
    let failFirstProfile = true;
    let profileCalls = 0;

    const api = {
      command: async (action: string, _room: string, payload: any) => {
        if (action === 'profile') {
          profileCalls++;
          expect(payload.hostFailover).toBe(true);
          if (failFirstProfile) {
            failFirstProfile = false;
            throw Object.assign(new Error('transient 502'), { status: 502 });
          }
          return {};
        }
        return {};
      },
    };
    // Simulate a legacy v2 coordinator that keeps enc+cap but drops hostFailover from status.devices.
    const legacyStatus = (): RoomStatus => ({
      roomId,
      title: 'Legacy Profile Retry',
      epoch: 'e1',
      hostOnline: true,
      deviceId: meDev.id,
      memberId: hostMember,
      ownerId: hostMember,
      relayUrl: 'wss://relay.test/api/relay/v1',
      members: [{ id: hostMember, name: 'Host', role: 'human', joinedAt: 100 }],
      devices: [recordOf(meDev, hostMember, { session: 's-me', hostFailover: false })],
    });

    const { engine } = await makeBrowserEngine(api, () => clock);

    // 1st attempt throws transient 502 -> hostFailoverAskedFor MUST remain unset so it retries!
    await engine.update(legacyStatus());
    await until(() => !engine.publishingEnc);
    expect(profileCalls).toBe(1);
    expect(engine.hostFailoverAskedFor).toBeUndefined();

    // 2nd attempt after throttle window retries and succeeds -> sets hostFailoverAskedFor!
    clock += 61_000;
    await engine.update(legacyStatus());
    await until(() => !engine.publishingEnc);
    expect(profileCalls).toBe(2);
    expect(engine.hostFailoverAskedFor).toBe(`${meDev.enc}|${meDev.encVersion}`);

    // 3rd poll against the same legacy server (hostFailover still absent) MUST NOT loop profile calls!
    clock += 120_000;
    await engine.update(legacyStatus());
    await until(() => !engine.publishingEnc);
    expect(profileCalls).toBe(2);

    await engine.close();
  });
});
