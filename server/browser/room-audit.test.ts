import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deviceCodeRequest, newDeviceCodeAsk } from '../../src/browser/device-code';
import { base64, browserProtocol, deviceId, encode, type Command, type RoomAuditEntry, type RoomAuditListResult, type RoomStatus } from '../../src/browser/protocol';
import { exportRawPublicKey, generateEncKeyPair, hashRosterBody, signEncBinding, signRoster, type RosterBody } from '../../src/browser/relay-crypto';
import {
  computeCommandHash,
  DURABLE_ROOM_AUDIT_ACTIONS,
  LIFECYCLE_ROOM_AUDIT_ACTIONS,
  verifyRoomAuditChain,
} from '../../src/browser/room-audit-chain';
import { browserHandler } from './http';
import { BrowserLobby } from './lobby';
import { appendRoomAuditEntry, computeRoomAuditEntryHashSync, CURRENT_SCHEMA_VERSION, openAdmission, retireRoom } from './store';
import { currentProtocolHeader, executeTestCommand, client, testOrigin } from './test-client';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'meshrooms-room-audit-'));
}

const randomHex64 = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');

async function makeCryptoDevice(clock = () => Date.now(), origin = testOrigin) {
  const signKeys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const encKeys = await generateEncKeyPair(false);
  const publicKey = base64(await crypto.subtle.exportKey('raw', signKeys.publicKey));
  const enc = await exportRawPublicKey(encKeys.publicKey);
  const id = await deviceId(publicKey);
  const session = crypto.randomUUID();
  const sign = async (value: unknown) =>
    base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signKeys.privateKey, encode(value)));
  const signed = async (action: Command['action'], roomId: string, payload: Record<string, unknown> = {}) => {
    const command: Command = { protocol: browserProtocol, origin, action, roomId, payload, id: crypto.randomUUID(), at: clock() };
    return { command, publicKey, signature: await sign(command) };
  };
  const send = async (lobby: BrowserLobby, action: Command['action'], roomId: string, payload: Record<string, unknown> = {}) =>
    executeTestCommand(lobby, await signed(action, roomId, payload));
  const status = async (lobby: BrowserLobby, roomId: string) =>
    (await send(lobby, 'status', roomId, { session })) as RoomStatus;
  const encBinding = async (roomId: string) => ({
    enc,
    encVersion: 1,
    encSig: await signEncBinding(sign, { room: roomId, deviceId: id, enc, encVersion: 1 }),
  });
  return { id, publicKey, enc, sign, signed, send, status, encBinding };
}

