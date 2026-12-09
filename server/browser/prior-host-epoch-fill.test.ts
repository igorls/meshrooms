// Issue #431 (bridge): a bridge that missed an epoch signed by a former host before a `transfer-host` handoff fills it
// in over the relay from the new host (or another member) once anchored by `prevEpochHash` from a successor epoch under
// the new host, reconciles pending VFS and canvas removal-cutoff records, backfills `roster-chain` when joining as a
// newcomer after a handoff, and refuses any post-handoff or hash-mismatched pre-handoff epoch from the former host.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RTCPeerConnection } from 'werift';
import { createCanvasEngineFromVfs, type CanvasRoomEngine } from '../../src/browser/canvas/engine';
import { base64, deviceId, encode, keyRotationDue, type RoomStatus } from '../../src/browser/protocol';
import type { RelayClient } from '../../src/browser/relay-client';
import {
  encryptRelayEnvelope,
  exportRawPublicKey,
  generateEncKeyPair,
  hashRosterBody,
  signEncBinding,
  signRoster,
  type RelayEnvelope,
  type RemovedRosterEntry,
  type RosterBody,
  type RosterEntry,
  type SignFn,
  type SignedRoster,
} from '../../src/browser/relay-crypto';
import { signDeviceCapability } from '../../src/browser/roster-crypto';
import { MAX_ROSTER_HISTORY } from '../../src/browser/audit-trail';
import { verifiedPriorHosts } from '../../src/browser/roster-signer';
import { VfsRoomEngine, type VfsSignerLookup } from '../../src/browser/vfs/engine';
import { MemoryVfsStore } from '../../src/browser/vfs/store';
import { buildKeyGrantPackets, isVfsHavePacket, isVfsKeyGrantPacket } from '../../src/browser/vfs/wire';
import { BrowserAgent, runBridge } from '../browser-agent';
import { openBridgeVfsRuntime, type BridgeVfsRuntime } from '../vfs-runtime';
import { listRosterChain, openAdmission, saveRosterHistory } from './store';

const origin = 'http://127.0.0.1:1';
const dirs: string[] = [];
const stops: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const until = async (done: () => boolean | Promise<boolean>, what: string) => {
  for (const by = Date.now() + 30_000; !(await done());) {
    if (Date.now() > by) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
};

const sealKey = (seed: number) => {
  const k = new Uint8Array(new ArrayBuffer(32));
  for (let i = 0; i < 32; i++) k[i] = (seed * 37 + i * 11 + 3) & 0xff;
  return k;
};

type Dev = {
  id: string;
  memberId: string;
  signPub: string;
  sign: SignFn;
  enc: CryptoKeyPair;
  encPub: string;
  seed: number;
  entry: RosterEntry;
};

async function makeDev(roomId: string, memberId: string, seed: number): Promise<Dev> {
  const keys = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])) as CryptoKeyPair;
  const signPub = base64(await crypto.subtle.exportKey('raw', keys.publicKey));
  const id = await deviceId(signPub);
  const enc = await generateEncKeyPair(false);
  const encPub = await exportRawPublicKey(enc.publicKey);
  const sign: SignFn = async v => base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, encode(v)));
  const entry: RosterEntry = {
    id,
    sign: signPub,
    enc: encPub,
    encVersion: 1,
    encSig: await signEncBinding(sign, { room: roomId, deviceId: id, enc: encPub, encVersion: 1 }),
    cap: await signDeviceCapability(sign, { room: roomId, deviceId: id, enc: encPub, encVersion: 1, at: 1 }),
    memberId,
    role: 'human',
  };
  return { id, memberId, signPub, sign, enc, encPub, seed, entry };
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

type Holder = { dev: Dev; vfs: VfsRoomEngine; cv: CanvasRoomEngine };

async function openHolder(roomId: string, dev: Dev, isHost: boolean, pinnedHost?: string): Promise<Holder> {
  const base = new MemoryVfsStore();
  const store = await base.openRoom(roomId);
  const vfs = await VfsRoomEngine.open({
    roomId,
    store,
    selfMemberId: dev.memberId,
    selfDeviceId: dev.id,
    selfSignPublicKey: dev.signPub,
    selfRole: 'human',
    selfEncPrivateKey: dev.enc.privateKey,
    selfEncVersion: 1,
    sign: dev.sign,
    deviceSealKey: sealKey(dev.seed),
    isHost,
    ...(pinnedHost ? { pinnedHost } : {}),
  });
  const cv = await createCanvasEngineFromVfs({ vfsEngine: vfs, store, sign: dev.sign, deviceSealKey: sealKey(dev.seed) });
  stops.push(async () => { await vfs.close(); });
  return { dev, vfs, cv };
}

function lookupOn(roster: SignedRoster, known: readonly Dev[]): VfsSignerLookup {
  return (id: string) => {
    const active = roster.body.devices.find(d => d.id === id);
    if (active) {
      return { deviceId: id, memberId: active.memberId, signPublicKey: active.sign, role: active.role, revoked: false, listed: true };
    }
    const removed = roster.body.removed.find(r => r.id === id);
    const dev = known.find(d => d.id === id);
    if (removed && dev) {
      return { deviceId: id, memberId: dev.memberId, signPublicKey: dev.signPub, role: 'human', revoked: removed.revoked, listed: false, cut: removed.cut === true };
    }
    return undefined;
  };
}

async function signMarkedRoster(opts: {
  roomId: string;
  version: number;
  prev?: SignedRoster;
  hostId: string;
  signer: SignFn;
  entries: RosterEntry[];
  removed?: RemovedRosterEntry[];
}): Promise<SignedRoster> {
  const body: RosterBody = {
    v: 1,
    hv: 1,
    room: opts.roomId,
    version: opts.version,
    prev: opts.prev ? await hashRosterBody(opts.prev.body) : '',
    at: Date.now() + opts.version * 10,
    host: opts.hostId,
    devices: [...opts.entries].sort((a, b) => a.id.localeCompare(b.id)),
    removed: opts.removed ?? [],
  };
  return signRoster(body, opts.signer);
}

