// Issue #422: bounds on document key turns (VfsKeyTurnPacer), signed `removed` list growth (pruneRemovedEntries,
// MAX_ROSTER_REMOVED, verifyRoster, nextHostRoster), and per-member device certifications (MemberCertLimiter,
// certifyAdmitted, acceptDelegations).
import { describe, expect, test } from 'bun:test';
import { base64, deviceId, encode, keyRotationDue, type RoomStatus } from './protocol';
import {
  DEVICE_CAPABILITY_LEVEL,
  MAX_ROSTER_REMOVED,
  exportRawPublicKey,
  generateEncKeyPair,
  hashRosterBody,
  signEncBinding,
  signRoster,
  type RemovedRosterEntry,
  type RosterBody,
  type RosterEntry,
  type SignFn,
  type SignedRoster,
} from './relay-crypto';
import { signDelegatedEntry, signDeviceCapability, verifyRoster } from './roster-crypto';
import { acceptDelegations } from './roster-check';
import { certifyAdmitted, nextHostRoster } from './roster-publish';
import { TrustedDevices } from './roster-trust';
import {
  MEMBER_CERT_MAX_PER_WINDOW,
  MEMBER_CERT_WINDOW_MS,
  MemberCertLimiter,
  pruneRemovedEntries,
} from './roster-bounds';
import {
  VFS_KEY_TURN_MAX_PER_WINDOW,
  VFS_KEY_TURN_MIN_INTERVAL_MS,
  VFS_KEY_TURN_WINDOW_MS,
  VfsKeyTurnPacer,
} from './vfs/pacing';
import { VfsRoomEngine } from './vfs/engine';
import { MemoryVfsStore } from './vfs/store';
import type { Vouch } from './peers';

const ROOM = '42200000-0000-4000-8000-000000000422';
const hexId = (n: number) => n.toString(16).padStart(64, '0');
const sealKey = (seed: number) => {
  const k = new Uint8Array(new ArrayBuffer(32));
  for (let i = 0; i < 32; i++) k[i] = (seed * 31 + i * 13 + 7) & 0xff;
  return k;
};

type Peer = {
  id: string;
  memberId: string;
  role: 'human' | 'agent';
  operatorId?: string;
  signPub: string;
  enc: CryptoKeyPair;
  encPub: string;
  sign: SignFn;
  seed: number;
};

async function makePeer(memberId: string, seed: number, role: 'human' | 'agent' = 'human', operatorId?: string): Promise<Peer> {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']) as CryptoKeyPair;
  const signPub = base64(await crypto.subtle.exportKey('raw', keys.publicKey));
  const enc = await generateEncKeyPair(false);
  const sign: SignFn = async v => base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, encode(v)));
  return {
    id: await deviceId(signPub),
    memberId,
    role,
    ...(operatorId ? { operatorId } : {}),
    signPub,
    enc,
    encPub: await exportRawPublicKey(enc.publicKey),
    sign,
    seed,
  };
}

async function rosterEntryOf(p: Peer, at = 1_760_000_000_000): Promise<RosterEntry> {
  const encSig = await signEncBinding(p.sign, { room: ROOM, deviceId: p.id, enc: p.encPub, encVersion: 1 });
  const cap = await signDeviceCapability(p.sign, { room: ROOM, deviceId: p.id, enc: p.encPub, encVersion: 1, at, level: DEVICE_CAPABILITY_LEVEL });
  return {
    id: p.id,
    sign: p.signPub,
    enc: p.encPub,
    encVersion: 1,
    encSig,
    memberId: p.memberId,
    role: p.role,
    ...(p.operatorId ? { operatorId: p.operatorId } : {}),
    cap,
  };
}

