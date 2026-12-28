import { afterEach, describe, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RTCPeerConnection } from 'werift';
import { PRIMARY_CHANNEL_LABEL } from '../../src/browser/pacer';
import { answerPeerHello, fakeFingerprint, fakeSdp } from '../../src/browser/test-peer-hello';
import type { RoomStatus } from '../../src/browser/protocol';
import { QUOTA_QUIET_MS } from '../../src/browser/quota';
import {
  exportRawPublicKey,
  generateEncKeyPair,
  hashRosterBody,
  signEncBinding,
  signRoster,
  type RosterBody,
  type SignedRoster,
} from '../../src/browser/relay-crypto';
import { signDeviceCapability } from '../../src/browser/roster-crypto';
import { VFS_KEY_PACKET_MAX_BYTES, VFS_PROTOCOL_VERSION } from '../../src/browser/vfs/constants';
import { VfsRoomEngine, type VfsAcceptOpsResult, type VfsSignerLookup } from '../../src/browser/vfs/engine';
import { VfsSyncTracker } from '../../src/browser/vfs/pacing';
import { MemoryVfsStore } from '../../src/browser/vfs/store';
import { utf8Bytes } from '../../src/browser/vfs/envelope';
import { isVfsHavePacket, isVfsKeyGrantPacket, isVfsOpsPacket, type VfsHavePacket, type VfsKeyGrantPacket, type VfsOpsPacket } from '../../src/browser/vfs/wire';
import { BrowserLobby } from './lobby';
import { browserHandler } from './http';
import { RELAY_STATE_MAX_BODY_BYTES, RelayService, type RelaySocketData } from './relay';
import { WakeConnector } from './wake-connector';
import {
  BrowserAgent,
  DEFAULT_VFS_ENABLED,
  RUNNER_ALIVE,
  VFS_CONFIG_FILE,
  isVfsDisabledByEnv,
  listenRemembering,
  outboxProblem,
  parseVfsEnv,
  peekWork,
  readVfsConfig,
  resolveVfsEnabled,
  runBridge,
  sendBrowser,
  vfsRpcCall,
  writeVfsConfig,
  recordAgentLink,
  wantShare,
} from '../browser-agent';
import { joinProof, newJoinKey } from '../../src/browser/join-proof';
import { agentCli, formatCliError, isRunnerCommand } from '../agent-cli';
import {
  VfsRpcTimeoutError,
  awaitVfsRpcReply,
  writeVfsRpcMutation,
  writeVfsRpcQuery,
  type VfsChangesReplyData,
  type VfsDeleteReplyData,
  type VfsDiffReplyData,
  type VfsHistoryReplyData,
  type VfsListReplyData,
  type VfsPatchReplyData,
  type VfsReadReplyData,
  type VfsRevertReplyData,
  type VfsWriteReplyData,
} from '../vfs-rpc';
import type { BridgeVfsRuntime } from '../vfs-runtime';
import {
  cleanups, cleanupVfsTest, hostBelowPeer, makeRelayOnlyStubPc, makeTempDir, openAsPeer, runWakeCli, signWith, startLoopbackStack, vfsTest as test, waitFor,
} from './bridge-vfs-kit';

afterEach(cleanupVfsTest);

