import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deviceCodeRequest, linkCandidates, newDeviceCodeAsk } from '../../src/browser/device-code';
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
  signEncBinding,
  signRoster,
  type RosterBody,
  type RosterEntry,
  type SignedRoster,
} from '../../src/browser/relay-crypto';
import { signDelegatedEntry, signDeviceCapability } from '../../src/browser/roster-crypto';
import { verifyRoomAuditChain } from '../../src/browser/room-audit-chain';
import { BrowserLobby } from './lobby';
import { reconcileRoomHosts, roomsCli } from './rooms';
import { getRoomRoster, listRoomAuditEntries, openAdmission, saveRoom, type StoredRoomProjection } from './store';
import { executeTestCommand, testOrigin } from './test-client';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'meshrooms-host-transfer-'));
}

async function makeDevice(clock = () => Date.now(), origin = testOrigin) {
  const signKeys = (await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const encKeys = await generateEncKeyPair(false);
  const publicKey = base64(await crypto.subtle.exportKey('raw', signKeys.publicKey));
  const enc = await exportRawPublicKey(encKeys.publicKey);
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

  const encPayload = async (roomId: string, hostFailover = true) => {
    const encSig = await signEncBinding(sign, { room: roomId, deviceId: id, enc, encVersion: 1 });
    const cap = await signDeviceCapability(sign, { room: roomId, deviceId: id, enc, encVersion: 1, at: clock() });
    return { enc, encVersion: 1, encSig, cap, ...(hostFailover ? { hostFailover: true as const } : {}) };
  };

  const send = async (lobby: BrowserLobby, action: Command['action'], roomId: string, payload: Record<string, unknown> = {}) =>
    (await executeTestCommand(lobby, await signed(action, roomId, payload))) as Record<string, unknown>;

  const status = async (lobby: BrowserLobby, roomId: string) =>
    (await send(lobby, 'status', roomId, { session })) as RoomStatus;

  return { id, publicKey, enc, session, sign, signed, encPayload, send, status };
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
  options: { prev?: SignedRoster; at: number; transfer?: boolean; memberJoins?: { id: string; at: number }[] },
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
    removed: [],
    memberJoins: joins,
  };
  return signRoster(body, signer.sign, options.transfer ? { transfer: true } : undefined);
}

