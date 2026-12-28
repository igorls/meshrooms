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

describe('Bridge Room VFS key rotation & recovery (H1/H4, handoff, round 11, 34-file burst)', () => {
  test('H1 & H4: bridge host persists revoked-rotation state across restart, newcomer bridge accepts pre-revocation docs via formerDevices cutoff, and 25-epoch grants split <= 18 KB', async () => {
    // Part A: Real loopback E2E for H1 (`formerDevices` lookup for revoked signer) + H4 (no duplicate epoch on restart).
    const stack = startLoopbackStack();
    const roomId = crypto.randomUUID();

    const hostHome = makeTempDir('mr-h1h4-host-');
    const hostAgent = new BrowserAgent(hostHome, stack.origin, roomId, {
      person: { identityFile: join(hostHome, 'person-id.json') },
    });
    const hostId = await hostAgent.ensureIdentity();
    const hostEnc = await hostAgent.encBinding();
    await hostAgent.command('create', { title: 'H1 H4 Room', name: 'Alice', label: 'Host', ...hostEnc });
    // Open floor so Bot1 can author a pre-revocation document directly.
    await hostAgent.command('settings', { floor: 'open' });
    writeFileSync(join(hostAgent.dir, 'room.json'), JSON.stringify({ origin: stack.origin, roomId, hostPin: hostId.id.slice(0, 32) }), { mode: 0o600 });

    // As for Bot2 below: the host's device keeps the link's secret, so its first roster lists the agent that proves it.
    const inv1 = await hostAgent.command('agent-invite', { name: 'Bot1', label: 'Bot1 Bridge' });
    const link1Key = newJoinKey();
    recordAgentLink(hostAgent.dir, { key: link1Key, workspace: true });
    const bot1Home = makeTempDir('mr-h1h4-bot1-');
    const bot1Agent = new BrowserAgent(bot1Home, stack.origin, roomId, { hostPin: hostId.id.slice(0, 32) });
    const bot1Id = await bot1Agent.ensureIdentity();
    const bot1Enc = await bot1Agent.encBinding();
    await bot1Agent.command('agent-redeem', { token: inv1.token, label: 'Bot1 Bridge', ...bot1Enc, proof: await joinProof(link1Key, roomId, bot1Id.publicKey) });

    const startRunner = (agent: BrowserAgent) => {
      const abort = new AbortController();
      const loop = runBridge(agent, () => {}, {
        vfsEnabled: true,
        signal: abort.signal,
        pause: () => Bun.sleep(30),
        gatherMs: 0,
        gatherDeadlineMs: 100,
        createPeerConnection: () => makeRelayOnlyStubPc(),
      });
      return async () => {
        abort.abort();
        await Promise.allSettled([loop]);
      };
    };

    let stopHost = startRunner(hostAgent);
    const stopBot1 = startRunner(bot1Agent);
    cleanups.push(async () => { await stopHost(); await stopBot1(); });

    await waitFor(async () => {
      try {
        const list = await vfsRpcCall<VfsListReplyData>(bot1Agent, { op: 'vfs-list' }, { timeoutMs: 2_000 });
        return list.activeEpoch >= 1;
      } catch {
        return false;
      }
    });

    // Bot1 authors a legitimate pre-revocation document and replicates it to Host.
    await vfsRpcCall<VfsWriteReplyData>(bot1Agent, {
      op: 'vfs-write',
      id: crypto.randomUUID(),
      nodeIdOrPath: 'bot1-pre-revoke.md',
      content: 'pre-revocation authored by bot1',
    });
    await waitFor(async () => {
      const list = await vfsRpcCall<VfsListReplyData>(hostAgent, { op: 'vfs-list' }, { timeoutMs: 2_000 });
      return list.docs.some(d => d.path === 'bot1-pre-revoke.md');
    });

    // Stop Bot1 and revoke Bot1 on coordinator -> Host automatically rotates to Epoch 2 with host-signed cutoff!
    await stopBot1();
    await hostAgent.command('remove', { deviceId: bot1Id.id });

    await waitFor(async () => {
      const list = await vfsRpcCall<VfsListReplyData>(hostAgent, { op: 'vfs-list' }, { timeoutMs: 2_000 });
      return list.activeEpoch === 2;
    });

    // H4: Restart Host runner on the SAME roomDir -> MUST NOT mint a duplicate Epoch 3 for already-rotated Bot1!
    await stopHost();
    stopHost = startRunner(hostAgent);

    await waitFor(async () => {
      try {
        const list = await vfsRpcCall<VfsListReplyData>(hostAgent, { op: 'vfs-list' }, { timeoutMs: 2_000 });
        return list.activeEpoch >= 2;
      } catch {
        return false;
      }
    });
    await Bun.sleep(250);
    const hostAfterRestart = await vfsRpcCall<VfsListReplyData>(hostAgent, { op: 'vfs-list' }, { timeoutMs: 2_000 });
    expect(hostAfterRestart.activeEpoch).toBe(2);

    // Host writes an Epoch 2 document after revocation.
    await vfsRpcCall<VfsWriteReplyData>(hostAgent, {
      op: 'vfs-write',
      id: crypto.randomUUID(),
      nodeIdOrPath: 'post-revoke-host.md',
      content: 'post-revocation epoch 2 doc',
    });

    // H1: Admit newcomer Bot2 AFTER Bot1's revocation -> Bot2's bridge runner must verify Bot1's
    // pre-revocation document via `formerDevices` within Host's signed cutoff AND decrypt Host's Epoch 2 doc!
    // The link made as the app's page makes it (server/local-api.ts): its secret kept by the host's device, and the
    // agent proving its key with it, so the host's roster lists the agent (no key the service names on its own).
    const inv2 = await hostAgent.command('agent-invite', { name: 'Bot2', label: 'Bot2 Bridge' });
    const linkKey = newJoinKey();
    recordAgentLink(hostAgent.dir, { key: linkKey, workspace: true });
    const bot2Home = makeTempDir('mr-h1h4-bot2-');
    const bot2Agent = new BrowserAgent(bot2Home, stack.origin, roomId, { hostPin: hostId.id.slice(0, 32) });
    const bot2Identity = await bot2Agent.ensureIdentity();
    const bot2Enc = await bot2Agent.encBinding();
    await bot2Agent.command('agent-redeem', { token: inv2.token, label: 'Bot2 Bridge', ...bot2Enc, proof: await joinProof(linkKey, roomId, bot2Identity.publicKey) });
    const stopBot2 = startRunner(bot2Agent);
    cleanups.push(stopBot2);

    await waitFor(async () => {
      try {
        const list = await vfsRpcCall<VfsListReplyData>(bot2Agent, { op: 'vfs-list' }, { timeoutMs: 2_000 });
        return list.activeEpoch === 2
          && list.docs.some(d => d.path === 'bot1-pre-revoke.md')
          && list.docs.some(d => d.path === 'post-revoke-host.md');
      } catch {
        return false;
      }
    }, 15_000, 40);

    const bot2Pre = await vfsRpcCall<VfsReadReplyData>(bot2Agent, { op: 'vfs-read', nodeIdOrPath: 'bot1-pre-revoke.md' });
    const bot2Post = await vfsRpcCall<VfsReadReplyData>(bot2Agent, { op: 'vfs-read', nodeIdOrPath: 'post-revoke-host.md' });
    expect(bot2Pre.content).toBe('pre-revocation authored by bot1');
    expect(bot2Post.content).toBe('post-revocation epoch 2 doc');

    // Part B: H4 multi-packet `createKeyGrantPackets` (`<= 18 KB` per packet) across 25+ epochs via `runBridge`!
    const roomId25 = crypto.randomUUID();
    const hMember = crypto.randomUUID();
    const nMember = crypto.randomUUID();
    const hHome25 = makeTempDir('mr-h4-25-');
    // The newcomer's deviceId sorts after the host's, so the host initiates the mock WebRTC PC.
    const { hostAgent: hAgent25, hostId: hId25, peerId: nId, peerSignPub: nSignPub, peerSignKey: nSignKey } = await hostBelowPeer(hHome25, 'http://127.0.0.1:1', roomId25);
    const hEnc25 = await hAgent25.encBinding();

    const nEncPair = await generateEncKeyPair(true);
    const nEncPub = await exportRawPublicKey(nEncPair.publicKey);
    const nEncSig = await signEncBinding(async v => {
      const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, nSignKey, utf8Bytes(JSON.stringify(v)));
      return Buffer.from(sig).toString('base64');
    }, { room: roomId25, deviceId: nId, enc: nEncPub, encVersion: 1 });
    const nCap = await signDeviceCapability(async v => {
      const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, nSignKey, utf8Bytes(JSON.stringify(v)));
      return Buffer.from(sig).toString('base64');
    }, { room: roomId25, deviceId: nId, enc: nEncPub, encVersion: 1, at: 1 });

    const hostStore25 = await new MemoryVfsStore().openRoom(roomId25);
    const hostEngine25 = await VfsRoomEngine.open({
      roomId: roomId25,
      selfMemberId: hMember,
      selfDeviceId: hId25.id,
      selfRole: 'human',
      selfEncPrivateKey: await hAgent25.encPrivateKey(),
      sign: v => hAgent25.sign(v),
      isHost: true,
      store: hostStore25,
    });
    cleanups.push(() => hostEngine25.close());

    let prevRosterHash = '';
    const mkRoster = async (version: number, includeNewcomer: boolean): Promise<SignedRoster> => {
      const body: RosterBody = {
        v: 1,
        room: roomId25,
        version,
        prev: prevRosterHash,
        at: Date.now(),
        host: hId25.id,
        devices: [
          { id: hId25.id, memberId: hMember, role: 'human', sign: hId25.publicKey, enc: hEnc25.enc, encVersion: hEnc25.encVersion, encSig: hEnc25.encSig, cap: hEnc25.cap },
          ...(includeNewcomer
            ? [{ id: nId, memberId: nMember, role: 'agent' as const, sign: nSignPub, enc: nEncPub, encVersion: 1, encSig: nEncSig, cap: nCap }]
            : []),
        ],
        removed: [],
      };
      const signed = await signRoster(body, v => hAgent25.sign(v));
      prevRosterHash = await hashRosterBody(body);
      return signed;
    };

    await hostEngine25.bootstrapEpoch1(await mkRoster(1, false));
    for (let ep = 2; ep <= 40; ep++) {
      await hostEngine25.rotateEpoch(await mkRoster(ep, false));
    }
    expect(hostEngine25.keyring.activeEpoch).toBe(40);
    const rosterWithNewcomer = await mkRoster(41, true);

    type Sub<T> = { handlers: ((v: T) => void)[]; subscribe(fn: (v: T) => void): void; fire(v: T): void };
    const sub = <T,>(): Sub<T> => ({ handlers: [], subscribe(fn) { this.handlers.push(fn); }, fire(v) { for (const fn of [...this.handlers]) fn(v); } });
    const sent25: string[] = [];
    let ch25: { readyState: string; stateChanged: Sub<string>; onMessage: Sub<string> } | undefined;
    let pc25: { localDescription?: { sdp: string } } | undefined;
    const createPc25 = () => {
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
            send(data: string) { if (label === PRIMARY_CHANNEL_LABEL) sent25.push(data); },
            close() { this.readyState = 'closed'; },
            stateChanged: sub<string>(),
            onMessage: sub<string>(),
            bufferedAmountLow: sub<void>(),
          };
          if (label === PRIMARY_CHANNEL_LABEL) ch25 = ch;
          return ch;
        },
        async createOffer() { return { type: 'offer', sdp: fakeSdp('h425', 'AA') }; },
        async createAnswer() { return { type: 'answer', sdp: fakeSdp('h425a', 'AA') }; },
        async setLocalDescription(d: { type: string; sdp: string }) { this.localDescription = d; },
        async setRemoteDescription(d: { type: string; sdp: string }) { this.remoteDescription = d; },
        setConfiguration() {},
        async close() { this.connectionState = 'closed'; },
      };
      pc25 = pc;
      return pc as unknown as RTCPeerConnection;
    };

    (hAgent25 as unknown as { command: (action: string) => Promise<unknown> }).command = async action => {
      if (action === 'status') {
        return {
          roomId: roomId25,
          memberId: hMember,
          ownerId: hMember,
          epoch: 'e1',
          members: [
            { id: hMember, name: 'Alice', role: 'human' },
            { id: nMember, name: 'NewBot', role: 'agent' },
          ],
          devices: [
            { id: hId25.id, memberId: hMember, publicKey: hId25.publicKey, label: 'Host', admittedAt: 1, session: 's-h' },
            { id: nId, memberId: nMember, publicKey: nSignPub, label: 'NewBot', admittedAt: 1, session: 's-n' },
          ],
          roster: rosterWithNewcomer,
          settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
        };
      }
      return {};
    };

    const abort25 = new AbortController();
    const loop25 = runBridge(hAgent25, () => {}, {
      signal: abort25.signal,
      pause: () => Bun.sleep(20),
      idlePollEvery: 1,
      gatherMs: 0,
      gatherDeadlineMs: 100,
      vfs: hostEngine25,
      createPeerConnection: createPc25,
    });
    cleanups.push(async () => {
      abort25.abort();
      await Promise.allSettled([loop25]);
    });

    await waitFor(() => ch25 !== undefined, 5_000, 15);
    await openAsPeer({ pc: pc25!, channel: ch25!, sent: () => sent25, roomId: roomId25, peerId: nId, peerSession: 's-n', sign: signWith(nSignKey) });
    // Trigger on-demand multi-packet grant via `vfs-have` (`latestEpoch: 0`) so we verify `serveVfsHave` too.
    ch25!.onMessage.fire(JSON.stringify({
      kind: 'vfs-have',
      v: VFS_PROTOCOL_VERSION,
      roomId: roomId25,
      deviceId: nId,
      frontierHash: '0'.repeat(64),
      heads: {},
      latestEpoch: 0,
    }));

    const collectGrants = () =>
      sent25.flatMap(raw => {
        try {
          const parsed = JSON.parse(raw);
          return isVfsKeyGrantPacket(parsed, roomId25) ? [{ raw, pkt: parsed as VfsKeyGrantPacket }] : [];
        } catch {
          return [];
        }
      });

    await waitFor(() => {
      const covered = new Set(collectGrants().flatMap(g => g.pkt.grant.body.entries.map(e => e.header.body.epoch)));
      return covered.size >= 40;
    }, 8_000, 20);

    const grants = collectGrants();
    expect(grants.length).toBeGreaterThanOrEqual(2);
    const coveredEpochs = new Set<number>();
    for (const { raw, pkt } of grants) {
      expect(utf8Bytes(raw).byteLength).toBeLessThanOrEqual(VFS_KEY_PACKET_MAX_BYTES);
      for (const e of pkt.grant.body.entries) coveredEpochs.add(e.header.body.epoch);
    }
    expect(coveredEpochs.size).toBe(40);
  }, 30_000);

  test('bridge host rotates the document key when an agent device is retired by a handoff (Replace agent), once', async () => {
    const stack = startLoopbackStack();
    const roomId = crypto.randomUUID();
    const hostHome = makeTempDir('mr-handoff-host-');
    const hostAgent = new BrowserAgent(hostHome, stack.origin, roomId, { person: { identityFile: join(hostHome, 'person-id.json') } });
    const hostId = await hostAgent.ensureIdentity();
    await hostAgent.command('create', { title: 'Handoff Room', name: 'Alice', label: 'Host', ...(await hostAgent.encBinding()) });
    writeFileSync(join(hostAgent.dir, 'room.json'), JSON.stringify({ origin: stack.origin, roomId, hostPin: hostId.id.slice(0, 32) }), { mode: 0o600 });
    // The host's device keeps the link's secret, so its roster lists the agent that proves it: a device the host trusts,
    // whose retirement is a removal (one it never trusted would change nothing).
    const inv = await hostAgent.command('agent-invite', { name: 'Bot1', label: 'Bot1 Bridge' });
    const linkKey = newJoinKey();
    recordAgentLink(hostAgent.dir, { key: linkKey });
    const oldBot = new BrowserAgent(makeTempDir('mr-handoff-old-'), stack.origin, roomId, { hostPin: hostId.id.slice(0, 32) });
    const oldId = await oldBot.ensureIdentity();
    await oldBot.command('agent-redeem', { token: inv.token, label: 'Bot1 Bridge', ...(await oldBot.encBinding()), proof: await joinProof(linkKey, roomId, oldId.publicKey) });
    const seatId = (await oldBot.command('status', { session: crypto.randomUUID() }) as RoomStatus).memberId!;

    const startRunner = (agent: BrowserAgent) => {
      const abort = new AbortController();
      const loop = runBridge(agent, () => {}, {
        vfsEnabled: true, signal: abort.signal, pause: () => Bun.sleep(30), gatherMs: 0, gatherDeadlineMs: 100,
        createPeerConnection: () => makeRelayOnlyStubPc(),
      });
      return async () => { abort.abort(); await Promise.allSettled([loop]); };
    };
    const epoch = async () => {
      try { return (await vfsRpcCall<VfsListReplyData>(hostAgent, { op: 'vfs-list' }, { timeoutMs: 2_000 })).activeEpoch; } catch { return 0; }
    };
    let stopHost = startRunner(hostAgent);
    cleanups.push(async () => { await stopHost(); });
    await waitFor(async () => (await epoch()) >= 1);
    expect(await epoch()).toBe(1);

    // The operator (the host here) replaces the agent: its old device is retired, not revoked.
    const link = await hostAgent.command('agent-invite', { replaceMemberId: seatId }) as { token: string };
    const newBot = new BrowserAgent(makeTempDir('mr-handoff-new-'), stack.origin, roomId, { hostPin: hostId.id.slice(0, 32) });
    await newBot.ensureIdentity();
    await newBot.command('agent-redeem', { token: link.token, label: 'Bot1 New Bridge', ...(await newBot.encBinding()) });
    await waitFor(async () => (await epoch()) === 2);

    // Restarted, the host does not rotate again for the same device.
    await stopHost();
    stopHost = startRunner(hostAgent);
    await waitFor(async () => (await epoch()) >= 2);
    await Bun.sleep(250);
    expect(await epoch()).toBe(2);
    const former = (await hostAgent.command('status', { session: crypto.randomUUID() }) as RoomStatus).formerDevices!.find(d => d.id === oldId.id)!;
    expect(former.revoked).toBeUndefined();
  }, 30_000);

  test('round 11: the first roster naming a former device turns the key once (no turn recorded for that removal); the listed peer gets the new epoch once its channel opens, and nothing is wrapped or granted for the former device', async () => {
    const roomId = crypto.randomUUID();
    const hostMemberId = crypto.randomUUID();
    const peerMemberId = crypto.randomUUID();
    const hostHome = makeTempDir('mr-r11-former-');
    const { hostAgent, hostId, peerId, peerSignPub, peerSignKey } = await hostBelowPeer(hostHome, 'http://127.0.0.1:1', roomId);
    const hostEnc = await hostAgent.encBinding();
    const peerEncPair = await generateEncKeyPair(true);
    const peerEncPub = await exportRawPublicKey(peerEncPair.publicKey);
    const peerEncSig = await signEncBinding(signWith(peerSignKey), { room: roomId, deviceId: peerId, enc: peerEncPub, encVersion: 1 });
    const formerPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
    const formerRaw = new Uint8Array(await crypto.subtle.exportKey('raw', formerPair.publicKey));
    const formerPub = Buffer.from(formerRaw).toString('base64');
    const formerId = createHash('sha256').update(formerRaw).digest('hex');
    const formerMemberId = crypto.randomUUID();

    const hostStore = await new MemoryVfsStore().openRoom(roomId);
    const hostEngine = await VfsRoomEngine.open({
      roomId, selfMemberId: hostMemberId, selfDeviceId: hostId.id, selfRole: 'human',
      selfEncPrivateKey: await hostAgent.encPrivateKey(), sign: v => hostAgent.sign(v), isHost: true, store: hostStore,
    });
    cleanups.push(() => hostEngine.close());
    const hostCap = await signDeviceCapability(v => hostAgent.sign(v), { room: roomId, deviceId: hostId.id, enc: hostEnc.enc, encVersion: hostEnc.encVersion, at: Date.now() });
    const peerCap = await signDeviceCapability(signWith(peerSignKey), { room: roomId, deviceId: peerId, enc: peerEncPub, encVersion: 1, at: Date.now() });
    const hostEntry = { id: hostId.id, memberId: hostMemberId, role: 'human' as const, sign: hostId.publicKey, enc: hostEnc.enc, encVersion: hostEnc.encVersion, encSig: hostEnc.encSig, cap: hostCap };
    const r1Body: RosterBody = { v: 1, room: roomId, version: 1, prev: '', at: Date.now(), host: hostId.id, devices: [hostEntry], removed: [] };
    await hostEngine.bootstrapEpoch1(await signRoster(r1Body, v => hostAgent.sign(v)));
    // No mark for the former device: the host's first roster naming it is the upgrade case (no time recorded for it).
    const r2Body: RosterBody = {
      v: 1, room: roomId, version: 2, prev: await hashRosterBody(r1Body), at: Date.now(), host: hostId.id,
      devices: [hostEntry, { id: peerId, memberId: peerMemberId, role: 'agent', sign: peerSignPub, enc: peerEncPub, encVersion: 1, encSig: peerEncSig, cap: peerCap }],
      removed: [{ id: formerId, at: Date.now(), revoked: false, memberId: formerMemberId }],
    };
    const roster2 = await signRoster(r2Body, v => hostAgent.sign(v));

    type Sub<T> = { handlers: ((v: T) => void)[]; subscribe(fn: (v: T) => void): void; fire(v: T): void };
    const sub = <T,>(): Sub<T> => ({ handlers: [], subscribe(fn) { this.handlers.push(fn); }, fire(v) { for (const fn of [...this.handlers]) fn(v); } });
    const sentFrames: string[] = [];
    let primaryCh: { readyState: string; stateChanged: Sub<string>; onMessage: Sub<string> } | undefined;
    let lastPc: { localDescription?: { sdp: string } } | undefined;
    const createPc = () => {
      const pc = {
        connectionState: 'connected', iceConnectionState: 'connected', signalingState: 'stable',
        localDescription: undefined as { type: string; sdp: string } | undefined, remoteDescription: undefined as { type: string; sdp: string } | undefined,
        onDataChannel: sub(), connectionStateChange: sub(), iceConnectionStateChange: sub(),
        onIceCandidate: { subscribe() { return { unSubscribe() {} }; } },
        createDataChannel(label: string) {
          const ch = {
            label, readyState: 'connecting', bufferedAmount: 0, bufferedAmountLowThreshold: 0,
            send(data: string) { if (label === PRIMARY_CHANNEL_LABEL) sentFrames.push(data); },
            close() { this.readyState = 'closed'; },
            stateChanged: sub<string>(), onMessage: sub<string>(), bufferedAmountLow: sub<void>(),
          };
          if (label === PRIMARY_CHANNEL_LABEL) primaryCh = ch;
          return ch;
        },
        async createOffer() { return { type: 'offer', sdp: fakeSdp('r11former', 'AA') }; },
        async createAnswer() { return { type: 'answer', sdp: fakeSdp('r11formera', 'AA') }; },
        async setLocalDescription(d: { type: string; sdp: string }) { this.localDescription = d; },
        async setRemoteDescription(d: { type: string; sdp: string }) { this.remoteDescription = d; },
        setConfiguration() {}, async close() { this.connectionState = 'closed'; },
      };
      lastPc = pc;
      return pc as unknown as RTCPeerConnection;
    };
    (hostAgent as unknown as { command: (action: string) => Promise<unknown> }).command = async action => action === 'status' ? {
      roomId, memberId: hostMemberId, ownerId: hostMemberId, epoch: 'e1',
      members: [{ id: hostMemberId, name: 'Alice', role: 'human' }, { id: peerMemberId, name: 'Bot', role: 'agent' }],
      devices: [
        { id: hostId.id, memberId: hostMemberId, publicKey: hostId.publicKey, label: 'Host', admittedAt: 1, session: 's-host' },
        { id: peerId, memberId: peerMemberId, publicKey: peerSignPub, label: 'Bot', admittedAt: 1, session: 's-peer' },
      ],
      formerDevices: [{ id: formerId, memberId: formerMemberId, publicKey: formerPub }],
      roster: roster2,
      settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
    } : {};
    // Every turn of the key the bridge makes, with what it wrapped for whom.
    const turns: { packets: unknown[] }[] = [];
    const rotate = hostEngine.rotateEpoch.bind(hostEngine);
    hostEngine.rotateEpoch = async (...args: Parameters<typeof rotate>) => {
      const rot = await rotate(...args);
      turns.push({ packets: [...rot.packets] });
      return rot;
    };
    const abort = new AbortController();
    const logs: string[] = [];
    const loop = runBridge(hostAgent, line => logs.push(line), {
      signal: abort.signal, pause: () => Bun.sleep(20), idlePollEvery: 1, gatherMs: 0, gatherDeadlineMs: 100,
      vfs: hostEngine, vfsSyncTracker: new VfsSyncTracker(), createPeerConnection: createPc,
    });
    cleanups.push(async () => { abort.abort(); await Promise.allSettled([loop]); });

    // The upgrade turn: once, to epoch 2, recorded for that removal (id and time); the peer the roster lists gets a wrap
    // of epoch 2 in the turn itself, the former device none.
    await waitFor(() => turns.length > 0, 5_000, 15, () => logs.join(String.fromCharCode(10)));
    expect(hostEngine.keyring.activeEpoch).toBe(2);
    expect(hostEngine.keyring.hasTurnedForRemoval(formerId, r2Body.removed[0]!.at)).toBe(true);
    const wrapsIn = (packets: unknown[]) => packets.flatMap(f => (f as { kind?: string }).kind === 'vfs-key-wrap'
      ? [(f as { chunk: { body: { epoch: number; wraps: Record<string, string> } } }).chunk.body] : []);
    expect(turns.length).toBe(1);
    const turnWraps = wrapsIn(turns[0]!.packets);
    expect(turnWraps.every(w => w.epoch === 2)).toBe(true);
    expect(turnWraps.some(w => w.wraps[peerId])).toBe(true);
    expect(turnWraps.some(w => w.wraps[formerId])).toBe(false);
    expect(hostEngine.keyring.needsKeyGrant(peerId, 1, 2)).toBe(false);

    // The channel opens: nothing sent on it wraps or grants a key to the former device, and no second turn follows.
    await waitFor(() => primaryCh !== undefined, 5_000, 15);
    await openAsPeer({ pc: lastPc!, channel: primaryCh!, sent: () => sentFrames, roomId, peerId, peerSession: 's-peer', sign: signWith(peerSignKey) });
    const frames = () => sentFrames.flatMap(raw => { try { return [JSON.parse(raw) as { kind?: string }]; } catch { return []; } });
    await waitFor(() => frames().some(f => isVfsHavePacket(f, roomId)), 5_000, 15);
    await Bun.sleep(300);
    const keyFramesFor = (id: string) => frames().filter(f =>
      (isVfsKeyGrantPacket(f, roomId) && f.grant.body.recipientDeviceId === id) || wrapsIn([f]).some(w => w.wraps[id]));
    expect(keyFramesFor(formerId)).toEqual([]);
    expect(hostEngine.keyring.needsKeyGrant(formerId, 1, 2)).toBe(true);
    expect(hostEngine.keyring.activeEpoch).toBe(2);
    expect(turns.length).toBe(1);
  }, 20_000);

  test('real-world repro: non-host bridge agent recovers from activeEpoch: 0 via human grant (historyForNewcomers: false) and converges after 34-file burst quota drop', async () => {
    const roomId = crypto.randomUUID();
    const hostHumanMemberId = crypto.randomUUID();
    const hostAgentMemberId = crypto.randomUUID();
    const guestHumanMemberId = crypto.randomUUID();
    const guestAgentMemberId = crypto.randomUUID();

    // Connect GuestAgent directly to BOTH GuestHuman (admitted human holding Epoch 1 via grant) AND HostAgent (agent with 34 docs).
    const hostHumanDir = makeTempDir('mr-repro-host-');
    const hostAgentDir = makeTempDir('mr-repro-host-agent-');
    const guestHumanDir = makeTempDir('mr-repro-guest-human-');
    const guestAgentDir = makeTempDir('mr-repro-guest-agent-');

    const hostHuman = new BrowserAgent(hostHumanDir, 'http://127.0.0.1:1', roomId, { person: { identityFile: join(hostHumanDir, 'identity.json') } });
    const hostAgent = new BrowserAgent(hostAgentDir, 'http://127.0.0.1:1', roomId);
    const guestHuman = new BrowserAgent(guestHumanDir, 'http://127.0.0.1:1', roomId, { person: { identityFile: join(guestHumanDir, 'identity.json') } });
    const guestAgent = new BrowserAgent(guestAgentDir, 'http://127.0.0.1:1', roomId);

    const hostHumanId = await hostHuman.ensureIdentity();
    const hostAgentId = await hostAgent.ensureIdentity();
    const guestHumanId = await guestHuman.ensureIdentity();
    const guestAgentId = await guestAgent.ensureIdentity();

    const encBinding = async (a: BrowserAgent) => a.encBinding();
    const hostHumanEnc = await encBinding(hostHuman);
    const hostAgentEnc = await encBinding(hostAgent);
    const guestHumanEnc = await encBinding(guestHuman);
    const guestAgentEnc = await encBinding(guestAgent);

    const r1Body: RosterBody = {
      v: 1,
      room: roomId,
      version: 1,
      prev: '',
      at: 100_000,
      host: hostHumanId.id,
      devices: [
        { id: hostHumanId.id, memberId: hostHumanMemberId, role: 'human', sign: hostHumanId.publicKey, enc: hostHumanEnc.enc, encVersion: hostHumanEnc.encVersion, encSig: hostHumanEnc.encSig, cap: hostHumanEnc.cap },
        { id: hostAgentId.id, memberId: hostAgentMemberId, role: 'agent', sign: hostAgentId.publicKey, enc: hostAgentEnc.enc, encVersion: hostAgentEnc.encVersion, encSig: hostAgentEnc.encSig, cap: hostAgentEnc.cap },
      ],
      removed: [],
    };
    const roster1 = await signRoster(r1Body, v => hostHuman.sign(v));

    const r2Body: RosterBody = {
      v: 1,
      room: roomId,
      version: 2,
      prev: await hashRosterBody(r1Body),
      at: 100_100,
      host: hostHumanId.id,
      devices: [
        { id: hostHumanId.id, memberId: hostHumanMemberId, role: 'human', sign: hostHumanId.publicKey, enc: hostHumanEnc.enc, encVersion: hostHumanEnc.encVersion, encSig: hostHumanEnc.encSig, cap: hostHumanEnc.cap },
        { id: hostAgentId.id, memberId: hostAgentMemberId, role: 'agent', sign: hostAgentId.publicKey, enc: hostAgentEnc.enc, encVersion: hostAgentEnc.encVersion, encSig: hostAgentEnc.encSig, cap: hostAgentEnc.cap },
        { id: guestHumanId.id, memberId: guestHumanMemberId, role: 'human', sign: guestHumanId.publicKey, enc: guestHumanEnc.enc, encVersion: guestHumanEnc.encVersion, encSig: guestHumanEnc.encSig, cap: guestHumanEnc.cap },
        { id: guestAgentId.id, memberId: guestAgentMemberId, role: 'agent', sign: guestAgentId.publicKey, enc: guestAgentEnc.enc, encVersion: guestAgentEnc.encVersion, encSig: guestAgentEnc.encSig, cap: guestAgentEnc.cap },
      ],
      removed: [],
    };
    const roster2 = await signRoster(r2Body, v => hostHuman.sign(v));

    // Open VFS engines: HostHuman bootstraps Epoch 1, HostAgent gets broadcast Epoch 1, GuestHuman gets delegated grant, GuestAgent starts at Epoch 0!
    const hostHumanEngine = await VfsRoomEngine.open({
      roomId,
      selfMemberId: hostHumanMemberId,
      selfDeviceId: hostHumanId.id,
      selfRole: 'human',
      selfEncPrivateKey: await hostHuman.encPrivateKey(),
      sign: v => hostHuman.sign(v),
      isHost: true,
      store: await new MemoryVfsStore().openRoom(roomId),
    });
    const hostAgentEngine = await VfsRoomEngine.open({
      roomId,
      selfMemberId: hostAgentMemberId,
      selfDeviceId: hostAgentId.id,
      selfRole: 'agent',
      selfEncPrivateKey: await hostAgent.encPrivateKey(),
      sign: v => hostAgent.sign(v),
      isHost: false,
      pinnedHost: hostHumanId.id,
      store: await new MemoryVfsStore().openRoom(roomId),
    });
    const guestHumanEngine = await VfsRoomEngine.open({
      roomId,
      selfMemberId: guestHumanMemberId,
      selfDeviceId: guestHumanId.id,
      selfRole: 'human',
      selfEncPrivateKey: await guestHuman.encPrivateKey(),
      sign: v => guestHuman.sign(v),
      isHost: false,
      pinnedHost: hostHumanId.id,
      store: await new MemoryVfsStore().openRoom(roomId),
    });
    const guestAgentEngine = await VfsRoomEngine.open({
      roomId,
      selfMemberId: guestAgentMemberId,
      selfDeviceId: guestAgentId.id,
      selfRole: 'agent',
      selfEncPrivateKey: await guestAgent.encPrivateKey(),
      sign: v => guestAgent.sign(v),
      isHost: false,
      pinnedHost: hostHumanId.id,
      store: await new MemoryVfsStore().openRoom(roomId),
    });
    cleanups.push(
      () => hostHumanEngine.close(),
      () => hostAgentEngine.close(),
      () => guestHumanEngine.close(),
      () => guestAgentEngine.close(),
    );

    const ep1 = await hostHumanEngine.bootstrapEpoch1(roster1);
    for (const pkt of ep1.packets) {
      if (pkt.kind === 'vfs-key-epoch') await hostAgentEngine.acceptKeyEpoch(pkt, { roster: roster1 });
      if (pkt.kind === 'vfs-key-wrap') await hostAgentEngine.acceptKeyWrap(pkt, { roster: roster1 });
    }
    // GuestHuman receives Epoch 1 via grant (zero epochBundles!), AND simulate GuestHuman's initial proactive grant to GuestAgent already marked sent/lost.
    const guestHumanEntry = roster2.body.devices.find(d => d.id === guestHumanId.id)!;
    for (const g of await hostHumanEngine.createKeyGrantPackets(guestHumanEntry, roster2)) {
      await guestHumanEngine.acceptKeyGrant(g, { roster: roster2 });
    }
    await guestHumanEngine.confirmKeyGrantSent(guestAgentId.id, 1, 1);
    expect(guestHumanEngine.keyring.activeEpoch).toBe(1);
    expect(guestHumanEngine.keyring.needsKeyGrant(guestAgentId.id, 1, 1)).toBe(false);
    expect(guestAgentEngine.keyring.activeEpoch).toBe(0);
    expect(guestAgentEngine.epochState).toBe('waiting-for-host');

    // HostAgent creates 34 files (= 102 vfs-record packets > VFS_QUOTA_BURST = 30).
    const burstRecords: string[] = [];
    for (let i = 0; i < 34; i++) {
      const created = await hostAgentEngine.createDoc({
        path: `repo/file-${String(i).padStart(2, '0')}.ts`,
        content: `export const n = ${i}; // ${'a'.repeat(180)}\n`,
        requestId: crypto.randomUUID(),
      });
      for (const pkt of created.outbound) burstRecords.push(JSON.stringify(pkt));
    }
    expect(burstRecords.length).toBe(102);

    // Build an in-memory bidirectional DataChannel mesh between GuestAgent, GuestHuman, and HostAgent!
    type Sub<T> = { handlers: ((v: T) => void)[]; subscribe(fn: (v: T) => void): void; fire(v: T): void };
    const sub = <T,>(): Sub<T> => ({ handlers: [], subscribe(fn) { this.handlers.push(fn); }, fire(v) { for (const fn of [...this.handlers]) fn(v); } });
    type FakeCh = {
      label: string;
      readyState: string;
      bufferedAmount: number;
      bufferedAmountLowThreshold: number;
      send(data: string): void;
      close(): void;
      stateChanged: Sub<string>;
      onMessage: Sub<string>;
      bufferedAmountLow: Sub<void>;
      peer?: FakeCh;
    };
    const mkPair = (label: string): [FakeCh, FakeCh] => {
      // Both ends open once the offerer has the answer, as a real connection's do, so neither end's first packets are lost.
      const mk = (): FakeCh => {
        const ch: FakeCh = {
          label,
          readyState: 'connecting',
          bufferedAmount: 0,
          bufferedAmountLowThreshold: 0,
          send(data: string) {
            queueMicrotask(() => {
              if (ch.peer && ch.peer.readyState === 'open') ch.peer.onMessage.fire(data);
            });
          },
          close() { this.readyState = 'closed'; },
          stateChanged: sub<string>(),
          onMessage: sub<string>(),
          bufferedAmountLow: sub<void>(),
        };
        return ch;
      };
      const a = mk(), b = mk();
      a.peer = b; b.peer = a;
      return [a, b];
    };

    const pairs = new Map<string, [FakeCh, FakeCh]>();
    const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
    const getOrCreatePair = (a: string, b: string) => {
      const k = pairKey(a, b);
      let p = pairs.get(k);
      if (!p) { p = mkPair(PRIMARY_CHANNEL_LABEL); pairs.set(k, p); }
      return a < b ? p[0] : p[1];
    };

    // Route signals in memory between the 3 runners: GuestHuman, HostAgent, GuestAgent (HostHuman is offline!).
    const activeSessions = new Map<string, string>([
      [guestHumanId.id, 's-guest-human'],
      [hostAgentId.id, 's-host-agent'],
      [guestAgentId.id, 's-guest-agent'],
    ]);
    let sigSeq = 0;
    const inbox = new Map<string, Array<{ seq: number; from: string; session: string; description: { type: string; sdp: string } }>>();
    const postSignal = (from: string, to: string, description: { type: string; sdp: string }) => {
      const list = inbox.get(to) ?? [];
      list.push({ seq: ++sigSeq, from, session: activeSessions.get(from)!, description });
      inbox.set(to, list);
    };

    const makePcFactory = (selfId: string) => () => {
      const fingerprintLine = `a=fingerprint:sha-256 ${fakeFingerprint(selfId.slice(0, 2).toUpperCase())}\r\n`;
      let createdPrimary: FakeCh | undefined;
      const pc = {
        connectionState: 'connected',
        iceConnectionState: 'connected',
        signalingState: 'stable',
        localDescription: undefined as { type: string; sdp: string } | undefined,
        remoteDescription: undefined as { type: string; sdp: string } | undefined,
        onDataChannel: sub<FakeCh>(),
        connectionStateChange: sub<void>(),
        iceConnectionStateChange: sub<void>(),
        onIceCandidate: { subscribe() { return { unSubscribe() {} }; } },
        createDataChannel(label: string) {
          const ch: FakeCh = {
            label,
            readyState: 'connecting',
            bufferedAmount: 0,
            bufferedAmountLowThreshold: 0,
            send(data: string) { ch.peer?.onMessage.fire(data); },
            close() { this.readyState = 'closed'; },
            stateChanged: sub<string>(),
            onMessage: sub<string>(),
            bufferedAmountLow: sub<void>(),
          };
          if (label === PRIMARY_CHANNEL_LABEL) createdPrimary = ch;
          return ch;
        },
        async createOffer() { return { type: 'offer', sdp: `v=0\r\na=ice-ufrag:u${selfId.slice(0, 6)}\r\n${fingerprintLine}` }; },
        async createAnswer() { return { type: 'answer', sdp: `v=0\r\na=ice-ufrag:a${selfId.slice(0, 6)}\r\n${fingerprintLine}` }; },
        async setLocalDescription(d: { type: string; sdp: string }) {
          this.localDescription = d;
          this.signalingState = d.type === 'offer' ? 'have-local-offer' : 'stable';
        },
        async setRemoteDescription(d: { type: string; sdp: string }) {
          this.remoteDescription = d;
          this.signalingState = d.type === 'offer' ? 'have-remote-offer' : 'stable';
          const match = /a=ice-ufrag:[ua]([0-9a-f]{6})/.exec(d.sdp);
          if (!match) return;
          const remoteId = [guestHumanId.id, hostAgentId.id, guestAgentId.id].find(id => id.startsWith(match[1]!));
          if (!remoteId) return;
          const myEnd = getOrCreatePair(selfId, remoteId);
          if (d.type === 'offer') {
            pc.onDataChannel.fire(myEnd);
          } else if (createdPrimary) {
            const remoteEnd = myEnd.peer!;
            createdPrimary.peer = remoteEnd;
            remoteEnd.peer = createdPrimary;
            createdPrimary.send = (data: string) => {
              queueMicrotask(() => {
                if (remoteEnd.readyState === 'open') remoteEnd.onMessage.fire(data);
              });
            };
            createdPrimary.readyState = 'open';
            remoteEnd.readyState = 'open';
            createdPrimary.stateChanged.fire('open');
            remoteEnd.stateChanged.fire('open');
          }
        },
        setConfiguration() {},
        async close() { this.connectionState = 'closed'; },
      };
      return pc as unknown as RTCPeerConnection;
    };

    const wireAgentCommands = (a: BrowserAgent, selfId: string, selfMemberId: string) => {
      (a as unknown as { command: (action: string, body?: Record<string, unknown>) => Promise<unknown> }).command = async (action, body) => {
        if (action === 'status') {
          // The room service lists each runner with the session it reports, which its hello names.
          if (typeof body?.session === 'string') activeSessions.set(selfId, body.session);
          const signals = inbox.get(selfId) ?? [];
          inbox.set(selfId, []);
          return {
            roomId,
            memberId: selfMemberId,
            ownerId: hostHumanMemberId,
            epoch: 'e1',
            members: [
              { id: hostHumanMemberId, name: 'HostHuman', role: 'human' },
              { id: hostAgentMemberId, name: 'HostAgent', role: 'agent' },
              { id: guestHumanMemberId, name: 'GuestHuman', role: 'human' },
              { id: guestAgentMemberId, name: 'GuestAgent', role: 'agent' },
            ],
            devices: [
              { id: hostHumanId.id, memberId: hostHumanMemberId, publicKey: hostHumanId.publicKey, label: 'HostHuman', admittedAt: 1 },
              { id: hostAgentId.id, memberId: hostAgentMemberId, publicKey: hostAgentId.publicKey, label: 'HostAgent', admittedAt: 1, session: activeSessions.get(hostAgentId.id) },
              { id: guestHumanId.id, memberId: guestHumanMemberId, publicKey: guestHumanId.publicKey, label: 'GuestHuman', admittedAt: 2, session: activeSessions.get(guestHumanId.id) },
              { id: guestAgentId.id, memberId: guestAgentMemberId, publicKey: guestAgentId.publicKey, label: 'GuestAgent', admittedAt: 2, session: activeSessions.get(guestAgentId.id) },
            ],
            roster: roster2,
            signals,
            settings: { floor: 'people-and-agents', agentAssignmentsWake: true, historyForNewcomers: false, guestAgentApproval: false },
          };
        }
        if (action === 'signal' && body && typeof body.to === 'string' && body.description) {
          postSignal(selfId, body.to, body.description as { type: string; sdp: string });
          return {};
        }
        return {};
      };
    };

    wireAgentCommands(guestHuman, guestHumanId.id, guestHumanMemberId);
    wireAgentCommands(hostAgent, hostAgentId.id, hostAgentMemberId);
    wireAgentCommands(guestAgent, guestAgentId.id, guestAgentMemberId);

    let clock = 200_000;
    const guestHumanLogs: string[] = [];
    const hostAgentLogs: string[] = [];
    const guestAgentLogs: string[] = [];
    const abort = new AbortController();
    const guestHumanLoop = runBridge(guestHuman, msg => { guestHumanLogs.push(msg); }, {
      signal: abort.signal,
      pause: () => Bun.sleep(15),
      idlePollEvery: 1,
      gatherMs: 0,
      gatherDeadlineMs: 100,
      now: () => clock,
      vfs: guestHumanEngine,
      createPeerConnection: makePcFactory(guestHumanId.id),
    });
    const hostAgentLoop = runBridge(hostAgent, msg => { hostAgentLogs.push(msg); }, {
      signal: abort.signal,
      pause: () => Bun.sleep(15),
      idlePollEvery: 1,
      gatherMs: 0,
      gatherDeadlineMs: 100,
      now: () => clock,
      vfs: hostAgentEngine,
      createPeerConnection: makePcFactory(hostAgentId.id),
    });
    const guestAgentLoop = runBridge(guestAgent, msg => { guestAgentLogs.push(msg); }, {
      signal: abort.signal,
      pause: () => Bun.sleep(15),
      idlePollEvery: 1,
      gatherMs: 0,
      gatherDeadlineMs: 100,
      now: () => clock,
      vfs: guestAgentEngine,
      createPeerConnection: makePcFactory(guestAgentId.id),
    });
    cleanups.push(async () => {
      abort.abort();
      await Promise.allSettled([guestHumanLoop, hostAgentLoop, guestAgentLoop]);
    });

    // Wait for BOTH sides of BOTH WebRTC channels (GuestAgent <-> HostAgent & GuestAgent <-> GuestHuman) to open.
    await waitFor(
      () => guestAgentLogs.some(l => l.includes(`channel open to ${hostAgentId.id.slice(0, 8)}`))
        && guestAgentLogs.some(l => l.includes(`channel open to ${guestHumanId.id.slice(0, 8)}`))
        && hostAgentLogs.some(l => l.includes(`channel open to ${guestAgentId.id.slice(0, 8)}`))
        && guestHumanLogs.some(l => l.includes(`channel open to ${guestAgentId.id.slice(0, 8)}`)),
      10_000,
      20,
      () => `guestAgentLogs=${JSON.stringify(guestAgentLogs)} guestHumanLogs=${JSON.stringify(guestHumanLogs)} hostAgentLogs=${JSON.stringify(hostAgentLogs)}`,
    );

    // Hold virtual clock FROZEN while blasting all 102 vfs-record packets (34 files) from HostAgent to GuestAgent
    // so zero receive-quota tokens refill mid-burst under CPU load -> deterministic drop on packet #31.
    const guestAgentEndFromHostAgent = getOrCreatePair(guestAgentId.id, hostAgentId.id);
    const liveGuestAgentCh = guestAgentEndFromHostAgent.peer?.peer ?? guestAgentEndFromHostAgent;
    for (const raw of burstRecords) {
      liveGuestAgentCh.onMessage.fire(raw);
    }
    await waitFor(
      () => guestAgentLogs.some(l => l.includes('over receive quota: dropping vfs packets')),
      10_000,
      15,
      () => `guestAgentLogs=${JSON.stringify(guestAgentLogs)}`,
    );

    // Now advance virtual clock across quota quiet/backoff windows and verify GuestAgent:
    // 1. Receives Epoch 1 from GuestHuman via on-demand vfs-key-grant (even with HostHuman offline!)
    // 2. Automatically catches up ALL 34 files via QuotaDrops -> requestSync -> vfs-have -> vfs-ops!
    const expectedFrontier = await hostAgentEngine.getFrontierHash();
    await waitFor(async () => {
      clock += QUOTA_QUIET_MS + 1_000;
      return guestAgentEngine.keyring.activeEpoch === 1
        && guestAgentEngine.epochState === 'ready'
        && (await guestAgentEngine.getFrontierHash()) === expectedFrontier;
    }, 15_000, 40, () => `epoch=${guestAgentEngine.keyring.activeEpoch} state=${guestAgentEngine.epochState} docs=${guestAgentEngine.listDocs().length} logs=${JSON.stringify(guestAgentLogs)}`);

    expect(guestAgentLogs.some(l => l.includes('over receive quota: dropping vfs packets'))).toBe(true);
    expect(guestAgentEngine.keyring.activeEpoch).toBe(1);
    expect(guestAgentEngine.epochState).toBe('ready');
    expect(guestAgentEngine.listDocs()).toHaveLength(34);
    expect(guestAgentEngine.readDoc('repo/file-33.ts').text).toContain('export const n = 33;');
  }, 30_000);
});
