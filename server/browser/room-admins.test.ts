import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_DEVICE_LABEL, pairingMessage } from '../../src/browser/pairing';
import {
  base64,
  browserProtocol,
  deviceId,
  encode,
  UPGRADE_REQUIRED,
  type Command,
  type RoomAuditListResult,
  type RoomStatus,
} from '../../src/browser/protocol';
import {
  exportRawPublicKey,
  generateEncKeyPair,
  hashRosterBody,
  MAX_ROOM_ADMINS,
  signEncBinding,
  signRoster,
  type MemberAdk,
  type RosterBody,
  type RosterEntry,
  type SignedRoster,
} from '../../src/browser/relay-crypto';
import {
  signDelegatedEntry,
  signDeviceCapability,
  signMemberAdk,
  verifyDelegatedRosterEntry,
  verifyRoster,
} from '../../src/browser/roster-crypto';
import {
  catchUpToRoster,
  planDelegatedHaveGrant,
  resumeRosterAnchor,
  verifyAdminTipFromHostChain,
} from '../../src/browser/roster-check';
import { nextHostRoster } from '../../src/browser/roster-publish';
import { hostHandovers } from '../../src/browser/roster-hosts';
import { newcomerFields } from '../../src/browser/roster-newcomers';
import { verifiedPriorHosts } from '../../src/browser/roster-signer';
import {
  canDeviceAdminRoster,
  isSetAdminsCasCandidate,
  rosterMemberView,
  trimRosterHistoryPreservingHandoffs,
  TrustedDevices,
} from '../../src/browser/roster-trust';
import { verifyRoomAuditChain } from '../../src/browser/room-audit-chain';
import { VfsKeyring, verifyKeyEpochHeader } from '../../src/browser/vfs/keyring';
import { buildNextHostRoster, pageAdminIds, pageTrust } from '../browser-agent';
import { BrowserLobby } from './lobby';
import { reconcileRoomHosts } from './rooms';
import { findLastHostRosterVersion, getRoomRoster, listRoomAuditEntries, openAdmission, saveRoom, saveRoomRoster, type StoredRoomProjection } from './store';
import { executeTestCommand, testOrigin } from './test-client';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'meshrooms-room-admins-'));
}

async function makeDevice(clock = () => Date.now(), origin = testOrigin) {
  const signKeys = (await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const encKeys = await generateEncKeyPair(true);
  const publicKey = base64(await crypto.subtle.exportKey('raw', signKeys.publicKey));
  const enc = await exportRawPublicKey(encKeys.publicKey);
  const encPrivateJwk = (await crypto.subtle.exportKey('jwk', encKeys.privateKey)) as JsonWebKey;
  const id = await deviceId(publicKey);
  const session = crypto.randomUUID();
  const sign = async (value: unknown) =>
    base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signKeys.privateKey, encode(value)));

  const signed = async (
    action: Command['action'],
    roomId: string,
    payload: Record<string, unknown> = {},
    idOverride?: string,
  ) => {
    const command: Command = {
      protocol: browserProtocol,
      origin,
      action,
      roomId,
      payload,
      id: idOverride ?? crypto.randomUUID(),
      at: clock(),
    };
    return { command, publicKey, signature: await sign(command) };
  };

  const encPayload = async (roomId: string, opts: { hostFailover?: boolean; roomAdmins?: boolean } = {}) => {
    const encSig = await signEncBinding(sign, { room: roomId, deviceId: id, enc, encVersion: 1 });
    const cap = await signDeviceCapability(sign, { room: roomId, deviceId: id, enc, encVersion: 1, at: clock() });
    return {
      enc,
      encVersion: 1,
      encSig,
      cap,
      ...(opts.hostFailover !== false ? { hostFailover: true as const } : {}),
      ...(opts.roomAdmins !== false ? { roomAdmins: true as const } : {}),
    };
  };

  const send = async (lobby: BrowserLobby, action: Command['action'], roomId: string, payload: Record<string, unknown> = {}) =>
    (await executeTestCommand(lobby, await signed(action, roomId, payload))) as Record<string, unknown>;

  const status = async (lobby: BrowserLobby, roomId: string) =>
    (await send(lobby, 'status', roomId, { session })) as RoomStatus;

  return { id, publicKey, enc, encKeys, encPrivateJwk, session, sign, signed, encPayload, send, status };
}

type CryptoDevice = Awaited<ReturnType<typeof makeDevice>>;

function entryFor(
  dev: CryptoDevice,
  status: RoomStatus,
  memberId: string,
  role: 'human' | 'agent' = 'human',
  extra: Partial<RosterEntry> = {},
): RosterEntry {
  const rec = status.devices!.find(d => d.id === dev.id)!;
  return {
    id: dev.id,
    sign: dev.publicKey,
    enc: rec.enc!,
    encVersion: rec.encVersion!,
    encSig: rec.encSig!,
    cap: rec.cap!,
    memberId,
    role,
    admittedAt: rec.admittedAt,
    ...extra,
  };
}

async function buildSignedRoster(
  roomId: string,
  signer: CryptoDevice,
  hostId: string,
  version: number,
  devices: RosterEntry[],
  options: {
    prev?: SignedRoster;
    at: number;
    transfer?: boolean;
    by?: string;
    admins?: string[];
    removed?: RosterBody['removed'];
    memberJoins?: RosterBody['memberJoins'];
    memberAdks?: MemberAdk[];
    waiting?: RosterEntry[];
    newcomers?: 'after' | 'since' | 'all';
  },
): Promise<SignedRoster> {
  const sorted = [...devices].sort((a, b) => a.id.localeCompare(b.id));
  const joins = options.memberJoins ?? (() => {
    const earliest = new Map<string, number>();
    for (const d of sorted) {
      const prevAt = earliest.get(d.memberId);
      const at = d.admittedAt ?? options.at;
      if (prevAt === undefined || at < prevAt) earliest.set(d.memberId, at);
    }
    return [...earliest.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([id, at]) => ({ id, at }));
  })();
  const body: RosterBody = {
    v: 1,
    room: roomId,
    version,
    prev: options.prev ? await hashRosterBody(options.prev.body) : '',
    at: options.at,
    host: hostId,
    devices: sorted,
    removed: options.removed ?? [],
    memberJoins: joins,
    ...(options.waiting?.length ? { waiting: [...options.waiting].sort((a, b) => a.id.localeCompare(b.id)) } : {}),
    ...(options.newcomers !== undefined ? newcomerFields(options.prev, options.newcomers, options.at) : {}),
    ...(options.memberAdks?.length ? { memberAdks: options.memberAdks } : {}),
    ...(options.admins?.length ? { admins: [...options.admins].sort() } : {}),
  };
  return signRoster(body, signer.sign, {
    ...(options.transfer ? { transfer: true } : {}),
    ...(options.by ? { by: options.by } : {}),
  });
}

async function admitPerson(
  lobby: BrowserLobby,
  room: string,
  approver: CryptoDevice,
  joiner: CryptoDevice,
  name: string,
  opts: { hostFailover?: boolean; roomAdmins?: boolean } = {},
) {
  await joiner.send(lobby, 'request', room, { kind: 'person', name, label: `${name} Device` });
  const reqId = (await approver.status(lobby, room)).requests!.find(r => r.device.id === joiner.id)!.id;
  await approver.send(lobby, 'decide', room, { requestId: reqId, admit: true });
  await joiner.send(lobby, 'profile', room, await joiner.encPayload(room, opts));
  const st = await joiner.status(lobby, room);
  return { memberId: st.memberId!, status: st };
}