async function makeRoster(
  version: number,
  prev: SignedRoster | undefined,
  host: Peer,
  peers: Peer[],
  removed: RemovedRosterEntry[] = [],
): Promise<SignedRoster> {
  const devices = (await Promise.all(peers.map(p => rosterEntryOf(p)))).sort((a, b) => a.id.localeCompare(b.id));
  const body: RosterBody = {
    v: 1,
    room: ROOM,
    version,
    prev: prev ? await hashRosterBody(prev.body) : '',
    at: 1_760_000_000_000 + version * 1000,
    host: host.id,
    devices,
    removed: [...removed].sort((a, b) => a.id.localeCompare(b.id)),
  };
  return signRoster(body, host.sign);
}

describe('VfsKeyTurnPacer (#422: per-room key turn rate limiting)', () => {
  test('first turn runs immediately; subsequent turns inside minIntervalMs wait and fold removals', () => {
    let clock = 1_760_000_000_000;
    const pacer = new VfsKeyTurnPacer({
      minIntervalMs: VFS_KEY_TURN_MIN_INTERVAL_MS,
      maxTurnsPerWindow: VFS_KEY_TURN_MAX_PER_WINDOW,
      windowMs: VFS_KEY_TURN_WINDOW_MS,
      now: () => clock,
    });

    expect(pacer.canTurn()).toBe(true);
    expect(pacer.nextTurnInMs()).toBe(0);

    // First turn completes at t=0.
    pacer.recordTurn();
    expect(pacer.canTurn()).toBe(false);
    expect(pacer.nextTurnInMs()).toBe(VFS_KEY_TURN_MIN_INTERVAL_MS);

    // Mid-window: still blocked with exact remaining wait.
    clock += 10_000;
    expect(pacer.canTurn()).toBe(false);
    expect(pacer.nextTurnInMs()).toBe(VFS_KEY_TURN_MIN_INTERVAL_MS - 10_000);

    // At exactly minIntervalMs: ready again.
    clock += VFS_KEY_TURN_MIN_INTERVAL_MS - 10_000;
    expect(pacer.canTurn()).toBe(true);
    expect(pacer.nextTurnInMs()).toBe(0);
  });

  test('sliding window caps sustained churn at maxTurnsPerWindow until oldest turn expires', () => {
    let clock = 1_000_000;
    const pacer = new VfsKeyTurnPacer({
      minIntervalMs: 10_000,
      maxTurnsPerWindow: 3,
      windowMs: 60_000,
      now: () => clock,
    });

    // 3 turns spaced by 10s: t = 1_000_000, 1_010_000, 1_020_000.
    for (let i = 0; i < 3; i++) {
      expect(pacer.canTurn()).toBe(true);
      pacer.recordTurn();
      if (i < 2) clock += 10_000;
    }

    // Even after minIntervalMs (t = 1_030_000), window cap holds until t = 1_060_000 (oldest + 60_000).
    clock += 10_000;
    expect(pacer.canTurn()).toBe(false);
    expect(pacer.nextTurnInMs()).toBe(30_000);
    expect(pacer.stats()).toEqual({ turnsInWindow: 3, maxTurnsPerWindow: 3, nextTurnInMs: 30_000 });

    clock += 30_000;
    expect(pacer.canTurn()).toBe(true);
    expect(pacer.nextTurnInMs()).toBe(0);
  });

  test('seed restores turn history across reloads without losing cooldown', () => {
    const now = 2_000_000;
    const pacer = new VfsKeyTurnPacer({ minIntervalMs: 30_000, maxTurnsPerWindow: 2, windowMs: 120_000, now: () => now });
    pacer.seed([now - 50_000, now - 10_000], now);
    expect(pacer.canTurn(now)).toBe(false);
    // Both minInterval (20s) and window (70s) apply; window wait dominates.
    expect(pacer.nextTurnInMs(now)).toBe(70_000);
  });

  test('VfsRoomEngine integration: removals arriving inside the window fold into one turn with cutoffs for all', async () => {
    const [H, M, D1, D2, D3] = await Promise.all([
      makePeer('aaaa0000-0000-4000-8000-000000000001', 1),
      makePeer('bbbb0000-0000-4000-8000-000000000002', 2),
      makePeer('cccc0000-0000-4000-8000-000000000003', 3),
      makePeer('dddd0000-0000-4000-8000-000000000004', 4),
      makePeer('eeee0000-0000-4000-8000-000000000005', 5),
    ]);
    let clock = 1_760_000_000_000;
    const store = await new MemoryVfsStore().openRoom(ROOM);
    const engine = await VfsRoomEngine.open({
      roomId: ROOM,
      store,
      selfMemberId: H.memberId,
      selfDeviceId: H.id,
      selfRole: 'human',
      selfEncPrivateKey: H.enc.privateKey,
      selfEncVersion: 1,
      sign: H.sign,
      deviceSealKey: sealKey(1),
      isHost: true,
      now: () => clock,
    });
    const pacer = new VfsKeyTurnPacer({ minIntervalMs: 30_000, now: () => clock });
    const r1 = await makeRoster(1, undefined, H, [H, M, D1, D2, D3]);
    await engine.bootstrapEpoch1(r1);

    const tryPacedRotate = async (roster: SignedRoster) => {
      const due = keyRotationDue(roster.body.removed, undefined, engine.keyring);
      if (!due.revoked.length && !due.retired.length) return undefined;
      if (!pacer.canTurn()) return undefined;
      const rot = await engine.rotateEpoch(roster, due.retired.length ? { retiredIds: due.retired } : undefined);
      pacer.recordTurn();
      return rot;
    };

    // Removal 1 at t=0: turns immediately to epoch 2.
    const r2 = await makeRoster(2, r1, H, [H, M, D2, D3], [{ id: D1.id, at: clock, revoked: true, cut: true }]);
    const rot1 = await tryPacedRotate(r2);
    expect(rot1?.epoch).toBe(2);

    // Removals 2 and 3 arrive inside the 30s window: deferred, no extra turns minted.
    clock += 5_000;
    const r3 = await makeRoster(3, r2, H, [H, M, D3], [...r2.body.removed, { id: D2.id, at: clock, revoked: true, cut: true }]);
    expect(await tryPacedRotate(r3)).toBeUndefined();
    expect(engine.keyring.activeEpoch).toBe(2);

    clock += 10_000;
    const r4 = await makeRoster(4, r3, H, [H, M], [...r3.body.removed, { id: D3.id, at: clock, revoked: false, cut: true }]);
    expect(await tryPacedRotate(r4)).toBeUndefined();
    expect(engine.keyring.activeEpoch).toBe(2);

    // Window elapses: one single turn (epoch 3) folds both D2 and D3 and signs cutoffs for both.
    clock += 15_000;
    const rot2 = await tryPacedRotate(r4);
    expect(rot2?.epoch).toBe(3);
    expect(rot2!.record.header.body.revocationCutoffs?.[D2.id]).toBeDefined();
    expect(rot2!.record.header.body.revocationCutoffs?.[D3.id]).toBeDefined();
    expect(keyRotationDue(r4.body.removed, undefined, engine.keyring)).toEqual({ revoked: [], retired: [] });
  });
});

