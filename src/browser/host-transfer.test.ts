import { beforeEach, describe, expect, test } from 'bun:test';
import { BrowserLobby } from '../../server/browser/lobby';
import { executeTestCommand, testOrigin } from '../../server/browser/test-client';
import { BrowserPeers } from './peers';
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
  type MemberJoin,
  type RosterEntry,
  type SignedRoster,
} from './relay-crypto';
import { signDelegatedEntry, signDeviceCapability } from './roster-crypto';
import { nextMemberJoins } from './roster-stamp';
import { pickHostTransferTarget } from './roster-publish';
import { claimFence, identity, sign as localSign, write } from './storage';
import { createdRoomKey } from './roster-trust';
import { fakeStorage, installFakeIndexedDB } from './test-indexeddb';

installFakeIndexedDB();

const local = await identity();

async function makeRemoteDevice(roomId: string, now: number) {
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
  const cap = await signDeviceCapability(sign, { room: roomId, deviceId: id, enc, encVersion: 1, at: now });
  const send = async (lobby: BrowserLobby, action: Command['action'], payload: Record<string, unknown> = {}) => {
    const command: Command = {
      protocol: browserProtocol,
      origin: testOrigin,
      action,
      roomId,
      payload,
      id: crypto.randomUUID(),
      at: now,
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

function makeLobbyApiForLocal(lobby: BrowserLobby, now: () => number, intercept?: (action: Command['action'], payload: Record<string, unknown>) => Promise<unknown> | undefined) {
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

describe('BrowserSource & BrowserPeers atomic CAS-first host transfer', () => {
  test('full Human A -> Human B atomic BrowserSource.command(transfer-host): A cleanly loses host, B immediately gets host authority, publishes v+2, and edits room settings', async () => {
    let clock = Date.now();
    const lobby = new BrowserLobby(':memory:', {
      origin: testOrigin,
      relayUrl: 'ws://127.0.0.1:4320/api/relay/v1',
      relayEnabled: true,
      now: () => clock,
    });

    try {
      const roomId = crypto.randomUUID();
      const devA = await localDevPayload(roomId, clock);
      const devB = await makeRemoteDevice(roomId, clock);
      const apiA = makeLobbyApiForLocal(lobby, () => clock);

      // Human A creates the room through BrowserSource (which marks room-created so A publishes genesis roster v1).
      const sourceA = new BrowserSource(apiA as never, 40, 100, 40);
      await sourceA.command('create', roomId, {
        title: 'Atomic Transfer E2E',
        name: 'Ada',
        label: 'Browser A',
        enc: devA.enc,
        encVersion: devA.encVersion,
        encSig: devA.encSig,
        cap: devA.cap,
        hostFailover: true,
      });

      const opened = await openRoomOnSource(sourceA, roomId);
      try {
        // Wait for A to publish genesis v1 roster.
        await until(() => (opened.status()?.roster?.body.version ?? 0) >= 1, 'A genesis roster v1');
        const memberA = opened.status()!.memberId!;

        // Human B requests to join and A admits B through BrowserSource (so A vouches for B and lists B in v2!).
        await devB.send(lobby, 'request', {
          name: 'Bia',
          label: 'Browser B',
          kind: 'person',
          enc: devB.enc,
          encVersion: devB.encVersion,
          encSig: devB.encSig,
          cap: devB.cap,
          hostFailover: true,
        });
        await until(() => (opened.status()?.requests?.length ?? 0) === 1, 'B join request visible to A');
        const reqB = opened.status()!.requests![0]!;
        await sourceA.command('decide', roomId, { requestId: reqB.id, admit: true });

        const bStatusPre = (await devB.send(lobby, 'status', { session: devB.session })) as RoomStatus;
        const memberB = bStatusPre.memberId!;

        // Wait for A's roster to list B as a confirmed non-delegated human device.
        await until(
          () => Boolean(opened.status()?.roster?.body.devices.some(d => d.id === devB.id && !d.cert)),
          'A roster listing B',
        );
        const preTransferVersion = opened.status()!.roster!.body.version;

        // Open B's BrowserPeers engine so we verify B's real cryptographic trust view before and after transfer!
        const apiB = {
          command: (action: Command['action'], rId: string, payload: Record<string, unknown> = {}) =>
            devB.send(lobby, action, payload),
        };
        const peersB = new BrowserPeers(apiB as never, roomId, devB.id, devB.session, () => {}, () => {}) as any;
        peersB.fenced(await claimFence(`owner:${devB.id}:${roomId}`));
        await peersB.load();
        const bPreparedBefore = await peersB.prepareStatus(await devB.send(lobby, 'status', { session: devB.session }) as RoomStatus);
        expect(bPreparedBefore.ownerId).toBe(memberA);
        expect(bPreparedBefore.trust?.host).toBe(local.id);

        // Execute atomic host transfer through BrowserSource.command('transfer-host')!
        await sourceA.command('transfer-host', roomId, { memberId: memberB });

        // Wait for A's next status poll to reflect B as owner + host.
        await until(() => opened.status()?.ownerId === memberB && opened.status()?.trust?.host === devB.id, 'A sees B as host');
        expect(opened.status()!.roster!.body.version).toBe(preTransferVersion + 1);
        expect(opened.status()!.roster!.body.tv).toBe(1);
        expect(opened.status()!.roster!.body.host).toBe(devB.id);
        // Both pages can say who made whom the host, and when.
        const handover = { id: `host:${preTransferVersion + 1}`, at: opened.status()!.roster!.body.at, from: memberA, to: memberB };
        expect(opened.status()!.trust?.handovers).toEqual([handover]);

        // B immediately sees ownerId === memberB, trust.host === devB.id, can edit room settings, AND can publish v+2!
        const bStatusAfterRaw = (await devB.send(lobby, 'status', { session: devB.session })) as RoomStatus;
        const bPreparedAfter = await peersB.prepareStatus(bStatusAfterRaw);
        expect(bPreparedAfter.ownerId).toBe(memberB);
        expect(bPreparedAfter.trust?.host).toBe(devB.id);
        expect(peersB.rosterHost()).toBe(devB.id);
        expect(bPreparedBefore.trust?.handovers).toBeUndefined();
        expect(bPreparedAfter.trust?.handovers).toEqual([handover]);

        await devB.send(lobby, 'settings', { floor: 'open' });
        const afterSettings = (await devB.send(lobby, 'status', { session: devB.session })) as RoomStatus;
        expect(afterSettings.settings?.floor).toBe('open');

        // B signs and publishes v+2 chaining on the tv:1 handoff roster!
        const handoff = bStatusAfterRaw.roster!;
        const vNextByB = await signRoster({
          ...handoff.body,
          version: handoff.body.version + 1,
          prev: await hashRosterBody(handoff.body),
          at: clock + 500,
          host: devB.id,
          tv: undefined,
        }, devB.sign);
        const pubRes = (await devB.send(lobby, 'roster-publish', { roster: vNextByB })) as { roster?: SignedRoster };
        expect(pubRes.roster?.signature).toBe(vNextByB.signature);

        // A also cleanly adopts B's v+2 on its next poll!
        await until(() => opened.status()?.roster?.body.version === vNextByB.body.version, 'A adopts v+2 by B');
        await peersB.close();
      } finally {
        opened.handle.dispose();
        await opened.handle.done.catch(() => {});
      }
    } finally {
      lobby.close();
    }
  });

  test('strictly CAS-first on single-host room: network failure and 409 stale-roster leave zero DB mutation, zero local lockout, and retry succeeds cleanly', async () => {
    let clock = Date.now();
    const lobby = new BrowserLobby(':memory:', {
      origin: testOrigin,
      relayUrl: 'ws://127.0.0.1:4320/api/relay/v1',
      relayEnabled: true,
      now: () => clock,
    });

    try {
      const roomId = crypto.randomUUID();
      const devA = await localDevPayload(roomId, clock);
      const devB = await makeRemoteDevice(roomId, clock);
      let failMode: 'network' | '409' | 'none' = 'network';
      let transferCalls = 0;

      const apiA = makeLobbyApiForLocal(lobby, () => clock, async (action) => {
        if (action === 'transfer-host') {
          transferCalls++;
          if (failMode === 'network') {
            throw Object.assign(new Error('Cannot reach the room service.'), { code: 'room-service-unreachable' });
          }
          if (failMode === '409') {
            throw Object.assign(new Error('A newer roster was already published. Refresh and try again.'), { status: 409, code: 'stale-roster' });
          }
        }
        return undefined;
      });

      const sourceA = new BrowserSource(apiA as never, 40, 100, 40);
      await sourceA.command('create', roomId, {
        title: 'Retryable Single-Host Room',
        name: 'Ada',
        label: 'Browser A',
        enc: devA.enc,
        encVersion: devA.encVersion,
        encSig: devA.encSig,
        cap: devA.cap,
      });

      const opened = await openRoomOnSource(sourceA, roomId);
      try {
        await until(() => (opened.status()?.roster?.body.version ?? 0) >= 1, 'v1');
        const memberA = opened.status()!.memberId!;
        await devB.send(lobby, 'request', {
          name: 'Bia',
          label: 'Browser B',
          kind: 'person',
          enc: devB.enc,
          encVersion: devB.encVersion,
          encSig: devB.encSig,
          cap: devB.cap,
        });
        await until(() => (opened.status()?.requests?.length ?? 0) === 1, 'reqB');
        await sourceA.command('decide', roomId, { requestId: opened.status()!.requests![0]!.id, admit: true });
        const memberB = ((await devB.send(lobby, 'status', { session: devB.session })) as RoomStatus).memberId!;
        await until(() => Boolean(opened.status()?.roster?.body.devices.some(d => d.id === devB.id)), 'v2 listing B');
        const vBefore = opened.status()!.roster!.body.version;

        // 1. Network error on single-host transfer-host: ZERO local lockout, ZERO DB mutation!
        await expect(sourceA.command('transfer-host', roomId, { memberId: memberB })).rejects.toMatchObject({
          code: 'room-service-unreachable',
        });
        expect(transferCalls).toBe(1);
        expect(((await devB.send(lobby, 'status', { session: devB.session })) as RoomStatus).ownerId).toBe(memberA);
        expect(opened.status()!.trust?.host).toBe(local.id);
        expect(opened.status()!.roster!.body.version).toBe(vBefore);

        // 2. 409 stale-roster on single-host transfer-host: ZERO local lockout, ZERO DB mutation!
        failMode = '409';
        await expect(sourceA.command('transfer-host', roomId, { memberId: memberB })).rejects.toMatchObject({
          code: 'host-transfer-unsent',
        });
        expect(transferCalls).toBe(2);
        expect(((await devB.send(lobby, 'status', { session: devB.session })) as RoomStatus).ownerId).toBe(memberA);
        expect(opened.status()!.trust?.host).toBe(local.id);

        // 3. Retry succeeds atomically on the same single-host device!
        failMode = 'none';
        await sourceA.command('transfer-host', roomId, { memberId: memberB });
        expect(transferCalls).toBe(3);
        await until(() => opened.status()?.ownerId === memberB && opened.status()?.trust?.host === devB.id, 'retry succeeded');
      } finally {
        opened.handle.dispose();
        await opened.handle.done.catch(() => {});
      }
    } finally {
      lobby.close();
    }
  });

  test('target eligibility & secondary host device (#494): refuses delegated/unconfirmed targets, prefers online capable device, and secondary host fails over then transfers (or refuses if legacy)', async () => {
    const roomId = crypto.randomUUID();
    const now = Date.now();
    const memberA = crypto.randomUUID();
    const memberB = crypto.randomUUID();
    const devA1 = await makeRemoteDevice(roomId, now);
    const devA2 = await localDevPayload(roomId, now); // this browser is secondary host device A2!
    const devBOffline = await makeRemoteDevice(roomId, now);
    const devBOnline = await makeRemoteDevice(roomId, now);
    const devBDelegated = await makeRemoteDevice(roomId, now);

    const makeEntry = (d: { id: string; publicKey: string; enc: string; encVersion: number; encSig: string; cap: any }, memberId: string): RosterEntry => ({
      id: d.id,
      sign: d.publicKey,
      enc: d.enc,
      encVersion: d.encVersion,
      encSig: d.encSig,
      cap: d.cap,
      memberId,
      role: 'human',
      admittedAt: now - 10_000,
    });
    const entryA1 = makeEntry(devA1, memberA);
    const entryA2 = makeEntry(devA2, memberA);
    const entryBOff = makeEntry(devBOffline, memberB);
    const entryBOn = makeEntry(devBOnline, memberB);
    const memberJoins: MemberJoin[] = nextMemberJoins(undefined, [entryA1, entryA2, entryBOff, entryBOn]).memberJoins;

    const v1 = await signRoster({
      v: 1,
      room: roomId,
      version: 1,
      prev: '',
      at: now,
      host: devA1.id, // A1 is current host; local browser is secondary device A2!
      devices: [entryA1, entryA2, entryBOff, entryBOn].sort((a, b) => a.id.localeCompare(b.id)),
      removed: [],
      memberJoins,
    }, devA1.sign);

    // 1. pickHostTransferTarget prefers the online device of memberB over the offline one.
    const picked = pickHostTransferTarget(v1, memberB, [
      { id: devBOffline.id, memberId: memberB },
      { id: devBOnline.id, memberId: memberB, session: 's-online', hostFailover: true },
    ]);
    expect(picked?.id).toBe(devBOnline.id);

    // 2. Delegated-only target member is refused with undefined (host-transfer-target-missing).
    const certB = await signDelegatedEntry(devA1.sign, roomId, makeEntry(devBDelegated, memberB), devA1.id, {
      version: 1,
      hash: await hashRosterBody(v1.body),
    });
    const delegatedOnlyRoster = await signRoster({
      v: 1,
      room: roomId,
      version: 1,
      prev: '',
      at: now,
      host: devA1.id,
      devices: [entryA1, entryA2, { ...makeEntry(devBDelegated, memberB), cert: certB }].sort((a, b) => a.id.localeCompare(b.id)),
      removed: [],
      memberJoins: nextMemberJoins(undefined, [entryA1, entryA2, makeEntry(devBDelegated, memberB)]).memberJoins,
    }, devA1.sign);
    expect(pickHostTransferTarget(delegatedOnlyRoster, memberB)).toBeUndefined();

    // 3. Secondary host device A2 in a legacy (non-hostFailover) room refuses pre-flight with host-transfer-not-host (zero server calls).
    const calls: { action: string; payload: any }[] = [];
    const api = {
      command: async (action: string, _r: string, payload: any) => {
        calls.push({ action, payload });
        if (action === 'roster-publish' || action === 'transfer-host') return { roster: payload.roster };
        return {};
      },
    };
    const makeStatus = (hostFailover: boolean): RoomStatus => ({
      roomId,
      title: 'Secondary Host Room',
      epoch: 'e1',
      hostOnline: true,
      deviceId: local.id,
      memberId: memberA,
      ownerId: memberA,
      members: [
        { id: memberA, name: 'Ada', role: 'human', joinedAt: now - 10_000 },
        { id: memberB, name: 'Bia', role: 'human', joinedAt: now - 10_000 },
      ],
      devices: [
        { id: devA1.id, publicKey: devA1.publicKey, label: 'A1', memberId: memberA, admittedAt: now - 10_000, enc: devA1.enc, encVersion: 1, encSig: devA1.encSig, cap: devA1.cap, ...(hostFailover ? { hostFailover: true as const } : {}) },
        { id: devA2.id, publicKey: devA2.publicKey, label: 'A2', memberId: memberA, admittedAt: now - 10_000, enc: devA2.enc, encVersion: devA2.encVersion, encSig: devA2.encSig, cap: devA2.cap, session: 's-a2', ...(hostFailover ? { hostFailover: true as const } : {}) },
        { id: devBOffline.id, publicKey: devBOffline.publicKey, label: 'B1', memberId: memberB, admittedAt: now - 10_000, enc: devBOffline.enc, encVersion: 1, encSig: devBOffline.encSig, cap: devBOffline.cap, ...(hostFailover ? { hostFailover: true as const } : {}) },
        { id: devBOnline.id, publicKey: devBOnline.publicKey, label: 'B2', memberId: memberB, admittedAt: now - 10_000, enc: devBOnline.enc, encVersion: 1, encSig: devBOnline.encSig, cap: devBOnline.cap, session: 's-b2', ...(hostFailover ? { hostFailover: true as const } : {}) },
      ],
      roster: v1,
    });

    const engine = new BrowserPeers(api as never, roomId, local.id, 's-a2', () => {}, () => {}) as any;
    engine.fenced(await claimFence(`owner:${local.id}:${roomId}`));
    await engine.load();
    await engine.update(makeStatus(false));
    expect((await engine.prepareStatus(makeStatus(false))).trust?.canFailoverHost).toBeUndefined();
    await expect(engine.transferHost(memberB)).rejects.toMatchObject({ code: 'host-transfer-not-host' });
    expect(calls.filter(c => c.action === 'transfer-host' || c.action === 'roster-publish')).toHaveLength(0);

    // 4. Secondary host device A2 in a failover-enabled room (#494) seamlessly fails over v1 -> v2 via roster-publish
    //    and then submits atomic transfer-host v2 -> v3 targeting devBOnline!
    calls.length = 0;
    const preparedFailover = await engine.prepareStatus(makeStatus(true));
    expect(preparedFailover.trust?.canFailoverHost).toBe(true);
    await engine.update(makeStatus(true));
    await engine.transferHost(memberB);

    const rosterPub = calls.find(c => c.action === 'roster-publish');
    const hostXfer = calls.find(c => c.action === 'transfer-host');
    expect(rosterPub?.payload.roster.body).toMatchObject({ version: 2, host: local.id });
    expect(rosterPub?.payload.roster.body.tv).toBeUndefined();
    expect(hostXfer?.payload).toMatchObject({ memberId: memberB, expectedPrevVersion: 2 });
    expect(hostXfer?.payload.roster.body).toMatchObject({ version: 3, host: devBOnline.id, tv: 1 });
    expect(engine.verifiedRoster.body.version).toBe(3);
    expect(engine.verifiedRoster.body.host).toBe(devBOnline.id);
    await engine.close();
  });

  test('BrowserSource.command(transfer-host) refuses during admissionsPaused upgrade wait', async () => {
    const roomId = crypto.randomUUID();
    const memberA = crypto.randomUUID();
    const memberB = crypto.randomUUID();
    const now = Date.now();
    const devA = await localDevPayload(roomId, now);
    const devB = await makeRemoteDevice(roomId, now);

    // Pre-capability (legacy) roster: verified as rosterAnchor, NOT verifiedRoster -> admissionsPaused() === true!
    const legacyV1 = await signRoster({
      v: 1,
      room: roomId,
      version: 1,
      prev: '',
      at: now,
      host: local.id,
      devices: [
        { id: local.id, sign: local.publicKey, enc: devA.enc, encVersion: devA.encVersion, encSig: devA.encSig, memberId: memberA, role: 'human' as const },
        { id: devB.id, sign: devB.publicKey, enc: devB.enc, encVersion: 1, encSig: devB.encSig, memberId: memberB, role: 'human' as const },
      ].sort((a, b) => a.id.localeCompare(b.id)),
      removed: [],
    }, localSign);
    await write(createdRoomKey(local.id, roomId), now);

    let transferSent = false;
    const api = {
      command: async (action: string) => {
        if (action === 'transfer-host') transferSent = true;
        if (action === 'status') {
          return {
            roomId,
            title: 'Upgrading Room',
            epoch: 'e1',
            hostOnline: true,
            deviceId: local.id,
            memberId: memberA,
            ownerId: memberA,
            members: [
              { id: memberA, name: 'Ada', role: 'human' },
              { id: memberB, name: 'Bia', role: 'human' },
            ],
            // Omit local enc so host does not immediately auto-upgrade legacyV1 during the test.
            devices: [
              { id: local.id, publicKey: local.publicKey, label: 'A', memberId: memberA, admittedAt: now - 1000 },
              { id: devB.id, publicKey: devB.publicKey, label: 'B', memberId: memberB, admittedAt: now - 1000 },
            ],
            roster: legacyV1,
          };
        }
        return {};
      },
    };
    const source = new BrowserSource(api as never, 50, 100, 50);
    const opened = await openRoomOnSource(source, roomId);
    try {
      await until(() => Boolean(opened.status()), 'first status');
      await expect(source.command('transfer-host', roomId, { memberId: memberB })).rejects.toMatchObject({
        code: 'admission-roster-upgrading',
      });
      expect(transferSent).toBe(false);
    } finally {
      opened.handle.dispose();
      await opened.handle.done.catch(() => {});
    }
  });

  test('anti-equivocation on ambiguous network drop, exact-signature retry on 503, definite-4xx clear, and pre-flight self-transfer refusal', async () => {
    const roomId = crypto.randomUUID();
    const memberA = crypto.randomUUID();
    const memberB = crypto.randomUUID();
    const memberC = crypto.randomUUID();
    let clock = Date.now();
    const devA = await localDevPayload(roomId, clock);
    const devB = await makeRemoteDevice(roomId, clock);
    const devC = await makeRemoteDevice(roomId, clock);

    const entryA: RosterEntry = {
      id: local.id, sign: local.publicKey, enc: devA.enc, encVersion: devA.encVersion, encSig: devA.encSig, cap: devA.cap,
      memberId: memberA, role: 'human', admittedAt: clock - 10_000,
    };
    const entryB: RosterEntry = {
      id: devB.id, sign: devB.publicKey, enc: devB.enc, encVersion: 1, encSig: devB.encSig, cap: devB.cap,
      memberId: memberB, role: 'human', admittedAt: clock - 9_000,
    };
    const entryC: RosterEntry = {
      id: devC.id, sign: devC.publicKey, enc: devC.enc, encVersion: 1, encSig: devC.encSig, cap: devC.cap,
      memberId: memberC, role: 'human', admittedAt: clock - 8_000,
    };
    const devicesSorted = [entryA, entryB, entryC].sort((a, b) => a.id.localeCompare(b.id));
    const v1 = await signRoster({
      v: 1,
      room: roomId,
      version: 1,
      prev: '',
      at: clock - 5_000,
      host: local.id,
      devices: devicesSorted,
      removed: [],
      memberJoins: nextMemberJoins(undefined, devicesSorted).memberJoins,
    }, localSign);
    await write(createdRoomKey(local.id, roomId), clock - 10_000);

    let stored: SignedRoster = v1;
    let ownerId = memberA;
    let mode: 'drop-after-commit' | '503' | '400' | 'ok' = '503';
    const sent: { action: string; payload: any }[] = [];

    const api = {
      command: async (action: string, _r: string, payload: any) => {
        if (action === 'transfer-host' || action === 'roster-publish') {
          sent.push({ action, payload });
          if (mode === '503') throw Object.assign(new Error('Service unavailable'), { status: 503 });
          if (mode === '400') throw Object.assign(new Error('Bad target'), { status: 400 });
          if (mode === 'drop-after-commit') {
            // Coordinator commits v2 atomically, then HTTP response drops (502)!
            stored = payload.roster;
            ownerId = payload.memberId;
            throw Object.assign(new Error('Bad Gateway'), { status: 502 });
          }
          stored = payload.roster;
          if (action === 'transfer-host') ownerId = payload.memberId;
          return { roster: stored };
        }
        return {};
      },
    };

    const statusOf = (): RoomStatus => ({
      roomId,
      title: 'Equivocation Guard Room',
      epoch: 'e1',
      hostOnline: true,
      deviceId: local.id,
      memberId: memberA,
      ownerId,
      members: [
        { id: memberA, name: 'Ada', role: 'human', joinedAt: clock - 10_000 },
        { id: memberB, name: 'Bia', role: 'human', joinedAt: clock - 9_000 },
        { id: memberC, name: 'Ciro', role: 'human', joinedAt: clock - 8_000 },
      ],
      devices: [
        { id: local.id, publicKey: local.publicKey, label: 'A', memberId: memberA, admittedAt: clock - 10_000, enc: devA.enc, encVersion: devA.encVersion, encSig: devA.encSig, cap: devA.cap, session: 's-a' },
        { id: devB.id, publicKey: devB.publicKey, label: 'B', memberId: memberB, admittedAt: clock - 9_000, enc: devB.enc, encVersion: 1, encSig: devB.encSig, cap: devB.cap, session: 's-b' },
        { id: devC.id, publicKey: devC.publicKey, label: 'C', memberId: memberC, admittedAt: clock - 8_000, enc: devC.enc, encVersion: 1, encSig: devC.encSig, cap: devC.cap, session: 's-c' },
      ],
      roster: stored,
    });

    const engine = new BrowserPeers(api as never, roomId, local.id, 's-a', () => {}, () => {}) as any;
    engine.now = () => clock;
    engine.fenced(await claimFence(`owner:${local.id}:${roomId}`));
    await engine.load();
    await engine.update(statusOf());

    // 1. Pre-flight self-transfer guard refuses BEFORE signing or making any network call!
    await expect(engine.transferHost(memberA)).rejects.toMatchObject({ code: 'host-transfer-target-missing' });
    await expect(engine.publishHostTransfer(local.id)).rejects.toMatchObject({ code: 'host-transfer-target-missing' });
    expect(sent).toHaveLength(0);

    // 2. Definite pre-commit 400 clears pendingCas cleanly so another target can be tried immediately.
    mode = '400';
    await expect(engine.transferHost(memberC)).rejects.toMatchObject({ code: 'host-transfer-unsent' });
    expect(engine.pendingCas).toBeUndefined();
    expect(sent).toHaveLength(1);

    // 3. Transient pre-commit 503 keeps pendingCas; attempting a DIFFERENT target (C) is refused (no competing v2'),
    //    retrying the SAME target (B) after clock advances re-sends the EXACT SAME roster.signature!
    sent.length = 0;
    mode = '503';
    await expect(engine.transferHost(memberB)).rejects.toMatchObject({ code: 'host-transfer-unsent' });
    expect(sent).toHaveLength(1);
    const firstSig = sent[0]!.payload.roster.signature as string;
    expect(engine.pendingCas?.signature).toBe(firstSig);
    expect(engine.verifiedRoster.signature).toBe(v1.signature);

    // Different target C MUST refuse while ambiguous pendingCas for B is pending.
    await expect(engine.transferHost(memberC)).rejects.toMatchObject({ code: 'host-transfer-unsent' });
    expect(sent).toHaveLength(1);

    // Advance clock so a naive re-sign would produce a different `at` and different signature; retry MUST reuse firstSig!
    clock += 60_000;
    mode = 'drop-after-commit';
    await expect(engine.transferHost(memberB)).rejects.toMatchObject({ code: 'host-transfer-unsent' });
    expect(sent).toHaveLength(2);
    expect(sent[1]!.action).toBe('transfer-host');
    expect(sent[1]!.payload.roster.signature).toBe(firstSig);
    // Coordinator HAS committed v2 now, while A's response dropped! A MUST still hold pendingCas=firstSig (zero competing v2'!).
    expect(stored.signature).toBe(firstSig);
    expect(engine.pendingCas?.signature).toBe(firstSig);
    expect(engine.verifiedRoster.signature).toBe(v1.signature);

    // 4. Even if background publishHostRoster runs after ROSTER_REFRESH_MS while status is still stale at v1,
    //    deliverPendingCas routes via `transfer-host` using the EXACT same firstSig (NEVER signing a competing v2'!).
    clock += 10 * 60_000;
    const staleStatus = { ...statusOf(), ownerId: memberA, roster: v1 };
    mode = '503';
    engine.lastRosterPublishAt = 0;
    await engine.maybePublishRoster(staleStatus);
    expect(sent).toHaveLength(3);
    expect(sent[2]!.action).toBe('transfer-host');
    expect(sent[2]!.payload).toMatchObject({ memberId: memberB, expectedPrevVersion: 1 });
    expect(sent[2]!.payload.roster.signature).toBe(firstSig);
    expect(engine.rosterFork).toBeUndefined();

    // 5. Next poll delivers the coordinator's committed v2 -> reconciles cleanly with ZERO second signature and ZERO fork!
    await engine.update(statusOf());
    engine.lastRosterPublishAt = 0;
    await engine.maybePublishRoster(statusOf());
    expect(engine.verifiedRoster.signature).toBe(firstSig);
    expect(engine.verifiedRoster.body.host).toBe(devB.id);
    expect(engine.pendingCas).toBeUndefined();
    expect(engine.rosterFork).toBeUndefined();
    expect(new Set(sent.map(s => s.payload.roster.signature))).toEqual(new Set([firstSig]));
    await engine.close();
  });
});