describe('coordinator atomic transfer-host & anti-split-brain invariants', () => {
  test('rostered room: rejects bare transfer-host (426), rejects cross-member roster-publish (400), commits atomic tv:1 transfer-host with idempotent receipt retry, and lets new host publish v3 + edit settings', async () => {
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
      const hostA2 = await makeDevice(clock);
      const humanB = await makeDevice(clock);

      await hostA.send(lobby, 'create', room, {
        title: 'Atomic Room',
        name: 'Ada',
        label: 'Desktop',
        ...(await hostA.encPayload(room)),
      });
      await humanB.send(lobby, 'request', room, {
        name: 'Bia',
        label: 'Laptop',
        kind: 'person',
        ...(await humanB.encPayload(room)),
      });
      const reqB = (await hostA.status(lobby, room)).requests![0]!;
      await hostA.send(lobby, 'decide', room, { requestId: reqB.id, admit: true });

      const statusPreV1 = await hostA.status(lobby, room);
      const memberA = statusPreV1.memberId!;
      const memberB = (await humanB.status(lobby, room)).memberId!;

      // Before v1 genesis roster exists in a live relay room, bare transfer-host is rejected with 409 roster-required.
      await expect(hostA.send(lobby, 'transfer-host', room, { memberId: memberB })).rejects.toMatchObject({
        status: 409,
        code: 'roster-required',
      });
      expect((await hostA.status(lobby, room)).ownerId).toBe(memberA);

      // Link secondary host device hostA2 under memberA via device code so we can verify same-member #494 failover stays allowed.
      const askA2 = newDeviceCodeAsk(clock());
      await hostA2.send(lobby, 'request', room, {
        kind: 'companion',
        name: 'Ada',
        label: 'Phone',
        ...(await deviceCodeRequest(askA2, room, hostA2.publicKey)),
        ...(await hostA2.encPayload(room)),
      });
      const listedCodes = (await hostA.send(lobby, 'link', room, { codeRequests: true })) as { codeRequests?: unknown };
      const matched = await linkCandidates(askA2.code, room, listedCodes.codeRequests, clock());
      await hostA.send(lobby, 'link', room, { lookups: matched!.lookups });

      const statusWithAll = await hostA.status(lobby, room);
      const entryA1 = entryFor(hostA, statusWithAll, memberA);
      const entryA2 = entryFor(hostA2, statusWithAll, memberA);
      const entryB = entryFor(humanB, statusWithAll, memberB);

      // Publish v1 genesis roster hosted by hostA.
      const v1 = await buildSignedRoster(room, hostA, hostA.id, 1, [entryA1, entryA2, entryB], { at: clock() });
      await hostA.send(lobby, 'roster-publish', room, { roster: v1 });

      // 1. Bare transfer-host on a rostered room MUST be rejected with HTTP 426 and ZERO DB mutation.
      const auditBefore426 = listRoomAuditEntries(db, room, { limit: 200 }).headSeq;
      await expect(hostA.send(lobby, 'transfer-host', room, { memberId: memberB })).rejects.toMatchObject({
        status: 426,
        code: UPGRADE_REQUIRED,
      });
      expect(db.query('SELECT owner_id FROM rooms WHERE id=?').get(room)).toEqual({ owner_id: memberA });
      expect(getRoomRoster<SignedRoster>(db, room)?.body.version).toBe(1);
      expect(listRoomAuditEntries(db, room, { limit: 200 }).headSeq).toBe(auditBefore426);

      // 2. Cross-member tv:1 (and legacy non-tv:1) host transfer via roster-publish MUST be rejected with 400.
      const crossTransferV2 = await buildSignedRoster(room, hostA, humanB.id, 2, [entryA1, entryA2, entryB], {
        prev: v1,
        at: clock(),
        transfer: true,
      });
      const legacyCrossV2 = await buildSignedRoster(room, hostA, humanB.id, 2, [entryA1, entryA2, entryB], {
        prev: v1,
        at: clock(),
        transfer: false,
      });
      await expect(hostA.send(lobby, 'roster-publish', room, { roster: crossTransferV2 })).rejects.toMatchObject({
        status: 400,
      });
      await expect(hostA.send(lobby, 'roster-publish', room, { roster: legacyCrossV2 })).rejects.toMatchObject({
        status: 400,
      });
      expect(getRoomRoster<SignedRoster>(db, room)?.body.version).toBe(1);

      // 3. Same-member #494 host failover via roster-publish STILL succeeds (hostA2 takes host for memberA at v2).
      const failoverV2 = await buildSignedRoster(room, hostA2, hostA2.id, 2, [entryA1, entryA2, entryB], {
        prev: v1,
        at: clock(),
      });
      await hostA2.send(lobby, 'roster-publish', room, { roster: failoverV2 });
      expect(getRoomRoster<SignedRoster>(db, room)?.body.host).toBe(hostA2.id);

      // 4. Stale expectedPrevVersion on transfer-host returns 409 stale-roster with ZERO DB mutation.
      await expect(
        hostA2.send(lobby, 'transfer-host', room, {
          memberId: memberB,
          roster: crossTransferV2,
          expectedPrevVersion: 1,
        }),
      ).rejects.toMatchObject({ status: 409, code: 'stale-roster' });
      expect(db.query('SELECT owner_id FROM rooms WHERE id=?').get(room)).toEqual({ owner_id: memberA });
      expect(getRoomRoster<SignedRoster>(db, room)?.body.version).toBe(2);

      // 5. Non-tv:1 roster on transfer-host is rejected with 400.
      const nonTvTransferV3 = await buildSignedRoster(room, hostA2, humanB.id, 3, [entryA1, entryA2, entryB], {
        prev: failoverV2,
        at: clock(),
        transfer: false,
      });
      await expect(
        hostA2.send(lobby, 'transfer-host', room, {
          memberId: memberB,
          roster: nonTvTransferV3,
          expectedPrevVersion: 2,
        }),
      ).rejects.toMatchObject({ status: 400 });

      // 6. Atomic signed tv:1 transfer-host (v2 -> v3, hostA2 -> humanB) commits BOTH room_rosters AND room.ownerId atomically!
      const atomicV3 = await buildSignedRoster(room, hostA2, humanB.id, 3, [entryA1, entryA2, entryB], {
        prev: failoverV2,
        at: clock(),
        transfer: true,
      });
      const transferCmdId = crypto.randomUUID();
      const signedTransfer = await hostA2.signed(
        'transfer-host',
        room,
        { memberId: memberB, roster: atomicV3, expectedPrevVersion: 2 },
        transferCmdId,
      );
      const transferRes = (await executeTestCommand(lobby, signedTransfer)) as { roster?: SignedRoster };
      expect(transferRes.roster?.signature).toBe(atomicV3.signature);

      // Idempotent retry of exact same command id returns cached { roster: atomicV3 } instead of 409 stale-roster!
      const retryRes = (await executeTestCommand(lobby, signedTransfer)) as { roster?: SignedRoster };
      expect(retryRes.roster?.signature).toBe(atomicV3.signature);

      // Verify SQLite atomic parity: rooms.owner_id, room_devices.is_host, room_rosters, and audit log all agree!
      expect(db.query('SELECT owner_id FROM rooms WHERE id=?').get(room)).toEqual({ owner_id: memberB });
      expect(getRoomRoster<SignedRoster>(db, room)?.signature).toBe(atomicV3.signature);
      expect(
        db.query('SELECT is_host FROM room_devices WHERE room_id=? AND device_id=? AND retired=0').get(room, humanB.id),
      ).toEqual({ is_host: 1 });
      expect(
        db.query('SELECT is_host FROM room_devices WHERE room_id=? AND device_id=? AND retired=0').get(room, hostA.id),
      ).toEqual({ is_host: 0 });
      expect(
        db.query('SELECT is_host FROM room_devices WHERE room_id=? AND device_id=? AND retired=0').get(room, hostA2.id),
      ).toEqual({ is_host: 0 });

      // Old host loses host powers immediately; new host immediately publishes v4 AND edits room settings!
      await expect(hostA2.send(lobby, 'settings', room, { floor: 'open' })).rejects.toMatchObject({ status: 403 });
      await humanB.send(lobby, 'settings', room, { floor: 'open' });
      expect((await hostA.status(lobby, room)).settings?.floor).toBe('open');
      const v4ByB = await buildSignedRoster(room, humanB, humanB.id, 4, [entryA1, entryA2, entryB], {
        prev: atomicV3,
        at: clock(),
      });
      const v4Res = (await humanB.send(lobby, 'roster-publish', room, { roster: v4ByB })) as { roster?: SignedRoster };
      expect(v4Res.roster?.signature).toBe(v4ByB.signature);

      // Hash-chained audit log verifies end to end across both roster.publish and host.transfer entries.
      const audit = (await humanB.send(lobby, 'audit-list', room, { limit: 200 })) as RoomAuditListResult;
      const chain = await verifyRoomAuditChain(audit.entries, { seq: audit.anchorSeq, hash: audit.anchorHash, roomId: room });
      expect(chain.ok).toBe(true);
      expect(audit.entries.some(e => e.action === 'host.transfer' && e.targetMemberId === memberB && e.meta.rosterVersion === 3)).toBe(true);
    } finally {
      db.close();
      lobby.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('rejects transfer-host naming a delegated (cert) device or wrong-member device with 400 and zero DB mutation', async () => {
    const dir = tempDir();
    let now = 1_750_000_000_000;
    const clock = () => (now += 100);
    const dbPath = join(dir, 'admission.sqlite');
    const lobby = new BrowserLobby(dbPath, { origin: testOrigin, relayEnabled: true, now: clock });
    const db = new Database(dbPath, { readonly: true });

    try {
      const room = crypto.randomUUID();
      const hostA = await makeDevice(clock);
      const humanB = await makeDevice(clock);
      const humanC = await makeDevice(clock);

      await hostA.send(lobby, 'create', room, { title: 'Delegated Guard', name: 'Ada', label: 'Desk', ...(await hostA.encPayload(room)) });
      for (const [dev, name] of [[humanB, 'Bia'], [humanC, 'Cam']] as const) {
        await dev.send(lobby, 'request', room, { name, label: 'Lap', kind: 'person', ...(await dev.encPayload(room)) });
        const req = (await hostA.status(lobby, room)).requests!.find(r => r.name === name)!;
        await hostA.send(lobby, 'decide', room, { requestId: req.id, admit: true });
      }
      const st = await hostA.status(lobby, room);
      const memberA = st.memberId!;
      const memberB = (await humanB.status(lobby, room)).memberId!;
      const memberC = (await humanC.status(lobby, room)).memberId!;

      const entryA = entryFor(hostA, st, memberA);
      const entryBBase = entryFor(humanB, st, memberB);
      const entryC = entryFor(humanC, st, memberC);

      // Put B as a delegated cert entry in v1 (not directly listed without cert), and C as direct human.
      const v1 = await buildSignedRoster(room, hostA, hostA.id, 1, [entryA, entryC], { at: clock() });
      await hostA.send(lobby, 'roster-publish', room, { roster: v1 });
      const certB = await signDelegatedEntry(hostA.sign, room, entryBBase, hostA.id, {
        version: 1,
        hash: await hashRosterBody(v1.body),
      });
      const delegatedEntryB: RosterEntry = { ...entryBBase, cert: certB };

      // Attempting to transfer host to delegatedEntryB fails verifyRoster (400).
      const badDelegatedV2 = await buildSignedRoster(room, hostA, humanB.id, 2, [entryA, delegatedEntryB, entryC], {
        prev: v1,
        at: clock(),
        transfer: true,
      });
      await expect(
        hostA.send(lobby, 'transfer-host', room, { memberId: memberB, roster: badDelegatedV2, expectedPrevVersion: 1 }),
      ).rejects.toMatchObject({ status: 400 });

      // Attempting to transfer to memberId=memberB while roster.body.host names humanC's device fails with 400.
      const mismatchedMemberV2 = await buildSignedRoster(room, hostA, humanC.id, 2, [entryA, entryC], {
        prev: v1,
        at: clock(),
        transfer: true,
      });
      await expect(
        hostA.send(lobby, 'transfer-host', room, { memberId: memberB, roster: mismatchedMemberV2, expectedPrevVersion: 1 }),
      ).rejects.toMatchObject({ status: 400 });

      expect(db.query('SELECT owner_id FROM rooms WHERE id=?').get(room)).toEqual({ owner_id: memberA });
      expect(getRoomRoster<SignedRoster>(db, room)?.body.version).toBe(1);
    } finally {
      db.close();
      lobby.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('split-brain recovery Path A: pre-fix split room lets cryptographic roster host complete handoff atomically to target', async () => {
    const dir = tempDir();
    let now = 1_750_000_000_000;
    const clock = () => (now += 100);
    const dbPath = join(dir, 'admission.sqlite');
    const lobby = new BrowserLobby(dbPath, { origin: testOrigin, relayEnabled: true, now: clock });
    const rw = openAdmission(dbPath, now);

    try {
      const room = crypto.randomUUID();
      const hostA = await makeDevice(clock);
      const humanB = await makeDevice(clock);
      const humanC = await makeDevice(clock);

      await hostA.send(lobby, 'create', room, { title: 'Stuck Room', name: 'Ada', label: 'Desk', ...(await hostA.encPayload(room)) });
      for (const [dev, name] of [[humanB, 'Bia'], [humanC, 'Cam']] as const) {
        await dev.send(lobby, 'request', room, { name, label: 'Lap', kind: 'person', ...(await dev.encPayload(room)) });
        const req = (await hostA.status(lobby, room)).requests!.find(r => r.name === name)!;
        await hostA.send(lobby, 'decide', room, { requestId: req.id, admit: true });
      }
      const st = await hostA.status(lobby, room);
      const memberA = st.memberId!;
      const memberB = (await humanB.status(lobby, room)).memberId!;
      const memberC = (await humanC.status(lobby, room)).memberId!;
      const entries = [entryFor(hostA, st, memberA), entryFor(humanB, st, memberB), entryFor(humanC, st, memberC)];
      const v1 = await buildSignedRoster(room, hostA, hostA.id, 1, entries, { at: clock() });
      await hostA.send(lobby, 'roster-publish', room, { roster: v1 });

      // Simulate the exact pre-fix split-brain state: rooms.owner_id = memberB while room_rosters.body.host = hostA.id!
      const rawBody = (rw.query('SELECT body FROM rooms WHERE id=?').get(room) as { body: string }).body;
      const parsedRoom = JSON.parse(rawBody) as StoredRoomProjection & Record<string, unknown>;
      parsedRoom.ownerId = memberB;
      saveRoom(rw, parsedRoom, true);

      // Bare transfer-host by A still rejected with 426.
      await expect(hostA.send(lobby, 'transfer-host', room, { memberId: memberB })).rejects.toMatchObject({ status: 426 });
      // A cannot hijack the split room to C (403).
      const hijackToC = await buildSignedRoster(room, hostA, humanC.id, 2, entries, { prev: v1, at: clock(), transfer: true });
      await expect(
        hostA.send(lobby, 'transfer-host', room, { memberId: memberC, roster: hijackToC, expectedPrevVersion: 1 }),
      ).rejects.toMatchObject({ status: 403 });

      // A submits valid signed tv:1 handoff to B -> Path A completes atomically with HTTP 200!
      const completionV2 = await buildSignedRoster(room, hostA, humanB.id, 2, entries, { prev: v1, at: clock(), transfer: true });
      const res = (await hostA.send(lobby, 'transfer-host', room, {
        memberId: memberB,
        roster: completionV2,
        expectedPrevVersion: 1,
      })) as { roster?: SignedRoster };
      expect(res.roster?.signature).toBe(completionV2.signature);
      expect(getRoomRoster<SignedRoster>(rw, room)?.body.host).toBe(humanB.id);
      expect(rw.query('SELECT owner_id FROM rooms WHERE id=?').get(room)).toEqual({ owner_id: memberB });

      const audit = (await humanB.send(lobby, 'audit-list', room, { limit: 200 })) as RoomAuditListResult;
      const verdict = await verifyRoomAuditChain(audit.entries, { seq: audit.anchorSeq, hash: audit.anchorHash, roomId: room });
      expect(verdict.ok).toBe(true);
      expect(audit.entries.some(e => e.action === 'host.transfer' && e.meta.splitBrainRecovered === true && e.meta.previousHostMemberId === memberA)).toBe(true);
    } finally {
      rw.close();
      lobby.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('operator CLI `rooms.ts reconcile-host`: dry-run makes zero writes; --apply reconciles owner_id/owner_person/is_host atomically with hash-chained audit entry without modifying room_rosters', async () => {
    const dir = tempDir();
    let now = 1_750_000_000_000;
    const clock = () => (now += 100);
    const dbPath = join(dir, 'admission.sqlite');
    const lobby = new BrowserLobby(dbPath, { origin: testOrigin, relayEnabled: true, now: clock });
    const rw = openAdmission(dbPath, now);

    try {
      const driftedRoom = crypto.randomUUID();
      const healthyRoom = crypto.randomUUID();
      const hostA = await makeDevice(clock);
      const humanB = await makeDevice(clock);

      // Seed beta_admissions for hostA and humanB so owner_person reconciliation is verified too!
      rw.query('INSERT INTO beta_admissions (device, person, admitted_at) VALUES (?,?,?)').run(hostA.id, 'person-ada', now);
      rw.query('INSERT INTO beta_admissions (device, person, admitted_at) VALUES (?,?,?)').run(humanB.id, 'person-bia', now);

      for (const roomId of [driftedRoom, healthyRoom]) {
        await hostA.send(lobby, 'create', roomId, { title: roomId === driftedRoom ? 'Drifted' : 'Healthy', name: 'Ada', label: 'Desk', ...(await hostA.encPayload(roomId)) });
        await humanB.send(lobby, 'request', roomId, { name: 'Bia', label: 'Lap', kind: 'person', ...(await humanB.encPayload(roomId)) });
        const req = (await hostA.status(lobby, roomId)).requests![0]!;
        await hostA.send(lobby, 'decide', roomId, { requestId: req.id, admit: true });
        const st = await hostA.status(lobby, roomId);
        const mA = st.memberId!;
        const mB = (await humanB.status(lobby, roomId)).memberId!;
        const v1 = await buildSignedRoster(roomId, hostA, hostA.id, 1, [entryFor(hostA, st, mA), entryFor(humanB, st, mB)], { at: clock() });
        await hostA.send(lobby, 'roster-publish', roomId, { roster: v1 });
      }

      const stDrifted = await hostA.status(lobby, driftedRoom);
      const memberA = stDrifted.memberId!;
      const memberB = (await humanB.status(lobby, driftedRoom)).memberId!;
      const rosterBefore = rw.query('SELECT version, body, updated_at FROM room_rosters WHERE room_id=?').get(driftedRoom);

      // Corrupt ONLY driftedRoom into the exact split-brain state (owner_id = memberB, owner_person = person-bia, is_host flipped).
      const rawBody = (rw.query('SELECT body FROM rooms WHERE id=?').get(driftedRoom) as { body: string }).body;
      const parsed = JSON.parse(rawBody) as StoredRoomProjection & Record<string, unknown>;
      parsed.ownerId = memberB;
      parsed.ownerPerson = 'person-bia';
      saveRoom(rw, parsed, true);
      const auditCountBefore = listRoomAuditEntries(rw, driftedRoom, { limit: 200 }).entries.length;

      // 1. Dry-run (`--all`, no `--apply`): reports drift and performs ZERO mutations!
      const dryLines: string[] = [];
      roomsCli(['reconcile-host', '--all'], rw, { idleDays: 30, print: l => dryLines.push(l), now: clock() });
      expect(dryLines.some(l => l.includes(driftedRoom) && l.includes('would-reconcile'))).toBe(true);
      expect(dryLines.some(l => l.includes(healthyRoom) && l.includes('\tok\t'))).toBe(true);
      expect(dryLines.at(-1)).toContain('Dry run: 1 room drifted');
      expect(rw.query('SELECT owner_id, owner_person FROM rooms WHERE id=?').get(driftedRoom)).toEqual({
        owner_id: memberB,
        owner_person: 'person-bia',
      });
      expect(listRoomAuditEntries(rw, driftedRoom, { limit: 200 }).entries.length).toBe(auditCountBefore);

      // 2. Apply (`<roomId> --apply`): atomically restores owner_id, owner_person, room_devices.is_host, appends hash-chained audit entry, NEVER touches room_rosters!
      const applyLines: string[] = [];
      roomsCli(['reconcile-host', driftedRoom, '--apply'], rw, { idleDays: 30, print: l => applyLines.push(l), now: clock() });
      expect(applyLines.some(l => l.includes(driftedRoom) && l.includes('reconciled'))).toBe(true);
      expect(rw.query('SELECT owner_id, owner_person FROM rooms WHERE id=?').get(driftedRoom)).toEqual({
        owner_id: memberA,
        owner_person: 'person-ada',
      });
      expect(
        rw.query('SELECT is_host FROM room_devices WHERE room_id=? AND device_id=? AND retired=0').get(driftedRoom, hostA.id),
      ).toEqual({ is_host: 1 });
      expect(
        rw.query('SELECT is_host FROM room_devices WHERE room_id=? AND device_id=? AND retired=0').get(driftedRoom, humanB.id),
      ).toEqual({ is_host: 0 });
      // room_rosters untouched byte-for-byte!
      expect(rw.query('SELECT version, body, updated_at FROM room_rosters WHERE room_id=?').get(driftedRoom)).toEqual(rosterBefore);

      // Audit chain grew by 1 hash-chained entry (nothing deleted!) and verifies cleanly.
      const auditAfter = listRoomAuditEntries(rw, driftedRoom, { limit: 200 });
      expect(auditAfter.entries.length).toBe(auditCountBefore + 1);
      const chainVerdict = await verifyRoomAuditChain(auditAfter.entries, {
        seq: auditAfter.anchorSeq,
        hash: auditAfter.anchorHash,
        roomId: driftedRoom,
      });
      expect(chainVerdict.ok).toBe(true);
      expect(auditAfter.entries.at(-1)).toMatchObject({
        action: 'host.transfer',
        actorMemberId: memberA,
        targetMemberId: memberA,
        meta: { previousHostMemberId: memberB, reconciledFromRoster: true, rosterVersion: 1, hostDeviceId: hostA.id },
      });

      // 3. Re-running reconcileRoomHosts is idempotent (`ok`, zero new audit rows).
      const secondRun = reconcileRoomHosts(rw, { roomId: driftedRoom, apply: true, now: clock() });
      expect(secondRun).toHaveLength(1);
      expect(secondRun[0]!.status).toBe('ok');
      expect(listRoomAuditEntries(rw, driftedRoom, { limit: 200 }).entries.length).toBe(auditCountBefore + 1);

      // 4. Host A immediately regains coordinator authority with zero restart!
      await hostA.send(lobby, 'settings', driftedRoom, { floor: 'open' });
      expect((await humanB.status(lobby, driftedRoom)).settings?.floor).toBe('open');

      // 5. Edge case: when original host A has no beta_admissions row and drifted transfer set ownerPerson to B's beta
      //    person, reconcileRoomHosts clears/replaces ownerPerson (never leaving B stuck!) and detects retired-device drift too.
      rw.query('DELETE FROM beta_admissions WHERE device=?').run(hostA.id);
      const rawBody2 = (rw.query('SELECT body FROM rooms WHERE id=?').get(driftedRoom) as { body: string }).body;
      const parsed2 = JSON.parse(rawBody2) as StoredRoomProjection & Record<string, unknown>;
      parsed2.ownerId = memberB;
      parsed2.ownerPerson = 'person-bia';
      saveRoom(rw, parsed2, true);
      const clearedRun = reconcileRoomHosts(rw, { roomId: driftedRoom, apply: true, now: clock() });
      expect(clearedRun[0]!.status).toBe('reconciled');
      expect(rw.query('SELECT owner_id, owner_person FROM rooms WHERE id=?').get(driftedRoom)).toEqual({
        owner_id: memberA,
        owner_person: null,
      });

      // Retired room_devices row with stale is_host is detected and fixed by reconcileRoomHosts too!
      const retiredId = crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '');
      rw.query(
        'INSERT INTO retired_devices (room_id, device_id, public_key, member_id, role, retired_at, revoked) VALUES (?,?,?,?,?,?,0)',
      ).run(driftedRoom, retiredId, humanB.publicKey, memberB, 'human', now);
      rw.query(
        'INSERT INTO room_devices (room_id, device_id, member_id, is_human, is_host, retired) VALUES (?,?,?,?,?,?)',
      ).run(driftedRoom, retiredId, memberB, 1, 1, 1);
      const retiredDrift = reconcileRoomHosts(rw, { roomId: driftedRoom, apply: false, now: clock() });
      expect(retiredDrift[0]!.status).toBe('would-reconcile');
      const retiredFixed = reconcileRoomHosts(rw, { roomId: driftedRoom, apply: true, now: clock() });
      expect(retiredFixed[0]!.status).toBe('reconciled');
      expect(
        rw.query('SELECT is_host FROM room_devices WHERE room_id=? AND device_id=?').get(driftedRoom, retiredId),
      ).toEqual({ is_host: 0 });
    } finally {
      rw.close();
      lobby.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
