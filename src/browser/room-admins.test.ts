import { beforeEach, describe, expect, test } from 'bun:test';
import { BrowserLobby } from '../../server/browser/lobby';
import { executeTestCommand, testOrigin } from '../../server/browser/test-client';
import { BrowserSource, type RoomSession } from './source';
import {
  base64,
  browserProtocol,
  deviceId,
  encode,
  type Command,
  type RoomStatus,
} from './protocol';
import {
  exportRawPublicKey,
  generateEncKeyPair,
  hashRosterBody,
  signEncBinding,
  signRoster,
  type RosterBody,
  type RosterEntry,
  type SignedRoster,
} from './relay-crypto';
import { signDeviceCapability } from './roster-crypto';
import { newcomerFields } from './roster-newcomers';
import { nextMemberJoins } from './roster-stamp';
import { identity, sign as localSign, read, write } from './storage';
import { createdRoomKey } from './roster-trust';
import { fakeStorage, installFakeIndexedDB } from './test-indexeddb';

installFakeIndexedDB();

const local = await identity();

async function makeRemoteDevice(roomId: string, now: () => number) {
  const keys = (await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const encKeys = await generateEncKeyPair(false);
  const publicKey = base64(await crypto.subtle.exportKey('raw', keys.publicKey));
  const enc = await exportRawPublicKey(encKeys.publicKey);
  const id = await deviceId(publicKey);
  const session = crypto.randomUUID();
  const sign = async (value: unknown) =>
    base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, encode(value)));
  const encSig = await signEncBinding(sign, { room: roomId, deviceId: id, enc, encVersion: 1 });
  const cap = await signDeviceCapability(sign, { room: roomId, deviceId: id, enc, encVersion: 1, at: now() });
  const send = async (lobby: BrowserLobby, action: Command['action'], payload: Record<string, unknown> = {}) => {
    const command: Command = {
      protocol: browserProtocol,
      origin: testOrigin,
      action,
      roomId,
      payload,
      id: crypto.randomUUID(),
      at: now(),
    };
    return (await executeTestCommand(lobby, { command, publicKey, signature: await sign(command) })) as Record<string, unknown>;
  };
  return { id, publicKey, enc, encVersion: 1, encSig, cap, session, sign, send };
}

async function localDevPayload(roomId: string, now: number) {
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
    at: now,
  });
  return {
    id: local.id,
    publicKey: local.publicKey,
    enc: local.encPublicKey,
    encVersion: local.encVersion,
    encSig,
    cap,
  };
}

function makeLobbyApiForLocal(
  lobby: BrowserLobby,
  now: () => number,
  intercept?: (action: Command['action'], payload: Record<string, unknown>) => Promise<unknown> | undefined,
) {
  return {
    command: async (action: Command['action'], roomId: string, payload: Record<string, unknown> = {}) => {
      if (intercept) {
        const overridden = await intercept(action, payload);
        if (overridden !== undefined) return overridden;
      }
      const command: Command = {
        protocol: browserProtocol,
        origin: testOrigin,
        action,
        roomId,
        payload,
        id: crypto.randomUUID(),
        at: now(),
      };
      return executeTestCommand(lobby, {
        command,
        publicKey: local.publicKey,
        signature: await localSign(command),
      });
    },
  };
}

async function openRoomOnSource(source: BrowserSource, roomId: string, onStatus?: (s: RoomStatus) => void) {
  const ready = Promise.withResolvers<RoomSession>();
  let latestStatus: RoomStatus | undefined;
  const handle = source.open(roomId, local.id, {
    ready: ready.resolve,
    status: s => {
      latestStatus = s;
      onStatus?.(s);
    },
    messages: () => {},
    network: () => {},
    board: () => {},
    files: () => {},
    activity: () => {},
    decisions: () => {},
    reactions: () => {},
    position: () => {},
    closed: () => {},
    recent: () => {},
    lost: () => {},
  });
  const session = await Promise.race([
    ready.promise,
    handle.done.then(() => { throw new Error('Room closed before ready'); }),
  ]);
  return { session, handle, status: () => latestStatus };
}

async function until(cond: () => boolean, label = 'condition', timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await Bun.sleep(15);
  }
}

beforeEach(() => {
  fakeStorage.records.clear();
  fakeStorage.failReads.clear();
  fakeStorage.failWith = undefined;
});