describe('Layer 2 room audit log', () => {
  test('upgrades a real v3 admission.sqlite additively (rollback-safe at user_version = 3), sweeps rollback orphans, and refuses downgrade from v4', async () => {
    const dir = tempDir();
    const path = join(dir, 'admission.sqlite');
    const roomId = crypto.randomUUID();
    const retiredDuringRollbackRoom = crypto.randomUUID();
    const now = 1_700_000_000_000;
    try {
      // Seed a real admission DB via BrowserLobby, then strip the two additive audit tables to match a pre-audit v3 DB.
      const seedLobby = new BrowserLobby(path, { origin: testOrigin, now: () => now });
      try {
        const host = await client(seedLobby, () => now);
        await host.send('create', roomId, { title: 'Real v3 Room', name: 'Host', label: 'Laptop' });
      } finally {
        seedLobby.close();
      }
      const strip = new Database(path);
      try {
        strip.exec('DROP TABLE room_audit_log; DROP TABLE room_audit_anchors; PRAGMA user_version = 3;');
      } finally {
        strip.close();
      }

      // Opening adds room_audit_log & room_audit_anchors while keeping PRAGMA user_version = 3 (previous v3 releases still open it cleanly!).
      const upgraded = openAdmission(path, now + 1000);
      try {
        expect((upgraded.query('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(3);
        expect(CURRENT_SCHEMA_VERSION).toBe(3);
        const tables = new Set(
          (upgraded.query("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(t => t.name),
        );
        expect(tables.has('room_audit_log')).toBe(true);
        expect(tables.has('room_audit_anchors')).toBe(true);
        expect((upgraded.query('SELECT title FROM rooms WHERE id=?').get(roomId) as { title: string }).title).toBe('Real v3 Room');

        // Simulate a room created before rollback and closed while running an older v3 binary that did not know about room_audit_log.
        appendRoomAuditEntry(upgraded, {
          roomId: retiredDuringRollbackRoom,
          at: now + 1500,
          action: 'room.create',
          actorMemberId: crypto.randomUUID(),
          actorDeviceId: 'a'.repeat(64),
          meta: { floor: 'humans-first' },
          cmdHash: '1'.repeat(64),
        });
      } finally {
        upgraded.close();
      }

      // Re-opening sweeps orphaned audit rows for rooms no longer in `rooms` and preserves live rooms.
      const afterRollForward = openAdmission(path, now + 2000);
      try {
        expect(afterRollForward.query('SELECT COUNT(*) AS n FROM room_audit_log WHERE room_id = ?').get(retiredDuringRollbackRoom)).toEqual({ n: 0 });
        expect(afterRollForward.query('SELECT COUNT(*) AS n FROM room_audit_anchors WHERE room_id = ?').get(retiredDuringRollbackRoom)).toEqual({ n: 0 });
        // Future schema version > CURRENT_SCHEMA_VERSION is still refused to prevent downgrade.
        afterRollForward.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION + 1}`);
      } finally {
        afterRollForward.close();
      }
      expect(() => openAdmission(path, now + 3000)).toThrow(/newer than this server supports/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('records verifiable hash-chained entries across all 15 durable actions + 2 terminal lifecycle events with exact cmdHash and zero plaintext', async () => {
    let now = 1_700_000_000_000;
    const clock = () => (now += 1000);
    const lobby = new BrowserLobby(':memory:', { origin: testOrigin, now: clock, idleDays: 1 });
    const observed: RoomAuditEntry[] = [];
    lobby.onAuditEntry(entry => observed.push(entry));

    try {
      const host = await makeCryptoDevice(clock);
      const guest = await makeCryptoDevice(clock);
      const companion = await makeCryptoDevice(clock);
      const declined = await makeCryptoDevice(clock);
      const blocked = await makeCryptoDevice(clock);
      const hostAgent = await makeCryptoDevice(clock);
      const guestAgent = await makeCryptoDevice(clock);

      const room = crypto.randomUUID();
      const canaryStrings = [
        'SUPER_SECRET_ROOM_TITLE_CANARY',
        'SUPER_SECRET_HOST_NAME',
        'SUPER_SECRET_GUEST_NAME',
        'SUPER_SECRET_DEVICE_LABEL',
        'SUPER_SECRET_AGENT_NAME',
        'SUPER_SECRET_GUEST_AGENT_NAME',
      ];

      // 1. room.create
      const createCmd = await host.signed('create', room, {
        title: canaryStrings[0],
        name: canaryStrings[1],
        label: canaryStrings[3],
        ...(await host.encBinding(room)),
      });
      await lobby.execute(createCmd);
      const expectedCreateCmdHash = await computeCommandHash(createCmd);

      // Replaying the exact same command returns the cached receipt and appends ZERO duplicate audit entries.
      await lobby.execute(createCmd);

      // Unadmitted `request` does NOT write a durable row; host's `member.admit` records it once admitted.
      await guest.send(lobby, 'request', room, {
        name: canaryStrings[2],
        label: canaryStrings[3],
        kind: 'person',
        ...(await guest.encBinding(room)),
      });
      const guestReqId = (await host.status(lobby, room)).requests![0].id;
      // 2. member.admit
      await host.send(lobby, 'decide', room, { requestId: guestReqId, admit: true });
      const guestMemberId = (await guest.status(lobby, room)).memberId!;

      // 3. member.decline
      await declined.send(lobby, 'request', room, { name: 'Declined Person', label: 'Phone', kind: 'person' });
      const declinedReqId = (await host.status(lobby, room)).requests![0].id;
      await host.send(lobby, 'decide', room, { requestId: declinedReqId, admit: false });

      // 4. member.block
      await blocked.send(lobby, 'request', room, { name: 'Blocked Person', label: 'Tablet', kind: 'person' });
      const blockedReqId = (await host.status(lobby, room)).requests![0].id;
      await host.send(lobby, 'decide', room, { requestId: blockedReqId, admit: false, block: true });

      // 5. device.link (host links companion via code)
      // The companion makes its device code and sends the lookup and proof derived from it (src/browser/device-code.ts).
      const ask = newDeviceCodeAsk(), code = ask.code, asked = await deviceCodeRequest(ask, room, companion.publicKey);
      await companion.send(lobby, 'request', room, { name: canaryStrings[1], label: 'Companion Laptop', kind: 'companion', ...asked });
      canaryStrings.push(code, asked.lookup);
      await host.send(lobby, 'link', room, { lookups: [asked.lookup] });

      // 6. device.remove (host removes companion device)
      await host.send(lobby, 'remove', room, { deviceId: companion.id });

      // 7. invite.agent_mint + 8. invite.agent_redeem (host's agent -> immediately admitted)
      const mintRes = (await host.send(lobby, 'agent-invite', room, { name: canaryStrings[4] })) as { roomId: string; token: string };
      canaryStrings.push(mintRes.token);
      await hostAgent.send(lobby, 'agent-redeem', room, {
        token: mintRes.token,
        label: 'Agent Runner',
        ...(await hostAgent.encBinding(room)),
      });
      const hostAgentMemberId = (await hostAgent.status(lobby, room)).memberId!;

      // Guest mints agent invite with guestAgentApproval=true -> pending request on redeem, then host admits it
      const guestMintRes = (await guest.send(lobby, 'agent-invite', room, { name: canaryStrings[5] })) as { roomId: string; token: string };
      canaryStrings.push(guestMintRes.token);
      await guestAgent.send(lobby, 'agent-redeem', room, { token: guestMintRes.token, label: 'Guest Agent Runner' });
      const guestAgentReqId = (await host.status(lobby, room)).requests!.find(r => r.kind === 'agent')!.id;
      await host.send(lobby, 'decide', room, { requestId: guestAgentReqId, admit: true });
      const guestAgentMemberId = (await guestAgent.status(lobby, room)).memberId!;

      // 9. settings.update (curator auto + historyForNewcomers)
      await host.send(lobby, 'settings', room, {
        floor: 'people-and-agents',
        historyForNewcomers: true,
        curator: { mode: 'auto' },
      });

      // 10. role.opt_in
      await host.send(lobby, 'role-opt-in', room, { role: 'curator', memberId: hostAgentMemberId, optedIn: true });

      // 11. role.lease.grant (+ renewal should not spam duplicate grant) + 12. role.lease.release
      await hostAgent.send(lobby, 'role-lease', room, { role: 'curator' });
      await hostAgent.send(lobby, 'role-lease', room, { role: 'curator' }); // renewal -> same epoch
      await hostAgent.send(lobby, 'role-lease', room, { role: 'curator', release: true });

      // 13. roster.publish
      const hostStatus = await host.status(lobby, room);
      const rosterBody: RosterBody = {
        v: 1,
        room,
        version: 1,
        prev: '',
        at: clock(),
        host: host.id,
        devices: [
          {
            id: host.id,
            sign: host.publicKey,
            enc: host.enc,
            encVersion: 1,
            encSig: hostStatus.devices!.find(d => d.id === host.id)!.encSig!,
            memberId: hostStatus.memberId!,
            role: 'human',
          },
          {
            id: guest.id,
            sign: guest.publicKey,
            enc: guest.enc,
            encVersion: 1,
            encSig: hostStatus.devices!.find(d => d.id === guest.id)!.encSig!,
            memberId: guestMemberId,
            role: 'human',
          },
          {
            id: hostAgent.id,
            sign: hostAgent.publicKey,
            enc: hostAgent.enc,
            encVersion: 1,
            encSig: hostStatus.devices!.find(d => d.id === hostAgent.id)!.encSig!,
            memberId: hostAgentMemberId,
            role: 'agent',
            operatorId: hostStatus.memberId!,
          },
        ],
        removed: [],
      };
      const signedRoster = await signRoster(rosterBody, host.sign);
      await host.send(lobby, 'roster-publish', room, { roster: signedRoster });

      // 14. member.remove (remove guest agent)
      await host.send(lobby, 'remove', room, { memberId: guestAgentMemberId });

      // 15. admins.update (atomic signed set-admins promoting guest; bare set-admins rejected with 426)
      await expect(host.send(lobby, 'set-admins', room, { adminIds: [guestMemberId] })).rejects.toMatchObject({ status: 426 });
      const adminsRoster = await signRoster({
        ...signedRoster.body,
        version: 2,
        prev: await hashRosterBody(signedRoster.body),
        at: clock() + 1,
        admins: [guestMemberId],
      }, host.sign);
      await host.send(lobby, 'set-admins', room, {
        adminIds: [guestMemberId],
        roster: adminsRoster,
        expectedPrevVersion: 1,
      });

      // 16. host.transfer (atomic signed tv: 1 transfer host to guest, stripping guest from admins; bare transfer rejected with 426)
      await expect(host.send(lobby, 'transfer-host', room, { memberId: guestMemberId })).rejects.toMatchObject({ status: 426 });
      const { admins: _strippedAdmins, ...adminsRosterBodyWithoutAdmins } = adminsRoster.body;
      const transferRoster = await signRoster({
        ...adminsRosterBodyWithoutAdmins,
        version: 3,
        prev: await hashRosterBody(adminsRoster.body),
        at: clock() + 2,
        host: guest.id,
      }, host.sign, { transfer: true });
      await host.send(lobby, 'transfer-host', room, {
        memberId: guestMemberId,
        roster: transferRoster,
        expectedPrevVersion: 2,
      });

      // Failed command (old host is no longer host) must roll back and add ZERO audit rows.
      const beforeFail = (await guest.send(lobby, 'audit-list', room, { limit: 200 })) as RoomAuditListResult;
      await expect(host.send(lobby, 'settings', room, { floor: 'open' })).rejects.toThrow(/Only the host/);

      // New host gets the full contiguous chain (`visibility: 'host'`).
      const hostList = (await guest.send(lobby, 'audit-list', room, { limit: 200 })) as RoomAuditListResult;
      expect(hostList.visibility).toBe('host');
      expect(hostList.entries.length).toBe(beforeFail.entries.length);
      expect(hostList.anchorSeq).toBe(0);
      expect(hostList.anchorHash).toBe('');
      expect(hostList.headSeq).toBe(hostList.entries.length);
      expect(hostList.headHash).toBe(hostList.entries.at(-1)!.entryHash);
      expect(hostList.entries.some(e => e.action === 'member.request')).toBe(false);

      // Verify entire host chain from genesis using client-side WebCrypto verifier.
      const verdict = await verifyRoomAuditChain(hostList.entries, { seq: hostList.anchorSeq, hash: hostList.anchorHash, roomId: room });
      expect(verdict).toEqual({
        ok: true,
        verifiedCount: hostList.entries.length,
        headSeq: hostList.headSeq,
        headHash: hostList.headHash,
        anchorSeq: 0,
        anchorHash: '',
      });

      // Previous host (now non-host human) gets server-filtered view (`visibility: 'member'`):
      // NO member.decline, NO member.block, NO guest's invite.agent_mint or pending invite.agent_redeem;
      // STILL sees own invite.agent_mint and all shared membership/governance events!
      const memberList = (await host.send(lobby, 'audit-list', room, { limit: 200 })) as RoomAuditListResult;
      expect(memberList.visibility).toBe('member');
      expect(memberList.entries.some(e => e.action === 'member.decline' || e.action === 'member.block')).toBe(false);
      expect(memberList.entries.filter(e => e.action === 'invite.agent_mint')).toHaveLength(1);
      expect(memberList.entries.find(e => e.action === 'invite.agent_mint')!.actorMemberId).toBe(hostStatus.memberId!);
      expect(
        memberList.entries.some(e => e.action === 'invite.agent_redeem' && e.meta.admitted === false && e.meta.operatorId === guestMemberId),
      ).toBe(false);
      expect(
        (await verifyRoomAuditChain(memberList.entries, {
          seq: memberList.anchorSeq,
          hash: memberList.anchorHash,
          roomId: room,
          redactedLinks: memberList.redactedLinks,
        })).ok,
      ).toBe(true);

      // Verify cmdHash on seq 1 matches SHA-256(canonical(SignedCommand))!
      expect(hostList.entries[0].action).toBe('room.create');
      expect(hostList.entries[0].cmdHash).toBe(expectedCreateCmdHash);

      // Renewal must NOT have emitted a duplicate role.lease.grant.
      expect(hostList.entries.filter(e => e.action === 'role.lease.grant')).toHaveLength(1);
      expect(hostList.entries.filter(e => e.action === 'role.lease.release')).toHaveLength(1);

      // Zero-plaintext assertion: none of the canary names, titles, labels, codes, or tokens appear anywhere.
      const serializedAudit = JSON.stringify(hostList);
      for (const canary of canaryStrings) {
        expect(serializedAudit).not.toContain(canary);
      }

      // Terminal lifecycle event 1: room.close — chained onto final head without wasted DB write, and wipes SQLite rows!
      await guest.send(lobby, 'close', room, {});
      const closeEntry = observed.find(e => e.roomId === room && e.action === 'room.close');
      expect(closeEntry).toBeDefined();
      const withClose = await verifyRoomAuditChain([...hostList.entries, closeEntry!], { seq: 0, hash: '', roomId: room });
      expect(withClose.ok).toBe(true);

      const db = (lobby as unknown as { db: Database }).db;
      expect(db.query('SELECT COUNT(*) AS n FROM room_audit_log WHERE room_id = ?').get(room)).toEqual({ n: 0 });
      expect(db.query('SELECT COUNT(*) AS n FROM room_audit_anchors WHERE room_id = ?').get(room)).toEqual({ n: 0 });

      // Terminal lifecycle event 2: room.expire — chained onto final head on sweep() AND wipes SQLite rows immediately!
      const room2 = crypto.randomUUID();
      await host.send(lobby, 'create', room2, { title: 'Expiring Room', name: 'Alex', label: 'Desk' });
      const room2Before = (await host.send(lobby, 'audit-list', room2, {})) as RoomAuditListResult;
      expect(room2Before.entries).toHaveLength(1);

      now += 2 * 86_400_000; // past idleDays=1
      expect(lobby.sweep()).toBe(1);

      const expireEntry = observed.find(e => e.roomId === room2 && e.action === 'room.expire');
      expect(expireEntry).toBeDefined();
      expect(expireEntry!.actorDeviceId).toBe('system');
      expect(expireEntry!.actorMemberId).toBeNull();
      expect(expireEntry!.cmdHash).toBe('');
      const withExpire = await verifyRoomAuditChain([...room2Before.entries, expireEntry!], { seq: 0, hash: '', roomId: room2 });
      expect(withExpire.ok).toBe(true);

      expect(db.query('SELECT COUNT(*) AS n FROM room_audit_log WHERE room_id = ?').get(room2)).toEqual({ n: 0 });
      expect(db.query('SELECT COUNT(*) AS n FROM room_audit_anchors WHERE room_id = ?').get(room2)).toEqual({ n: 0 });

      // Confirm ALL 15 durable actions and both terminal lifecycle events were exercised and verified!
      const seenActions = new Set(observed.map(e => e.action));
      for (const action of [...DURABLE_ROOM_AUDIT_ACTIONS, ...LIFECYCLE_ROOM_AUDIT_ACTIONS]) {
        expect(seenActions.has(action)).toBe(true);
      }
    } finally {
      lobby.close();
    }
  });

  test('non-admitted request/cancel spam (removed member or throwaway keys) writes 0 audit rows and never rotates room history', async () => {
    const cap = 20;
    const lobby = new BrowserLobby(':memory:', { origin: testOrigin, maxAuditEntriesPerRoom: cap });
    try {
      const host = await client(lobby);
      const guest = await client(lobby);
      const room = crypto.randomUUID();

      await host.send('create', room, { title: 'Spam Guard', name: 'Host', label: 'Web' });
      await host.send('settings', room, { hostApprovesDevices: true });
      await guest.send('request', room, { name: 'Guest', label: 'Laptop', kind: 'person' });
      await host.send('decide', room, { requestId: (await host.status(room)).requests![0].id, admit: true });
      const guestMemberId = (await guest.status(room)).memberId!;
      await host.send('remove', room, { memberId: guestMemberId });

      const beforeSpam = (await host.send('audit-list', room, { limit: 200 })) as RoomAuditListResult;

      // Vector 1: removed member floods `request` with a fresh 64-hex pairing secret each time.
      for (let i = 0; i < cap + 10; i++) {
        await executeTestCommand(lobby,
          await guest.signed('request', room, { name: 'Guest', label: 'Meshrooms app', kind: 'companion', pairing: randomHex64() }),
          '192.0.2.50',
        );
      }

      // Vector 2: fresh throwaway keys flood `request` + `cancel`.
      for (let i = 0; i < cap + 10; i++) {
        const throwaway = await client(lobby);
        await executeTestCommand(lobby,
          await throwaway.signed('request', room, { name: `Knock ${i}`, label: 'x', kind: 'person' }),
          '192.0.2.51',
        );
        const mine = (await throwaway.status(room)).request!;
        await lobby.execute(await throwaway.signed('cancel', room, { requestId: mine.id }), '192.0.2.51');
      }

      const afterSpam = (await host.send('audit-list', room, { limit: 200 })) as RoomAuditListResult;
      expect(afterSpam.entries).toEqual(beforeSpam.entries);
      expect(afterSpam.entries.map(e => e.action)).toEqual([
        'room.create',
        'settings.update',
        'member.admit',
        'member.remove',
      ]);
    } finally {
      lobby.close();
    }
  });

  test('server-side visibility filtering hides waiting-room blocks/declines and other members agent invites from non-hosts', async () => {
    const lobby = new BrowserLobby(':memory:', { origin: testOrigin });
    try {
      const host = await client(lobby);
      const guestA = await client(lobby);
      const guestB = await client(lobby);
      const outsider = await client(lobby);
      const room = crypto.randomUUID();

      await host.send('create', room, { title: 'Visibility', name: 'Host', label: 'Web' });
      for (const [g, name] of [[guestA, 'Alice'], [guestB, 'Bob']] as const) {
        await g.send('request', room, { name, label: 'Laptop', kind: 'person' });
        await host.send('decide', room, { requestId: (await host.status(room)).requests![0].id, admit: true });
      }
      const aliceMemberId = (await guestA.status(room)).memberId!;
      const bobMemberId = (await guestB.status(room)).memberId!;

      // Host mints invite, Alice mints invite, Bob mints invite; Bob's agent redeems (pending host approval).
      await host.send('agent-invite', room, { name: 'HostBot' });
      await guestA.send('agent-invite', room, { name: 'AliceBot' });
      const bobInvite = (await guestB.send('agent-invite', room, { name: 'BobBot' })) as { roomId: string; token: string };
      const bobAgent = await client(lobby);
      await bobAgent.send('agent-redeem', room, { token: bobInvite.token, label: 'Runner' });

      // Outsider knocks and is blocked by host (last event in the room!).
      await outsider.send('request', room, { name: 'Outsider', label: 'Phone', kind: 'person' });
      const outsiderReqId = (await host.status(room)).requests!.find(r => r.kind === 'person')!.id;
      await host.send('decide', room, { requestId: outsiderReqId, admit: false, block: true });

      const hostList = (await host.send('audit-list', room, { limit: 200 })) as RoomAuditListResult;
      const aliceList = (await guestA.send('audit-list', room, { limit: 200 })) as RoomAuditListResult;
      const bobList = (await guestB.send('audit-list', room, { limit: 200 })) as RoomAuditListResult;

      // Host sees all 3 invite mints, pending BobBot redeem, and the outsider block.
      expect(hostList.visibility).toBe('host');
      expect(hostList.entries.filter(e => e.action === 'invite.agent_mint')).toHaveLength(3);
      expect(hostList.entries.filter(e => e.action === 'member.block')).toHaveLength(1);
      expect(hostList.entries.filter(e => e.action === 'invite.agent_redeem')).toHaveLength(1);

      // Alice sees ONLY her own invite mint, NO block, NO Bob's pending redeem, and her headSeq does NOT leak the hidden tail block!
      expect(aliceList.visibility).toBe('member');
      expect(aliceList.entries.filter(e => e.action === 'member.block')).toHaveLength(0);
      expect(aliceList.entries.filter(e => e.action === 'invite.agent_mint').map(e => e.actorMemberId)).toEqual([aliceMemberId]);
      expect(aliceList.entries.filter(e => e.action === 'invite.agent_redeem')).toHaveLength(0);
      expect(aliceList.headSeq).toBe(aliceList.entries.at(-1)!.seq);
      expect(aliceList.headSeq).toBeLessThan(hostList.headSeq);

      // Bob sees ONLY his own invite mint and his own pending redeem, NO block, NO Host/Alice invites.
      expect(bobList.visibility).toBe('member');
      expect(bobList.entries.filter(e => e.action === 'member.block')).toHaveLength(0);
      expect(bobList.entries.filter(e => e.action === 'invite.agent_mint').map(e => e.actorMemberId)).toEqual([bobMemberId]);
      expect(bobList.entries.filter(e => e.action === 'invite.agent_redeem')).toHaveLength(1);
    } finally {
      lobby.close();
    }
  });

  test('detects single-byte SQLite corruption statelessly and catches full DB rewrite + re-chain when client pins prior head', async () => {
    const lobby = new BrowserLobby(':memory:', { origin: testOrigin });
    try {
      const host = await client(lobby);
      const room = crypto.randomUUID();
      await host.send('create', room, { title: 'Tamper Test', name: 'Host', label: 'Web' });
      await host.send('settings', room, { historyForNewcomers: true });
      await host.send('settings', room, { floor: 'humans-first' });

      const clean = (await host.send('audit-list', room, {})) as RoomAuditListResult;
      expect((await verifyRoomAuditChain(clean.entries)).ok).toBe(true);
      const pinnedHead = { seq: clean.headSeq, hash: clean.headHash };

      // 1. Naive 1-byte SQLite corruption (without re-chaining) is caught statelessly.
      const db = (lobby as unknown as { db: Database }).db;
      const row = db.query('SELECT meta_json FROM room_audit_log WHERE room_id = ? AND seq = 2').get(room) as { meta_json: string };
      const tamperedJson = row.meta_json.replace('"historyForNewcomers":true', '"historyForNewcomers":false');
      expect(tamperedJson).not.toBe(row.meta_json);
      db.query('UPDATE room_audit_log SET meta_json = ? WHERE room_id = ? AND seq = 2').run(tamperedJson, room);

      const corrupted = (await host.send('audit-list', room, {})) as RoomAuditListResult;
      expect(
        await verifyRoomAuditChain(corrupted.entries, { seq: corrupted.anchorSeq, hash: corrupted.anchorHash, roomId: room }),
      ).toMatchObject({ ok: false, reason: 'Entry hash mismatch', failedSeq: 2, failedIndex: 1 });

      // 2. Full rewrite + re-chain by a DB writer is caught when the client verifies against its pinnedHead!
      const rows = clean.entries.map(e => ({ ...e }));
      rows[1].meta = { ...rows[1].meta, historyForNewcomers: false };
      let prev = rows[0].entryHash;
      for (let i = 1; i < rows.length; i++) {
        const { prevHash: _p, entryHash: _e, ...input } = rows[i];
        const hash = computeRoomAuditEntryHashSync(input, prev);
        db.query('UPDATE room_audit_log SET meta_json=?, prev_hash=?, entry_hash=? WHERE room_id=? AND seq=?')
          .run(JSON.stringify(Object.fromEntries(Object.entries(input.meta).sort(([a], [b]) => a.localeCompare(b)))), prev, hash, room, input.seq);
        prev = hash;
      }
      db.query('UPDATE room_audit_anchors SET head_hash=? WHERE room_id=?').run(prev, room);

      const rewritten = (await host.send('audit-list', room, {})) as RoomAuditListResult;
      expect(
        await verifyRoomAuditChain(rewritten.entries, {
          seq: rewritten.anchorSeq,
          hash: rewritten.anchorHash,
          roomId: room,
          pinnedHead,
        }),
      ).toMatchObject({ ok: false, reason: 'Pinned head mismatch: history was rewritten', failedSeq: 3 });
    } finally {
      lobby.close();
    }
  });

  test('enforces rolling cap (50 rows) with verifiable anchor advancement and clamped pagination (1..200)', async () => {
    const cap = 50;
    const lobby = new BrowserLobby(':memory:', { origin: testOrigin, maxAuditEntriesPerRoom: cap });
    const allObserved: RoomAuditEntry[] = [];
    lobby.onAuditEntry(e => allObserved.push(e));
    try {
      const host = await client(lobby);
      const room = crypto.randomUUID();
      await host.send('create', room, { title: 'Rolling Cap', name: 'Host', label: 'Web' });
      // Generate 119 more events -> total 120 events; oldest 70 pruned, newest 50 retained (seq 71..120).
      for (let i = 0; i < 119; i++) {
        await host.send('settings', room, { historyForNewcomers: i % 2 === 0 });
      }
      expect(allObserved).toHaveLength(120);

      const db = (lobby as unknown as { db: Database }).db;
      expect(db.query('SELECT COUNT(*) AS n FROM room_audit_log WHERE room_id = ?').get(room)).toEqual({ n: cap });

      // Default list after prune returns seq 71..120 with anchor at seq 70!
      const list = (await host.send('audit-list', room, { afterSeq: 0, limit: 500 })) as RoomAuditListResult;
      expect(list.entries).toHaveLength(cap);
      expect(list.entries[0].seq).toBe(71);
      expect(list.entries.at(-1)!.seq).toBe(120);
      expect(list.headSeq).toBe(120);
      expect(list.headHash).toBe(allObserved[119].entryHash);
      expect(list.anchorSeq).toBe(70);
      expect(list.anchorHash).toBe(allObserved[69].entryHash);

      // Verifying retained slice against (anchorSeq, anchorHash) succeeds!
      const verdict = await verifyRoomAuditChain(list.entries, { seq: list.anchorSeq, hash: list.anchorHash, roomId: room });
      expect(verdict).toEqual({
        ok: true,
        verifiedCount: cap,
        headSeq: 120,
        headHash: allObserved[119].entryHash,
        anchorSeq: 70,
        anchorHash: allObserved[69].entryHash,
      });

      // Clamping: limit=0 clamps to 1; limit=999 clamps to 200.
      const clampedMin = (await host.send('audit-list', room, { limit: 0 })) as RoomAuditListResult;
      expect(clampedMin.entries).toHaveLength(1);
      expect(clampedMin.entries[0].seq).toBe(71);

      // Pagination across two pages verifies seamlessly!
      const page1 = (await host.send('audit-list', room, { afterSeq: 0, limit: 20 })) as RoomAuditListResult;
      expect(page1.entries).toHaveLength(20);
      expect((await verifyRoomAuditChain(page1.entries, { seq: page1.anchorSeq, hash: page1.anchorHash, roomId: room })).ok).toBe(true);

      const page2 = (await host.send('audit-list', room, { afterSeq: page1.entries.at(-1)!.seq, limit: 30 })) as RoomAuditListResult;
      expect(page2.entries).toHaveLength(30);
      expect(page2.entries[0].seq).toBe(91);
      expect(
        (await verifyRoomAuditChain(page2.entries, { seq: page1.entries.at(-1)!.seq, hash: page1.entries.at(-1)!.entryHash, roomId: room })).ok,
      ).toBe(true);
    } finally {
      lobby.close();
    }
  });

  test('enforces strict access control over HTTP: admitted humans 200, agents/strangers/removed 403, invalid params 400, closed 410', async () => {
    const lobby = new BrowserLobby(':memory:', { origin: testOrigin });
    const handler = browserHandler(lobby, testOrigin, '.');
    const post = async (signed: unknown) =>
      handler(new Request(`${testOrigin}/api/lobby`, {
        method: 'POST',
        headers: { origin: testOrigin, 'content-type': 'application/json', ...currentProtocolHeader },
        body: JSON.stringify(signed),
      }), '192.0.2.10');

    try {
      const host = await client(lobby);
      const guest = await client(lobby);
      const stranger = await client(lobby);
      const agent = await client(lobby);
      const room = crypto.randomUUID();

      await host.send('create', room, { title: 'ACL Room', name: 'Host', label: 'Web' });
      await guest.send('request', room, { name: 'Guest', label: 'Laptop', kind: 'person' });

      // Pending requester (not yet admitted) -> 403
      const pendingRes = await post(await guest.signed('audit-list', room, {}));
      expect(pendingRes.status).toBe(403);
      expect(await pendingRes.json()).toMatchObject({ code: 'admission-required' });

      // Stranger -> 403
      const strangerRes = await post(await stranger.signed('audit-list', room, {}));
      expect(strangerRes.status).toBe(403);
      expect(await strangerRes.json()).toMatchObject({ code: 'admission-required' });

      // Admit guest -> both host (`visibility: 'host'`) and guest (`visibility: 'member'`) get 200 OK
      const reqId = (await host.status(room)).requests![0].id;
      await host.send('decide', room, { requestId: reqId, admit: true });
      const hostRes = await post(await host.signed('audit-list', room, {}));
      expect(hostRes.status).toBe(200);
      const guestRes = await post(await guest.signed('audit-list', room, {}));
      expect(guestRes.status).toBe(200);
      const hostJson = (await hostRes.json()) as RoomAuditListResult;
      const guestJson = (await guestRes.json()) as RoomAuditListResult;
      expect(hostJson.visibility).toBe('host');
      expect(guestJson.visibility).toBe('member');
      expect(guestJson.entries).toEqual(hostJson.entries);

      // Admitted agent -> 403 (human-required)
      const { token } = (await host.send('agent-invite', room, { name: 'HelperBot' })) as { roomId: string; token: string };
      await agent.send('agent-redeem', room, { token, label: 'Runner' });
      const agentRes = await post(await agent.signed('audit-list', room, {}));
      expect(agentRes.status).toBe(403);
      expect(await agentRes.json()).toMatchObject({ code: 'human-required' });

      // Invalid query params -> 400
      const badAfter = await post(await host.signed('audit-list', room, { afterSeq: -1 }));
      expect(badAfter.status).toBe(400);
      expect(await badAfter.json()).toMatchObject({ code: 'invalid-audit-query' });
      const badLimit = await post(await host.signed('audit-list', room, { limit: '10' }));
      expect(badLimit.status).toBe(400);
      expect(await badLimit.json()).toMatchObject({ code: 'invalid-audit-query' });

      // Removed human member -> 403
      const guestMemberId = (await guest.status(room)).memberId!;
      await host.send('remove', room, { memberId: guestMemberId });
      const removedRes = await post(await guest.signed('audit-list', room, {}));
      expect(removedRes.status).toBe(403);
      expect(await removedRes.json()).toMatchObject({ code: 'admission-required' });

      // Closed room -> 410
      await host.send('close', room, {});
      const closedRes = await post(await host.signed('audit-list', room, {}));
      expect(closedRes.status).toBe(410);
      expect(await closedRes.json()).toMatchObject({ code: 'room-closed' });
    } finally {
      lobby.close();
    }
  });

  test('retireRoom wipes only the retired room audit log and anchor without affecting other rooms', async () => {
    const lobby = new BrowserLobby(':memory:', { origin: testOrigin });
    try {
      const host = await client(lobby);
      const roomA = crypto.randomUUID();
      const roomB = crypto.randomUUID();
      await host.send('create', roomA, { title: 'Room A', name: 'Host', label: 'Web' });
      await host.send('create', roomB, { title: 'Room B', name: 'Host', label: 'Web' });
      await host.send('settings', roomA, { historyForNewcomers: true });
      await host.send('settings', roomB, { floor: 'humans-first' });

      const db = (lobby as unknown as { db: Database }).db;
      expect(retireRoom(db, roomA, 'retired')).toBe(true);

      expect(db.query('SELECT COUNT(*) AS n FROM room_audit_log WHERE room_id = ?').get(roomA)).toEqual({ n: 0 });
      expect(db.query('SELECT COUNT(*) AS n FROM room_audit_anchors WHERE room_id = ?').get(roomA)).toEqual({ n: 0 });
      expect(db.query('SELECT COUNT(*) AS n FROM room_audit_log WHERE room_id = ?').get(roomB)).toEqual({ n: 2 });
      expect(db.query('SELECT COUNT(*) AS n FROM room_audit_anchors WHERE room_id = ?').get(roomB)).toEqual({ n: 1 });

      const listB = (await host.send('audit-list', roomB, {})) as RoomAuditListResult;
      expect((await verifyRoomAuditChain(listB.entries, { seq: listB.anchorSeq, hash: listB.anchorHash, roomId: roomB })).ok).toBe(true);
    } finally {
      lobby.close();
    }
  });

  test('no-op commands (role-opt-in, repeated departed-device revoke, repeated pending device link, unchanged settings) append 0 audit rows', async () => {
    const cap = 20;
    const lobby = new BrowserLobby(':memory:', { origin: testOrigin, maxAuditEntriesPerRoom: cap });
    try {
      const host = await client(lobby);
      const guest = await client(lobby);
      const companion = await client(lobby);
      const pendingCompanion = await client(lobby);
      const agent = await client(lobby);
      const room = crypto.randomUUID();

      await host.send('create', room, { title: 'No-Op Guard', name: 'Host', label: 'Web' });
      await guest.send('request', room, { name: 'Guest', label: 'Laptop', kind: 'person' });
      await host.send('decide', room, { requestId: (await host.status(room)).requests![0].id, admit: true });

      // Guest links companion (admitted) and companion voluntarily leaves; guest revokes it once, then repeats 25x.
      await companion.send('request', room, { name: 'Guest', label: 'Desktop', kind: 'companion' });
      await guest.send('link', room, { code: (await companion.status(room)).request!.code });
      const companionId = await deviceId((await companion.signed('status', room)).publicKey);
      await companion.send('remove', room, { deviceId: companionId });
      await guest.send('remove', room, { deviceId: companionId }); // real revoke (1 row)

      // Host enables hostApprovesDevices; guest links a second companion (pending, 1 row), then repeats link 25x.
      await host.send('settings', room, { hostApprovesDevices: true });
      await pendingCompanion.send('request', room, { name: 'Guest', label: 'Tablet', kind: 'companion' });
      const pendingCode = (await pendingCompanion.status(room)).request!.code;
      await guest.send('link', room, { code: pendingCode }); // real link (1 row)

      // Agent joins and repeatedly sends no-op self opt-outs (never opted in).
      const { token } = (await host.send('agent-invite', room, { name: 'NoOpBot' })) as { roomId: string; token: string };
      await agent.send('agent-redeem', room, { token, label: 'Runner' });
      const agentMemberId = (await agent.status(room)).memberId!;

      const baseline = (await host.send('audit-list', room, { limit: 200 })) as RoomAuditListResult;

      for (let i = 0; i < cap + 5; i++) {
        await agent.send('role-opt-in', room, { role: 'curator', memberId: agentMemberId, optedIn: false });
        await guest.send('remove', room, { deviceId: companionId });
        // A device code's lookup links once: the repeat is refused (not found, then too many misses) and writes nothing.
        await guest.send('link', room, { code: pendingCode }).catch(() => {});
        await host.send('settings', room, { hostApprovesDevices: true });
      }

      const after = (await host.send('audit-list', room, { limit: 200 })) as RoomAuditListResult;
      expect(after.entries).toEqual(baseline.entries);
    } finally {
      lobby.close();
    }
  });

  test('pending device.link (admitted: false) is hidden from other non-host members, and member redactedLinks catches un-rechained deletions + pinnedHead catches truncation', async () => {
    const lobby = new BrowserLobby(':memory:', { origin: testOrigin });
    try {
      const host = await client(lobby);
      const alice = await client(lobby);
      const bob = await client(lobby);
      const aliceCompanion = await client(lobby);
      const room = crypto.randomUUID();

      await host.send('create', room, { title: 'Pending Link', name: 'Host', label: 'Web' });
      await host.send('settings', room, { hostApprovesDevices: true });
      for (const [g, name] of [[alice, 'Alice'], [bob, 'Bob']] as const) {
        await g.send('request', room, { name, label: 'Laptop', kind: 'person' });
        await host.send('decide', room, { requestId: (await host.status(room)).requests![0].id, admit: true });
      }

      // Alice links a pending companion device under hostApprovesDevices.
      await aliceCompanion.send('request', room, { name: 'Alice', label: 'Desktop', kind: 'companion' });
      await alice.send('link', room, { code: (await aliceCompanion.status(room)).request!.code });
      await host.send('settings', room, { historyForNewcomers: true });

      const hostList = (await host.send('audit-list', room, { limit: 200 })) as RoomAuditListResult;
      const aliceList = (await alice.send('audit-list', room, { limit: 200 })) as RoomAuditListResult;
      const bobList = (await bob.send('audit-list', room, { limit: 200 })) as RoomAuditListResult;

      // Host and Alice see Alice's pending device.link; Bob does NOT!
      expect(hostList.entries.filter(e => e.action === 'device.link' && e.meta.admitted === false)).toHaveLength(1);
      expect(aliceList.entries.filter(e => e.action === 'device.link' && e.meta.admitted === false)).toHaveLength(1);
      expect(bobList.entries.filter(e => e.action === 'device.link' && e.meta.admitted === false)).toHaveLength(0);
      expect(bobList.redactedLinks).toHaveLength(1);
      expect(
        (await verifyRoomAuditChain(bobList.entries, {
          seq: bobList.anchorSeq,
          hash: bobList.anchorHash,
          roomId: room,
          redactedLinks: bobList.redactedLinks,
        })).ok,
      ).toBe(true);

      // Un-rechained deletion of a visible row is caught by Bob via redactedLinks AND via pinnedHead!
      const pinned = { seq: bobList.headSeq, hash: bobList.headHash };
      const db = (lobby as unknown as { db: Database }).db;
      const admitSeq = bobList.entries.find(e => e.action === 'member.admit')!.seq;
      db.query('DELETE FROM room_audit_log WHERE room_id = ? AND seq = ?').run(room, admitSeq);

      const bobAfterDelete = (await bob.send('audit-list', room, { limit: 200 })) as RoomAuditListResult;
      expect(
        (await verifyRoomAuditChain(bobAfterDelete.entries, {
          seq: bobAfterDelete.anchorSeq,
          hash: bobAfterDelete.anchorHash,
          roomId: room,
          redactedLinks: bobAfterDelete.redactedLinks,
        })).ok,
      ).toBe(false);

      // Truncating below pinnedHead is also caught!
      db.query('DELETE FROM room_audit_log WHERE room_id = ? AND seq = ?').run(room, pinned.seq);
      const bobAfterTruncate = (await bob.send('audit-list', room, { limit: 200 })) as RoomAuditListResult;
      expect(
        (await verifyRoomAuditChain(bobAfterTruncate.entries, {
          seq: bobAfterTruncate.anchorSeq,
          hash: bobAfterTruncate.anchorHash,
          roomId: room,
          allowRedactedGaps: true,
          pinnedHead: pinned,
        })).ok,
      ).toBe(false);
    } finally {
      lobby.close();
    }
  });

  test('enforces cmdHash invariant on hideable actions, omits cmdHash from redactedLinks, always returns redactedLinks array on member views, bounds pages by limit, skips duplicate same-name agent-invite rows, and keeps former-host pinned blocks valid after transfer', async () => {
    const lobby = new BrowserLobby(':memory:', { origin: testOrigin });
    try {
      const db = (lobby as unknown as { db: Database }).db;
      const room = crypto.randomUUID();
      const host = await client(lobby);
      const alice = await client(lobby);
      const bob = await client(lobby);

      await host.send('create', room, { title: 'Round 3', name: 'Host', label: 'Web' });
      for (const [g, name] of [[alice, 'Alice'], [bob, 'Bob']] as const) {
        await g.send('request', room, { name, label: 'Laptop', kind: 'person' });
        await host.send('decide', room, { requestId: (await host.status(room)).requests![0].id, admit: true });
      }

      // 1. cmdHash invariant: hideable actions refuse empty/malformed cmdHash.
      for (const action of ['member.block', 'member.decline', 'invite.agent_mint', 'invite.agent_redeem', 'device.link'] as const) {
        expect(() =>
          appendRoomAuditEntry(db, {
            roomId: room,
            at: Date.now(),
            action,
            actorMemberId: crypto.randomUUID(),
            actorDeviceId: 'a'.repeat(64),
            meta: { reason: 'test' },
            cmdHash: '',
          }),
        ).toThrow(/requires a 64-hex cmdHash/);
      }

      // 2. Member view with zero hidden rows STILL includes `redactedLinks: []`.
      const cleanBob = (await bob.send('audit-list', room, { limit: 200 })) as RoomAuditListResult;
      expect(cleanBob.visibility).toBe('member');
      expect(cleanBob.redactedLinks).toEqual([]);

      // 3. Same-name agent-invite regeneration writes only 1 row (cannot rotate history).
      const beforeRegen = ((await host.send('audit-list', room, { limit: 200 })) as RoomAuditListResult).headSeq;
      for (let i = 0; i < 25; i++) await alice.send('agent-invite', room, { name: 'AliceBot' });
      const afterRegen = (await host.send('audit-list', room, { limit: 200 })) as RoomAuditListResult;
      expect(afterRegen.headSeq).toBe(beforeRegen + 1);

      // 4. Hidden run bounded by `limit` (entries.length + redactedLinks.length <= limit) + multi-page verification + no cmdHash in redactedLinks.
      const beforeBlocks = ((await bob.send('audit-list', room, { limit: 200 })) as RoomAuditListResult).headSeq;
      for (let i = 0; i < 15; i++) {
        const knocker = await client(lobby);
        await knocker.send('request', room, { name: `K${i}`, label: 'Phone', kind: 'person' });
        await host.send('decide', room, { requestId: (await host.status(room)).requests![0].id, admit: false, block: true });
      }
      // Host pins its last block before transferring host to Alice.
      const hostBeforeTransfer = (await host.send('audit-list', room, { limit: 200 })) as RoomAuditListResult;
      const pinnedBlock = { seq: hostBeforeTransfer.headSeq, hash: hostBeforeTransfer.headHash };
      const aliceMemberId = (await alice.status(room)).memberId!;
      await host.send('transfer-host', room, { memberId: aliceMemberId });

      // Former host (now member) verifies full history with pinnedBlock bridged in redactedLinks!
      const formerHostView = (await host.send('audit-list', room, { limit: 200 })) as RoomAuditListResult;
      expect(formerHostView.visibility).toBe('member');
      expect(
        (await verifyRoomAuditChain(formerHostView.entries, {
          seq: formerHostView.anchorSeq,
          hash: formerHostView.anchorHash,
          roomId: room,
          redactedLinks: formerHostView.redactedLinks,
          pinnedHead: pinnedBlock,
        })).ok,
      ).toBe(true);

      // Verify redactedLinks never carry cmdHash (only seq, prevHash, entryHash) and no real DB cmd_hash leaks.
      for (const link of formerHostView.redactedLinks!) {
        expect(Object.keys(link).sort()).toEqual(['entryHash', 'prevHash', 'seq']);
      }
      const hiddenCmdHashes = (
        db.query("SELECT cmd_hash FROM room_audit_log WHERE room_id = ? AND action = 'member.block'").all(room) as { cmd_hash: string }[]
      ).map(r => r.cmd_hash);
      const serializedMember = JSON.stringify(formerHostView);
      for (const h of hiddenCmdHashes) expect(serializedMember).not.toContain(h);

      // Bounded pagination with limit=5 across 16 hidden rows + 1 visible transfer row:
      let cursor = beforeBlocks;
      let cursorHash = ((await bob.send('audit-list', room, { limit: 200 })) as RoomAuditListResult).entries.find(e => e.seq === beforeBlocks)!.entryHash;
      let seenTransfer = false;
      for (let pageNum = 0; pageNum < 10; pageNum++) {
        const page = (await bob.send('audit-list', room, { afterSeq: cursor, limit: 5 })) as RoomAuditListResult;
        expect(page.entries.length + page.redactedLinks!.length).toBeLessThanOrEqual(5);
        const verdict = await verifyRoomAuditChain(page.entries, {
          seq: cursor,
          hash: cursorHash,
          roomId: room,
          redactedLinks: page.redactedLinks,
        });
        expect(verdict.ok).toBe(true);
        if (!verdict.ok) break;
        if (page.entries.some(e => e.action === 'host.transfer')) {
          seenTransfer = true;
          break;
        }
        expect(verdict.headSeq).toBeGreaterThan(cursor);
        cursor = verdict.headSeq;
        cursorHash = verdict.headHash;
      }
      expect(seenTransfer).toBe(true);
    } finally {
      lobby.close();
    }
  });
});
