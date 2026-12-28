/**
 * Coordinator (`BrowserLobby`) + Agent/Person Bridge (`runBridge`) multi-device host failover integration tests (#363 Part 3 / AC2).
 *
 * Covers:
 * 1. Coordinator `hostFailover` capability persistence across `create`, `request`, `agent-redeem`, `profile`, and protocol >= 3.
 * 2. Coordinator CAS serialization: concurrent & staggered host publishes return `409 stale-roster` while duplicate replays
 *    and unauthorized callers (delegated, agent, non-host, removed) return `400`.
 * 3. Surviving person bridge (`runBridge`) fails over when original host device is offline, admits newcomer, removes the
 *    lost original host device, and rotates VFS keys to Epoch 2 with revocation cutoff.
 * 4. Two concurrent surviving person bridges converge via `409 stale-roster` without local forks or host ping-pong.
 * 5. Capability gate: legacy v2 peer blocks failover publishing until upgraded, then failover succeeds immediately.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RTCPeerConnection } from 'werift';
import { BrowserLobby } from './lobby';
import { openBridgeVfsRuntime } from '../vfs-runtime';
import {
  BrowserAgent,
  recordLocalAdmission,
  recordLocalRemoval,
  relayListenOnce,
  runBridge,
} from '../browser-agent';
import {
  base64,
  browserProtocol,
  deviceId,
  encode,
  type Command,
  type RoomStatus,
  type SignedCommand,
} from '../../src/browser/protocol';
import { deviceCodeRequest, linkCandidates, newDeviceCodeAsk } from '../../src/browser/device-code';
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
import { nextMemberJoins } from '../../src/browser/roster-stamp';
import { VfsRoomEngine } from '../../src/browser/vfs/engine';
import { MemoryVfsStore } from '../../src/browser/vfs/store';

const origin = 'http://127.0.0.1:4312';
const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function makeClient(lobby: BrowserLobby, now: () => number = Date.now) {
  const keys = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])) as CryptoKeyPair;
  const publicKey = base64(await crypto.subtle.exportKey('raw', keys.publicKey));
  const id = await deviceId(publicKey);
  const encPair = await generateEncKeyPair(false);
  const enc = await exportRawPublicKey(encPair.publicKey);
  const sign = async (value: unknown) =>
    base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, encode(value)));
  const encFields = async (roomId: string, withFailover = true) => {
    const encSig = await signEncBinding(sign, { room: roomId, deviceId: id, enc, encVersion: 1 });
    const cap = await signDeviceCapability(sign, { room: roomId, deviceId: id, enc, encVersion: 1, at: 1 });
    return { enc, encVersion: 1, encSig, cap, ...(withFailover ? { hostFailover: true as const } : {}) };
  };
  const send = async (action: Command['action'], roomId: string, payload: Record<string, unknown> = {}, declared = 2) => {
    const command: Command = { protocol: browserProtocol, origin, id: crypto.randomUUID(), at: now(), action, roomId, payload };
    const signed: SignedCommand = { command, publicKey, signature: await sign(command) };
    return lobby.execute(signed, '127.0.0.1', undefined, declared);
  };
  const status = (roomId: string, session = crypto.randomUUID()) =>
    send('status', roomId, { session }) as Promise<RoomStatus>;
  return { id, publicKey, enc, encPrivate: encPair.privateKey, sign, encFields, send, status };
}

type TestClient = Awaited<ReturnType<typeof makeClient>>;

async function linkCompanion(
  approver: { send: (action: Command['action'], roomId: string, payload?: Record<string, unknown>, declared?: number) => Promise<unknown> },
  joiner: { publicKey: string; send: (action: Command['action'], roomId: string, payload?: Record<string, unknown>, declared?: number) => Promise<unknown> },
  roomId: string,
  extraRequest: Record<string, unknown>,
  now: () => number = Date.now,
  declared = 2,
) {
  const ask = newDeviceCodeAsk(now());
  const codeFields = await deviceCodeRequest(ask, roomId, joiner.publicKey);
  await joiner.send('request', roomId, { kind: 'companion', ...codeFields, ...extraRequest }, declared);
  const listed = (await approver.send('link', roomId, { codeRequests: true })) as { codeRequests?: unknown };
  const link = await linkCandidates(ask.code, roomId, listed?.codeRequests, now());
  if (!link) throw new Error('Failed to derive companion link candidates');
  await approver.send('link', roomId, { lookups: link.lookups });
}

function stubPc(): RTCPeerConnection {
  const channel = () => ({
    readyState: 'connecting',
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    bufferedAmountLow: { subscribe() {} },
    stateChanged: { subscribe() {} },
    onMessage: { subscribe() {} },
    send() {},
    close() {},
  });
  return {
    connectionState: 'connecting',
    iceConnectionState: 'checking',
    signalingState: 'stable',
    onDataChannel: { subscribe() {} },
    connectionStateChange: { subscribe() {} },
    iceConnectionStateChange: { subscribe() {} },
    onIceCandidate: { subscribe() { return { unSubscribe() {} }; } },
    createDataChannel: channel,
    createOffer: async () => ({ type: 'offer', sdp: 'v=0\r\n' }),
    createAnswer: async () => ({ type: 'answer', sdp: 'v=0\r\n' }),
    async setLocalDescription() {},
    async setRemoteDescription() {},
    setConfiguration: () => {},
    close: async () => {},
  } as unknown as RTCPeerConnection;
}

async function until(fn: () => boolean, label: string, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function makePersonBridge(lobby: BrowserLobby, roomId: string, now: () => number = Date.now) {
  const home = mkdtempSync(join(tmpdir(), 'mr-bridge-failover-'));
  dirs.push(home);
  const bridge = new BrowserAgent(home, origin, roomId, { person: { identityFile: join(home, 'identity.json') } });
  const id = await bridge.ensureIdentity();
  mkdirSync(join(bridge.dir, 'outbox'), { recursive: true });
  writeFileSync(join(bridge.dir, 'room.json'), JSON.stringify({ origin, roomId }));
  const send = async (action: Command['action'], rId: string, payload: Record<string, unknown> = {}, declared = 2) => {
    const command: Command = { protocol: browserProtocol, origin, id: crypto.randomUUID(), at: now(), action, roomId: rId, payload };
    const signed: SignedCommand = { command, publicKey: id.publicKey, signature: await bridge.sign(command) };
    return lobby.execute(signed, '127.0.0.1', undefined, declared);
  };
  (bridge as unknown as { command: (a: Command['action'], p?: Record<string, unknown>) => Promise<unknown> }).command =
    (a, p) => send(a, roomId, p);
  return { bridge, id, publicKey: id.publicKey, send };
}

describe('coordinator BrowserLobby multi-device host failover & capability flag (#363)', () => {
  test('persists hostFailover across create/request/agent-redeem/profile/protocol>=3 and serializes concurrent host failover with 409 stale-roster', async () => {
    const lobby = new BrowserLobby(':memory:', { origin, relayEnabled: true });
    cleanups.push(() => lobby.close());

    const room = crypto.randomUUID();
    const hostA = await makeClient(lobby);
    const hostB = await makeClient(lobby);
    const hostC = await makeClient(lobby);
    const guest = await makeClient(lobby);
    const agent = await makeClient(lobby);

    // 1. Host A creates room with hostFailover: true.
    await hostA.send('create', room, { title: 'Failover Room', name: 'Alice', label: 'Laptop', ...(await hostA.encFields(room, true)) });
    const s0 = await hostA.status(room);
    const hostMember = s0.memberId!;
    expect(s0.devices?.find(d => d.id === hostA.id)?.hostFailover).toBe(true);

    // 2. Host B and Host C link as companion devices of Alice (B with hostFailover: true; C via protocol=3 implicit flag).
    await linkCompanion(hostA, hostB, room, { name: 'Alice', label: 'Desktop', ...(await hostB.encFields(room, true)) });
    await linkCompanion(hostA, hostC, room, { name: 'Alice', label: 'Phone', ...(await hostC.encFields(room, false)) }, Date.now, 3);

    // 3. Guest joins initially WITHOUT hostFailover (simulating legacy v2), then upgrades via `profile { hostFailover: true }`.
    await guest.send('request', room, { name: 'Bob', label: 'OldBrowser', kind: 'person', ...(await guest.encFields(room, false)) });
    const reqs = (await hostA.status(room)).requests ?? [];
    await hostA.send('decide', room, { requestId: reqs[0]!.id, admit: true });

    // 4. Host's agent joins via agent-redeem with hostFailover: true.
    const inv = (await hostA.send('agent-invite', room, { name: 'HelperBot' })) as { token: string };
    await agent.send('agent-redeem', room, { token: inv.token, label: 'Bridge', ...(await agent.encFields(room, true)) });

    const s1 = await hostA.status(room);
    expect(s1.devices?.find(d => d.id === hostB.id)?.hostFailover).toBe(true);
    expect(s1.devices?.find(d => d.id === hostC.id)?.hostFailover).toBe(true);
    expect(s1.devices?.find(d => d.id === agent.id)?.hostFailover).toBe(true);
    expect(s1.devices?.find(d => d.id === guest.id)?.hostFailover).toBeUndefined();

    await guest.send('profile', room, { hostFailover: true });
    expect((await hostA.status(room)).devices?.find(d => d.id === guest.id)?.hostFailover).toBe(true);
    await expect(guest.send('profile', room, { hostFailover: 'yes' })).rejects.toMatchObject({ status: 400 });

    const guestMember = s1.devices!.find(d => d.id === guest.id)!.memberId;
    const agentMember = s1.devices!.find(d => d.id === agent.id)!.memberId;

    // 5. Host A publishes genesis roster v1 listing A, B, C, guest, and agent.
    const toEntry = async (
      c: TestClient,
      memberId: string,
      role: 'human' | 'agent',
      admittedAt: number,
      operatorId?: string,
    ): Promise<RosterEntry> => {
      const f = await c.encFields(room, false);
      return {
        id: c.id,
        sign: c.publicKey,
        enc: f.enc,
        encVersion: f.encVersion,
        encSig: f.encSig,
        cap: f.cap,
        memberId,
        role,
        ...(operatorId ? { operatorId } : {}),
        admittedAt,
      };
    };
    const entriesV1: RosterEntry[] = [
      await toEntry(hostA, hostMember, 'human', 100),
      await toEntry(hostB, hostMember, 'human', 200),
      await toEntry(hostC, hostMember, 'human', 250),
      await toEntry(guest, guestMember, 'human', 300),
      await toEntry(agent, agentMember, 'agent', 350, hostMember),
    ].sort((a, b) => a.id.localeCompare(b.id));
    const v1 = await signRoster({
      v: 1,
      room,
      version: 1,
      prev: '',
      at: Date.now(),
      host: hostA.id,
      devices: entriesV1,
      removed: [],
      memberJoins: nextMemberJoins(undefined, entriesV1, hostMember).memberJoins,
    }, hostA.sign);
    await hostA.send('roster-publish', room, { roster: v1 });

    // 6. Unauthorized failover attempts (guest and host's agent) are strictly rejected with 400.
    const v1Hash = await hashRosterBody(v1.body);
    const badByGuest = await signRoster({ ...v1.body, version: 2, prev: v1Hash, at: Date.now() + 100, host: guest.id }, guest.sign);
    await expect(guest.send('roster-publish', room, { roster: badByGuest })).rejects.toMatchObject({ status: 400 });
    const badByAgent = await signRoster({ ...v1.body, version: 2, prev: v1Hash, at: Date.now() + 100, host: agent.id }, agent.sign);
    await expect(agent.send('roster-publish', room, { roster: badByAgent })).rejects.toMatchObject({ status: 400 });

    // 7. Host B and Host C race to publish v2 concurrently: one wins 200, the other gets 409 stale-roster!
    const v2ByB = await signRoster({ ...v1.body, version: 2, prev: v1Hash, at: Date.now() + 200, host: hostB.id }, hostB.sign);
    const v2ByC = await signRoster({ ...v1.body, version: 2, prev: v1Hash, at: Date.now() + 201, host: hostC.id }, hostC.sign);
    const results = await Promise.allSettled([
      hostB.send('roster-publish', room, { roster: v2ByB }),
      hostC.send('roster-publish', room, { roster: v2ByC }),
    ]);
    const ok = results.filter(r => r.status === 'fulfilled');
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(failed[0]!.reason).toMatchObject({ status: 409, code: 'stale-roster' });

    // Staggered attempt by the loser (or another co-host) against the now-superseded v1 ALSO returns 409 stale-roster,
    // whereas an exact duplicate replay of the winning v2 still returns 400.
    const winning = (await hostA.status(room)).roster!;
    expect(winning.body.version).toBe(2);
    const loser = winning.body.host === hostB.id ? hostC : hostB;
    const winner = winning.body.host === hostB.id ? hostB : hostC;
    const staleCand = await signRoster({ ...v1.body, version: 2, prev: v1Hash, at: Date.now() + 300, host: loser.id }, loser.sign);
    await expect(loser.send('roster-publish', room, { roster: staleCand })).rejects.toMatchObject({ status: 409, code: 'stale-roster' });
    await expect(winner.send('roster-publish', room, { roster: winning })).rejects.toMatchObject({ status: 400 });

    // Malformed, wrong-room, or corrupted-signature stale payloads from an eligible co-host MUST still fail with 400 (not 409)!
    await expect(loser.send('roster-publish', room, {
      roster: { ...staleCand, signature: 'A'.repeat(88) },
    })).rejects.toMatchObject({ status: 400 });
    await expect(loser.send('roster-publish', room, {
      roster: { ...staleCand, body: { ...staleCand.body, room: crypto.randomUUID() } },
    })).rejects.toMatchObject({ status: 400 });

    // Delegated device cannot fail over even if it tries to submit a crafted roster.
    const delDev = await makeClient(lobby);
    await linkCompanion(winner, delDev, room, { name: 'Alice', label: 'Tablet', ...(await delDev.encFields(room, true)) });
    const delEntry = await toEntry(delDev, hostMember, 'human', 400);
    const { admittedAt: _drop, ...delBase } = delEntry;
    const cert = await signDelegatedEntry(winner.sign, room, delBase, winner.id, { version: 2, hash: await hashRosterBody(winning.body) });
    await winner.send('roster-delegate', room, { entry: { ...delBase, cert } });
    const forgedByDelegated = await signRoster({
      ...winning.body,
      version: 3,
      prev: await hashRosterBody(winning.body),
      at: Date.now() + 500,
      host: delDev.id,
      devices: [...winning.body.devices, delEntry].sort((a, b) => a.id.localeCompare(b.id)),
    }, delDev.sign);
    await expect(delDev.send('roster-publish', room, { roster: forgedByDelegated })).rejects.toMatchObject({ status: 400 });
  });
});

describe('person bridge (runBridge) multi-device host failover + VFS key rotation (#363)', () => {
  test('surviving person bridge fails over when original host is lost, admits newcomer, removes lost host, and rotates VFS keys', async () => {
    const lobby = new BrowserLobby(':memory:', { origin, relayEnabled: true });
    cleanups.push(() => lobby.close());

    const room = crypto.randomUUID();
    const hostA = await makeClient(lobby);
    const newcomer = await makeClient(lobby);
    const b = await makePersonBridge(lobby, room);

    // 1. Host A creates room and links Bridge B as a companion device of Alice.
    await hostA.send('create', room, { title: 'Bridge Failover', name: 'Alice', label: 'Laptop', ...(await hostA.encFields(room, true)) });
    const s0 = await hostA.status(room);
    const hostMember = s0.memberId!;
    await linkCompanion(hostA, b, room, { name: 'Alice', label: 'Desktop', ...(await b.bridge.encBinding()), hostFailover: true });

    // 2. Host A publishes v1 listing Host A and Bridge B.
    const encA = await hostA.encFields(room, true);
    const encB = await b.bridge.encBinding();
    const entriesV1: RosterEntry[] = [
      { id: hostA.id, sign: hostA.publicKey, enc: encA.enc, encVersion: 1, encSig: encA.encSig, cap: encA.cap, memberId: hostMember, role: 'human' as const, admittedAt: 100 },
      { id: b.id.id, sign: b.id.publicKey, enc: encB.enc, encVersion: 1, encSig: encB.encSig, cap: encB.cap, memberId: hostMember, role: 'human' as const, admittedAt: 200 },
    ].sort((a, bEntry) => a.id.localeCompare(bEntry.id));
    const v1Body: RosterBody = {
      v: 1,
      room,
      version: 1,
      prev: '',
      at: Date.now(),
      host: hostA.id,
      devices: entriesV1,
      removed: [],
      memberJoins: nextMemberJoins(undefined, entriesV1, hostMember).memberJoins,
      historyForNewcomers: true,
    };
    const v1 = await signRoster(v1Body, hostA.sign);
    await hostA.send('roster-publish', room, { roster: v1 });
    b.bridge.recordVerifiedRoster(v1, hostA.id);

    // Host A originally bootstrapped VFS Epoch 1 and distributed it to Bridge B on disk before going offline/lost.
    const hostAVfs = await VfsRoomEngine.open({
      store: await new MemoryVfsStore().openRoom(room),
      roomId: room,
      selfMemberId: hostMember,
      selfDeviceId: hostA.id,
      selfSignPublicKey: hostA.publicKey,
      selfRole: 'human',
      selfEncPrivateKey: hostA.encPrivate,
      selfEncVersion: 1,
      sign: hostA.sign,
      isHost: true,
    });
    const boot1 = await hostAVfs.bootstrapEpoch1(v1);
    const seedRt = await openBridgeVfsRuntime({
      roomDir: b.bridge.dir,
      roomId: room,
      selfMemberId: hostMember,
      selfDeviceId: b.id.id,
      selfSignPublicKey: b.id.publicKey,
      selfRole: 'human',
      selfEncPrivateKey: await b.bridge.encPrivateKey(),
      selfEncVersion: 1,
      sign: v => b.bridge.sign(v),
      isHost: false,
      pinnedHost: hostA.id.slice(0, 32),
    });
    for (const pkt of boot1.packets) {
      if (pkt.kind === 'vfs-key-epoch') await seedRt.engine.acceptKeyEpoch(pkt, { roster: v1, currentHostFromVersion: 1 });
      if (pkt.kind === 'vfs-key-wrap') await seedRt.engine.acceptKeyWrap(pkt, { roster: v1, currentHostFromVersion: 1 });
    }
    expect(seedRt.engine.keyring.activeEpoch).toBe(1);
    await seedRt.close();

    // 3. Bridge B admits newcomer Carol and removes the lost Host A -> immediate failover (no online debounce)!
    await newcomer.send('request', room, { name: 'Carol', label: 'NewBrowser', kind: 'person', ...(await newcomer.encFields(room, true)) });
    const req = ((await b.send('status', room, { session: crypto.randomUUID() })) as RoomStatus).requests![0]!;
    await b.send('decide', room, { requestId: req.id, admit: true });
    const carolMember = ((await b.send('status', room, { session: crypto.randomUUID() })) as RoomStatus).devices!.find(d => d.id === newcomer.id)!.memberId;
    recordLocalAdmission(b.bridge.dir, { id: newcomer.id, publicKey: newcomer.publicKey }, { bound: true, asHost: true, decided: true }, { memberId: carolMember, role: 'human' }, Date.now(), v1);
    recordLocalRemoval(b.bridge.dir, b.id.id, { deviceId: hostA.id }, v1);
    await b.send('remove', room, { deviceId: hostA.id });

    let vfsEngine: { keyring: { activeEpoch: number; getRecord(e: number): { header: { body: { hostDeviceId: string; revocationCutoffs?: Record<string, unknown> } } } | undefined } } | undefined;
    const abort = new AbortController();
    const loop = runBridge(b.bridge, () => {}, {
      signal: abort.signal,
      pause: () => Bun.sleep(15),
      idlePollEvery: 1,
      gatherMs: 0,
      gatherDeadlineMs: 50,
      createPeerConnection: () => stubPc(),
      hostPin: hostA.id.slice(0, 32),
      vfsEnabled: true,
      relay: false,
      openVfsRuntime: async (opts: any) => {
        const rt = await openBridgeVfsRuntime(opts);
        vfsEngine = rt.engine as never;
        return rt;
      },
    } as never).catch(e => e);
    cleanups.push(async () => {
      abort.abort();
      await loop;
    });

    // Wait for Bridge B to publish failover roster v2 admitting Carol and removing lost Host A!
    await until(() => (lobby.getRoomRoster(room)?.body.version ?? 0) >= 2, 'bridge B publishes failover roster v2');
    const v2 = lobby.getRoomRoster(room)!;
    expect(v2.body.host).toBe(b.id.id);
    expect(v2.body.devices.some((d: RosterEntry) => d.id === newcomer.id)).toBe(true);
    expect(v2.body.devices.some((d: RosterEntry) => d.id === hostA.id)).toBe(false);
    expect(v2.body.removed).toEqual([expect.objectContaining({ id: hostA.id, revoked: true })]);

    // VFS re-opens Epoch 1 persisted from Host A, then rotates cleanly to Epoch 2 under failover host Bridge B!
    await until(() => (vfsEngine?.keyring.activeEpoch ?? 0) >= 2, 'VFS epoch rotation after hostA removal');
    expect(vfsEngine!.keyring.getRecord(2)?.header.body.hostDeviceId).toBe(b.id.id);
    expect(vfsEngine!.keyring.getRecord(2)?.header.body.revocationCutoffs?.[hostA.id]).toBeDefined();
  }, 30_000);

  test('two concurrent surviving person bridges converge via 409 stale-roster without local forks or host ping-pong', async () => {
    let clock = 1_750_000_000_000;
    const lobby = new BrowserLobby(':memory:', { origin, relayEnabled: true, now: () => clock });
    cleanups.push(() => lobby.close());

    const room = crypto.randomUUID();
    const hostA = await makeClient(lobby, () => clock);
    const b = await makePersonBridge(lobby, room, () => clock);
    const c = await makePersonBridge(lobby, room, () => clock);

    await hostA.send('create', room, { title: 'Concurrent Failover', name: 'Alice', label: 'Laptop', ...(await hostA.encFields(room, true)) });
    const hostMember = (await hostA.status(room)).memberId!;
    await linkCompanion(hostA, b, room, { name: 'Alice', label: 'Desktop', ...(await b.bridge.encBinding()), hostFailover: true }, () => clock);
    await linkCompanion(hostA, c, room, { name: 'Alice', label: 'Mini', ...(await c.bridge.encBinding()), hostFailover: true }, () => clock);

    const encA = await hostA.encFields(room, true);
    const encB = await b.bridge.encBinding();
    const encC = await c.bridge.encBinding();
    const entriesV1: RosterEntry[] = [
      { id: hostA.id, sign: hostA.publicKey, enc: encA.enc, encVersion: 1, encSig: encA.encSig, cap: encA.cap, memberId: hostMember, role: 'human' as const, admittedAt: 100 },
      { id: b.id.id, sign: b.id.publicKey, enc: encB.enc, encVersion: 1, encSig: encB.encSig, cap: encB.cap, memberId: hostMember, role: 'human' as const, admittedAt: 200 },
      { id: c.id.id, sign: c.id.publicKey, enc: encC.enc, encVersion: 1, encSig: encC.encSig, cap: encC.cap, memberId: hostMember, role: 'human' as const, admittedAt: 250 },
    ].sort((x, y) => x.id.localeCompare(y.id));
    const v1 = await signRoster({
      v: 1,
      room,
      version: 1,
      prev: '',
      at: clock,
      host: hostA.id,
      devices: entriesV1,
      removed: [],
      memberJoins: nextMemberJoins(undefined, entriesV1, hostMember).memberJoins,
    }, hostA.sign);
    await hostA.send('roster-publish', room, { roster: v1 });
    b.bridge.recordVerifiedRoster(v1, hostA.id);
    c.bridge.recordVerifiedRoster(v1, hostA.id);

    // Host A goes offline past ROSTER_REFRESH_MS + PRESENCE_MS; both bridges wake up and race to refresh v1 -> v2.
    clock += 10 * 60_000;

    const abort = new AbortController();
    const opts = {
      signal: abort.signal,
      pause: () => Bun.sleep(15),
      idlePollEvery: 1,
      gatherMs: 0,
      gatherDeadlineMs: 50,
      createPeerConnection: () => stubPc(),
      hostPin: hostA.id.slice(0, 32),
      now: () => clock,
      vfsEnabled: false,
      relay: false,
    };
    const loopB = runBridge(b.bridge, () => {}, opts as never).catch(e => e);
    const loopC = runBridge(c.bridge, () => {}, opts as never).catch(e => e);
    cleanups.push(async () => {
      abort.abort();
      await Promise.all([loopB, loopC]);
    });

    // Both bridges converge on the exact same v2 winner without flipping host back and forth or forking!
    await until(() =>
      (b.bridge.rosterHistory().at(-1)?.body.version ?? 0) >= 2 &&
      (c.bridge.rosterHistory().at(-1)?.body.version ?? 0) >= 2,
    'both bridges converge on failover v2');

    await Bun.sleep(200);
    const finalRoster = lobby.getRoomRoster(room)!;
    expect(finalRoster.body.version).toBe(2);
    expect([b.id.id, c.id.id]).toContain(finalRoster.body.host);
    expect(b.bridge.rosterHistory().at(-1)!.signature).toBe(finalRoster.signature);
    expect(c.bridge.rosterHistory().at(-1)!.signature).toBe(finalRoster.signature);
    expect(b.bridge.rosterPendingCas()).toBeUndefined();
    expect(c.bridge.rosterPendingCas()).toBeUndefined();
  }, 30_000);

  test('person bridge refuses failover while a legacy v2 peer lacks hostFailover, then fails over immediately once legacy peer upgrades', async () => {
    let clock = 1_750_000_000_000;
    const lobby = new BrowserLobby(':memory:', { origin, relayEnabled: true, now: () => clock });
    cleanups.push(() => lobby.close());

    const room = crypto.randomUUID();
    const hostA = await makeClient(lobby, () => clock);
    const legacyGuest = await makeClient(lobby, () => clock);
    const b = await makePersonBridge(lobby, room, () => clock);

    await hostA.send('create', room, { title: 'Cap Gate', name: 'Alice', label: 'Laptop', ...(await hostA.encFields(room, true)) });
    const hostMember = (await hostA.status(room)).memberId!;
    await linkCompanion(hostA, b, room, { name: 'Alice', label: 'Desktop', ...(await b.bridge.encBinding()), hostFailover: true }, () => clock);

    // Legacy v2 guest joins WITHOUT hostFailover flag.
    await legacyGuest.send('request', room, { name: 'OldBob', label: 'Old', kind: 'person', ...(await legacyGuest.encFields(room, false)) });
    const req = ((await hostA.status(room)).requests ?? [])[0]!;
    await hostA.send('decide', room, { requestId: req.id, admit: true });
    const guestMember = ((await hostA.status(room)).devices ?? []).find(d => d.id === legacyGuest.id)!.memberId;

    const encA = await hostA.encFields(room, true);
    const encB = await b.bridge.encBinding();
    const encG = await legacyGuest.encFields(room, false);
    const entriesV1: RosterEntry[] = [
      { id: hostA.id, sign: hostA.publicKey, enc: encA.enc, encVersion: 1, encSig: encA.encSig, cap: encA.cap, memberId: hostMember, role: 'human' as const, admittedAt: 100 },
      { id: b.id.id, sign: b.id.publicKey, enc: encB.enc, encVersion: 1, encSig: encB.encSig, cap: encB.cap, memberId: hostMember, role: 'human' as const, admittedAt: 200 },
      { id: legacyGuest.id, sign: legacyGuest.publicKey, enc: encG.enc, encVersion: 1, encSig: encG.encSig, cap: encG.cap, memberId: guestMember, role: 'human' as const, admittedAt: 300 },
    ].sort((x, y) => x.id.localeCompare(y.id));
    const v1 = await signRoster({
      v: 1,
      room,
      version: 1,
      prev: '',
      at: clock,
      host: hostA.id,
      devices: entriesV1,
      removed: [],
      memberJoins: nextMemberJoins(undefined, entriesV1, hostMember).memberJoins,
    }, hostA.sign);
    await hostA.send('roster-publish', room, { roster: v1 });
    b.bridge.recordVerifiedRoster(v1, hostA.id);

    // Advance clock past ROSTER_REFRESH_MS + PRESENCE_MS so hostA is offline AND v1 is due for refresh.
    clock += 10 * 60_000;

    const abort = new AbortController();
    const loop = runBridge(b.bridge, () => {}, {
      signal: abort.signal,
      pause: () => Bun.sleep(15),
      idlePollEvery: 1,
      gatherMs: 0,
      gatherDeadlineMs: 50,
      createPeerConnection: () => stubPc(),
      hostPin: hostA.id.slice(0, 32),
      now: () => clock,
      vfsEnabled: false,
      relay: false,
    } as never).catch(e => e);
    cleanups.push(async () => {
      abort.abort();
      await loop;
    });

    // Give bridge several passes while legacyGuest lacks hostFailover -> MUST NOT publish failover v2!
    await Bun.sleep(200);
    expect(lobby.getRoomRoster(room)?.body.version).toBe(1);

    // Legacy guest upgrades and advertises hostFailover: true -> bridgeB immediately publishes v2 claiming host!
    await legacyGuest.send('profile', room, { hostFailover: true });
    clock += 3_000;
    await until(() => (lobby.getRoomRoster(room)?.body.version ?? 0) >= 2, 'bridge B fails over once legacy peer upgrades');
    const v2 = lobby.getRoomRoster(room)!;
    expect(v2.body.host).toBe(b.id.id);
    expect(v2.body.devices).toHaveLength(3);
  }, 30_000);

  test('one-shot bridge commands advertise hostFailover once on legacy v2 coordinators (no per-command write storm) and retry after transient profile failure', async () => {
    const room = crypto.randomUUID();
    const hostMember = crypto.randomUUID();
    const home = mkdtempSync(join(tmpdir(), 'mr-bridge-oneshot-cap-'));
    dirs.push(home);
    const agent = new BrowserAgent(home, origin, room, { person: { identityFile: join(home, 'identity.json') } });
    const id = await agent.ensureIdentity();
    mkdirSync(join(agent.dir, 'outbox'), { recursive: true });
    writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin, roomId: room }));
    const enc = await agent.encBinding();

    const devices: RosterEntry[] = [{ id: id.id, sign: id.publicKey, ...enc, memberId: hostMember, role: 'human' as const, admittedAt: 100 }];
    const v1 = await signRoster({
      v: 1,
      room,
      version: 1,
      prev: '',
      at: Date.now(),
      host: id.id,
      devices,
      removed: [],
      memberJoins: nextMemberJoins(undefined, devices, hostMember).memberJoins,
    }, v => agent.sign(v));
    agent.recordVerifiedRoster(v1, id.id);

    let profileCalls = 0;
    let failNextProfile = true;
    (agent as unknown as { command: (a: string, p?: Record<string, unknown>) => Promise<unknown> }).command = async (action, payload) => {
      if (action === 'profile') {
        profileCalls++;
        expect(payload?.hostFailover).toBe(true);
        if (failNextProfile) {
          failNextProfile = false;
          throw Object.assign(new Error('transient 502'), { status: 502 });
        }
        return {};
      }
      if (action === 'status') {
        // Legacy v2 coordinator: returns enc + cap, omits hostFailover.
        return {
          roomId: room,
          title: 'One-Shot Legacy',
          epoch: 'e1',
          hostOnline: true,
          deviceId: id.id,
          memberId: hostMember,
          ownerId: hostMember,
          relayUrl: 'wss://relay.test/api/relay/v1',
          members: [{ id: hostMember, name: 'Alice', role: 'human' }],
          devices: [{ id: id.id, memberId: hostMember, publicKey: id.publicKey, label: 'Bridge', admittedAt: 1, session: 's', ...enc }],
          roster: v1,
        } satisfies RoomStatus;
      }
      return {};
    };
    const stubRelay = {
      getSealedState: async () => ({}),
      putSealedState: async () => {},
      drainOnce: async () => ({ frames: [], cursor: 0 }),
      sendOnce: async () => ({ accepted: [], rejected: [] }),
      ackCursors: async () => {},
      start() {},
      stop() {},
      ackCursor() {},
    };
    (agent as unknown as { createRelayClient: () => Promise<unknown> }).createRelayClient = async () => stubRelay;

    // 1st one-shot call: profile transiently fails with 502 -> marker NOT saved!
    await expect(relayListenOnce(agent, {})).rejects.toThrow('transient 502');
    expect(profileCalls).toBe(1);
    expect(agent.hostFailoverAdvertised()).toBeUndefined();

    // 2nd one-shot call: retries profile, succeeds, persists hostFailoverAdvertised marker!
    await relayListenOnce(agent, {});
    expect(profileCalls).toBe(2);
    expect(agent.hostFailoverAdvertised()).toBe(`${id.encPublicKey}|${id.encVersion}`);

    // 3rd one-shot call against the same legacy v2 server (hostFailover still absent): ZERO extra profile writes!
    await relayListenOnce(agent, {});
    expect(profileCalls).toBe(2);
  });

  test('prev.host bridge holds and refuses to publish a conflicting v2 when it hears a proven failover claim from a co-host while the service withholds v2', async () => {
    let clock = 1_750_000_000_000;
    const lobby = new BrowserLobby(':memory:', { origin, relayEnabled: true, now: () => clock });
    cleanups.push(() => lobby.close());

    const room = crypto.randomUUID();
    const hostB = await makeClient(lobby, () => clock);
    const guest = await makeClient(lobby, () => clock);
    const bridgeA = await makePersonBridge(lobby, room, () => clock);

    await bridgeA.send('create', room, { title: 'Prev Host Hold', name: 'Alice', label: 'BridgeA', ...(await bridgeA.bridge.encBinding()), hostFailover: true });
    const hostMember = ((await bridgeA.send('status', room, { session: crypto.randomUUID() })) as RoomStatus).memberId!;
    await linkCompanion(bridgeA, hostB, room, { name: 'Alice', label: 'BrowserB', ...(await hostB.encFields(room, true)) }, () => clock);
    await guest.send('request', room, { name: 'Bob', label: 'Guest', kind: 'person', ...(await guest.encFields(room, true)) });
    const req = ((await bridgeA.send('status', room, { session: crypto.randomUUID() })) as RoomStatus).requests![0]!;
    await bridgeA.send('decide', room, { requestId: req.id, admit: true });
    const guestMember = ((await bridgeA.send('status', room, { session: crypto.randomUUID() })) as RoomStatus).devices!.find(d => d.id === guest.id)!.memberId;

    const encA = await bridgeA.bridge.encBinding();
    const encB = await hostB.encFields(room, true);
    const encG = await guest.encFields(room, true);
    const entriesV1: RosterEntry[] = [
      { id: bridgeA.id.id, sign: bridgeA.id.publicKey, ...encA, memberId: hostMember, role: 'human' as const, admittedAt: 100 },
      { id: hostB.id, sign: hostB.publicKey, enc: encB.enc, encVersion: 1, encSig: encB.encSig, cap: encB.cap, memberId: hostMember, role: 'human' as const, admittedAt: 200 },
      { id: guest.id, sign: guest.publicKey, enc: encG.enc, encVersion: 1, encSig: encG.encSig, cap: encG.cap, memberId: guestMember, role: 'human' as const, admittedAt: 300 },
    ].sort((x, y) => x.id.localeCompare(y.id));
    const v1 = await signRoster({
      v: 1,
      room,
      version: 1,
      prev: '',
      at: clock,
      host: bridgeA.id.id,
      devices: entriesV1,
      removed: [],
      memberJoins: nextMemberJoins(undefined, entriesV1, hostMember).memberJoins,
    }, v => bridgeA.bridge.sign(v));
    await bridgeA.send('roster-publish', room, { roster: v1 });
    bridgeA.bridge.recordVerifiedRoster(v1, bridgeA.id.id);

    // Advance clock past ROSTER_REFRESH_MS so v1 is due for renewal, then Host B fails over to fresh v2 removing guest.
    clock += 10 * 60_000;
    const entriesV2 = entriesV1.filter(d => d.id !== guest.id);
    const v2ByB = await signRoster({
      v: 1,
      room,
      version: 2,
      prev: await hashRosterBody(v1.body),
      at: clock,
      host: hostB.id,
      devices: entriesV2,
      removed: [{ id: guest.id, at: clock, revoked: true, memberId: guestMember, person: true }],
      memberJoins: nextMemberJoins(v1, entriesV2, hostMember, { at: clock }).memberJoins,
    }, hostB.sign);
    const v2Hash = await hashRosterBody(v2ByB.body);

    // Seed Bridge A's persisted hold with the proven v2 failover claim (as written by noteClaim), while the coordinator
    // maliciously withholds v2 (serves v1 and empty roster-chain) and v1 is past ROSTER_REFRESH_MS!
    writeFileSync(join(bridgeA.bridge.dir, 'roster-hold.json'), JSON.stringify({
      behind: { claim: { v: 2, h: v2Hash, s: v2ByB.head! }, from: hostB.id },
    }));

    let publishCalls = 0;
    const origCommand = (bridgeA.bridge as unknown as { command: (a: Command['action'], p?: Record<string, unknown>) => Promise<unknown> }).command;
    (bridgeA.bridge as unknown as { command: (a: Command['action'], p?: Record<string, unknown>) => Promise<unknown> }).command = async (action, payload) => {
      if (action === 'roster-publish') publishCalls++;
      return origCommand(action, payload);
    };

    const abort = new AbortController();
    const loop = runBridge(bridgeA.bridge, () => {}, {
      signal: abort.signal,
      pause: () => Bun.sleep(15),
      idlePollEvery: 1,
      gatherMs: 0,
      gatherDeadlineMs: 50,
      createPeerConnection: () => stubPc(),
      hostPin: bridgeA.id.id.slice(0, 32),
      now: () => clock,
      vfsEnabled: false,
      relay: false,
    } as never).catch(e => e);
    cleanups.push(async () => {
      abort.abort();
      await loop;
    });

    // Bridge A MUST stay held and MUST NOT publish a conflicting v2 even though v1 is past ROSTER_REFRESH_MS!
    await Bun.sleep(250);
    expect(publishCalls).toBe(0);
    expect(lobby.getRoomRoster(room)?.body.version).toBe(1);

    // Once coordinator stops withholding and serves v2ByB, Bridge A catches up cleanly and drops guest!
    await hostB.send('roster-publish', room, { roster: v2ByB });
    clock += 3_000;
    await until(() => (bridgeA.bridge.rosterHistory().at(-1)?.body.version ?? 0) >= 2, 'bridge A catches up to v2ByB');
    expect(bridgeA.bridge.rosterHistory().at(-1)!.signature).toBe(v2ByB.signature);
    expect(publishCalls).toBe(0);
  }, 30_000);
});