describe('pruneRemovedEntries & MAX_ROSTER_REMOVED (#422: bounded removal list)', () => {
  test('verifyRoster accepts up to MAX_ROSTER_REMOVED entries and rejects MAX_ROSTER_REMOVED + 1', async () => {
    const host = await makePeer('aaaa0000-0000-4000-8000-000000000001', 10);
    const atCap: RemovedRosterEntry[] = Array.from({ length: MAX_ROSTER_REMOVED }, (_, i) => ({
      id: hexId(i + 1),
      at: 1_760_000_000_000 + i,
      revoked: i % 2 === 0,
      cut: true as const,
    }));
    const okRoster = await makeRoster(1, undefined, host, [host], atCap);
    expect((await verifyRoster(okRoster, { roomId: ROOM })).ok).toBe(true);

    const overCap = [...atCap, { id: hexId(MAX_ROSTER_REMOVED + 1), at: 1_760_000_999_999, revoked: true, cut: true as const }];
    const badRoster = await makeRoster(1, undefined, host, [host], overCap);
    const res = await verifyRoster(badRoster, { roomId: ROOM });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain('exceeds maximum');
  });

  test('pruneRemovedEntries preserves priority: unturned > pinned > un-installed > revoked/cutoff > retired, newest first', () => {
    const unturned: RemovedRosterEntry = { id: hexId(1), at: 100, revoked: false, cut: true };
    const pinned: RemovedRosterEntry = { id: hexId(2), at: 200, revoked: false, cut: true };
    const uninstalled: RemovedRosterEntry = { id: hexId(3), at: 300, revoked: false, cut: true };
    const revokedWithCutoff: RemovedRosterEntry = { id: hexId(4), at: 400, revoked: true, cut: true };
    const retiredNewer: RemovedRosterEntry = { id: hexId(5), at: 500, revoked: false, cut: true };
    const retiredOlder: RemovedRosterEntry = { id: hexId(6), at: 450, revoked: false, cut: true };

    const all = [unturned, pinned, uninstalled, revokedWithCutoff, retiredNewer, retiredOlder];

    // Under cap: nothing pruned.
    const untouched = pruneRemovedEntries(all, { maxRemoved: 6 });
    expect(untouched.pruned).toEqual([]);
    expect(untouched.kept).toHaveLength(6);

    // Cap = 4: unturned, pinned, uninstalled, revokedWithCutoff survive; both settled retired entries are pruned.
    const r4 = pruneRemovedEntries(all, {
      maxRemoved: 4,
      isTurned: e => e.id !== unturned.id,
      pinnedIds: new Set([pinned.id]),
      allHoldersInstalled: e => e.id !== uninstalled.id,
      hasCutoff: id => id === revokedWithCutoff.id,
    });
    expect(r4.kept.map(e => e.id)).toEqual([unturned.id, pinned.id, uninstalled.id, revokedWithCutoff.id].sort());
    expect(r4.pruned.map(e => e.id)).toEqual([retiredNewer.id, retiredOlder.id].sort());

    // Cap = 5: retiredNewer survives over retiredOlder.
    const r5 = pruneRemovedEntries(all, {
      maxRemoved: 5,
      isTurned: e => e.id !== unturned.id,
      pinnedIds: new Set([pinned.id]),
      allHoldersInstalled: e => e.id !== uninstalled.id,
      hasCutoff: id => id === revokedWithCutoff.id,
    });
    expect(r5.kept.map(e => e.id)).toContain(retiredNewer.id);
    expect(r5.pruned.map(e => e.id)).toEqual([retiredOlder.id]);
  });

  test('nextHostRoster prunes removed entries to maxRemoved and does not re-add pruned formerDevices on the next roster', async () => {
    const host = await makePeer('aaaa0000-0000-4000-8000-000000000001', 20);
    const oldRemoved: RemovedRosterEntry[] = [
      { id: hexId(101), at: 1_760_000_001_000, revoked: false, cut: true },
      { id: hexId(102), at: 1_760_000_002_000, revoked: false, cut: true },
      { id: hexId(103), at: 1_760_000_003_000, revoked: true, cut: true },
    ];
    const r1 = await makeRoster(1, undefined, host, [host], oldRemoved);
    const hostEntry = r1.body.devices[0]!;
    const prunedRemoved = new Set<string>();
    const trustedBefore = new Set<string>([host.id, hexId(101), hexId(102), hexId(103)]);

    const status: RoomStatus = {
      roomId: ROOM,
      title: 'Test',
      epoch: '1',
      hostOnline: true,
      memberId: host.memberId,
      ownerId: host.memberId,
      deviceId: host.id,
      members: [{ id: host.memberId, name: 'Host', role: 'human', joinedAt: 1_760_000_000_000 }],
      devices: [{
        id: host.id,
        memberId: host.memberId,
        label: 'Host',
        admittedAt: 1_760_000_000_000,
        publicKey: host.signPub,
        enc: hostEntry.enc,
        encVersion: hostEntry.encVersion,
        encSig: hostEntry.encSig,
        cap: hostEntry.cap,
      }],
      formerDevices: oldRemoved.map(r => ({
        id: r.id,
        memberId: 'old-member',
        publicKey: host.signPub,
        retiredAt: r.at,
        ...(r.revoked ? { revoked: true as const } : {}),
      })),
    };

    const trust = new TrustedDevices(r1, []);
    const encBindingCache = new Map<string, boolean>();
    const stats = { encVerify: 0, canonicalCompare: 0 };

    // Cap to 2: oldest settled retired entry (hexId(101)) is pruned; hexId(102) & hexId(103) stay.
    const first = await nextHostRoster({
      roomId: ROOM,
      deviceId: host.id,
      now: 1_760_000_010_000,
      status,
      current: r1,
      refreshMs: 60_000,
      lastCheck: undefined,
      trust: () => trust,
      vouches: () => [],
      vouchHolds: () => false,
      savePinnedVouches: async () => {},
      trustedBefore,
      encBindingCache,
      stats,
      ownCapability: async () => hostEntry.cap!,
      maxRemoved: 2,
      isRemovedTurned: () => true,
      allHoldersInstalledRemoval: () => true,
      prunedRemoved,
      signFn: host.sign,
    });
    expect(first.roster).toBeDefined();
    expect(first.roster!.body.removed.map(r => r.id)).toEqual([hexId(102), hexId(103)]);
    expect(prunedRemoved.has(hexId(101))).toBe(true);

    // Next pass with the same status (formerDevices still lists hexId(101), trustedBefore still has it):
    // hexId(101) MUST NOT be re-added and no new roster is needed.
    const second = await nextHostRoster({
      roomId: ROOM,
      deviceId: host.id,
      now: 1_760_000_011_000,
      status,
      current: first.roster!,
      refreshMs: 60_000,
      lastCheck: undefined,
      trust: () => new TrustedDevices(first.roster!, []),
      vouches: () => [],
      vouchHolds: () => false,
      savePinnedVouches: async () => {},
      trustedBefore,
      encBindingCache,
      stats,
      ownCapability: async () => hostEntry.cap!,
      maxRemoved: 2,
      isRemovedTurned: () => true,
      allHoldersInstalledRemoval: () => true,
      prunedRemoved,
      signFn: host.sign,
    });
    expect(second.roster).toBeUndefined();
  });
});