describe('Bridge prior-host epoch fill-in across transfer-host (#431)', () => {
  test('bridge fills in a missed pre-handoff epoch over the relay, reconciles pending VFS & canvas records, and refuses forged post-handoff or altered pre-handoff keys', async () => {
    const roomId = crypto.randomUUID();
    const bridgeMember = crypto.randomUUID();
    const home = mkdtempSync(join(tmpdir(), 'mr-bridge-431-'));
    dirs.push(home);

    const agent = new BrowserAgent(home, origin, roomId, { person: { identityFile: join(home, 'identity.json') } });
    mkdirSync(join(agent.dir, 'outbox'), { recursive: true });
    writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin, roomId }));
    const self = await agent.ensureIdentity();
    const bridgeCap = await signDeviceCapability(
      v => agent.sign(v),
      { room: roomId, deviceId: self.id, ...(await agent.encBinding()), at: 1 },
    );
    const bridgeEntry: RosterEntry = {
      id: self.id,
      sign: self.publicKey,
      ...(await agent.encBinding()),
      cap: bridgeCap,
      memberId: bridgeMember,
      role: 'human',
    };

    const hostA = await makeDev(roomId, crypto.randomUUID(), 1);
    const hostB = await makeDev(roomId, crypto.randomUUID(), 2);
    const writerD = await makeDev(roomId, crypto.randomUUID(), 3);
    const allPeers = [hostA, hostB, writerD];

    const ha = await openHolder(roomId, hostA, true);
    const hb = await openHolder(roomId, hostB, false, hostA.id);
    const wd = await openHolder(roomId, writerD, false, hostA.id);

    const chainLog: SignedRoster[] = [];
    const r1 = await signMarkedRoster({
      roomId,
      version: 1,
      hostId: hostA.id,
      signer: hostA.sign,
      entries: [hostA.entry, hostB.entry, writerD.entry, bridgeEntry],
    });
    chainLog.push(r1);

    const svc = {
      served: r1,
      activeEntries: [hostA.entry, hostB.entry, writerD.entry, bridgeEntry],
      formerDevs: [] as Dev[],
    };
    const buildStatus = (): RoomStatus => {
      const ownerId = svc.activeEntries.find(e => e.id === svc.served.body.host)?.memberId ?? hostA.memberId;
      return {
        roomId,
        title: 'Bridge Handoff Room',
        epoch: 'e1',
        hostOnline: true,
        deviceId: self.id,
        memberId: bridgeMember,
        ownerId,
        relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
        members: svc.activeEntries.map((e, i) => ({ id: e.memberId, name: `P${i}`, role: 'human' as const })),
        devices: svc.activeEntries.map(e => ({
          id: e.id,
          memberId: e.memberId,
          publicKey: e.sign,
          label: 'dev',
          admittedAt: 1,
          session: `s-${e.id.slice(0, 8)}`,
          enc: e.enc,
          encVersion: e.encVersion,
          encSig: e.encSig,
          cap: e.cap,
        })),
        ...(svc.formerDevs.length
          ? {
              formerDevices: svc.formerDevs.map(d => ({
                id: d.id,
                publicKey: d.signPub,
                memberId: d.memberId,
                retiredAt: 1,
                revoked: true,
              })),
            }
          : {}),
        roster: svc.served,
        settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
      } as RoomStatus;
    };

    let onEnvelope: ((e: RelayEnvelope, m: { cursor?: number }) => unknown) | undefined;
    const outboundPayloads: Array<{ packet: unknown; targets: RosterEntry[] }> = [];
    let rt: BridgeVfsRuntime | undefined;

    const relay = {
      isConnected: () => true,
      statusLive: false,
      currentFileInFlightBytes: 0,
      pendingPrimaryCount: 0,
      abandonedCursors: 0,
      lastHeardAt: 0,
      queueStats: () => ({}),
      start() {},
      stop() {},
      reconnect() {},
      watchStatus() {},
      ackStatus() {},
      ackCursor() {},
      getSealedState: async () => ({}),
      putSealedState: async () => ({}),
      drainOnce: async () => ({ frames: [] }),
      ackCursors: async () => {},
      enqueuePacket: (packet: unknown, opts: { recipients: RosterEntry[] }) => {
        outboundPayloads.push({ packet, targets: opts.recipients });
        return crypto.randomUUID();
      },
    } as unknown as RelayClient;

    (agent as unknown as { createRelayClient: (o: { onEnvelope: typeof onEnvelope }) => Promise<RelayClient> }).createRelayClient =
      async o => {
        onEnvelope = o.onEnvelope;
        return relay;
      };
    (agent as unknown as { command: (a: string, p?: any) => Promise<unknown> }).command = async (action, payload) => {
      if (action === 'status') return buildStatus();
      if (action === 'roster-chain') {
        const since = Number(payload?.since ?? 0);
        return {
          roomId,
          since,
          current: chainLog.at(-1)?.body.version ?? 0,
          steps: chainLog.filter(r => r.body.version > since).map(roster => ({ roster })),
          complete: true,
        };
      }
      return {};
    };

    const abort = new AbortController();
    const loop = runBridge(agent, () => {}, {
      signal: abort.signal,
      pause: () => Bun.sleep(15),
      idlePollEvery: 1,
      gatherMs: 0,
      gatherDeadlineMs: 50,
      createPeerConnection: () => stubPc(),
      hostPin: hostA.id.slice(0, 32),
      vfsEnabled: true,
      canvasEnabled: true,
      openVfsRuntime: async (opts: Parameters<typeof openBridgeVfsRuntime>[0]) => {
        const r = await openBridgeVfsRuntime(opts);
        rt = r;
        return r;
      },
    } as never).catch(e => e);
    stops.push(async () => { abort.abort(); await loop; });

    await until(() => !!rt && !!onEnvelope, 'bridge VFS runtime and relay ready');

    let seq = 0;
    const deliverFrom = async (sender: Dev, packets: readonly unknown[]) => {
      for (const p of packets) {
        const env = await encryptRelayEnvelope(p, {
          room: roomId,
          from: sender.id,
          id: crypto.randomUUID(),
          seq: ++seq,
          rosterVersion: svc.served.body.version,
          lane: 'primary',
          recipients: [bridgeEntry],
          sign: sender.sign,
        });
        await onEnvelope!(env, { cursor: seq });
      }
    };

    // 1. Host A bootstraps Epoch 1; Host B, Writer D, and Bridge receive Epoch 1.
    const boot1 = await ha.vfs.bootstrapEpoch1(r1);
    for (const pkt of boot1.packets) {
      if (pkt.kind === 'vfs-key-epoch') {
        await hb.vfs.acceptKeyEpoch(pkt, { roster: r1 });
        await wd.vfs.acceptKeyEpoch(pkt, { roster: r1 });
      } else {
        await hb.vfs.acceptKeyWrap(pkt, { roster: r1 });
        await wd.vfs.acceptKeyWrap(pkt, { roster: r1 });
      }
    }
    await deliverFrom(hostA, boot1.packets);
    await until(() => rt!.engine.keyring.activeEpoch === 1, 'bridge at epoch 1');

    // 2. Writer D writes a VFS document and a Canvas note, synced to Host A and Host B (Bridge misses them for now).
    const l1 = lookupOn(r1, allPeers);
    const doc = await wd.vfs.createDoc({ path: 'bridge-handoff.md', content: 'pre-handoff bridge doc', requestId: crypto.randomUUID() });
    for (const rec of doc.outbound) {
      await ha.vfs.acceptRecord(rec, l1);
      await hb.vfs.acceptRecord(rec, l1);
    }
    const board = await wd.cv.createCanvas({ title: 'Bridge Board', requestId: crypto.randomUUID() });
    const note = await wd.cv.addObject({ canvasId: board.canvasId, kind: 'note', text: 'note before handoff', requestId: crypto.randomUUID() });
    const cvPage1 = await wd.cv.handleHave(await hb.cv.buildHave({ canvasId: board.canvasId }), l1);
    await ha.cv.acceptOps(cvPage1!, l1);
    await hb.cv.acceptOps(cvPage1!, l1);

    // 3. Host A removes Writer D at r2 -> rotates Epoch 2 (carrying D's cutoffs). Host B receives Epoch 2; Bridge misses Epoch 2!
    const removed: RemovedRosterEntry[] = [{ id: writerD.id, at: Date.now() + 25, revoked: true, cut: true }];
    const activeAfter = [hostA.entry, hostB.entry, bridgeEntry];
    const r2 = await signMarkedRoster({
      roomId,
      version: 2,
      prev: r1,
      hostId: hostA.id,
      signer: hostA.sign,
      entries: activeAfter,
      removed,
    });
    chainLog.push(r2);
    expect(keyRotationDue(r2.body.removed, undefined, ha.vfs.keyring).revoked).toEqual([writerD.id]);
    const rot2 = await ha.vfs.rotateEpoch(r2);
    for (const pkt of rot2.packets) {
      if (pkt.kind === 'vfs-key-epoch') await hb.vfs.acceptKeyEpoch(pkt, { roster: r2 });
      else await hb.vfs.acceptKeyWrap(pkt, { roster: r2 });
    }

    // 4. Host A transfers host to Host B at r3 (signed by A, host = B), Host B publishes r4, and Host B rotates Epoch 3!
    const r3 = await signMarkedRoster({
      roomId,
      version: 3,
      prev: r2,
      hostId: hostB.id,
      signer: hostA.sign,
      entries: activeAfter,
      removed,
    });
    const r4 = await signMarkedRoster({
      roomId,
      version: 4,
      prev: r3,
      hostId: hostB.id,
      signer: hostB.sign,
      entries: activeAfter,
      removed,
    });
    chainLog.push(r3, r4);
    const rot3 = await hb.vfs.rotateEpoch(r4);
    expect(rot3.epoch).toBe(3);

    // Bridge catches up across r1 -> r2 -> r3 (handoff!) -> r4 via `roster-chain`, then receives Host B's Epoch 3.
    svc.activeEntries = activeAfter;
    svc.formerDevs = [writerD];
    svc.served = r4;
    await until(() => agent.rosterHistory().some(r => r.body.version === 4), 'bridge caught up to r4');
    // Handoff boundary pair (v2, v3) was preserved in bridge's persisted roster history!
    const keptVersions = agent.rosterHistory().map(r => r.body.version);
    expect(keptVersions).toContain(2);
    expect(keptVersions).toContain(3);

    await deliverFrom(hostB, rot3.packets);
    await until(() => rt!.engine.keyring.activeEpoch === 3, 'bridge at epoch 3');
    expect(rt!.engine.keyring.listEpochs()).toEqual([1, 3]);

    // Deliver D's pre-removal canvas records to Bridge over the relay while Epoch 2 is still missing: they wait in pending!
    const l4 = lookupOn(r4, allPeers);
    await deliverFrom(hostB, [...board.outbound, ...note.outbound]);
    expect((await rt!.canvasEngine!.getCanvasState(board.canvasId, l4)).liveCount).toBe(0);

    // 5. NEGATIVE SECURITY CHECKS over the relay:
    // Former Host A mints post-handoff Epoch 3 -> Epoch 4 on stale r2 and sends broadcast + signed key grant to Bridge!
    await ha.vfs.rotateEpoch(r2);
    const forgedEp4 = await ha.vfs.rotateEpoch(r2);
    await deliverFrom(hostA, forgedEp4.packets);
    const forgedGrant = await buildKeyGrantPackets(ha.vfs.keyring, { recipient: bridgeEntry, roster: r2, epochs: [4] });
    await deliverFrom(hostA, forgedGrant);

    // Former Host A also sends an equivocated Epoch 2 whose hash != Epoch 3.prevEpochHash!
    const haFork = await openHolder(roomId, hostA, true);
    await haFork.vfs.keyring.hydrate([ha.vfs.keyring.getRecord(1)!]);
    const forgedEp2 = await haFork.vfs.rotateEpoch(r2);
    await deliverFrom(hostA, forgedEp2.packets);

    expect(rt!.engine.keyring.listEpochs()).toEqual([1, 3]);
    expect(rt!.engine.keyring.activeEpoch).toBe(3);

    // 6. POSITIVE HEALING PATH over the relay:
    // Bridge emits `vfs-have` with `missingEpochs: [2]`; Host B answers with Host A's original Epoch 2 + D's VFS ops!
    const bridgeHave = outboundPayloads
      .map(x => x.packet)
      .filter(p => isVfsHavePacket(p, roomId))
      .at(-1) ?? (await rt!.engine.buildHave({ peerId: hostB.id }));
    expect(bridgeHave.missingEpochs).toEqual([2]);

    const haveAnswer = await hb.vfs.handleHave(bridgeHave);
    expect(haveAnswer.keyPackets.length).toBeGreaterThan(0);
    await deliverFrom(hostB, [...haveAnswer.keyPackets, ...haveAnswer.opsPages]);

    await until(
      async () =>
        rt!.engine.keyring.listEpochs().length === 3
        && rt!.engine.listDocs().some(d => d.path === 'bridge-handoff.md')
        && rt!.engine.readDoc('bridge-handoff.md').text === 'pre-handoff bridge doc'
        && (await rt!.canvasEngine!.getCanvasState(board.canvasId, l4)).liveCount === 1,
      'bridge filled in Epoch 2 and reconciled VFS + canvas records',
    );
    expect(rt!.engine.keyring.listEpochs()).toEqual([1, 2, 3]);
    expect(rt!.engine.keyring.activeEpoch).toBe(3);
    expect(rt!.engine.readDoc('bridge-handoff.md').text).toBe('pre-handoff bridge doc');
  });

  test('newcomer bridge joining after transfer-host backfills roster-chain on demand to install pre-handoff key grants', async () => {
    const roomId = crypto.randomUUID();
    const bridgeMember = crypto.randomUUID();
    const home = mkdtempSync(join(tmpdir(), 'mr-bridge-new-431-'));
    dirs.push(home);

    const agent = new BrowserAgent(home, origin, roomId, { person: { identityFile: join(home, 'identity.json') } });
    mkdirSync(join(agent.dir, 'outbox'), { recursive: true });
    writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin, roomId }));
    const self = await agent.ensureIdentity();
    const bridgeCap = await signDeviceCapability(
      v => agent.sign(v),
      { room: roomId, deviceId: self.id, ...(await agent.encBinding()), at: 1 },
    );
    const bridgeEntry: RosterEntry = {
      id: self.id,
      sign: self.publicKey,
      ...(await agent.encBinding()),
      cap: bridgeCap,
      memberId: bridgeMember,
      role: 'human',
    };

    const hostA = await makeDev(roomId, crypto.randomUUID(), 11);
    const hostB = await makeDev(roomId, crypto.randomUUID(), 12);
    const ha = await openHolder(roomId, hostA, true);
    const hb = await openHolder(roomId, hostB, false, hostA.id);

    const r1 = await signMarkedRoster({ roomId, version: 1, hostId: hostA.id, signer: hostA.sign, entries: [hostA.entry, hostB.entry] });
    const boot1 = await ha.vfs.bootstrapEpoch1(r1);
    for (const pkt of boot1.packets) {
      if (pkt.kind === 'vfs-key-epoch') await hb.vfs.acceptKeyEpoch(pkt, { roster: r1 });
      else await hb.vfs.acceptKeyWrap(pkt, { roster: r1 });
    }
    const r2 = await signMarkedRoster({ roomId, version: 2, prev: r1, hostId: hostB.id, signer: hostA.sign, entries: [hostA.entry, hostB.entry] });
    const r3 = await signMarkedRoster({ roomId, version: 3, prev: r2, hostId: hostB.id, signer: hostB.sign, entries: [hostA.entry, hostB.entry, bridgeEntry] });
    const chainLog = [r1, r2, r3];

    const chain = verifiedPriorHosts({ roster: r3, history: [r1, r2] });
    expect(chain.currentHostFromVersion).toBe(2);
    const rot2 = await hb.vfs.rotateEpoch(r3);
    expect(rot2.epoch).toBe(2);

    let onEnvelope: ((e: RelayEnvelope, m: { cursor?: number }) => unknown) | undefined;
    let rt: BridgeVfsRuntime | undefined;
    const relay = {
      isConnected: () => true,
      statusLive: false,
      currentFileInFlightBytes: 0,
      pendingPrimaryCount: 0,
      abandonedCursors: 0,
      lastHeardAt: 0,
      queueStats: () => ({}),
      start() {},
      stop() {},
      reconnect() {},
      watchStatus() {},
      ackStatus() {},
      ackCursor() {},
      getSealedState: async () => ({}),
      putSealedState: async () => ({}),
      drainOnce: async () => ({ frames: [] }),
      ackCursors: async () => {},
      enqueuePacket: () => crypto.randomUUID(),
    } as unknown as RelayClient;

    (agent as unknown as { createRelayClient: (o: { onEnvelope: typeof onEnvelope }) => Promise<RelayClient> }).createRelayClient =
      async o => {
        onEnvelope = o.onEnvelope;
        return relay;
      };
    (agent as unknown as { command: (a: string, p?: any) => Promise<unknown> }).command = async (action, payload) => {
      if (action === 'status') {
        const entries = [hostA.entry, hostB.entry, bridgeEntry];
        return {
          roomId,
          title: 'Newcomer Bridge Room',
          epoch: 'e1',
          hostOnline: true,
          deviceId: self.id,
          memberId: bridgeMember,
          ownerId: hostB.memberId,
          relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
          members: entries.map((e, i) => ({ id: e.memberId, name: `N${i}`, role: 'human' as const })),
          devices: entries.map(e => ({
            id: e.id,
            memberId: e.memberId,
            publicKey: e.sign,
            label: 'dev',
            admittedAt: 1,
            session: `s-${e.id.slice(0, 8)}`,
            enc: e.enc,
            encVersion: e.encVersion,
            encSig: e.encSig,
            cap: e.cap,
          })),
          roster: r3,
          settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
        } as RoomStatus;
      }
      if (action === 'roster-chain') {
        const since = Number(payload?.since ?? 0);
        return {
          roomId,
          since,
          current: 3,
          steps: chainLog.filter(r => r.body.version > since).map(roster => ({ roster })),
          complete: true,
        };
      }
      return {};
    };

    const abort = new AbortController();
    const loop = runBridge(agent, () => {}, {
      signal: abort.signal,
      pause: () => Bun.sleep(15),
      idlePollEvery: 1,
      gatherMs: 0,
      gatherDeadlineMs: 50,
      createPeerConnection: () => stubPc(),
      hostPin: hostB.id.slice(0, 32),
      vfsEnabled: true,
      canvasEnabled: true,
      openVfsRuntime: async (opts: Parameters<typeof openBridgeVfsRuntime>[0]) => {
        const r = await openBridgeVfsRuntime(opts);
        rt = r;
        return r;
      },
    } as never).catch(e => e);
    stops.push(async () => { abort.abort(); await loop; });

    await until(() => !!rt && !!onEnvelope && agent.rosterHistory().some(r => r.body.version === 3), 'newcomer bridge joined at r3');
    expect(agent.rosterHistory().map(r => r.body.version)).toEqual([3]);

    // Deliver [Epoch 1 (signed by Host A), Epoch 2 (signed by Host B)] key grant from Host B over the relay!
    const grants = await buildKeyGrantPackets(hb.vfs.keyring, { recipient: bridgeEntry, roster: r3 });
    let seq = 0;
    for (const pkt of grants) {
      const env = await encryptRelayEnvelope(pkt, {
        room: roomId,
        from: hostB.id,
        id: crypto.randomUUID(),
        seq: ++seq,
        rosterVersion: r3.body.version,
        lane: 'primary',
        recipients: [bridgeEntry],
        sign: hostB.sign,
      });
      await onEnvelope!(env, { cursor: seq });
    }

    await until(() => rt!.engine.keyring.listEpochs().length === 2, 'newcomer bridge installed pre-handoff + post-handoff epochs');
    expect(rt!.engine.keyring.listEpochs()).toEqual([1, 2]);
    expect(rt!.engine.keyring.activeEpoch).toBe(2);
    expect(rt!.engine.keyring.hostPin).toBe(hostB.id);
  });

  test('bridge recovers returning-host (A -> B -> A) epoch across >16 byte-limited pages with durable recordVerifiedRoster retry, serves historical missingEpochs grants, and preserves handoffs on >64 rosterHistory reads', async () => {
    const roomId = crypto.randomUUID();
    const bridgeMember = crypto.randomUUID();
    const home = mkdtempSync(join(tmpdir(), 'mr-bridge-roundtrip-431-'));
    dirs.push(home);

    const agent = new BrowserAgent(home, origin, roomId, { person: { identityFile: join(home, 'identity.json') } });
    mkdirSync(join(agent.dir, 'outbox'), { recursive: true });
    writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin, roomId }));
    const self = await agent.ensureIdentity();
    const bridgeCap = await signDeviceCapability(
      v => agent.sign(v),
      { room: roomId, deviceId: self.id, ...(await agent.encBinding()), at: 1 },
    );
    const bridgeEntry: RosterEntry = {
      id: self.id,
      sign: self.publicKey,
      ...(await agent.encBinding()),
      cap: bridgeCap,
      memberId: bridgeMember,
      role: 'human',
    };

    const hostA = await makeDev(roomId, crypto.randomUUID(), 21);
    const hostB = await makeDev(roomId, crypto.randomUUID(), 22);
    const seekerBase = await makeDev(roomId, crypto.randomUUID(), 23);
    // Seeker rotates to `encVersion: 2` before Epoch 3!
    const seekerEnc2Keys = await generateEncKeyPair(false);
    const seekerEnc2Pub = await exportRawPublicKey(seekerEnc2Keys.publicKey);
    const seeker: Dev = {
      ...seekerBase,
      enc: seekerEnc2Keys,
      encPub: seekerEnc2Pub,
      entry: {
        ...seekerBase.entry,
        enc: seekerEnc2Pub,
        encVersion: 2,
        encSig: await signEncBinding(seekerBase.sign, { room: roomId, deviceId: seekerBase.id, enc: seekerEnc2Pub, encVersion: 2 }),
        cap: await signDeviceCapability(seekerBase.sign, { room: roomId, deviceId: seekerBase.id, enc: seekerEnc2Pub, encVersion: 2, at: 2 }),
      },
    };

    const ha = await openHolder(roomId, hostA, true);
    const hb = await openHolder(roomId, hostB, false, hostA.id);
    const seekerStore = await new MemoryVfsStore().openRoom(roomId);
    const seekerVfs = await VfsRoomEngine.open({
      roomId,
      store: seekerStore,
      selfMemberId: seeker.memberId,
      selfDeviceId: seeker.id,
      selfSignPublicKey: seeker.signPub,
      selfRole: 'human',
      selfEncPrivateKey: seeker.enc.privateKey,
      selfEncVersion: 2,
      sign: seeker.sign,
      deviceSealKey: sealKey(seeker.seed),
      isHost: false,
      pinnedHost: hostA.id,
    });
    stops.push(async () => { await seekerVfs.close(); });

    const entriesV1 = [hostA.entry, hostB.entry, seekerBase.entry, bridgeEntry];
    const entriesV3 = [hostA.entry, hostB.entry, seeker.entry, bridgeEntry];
    const chainLog: SignedRoster[] = [];
    const r1 = await signMarkedRoster({ roomId, version: 1, hostId: hostA.id, signer: hostA.sign, entries: entriesV1 });
    const r2 = await signMarkedRoster({ roomId, version: 2, prev: r1, hostId: hostB.id, signer: hostA.sign, entries: entriesV1 });
    const r3 = await signMarkedRoster({ roomId, version: 3, prev: r2, hostId: hostB.id, signer: hostB.sign, entries: entriesV3 });
    const r4 = await signMarkedRoster({ roomId, version: 4, prev: r3, hostId: hostA.id, signer: hostB.sign, entries: entriesV3 });
    chainLog.push(r1, r2, r3, r4);
    let rLatest = r4;
    for (let v = 5; v <= 45; v++) {
      rLatest = await signMarkedRoster({ roomId, version: v, prev: rLatest, hostId: hostA.id, signer: hostA.sign, entries: entriesV3 });
      chainLog.push(rLatest);
    }

    // Verify `BrowserAgent.rosterHistory()` preserves pinned handoff pairs when `roster-history.json` exceeds 64 entries!
    const extraChain = [...chainLog];
    let tail = rLatest;
    for (let v = 46; v <= 70; v++) {
      tail = await signMarkedRoster({ roomId, version: v, prev: tail, hostId: hostA.id, signer: hostA.sign, entries: entriesV3 });
      extraChain.push(tail);
    }
    writeFileSync(join(agent.dir, 'roster-history.json'), JSON.stringify(extraChain));
    const readTrimmed = agent.rosterHistory();
    expect(readTrimmed.length).toBe(MAX_ROSTER_HISTORY);
    expect(readTrimmed.map(r => r.body.version)).toContain(1);
    expect(readTrimmed.map(r => r.body.version)).toContain(2);
    expect(readTrimmed.map(r => r.body.version)).toContain(3);
    expect(readTrimmed.map(r => r.body.version)).toContain(4);

    // Now seed Bridge with compacted same-host history `[r1 (Host A), r45 (Host A)]` to test returning-host backfill!
    writeFileSync(join(agent.dir, 'roster-history.json'), JSON.stringify([r1, rLatest]));
    agent.recordRosterAnchorHost(hostA.id, 45, true);

    const boot1 = await ha.vfs.bootstrapEpoch1(r1);
    for (const pkt of boot1.packets) {
      if (pkt.kind === 'vfs-key-epoch') await hb.vfs.acceptKeyEpoch(pkt, { roster: r1 });
      else await hb.vfs.acceptKeyWrap(pkt, { roster: r1 });
    }
    await seekerVfs.keyring.hydrate([ha.vfs.keyring.getRecord(1)!]);

    const rot2ByB = await hb.vfs.rotateEpoch(r3);
    const r3ChainCtx = { roster: r3, ...verifiedPriorHosts({ roster: r3, history: [r1, r2] }) };
    for (const pkt of rot2ByB.packets) {
      if (pkt.kind === 'vfs-key-epoch') await ha.vfs.acceptKeyEpoch(pkt, r3ChainCtx);
      else await ha.vfs.acceptKeyWrap(pkt, r3ChainCtx);
    }
    const fullChainCtx = { roster: rLatest, ...verifiedPriorHosts({ roster: rLatest, history: [r1, r2, r3, r4] }) };
    const rot3ByA = await ha.vfs.rotateEpoch(rLatest);
    for (const pkt of rot3ByA.packets) {
      if (pkt.kind === 'vfs-key-epoch') await seekerVfs.acceptKeyEpoch(pkt, { roster: rLatest });
      else await seekerVfs.acceptKeyWrap(pkt, { roster: rLatest });
    }
    expect(seekerVfs.keyring.listEpochs()).toEqual([1, 3]);

    let onEnvelope: ((e: RelayEnvelope, m: { cursor?: number }) => unknown) | undefined;
    const outboundPayloads: Array<{ packet: unknown; targets: RosterEntry[] }> = [];
    let rt: BridgeVfsRuntime | undefined;
    const fetchedSince: number[] = [];

    const relay = {
      isConnected: () => true,
      statusLive: false,
      currentFileInFlightBytes: 0,
      pendingPrimaryCount: 0,
      abandonedCursors: 0,
      lastHeardAt: 0,
      queueStats: () => ({}),
      start() {},
      stop() {},
      reconnect() {},
      watchStatus() {},
      ackStatus() {},
      ackCursor() {},
      getSealedState: async () => ({}),
      putSealedState: async () => ({}),
      drainOnce: async () => ({ frames: [] }),
      ackCursors: async () => {},
      enqueuePacket: (packet: unknown, opts: { recipients: RosterEntry[] }) => {
        outboundPayloads.push({ packet, targets: opts.recipients });
        return crypto.randomUUID();
      },
    } as unknown as RelayClient;

    (agent as unknown as { createRelayClient: (o: { onEnvelope: typeof onEnvelope }) => Promise<RelayClient> }).createRelayClient =
      async o => {
        onEnvelope = o.onEnvelope;
        return relay;
      };
    (agent as unknown as { command: (a: string, p?: any) => Promise<unknown> }).command = async (action, payload) => {
      if (action === 'status') {
        return {
          roomId,
          title: 'Bridge Returning Host Room',
          epoch: 'e1',
          hostOnline: true,
          deviceId: self.id,
          memberId: bridgeMember,
          ownerId: hostA.memberId,
          relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
          members: entriesV3.map((e, i) => ({ id: e.memberId, name: `R${i}`, role: 'human' as const })),
          devices: entriesV3.map(e => ({
            id: e.id,
            memberId: e.memberId,
            publicKey: e.sign,
            label: 'dev',
            admittedAt: 1,
            session: `s-${e.id.slice(0, 8)}`,
            enc: e.enc,
            encVersion: e.encVersion,
            encSig: e.encSig,
            cap: e.cap,
          })),
          roster: rLatest,
          settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
        } as RoomStatus;
      }
      if (action === 'roster-chain') {
        const since = Number(payload?.since ?? 0);
        fetchedSince.push(since);
        const allAfter = chainLog.filter(r => r.body.version > since);
        const sliced = allAfter.slice(0, 2); // 2 steps per page -> 22 pages (> 16!)
        return {
          roomId,
          since,
          current: 45,
          steps: sliced.map(roster => ({ roster })),
          complete: sliced.length === allAfter.length,
        };
      }
      return {};
    };

    let clockOffset = 0;
    const bridgeNow = () => Date.now() + clockOffset;
    const abort = new AbortController();
    const loop = runBridge(agent, () => {}, {
      signal: abort.signal,
      now: bridgeNow,
      pause: () => Bun.sleep(15),
      idlePollEvery: 1,
      gatherMs: 0,
      gatherDeadlineMs: 50,
      createPeerConnection: () => stubPc(),
      hostPin: hostA.id.slice(0, 32),
      vfsEnabled: true,
      canvasEnabled: true,
      openVfsRuntime: async (opts: Parameters<typeof openBridgeVfsRuntime>[0]) => {
        const r = await openBridgeVfsRuntime(opts);
        rt = r;
        return r;
      },
    } as never).catch(e => e);
    stops.push(async () => { abort.abort(); await loop; });

    await until(() => !!rt && !!onEnvelope, 'bridge VFS runtime ready');

    let seq = 0;
    const deliverToBridge = async (sender: Dev, packets: readonly unknown[]) => {
      for (const p of packets) {
        const env = await encryptRelayEnvelope(p, {
          room: roomId,
          from: sender.id,
          id: crypto.randomUUID(),
          seq: ++seq,
          rosterVersion: rLatest.body.version,
          lane: 'primary',
          recipients: [bridgeEntry],
          sign: sender.sign,
        });
        await onEnvelope!(env, { cursor: seq });
      }
    };

    await deliverToBridge(hostA, [...boot1.packets, ...rot3ByA.packets]);
    await until(() => rt!.engine.keyring.activeEpoch === 3, 'bridge holding [1, 3]');
    expect(rt!.engine.keyring.listEpochs()).toEqual([1, 3]);
    expect(fetchedSince).toEqual([]);

    // 1) Ineligible/forged historical header signed by Host B (wrong hash != Epoch 3.prevEpochHash) triggers ZERO `roster-chain` fetches!
    const hbFork = await openHolder(roomId, hostB, true);
    await hbFork.vfs.keyring.hydrate([ha.vfs.keyring.getRecord(1)!]);
    const forgedEp2 = await hbFork.vfs.rotateEpoch(r3);
    await deliverToBridge(hostB, forgedEp2.packets);
    await Bun.sleep(40);
    expect(fetchedSince).toEqual([]);
    expect(rt!.engine.keyring.listEpochs()).toEqual([1, 3]);

    // 2) Authentic Epoch 2 delegated grant (by Host A, containing Host B's Epoch 2 @ v3):
    //    Simulate a transient `ENOSPC` disk write failure when persisting the recovered handoffs on Pass 2!
    const ep2Grants = await buildKeyGrantPackets(ha.vfs.keyring, {
      recipient: bridgeEntry,
      roster: rLatest,
      epochs: [2],
    });
    const origRecordVerified = agent.recordVerifiedRoster.bind(agent);
    let failPersistOnce = true;
    let persistAttempts = 0;
    agent.recordVerifiedRoster = ((rosterArg: SignedRoster, anchorArg?: string, priorityArg?: ReadonlySet<number>) => {
      persistAttempts++;
      if (failPersistOnce) {
        failPersistOnce = false;
        throw new Error('ENOSPC: no space left on device');
      }
      return origRecordVerified(rosterArg, anchorArg, priorityArg);
    }) as typeof agent.recordVerifiedRoster;

    // Pass 1 walks 16 pages (`v1..v33`) and stops cleanly at the per-pass bound.
    await deliverToBridge(hostA, ep2Grants);
    await until(() => fetchedSince.length === 16, 'Pass 1 walked 16 bounded roster-chain pages');
    await Bun.sleep(30);
    expect(fetchedSince.length).toBe(16);
    expect(rt!.engine.keyring.listEpochs()).toEqual([1, 3]);

    // Pass 2 resumes at `v33`, walks pages 17..22 (`6` pages, total `22`), hits `ENOSPC` on `recordVerifiedRoster` ->
    // MUST NOT mark the gap checked (and Epoch 2 stays uninstalled until persistence succeeds or retry runs)!
    await deliverToBridge(hostA, ep2Grants);
    await until(() => persistAttempts >= 1, 'Pass 2 reached recordVerifiedRoster and hit simulated ENOSPC');
    await Bun.sleep(30);
    expect(fetchedSince.length).toBe(22);
    expect(fetchedSince[16]).toBe(33);
    expect(agent.rosterHistory().map(r => r.body.version)).toEqual([1, 45]);
    expect(rt!.engine.keyring.listEpochs()).toEqual([1, 3]);

    // Advance bridge clock past retry cooldown (`30_000 ms`) AND `VfsRelayBudget`'s `60_000 ms` sliding window so
    // slower platforms (e.g. Windows) that executed additional periodic VFS sync ticks never sit on a full window!
    clockOffset += 61_000;
    await deliverToBridge(hostA, ep2Grants);
    await until(() => rt!.engine.keyring.listEpochs().length === 3, 'Pass 3 persisted handoffs and installed Epoch 2');
    expect(fetchedSince.length).toBe(22);
    expect(rt!.engine.keyring.listEpochs()).toEqual([1, 2, 3]);
    const persistedAfterRetry = agent.rosterHistory().map(r => r.body.version);
    expect(persistedAfterRetry).toContain(2);
    expect(persistedAfterRetry).toContain(3);
    expect(persistedAfterRetry).toContain(4);

    // 3) Bridge `serveVfsHave` delegated historical `missingEpochs` recovery:
    //    Bridge now holds `[1, 2, 3]` where Epoch 2 was installed ONLY via `acceptKeyGrant` (zero `epochBundles` for Epoch 2!),
    //    and `seeker` has `encVersion: 2` holding `[1, 3]`. Advance one full relay minute-budget window before `seekerHave`
    //    so earlier sync/grant traffic ages out of `VfsRelayBudget`, then verify Bridge mints a delegated `vfs-key-grant` for `[2]`!
    clockOffset += 61_000;
    outboundPayloads.length = 0;
    const seekerHave = await seekerVfs.buildHave({ peerId: self.id });
    expect(seekerHave.latestEpoch).toBe(3);
    expect(seekerHave.missingEpochs).toEqual([2]);
    await deliverToBridge(seeker, [seekerHave]);

    await until(
      () =>
        outboundPayloads.some(
          x => x.targets.some(t => t.id === seeker.id) && isVfsKeyGrantPacket(x.packet, roomId),
        ),
      'bridge served delegated vfs-key-grant for historical missingEpochs: [2]',
    );
    const grantsToSeeker = outboundPayloads
      .filter(x => x.targets.some(t => t.id === seeker.id))
      .map(x => x.packet)
      .filter(p => isVfsKeyGrantPacket(p, roomId));
    expect(grantsToSeeker.length).toBeGreaterThan(0);
    for (const pkt of grantsToSeeker) {
      await seekerVfs.acceptKeyGrant(pkt, fullChainCtx);
    }
    expect(seekerVfs.keyring.listEpochs()).toEqual([1, 2, 3]);
  });

  test('bridge covers persisted VFS hostPin upgrade, retention-floor suffix recovery, and 64-handoff compaction survival across reload', async () => {
    const roomId = crypto.randomUUID();
    const bridgeMember = crypto.randomUUID();
    const home = mkdtempSync(join(tmpdir(), 'mr-bridge-upgrade-431-'));
    dirs.push(home);

    const agent = new BrowserAgent(home, origin, roomId, { person: { identityFile: join(home, 'identity.json') } });
    mkdirSync(join(agent.dir, 'outbox'), { recursive: true });
    writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin, roomId }));
    const self = await agent.ensureIdentity();
    const bridgeCap = await signDeviceCapability(
      v => agent.sign(v),
      { room: roomId, deviceId: self.id, ...(await agent.encBinding()), at: 1 },
    );
    const bridgeEntry: RosterEntry = {
      id: self.id,
      sign: self.publicKey,
      ...(await agent.encBinding()),
      cap: bridgeCap,
      memberId: bridgeMember,
      role: 'human',
    };

    const host1 = await makeDev(roomId, crypto.randomUUID(), 31);
    const host2 = await makeDev(roomId, crypto.randomUUID(), 32);
    const host3 = await makeDev(roomId, crypto.randomUUID(), 33);
    const host4 = await makeDev(roomId, crypto.randomUUID(), 34);
    const writerW = await makeDev(roomId, crypto.randomUUID(), 35);

    const h1 = await openHolder(roomId, host1, true);
    const h2 = await openHolder(roomId, host2, false, host1.id);
    const h4 = await openHolder(roomId, host4, false, host1.id);
    const wHolder = await openHolder(roomId, writerW, false, host1.id);

    const initialEntries = [host1.entry, host2.entry, host3.entry, host4.entry, writerW.entry, bridgeEntry];
    const afterCutEntries = [host1.entry, host2.entry, host3.entry, host4.entry, bridgeEntry];
    const removedW: RemovedRosterEntry[] = [{ id: writerW.id, at: Date.now() + 15, revoked: true, cut: true }];

    // Build 76-version chain in the REAL SQLite `room_roster_history` store (`saveRosterHistory` + `listRosterChain`):
    // v1 (host1, Ep 1, writerW authors doc) -> v2 (host1 removes writerW, Ep 2) -> v3..v9 (host1 refreshes)
    // -> v10 (host2, signed by host1 — oldest retained row at the service retention floor!)
    // -> v11..v13 (host2 periodic refreshes stored as compact `{ refresh }` rows; Ep 3 @ v13 by host2)
    // -> v14..v75 (62 alternating host3 <-> host4 handoffs) -> v76 (host4 refresh; Ep 4 @ v76 by host4)!
    const db = openAdmission(':memory:');
    stops.push(async () => { db.close(); });
    const chainLog: SignedRoster[] = [];
    const r1 = await signMarkedRoster({ roomId, version: 1, hostId: host1.id, signer: host1.sign, entries: initialEntries });
    const r2 = await signMarkedRoster({ roomId, version: 2, prev: r1, hostId: host1.id, signer: host1.sign, entries: afterCutEntries, removed: removedW });
    chainLog.push(r1, r2);
    let prev = r2;
    for (let v = 3; v <= 9; v++) {
      prev = await signMarkedRoster({ roomId, version: v, prev, hostId: host1.id, signer: host1.sign, entries: afterCutEntries, removed: removedW });
      chainLog.push(prev);
    }
    // `v10` is the host handoff `host1 -> host2` (signed by `host1`), followed by periodic refreshes `v11..v13` by `host2`!
    prev = await signMarkedRoster({ roomId, version: 10, prev, hostId: host2.id, signer: host1.sign, entries: afterCutEntries, removed: removedW });
    chainLog.push(prev);
    for (let v = 11; v <= 13; v++) {
      prev = await signMarkedRoster({ roomId, version: v, prev, hostId: host2.id, signer: host2.sign, entries: afterCutEntries, removed: removedW });
      chainLog.push(prev);
    }
    const r13 = prev;
    let curHost = host2;
    for (let v = 14; v <= 75; v++) {
      const nextHost = v % 2 === 0 ? host3 : host4;
      prev = await signMarkedRoster({
        roomId,
        version: v,
        prev,
        hostId: nextHost.id,
        signer: curHost.sign,
        entries: afterCutEntries,
        removed: removedW,
      });
      curHost = nextHost;
      chainLog.push(prev);
    }
    const r76 = await signMarkedRoster({
      roomId,
      version: 76,
      prev: prev,
      hostId: host4.id,
      signer: host4.sign,
      entries: afterCutEntries,
      removed: removedW,
    });
    chainLog.push(r76);
    const r75 = r76; // host === host4 (standalone self-signed refresh so `resumeRosterAnchor` resumes cleanly at v76!)

    for (let i = 0; i < chainLog.length; i++) {
      saveRosterHistory(db, roomId, chainLog[i] as never, (i > 0 ? chainLog[i - 1] : null) as never);
    }
    // Prune `< 10` on the room service so `v10` (the `host1 -> host2` handoff signed by `host1`) is the retention floor,
    // followed by compact `{ refresh }` rows `v11..v13`!
    db.query('DELETE FROM room_roster_history WHERE room_id = ? AND version < 10').run(roomId);
    const floorPreview = listRosterChain(db, roomId, 2, { maxSteps: 4, maxBytes: 256_000 });
    expect(floorPreview.steps.map(s => ('refresh' in s ? 'refresh' : 'roster'))).toEqual([
      'roster',
      'refresh',
      'refresh',
      'refresh',
    ]);

    const boot1 = await h1.vfs.bootstrapEpoch1(r1);
    for (const pkt of boot1.packets) {
      if (pkt.kind === 'vfs-key-epoch') {
        await h2.vfs.acceptKeyEpoch(pkt, { roster: r1 });
        await h4.vfs.acceptKeyEpoch(pkt, { roster: r1 });
        await wHolder.vfs.acceptKeyEpoch(pkt, { roster: r1 });
      } else {
        await h2.vfs.acceptKeyWrap(pkt, { roster: r1 });
        await h4.vfs.acceptKeyWrap(pkt, { roster: r1 });
        await wHolder.vfs.acceptKeyWrap(pkt, { roster: r1 });
      }
    }
    const l1 = lookupOn(r1, [host1, host2, host3, host4, writerW]);
    const wDoc = await wHolder.vfs.createDoc({ path: 'bridge-cut.md', content: 'v1 doc', requestId: crypto.randomUUID() });
    for (const rec of wDoc.outbound) {
      await h1.vfs.acceptRecord(rec, l1);
      await h4.vfs.acceptRecord(rec, l1);
    }
    const rot2ByH1 = await h1.vfs.rotateEpoch(r2);
    for (const pkt of rot2ByH1.packets) {
      if (pkt.kind === 'vfs-key-epoch') {
        await h2.vfs.acceptKeyEpoch(pkt, { roster: r2 });
        await h4.vfs.acceptKeyEpoch(pkt, { roster: r2 });
      } else {
        await h2.vfs.acceptKeyWrap(pkt, { roster: r2 });
        await h4.vfs.acceptKeyWrap(pkt, { roster: r2 });
      }
    }
    const rot3ByH2 = await h2.vfs.rotateEpoch(r13);
    const ctx13 = { roster: r13, ...verifiedPriorHosts({ roster: r13, history: chainLog.slice(0, 12) }) };
    for (const pkt of rot3ByH2.packets) {
      if (pkt.kind === 'vfs-key-epoch') await h4.vfs.acceptKeyEpoch(pkt, ctx13);
      else await h4.vfs.acceptKeyWrap(pkt, ctx13);
    }
    const rot4ByH4 = await h4.vfs.rotateEpoch(r75);

    // Seed Bridge with `[r1, r2 (host1), ...last 61 rosters v16..v76]` (63 entries: gap `2 -> 16` where the service's
    // retention floor starts permanently at `v10`, so `v5` handoff `host1 -> host2` aged out on the service, testing
    // retention-floor suffix recovery `10..15`, persisted VFS `hostPin = host2` upgrade, and 64-handoff compaction survival!).
    writeFileSync(join(agent.dir, 'roster-history.json'), JSON.stringify([r1, r2, ...chainLog.slice(15)]));
    agent.recordRosterAnchorHost(host4.id, 76, true);

    let onEnvelope: ((e: RelayEnvelope, m: { cursor?: number }) => unknown) | undefined;
    let rt: BridgeVfsRuntime | undefined;

    const relay = {
      isConnected: () => true,
      statusLive: false,
      currentFileInFlightBytes: 0,
      pendingPrimaryCount: 0,
      abandonedCursors: 0,
      lastHeardAt: 0,
      queueStats: () => ({}),
      start() {},
      stop() {},
      reconnect() {},
      watchStatus() {},
      ackStatus() {},
      ackCursor() {},
      getSealedState: async () => ({}),
      putSealedState: async () => ({}),
      drainOnce: async () => ({ frames: [] }),
      ackCursors: async () => {},
      enqueuePacket: () => crypto.randomUUID(),
    } as unknown as RelayClient;

    (agent as unknown as { createRelayClient: (o: { onEnvelope: typeof onEnvelope }) => Promise<RelayClient> }).createRelayClient =
      async o => {
        onEnvelope = o.onEnvelope;
        return relay;
      };
    const chainCalls: Array<{ since: number; include?: boolean }> = [];
    (agent as unknown as { command: (a: string, p?: any) => Promise<unknown> }).command = async (action, payload) => {
      if (action === 'status') {
        return {
          roomId,
          title: 'Bridge Upgrade & Compaction Room',
          epoch: 'e1',
          hostOnline: true,
          deviceId: self.id,
          memberId: bridgeMember,
          ownerId: host4.memberId,
          relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
          members: afterCutEntries.map((e, i) => ({ id: e.memberId, name: `U${i}`, role: 'human' as const })),
          devices: afterCutEntries.map(e => ({
            id: e.id,
            memberId: e.memberId,
            publicKey: e.sign,
            label: 'dev',
            admittedAt: 1,
            session: `s-${e.id.slice(0, 8)}`,
            enc: e.enc,
            encVersion: e.encVersion,
            encSig: e.encSig,
            cap: e.cap,
          })),
          // Omit `formerDevices` so `writerW` can ONLY verify if `r1` survives compaction in `roster-history.json`!
          roster: r75,
          settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
        } as RoomStatus;
      }
      if (action === 'roster-chain') {
        const since = Number(payload?.since ?? 0);
        const include = payload?.include === true;
        chainCalls.push(include ? { since, include: true } : { since });
        // Byte-split the very first retention-floor answer (`since === 2`) right after `{ roster: v10 }` (`maxBytes: 1`)
        // so the bridge must materialize `{ refresh: v11 }` via `{ since: 11, include: true }` in `listRosterChain`!
        const { steps, complete } = listRosterChain(db, roomId, since, {
          include,
          maxSteps: 16,
          maxBytes: since === 2 ? 1 : 256_000,
        });
        return { roomId, since, current: 76, steps, complete };
      }
      return {};
    };

    const abort = new AbortController();
    const loop = runBridge(agent, () => {}, {
      signal: abort.signal,
      pause: () => Bun.sleep(15),
      idlePollEvery: 1,
      gatherMs: 0,
      gatherDeadlineMs: 50,
      createPeerConnection: () => stubPc(),
      hostPin: host4.id.slice(0, 32),
      vfsEnabled: true,
      canvasEnabled: true,
      openVfsRuntime: async (opts: Parameters<typeof openBridgeVfsRuntime>[0]) => {
        const r = await openBridgeVfsRuntime(opts);
        rt = r;
        return r;
      },
    } as never).catch(e => e);
    stops.push(async () => { abort.abort(); await loop; });

    await until(() => !!rt && !!onEnvelope, 'bridge runtime ready');

    // Simulate upgraded VFS keyring pinned to `host2.id` (which is NOT in `[r2, v14..v75]` yet!) while holding Epoch 1.
    await rt!.engine.keyring.hydrate([h1.vfs.keyring.getRecord(1)!], { pinnedHost: host2.id });
    expect(rt!.engine.keyring.hostPin).toBe(host2.id);

    let seq = 0;
    const sendToBridge = async (sender: Dev, packets: readonly unknown[]) => {
      for (const p of packets) {
        const env = await encryptRelayEnvelope(p, {
          room: roomId,
          from: sender.id,
          id: crypto.randomUUID(),
          seq: ++seq,
          rosterVersion: r75.body.version,
          lane: 'primary',
          recipients: [bridgeEntry],
          sign: sender.sign,
        });
        await onEnvelope!(env, { cursor: seq });
      }
    };

    // 1) Forward Epoch 4 broadcast from `host4` triggers `2:16` backfill via persisted `hostPin = host2`, materializes
    //    `{ refresh: v11 }` via `{ since: 11, include: true }` after retention-floor handoff `{ roster: v10 }`, verifies
    //    `v11..v16` into `v16`, and installs Epoch 4 without retrying `{ since: 2 }`!
    await sendToBridge(host4, rot4ByH4.packets);
    await until(() => rt!.engine.keyring.activeEpoch === 4, 'bridge installed forward Epoch 4 via hostPin + retained-suffix backfill');
    expect(rt!.engine.keyring.hostPin).toBe(host4.id);
    expect(chainCalls.filter(c => c.since === 2)).toEqual([{ since: 2 }]);
    expect(chainCalls[1]).toEqual({ since: 11, include: true });

    // 2) Deliver `Epoch 3` (by `host2 @ v13`) + `Epoch 2` (by `host1 @ v2`) AND removed `writerW`'s `wDoc` (`bridge-cut.md`):
    //    `r1` and `r2` survived 64-handoff compaction alongside `(v10..v15)`, so `wDoc` verifies & reconciles, and survives reload!
    const grants3And2 = await buildKeyGrantPackets(h4.vfs.keyring, {
      recipient: bridgeEntry,
      roster: r75,
      epochs: [2, 3],
    });
    await sendToBridge(host4, grants3And2);
    await until(() => rt!.engine.keyring.listEpochs().length === 4, 'bridge filled in Epochs 2 and 3');
    expect(rt!.engine.keyring.listEpochs()).toEqual([1, 2, 3, 4]);

    await sendToBridge(host4, wDoc.outbound);
    await until(() => {
      try {
        return rt!.engine.readDoc('bridge-cut.md').text === 'v1 doc';
      } catch {
        return false;
      }
    }, 'bridge authenticated and reconciled removed writerW doc via survived r1 + Epoch 2 cutoff');

    const freshAgent = new BrowserAgent(home, origin, roomId, { person: { identityFile: join(home, 'identity.json') } });
    const reloadedVersions = freshAgent.rosterHistory().map(r => r.body.version);
    expect(reloadedVersions.length).toBe(MAX_ROSTER_HISTORY);
    expect(reloadedVersions).toContain(1);
    expect(reloadedVersions).toContain(2);
    expect(reloadedVersions).toContain(13);
    expect(reloadedVersions).toContain(14);
  });
});