describe('Option 1 Multi-Admin: coordinator, crypto, VFS epochs, and offline admin authority', () => {
  test('1. Host promotes & demotes admins atomically via set-admins (426 bare refusal, 409 stale-roster, idempotent retry, empty admins omitted, auto-strip on transfer-host and remove)', async () => {
    const dir = tempDir();
    let now = 1_750_000_000_000;
    const clock = () => (now += 100);
    const dbPath = join(dir, 'admission.sqlite');
    const lobby = new BrowserLobby(dbPath, {
      origin: testOrigin,
      relayUrl: 'ws://127.0.0.1:4320/api/relay/v1',
      relayEnabled: true,
      now: clock,
    });
    const db = new Database(dbPath, { readonly: true });

    try {
      const room = crypto.randomUUID();
      const hostA = await makeDevice(clock);
      const humanB = await makeDevice(clock);
      const humanC = await makeDevice(clock);

      await hostA.send(lobby, 'create', room, { title: 'Admins Atomic Room', name: 'Alice', label: 'Alice Laptop' });
      await hostA.send(lobby, 'profile', room, await hostA.encPayload(room));
      const hostStatus0 = await hostA.status(lobby, room);
      const aliceId = hostStatus0.memberId!;

      const { memberId: bobId } = await admitPerson(lobby, room, hostA, humanB, 'Bob');
      const { memberId: carolId } = await admitPerson(lobby, room, hostA, humanC, 'Carol');
      const st1 = await hostA.status(lobby, room);

      // Publish v1 roster (no admins -> `admins` key strictly omitted for v2 byte-compatibility).
      const eA = entryFor(hostA, st1, aliceId);
      const eB = entryFor(humanB, st1, bobId);
      const eC = entryFor(humanC, st1, carolId);
      const v1 = await buildSignedRoster(room, hostA, hostA.id, 1, [eA, eB, eC], { at: clock() });
      expect('admins' in v1.body).toBe(false);
      await hostA.send(lobby, 'roster-publish', room, { roster: v1 });

      // Bare `set-admins` on a rostered room MUST fail with 426 UPGRADE_REQUIRED and leave DB untouched.
      await expect(hostA.send(lobby, 'set-admins', room, { adminIds: [bobId] })).rejects.toMatchObject({
        status: 426,
        code: UPGRADE_REQUIRED,
      });
      expect((await hostA.status(lobby, room)).adminIds).toBeUndefined();

      // Mutating `body.admins` via `roster-publish` is forbidden (must use atomic `set-admins`).
      const forgedAdminsViaPublish = await buildSignedRoster(room, hostA, hostA.id, 2, [eA, eB, eC], {
        prev: v1,
        at: clock(),
        admins: [bobId],
      });
      await expect(hostA.send(lobby, 'roster-publish', room, { roster: forgedAdminsViaPublish })).rejects.toMatchObject({
        status: 400,
      });

      // Stale `expectedPrevVersion` returns 409 stale-roster with zero DB mutation.
      const v2Promote = await buildSignedRoster(room, hostA, hostA.id, 2, [eA, eB, eC], {
        prev: v1,
        at: clock(),
        admins: [bobId, carolId],
      });
      await expect(hostA.send(lobby, 'set-admins', room, {
        adminIds: [bobId, carolId],
        roster: v2Promote,
        expectedPrevVersion: 99,
      })).rejects.toMatchObject({ status: 409, code: 'stale-roster' });
      expect((getRoomRoster(db, room) as SignedRoster | undefined)?.body.version).toBe(1);

      // Atomic `set-admins` promotes Bob & Carol; idempotent receipt retry returns identical confirmed answer.
      const cmdId = crypto.randomUUID();
      const setReq = await hostA.signed('set-admins', room, {
        adminIds: [carolId, bobId], // unsorted input canonicalized against sorted roster.body.admins
        roster: v2Promote,
        expectedPrevVersion: 1,
      }, cmdId);
      const ans1 = (await executeTestCommand(lobby, setReq)) as { ok?: boolean; roster?: SignedRoster };
      expect(ans1.roster?.signature).toBe(v2Promote.signature);
      expect(ans1.roster?.body.admins).toEqual([bobId, carolId].sort());
      expect((await hostA.status(lobby, room)).adminIds).toEqual([bobId, carolId].sort());
      const ansRetry = (await executeTestCommand(lobby, setReq)) as { ok?: boolean; roster?: SignedRoster };
      expect(ansRetry.roster?.signature).toBe(v2Promote.signature);

      // Verify audit trail recorded `admins.update` with hash chain intact.
      const auditPage = listRoomAuditEntries(db, room, { limit: 200 });
      expect(auditPage.entries.some(e => e.action === 'admins.update')).toBe(true);
      expect(await verifyRoomAuditChain(auditPage.entries, {
        seq: auditPage.anchorSeq,
        hash: auditPage.anchorHash,
        roomId: room,
      })).toMatchObject({ ok: true });

      // Host removes Carol -> Carol is automatically stripped from `room.admins` and host's next roster drops Carol from `body.admins`.
      await hostA.send(lobby, 'remove', room, { memberId: carolId });
      const stAfterRemove = await hostA.status(lobby, room);
      expect(stAfterRemove.adminIds).toEqual([bobId]);
      const v3AfterRemove = await buildSignedRoster(room, hostA, hostA.id, 3, [eA, eB], {
        prev: v2Promote,
        at: clock(),
        admins: [bobId],
        removed: [{ id: humanC.id, at: clock(), revoked: true, cut: true, memberId: carolId, person: true }],
        memberJoins: v2Promote.body.memberJoins!.map(j => j.id === carolId ? { ...j, left: { version: 3, at: clock() } } : j),
      });
      await hostA.send(lobby, 'roster-publish', room, { roster: v3AfterRemove });
      expect((getRoomRoster(db, room) as SignedRoster | undefined)?.body.version).toBe(3);

      // Transfer host to Admin Bob: roster that still leaves Bob in `body.admins` is rejected!
      const badTransferBody: RosterBody = {
        v: 1,
        room,
        version: 4,
        prev: await hashRosterBody(v3AfterRemove.body),
        at: clock(),
        host: humanB.id,
        devices: [eA, eB].sort((a, b) => a.id.localeCompare(b.id)),
        removed: v3AfterRemove.body.removed,
        memberJoins: v3AfterRemove.body.memberJoins,
        admins: [bobId],
      };
      const badTransfer = await signRoster(badTransferBody, hostA.sign, { transfer: true });
      await expect(hostA.send(lobby, 'transfer-host', room, {
        memberId: bobId,
        roster: badTransfer,
        expectedPrevVersion: 3,
      })).rejects.toMatchObject({ status: 400 });

      // Valid transfer-host strips Bob from `admins` (omitting `admins` key cleanly when empty!).
      const goodTransfer = await buildSignedRoster(room, hostA, humanB.id, 4, [eA, eB], {
        prev: v3AfterRemove,
        at: clock(),
        transfer: true,
        removed: v3AfterRemove.body.removed,
        memberJoins: v3AfterRemove.body.memberJoins,
      });
      expect('admins' in goodTransfer.body).toBe(false);
      const transferAns = (await hostA.send(lobby, 'transfer-host', room, {
        memberId: bobId,
        roster: goodTransfer,
        expectedPrevVersion: 3,
      })) as { ok?: boolean; roster?: SignedRoster };
      expect(transferAns.roster?.signature).toBe(goodTransfer.signature);
      const bobStatusAfter = await humanB.status(lobby, room);
      expect(bobStatusAfter.ownerId).toBe(bobId);
      expect(bobStatusAfter.adminIds).toBeUndefined();

      // New host Bob promotes Alice, then demotes Alice back to [] (verifying byte-identical v2 empty omission).
      const v5PromoteAlice = await buildSignedRoster(room, humanB, humanB.id, 5, [eA, eB], {
        prev: goodTransfer,
        at: clock(),
        admins: [aliceId],
        removed: goodTransfer.body.removed,
        memberJoins: goodTransfer.body.memberJoins,
      });
      await humanB.send(lobby, 'set-admins', room, {
        adminIds: [aliceId],
        roster: v5PromoteAlice,
        expectedPrevVersion: 4,
      });
      expect((await humanB.status(lobby, room)).adminIds).toEqual([aliceId]);

      const v6DemoteAlice = await buildSignedRoster(room, humanB, humanB.id, 6, [eA, eB], {
        prev: v5PromoteAlice,
        at: clock(),
        removed: v5PromoteAlice.body.removed,
        memberJoins: v5PromoteAlice.body.memberJoins,
      });
      expect('admins' in v6DemoteAlice.body).toBe(false);
      await humanB.send(lobby, 'set-admins', room, {
        adminIds: [],
        roster: v6DemoteAlice,
        expectedPrevVersion: 5,
      });
      expect((await humanB.status(lobby, room)).adminIds).toBeUndefined();

      // Verify `reconcileRoomHosts` strips reconciled host from `room.admins`.
      const recRoom = crypto.randomUUID();
      const recProjection: StoredRoomProjection = {
        id: recRoom,
        title: 'Reconcile Admins',
        ownerId: aliceId,
        admins: [bobId],
        members: [
          { id: aliceId, role: 'human' },
          { id: bobId, role: 'human' },
        ],
        devices: [
          { id: hostA.id, memberId: aliceId },
          { id: humanB.id, memberId: bobId },
        ],
      };
      const rwDb = openAdmission(dbPath);
      try {
        saveRoom(rwDb, recProjection);
        const recRoster = await buildSignedRoster(recRoom, humanB, humanB.id, 1, [eA, eB], { at: clock() });
        saveRoomRoster(rwDb, recRoom, 1, recRoster, clock());
        const out = reconcileRoomHosts(rwDb, { apply: true });
        expect(out.some(r => r.roomId === recRoom && r.status === 'reconciled' && r.rosterHostMemberId === bobId)).toBe(true);
        const saved = JSON.parse((rwDb.query('SELECT body FROM rooms WHERE id = ?1').get(recRoom) as { body: string }).body) as StoredRoomProjection;
        expect(saved.ownerId).toBe(bobId);
        expect(saved.admins).toBeUndefined();
      } finally {
        rwDb.close();
      }
    } finally {
      db.close();
      lobby.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('2. Full offline-host Admin workflow: rules/settings, audit-list, admit newcomer (fromHost chain), remove member + VFS Epoch 1->2 rotation + delegated grants, historyForNewcomers/shareWorkspace, no false hostHandover, >64 admin publishes survive restart', async () => {
    const dir = tempDir();
    let now = 1_750_000_000_000;
    const clock = () => (now += 100);
    const dbPath = join(dir, 'admission.sqlite');
    const lobby = new BrowserLobby(dbPath, {
      origin: testOrigin,
      relayUrl: 'ws://127.0.0.1:4320/api/relay/v1',
      relayEnabled: true,
      now: clock,
    });

    try {
      const room = crypto.randomUUID();
      const hostA = await makeDevice(clock);
      const adminB = await makeDevice(clock);
      const memberD = await makeDevice(clock);
      const newcomerC = await makeDevice(clock);

      await hostA.send(lobby, 'create', room, { title: 'Offline Host Ops', name: 'Alice', label: 'Alice' });
      await hostA.send(lobby, 'profile', room, await hostA.encPayload(room));
      const aliceId = (await hostA.status(lobby, room)).memberId!;
      const { memberId: bobId } = await admitPerson(lobby, room, hostA, adminB, 'Bob');
      const { memberId: daveId } = await admitPerson(lobby, room, hostA, memberD, 'Dave');

      const st1 = await hostA.status(lobby, room);
      const eA = entryFor(hostA, st1, aliceId);
      const eB = entryFor(adminB, st1, bobId);
      const eD = entryFor(memberD, st1, daveId);

      // Host publishes v1, promotes Bob to Admin in v2, and bootstraps VFS Epoch 1.
      const initialJoins = [
        { id: aliceId, at: eA.admittedAt!, workspace: true as const },
        { id: bobId, at: eB.admittedAt!, workspace: true as const },
        { id: daveId, at: eD.admittedAt!, workspace: true as const },
      ].sort((a, b) => a.id.localeCompare(b.id));
      const v1 = await buildSignedRoster(room, hostA, hostA.id, 1, [eA, eB, eD], {
        at: clock(),
        memberJoins: initialJoins,
        newcomers: 'after',
      });
      await hostA.send(lobby, 'roster-publish', room, { roster: v1 });
      const v2 = await buildSignedRoster(room, hostA, hostA.id, 2, [eA, eB, eD], {
        prev: v1,
        at: clock(),
        admins: [bobId],
        memberJoins: initialJoins,
        newcomers: 'after',
      });
      await hostA.send(lobby, 'set-admins', room, { adminIds: [bobId], roster: v2, expectedPrevVersion: 1 });

      // Bootstrap VFS Epoch 1 on Host A, install on Admin B and Member D.
      const hostKr = new VfsKeyring({ roomId: room, selfDeviceId: hostA.id, selfEncVersion: 1, selfEncPrivateKey: hostA.encKeys.privateKey, sign: hostA.sign, now: clock, pinnedHost: hostA.id });
      const adminKr = new VfsKeyring({ roomId: room, selfDeviceId: adminB.id, selfEncVersion: 1, selfEncPrivateKey: adminB.encKeys.privateKey, sign: adminB.sign, now: clock, pinnedHost: hostA.id });
      const daveKr = new VfsKeyring({ roomId: room, selfDeviceId: memberD.id, selfEncVersion: 1, selfEncPrivateKey: memberD.encKeys.privateKey, sign: memberD.sign, now: clock, pinnedHost: hostA.id });
      const boot = await hostKr.bootstrapEpoch1(v2);
      expect(hostKr.hostPin).toBe(hostA.id);
      await adminKr.acceptEpochBroadcast({ header: boot.header, wrapChunks: boot.wrapChunks, roster: v2 });
      await daveKr.acceptEpochBroadcast({ header: boot.header, wrapChunks: boot.wrapChunks, roster: v2 });
      expect(adminKr.activeEpoch).toBe(1);
      expect(adminKr.hostPin).toBe(hostA.id);

      // --- HOST A GOES COMPLETELY OFFLINE FROM HERE ---

      // 2a. Admin B edits all room rules/settings & views host-visibility audit-list.
      await adminB.send(lobby, 'settings', room, {
        title: 'Renamed By Admin',
        floor: 'open',
        agentLoopGuard: 'extended',
        guestAgentApproval: false,
        hostApprovesDevices: false,
        agentAssignmentsWake: true,
        newcomers: 'since',
        historyForNewcomers: true,
      });
      const stAfterSettings = await adminB.status(lobby, room);
      expect(stAfterSettings.title).toBe('Renamed By Admin');
      expect(stAfterSettings.settings?.floor).toBe('open');
      expect(stAfterSettings.settings?.hostApprovesDevices).toBe(false);
      const auditRes = (await adminB.send(lobby, 'audit-list', room, {})) as unknown as RoomAuditListResult;
      expect(auditRes.visibility).toBe('host');
      expect(auditRes.entries.some(e => e.action === 'settings.update')).toBe(true);

      // 2b. Newcomer C requests to join; Admin B sees pending `requests`, admits C, and publishes admin-signed v3!
      await newcomerC.send(lobby, 'request', room, { kind: 'person', name: 'Carol', label: 'Carol' });
      const stPending = await adminB.status(lobby, room);
      const cReqId = stPending.requests!.find(r => r.device.id === newcomerC.id)!.id;
      expect(cReqId).toBeTruthy();
      await adminB.send(lobby, 'decide', room, { requestId: cReqId, admit: true });
      await newcomerC.send(lobby, 'profile', room, await newcomerC.encPayload(room));
      const stWithC = await adminB.status(lobby, room);
      const carolId = stWithC.devices!.find(d => d.id === newcomerC.id)!.memberId;
      const eC = entryFor(newcomerC, stWithC, carolId);

      // Admin B builds v3 toggling `historyForNewcomers: true`, sharing workspace with Carol, and admitting Carol!
      const v3 = await buildSignedRoster(room, adminB, hostA.id, 3, [eA, eB, eD, eC], {
        prev: v2,
        at: clock(),
        by: adminB.id,
        admins: [bobId],
        newcomers: 'since',
        memberJoins: [
          ...v2.body.memberJoins!,
          { id: carolId, at: eC.admittedAt!, workspace: true as const },
        ].sort((a, b) => a.id.localeCompare(b.id)),
      });
      expect(v3.body.by).toBe(adminB.id);
      expect(v3.body.host).toBe(hostA.id);
      expect((await verifyRoster(v3, { roomId: room, previous: v2, expectedHostPin: hostA.id })).ok).toBe(true);
      await adminB.send(lobby, 'roster-publish', room, { roster: v3 });

      // Newcomer C (with NO local anchor, only pinned to Host A!) verifies admin-signed v3 via `fromHost: true`!
      const carolVerified = await verifyAdminTipFromHostChain({
        roomId: room,
        incoming: v3,
        expectedHostPin: hostA.id,
        fetch: async (since, opts) =>
          newcomerC.send(lobby, 'roster-chain', room, opts?.fromHost ? { since, fromHost: true } : { since }),
        now: clock(),
      });
      expect(carolVerified.ok).toBe(true);
      if (carolVerified.ok) {
        expect(carolVerified.roster.body.version).toBe(3);
        expect(carolVerified.host).toBe(hostA.id);
        expect(carolVerified.handoffs.some(r => r.body.version === 2 && r.body.by === undefined)).toBe(true);
      }

      // 2c. Admin B removes regular member Dave -> publishes admin-signed v4 revoking Dave -> rotates VFS Epoch 1 -> Epoch 2!
      await adminB.send(lobby, 'remove', room, { memberId: daveId });
      const v4 = await buildSignedRoster(room, adminB, hostA.id, 4, [eA, eB, eC], {
        prev: v3,
        at: clock(),
        by: adminB.id,
        admins: [bobId],
        newcomers: 'since',
        removed: [{ id: memberD.id, at: clock(), revoked: true, cut: true, memberId: daveId, person: true }],
        memberJoins: v3.body.memberJoins!.map(j => j.id === daveId ? { ...j, left: { version: 4, at: clock() } } : j),
      });
      await adminB.send(lobby, 'roster-publish', room, { roster: v4 });

      const rot2 = await adminKr.rotateEpoch(v4);
      expect(adminKr.activeEpoch).toBe(2);
      // CRITICAL INVARIANT: pinnedHost stays Host A, never overwritten by Admin B!
      expect(adminKr.hostPin).toBe(hostA.id);
      // Revoked Dave receives no wrap for Epoch 2; Carol receives a wrap for Epoch 2.
      const wrappedIds = new Set(rot2.wrapChunks.flatMap(c => Object.keys(c.body.wraps)));
      expect(wrappedIds.has(memberD.id)).toBe(false);
      expect(wrappedIds.has(newcomerC.id)).toBe(true);

      // Newcomer C installs Epoch 2 rotated by Admin B + gets Epoch 1 via `planDelegatedHaveGrant` while Host A is offline!
      const carolKr = new VfsKeyring({ roomId: room, selfDeviceId: newcomerC.id, selfEncVersion: 1, selfEncPrivateKey: newcomerC.encKeys.privateKey, sign: newcomerC.sign, now: clock, pinnedHost: hostA.id });
      const chainV4 = verifiedPriorHosts({ roster: v4, history: [v1, v2, v3, v4] });
      expect(chainV4.currentAdminFromVersion?.[adminB.id]).toBe(2);
      const hdrCheck = await verifyKeyEpochHeader(rot2.header, {
        roomId: room,
        roster: v4,
        pinnedHost: hostA.id,
        trustedPriorHosts: chainV4.trustedPriorHosts,
        currentHostFromVersion: chainV4.currentHostFromVersion,
        trustedPriorAdmins: chainV4.trustedPriorAdmins,
        currentAdminFromVersion: chainV4.currentAdminFromVersion,
      });
      expect(hdrCheck.priorHost).toBe(false);
      expect(hdrCheck.signerPublicKey).toBe(adminB.publicKey);
      await carolKr.acceptEpochBroadcast({
        header: rot2.header,
        wrapChunks: rot2.wrapChunks,
        roster: v4,
        trustedPriorHosts: chainV4.trustedPriorHosts,
        currentHostFromVersion: chainV4.currentHostFromVersion,
        trustedPriorAdmins: chainV4.trustedPriorAdmins,
        currentAdminFromVersion: chainV4.currentAdminFromVersion,
      });
      expect(carolKr.activeEpoch).toBe(2);
      expect(carolKr.hostPin).toBe(hostA.id);

      // Delegated HAVE grant plan allows Admin B (or any online human) to grant forward Epoch 2 (signed by Admin B) to a newcomer!
      const plan = planDelegatedHaveGrant({
        have: { latestEpoch: 0 },
        heldEpochs: [1, 2],
        activeEpoch: 2,
        getEpochHost: ep => ep === 1 ? hostA.id : adminB.id,
        roster: v4,
        selfId: adminB.id,
        isCurrentRosterHost: false,
        target: eC,
        targetAuthorized: true,
        keyPackets: [
          { kind: 'vfs-key-epoch', v: 1, roomId: room, header: boot.header },
          { kind: 'vfs-key-epoch', v: 1, roomId: room, header: rot2.header },
        ],
      });
      expect(plan).toEqual({ epochs: [1, 2], coversActiveTip: true });

      // 2d. `hostHandovers` MUST NOT treat admin-signed steps (v3, v4) as host handovers!
      expect(hostHandovers([v1, v2, v3, v4], v4, aliceId)).toEqual([]);

      // 2e. >64 consecutive admin-signed rosters while Host is offline survive history compaction + restart!
      const longHistory: SignedRoster[] = [v1, v2, v3, v4];
      let prev = v4;
      for (let v = 5; v <= 72; v++) {
        const next = await buildSignedRoster(room, adminB, hostA.id, v, [eA, eB, eC], {
          prev,
          at: clock(),
          by: adminB.id,
          admins: [bobId],
          newcomers: 'since',
          removed: v4.body.removed,
          memberJoins: v4.body.memberJoins,
        });
        longHistory.push(next);
        prev = next;
      }
      const trimmed = trimRosterHistoryPreservingHandoffs(longHistory, 64);
      expect(trimmed.length).toBeLessThanOrEqual(64);
      // Host-signed base v2 is pinned even after 70 admin-signed publishes!
      expect(trimmed.some(r => r.body.version === 2 && r.body.by === undefined)).toBe(true);
      expect(trimmed.at(-1)!.body.version).toBe(72);

      // `resumeRosterAnchor` cleanly verifies the trimmed chain across the compaction gap!
      const resumed = await resumeRosterAnchor({
        roomId: room,
        history: trimmed,
        anchorHost: hostA.id,
        linkPin: hostA.id,
      });
      expect(resumed.roster?.body.version).toBe(72);
      expect(resumed.host).toBe(hostA.id);

      // Standalone verification of admin-signed v72 WITHOUT previous or adminAuthority MUST still fail!
      const standaloneAdmin = await verifyRoster(prev, { roomId: room, expectedHostPin: hostA.id });
      expect(standaloneAdmin.ok).toBe(false);

      // 2f. Host comes back, demotes Admin B in v73: historical Epoch 2 (minted during B's tenure) still verifies,
      //     but any NEW Epoch 3 minted by demoted B is strictly rejected!
      const v73Demote = await buildSignedRoster(room, hostA, hostA.id, 73, [eA, eB, eC], {
        prev,
        at: clock(),
        newcomers: 'since',
        removed: v4.body.removed,
        memberJoins: v4.body.memberJoins,
      });
      const chainAfterDemote = verifiedPriorHosts({ roster: v73Demote, history: [...trimmed, v73Demote] });
      expect(chainAfterDemote.trustedPriorAdmins?.[adminB.id]).toEqual([
        { fromVersion: 2, toVersion: 72, signPublicKey: adminB.publicKey },
      ]);
      expect(chainAfterDemote.currentAdminFromVersion?.[adminB.id]).toBeUndefined();
      // Historical Epoch 2 (rosterVersion=4 in [2..72]) STILL verifies with allowPriorHost:
      const histEpoch2 = await verifyKeyEpochHeader(rot2.header, {
        roomId: room,
        roster: v73Demote,
        pinnedHost: hostA.id,
        allowPriorHost: true,
        trustedPriorHosts: chainAfterDemote.trustedPriorHosts,
        currentHostFromVersion: chainAfterDemote.currentHostFromVersion,
        trustedPriorAdmins: chainAfterDemote.trustedPriorAdmins,
        currentAdminFromVersion: chainAfterDemote.currentAdminFromVersion,
      });
      expect(histEpoch2.priorHost).toBe(true);
      expect(histEpoch2.signerPublicKey).toBe(adminB.publicKey);
      // Demoted Admin B trying to mint a NEW Epoch 3 at v73 is strictly rejected!
      await expect(adminKr.rotateEpoch(v73Demote)).rejects.toThrow();
    } finally {
      lobby.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('3. Concurrent Host + Admin publish -> 409 stale-roster CAS convergence in both directions, while self-equivocation stays 400', async () => {
    const dir = tempDir();
    let now = 1_750_000_000_000;
    const clock = () => (now += 100);
    const dbPath = join(dir, 'admission.sqlite');
    const lobby = new BrowserLobby(dbPath, {
      origin: testOrigin,
      relayUrl: 'ws://127.0.0.1:4320/api/relay/v1',
      relayEnabled: true,
      now: clock,
    });

    try {
      const room = crypto.randomUUID();
      const hostA = await makeDevice(clock);
      const adminB = await makeDevice(clock);

      await hostA.send(lobby, 'create', room, { title: 'CAS Race Room', name: 'Alice', label: 'Alice' });
      await hostA.send(lobby, 'profile', room, await hostA.encPayload(room));
      const aliceId = (await hostA.status(lobby, room)).memberId!;
      const { memberId: bobId } = await admitPerson(lobby, room, hostA, adminB, 'Bob');
      const st = await hostA.status(lobby, room);
      const eA = entryFor(hostA, st, aliceId);
      const eB = entryFor(adminB, st, bobId);

      const v1 = await buildSignedRoster(room, hostA, hostA.id, 1, [eA, eB], { at: clock() });
      await hostA.send(lobby, 'roster-publish', room, { roster: v1 });
      const v2 = await buildSignedRoster(room, hostA, hostA.id, 2, [eA, eB], { prev: v1, at: clock(), admins: [bobId] });
      await hostA.send(lobby, 'set-admins', room, { adminIds: [bobId], roster: v2, expectedPrevVersion: 1 });

      // Direction 1: Admin B and Host A concurrently sign v3 on top of v2; Admin wins, Host gets 409 stale-roster -> rebases to v4!
      const v3Admin = await buildSignedRoster(room, adminB, hostA.id, 3, [eA, eB], {
        prev: v2, at: clock(), by: adminB.id, admins: [bobId], newcomers: 'since',
      });
      const v3Host = await buildSignedRoster(room, hostA, hostA.id, 3, [eA, eB], {
        prev: v2, at: clock(), admins: [bobId], newcomers: 'after',
      });
      await adminB.send(lobby, 'roster-publish', room, { roster: v3Admin });
      await expect(hostA.send(lobby, 'roster-publish', room, { roster: v3Host })).rejects.toMatchObject({
        status: 409,
        code: 'stale-roster',
      });
      // Host catches up v3Admin and rebases v4 cleanly:
      const v4Host = await buildSignedRoster(room, hostA, hostA.id, 4, [eA, eB], {
        prev: v3Admin, at: clock(), admins: [bobId], newcomers: 'after',
      });
      await hostA.send(lobby, 'roster-publish', room, { roster: v4Host });

      // Direction 2: Host A wins v5, Admin B's concurrent v5 gets 409 stale-roster -> Admin rebases to v6!
      const v5Host = await buildSignedRoster(room, hostA, hostA.id, 5, [eA, eB], {
        prev: v4Host, at: clock(), admins: [bobId],
      });
      const v5Admin = await buildSignedRoster(room, adminB, hostA.id, 5, [eA, eB], {
        prev: v4Host, at: clock(), by: adminB.id, admins: [bobId],
      });
      await hostA.send(lobby, 'roster-publish', room, { roster: v5Host });
      await expect(adminB.send(lobby, 'roster-publish', room, { roster: v5Admin })).rejects.toMatchObject({
        status: 409,
        code: 'stale-roster',
      });
      const v6Admin = await buildSignedRoster(room, adminB, hostA.id, 6, [eA, eB], {
        prev: v5Host, at: clock(), by: adminB.id, admins: [bobId],
      });
      await adminB.send(lobby, 'roster-publish', room, { roster: v6Admin });

      // Self-equivocation: Admin B signing a DIFFERENT v6 (same signer as stored v6) MUST be 400 (not 409)!
      const v6AdminEquiv = await buildSignedRoster(room, adminB, hostA.id, 6, [eA, eB], {
        prev: v5Host, at: clock() + 500, by: adminB.id, admins: [bobId],
      });
      await expect(adminB.send(lobby, 'roster-publish', room, { roster: v6AdminEquiv })).rejects.toMatchObject({
        status: 400,
      });
    } finally {
      lobby.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('4. Strict security rejections (Layer 1 coordinator + Layer 2 crypto/VFS/cert/view): admin privilege boundaries, delegated/agent signers, and coordinator spoofing', async () => {
    const dir = tempDir();
    let now = 1_750_000_000_000;
    const clock = () => (now += 100);
    const dbPath = join(dir, 'admission.sqlite');
    const lobby = new BrowserLobby(dbPath, {
      origin: testOrigin,
      relayUrl: 'ws://127.0.0.1:4320/api/relay/v1',
      relayEnabled: true,
      now: clock,
    });

    try {
      const room = crypto.randomUUID();
      const hostA = await makeDevice(clock);
      const adminB = await makeDevice(clock);
      const adminBDelegated = await makeDevice(clock);
      const adminBAgent = await makeDevice(clock);
      const adminC = await makeDevice(clock);
      const regularD = await makeDevice(clock);
      const outsider = await makeDevice(clock);

      await hostA.send(lobby, 'create', room, { title: 'Security Gate Room', name: 'Alice', label: 'Alice' });
      await hostA.send(lobby, 'profile', room, await hostA.encPayload(room));
      const aliceId = (await hostA.status(lobby, room)).memberId!;
      const { memberId: bobId } = await admitPerson(lobby, room, hostA, adminB, 'Bob');
      const { memberId: carolId } = await admitPerson(lobby, room, hostA, adminC, 'Carol');
      const { memberId: daveId } = await admitPerson(lobby, room, hostA, regularD, 'Dave');

      const st = await hostA.status(lobby, room);
      const eA = entryFor(hostA, st, aliceId);
      const eB = entryFor(adminB, st, bobId);
      const eC = entryFor(adminC, st, carolId);
      const eD = entryFor(regularD, st, daveId);

      // Create an ADK for Alice (host) to verify admin cannot tamper with host ADK.
      const adkKey = base64(crypto.getRandomValues(new Uint8Array(65)).buffer);
      const aliceAdk: MemberAdk = await signMemberAdk(hostA.sign, room, aliceId, adkKey, hostA.id);

      // Also build a delegated device entry for Bob and an agent entry operated by Bob.
      const bDelEnc = await adminBDelegated.encPayload(room);
      const bAgentEnc = await adminBAgent.encPayload(room);
      const v1 = await buildSignedRoster(room, hostA, hostA.id, 1, [eA, eB, eC, eD], {
        at: clock(),
        memberAdks: [aliceAdk],
      });
      await hostA.send(lobby, 'roster-publish', room, { roster: v1 });

      const bDelEntryBase: RosterEntry = {
        id: adminBDelegated.id,
        sign: adminBDelegated.publicKey,
        enc: bDelEnc.enc,
        encVersion: 1,
        encSig: bDelEnc.encSig,
        cap: bDelEnc.cap,
        memberId: bobId,
        role: 'human',
        admittedAt: clock(),
      };
      const bDelCert = await signDelegatedEntry(adminB.sign, room, bDelEntryBase, adminB.id, {
        version: 1,
        hash: await hashRosterBody(v1.body),
      });
      const eBDelegated: RosterEntry = { ...bDelEntryBase, cert: bDelCert };
      const bAgentMemberId = crypto.randomUUID();
      const eBAgent: RosterEntry = {
        id: adminBAgent.id,
        sign: adminBAgent.publicKey,
        enc: bAgentEnc.enc,
        encVersion: 1,
        encSig: bAgentEnc.encSig,
        cap: bAgentEnc.cap,
        memberId: bAgentMemberId,
        role: 'agent',
        operatorId: bobId,
        admittedAt: clock(),
      };

      const v2 = await buildSignedRoster(room, hostA, hostA.id, 2, [eA, eB, eBDelegated, eBAgent, eC, eD], {
        prev: v1,
        at: clock(),
        admins: [bobId, carolId],
        memberAdks: [aliceAdk],
      });
      await hostA.send(lobby, 'set-admins', room, {
        adminIds: [bobId, carolId],
        roster: v2,
        expectedPrevVersion: 1,
      });

      // --- Layer 1 Coordinator Rejections ---
      // Admin B CANNOT close room, transfer-host, set-admins, remove Host, remove Host device, remove Admin C, or remove Admin C's device.
      await expect(adminB.send(lobby, 'close', room, {})).rejects.toMatchObject({ status: 403 });
      await expect(adminB.send(lobby, 'transfer-host', room, { memberId: bobId })).rejects.toMatchObject({ status: 403 });
      await expect(adminB.send(lobby, 'set-admins', room, { adminIds: [bobId] })).rejects.toMatchObject({ status: 403 });
      await expect(adminB.send(lobby, 'remove', room, { memberId: aliceId })).rejects.toMatchObject({ status: 403 });
      await expect(adminB.send(lobby, 'remove', room, { deviceId: hostA.id })).rejects.toMatchObject({ status: 403 });
      await expect(adminB.send(lobby, 'remove', room, { memberId: carolId })).rejects.toMatchObject({ status: 403 });
      await expect(adminB.send(lobby, 'remove', room, { deviceId: adminC.id })).rejects.toMatchObject({ status: 403 });

      // --- Layer 2 Cryptographic `verifyRoster` Rejections ---
      // 4a. Admin trying to hijack `body.host` (both omitting `by` and setting `by !== body.host`, plus explicit `by === body.host`):
      const hijackHost = await buildSignedRoster(room, adminB, adminB.id, 3, v2.body.devices, {
        prev: v2, at: clock(), by: adminB.id, admins: [bobId, carolId], memberAdks: [aliceAdk],
      });
      expect(hijackHost.body.by).toBeUndefined(); // signRoster omits `by` when `by === body.host`
      expect((await verifyRoster(hijackHost, { roomId: room, previous: v2 })).ok).toBe(false);
      // Explicit `by === body.host` in signed body is also rejected by `verifyRoster`!
      const rawByEqualsHostBody: RosterBody = { ...v2.body, version: 3, prev: await hashRosterBody(v2.body), at: clock(), by: hostA.id };
      const rawByEqualsHost: SignedRoster = {
        body: rawByEqualsHostBody,
        signature: await hostA.sign(rawByEqualsHostBody),
      };
      expect((await verifyRoster(rawByEqualsHost, { roomId: room, previous: v2 })).ok).toBe(false);
      // Manually forge body.host = adminC.id with by = adminB.id:
      const forgedHostChange = await buildSignedRoster(room, adminB, adminC.id, 3, v2.body.devices, {
        prev: v2, at: clock(), by: adminB.id, admins: [bobId, carolId], memberAdks: [aliceAdk],
      });
      expect((await verifyRoster(forgedHostChange, { roomId: room, previous: v2 })).ok).toBe(false);
      await expect(adminB.send(lobby, 'roster-publish', room, { roster: forgedHostChange })).rejects.toMatchObject({ status: 400 });

      // 4b. Admin trying to mutate `body.admins` (demote Carol or add Dave):
      const adminMutateAdmins = await buildSignedRoster(room, adminB, hostA.id, 3, v2.body.devices, {
        prev: v2, at: clock(), by: adminB.id, admins: [bobId], memberAdks: [aliceAdk],
      });
      expect((await verifyRoster(adminMutateAdmins, { roomId: room, previous: v2 })).ok).toBe(false);

      // 4c. Admin trying to remove Host's device or Admin C's device:
      const adminDropsHost = await buildSignedRoster(room, adminB, hostA.id, 3, [eB, eBDelegated, eBAgent, eC, eD], {
        prev: v2, at: clock(), by: adminB.id, admins: [bobId, carolId], memberAdks: [aliceAdk],
        removed: [{ id: hostA.id, at: clock(), revoked: true, cut: true, memberId: aliceId, person: true }],
      });
      expect((await verifyRoster(adminDropsHost, { roomId: room, previous: v2 })).ok).toBe(false);

      const adminDropsOtherAdmin = await buildSignedRoster(room, adminB, hostA.id, 3, [eA, eB, eBDelegated, eBAgent, eD], {
        prev: v2, at: clock(), by: adminB.id, admins: [bobId, carolId], memberAdks: [aliceAdk],
        removed: [{ id: adminC.id, at: clock(), revoked: true, cut: true, memberId: carolId, person: true }],
      });
      expect((await verifyRoster(adminDropsOtherAdmin, { roomId: room, previous: v2 })).ok).toBe(false);

      // 4d. Admin trying to alter Host's device entry or drop Host's ADK:
      const adminAltersHostDev = await buildSignedRoster(
        room, adminB, hostA.id, 3,
        v2.body.devices.map(d => d.id === hostA.id ? { ...d, wakeable: true as const } : d),
        { prev: v2, at: clock(), by: adminB.id, admins: [bobId, carolId], memberAdks: [aliceAdk] },
      );
      expect((await verifyRoster(adminAltersHostDev, { roomId: room, previous: v2 })).ok).toBe(false);

      const adminDropsHostAdk = await buildSignedRoster(room, adminB, hostA.id, 3, v2.body.devices, {
        prev: v2, at: clock(), by: adminB.id, admins: [bobId, carolId],
      });
      expect((await verifyRoster(adminDropsHostAdk, { roomId: room, previous: v2 })).ok).toBe(false);

      // 4e. Admin trying to add a new device under Host member or Admin C member:
      const outEnc = await outsider.encPayload(room);
      const rogueUnderHost: RosterEntry = {
        id: outsider.id, sign: outsider.publicKey, enc: outEnc.enc, encVersion: 1, encSig: outEnc.encSig, cap: outEnc.cap,
        memberId: aliceId, role: 'human', admittedAt: clock(),
      };
      const adminAddsToHost = await buildSignedRoster(room, adminB, hostA.id, 3, [...v2.body.devices, rogueUnderHost], {
        prev: v2, at: clock(), by: adminB.id, admins: [bobId, carolId], memberAdks: [aliceAdk],
      });
      expect((await verifyRoster(adminAddsToHost, { roomId: room, previous: v2 })).ok).toBe(false);

      // 4f. Delegated admin device (`d.cert`) and Admin's agent (`role: 'agent'`) and non-admin Dave MUST be rejected from signing rosters!
      const delegatedSigns = await buildSignedRoster(room, adminBDelegated, hostA.id, 3, v2.body.devices, {
        prev: v2, at: clock(), by: adminBDelegated.id, admins: [bobId, carolId], memberAdks: [aliceAdk],
      });
      expect((await verifyRoster(delegatedSigns, { roomId: room, previous: v2 })).ok).toBe(false);

      const agentSigns = await buildSignedRoster(room, adminBAgent, hostA.id, 3, v2.body.devices, {
        prev: v2, at: clock(), by: adminBAgent.id, admins: [bobId, carolId], memberAdks: [aliceAdk],
      });
      expect((await verifyRoster(agentSigns, { roomId: room, previous: v2 })).ok).toBe(false);

      const nonAdminSigns = await buildSignedRoster(room, regularD, hostA.id, 3, v2.body.devices, {
        prev: v2, at: clock(), by: regularD.id, admins: [bobId, carolId], memberAdks: [aliceAdk],
      });
      expect((await verifyRoster(nonAdminSigns, { roomId: room, previous: v2 })).ok).toBe(false);

      // 4g. Invalid `body.admins` shapes (host in admins, agent in admins, empty array [], unsorted, > MAX_ROOM_ADMINS):
      const hostInAdmins = await signRoster({ ...v2.body, version: 3, prev: await hashRosterBody(v2.body), at: clock(), admins: [aliceId] }, hostA.sign);
      expect((await verifyRoster(hostInAdmins, { roomId: room, previous: v2 })).ok).toBe(false);
      const agentInAdmins = await signRoster({ ...v2.body, version: 3, prev: await hashRosterBody(v2.body), at: clock(), admins: [bAgentMemberId] }, hostA.sign);
      expect((await verifyRoster(agentInAdmins, { roomId: room, previous: v2 })).ok).toBe(false);
      const emptyAdminsBody: RosterBody = { ...v2.body, version: 3, prev: await hashRosterBody(v2.body), at: clock(), admins: [] };
      const emptyAdminsArray: SignedRoster = { body: emptyAdminsBody, signature: await hostA.sign(emptyAdminsBody) };
      expect((await verifyRoster(emptyAdminsArray, { roomId: room, previous: v2 })).ok).toBe(false);
      const unsortedAdmins = await signRoster({
        ...v2.body, version: 3, prev: await hashRosterBody(v2.body), at: clock(),
        admins: [bobId, carolId].sort().reverse(),
      }, hostA.sign);
      expect((await verifyRoster(unsortedAdmins, { roomId: room, previous: v2 })).ok).toBe(false);
      const tooManyAdmins = await signRoster({
        ...v2.body, version: 3, prev: await hashRosterBody(v2.body), at: clock(),
        admins: Array.from({ length: MAX_ROOM_ADMINS + 1 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`),
      }, hostA.sign);
      expect((await verifyRoster(tooManyAdmins, { roomId: room, previous: v2 })).ok).toBe(false);

      // 4h. Admin CANNOT bootstrap VFS Epoch 1, and Admin CANNOT delegate-certify a device under Host or another Admin!
      const adminKr = new VfsKeyring({ roomId: room, selfDeviceId: adminB.id, selfEncVersion: 1, selfEncPrivateKey: adminB.encKeys.privateKey, sign: adminB.sign, now: clock });
      await expect(adminKr.bootstrapEpoch1(v2)).rejects.toThrow();
      const adminCertForHost = await signDelegatedEntry(adminB.sign, room, rogueUnderHost, adminB.id, {
        version: 2, hash: await hashRosterBody(v2.body),
      });
      const hostCertVerdict = await verifyDelegatedRosterEntry({ ...rogueUnderHost, cert: adminCertForHost }, v2, room);
      expect(hostCertVerdict.ok).toBe(false);
      const rogueUnderOtherAdmin: RosterEntry = { ...rogueUnderHost, memberId: carolId };
      const adminCertForOtherAdmin = await signDelegatedEntry(adminB.sign, room, rogueUnderOtherAdmin, adminB.id, {
        version: 2, hash: await hashRosterBody(v2.body),
      });
      expect((await verifyDelegatedRosterEntry({ ...rogueUnderOtherAdmin, cert: adminCertForOtherAdmin }, v2, room)).ok).toBe(false);

      // 4i. Compromised coordinator spoofing `status.adminIds`: `rosterMemberView` & `pageAdminIds` strictly follow verified `roster.body.admins`!
      const trustV1 = new TrustedDevices(v1);
      const spoofedStatus: RoomStatus = { ...st, adminIds: [daveId], roster: v1 };
      const viewV1 = rosterMemberView(spoofedStatus, trustV1, regularD.id);
      expect(viewV1.adminIds).toBeUndefined();
      expect(pageAdminIds(spoofedStatus, trustV1)).toBeUndefined();
      const trustV2 = new TrustedDevices(v2);
      const viewV2 = rosterMemberView({ ...st, adminIds: [daveId] }, trustV2, adminB.id);
      expect(viewV2.adminIds).toEqual([bobId, carolId].sort());
      expect(pageAdminIds({ ...st, adminIds: [daveId] }, trustV2)).toEqual([bobId, carolId].sort());
      expect(Boolean(canDeviceAdminRoster(v2.body, adminB.id))).toBe(true);
      expect(canDeviceAdminRoster(v2.body, adminBDelegated.id)).toBeUndefined();
      expect(canDeviceAdminRoster(v2.body, adminBAgent.id)).toBeUndefined();
      expect(canDeviceAdminRoster(v2.body, regularD.id)).toBeUndefined();
      expect(pageTrust(st, trustV2, adminB.id)).toMatchObject({ isAdmin: true, canAdminRoster: true });
      // When a legacy peer without `roomAdmins` is present, `canAdminRoster` is gated off while `isAdmin` stays true!
      const legacyStatus: RoomStatus = {
        ...st,
        devices: st.devices!.map(d => d.id === regularD.id ? { ...d, roomAdmins: undefined } : d),
      };
      const legacyTrust = pageTrust(legacyStatus, trustV2, adminB.id);
      expect(legacyTrust?.isAdmin).toBe(true);
      expect(legacyTrust?.canAdminRoster).toBeUndefined();

      // 4j. `buildNextHostRoster` with `asAdmin: true` preserves host & admin devices and ADKs byte-identically even when coordinator offers mutated entries!
      const mutatedStatus: RoomStatus = {
        ...st,
        devices: [
          ...st.devices!.map(d => d.id === hostA.id ? { ...d, wakeable: true as const } : d),
          { id: outsider.id, publicKey: outsider.publicKey, label: 'New', memberId: daveId, admittedAt: clock(), ...outEnc },
        ],
        memberAdks: [{ memberId: aliceId, adk: base64(crypto.getRandomValues(new Uint8Array(65)).buffer), by: hostA.id, sig: 'tampered' }],
      };
      const builtAdminRoster = await buildNextHostRoster(
        mutatedStatus,
        adminB.id,
        v2,
        adminB.sign,
        clock(),
        60_000,
        d => d.id === outsider.id ? { memberId: daveId, role: 'human' } : false,
        undefined,
        [],
        false,
        new Set(),
        () => undefined,
        [v1, v2],
        undefined,
        undefined,
        undefined,
        { asAdmin: true },
      );
      expect(builtAdminRoster).toBeDefined();
      expect(builtAdminRoster!.body.by).toBe(adminB.id);
      expect(builtAdminRoster!.body.host).toBe(hostA.id);
      expect(builtAdminRoster!.body.admins).toEqual([bobId, carolId].sort());
      expect(builtAdminRoster!.body.memberAdks).toEqual([aliceAdk]);
      expect(builtAdminRoster!.body.devices.find(d => d.id === hostA.id)).toEqual(eA);
      expect(builtAdminRoster!.body.devices.some(d => d.id === outsider.id)).toBe(true);
      expect((await verifyRoster(builtAdminRoster!, { roomId: room, previous: v2, expectedHostPin: hostA.id })).ok).toBe(true);
    } finally {
      lobby.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('5. Blocker 1a regression: tv:1 host transfer followed by admin publish before new host publishes verifies via fromHost chain and blocks fake-predecessor forgery', async () => {
    const dir = tempDir();
    let now = 1_750_000_000_000;
    const clock = () => (now += 100);
    const dbPath = join(dir, 'admission.sqlite');
    const lobby = new BrowserLobby(dbPath, {
      origin: testOrigin,
      relayUrl: 'ws://127.0.0.1:4320/api/relay/v1',
      relayEnabled: true,
      now: clock,
    });
    const db = new Database(dbPath, { readonly: true });

    try {
      const room = crypto.randomUUID();
      const hostA = await makeDevice(clock);
      const hostB = await makeDevice(clock);
      const adminC = await makeDevice(clock);
      const newcomerD = await makeDevice(clock);

      await hostA.send(lobby, 'create', room, { title: 'Transfer Then Admin Room', name: 'Alice', label: 'Alice' });
      await hostA.send(lobby, 'profile', room, await hostA.encPayload(room));
      const aliceId = (await hostA.status(lobby, room)).memberId!;
      const { memberId: bobId } = await admitPerson(lobby, room, hostA, hostB, 'Bob');
      const { memberId: carolId } = await admitPerson(lobby, room, hostA, adminC, 'Carol');

      const st = await hostA.status(lobby, room);
      const eA = entryFor(hostA, st, aliceId);
      const eB = entryFor(hostB, st, bobId);
      const eC = entryFor(adminC, st, carolId);

      // v1: Host A initial roster; v2: Host A promotes Carol to admin (standalone self-signed host roster).
      const v1 = await buildSignedRoster(room, hostA, hostA.id, 1, [eA, eB, eC], { at: clock() });
      await hostA.send(lobby, 'roster-publish', room, { roster: v1 });
      const v2 = await buildSignedRoster(room, hostA, hostA.id, 2, [eA, eB, eC], {
        prev: v1, at: clock(), admins: [carolId],
      });
      await hostA.send(lobby, 'set-admins', room, { adminIds: [carolId], roster: v2, expectedPrevVersion: 1 });

      // v3: Host A transfers host ownership to Host B (`tv: 1`, `by: undefined`, signed by Host A, NOT standalone!).
      const v3Transfer = await buildSignedRoster(room, hostA, hostB.id, 3, [eA, eB, eC], {
        prev: v2, at: clock(), transfer: true, admins: [carolId],
      });
      expect(v3Transfer.body.tv).toBe(1);
      expect(v3Transfer.body.by).toBeUndefined();
      await hostA.send(lobby, 'transfer-host', room, {
        memberId: bobId, roster: v3Transfer, expectedPrevVersion: 2,
      });

      // Before Host B publishes any self-signed roster, Admin Carol admits Newcomer D and publishes admin-signed v4!
      const { memberId: daveId } = await admitPerson(lobby, room, adminC, newcomerD, 'Dave');
      const stWithD = await adminC.status(lobby, room);
      const eD = entryFor(newcomerD, stWithD, daveId);
      const v4Admin = await buildSignedRoster(room, adminC, hostB.id, 4, [eA, eB, eC, eD], {
        prev: v3Transfer, at: clock(), by: adminC.id, admins: [carolId],
      });
      await adminC.send(lobby, 'roster-publish', room, { roster: v4Admin });

      // `findLastHostRosterVersion` MUST skip `v3Transfer` (`tv: 1`) and return `v2` (standalone self-signed host roster)!
      expect(findLastHostRosterVersion(db, room)).toBe(2);

      const fetchChain = (since: number, opts?: { fromHost?: true }) =>
        newcomerD.send(lobby, 'roster-chain', room, opts?.fromHost ? { since, fromHost: true } : { since });

      // Newcomer D joining with pre-transfer Host A pin walks v2 -> v3 (tv:1) -> v4 (by:adminC) and adopts hostB!
      const pinnedJoin = await verifyAdminTipFromHostChain({
        roomId: room, incoming: v4Admin, expectedHostPin: hostA.id, fetch: fetchChain, now: clock(),
      });
      expect(pinnedJoin.ok).toBe(true);
      if (pinnedJoin.ok) {
        expect(pinnedJoin.roster.body.version).toBe(4);
        expect(pinnedJoin.host).toBe(hostB.id);
        expect(pinnedJoin.handoffs.some(r => r.body.version === 2)).toBe(true);
        expect(pinnedJoin.handoffs.some(r => r.body.version === 3 && r.body.tv === 1)).toBe(true);
      }

      // Newcomer D joining TOFU (no expectedHostPin) also succeeds cleanly!
      const tofuJoin = await verifyAdminTipFromHostChain({
        roomId: room, incoming: v4Admin, fetch: fetchChain, now: clock(),
      });
      expect(tofuJoin.ok).toBe(true);
      if (tofuJoin.ok) {
        expect(tofuJoin.roster.body.version).toBe(4);
        expect(tofuJoin.host).toBe(hostB.id);
      }

      // Security negative: a malicious coordinator forging `evilHost -> tv:1(hostB, admins=[evilAdmin]) -> by:evilAdmin`
      // without Host B ever signing MUST be rejected when the newcomer pins `expectedHostPin: hostB.id`!
      const evilHost = await makeDevice(clock);
      const evilAdmin = await makeDevice(clock);
      const evilHostMember = crypto.randomUUID();
      const evilAdminMember = crypto.randomUUID();
      const evilHostEnc = await evilHost.encPayload(room);
      const evilAdminEnc = await evilAdmin.encPayload(room);
      const eEvilHost: RosterEntry = {
        id: evilHost.id, sign: evilHost.publicKey, ...evilHostEnc, memberId: evilHostMember, role: 'human', admittedAt: clock(),
      };
      const eEvilAdmin: RosterEntry = {
        id: evilAdmin.id, sign: evilAdmin.publicKey, ...evilAdminEnc, memberId: evilAdminMember, role: 'human', admittedAt: clock(),
      };
      const evilV1 = await buildSignedRoster(room, evilHost, evilHost.id, 1, [eEvilHost, eB, eEvilAdmin], {
        at: clock(), admins: [evilAdminMember],
      });
      const evilV2Transfer = await buildSignedRoster(room, evilHost, hostB.id, 2, [eEvilHost, eB, eEvilAdmin], {
        prev: evilV1, at: clock(), transfer: true, admins: [evilAdminMember],
      });
      const evilV3Admin = await buildSignedRoster(room, evilAdmin, hostB.id, 3, [eEvilHost, eB, eEvilAdmin], {
        prev: evilV2Transfer, at: clock(), by: evilAdmin.id, admins: [evilAdminMember],
      });
      const forgedRes = await verifyAdminTipFromHostChain({
        roomId: room,
        incoming: evilV3Admin,
        expectedHostPin: hostB.id,
        fetch: async () => ({ steps: [{ roster: evilV1 }, { roster: evilV2Transfer }, { roster: evilV3Admin }], complete: true }),
        now: clock(),
      });
      expect(forgedRes.ok).toBe(false);
    } finally {
      db.close();
      lobby.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('6. Blocker 1b regression: companion admin device added + >64 admin publishes survive history compaction, catchUpToRoster, and resumeRosterAnchor reload', async () => {
    let now = 1_750_000_000_000;
    const clock = () => (now += 100);
    const room = crypto.randomUUID();
    const hostA = await makeDevice(clock);
    const adminB1 = await makeDevice(clock);
    const adminB2 = await makeDevice(clock);
    const aliceId = crypto.randomUUID();
    const bobId = crypto.randomUUID();

    const makeEntry = async (dev: CryptoDevice, memberId: string): Promise<RosterEntry> => ({
      id: dev.id, sign: dev.publicKey, ...(await dev.encPayload(room)), memberId, role: 'human', admittedAt: clock(),
    });
    const eA = await makeEntry(hostA, aliceId);
    const eB1 = await makeEntry(adminB1, bobId);
    const eB2 = await makeEntry(adminB2, bobId);

    // v1: Host A initial (no admins); v2: Host A promotes Bob (only device B1 present).
    const v1 = await buildSignedRoster(room, hostA, hostA.id, 1, [eA, eB1], { at: clock() });
    const v2 = await buildSignedRoster(room, hostA, hostA.id, 2, [eA, eB1], { prev: v1, at: clock(), admins: [bobId] });

    const all: SignedRoster[] = [v1, v2];
    let prev = v2;
    // v3..v6: signed by B1.
    for (let v = 3; v <= 6; v++) {
      const next = await buildSignedRoster(room, adminB1, hostA.id, v, [eA, eB1], {
        prev, at: clock(), by: adminB1.id, admins: [bobId],
      });
      all.push(next);
      prev = next;
    }
    // v7: B1 adds companion device B2 under admin member Bob.
    const v7AddB2 = await buildSignedRoster(room, adminB1, hostA.id, 7, [eA, eB1, eB2], {
      prev, at: clock(), by: adminB1.id, admins: [bobId],
    });
    all.push(v7AddB2);
    prev = v7AddB2;

    // v8..v76: >64 consecutive rosters signed by companion device B2!
    for (let v = 8; v <= 76; v++) {
      const next = await buildSignedRoster(room, adminB2, hostA.id, v, [eA, eB1, eB2], {
        prev, at: clock(), by: adminB2.id, admins: [bobId],
      });
      all.push(next);
      prev = next;
    }

    // 6a. Direct compaction (`trimRosterHistoryPreservingHandoffs` + `resumeRosterAnchor`) preserves v2 AND (v6, v7)!
    const trimmed = trimRosterHistoryPreservingHandoffs(all, 64);
    expect(trimmed.length).toBeLessThanOrEqual(64);
    expect(trimmed.some(r => r.body.version === 2 && r.body.by === undefined)).toBe(true);
    expect(trimmed.some(r => r.body.version === 6)).toBe(true);
    expect(trimmed.some(r => r.body.version === 7)).toBe(true);
    expect(trimmed.at(-1)!.body.version).toBe(76);
    const resumed = await resumeRosterAnchor({
      roomId: room, history: trimmed, anchorHost: hostA.id, linkPin: hostA.id,
    });
    expect(resumed.roster?.body.version).toBe(76);
    expect(resumed.host).toBe(hostA.id);

    // 6b. Peer anchored at v1 (before Bob was promoted!) catches up to v76 via `catchUpToRoster`, saves
    //     `[v1, ...handoffs, before, reached]`, compacts, and reloads cleanly with `resumeRosterAnchor`!
    const caughtUp = await catchUpToRoster({
      roomId: room,
      anchor: v1,
      anchorHost: hostA.id,
      target: prev,
      fetch: async since => ({
        steps: all.filter(r => r.body.version > since && r.body.version <= since + 25).map(roster => ({ roster })),
        complete: since + 25 >= prev.body.version,
      }),
      now: clock(),
    });
    expect(caughtUp.reached?.body.version).toBe(76);
    expect(caughtUp.handoffs?.some(r => r.body.version === 2)).toBe(true);
    expect(caughtUp.handoffs?.some(r => r.body.version === 7)).toBe(true);

    const savedAfterCatchUp = trimRosterHistoryPreservingHandoffs(
      [v1, ...(caughtUp.handoffs ?? []), ...(caughtUp.before ? [caughtUp.before] : []), caughtUp.reached!]
        .filter((r, i, arr) => arr.findIndex(x => x.body.version === r.body.version) === i),
      64,
    );
    const resumedAfterCatchUp = await resumeRosterAnchor({
      roomId: room, history: savedAfterCatchUp, anchorHost: hostA.id, linkPin: hostA.id,
    });
    expect(resumedAfterCatchUp.roster?.body.version).toBe(76);
    expect(resumedAfterCatchUp.host).toBe(hostA.id);

    // `verifiedPriorHosts` accurately records B1 active from v2 and companion B2 active from v7!
    const hostChain = verifiedPriorHosts({ roster: caughtUp.reached!, history: savedAfterCatchUp });
    expect(hostChain.currentAdminFromVersion?.[adminB1.id]).toBe(2);
    expect(hostChain.currentAdminFromVersion?.[adminB2.id]).toBe(7);
  });

  test('7. Blocker 2 regression: active non-delegated human admin invariant across verifyRoster, nextHostRoster, buildNextHostRoster, and lobby roster-publish', async () => {
    const dir = tempDir();
    let now = 1_750_000_000_000;
    const clock = () => (now += 100);
    const dbPath = join(dir, 'admission.sqlite');
    const lobby = new BrowserLobby(dbPath, {
      origin: testOrigin,
      relayUrl: 'ws://127.0.0.1:4320/api/relay/v1',
      relayEnabled: true,
      now: clock,
    });
    const db = new Database(dbPath, { readonly: true });

    try {
      const room = crypto.randomUUID();
      const hostA = await makeDevice(clock);
      const adminB = await makeDevice(clock);
      const adminC = await makeDevice(clock);
      const delegatedD = await makeDevice(clock);

      await hostA.send(lobby, 'create', room, { title: 'Active Admin Only Room', name: 'Alice', label: 'Alice' });
      await hostA.send(lobby, 'profile', room, await hostA.encPayload(room));
      const aliceId = (await hostA.status(lobby, room)).memberId!;
      const { memberId: bobId } = await admitPerson(lobby, room, hostA, adminB, 'Bob');
      const { memberId: carolId } = await admitPerson(lobby, room, hostA, adminC, 'Carol');

      const st = await hostA.status(lobby, room);
      const eA = entryFor(hostA, st, aliceId);
      const eB = entryFor(adminB, st, bobId);
      const eC = entryFor(adminC, st, carolId);

      const v1 = await buildSignedRoster(room, hostA, hostA.id, 1, [eA, eB, eC], { at: clock() });
      await hostA.send(lobby, 'roster-publish', room, { roster: v1 });
      const v2 = await buildSignedRoster(room, hostA, hostA.id, 2, [eA, eB, eC], {
        prev: v1, at: clock(), admins: [bobId, carolId],
      });
      await hostA.send(lobby, 'set-admins', room, {
        adminIds: [bobId, carolId], roster: v2, expectedPrevVersion: 1,
      });

      // 7a. `verifyRoster` MUST reject `body.admins` naming a member whose only device is in `body.waiting`!
      const eBWaiting: RosterEntry = {
        id: eB.id, sign: eB.sign, enc: eB.enc, encVersion: eB.encVersion, encSig: eB.encSig,
        memberId: bobId, role: 'human', admittedAt: eB.admittedAt,
      };
      const badWaitingAdmin = await buildSignedRoster(room, hostA, hostA.id, 3, [eA, eC], {
        prev: v2, at: clock(), waiting: [eBWaiting], admins: [bobId, carolId],
      });
      expect((await verifyRoster(badWaitingAdmin, { roomId: room, previous: v2 })).ok).toBe(false);

      // 7b. `verifyRoster` MUST reject `body.admins` naming a member whose only active device has `cert` (delegated)!
      const daveId = crypto.randomUUID();
      const dEnc = await delegatedD.encPayload(room);
      const dBase: RosterEntry = {
        id: delegatedD.id, sign: delegatedD.publicKey, ...dEnc, memberId: daveId, role: 'human', admittedAt: clock(),
      };
      const dCert = await signDelegatedEntry(hostA.sign, room, dBase, hostA.id, {
        version: 2, hash: await hashRosterBody(v2.body),
      });
      const badCertOnlyAdmin = await buildSignedRoster(room, hostA, hostA.id, 3, [eA, eB, eC, { ...dBase, cert: dCert }], {
        prev: v2, at: clock(), admins: [bobId, carolId, daveId],
      });
      expect((await verifyRoster(badCertOnlyAdmin, { roomId: room, previous: v2 })).ok).toBe(false);

      // 7c. Both `nextHostRoster` (browser) and `buildNextHostRoster` (desktop) strip Bob from `body.admins` when
      //     Bob rotates to `encVersion: 2` without submitting a new `cap` covering `encVersion: 2` (so `splitByCapability`
      //     moves Bob's device into `body.waiting`), matching `verifyRoster`!
      const bobEnc2Keys = await generateEncKeyPair(true);
      const bobEnc2 = await exportRawPublicKey(bobEnc2Keys.publicKey);
      const bobEnc2Sig = await signEncBinding(adminB.sign, { room, deviceId: adminB.id, enc: bobEnc2, encVersion: 2 });
      const statusBobWaiting: RoomStatus = {
        ...st,
        devices: st.devices!.map(d => d.id === adminB.id ? { ...d, enc: bobEnc2, encVersion: 2, encSig: bobEnc2Sig, cap: undefined } : d),
      };
      const browserNext = await nextHostRoster({
        roomId: room,
        deviceId: hostA.id,
        now: clock(),
        status: statusBobWaiting,
        current: v2,
        kept: [v1, v2],
        refreshMs: 60_000,
        lastCheck: undefined,
        trust: () => new TrustedDevices(v2),
        vouches: () => [],
        vouchHolds: () => false,
        savePinnedVouches: async () => {},
        encBindingCache: new Map(),
        stats: { encVerify: 0, canonicalCompare: 0 },
        ownCapability: async () => eA.cap!,
        signFn: hostA.sign,
      });
      expect(browserNext.roster?.body.waiting?.some(d => d.id === adminB.id)).toBe(true);
      expect(browserNext.roster?.body.admins).toEqual([carolId]);
      expect((await verifyRoster(browserNext.roster!, { roomId: room, previous: v2 })).ok).toBe(true);

      const desktopNext = await buildNextHostRoster(
        statusBobWaiting, hostA.id, v2, hostA.sign, clock(), 60_000, () => false, undefined, [], false, new Set(), () => undefined, [v1, v2],
      );
      expect(desktopNext?.body.waiting?.some(d => d.id === adminB.id)).toBe(true);
      expect(desktopNext?.body.admins).toEqual([carolId]);
      expect((await verifyRoster(desktopNext!, { roomId: room, previous: v2 })).ok).toBe(true);

      // 7d. On `BrowserLobby`, publishing a roster that drops ACTIVE admin Carol via `roster-publish` MUST fail 400!
      const dropActiveCarol = await buildSignedRoster(room, hostA, hostA.id, 3, [eA, eB, eC], {
        prev: v2, at: clock(), admins: [bobId],
      });
      await expect(hostA.send(lobby, 'roster-publish', room, { roster: dropActiveCarol })).rejects.toMatchObject({ status: 400 });

      // 7e. Publishing `desktopNext` (where Bob moved to `waiting` and was legitimately dropped from `body.admins`)
      //     MUST succeed on `roster-publish` (no 400 deadlock!) and atomically sync `room.admins` to `[carolId]`
      //     without emitting a spurious `admins.update` audit row!
      const auditCountBefore = listRoomAuditEntries(db, room, { limit: 200 }).entries.filter(e => e.action === 'admins.update').length;
      await hostA.send(lobby, 'roster-publish', room, { roster: desktopNext! });
      expect((await hostA.status(lobby, room)).adminIds).toEqual([carolId]);
      const auditCountAfter = listRoomAuditEntries(db, room, { limit: 200 }).entries.filter(e => e.action === 'admins.update').length;
      expect(auditCountAfter).toBe(auditCountBefore);
    } finally {
      db.close();
      lobby.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('8. Blocker 3 regression: non-host admin cannot decide host/other-admin companion requests, and transfer-host rejects unchecked admin mutations', async () => {
    const dir = tempDir();
    let now = 1_750_000_000_000;
    const clock = () => (now += 100);
    const dbPath = join(dir, 'admission.sqlite');
    const lobby = new BrowserLobby(dbPath, {
      origin: testOrigin,
      relayUrl: 'ws://127.0.0.1:4320/api/relay/v1',
      relayEnabled: true,
      now: clock,
    });

    try {
      const room = crypto.randomUUID();
      const hostA = await makeDevice(clock);
      const adminB = await makeDevice(clock);
      const adminC = await makeDevice(clock);
      const regularD = await makeDevice(clock);
      const nextHostE = await makeDevice(clock);
      const erinCompanion = await makeDevice(clock);
      const adminCCompanion = await makeDevice(clock);
      const regularCompanion = await makeDevice(clock);

      await hostA.send(lobby, 'create', room, { title: 'Companion & Transfer Guards', name: 'Alice', label: 'Alice' });
      await hostA.send(lobby, 'profile', room, await hostA.encPayload(room));
      const aliceId = (await hostA.status(lobby, room)).memberId!;
      const { memberId: bobId } = await admitPerson(lobby, room, hostA, adminB, 'Bob');
      const { memberId: carolId } = await admitPerson(lobby, room, hostA, adminC, 'Carol');
      const { memberId: daveId } = await admitPerson(lobby, room, hostA, regularD, 'Dave');
      const { memberId: erinId } = await admitPerson(lobby, room, hostA, nextHostE, 'Erin');

      // Enable hostApprovesDevices so companion link requests from non-privileged members queue as pending `requests`.
      await hostA.send(lobby, 'settings', room, { hostApprovesDevices: true });

      const linkCompanionPending = async (owner: CryptoDevice, companion: CryptoDevice, ownerName: string) => {
        const secret = randomBytes(32);
        const pairing = secret.toString('base64url');
        const proof = createHmac('sha256', secret).update(pairingMessage(room, companion.publicKey, owner.id)).digest('hex');
        await companion.send(lobby, 'request', room, {
          kind: 'companion', name: ownerName, label: APP_DEVICE_LABEL, pairing: proof,
        });
        const linkAns = await owner.send(lobby, 'link', room, { pairing });
        expect(linkAns.admitted).toBe(false);
      };

      // Queue pending linked companion requests for Carol (soon Admin), Dave (regular), and Erin (soon Host).
      await linkCompanionPending(adminC, adminCCompanion, 'Carol');
      await linkCompanionPending(regularD, regularCompanion, 'Dave');
      await linkCompanionPending(nextHostE, erinCompanion, 'Erin');

      const st = await hostA.status(lobby, room);
      const eA = entryFor(hostA, st, aliceId);
      const eB = entryFor(adminB, st, bobId);
      const eC = entryFor(adminC, st, carolId);
      const eD = entryFor(regularD, st, daveId);
      const eE = entryFor(nextHostE, st, erinId);
      const v1 = await buildSignedRoster(room, hostA, hostA.id, 1, [eA, eB, eC, eD, eE], { at: clock() });
      await hostA.send(lobby, 'roster-publish', room, { roster: v1 });
      const v2 = await buildSignedRoster(room, hostA, hostA.id, 2, [eA, eB, eC, eD, eE], {
        prev: v1, at: clock(), admins: [bobId, carolId],
      });
      await hostA.send(lobby, 'set-admins', room, {
        adminIds: [bobId, carolId], roster: v2, expectedPrevVersion: 1,
      });

      const pendingSt = await adminB.status(lobby, room);
      const carolCompReq = pendingSt.requests!.find(r => r.device.id === adminCCompanion.id)!;
      const daveCompReq = pendingSt.requests!.find(r => r.device.id === regularCompanion.id)!;
      const erinCompReq = pendingSt.requests!.find(r => r.device.id === erinCompanion.id)!;
      expect(carolCompReq.linkedMemberId).toBe(carolId);
      expect(daveCompReq.linkedMemberId).toBe(daveId);
      expect(erinCompReq.linkedMemberId).toBe(erinId);

      // 8a. Admin B CANNOT admit OR decline/block another Admin's (Carol's) companion request!
      await expect(adminB.send(lobby, 'decide', room, { requestId: carolCompReq.id, admit: true })).rejects.toMatchObject({ status: 403 });
      await expect(adminB.send(lobby, 'decide', room, { requestId: carolCompReq.id, admit: false, block: true })).rejects.toMatchObject({ status: 403 });

      // Admin B CAN still decide Regular D's companion device request!
      await adminB.send(lobby, 'decide', room, { requestId: daveCompReq.id, admit: true });

      // 8b. `transfer-host` from Host A to Erin MUST reject rosters that silently add Dave or silently drop active Admin C!
      const badAddAdminOnTransfer = await buildSignedRoster(room, hostA, nextHostE.id, 3, [eA, eB, eC, eD, eE], {
        prev: v2, at: clock(), transfer: true, admins: [bobId, carolId, daveId],
      });
      await expect(hostA.send(lobby, 'transfer-host', room, {
        memberId: erinId, roster: badAddAdminOnTransfer, expectedPrevVersion: 2,
      })).rejects.toMatchObject({ status: 400 });

      const badDropAdminOnTransfer = await buildSignedRoster(room, hostA, nextHostE.id, 3, [eA, eB, eC, eD, eE], {
        prev: v2, at: clock(), transfer: true, admins: [bobId],
      });
      await expect(hostA.send(lobby, 'transfer-host', room, {
        memberId: erinId, roster: badDropAdminOnTransfer, expectedPrevVersion: 2,
      })).rejects.toMatchObject({ status: 400 });

      // Valid `transfer-host` to Erin preserves active admins `[bobId, carolId]`!
      const goodTransfer = await buildSignedRoster(room, hostA, nextHostE.id, 3, [eA, eB, eC, eD, eE], {
        prev: v2, at: clock(), transfer: true, admins: [bobId, carolId],
      });
      await hostA.send(lobby, 'transfer-host', room, {
        memberId: erinId, roster: goodTransfer, expectedPrevVersion: 2,
      });
      const afterTransfer = await nextHostE.status(lobby, room);
      expect(afterTransfer.ownerId).toBe(erinId);
      expect(afterTransfer.adminIds).toEqual([bobId, carolId].sort());

      // 8c. Now Erin IS the host (`erinCompReq.linkedMemberId === room.ownerId`): Admin B CANNOT admit OR decline/block Host's companion!
      await expect(adminB.send(lobby, 'decide', room, { requestId: erinCompReq.id, admit: true })).rejects.toMatchObject({ status: 403 });
      await expect(adminB.send(lobby, 'decide', room, { requestId: erinCompReq.id, admit: false, block: true })).rejects.toMatchObject({ status: 403 });

      // Host Erin CAN decide both Host's and Admin Carol's companion requests!
      await nextHostE.send(lobby, 'decide', room, { requestId: erinCompReq.id, admit: true });
      await nextHostE.send(lobby, 'decide', room, { requestId: carolCompReq.id, admit: true });
    } finally {
      lobby.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('9. Blocker 4 & Parity #5 regression: CAS routing predicate distinguishes explicit set-admins from departed/waiting admin drops, and desktop buildNextHostRoster folds admin own ADK', async () => {
    let now = 1_750_000_000_000;
    const clock = () => (now += 100);
    const room = crypto.randomUUID();
    const hostA = await makeDevice(clock);
    const adminB = await makeDevice(clock);
    const adminC = await makeDevice(clock);
    const bobDelegated = await makeDevice(clock);
    const aliceId = crypto.randomUUID();
    const bobId = crypto.randomUUID();
    const carolId = crypto.randomUUID();

    const makeEntry = async (dev: CryptoDevice, memberId: string): Promise<RosterEntry> => ({
      id: dev.id, sign: dev.publicKey, ...(await dev.encPayload(room)), memberId, role: 'human', admittedAt: clock(),
    });
    const eA = await makeEntry(hostA, aliceId);
    const eB = await makeEntry(adminB, bobId);
    const eC = await makeEntry(adminC, carolId);

    const v1 = await buildSignedRoster(room, hostA, hostA.id, 1, [eA, eB, eC], { at: clock() });
    const v2PromoteB = await buildSignedRoster(room, hostA, hostA.id, 2, [eA, eB, eC], {
      prev: v1, at: clock(), admins: [bobId],
    });
    const v3DemoteActiveB = await buildSignedRoster(room, hostA, hostA.id, 3, [eA, eB, eC], {
      prev: v2PromoteB, at: clock(),
    });
    const v3DropDepartedB = await buildSignedRoster(room, hostA, hostA.id, 3, [eA, eC], {
      prev: v2PromoteB, at: clock(),
      removed: [{ id: adminB.id, at: clock(), revoked: false, cut: true, memberId: bobId, person: true }],
    });
    const eBWaiting: RosterEntry = {
      id: eB.id, sign: eB.sign, enc: eB.enc, encVersion: eB.encVersion, encSig: eB.encSig,
      memberId: bobId, role: 'human', admittedAt: eB.admittedAt,
    };
    const v3DropWaitingB = await buildSignedRoster(room, hostA, hostA.id, 3, [eA, eC], {
      prev: v2PromoteB, at: clock(), waiting: [eBWaiting],
    });
    const bDelBase = await makeEntry(bobDelegated, bobId);
    const bDelCert = await signDelegatedEntry(hostA.sign, room, bDelBase, hostA.id, {
      version: 2, hash: await hashRosterBody(v2PromoteB.body),
    });
    const v3DropCertOnlyB = await buildSignedRoster(room, hostA, hostA.id, 3, [eA, eC, { ...bDelBase, cert: bDelCert }], {
      prev: v2PromoteB, at: clock(),
    });
    const v3TransferToB = await buildSignedRoster(room, hostA, adminB.id, 3, [eA, eB, eC], {
      prev: v2PromoteB, at: clock(), transfer: true,
    });
    const v3AdminSigned = await buildSignedRoster(room, adminB, hostA.id, 3, [eA, eB, eC], {
      prev: v2PromoteB, at: clock(), by: adminB.id, admins: [bobId],
    });

    // 9a. `isSetAdminsCasCandidate` (shared by browser `roster-publish.ts` and desktop `browser-agent.ts`):
    expect(isSetAdminsCasCandidate(v1, v2PromoteB)).toBe(true);
    expect(isSetAdminsCasCandidate(v2PromoteB, v3DemoteActiveB)).toBe(true);
    expect(isSetAdminsCasCandidate(v2PromoteB, v3DropDepartedB)).toBe(false);
    expect(isSetAdminsCasCandidate(v2PromoteB, v3DropWaitingB)).toBe(false);
    expect(isSetAdminsCasCandidate(v2PromoteB, v3DropCertOnlyB)).toBe(false);
    expect(isSetAdminsCasCandidate(v2PromoteB, v3TransferToB)).toBe(false);
    expect(isSetAdminsCasCandidate(v2PromoteB, v3AdminSigned)).toBe(false);

    // 9b. Desktop `buildNextHostRoster(..., { asAdmin: true })` folds Admin B's own newly registered ADK when absent,
    //     while ignoring tampered Host A / Admin C ADKs and preserving already-published protected ADKs!
    const aliceAdk = await signMemberAdk(hostA.sign, room, aliceId, base64(crypto.getRandomValues(new Uint8Array(65)).buffer), hostA.id);
    const bobAdk = await signMemberAdk(adminB.sign, room, bobId, base64(crypto.getRandomValues(new Uint8Array(65)).buffer), adminB.id);
    const carolAdk = await signMemberAdk(adminC.sign, room, carolId, base64(crypto.getRandomValues(new Uint8Array(65)).buffer), adminC.id);
    const v2WithAliceAdk = await buildSignedRoster(room, hostA, hostA.id, 2, [eA, eB, eC], {
      prev: v1, at: clock(), admins: [bobId, carolId], memberAdks: [aliceAdk],
    });
    const statusForDesktopAdmin: RoomStatus = {
      roomId: room,
      title: 'Desktop ADK Parity',
      epoch: '1',
      hostOnline: false,
      deviceId: adminB.id,
      ownerId: aliceId,
      adminIds: [bobId, carolId],
      memberId: bobId,
      members: [
        { id: aliceId, name: 'Alice', role: 'human' },
        { id: bobId, name: 'Bob', role: 'human' },
        { id: carolId, name: 'Carol', role: 'human' },
      ],
      devices: [eA, eB, eC].map(d => ({
        id: d.id, publicKey: d.sign, label: d.memberId, memberId: d.memberId, admittedAt: d.admittedAt ?? clock(),
        enc: d.enc, encVersion: d.encVersion, encSig: d.encSig, cap: d.cap, hostFailover: true, roomAdmins: true,
      })),
      memberAdks: [
        // Tampered Alice ADK & newly offered Carol ADK must be ignored; Bob's own absent ADK MUST be folded in!
        { ...aliceAdk, adk: base64(crypto.getRandomValues(new Uint8Array(65)).buffer) },
        bobAdk,
        carolAdk,
      ],
    };
    const desktopAdminRoster = await buildNextHostRoster(
      statusForDesktopAdmin,
      adminB.id,
      v2WithAliceAdk,
      adminB.sign,
      clock(),
      60_000,
      () => false,
      undefined,
      [],
      false,
      new Set(),
      () => undefined,
      [v1, v2WithAliceAdk],
      undefined,
      undefined,
      undefined,
      { asAdmin: true },
    );
    expect(desktopAdminRoster).toBeDefined();
    expect(desktopAdminRoster!.body.by).toBe(adminB.id);
    expect(desktopAdminRoster!.body.memberAdks).toEqual([aliceAdk, bobAdk].sort((a, b) => a.memberId.localeCompare(b.memberId)));
    expect((await verifyRoster(desktopAdminRoster!, { roomId: room, previous: v2WithAliceAdk, expectedHostPin: hostA.id })).ok).toBe(true);
  });
});