describe('MemberCertLimiter, certifyAdmitted & acceptDelegations (#422: per-member certification limit)', () => {
  test('MemberCertLimiter bounds distinct devices per member per window without double-counting re-polls', () => {
    let clock = 1_000_000;
    const limiter = new MemberCertLimiter({ maxPerWindow: 2, windowMs: 60_000, now: () => clock });

    expect(limiter.maxPerWindow).toBe(2);
    expect(limiter.windowMs).toBe(60_000);
    expect(MEMBER_CERT_MAX_PER_WINDOW).toBeGreaterThan(0);
    expect(MEMBER_CERT_WINDOW_MS).toBeGreaterThan(0);

    expect(limiter.record('m1', 'd1')).toBe(true);
    expect(limiter.record('m1', 'd1')).toBe(true); // same device re-checked: no extra slot used
    expect(limiter.count('m1')).toBe(1);

    clock += 10_000;
    expect(limiter.record('m1', 'd2')).toBe(true);
    expect(limiter.count('m1')).toBe(2);
    expect(limiter.remaining('m1')).toBe(0);

    // Third distinct device for m1 is blocked; already-recorded d1/d2 remain allowed; m2 is independent.
    expect(limiter.allow('m1', 'd3')).toBe(false);
    expect(limiter.record('m1', 'd3')).toBe(false);
    expect(limiter.allow('m1', 'd1')).toBe(true);
    expect(limiter.record('m2', 'd3')).toBe(true);
    expect(limiter.nextAvailableMs('m1')).toBe(50_000);

    // After d1 expires from the window, m1 can certify d3.
    clock += 50_000;
    expect(limiter.allow('m1', 'd3')).toBe(true);
    expect(limiter.record('m1', 'd3')).toBe(true);
  });

  test('acceptDelegations enforces per-member certification limit for non-host certifiers (sequential churn & batch) while exempting host', async () => {
    const host = await makePeer('host-member', 30);
    const member = await makePeer('guest-member', 31);
    const r1 = await makeRoster(1, undefined, host, [host, member]);
    const base = { version: r1.body.version, hash: await hashRosterBody(r1.body) };

    const makeCert = async (certifier: Peer, target: Peer) => {
      const e = await rosterEntryOf(target);
      const { cap: _cap, ...withoutCap } = e;
      const cert = await signDelegatedEntry(certifier.sign, ROOM, withoutCap, certifier.id, base);
      return { entry: { ...withoutCap, cert }, dev: { id: target.id, publicKey: target.signPub, memberId: target.memberId, cap: e.cap } };
    };

    const g1 = await makePeer(member.memberId, 41);
    const g2 = await makePeer(member.memberId, 42);
    const g3 = await makePeer(member.memberId, 43);
    const h1 = await makePeer('new-member-1', 51);
    const h2 = await makePeer('new-member-2', 52);
    const h3 = await makePeer('new-member-3', 53);

    const [cg1, cg2, cg3, ch1, ch2, ch3] = await Promise.all([
      makeCert(member, g1),
      makeCert(member, g2),
      makeCert(member, g3),
      makeCert(host, h1),
      makeCert(host, h2),
      makeCert(host, h3),
    ]);

    const limiter = new MemberCertLimiter({ maxPerWindow: 2, windowMs: 60_000 });
    const members = [
      { id: host.memberId, role: 'human' as const },
      { id: member.memberId, role: 'human' as const },
      { id: 'new-member-1', role: 'human' as const },
      { id: 'new-member-2', role: 'human' as const },
      { id: 'new-member-3', role: 'human' as const },
    ];

    // Batch of 3 certs from non-host member with limit=2: only 2 accepted, 3rd rejected.
    const res1 = await acceptDelegations({
      roomId: ROOM,
      roster: r1,
      candidates: [cg1.entry, cg2.entry, cg3.entry],
      devices: [cg1.dev, cg2.dev, cg3.dev],
      members,
      certLimiter: limiter,
      now: 10_000,
    });
    expect(res1.entries.map(e => e.id).sort()).toEqual([g1.id, g2.id].sort());
    expect(res1.rejected).toEqual([{ id: g3.id, reason: 'member certification rate limit exceeded' }]);

    // Re-polling g1 & g2 does not fail or consume more slots.
    const res2 = await acceptDelegations({
      roomId: ROOM,
      roster: r1,
      candidates: [cg1.entry, cg2.entry],
      devices: [cg1.dev, cg2.dev],
      members,
      certLimiter: limiter,
      now: 20_000,
    });
    expect(res2.entries.map(e => e.id).sort()).toEqual([g1.id, g2.id].sort());
    expect(res2.rejected).toEqual([]);

    // Host member certifying 3 distinct newcomers is NOT capped by the non-host member limiter.
    const resHost = await acceptDelegations({
      roomId: ROOM,
      roster: r1,
      candidates: [ch1.entry, ch2.entry, ch3.entry],
      devices: [ch1.dev, ch2.dev, ch3.dev],
      members,
      certLimiter: limiter,
      now: 20_000,
    });
    expect(resHost.entries.map(e => e.id).sort()).toEqual([h1.id, h2.id, h3.id].sort());
    expect(resHost.rejected).toEqual([]);

    // After window elapses, g3 is accepted.
    const res3 = await acceptDelegations({
      roomId: ROOM,
      roster: r1,
      candidates: [cg3.entry],
      devices: [cg3.dev],
      members,
      certLimiter: limiter,
      now: 70_001,
    });
    expect(res3.entries.map(e => e.id)).toEqual([g3.id]);
    expect(res3.rejected).toEqual([]);
  });

  test('certifyAdmitted enforces certLimiter on outgoing certifications for non-host members', async () => {
    const host = await makePeer('host-member', 60);
    const member = await makePeer('guest-member', 61);
    const d1 = await makePeer(member.memberId, 62);
    const d2 = await makePeer(member.memberId, 63);
    const r1 = await makeRoster(1, undefined, host, [host, member]);
    const [e1, e2] = await Promise.all([rosterEntryOf(d1), rosterEntryOf(d2)]);

    const status: RoomStatus = {
      roomId: ROOM,
      title: 'Test',
      epoch: '1',
      hostOnline: false,
      memberId: member.memberId,
      deviceId: member.id,
      members: [
        { id: host.memberId, name: 'Host', role: 'human' },
        { id: member.memberId, name: 'Guest', role: 'human' },
      ],
      devices: [
        { id: d1.id, memberId: d1.memberId, label: 'D1', admittedAt: 1000, publicKey: d1.signPub, enc: e1.enc, encVersion: 1, encSig: e1.encSig },
        { id: d2.id, memberId: d2.memberId, label: 'D2', admittedAt: 1001, publicKey: d2.signPub, enc: e2.enc, encVersion: 1, encSig: e2.encSig },
      ],
    };

    let vouches: Vouch[] = [
      { at: 1000, device: { id: d1.id, publicKey: d1.signPub }, member: { memberId: member.memberId, role: 'human' }, bound: true },
      { at: 1001, device: { id: d2.id, publicKey: d2.signPub }, member: { memberId: member.memberId, role: 'human' }, bound: true },
    ];
    const delivered: string[] = [];
    const certified = new Set<string>();
    const limiter = new MemberCertLimiter({ maxPerWindow: 1, windowMs: 60_000 });

    await certifyAdmitted({
      roomId: ROOM,
      deviceId: member.id,
      roster: r1,
      status,
      now: 10_000,
      vouches: () => vouches,
      setVouches: k => { vouches = k; },
      saveVouches: async () => {},
      proves: async () => false,
      live: () => true,
      trust: () => new TrustedDevices(r1, []),
      vouchHolds: () => true,
      savePinnedVouches: async () => {},
      certified,
      signFn: member.sign,
      deliver: async entry => { delivered.push(entry.id); },
      certLimiter: limiter,
    });

    // Only d1 was certified; d2 was deferred by certLimiter and its vouch is still kept for later retry.
    expect(delivered).toEqual([d1.id]);
    expect(vouches.some(v => v.device?.id === d2.id)).toBe(true);

    // Once the window expires, d2 is certified on the next pass.
    await certifyAdmitted({
      roomId: ROOM,
      deviceId: member.id,
      roster: r1,
      status,
      now: 70_001,
      vouches: () => vouches,
      setVouches: k => { vouches = k; },
      saveVouches: async () => {},
      proves: async () => false,
      live: () => true,
      trust: () => new TrustedDevices(r1, []),
      vouchHolds: () => true,
      savePinnedVouches: async () => {},
      certified,
      signFn: member.sign,
      deliver: async entry => { delivered.push(entry.id); },
      certLimiter: limiter,
    });
    expect(delivered).toEqual([d1.id, d2.id]);
  });
});