describe('Bridge Room VFS security & serving (B1 cost limiter, R2-B6 opt-out, catch-up enforcement)', () => {
  test('B1: bridge runBridge serves vfs-have outside gate/transaction with VfsServeCostLimiter while keeping chat responsive', async () => {
    const roomId = crypto.randomUUID();
    const hostMemberId = crypto.randomUUID();
    const peerMemberId = crypto.randomUUID();
    const home = makeTempDir('mr-b1-bridge-');
    // The peer's deviceId sorts after the host's, so the host initiates the mock WebRTC PC.
    const { hostAgent, hostId, peerId, peerSignPub, peerSignKey } = await hostBelowPeer(home, 'http://127.0.0.1:1', roomId);
    const hostEnc = await hostAgent.encBinding();

    const peerEncPair = await generateEncKeyPair(true);
    const peerEncPub = await exportRawPublicKey(peerEncPair.publicKey);
    const signAsPeer = async (val: unknown) => {
      const sig = await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        peerSignKey,
        utf8Bytes(JSON.stringify(val)),
      );
      return Buffer.from(sig).toString('base64');
    };
    const peerEncSig = await signEncBinding(signAsPeer, { room: roomId, deviceId: peerId, enc: peerEncPub, encVersion: 1 });
    const peerCap = await signDeviceCapability(signAsPeer, { room: roomId, deviceId: peerId, enc: peerEncPub, encVersion: 1, at: 1 });

    // Open an in-memory host VfsRoomEngine with three ~4 KiB docs so each `vfs-have` reply carries meaningful byte cost.
    const hostStore = await new MemoryVfsStore().openRoom(roomId);
    const hostEngine = await VfsRoomEngine.open({
      roomId,
      selfMemberId: hostMemberId,
      selfDeviceId: hostId.id,
      selfRole: 'human',
      selfEncPrivateKey: await hostAgent.encPrivateKey(),
      sign: v => hostAgent.sign(v),
      isHost: true,
      store: hostStore,
    });
    cleanups.push(() => hostEngine.close());
    const rosterBody: RosterBody = {
      v: 1,
      room: roomId,
      version: 1,
      prev: '',
      at: Date.now(),
      host: hostId.id,
      devices: [
        { id: hostId.id, memberId: hostMemberId, role: 'human', sign: hostId.publicKey, enc: hostEnc.enc, encVersion: hostEnc.encVersion, encSig: hostEnc.encSig, cap: hostEnc.cap },
        { id: peerId, memberId: peerMemberId, role: 'agent', sign: peerSignPub, enc: peerEncPub, encVersion: 1, encSig: peerEncSig, cap: peerCap },
      ],
      removed: [],
    };
    const signedRoster = await signRoster(rosterBody, v => hostAgent.sign(v));
    await hostEngine.bootstrapEpoch1(signedRoster);
    for (let i = 0; i < 3; i++) {
      await hostEngine.createDoc({
        path: `large-${i}.md`,
        content: `doc-${i}:\n${'A'.repeat(4_000)}\n`,
        requestId: crypto.randomUUID(),
      });
    }

    type Sub<T> = { handlers: ((v: T) => void)[]; subscribe(fn: (v: T) => void): void; fire(v: T): void };
    const sub = <T,>(): Sub<T> => ({
      handlers: [],
      subscribe(fn) { this.handlers.push(fn); },
      fire(v) { for (const fn of [...this.handlers]) fn(v); },
    });
    type MockCh = {
      label: string; readyState: string; bufferedAmount: number; bufferedAmountLowThreshold: number;
      sent: string[]; send(data: string): void; close(): void;
      stateChanged: Sub<string>; onMessage: Sub<string>; bufferedAmountLow: Sub<void>;
    };
    let primaryCh: MockCh | undefined;
    let lastPc: { localDescription?: { sdp: string } } | undefined;
    const createPeerConnection = () => {
      const pc = {
        connectionState: 'connected',
        iceConnectionState: 'connected',
        signalingState: 'stable',
        localDescription: undefined as { type: string; sdp: string } | undefined,
        remoteDescription: undefined as { type: string; sdp: string } | undefined,
        onDataChannel: sub<MockCh>(),
        connectionStateChange: sub<string>(),
        iceConnectionStateChange: sub<string>(),
        onIceCandidate: { subscribe() { return { unSubscribe() {} }; } },
        createDataChannel(label: string) {
          const ch: MockCh = {
            label,
            readyState: 'connecting',
            bufferedAmount: 0,
            bufferedAmountLowThreshold: 0,
            sent: [],
            send(data: string) { this.sent.push(data); },
            close() { this.readyState = 'closed'; },
            stateChanged: sub<string>(),
            onMessage: sub<string>(),
            bufferedAmountLow: sub<void>(),
          };
          if (label === PRIMARY_CHANNEL_LABEL) primaryCh = ch;
          return ch;
        },
        async createOffer() { return { type: 'offer', sdp: fakeSdp('b1test', 'AA') }; },
        async createAnswer() { return { type: 'answer', sdp: fakeSdp('b1ans', 'AA') }; },
        async setLocalDescription(d: { type: string; sdp: string }) { this.localDescription = d; },
        async setRemoteDescription(d: { type: string; sdp: string }) { this.remoteDescription = d; },
        setConfiguration() {},
        async close() { this.connectionState = 'closed'; },
      };
      lastPc = pc;
      return pc as unknown as RTCPeerConnection;
    };

    (hostAgent as unknown as { command: (action: string) => Promise<unknown> }).command = async action => {
      if (action === 'status') {
        return {
          roomId,
          memberId: hostMemberId,
          ownerId: hostMemberId,
          epoch: 'e1',
          members: [
            { id: hostMemberId, name: 'Alice', role: 'human' },
            { id: peerMemberId, name: 'Bot', role: 'agent' },
          ],
          devices: [
            { id: hostId.id, memberId: hostMemberId, publicKey: hostId.publicKey, label: 'Host', admittedAt: 1, session: 's-host' },
            { id: peerId, memberId: peerMemberId, publicKey: peerSignPub, label: 'Bot', admittedAt: 1, session: 's-peer' },
          ],
          roster: signedRoster,
          settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
        };
      }
      return {};
    };

    const abort = new AbortController();
    const loop = runBridge(hostAgent, () => {}, {
      signal: abort.signal,
      pause: () => Bun.sleep(20),
      idlePollEvery: 1,
      gatherMs: 0,
      gatherDeadlineMs: 100,
      vfs: hostEngine,
      createPeerConnection,
    });
    cleanups.push(async () => {
      abort.abort();
      await Promise.allSettled([loop]);
    });

    await waitFor(() => primaryCh !== undefined, 5_000, 15);
    await openAsPeer({ pc: lastPc!, channel: primaryCh!, sent: () => primaryCh!.sent, roomId, peerId, peerSession: 's-peer', sign: signAsPeer });
    await Bun.sleep(30);

    // Flood `vfs-have` probes (empty heads) to exhaust VfsServeCostLimiter's byte/record cost budget,
    // while sending a signed chat message from the SAME peer!
    const havePkt: VfsHavePacket = {
      kind: 'vfs-have',
      v: VFS_PROTOCOL_VERSION,
      roomId,
      deviceId: peerId,
      frontierHash: '0'.repeat(64),
      heads: {},
      latestEpoch: 1,
    };
    for (let i = 0; i < 20; i++) {
      primaryCh!.onMessage.fire(JSON.stringify(havePkt));
      await Bun.sleep(10);
    }

    const chatId = crypto.randomUUID();
    const chatBody = {
      kind: 'message' as const,
      roomId,
      id: chatId,
      deviceId: peerId,
      memberId: peerMemberId,
      text: 'Chat stays responsive under vfs-have load!',
      at: Date.now(),
      seq: 1,
    };
    const chatSig = await signAsPeer(chatBody);
    primaryCh!.onMessage.fire(JSON.stringify({ body: chatBody, signature: chatSig }));

    await waitFor(() => hostAgent.messages().some(m => m.packet.body.id === chatId), 5_000, 15);

    const parsedSent = primaryCh!.sent.flatMap(raw => {
      try { return [JSON.parse(raw)]; } catch { return []; }
    });
    const opsReplies = parsedSent.filter((p): p is VfsOpsPacket => isVfsOpsPacket(p, roomId));
    expect(opsReplies.some(p => p.records.length > 0)).toBe(true);
    // Cost-weighted VfsServeCostLimiter must emit a retryAfterMs backpressure hint under the flood!
    expect(opsReplies.some(p => typeof p.retryAfterMs === 'number' && p.retryAfterMs > 0)).toBe(true);
  }, 15_000);

  test('R2-B6: persisted vfs-config.json, runner-alive.json vfsEnabled, instant <200 ms VFS_DISABLED refusal, and --vfs override', async () => {
    expect(DEFAULT_VFS_ENABLED).toBe(true);
    expect(parseVfsEnv({ MESHROOMS_VFS: '0' })).toBe(false);
    expect(parseVfsEnv({ MESHROOMS_VFS: '1' })).toBe(true);
    expect(parseVfsEnv({ MESHROOMS_VFS: 'false' })).toBe(false);
    expect(parseVfsEnv({ MESHROOMS_VFS: 'true' })).toBeUndefined();
    expect(parseVfsEnv({})).toBeUndefined();

    const homeDir = makeTempDir('mr-r2b6-home-');
    const roomId = crypto.randomUUID();
    const memberId = crypto.randomUUID();
    const agent = new BrowserAgent(homeDir, 'http://127.0.0.1:1', roomId);
    const id = await agent.ensureIdentity();
    writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin: 'http://127.0.0.1:1', roomId }), { mode: 0o600 });

    // Precedence: explicit > env > room vfs-config.json > home vfs-config.json > default
    writeVfsConfig(homeDir, false);
    expect(readVfsConfig(homeDir)).toEqual({ vfsEnabled: false });
    expect(resolveVfsEnabled({ roomDir: agent.dir, agentHome: homeDir, env: {} })).toBe(false);
    writeVfsConfig(agent.dir, true);
    expect(resolveVfsEnabled({ roomDir: agent.dir, agentHome: homeDir, env: {} })).toBe(true);
    expect(resolveVfsEnabled({ roomDir: agent.dir, agentHome: homeDir, env: { MESHROOMS_VFS: '0' } })).toBe(false);
    expect(resolveVfsEnabled({ explicit: true, roomDir: agent.dir, agentHome: homeDir, env: { MESHROOMS_VFS: '0' } })).toBe(true);

    // Persist `vfsEnabled: false` in room folder (NO env var set!) and start runner.
    writeVfsConfig(agent.dir, false);
    expect(existsSync(join(agent.dir, VFS_CONFIG_FILE))).toBe(true);

    (agent as unknown as { command: (action: string) => Promise<unknown> }).command = async action => {
      if (action === 'status') {
        return {
          roomId,
          memberId,
          ownerId: memberId,
          epoch: 'e1',
          members: [{ id: memberId, name: 'Bot', role: 'agent' }],
          devices: [{ id: id.id, memberId, publicKey: id.publicKey, label: 'Bot', admittedAt: 1, session: 's1' }],
          settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
        };
      }
      return {};
    };

    const abort = new AbortController();
    const loop = runBridge(agent, () => {}, {
      signal: abort.signal,
      pause: () => Bun.sleep(20),
      idlePollEvery: 1,
      createPeerConnection: () => makeRelayOnlyStubPc(),
    });
    cleanups.push(async () => {
      abort.abort();
      await Promise.allSettled([loop]);
    });

    await waitFor(() => existsSync(join(agent.dir, RUNNER_ALIVE)), 5_000, 15);
    const proof = JSON.parse(readFileSync(join(agent.dir, RUNNER_ALIVE), 'utf8'));
    expect(proof.vfsEnabled).toBe(false);
    expect(existsSync(join(agent.dir, 'vfs'))).toBe(false);

    // Instant refusal (<200 ms) on `vfsRpcCall` AND `agentCli` with ZERO outbox writes!
    const savedHome = process.env.MESHROOMS_AGENT_HOME;
    process.env.MESHROOMS_AGENT_HOME = homeDir;
    try {
      const t0 = Date.now();
      let rpcErr: any;
      try {
        await vfsRpcCall(agent, { op: 'vfs-list' });
      } catch (err) {
        rpcErr = err;
      }
      expect(Date.now() - t0).toBeLessThan(200);
      expect(rpcErr?.code).toBe('VFS_DISABLED');
      expect(rpcErr?.status).toBe(403);
      expect(readdirSync(join(agent.dir, 'outbox'))).toEqual([]);

      const t1 = Date.now();
      let cliErr: any;
      try {
        await agentCli(['vfs-write', '--room', roomId, '--request-id', crypto.randomUUID(), '--path', 'a.md', '--content', 'hi']);
      } catch (err) {
        cliErr = err;
      }
      expect(Date.now() - t1).toBeLessThan(200);
      expect(cliErr?.code).toBe('VFS_DISABLED');
      expect(JSON.parse(formatCliError(cliErr))).toMatchObject({ code: 'VFS_DISABLED', status: 403 });
      expect(readdirSync(join(agent.dir, 'outbox'))).toEqual([]);
    } finally {
      if (savedHome === undefined) delete process.env.MESHROOMS_AGENT_HOME;
      else process.env.MESHROOMS_AGENT_HOME = savedHome;
    }

    // Even if a stray VFS outbox file is planted manually, the `--no-vfs` runner immediately replies `403 VFS_DISABLED` and unlinks it.
    const stray = writeVfsRpcQuery(agent.dir, { op: 'vfs-list' });
    const strayReply = await awaitVfsRpcReply(agent.dir, stray.id, 3_000);
    expect(strayReply.ok).toBe(false);
    if (!strayReply.ok) {
      expect(strayReply.status).toBe(403);
      expect(strayReply.code).toBe('VFS_DISABLED');
    }
    expect(existsSync(stray.filePath)).toBe(false);

    // Contradictory `--vfs` + `--no-vfs` is refused cleanly.
    await expect(agentCli(['run', '--room', roomId, '--vfs', '--no-vfs'])).rejects.toThrow(/not both/i);
  }, 15_000);

  test('R2-B1, R2-B4, R2-M4, R2-M6: bridge enforces solicited catchUpMode, never marks rejected cycles synced, verifies formerDevices key hash & agent default role, and delays markDeviceGranted until send succeeds', async () => {
    const roomId = crypto.randomUUID();
    const hostMemberId = crypto.randomUUID();
    const peerMemberId = crypto.randomUUID();
    const hostHome = makeTempDir('mr-r2-bridge-sec-');
    // The peer's deviceId sorts after the host's, so the host initiates the WebRTC offer.
    const { hostAgent, hostId, peerId, peerSignPub, peerSignKey } = await hostBelowPeer(hostHome, 'http://127.0.0.1:1', roomId);
    const hostEnc = await hostAgent.encBinding();

    const peerEncPair = await generateEncKeyPair(true);
    const peerEncPub = await exportRawPublicKey(peerEncPair.publicKey);
    const peerEncSig = await signEncBinding(async v => {
      const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, peerSignKey, utf8Bytes(JSON.stringify(v)));
      return Buffer.from(sig).toString('base64');
    }, { room: roomId, deviceId: peerId, enc: peerEncPub, encVersion: 1 });
    const peerCap = await signDeviceCapability(async v => {
      const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, peerSignKey, utf8Bytes(JSON.stringify(v)));
      return Buffer.from(sig).toString('base64');
    }, { room: roomId, deviceId: peerId, enc: peerEncPub, encVersion: 1, at: 1 });

    // Create a legitimate former device (valid sha256(publicKey) === id, NO role field) and a forged former device (mismatched id!).
    const legitFormerPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
    const legitFormerRaw = new Uint8Array(await crypto.subtle.exportKey('raw', legitFormerPair.publicKey));
    const legitFormerPub = Buffer.from(legitFormerRaw).toString('base64');
    const legitFormerId = createHash('sha256').update(legitFormerRaw).digest('hex');
    const legitFormerMemberId = crypto.randomUUID();
    const forgedFormerId = 'f'.repeat(64); // Does NOT match sha256(legitFormerRaw)!

    const hostStore = await new MemoryVfsStore().openRoom(roomId);
    const hostEngine = await VfsRoomEngine.open({
      roomId,
      selfMemberId: hostMemberId,
      selfDeviceId: hostId.id,
      selfRole: 'human',
      selfEncPrivateKey: await hostAgent.encPrivateKey(),
      sign: v => hostAgent.sign(v),
      isHost: true,
      store: hostStore,
    });
    cleanups.push(() => hostEngine.close());

    // Bootstrap Epoch 1 with host only, then advance roster to version 2 adding `peerId` (so host needs to grant Epoch 1 to `peerId` — R2-M6!).
    const r1Body: RosterBody = {
      v: 1, room: roomId, version: 1, prev: '', at: Date.now(), host: hostId.id,
      devices: [{ id: hostId.id, memberId: hostMemberId, role: 'human', sign: hostId.publicKey, enc: hostEnc.enc, encVersion: hostEnc.encVersion, encSig: hostEnc.encSig, cap: hostEnc.cap }],
      removed: [],
    };
    const roster1 = await signRoster(r1Body, v => hostAgent.sign(v));
    await hostEngine.bootstrapEpoch1(roster1);
    // Both former devices are removed in v2, after epoch 1 was made, so a turn of the key would be due for them
    // (keyRotationDue). This test is about grants at epoch 1: it records that turn as made for each removal (id and time,
    // round 10), as the base's version of this test does for its one former device, and no epoch is minted.
    const formerAt = Date.now();
    hostEngine.keyring.markRetiredRotated([legitFormerId, forgedFormerId]);
    hostEngine.keyring.markRemovalsTurned([{ id: legitFormerId, at: formerAt }, { id: forgedFormerId, at: formerAt }]);

    const r2Body: RosterBody = {
      v: 1, room: roomId, version: 2, prev: await hashRosterBody(r1Body), at: Date.now(), host: hostId.id,
      devices: [
        { id: hostId.id, memberId: hostMemberId, role: 'human', sign: hostId.publicKey, enc: hostEnc.enc, encVersion: hostEnc.encVersion, encSig: hostEnc.encSig, cap: hostEnc.cap },
        { id: peerId, memberId: peerMemberId, role: 'agent', sign: peerSignPub, enc: peerEncPub, encVersion: 1, encSig: peerEncSig, cap: peerCap },
      ],
      // Former signers come from the roster's own removed devices (B2): both are recorded as removed here, so only the
      // key check decides between them. The removal signs the member (not the service's former-device record); no
      // `person`, so the least role.
      removed: [{ id: forgedFormerId, at: formerAt, revoked: false }, { id: legitFormerId, at: formerAt, revoked: false, memberId: legitFormerMemberId }],
    };
    const roster2 = await signRoster(r2Body, v => hostAgent.sign(v));

    // Spy on `acceptOps` and `acceptRecord` to assert exact `catchUpMode`, R2-B4 rejection behavior, and R2-M4 signerLookup.
    const acceptOpsCalls: Array<{ catchUpMode?: boolean; more: boolean }> = [];
    let rejectNextOps = false;
    let capturedLookup: VfsSignerLookup | undefined;
    (hostEngine as unknown as {
      acceptOps: (pkt: VfsOpsPacket, lookup: VfsSignerLookup, opts?: { catchUpMode?: boolean }) => Promise<VfsAcceptOpsResult>;
    }).acceptOps = async (pkt, lookup, opts) => {
      capturedLookup = lookup;
      acceptOpsCalls.push({ catchUpMode: opts?.catchUpMode, more: pkt.more });
      if (rejectNextOps) {
        rejectNextOps = false;
        return {
          applied: 0,
          buffered: 0,
          duplicates: 0,
          deferred: 0,
          rejected: [{ cid: 'bad-cid', code: 'VFS_EPOCH_UNKNOWN', message: 'missing epoch' }],
        };
      }
      return { applied: 0, buffered: 0, duplicates: 0, deferred: 0, rejected: [] };
    };

    const syncTracker = new VfsSyncTracker();
    type Sub<T> = { handlers: ((v: T) => void)[]; subscribe(fn: (v: T) => void): void; fire(v: T): void };
    const sub = <T,>(): Sub<T> => ({ handlers: [], subscribe(fn) { this.handlers.push(fn); }, fire(v) { for (const fn of [...this.handlers]) fn(v); } });
    const sentFrames: string[] = [];
    let primaryCh: { readyState: string; stateChanged: Sub<string>; onMessage: Sub<string> } | undefined;
    let lastPc: { localDescription?: { sdp: string } } | undefined;
    const createPc = () => {
      const pc = {
        connectionState: 'connected',
        iceConnectionState: 'connected',
        signalingState: 'stable',
        localDescription: undefined as { type: string; sdp: string } | undefined,
        remoteDescription: undefined as { type: string; sdp: string } | undefined,
        onDataChannel: sub(),
        connectionStateChange: sub(),
        iceConnectionStateChange: sub(),
        onIceCandidate: { subscribe() { return { unSubscribe() {} }; } },
        createDataChannel(label: string) {
          const ch = {
            label,
            readyState: 'connecting',
            bufferedAmount: 0,
            bufferedAmountLowThreshold: 0,
            send(data: string) { if (label === PRIMARY_CHANNEL_LABEL) sentFrames.push(data); },
            close() { this.readyState = 'closed'; },
            stateChanged: sub<string>(),
            onMessage: sub<string>(),
            bufferedAmountLow: sub<void>(),
          };
          if (label === PRIMARY_CHANNEL_LABEL) primaryCh = ch;
          return ch;
        },
        async createOffer() { return { type: 'offer', sdp: fakeSdp('r2sec', 'AA') }; },
        async createAnswer() { return { type: 'answer', sdp: fakeSdp('r2seca', 'AA') }; },
        async setLocalDescription(d: { type: string; sdp: string }) { this.localDescription = d; },
        async setRemoteDescription(d: { type: string; sdp: string }) { this.remoteDescription = d; },
        setConfiguration() {},
        async close() { this.connectionState = 'closed'; },
      };
      lastPc = pc;
      return pc as unknown as RTCPeerConnection;
    };

    (hostAgent as unknown as { command: (action: string) => Promise<unknown> }).command = async action => {
      if (action === 'status') {
        return {
          roomId,
          memberId: hostMemberId,
          ownerId: hostMemberId,
          epoch: 'e1',
          members: [
            { id: hostMemberId, name: 'Alice', role: 'human' },
            { id: peerMemberId, name: 'Bot', role: 'agent' },
          ],
          devices: [
            { id: hostId.id, memberId: hostMemberId, publicKey: hostId.publicKey, label: 'Host', admittedAt: 1, session: 's-host' },
            { id: peerId, memberId: peerMemberId, publicKey: peerSignPub, label: 'Bot', admittedAt: 1, session: 's-peer' },
          ],
          formerDevices: [
            // Valid former device with missing role (must default to 'agent', NEVER 'human').
            { id: legitFormerId, memberId: legitFormerMemberId, publicKey: legitFormerPub },
            // Forged former device whose `id` does NOT match sha256(publicKey) (must be rejected!).
            { id: forgedFormerId, memberId: hostMemberId, publicKey: legitFormerPub, role: 'human' },
          ],
          roster: roster2,
          settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
        };
      }
      return {};
    };

    const abort = new AbortController();
    const loop = runBridge(hostAgent, () => {}, {
      signal: abort.signal,
      pause: () => Bun.sleep(20),
      idlePollEvery: 1,
      gatherMs: 0,
      gatherDeadlineMs: 100,
      vfs: hostEngine,
      vfsSyncTracker: syncTracker,
      createPeerConnection: createPc,
    });
    cleanups.push(async () => {
      abort.abort();
      await Promise.allSettled([loop]);
    });

    // Wait for bridge passes to run while channel is STILL 'connecting' (unreachable):
    // R2-M6: `peerId` MUST NOT be marked granted while delivery cannot succeed!
    await waitFor(() => primaryCh !== undefined, 5_000, 15);
    await Bun.sleep(100);
    expect(hostEngine.keyring.needsKeyGrant(peerId, 1, 1)).toBe(true);

    // Now open the WebRTC channel -> grant succeeds AND `markDeviceGranted` fires AND outbound `vfs-have` is sent!
    await openAsPeer({ pc: lastPc!, channel: primaryCh!, sent: () => sentFrames, roomId, peerId, peerSession: 's-peer', sign: signWith(peerSignKey) });
    await waitFor(() => !hostEngine.keyring.needsKeyGrant(peerId, 1, 1), 5_000, 15);
    await waitFor(() => sentFrames.some(raw => {
      try { return isVfsHavePacket(JSON.parse(raw), roomId); } catch { return false; }
    }), 5_000, 15);

    // R2-B1 + R2-B4: Reply to the solicited `vfs-have` with a 2-page cycle where Page 1 rejects a record and Page 2 has `more: false`:
    //   - Both pages enter `catchUpMode: true` (solicited!)
    //   - Because Page 1 rejected a record, Page 2 (`more: false`) MUST NOT mark `peerId` synced (`syncedFrontierHash` stays undefined)!
    rejectNextOps = true;
    primaryCh!.onMessage.fire(JSON.stringify({
      kind: 'vfs-ops',
      v: VFS_PROTOCOL_VERSION,
      roomId,
      deviceId: peerId,
      records: [],
      more: true,
      nextCursor: 'page-2',
    } satisfies VfsOpsPacket));
    await waitFor(() => acceptOpsCalls.length >= 1, 5_000, 15);
    expect(acceptOpsCalls[0]).toEqual({ catchUpMode: true, more: true });

    primaryCh!.onMessage.fire(JSON.stringify({
      kind: 'vfs-ops',
      v: VFS_PROTOCOL_VERSION,
      roomId,
      deviceId: peerId,
      records: [],
      more: false,
    } satisfies VfsOpsPacket));
    await waitFor(() => acceptOpsCalls.length >= 2, 5_000, 15);
    expect(acceptOpsCalls[1]).toEqual({ catchUpMode: true, more: false });
    expect(syncTracker.getPeerState(peerId)?.syncedFrontierHash).toBeUndefined();
    expect(syncTracker.getPeerState(peerId)?.nextRetryAt).toBeGreaterThan(0);

    // R2-B1: Now send an UNSOLICITED `vfs-ops` (no outbound `vfs-have` pending!) -> MUST pass `{ catchUpMode: false }` AND never stamp `syncedFrontierHash`!
    primaryCh!.onMessage.fire(JSON.stringify({
      kind: 'vfs-ops',
      v: VFS_PROTOCOL_VERSION,
      roomId,
      deviceId: peerId,
      records: [],
      more: false,
    } satisfies VfsOpsPacket));
    await waitFor(() => acceptOpsCalls.length >= 3, 5_000, 15);
    expect(acceptOpsCalls[2]).toEqual({ catchUpMode: false, more: false });
    expect(syncTracker.getPeerState(peerId)?.syncedFrontierHash).toBeUndefined();

    // R2-M4: Verify captured `vfsSignerLookup`:
    expect(capturedLookup).toBeDefined();
    // Forged `formerDevices` entry (mismatched sha256(publicKey) vs id) is REJECTED (returns undefined)!
    expect(capturedLookup!(forgedFormerId)).toBeUndefined();
    // Legitimate `formerDevices` entry with missing role defaults to least-privilege `'agent'` (NEVER `'human'`)!
    expect(capturedLookup!(legitFormerId)).toEqual({
      deviceId: legitFormerId,
      memberId: legitFormerMemberId,
      signPublicKey: legitFormerPub,
      role: 'agent',
      revoked: false,
      // Round 10: not listed; this hand-built roster's removal has no `cut` mark (one from before it).
      listed: false,
      cut: false,
    });
  }, 15_000);
});