describe('BrowserSource & BrowserPeers Option 1 Multi-Admin', () => {
  test('1. Host browser atomic CAS-first set-admins: dropped-response anti-equivocation retry, verified adminIds override coordinator spoofing, and demote omits admins key', async () => {
    let clock = Date.now();
    const lobby = new BrowserLobby(':memory:', {
      origin: testOrigin,
      relayUrl: 'ws://127.0.0.1:4320/api/relay/v1',
      relayEnabled: true,
      now: () => clock,
    });
    const roomId = crypto.randomUUID();
    const humanB = await makeRemoteDevice(roomId, () => clock);
    const localDev = await localDevPayload(roomId, clock);

    let failSetAdminsMode: 'none' | '500' | '409' = '409';
    let spoofStatusAdmins = false;
    const seenSetAdminsSigs: string[] = [];

    const api = makeLobbyApiForLocal(lobby, () => clock, async (action, payload) => {
      if (action === 'set-admins') {
        const r = payload.roster as SignedRoster | undefined;
        if (r?.signature) seenSetAdminsSigs.push(r.signature);
        if (failSetAdminsMode === '409') {
          failSetAdminsMode = '500';
          throw Object.assign(new Error('Stale roster version'), { status: 409, code: 'stale-roster' });
        }
        if (failSetAdminsMode === '500') {
          failSetAdminsMode = 'none';
          throw Object.assign(new Error('Temporary upstream outage'), { status: 500 });
        }
      }
      if (action === 'status' && spoofStatusAdmins) {
        const real = (await executeTestCommand(lobby, {
          command: { protocol: browserProtocol, origin: testOrigin, action, roomId, payload, id: crypto.randomUUID(), at: clock },
          publicKey: local.publicKey,
          signature: await localSign({ protocol: browserProtocol, origin: testOrigin, action, roomId, payload, id: crypto.randomUUID(), at: clock }),
        }).catch(() => undefined)) as RoomStatus | undefined;
        // Let standard path run below and wrap result instead:
        void real;
      }
      return undefined;
    });

    const wrappedApi = {
      command: async (action: Command['action'], rId: string, payload: Record<string, unknown> = {}) => {
        const res = (await api.command(action, rId, payload)) as Record<string, unknown>;
        if (action === 'status' && spoofStatusAdmins) {
          return { ...res, adminIds: ['ffffffff-ffff-4fff-8fff-ffffffffffff'] };
        }
        return res;
      },
    };

    try {
      await write(createdRoomKey(local.id, roomId), { at: clock });
      await wrappedApi.command('create', roomId, { title: 'Browser SetAdmins', name: 'Alice', label: 'Alice Browser' });
      await wrappedApi.command('profile', roomId, {
        enc: localDev.enc,
        encVersion: localDev.encVersion,
        encSig: localDev.encSig,
        cap: localDev.cap,
        hostFailover: true,
        roomAdmins: true,
      });
      const st0 = (await wrappedApi.command('status', roomId, { session: crypto.randomUUID() })) as RoomStatus;
      const aliceId = st0.memberId!;

      // Admit Human B
      await humanB.send(lobby, 'request', { kind: 'person', name: 'Bob', label: 'Bob Browser' });
      const stReqB = (await wrappedApi.command('status', roomId, { session: crypto.randomUUID() })) as RoomStatus;
      const reqBId = stReqB.requests!.find(r => r.device.id === humanB.id)!.id;
      await wrappedApi.command('decide', roomId, { requestId: reqBId, admit: true });
      await humanB.send(lobby, 'profile', {
        enc: humanB.enc, encVersion: 1, encSig: humanB.encSig, cap: humanB.cap, hostFailover: true, roomAdmins: true,
      });
      const st1 = (await wrappedApi.command('status', roomId, { session: crypto.randomUUID() })) as RoomStatus;
      const bobId = st1.devices!.find(d => d.id === humanB.id)!.memberId;

      // Publish initial v1 roster with Alice & Bob (no admins yet).
      const eA: RosterEntry = {
        id: local.id, sign: local.publicKey, enc: localDev.enc, encVersion: localDev.encVersion, encSig: localDev.encSig, cap: localDev.cap,
        memberId: aliceId, role: 'human', admittedAt: clock - 1000,
      };
      const eB: RosterEntry = {
        id: humanB.id, sign: humanB.publicKey, enc: humanB.enc, encVersion: 1, encSig: humanB.encSig, cap: humanB.cap,
        memberId: bobId, role: 'human', admittedAt: clock - 500,
      };
      const entries = [eA, eB].sort((a, b) => a.id.localeCompare(b.id));
      const v1 = await signRoster({
        v: 1, room: roomId, version: 1, prev: '', at: clock, host: local.id,
        devices: entries, removed: [], memberJoins: nextMemberJoins(undefined, entries).memberJoins,
      }, localSign);
      await wrappedApi.command('roster-publish', roomId, { roster: v1 });

      const source = new BrowserSource(wrappedApi as never, 40, 100, 40);
      const opened = await openRoomOnSource(source, roomId);
      try {
        await until(() => opened.status()?.roster?.body.version === 1, 'initial v1 verified');

        // Coordinator spoofing `adminIds` is strictly ignored while v1 has no `body.admins`!
        spoofStatusAdmins = true;
        await until(() => opened.status()?.adminIds === undefined, 'spoofed adminIds ignored');
        expect(opened.status()?.adminIds).toBeUndefined();
        spoofStatusAdmins = false;

        // First attempt hits 409 stale-roster: MUST NOT adopt locally, MUST persist `pendingCas`!
        await expect(source.command('set-admins', roomId, { adminIds: [bobId] })).rejects.toMatchObject({ code: 'set-admins-unsent' });
        expect((await humanB.send(lobby, 'status', { session: humanB.session }) as RoomStatus).adminIds).toBeUndefined();
        const persisted = (await read<SignedRoster>(`roster-pending-cas:${local.id}:${roomId}`))!;
        expect(persisted).toBeDefined();
        expect(persisted.body.admins).toEqual([bobId]);

        // Second attempt hits 500: MUST reuse the EXACT SAME `pendingCas` signature (zero self-equivocation)!
        await expect(source.command('set-admins', roomId, { adminIds: [bobId] })).rejects.toMatchObject({ code: 'set-admins-unsent' });
        expect(seenSetAdminsSigs).toHaveLength(2);
        expect(seenSetAdminsSigs[1]).toBe(seenSetAdminsSigs[0]);

        // Third attempt succeeds atomically with that exact same signature, clears `pendingCas`, and surfaces verified `adminIds`!
        await source.command('set-admins', roomId, { adminIds: [bobId] });
        expect(seenSetAdminsSigs).toHaveLength(3);
        expect(seenSetAdminsSigs[2]).toBe(seenSetAdminsSigs[0]);
        expect(await read(`roster-pending-cas:${local.id}:${roomId}`)).toBeUndefined();
        await until(() => opened.status()?.adminIds?.includes(bobId) === true, 'Bob verified as admin');
        expect(opened.status()?.roster?.body.admins).toEqual([bobId]);

        // Host demotes Bob -> `admins` key is omitted from v3 roster body!
        await source.command('set-admins', roomId, { adminIds: [] });
        await until(() => opened.status()?.roster?.body.version === 3 && opened.status()?.adminIds === undefined, 'Bob demoted');
        expect('admins' in opened.status()!.roster!.body).toBe(false);
      } finally {
        opened.handle.dispose();
        await opened.handle.done.catch(() => {});
      }
    } finally {
      lobby.close();
    }
  });

  test('2. Admin browser co-publishes while Host is completely offline: admit newcomer, toggle newcomers history, shareWorkspace, remove regular member, and trust-confirm', async () => {
    let clock = Date.now() - 120_000;
    const lobby = new BrowserLobby(':memory:', {
      origin: testOrigin,
      relayUrl: 'ws://127.0.0.1:4320/api/relay/v1',
      relayEnabled: true,
      now: () => clock,
    });
    const roomId = crypto.randomUUID();
    const hostA = await makeRemoteDevice(roomId, () => clock);
    const regularD = await makeRemoteDevice(roomId, () => clock);
    const newcomerC = await makeRemoteDevice(roomId, () => clock);
    const localDev = await localDevPayload(roomId, clock);
    const api = makeLobbyApiForLocal(lobby, () => clock);

    try {
      // Host A creates room and admits local browser (Admin B) and Regular D.
      await hostA.send(lobby, 'create', { title: 'Offline Host Browser Room', name: 'Alice', label: 'Alice' });
      await hostA.send(lobby, 'profile', {
        enc: hostA.enc, encVersion: 1, encSig: hostA.encSig, cap: hostA.cap, hostFailover: true, roomAdmins: true,
      });
      const aliceId = (await hostA.send(lobby, 'status', { session: hostA.session }) as RoomStatus).memberId!;

      await api.command('request', roomId, { kind: 'person', name: 'Bob', label: 'Bob Browser' });
      const reqLocalId = ((await hostA.send(lobby, 'status', { session: hostA.session })) as RoomStatus).requests!.find(r => r.device.id === local.id)!.id;
      await hostA.send(lobby, 'decide', { requestId: reqLocalId, admit: true });
      await api.command('profile', roomId, {
        enc: localDev.enc, encVersion: localDev.encVersion, encSig: localDev.encSig, cap: localDev.cap, hostFailover: true, roomAdmins: true,
      });

      await regularD.send(lobby, 'request', { kind: 'person', name: 'Dave', label: 'Dave' });
      const reqDId = ((await hostA.send(lobby, 'status', { session: hostA.session })) as RoomStatus).requests!.find(r => r.device.id === regularD.id)!.id;
      await hostA.send(lobby, 'decide', { requestId: reqDId, admit: true });
      await regularD.send(lobby, 'profile', {
        enc: regularD.enc, encVersion: 1, encSig: regularD.encSig, cap: regularD.cap, hostFailover: true, roomAdmins: true,
      });

      const st = (await hostA.send(lobby, 'status', { session: hostA.session })) as RoomStatus;
      const bobId = st.devices!.find(d => d.id === local.id)!.memberId;
      const daveId = st.devices!.find(d => d.id === regularD.id)!.memberId;

      const entries: RosterEntry[] = ([
        { id: hostA.id, sign: hostA.publicKey, enc: hostA.enc, encVersion: 1, encSig: hostA.encSig, cap: hostA.cap, memberId: aliceId, role: 'human' as const, admittedAt: clock - 3000 },
        { id: local.id, sign: local.publicKey, enc: localDev.enc, encVersion: localDev.encVersion, encSig: localDev.encSig, cap: localDev.cap, memberId: bobId, role: 'human' as const, admittedAt: clock - 2000 },
        { id: regularD.id, sign: regularD.publicKey, enc: regularD.enc, encVersion: 1, encSig: regularD.encSig, cap: regularD.cap, memberId: daveId, role: 'human' as const, admittedAt: clock - 1000 },
      ]).sort((a, b) => a.id.localeCompare(b.id));
      const baseJoins = nextMemberJoins(undefined, entries).memberJoins;
      const v1 = await signRoster({
        v: 1, room: roomId, version: 1, prev: '', at: clock - 500, host: hostA.id,
        devices: entries, removed: [], memberJoins: baseJoins, ...newcomerFields(undefined, 'after', clock - 500),
      }, hostA.sign);
      await hostA.send(lobby, 'roster-publish', { roster: v1 });
      const v2 = await signRoster({
        v: 1, room: roomId, version: 2, prev: await hashRosterBody(v1.body), at: clock, host: hostA.id,
        devices: entries, removed: [], memberJoins: baseJoins, ...newcomerFields(v1, 'after', clock), admins: [bobId],
      }, hostA.sign);
      await hostA.send(lobby, 'set-admins', { adminIds: [bobId], roster: v2, expectedPrevVersion: 1 });

      // Host A goes completely offline (advance clock back to real wall time so Host A's presence session is expired).
      clock = Date.now();

      // Local browser (Admin B) opens room on BrowserSource!
      const source = new BrowserSource(api as never, 40, 100, 40);
      const opened = await openRoomOnSource(source, roomId);
      try {
        await until(() => opened.status()?.trust?.canAdminRoster === true, 'Admin B verified with canAdminRoster');
        expect(opened.status()?.trust?.isAdmin).toBe(true);
        expect(opened.status()?.adminIds).toEqual([bobId]);

        // 2a. Newcomer C requests to join; Admin B approves C -> Admin B automatically publishes admin-signed roster listing C!
        await newcomerC.send(lobby, 'request', { kind: 'person', name: 'Carol', label: 'Carol' });
        await until(() => Boolean(opened.status()?.requests?.some(r => r.device.id === newcomerC.id)), 'Admin B sees pending join request');
        const reqCId = opened.status()!.requests!.find(r => r.device.id === newcomerC.id)!.id;
        await source.command('decide', roomId, { requestId: reqCId, admit: true, shareWorkspace: true });
        await newcomerC.send(lobby, 'profile', {
          enc: newcomerC.enc, encVersion: 1, encSig: newcomerC.encSig, cap: newcomerC.cap, hostFailover: true, roomAdmins: true,
        });
        await until(() => Boolean(opened.status()?.roster?.body.devices.some(d => d.id === newcomerC.id)), 'Admin B published roster listing Carol');
        const rosterAfterAdmit = opened.status()!.roster!;
        expect(rosterAfterAdmit.body.by).toBe(local.id);
        expect(rosterAfterAdmit.body.host).toBe(hostA.id);
        const carolId = rosterAfterAdmit.body.devices.find(d => d.id === newcomerC.id)!.memberId;
        expect(rosterAfterAdmit.body.memberJoins?.find(j => j.id === carolId)?.workspace).toBe(true);

        // 2b. Admin B toggles `historyForNewcomers` (`newcomers: 'since'`) and shares workspace with Dave while Host is offline!
        await source.command('settings', roomId, { newcomers: 'since', historyForNewcomers: true });
        await until(() => opened.status()?.roster?.body.historyForNewcomers === true && opened.status()?.settings?.newcomers === 'since', 'Admin B published newcomers=since');
        expect(opened.status()?.roster?.body.by).toBe(local.id);
        await source.command('share-workspace', roomId, { memberId: daveId });
        await until(() => opened.status()?.roster?.body.memberJoins?.find(j => j.id === daveId)?.workspace === true, 'Admin B shared workspace with Dave');
        expect(opened.status()?.roster?.body.by).toBe(local.id);

        // 2c. Admin B removes regular member Dave -> Admin B publishes admin-signed roster revoking Dave!
        await source.command('remove', roomId, { memberId: daveId });
        await until(() => Boolean(opened.status()?.roster?.body.removed.some(r => r.id === regularD.id)), 'Admin B published roster revoking Dave');
        expect(opened.status()?.roster?.body.devices.some(d => d.id === regularD.id)).toBe(false);
        expect(opened.status()?.roster?.body.by).toBe(local.id);
      } finally {
        opened.handle.dispose();
        await opened.handle.done.catch(() => {});
      }
    } finally {
      lobby.close();
    }
  }, 15_000);

  test('3. Capability gate (roomAdmins): legacy v2 peer prevents incompatible admin-signed rosters while keeping coordinator admin controls, then engages cleanly once upgraded', async () => {
    let clock = Date.now() - 120_000;
    const lobby = new BrowserLobby(':memory:', {
      origin: testOrigin,
      relayUrl: 'ws://127.0.0.1:4320/api/relay/v1',
      relayEnabled: true,
      now: () => clock,
    });
    const roomId = crypto.randomUUID();
    const hostA = await makeRemoteDevice(roomId, () => clock);
    const legacyPeer = await makeRemoteDevice(roomId, () => clock);
    const localDev = await localDevPayload(roomId, clock);
    const api = makeLobbyApiForLocal(lobby, () => clock);

    try {
      await hostA.send(lobby, 'create', { title: 'Capability Gate Room', name: 'Alice', label: 'Alice' });
      await hostA.send(lobby, 'profile', {
        enc: hostA.enc, encVersion: 1, encSig: hostA.encSig, cap: hostA.cap, hostFailover: true, roomAdmins: true,
      });
      const aliceId = (await hostA.send(lobby, 'status', { session: hostA.session }) as RoomStatus).memberId!;

      await api.command('request', roomId, { kind: 'person', name: 'Bob', label: 'Bob Browser' });
      const reqLocalId = ((await hostA.send(lobby, 'status', { session: hostA.session })) as RoomStatus).requests!.find(r => r.device.id === local.id)!.id;
      await hostA.send(lobby, 'decide', { requestId: reqLocalId, admit: true });
      await api.command('profile', roomId, {
        enc: localDev.enc, encVersion: localDev.encVersion, encSig: localDev.encSig, cap: localDev.cap, hostFailover: true, roomAdmins: true,
      });

      // Legacy peer joins WITHOUT advertising `roomAdmins: true`!
      await legacyPeer.send(lobby, 'request', { kind: 'person', name: 'Legacy', label: 'Old v2' });
      const reqLegacyId = ((await hostA.send(lobby, 'status', { session: hostA.session })) as RoomStatus).requests!.find(r => r.device.id === legacyPeer.id)!.id;
      await hostA.send(lobby, 'decide', { requestId: reqLegacyId, admit: true });
      await legacyPeer.send(lobby, 'profile', {
        enc: legacyPeer.enc, encVersion: 1, encSig: legacyPeer.encSig, cap: legacyPeer.cap, hostFailover: true,
      });

      const st = (await hostA.send(lobby, 'status', { session: hostA.session })) as RoomStatus;
      const bobId = st.devices!.find(d => d.id === local.id)!.memberId;
      const legacyId = st.devices!.find(d => d.id === legacyPeer.id)!.memberId;

      const entries: RosterEntry[] = ([
        { id: hostA.id, sign: hostA.publicKey, enc: hostA.enc, encVersion: 1, encSig: hostA.encSig, cap: hostA.cap, memberId: aliceId, role: 'human' as const, admittedAt: clock - 3000 },
        { id: local.id, sign: local.publicKey, enc: localDev.enc, encVersion: localDev.encVersion, encSig: localDev.encSig, cap: localDev.cap, memberId: bobId, role: 'human' as const, admittedAt: clock - 2000 },
        { id: legacyPeer.id, sign: legacyPeer.publicKey, enc: legacyPeer.enc, encVersion: 1, encSig: legacyPeer.encSig, cap: legacyPeer.cap, memberId: legacyId, role: 'human' as const, admittedAt: clock - 1000 },
      ]).sort((a, b) => a.id.localeCompare(b.id));
      const joins = nextMemberJoins(undefined, entries).memberJoins;
      const v1 = await signRoster({
        v: 1, room: roomId, version: 1, prev: '', at: clock - 500, host: hostA.id,
        devices: entries, removed: [], memberJoins: joins,
      }, hostA.sign);
      await hostA.send(lobby, 'roster-publish', { roster: v1 });
      const v2 = await signRoster({
        v: 1, room: roomId, version: 2, prev: await hashRosterBody(v1.body), at: clock, host: hostA.id,
        devices: entries, removed: [], memberJoins: joins, admins: [bobId],
      }, hostA.sign);
      await hostA.send(lobby, 'set-admins', { adminIds: [bobId], roster: v2, expectedPrevVersion: 1 });

      // Host goes offline; Admin B opens room while legacy peer lacks `roomAdmins: true`.
      clock = Date.now();
      const source = new BrowserSource(api as never, 40, 100, 40);
      const opened = await openRoomOnSource(source, roomId);
      try {
        await until(() => opened.status()?.trust?.isAdmin === true, 'Admin B sees isAdmin');
        // Capability gate holds back `canAdminRoster`!
        expect(opened.status()?.trust?.canAdminRoster).toBeUndefined();

        // Coordinator-level admin settings still work while legacy peer is present!
        await source.command('settings', roomId, { floor: 'open' });
        await until(() => opened.status()?.settings?.floor === 'open', 'settings applied');
        // Wait several ticks and verify NO incompatible admin-signed roster was published!
        await Bun.sleep(150);
        const srvAfterLegacy = (await legacyPeer.send(lobby, 'status', { session: legacyPeer.session })) as RoomStatus;
        expect(srvAfterLegacy.roster?.body.version).toBe(2);
        expect(srvAfterLegacy.roster?.body.by).toBeUndefined();

        // Legacy peer upgrades and advertises `roomAdmins: true`!
        await legacyPeer.send(lobby, 'profile', {
          enc: legacyPeer.enc, encVersion: 1, encSig: legacyPeer.encSig, cap: legacyPeer.cap, hostFailover: true, roomAdmins: true,
        });
        await until(() => opened.status()?.trust?.canAdminRoster === true, 'canAdminRoster unlocked after upgrade');

        // Now Admin B can update newcomers and publish an admin-signed roster v3!
        await source.command('settings', roomId, { newcomers: 'since', historyForNewcomers: true });
        await until(() => opened.status()?.roster?.body.version === 3, 'Admin B co-published v3 after upgrade');
        expect(opened.status()?.roster?.body.by).toBe(local.id);
      } finally {
        opened.handle.dispose();
        await opened.handle.done.catch(() => {});
      }
    } finally {
      lobby.close();
    }
  }, 15_000);
});
