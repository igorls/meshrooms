import { afterEach, describe, expect, test as bunTest } from 'bun:test';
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

const tempDirs: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

function makeTempDir(prefix = 'mr-bridge-vfs-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * The tests here drive real runners, so a test's body must be over before teardown stops them. Past its timeout bun
 * reports the test and runs afterEach, but the body runs on: the runners were stopped under it, and its next VFS request
 * failed with runner-stopped after the test, as an unhandled error between tests (its runWakeCli could also set this
 * process's wake env under the next test, or under its own retry). So afterEach first ends the body (waitFor and
 * runWakeCli stop once `ending` is set) and waits for it, and a failure that lands after bun gave up on the test is never
 * handed back to bun, whose timeout reports that test.
 */
let ending = false;
let running: Promise<unknown> | undefined;
const test = (name: string, fn: () => Promise<void>, timeoutMs?: number) => bunTest(name, async () => {
  const started = performance.now();
  const run = fn().then(() => undefined, (error: unknown) => ({ error }));
  running = run;
  const failed = await run;
  if (!failed || ending) return;
  // Within its time a failure is the test's own. In its last second bun may be giving up on it at the same moment, so it
  // waits for bun's timeout instead: settling now would pass a failed test, and rejecting could land after bun gave up.
  if (timeoutMs === undefined || performance.now() - started < timeoutMs - 1_000) throw failed.error;
  await new Promise(() => {});
}, timeoutMs);

afterEach(async () => {
  ending = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { await Promise.race([running, new Promise(resolve => { timer = setTimeout(resolve, 15_000); })]); }
  finally { clearTimeout(timer); ending = false; running = undefined; }
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn(); } catch { /* Best effort cleanup. */ }
  }
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Best effort cleanup. */ }
  }
});

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 12_000, stepMs = 30, debug?: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (ending) throw new Error('The test ended while this wait was pending.');
    if (await predicate()) return;
    await Bun.sleep(stepMs);
  }
  const extra = debug ? `\n${debug()}` : '';
  throw new Error(`waitFor timed out after ${timeoutMs} ms${extra}`);
}

/**
 * Minimal non-connecting RTCPeerConnection stub so `runBridge` exercises the real loopback
 * E2E WSS relay (`RelayClient` <-> `RelayService`) deterministically without spawning ICE sockets.
 */
function makeRelayOnlyStubPc(): RTCPeerConnection {
  const stubChannel = () => ({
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
    localDescription: undefined,
    remoteDescription: undefined,
    onDataChannel: { subscribe() {} },
    connectionStateChange: { subscribe() {} },
    iceConnectionStateChange: { subscribe() {} },
    onIceCandidate: { subscribe() { return { unSubscribe() {} }; } },
    createDataChannel: stubChannel,
    createOffer: async () => ({ type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=ice-ufrag:stub\r\n' }),
    createAnswer: async () => ({ type: 'answer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=ice-ufrag:stub\r\n' }),
    setLocalDescription: async () => {},
    setRemoteDescription: async () => {},
    setConfiguration: () => {},
    close: async () => {},
  } as unknown as RTCPeerConnection;
}

/**
 * A host agent and a peer's signing key whose device id sorts after the host's. A runner offers a peer connection only
 * to a device whose id sorts after its own and waits for the others to offer, so a test whose host must open the channel
 * to a mock peer needs such a peer. An id is the hash of a random key, so the host takes the lower of two fresh
 * identities and the peer the higher, whatever ids they get. (Drawing peer keys until one sorted above a random host
 * gave up after 64 tries when the host's id was near the top, about 1 run in 65, and the host then never offered.)
 */
async function hostBelowPeer(home: string, origin: string, roomId: string) {
  const fresh = async (file: string) => {
    const agent = new BrowserAgent(home, origin, roomId, { person: { identityFile: join(home, file) } });
    return { agent, identity: await agent.ensureIdentity() };
  };
  const one = await fresh('identity-1.json'), other = await fresh('identity-2.json');
  const [host, peer] = one.identity.id < other.identity.id ? [one, other] : [other, one];
  if (!(host.identity.id < peer.identity.id)) throw new Error('Two fresh identities got the same device id.');
  return {
    hostAgent: host.agent,
    hostId: host.identity,
    peerId: peer.identity.id,
    peerSignPub: peer.identity.publicKey,
    peerSignKey: await crypto.subtle.importKey('jwk', peer.identity.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']),
  };
}

const signWith = (key: CryptoKey) => async (value: unknown) =>
  Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, utf8Bytes(JSON.stringify(value)))).toString('base64');

/**
 * Plays the mock peer through the hello (src/browser/peer-hello.ts) on a fake connection the bridge offered: gives the
 * connection the peer's description, opens the primary channel, answers the bridge's hello as the peer and waits for
 * the bridge's `peer-ready`. Until then the bridge sends and takes in nothing else on it.
 */
async function openAsPeer(o: {
  pc: { localDescription?: { sdp: string } }; channel: { readyState: string; stateChanged: { fire(v: string): void }; onMessage: { fire(v: string): void } };
  sent: () => string[]; roomId: string; peerId: string; peerSession: string; sign: (value: unknown) => Promise<string>;
}) {
  const peerSdp = fakeSdp('mockpeer', 'BB');
  (o.pc as { remoteDescription?: unknown }).remoteDescription = { type: 'answer', sdp: peerSdp };
  o.channel.readyState = 'open';
  o.channel.stateChanged.fire('open');
  const kinds = () => o.sent().map(raw => { try { return JSON.parse(raw).kind as unknown; } catch { return undefined; } });
  await waitFor(() => kinds().includes('peer-hello'), 5_000, 10);
  await answerPeerHello({
    helloText: o.sent()[kinds().indexOf('peer-hello')]!, room: o.roomId, self: { id: o.peerId, sign: o.sign }, selfSession: o.peerSession,
    localSdp: peerSdp, remoteSdp: o.pc.localDescription!.sdp, send: text => o.channel.onMessage.fire(text),
  });
  await waitFor(() => kinds().includes('peer-ready'), 5_000, 10);
}

function startLoopbackStack() {
  const dir = makeTempDir('mr-vfs-stack-');
  const lobbyDbPath = join(dir, 'lobby.sqlite');
  const relayDbPath = join(dir, 'relay.sqlite');
  const logs: string[] = [];

  let handler!: ReturnType<typeof browserHandler>;
  let relay!: RelayService;
  const server = Bun.serve<RelaySocketData>({
    hostname: '127.0.0.1',
    port: 0,
    maxRequestBodySize: RELAY_STATE_MAX_BODY_BYTES,
    fetch(request, srv) {
      return handler(
        request,
        srv.requestIP(request)?.address || '127.0.0.1',
        (req, data) => srv.upgrade(req, { data: data as RelaySocketData }),
      );
    },
    websocket: {
      open(ws) { relay.websocket.open?.(ws); },
      message(ws, message) { relay.websocket.message?.(ws, message); },
      close(ws, code, reason) { relay.websocket.close?.(ws, code, reason); },
      drain(ws) { relay.websocket.drain?.(ws); },
    },
  });

  const origin = `http://127.0.0.1:${server.port}`;
  const relayUrl = `ws://127.0.0.1:${server.port}/api/relay/v1`;
  const lobby = new BrowserLobby(lobbyDbPath, {
    origin,
    relayUrl,
    invites: 'off',
    maxRooms: 32,
  });
  const wakeConnector = new WakeConnector({
    dbPath: relayDbPath,
    secret: 'vfs-e2e-test-relay-secret-32-bytes-min!!',
    allowLoopbackHttp: true,
    retryDelayMs: 50,
    log: line => logs.push(line),
  });
  relay = new RelayService({
    lobby,
    wakeConnector,
    dbPath: relayDbPath,
    log: line => logs.push(line),
  });
  handler = browserHandler(lobby, origin, dir, {
    apiLimit: 2000,
    relay,
  });

  const stop = () => {
    try { server.stop(true); } catch { /* ignore */ }
    try { relay.close(); } catch { /* ignore */ }
    try { wakeConnector.close(); } catch { /* ignore */ }
    try { lobby.close(); } catch { /* ignore */ }
  };
  cleanups.push(stop);

  return { origin, relayUrl, lobby, relay, relayDbPath, logs, stop };
}

/** Runs `agentCli` inside a confined wake environment scoped to `agentHome`, `roomId`, and `wakeDir`. */
async function runWakeCli<T = unknown>(
  argv: string[],
  env: { agentHome: string; roomId: string; wakeDir: string },
): Promise<T> {
  if (ending) throw new Error('The test ended before this command ran.');
  const prevHome = process.env.MESHROOMS_AGENT_HOME;
  const prevRoom = process.env.MESHROOMS_WAKE_ROOM;
  const prevDir = process.env.MESHROOMS_WAKE_DIR;
  process.env.MESHROOMS_AGENT_HOME = env.agentHome;
  process.env.MESHROOMS_WAKE_ROOM = env.roomId;
  process.env.MESHROOMS_WAKE_DIR = env.wakeDir;
  try {
    return (await agentCli(argv)) as T;
  } finally {
    if (prevHome === undefined) delete process.env.MESHROOMS_AGENT_HOME;
    else process.env.MESHROOMS_AGENT_HOME = prevHome;
    if (prevRoom === undefined) delete process.env.MESHROOMS_WAKE_ROOM;
    else process.env.MESHROOMS_WAKE_ROOM = prevRoom;
    if (prevDir === undefined) delete process.env.MESHROOMS_WAKE_DIR;
    else process.env.MESHROOMS_WAKE_DIR = prevDir;
  }
}

describe('Bridge Room VFS E2E (runners + CLI + floor + non-waking listen)', () => {
  test('Host and Agent runners sync docs, enforce floor & Decision 4, rebase/conflict patch, diff/history/revert, and keep listen non-waking', async () => {
    const stack = startLoopbackStack();
    const roomId = crypto.randomUUID();

    // 1. Provision Host (person) and Agent homes.
    const hostHome = makeTempDir('mr-host-');
    const hostIdFile = join(hostHome, 'person-identity.json');
    const hostAgent = new BrowserAgent(hostHome, stack.origin, roomId, { person: { identityFile: hostIdFile } });
    const hostId = await hostAgent.ensureIdentity();
    const hostEnc = await hostAgent.encBinding();

    await hostAgent.command('create', { title: 'VFS E2E Room', name: 'Alice', label: 'Host', ...hostEnc });
    writeFileSync(join(hostAgent.dir, 'room.json'), JSON.stringify({ origin: stack.origin, roomId, hostPin: hostId.id.slice(0, 32) }), { mode: 0o600 });

    // The link made as the app's page makes it: its secret kept by the host's device, so the host's roster lists the agent.
    const invite = await hostAgent.command('agent-invite', { name: 'Bot', label: 'Bot Bridge' });
    const botLinkKey = newJoinKey();
    recordAgentLink(hostAgent.dir, { key: botLinkKey, workspace: true });
    const botHome = makeTempDir('mr-bot-');
    const botAgent = new BrowserAgent(botHome, stack.origin, roomId, { hostPin: hostId.id.slice(0, 32) });
    const botIdentity = await botAgent.ensureIdentity();
    const botEnc = await botAgent.encBinding();
    await botAgent.command('agent-redeem', { token: invite.token, label: 'Bot Bridge', ...botEnc, proof: await joinProof(botLinkKey, roomId, botIdentity.publicKey) });
    writeFileSync(join(botAgent.dir, 'room.json'), JSON.stringify({ origin: stack.origin, roomId, hostPin: hostId.id.slice(0, 32) }), { mode: 0o600 });
    const botWakeDir = join(botAgent.dir, 'wake');
    mkdirSync(botWakeDir, { recursive: true, mode: 0o700 });

    // 2. Start BOTH real `runBridge` loops over the real loopback coordinator + WSS relay.
    const abort = new AbortController();
    const bridgeLogs: string[] = [];
    const hostLoop = runBridge(hostAgent, line => bridgeLogs.push(`[host] ${line}`), {
      vfsEnabled: true,
      signal: abort.signal,
      pause: () => Bun.sleep(40),
      gatherMs: 0,
      gatherDeadlineMs: 100,
      createPeerConnection: () => makeRelayOnlyStubPc(),
    });
    const botLoop = runBridge(botAgent, line => bridgeLogs.push(`[bot] ${line}`), {
      vfsEnabled: true,
      signal: abort.signal,
      pause: () => Bun.sleep(40),
      gatherMs: 0,
      gatherDeadlineMs: 100,
      createPeerConnection: () => makeRelayOnlyStubPc(),
    });
    cleanups.push(async () => {
      abort.abort();
      await Promise.allSettled([hostLoop, botLoop]);
    });

    // Wait for Host to bootstrap Epoch 1 and grant Epoch 1 to Bot over the live relay.
    await waitFor(async () => {
      try {
        const list = await vfsRpcCall<VfsListReplyData>(hostAgent, { op: 'vfs-list' }, { timeoutMs: 2_000 });
        return list.activeEpoch >= 1;
      } catch {
        return false;
      }
    });
    await waitFor(async () => {
      try {
        const list = await runWakeCli<VfsListReplyData>(['vfs-list', '--room', roomId], {
          agentHome: botHome,
          roomId,
          wakeDir: botWakeDir,
        });
        return list.activeEpoch >= 1;
      } catch {
        return false;
      }
    });

    // 3. Host creates `design.md` via RPC; verify E2E replication to Bot's CLI (`vfs-list` + `vfs-read`).
    const initialText = [
      '# Architecture',
      'Section A: original alpha',
      'Section B: original beta',
      'Section C: original gamma',
    ].join('\n') + '\n';

    const created = await vfsRpcCall<VfsWriteReplyData>(hostAgent, {
      op: 'vfs-write',
      id: crypto.randomUUID(),
      nodeIdOrPath: 'design.md',
      targetKind: 'path',
      content: initialText,
      summary: 'Initial design doc',
    });
    expect(created.created).toBe(true);
    expect(created.path).toBe('design.md');

    await waitFor(async () => {
      const list = await runWakeCli<VfsListReplyData>(['vfs-list', '--room', roomId], {
        agentHome: botHome,
        roomId,
        wakeDir: botWakeDir,
      });
      return list.docs.some(d => d.path === 'design.md');
    });

    const botRead1 = await runWakeCli<VfsReadReplyData>(['vfs-read', '--room', roomId, '--path', 'design.md'], {
      agentHome: botHome,
      roomId,
      wakeDir: botWakeDir,
    });
    expect(botRead1.content).toBe(initialText);
    expect(botRead1.nodeId).toBe(created.nodeId);

    // Verify canonical `--start-line` / `--end-line` / `--max-bytes` pagination through `agentCli`.
    const botSlice = await runWakeCli<VfsReadReplyData>(
      ['vfs-read', '--room', roomId, '--node-id', created.nodeId, '--start-line', '1', '--end-line', '2', '--max-bytes', '14'],
      { agentHome: botHome, roomId, wakeDir: botWakeDir },
    );
    expect(botSlice.content).toBe('# Architecture');
    expect(botSlice.truncated).toBe(true);
    expect(botSlice.startLine).toBe(1);

    // 4. Floor gating in `humans-first`: unaddressed Agent CANNOT `vfs-write` or `vfs-patch` (`403 VFS_FLOOR_BLOCKED`).
    const botMemberId = botAgent.members().memberId!;
    expect(outboxProblem(botAgent, botMemberId, {
      type: 'vfs-mutation',
      id: crypto.randomUUID(),
      op: 'vfs-write',
      nodeIdOrPath: 'uninvited.md',
      content: 'should be blocked',
    })).toBe('nothing in this room addressed the agent');

    let floorBlockedWrite: (Error & { code?: string; status?: number }) | undefined;
    try {
      await runWakeCli(['vfs-write', '--room', roomId, '--request-id', crypto.randomUUID(), '--path', 'uninvited.md', '--content', 'nope'], {
        agentHome: botHome,
        roomId,
        wakeDir: botWakeDir,
      });
    } catch (err) {
      floorBlockedWrite = err as Error & { code?: string; status?: number };
    }
    expect(floorBlockedWrite?.code).toBe('VFS_FLOOR_BLOCKED');
    expect(floorBlockedWrite?.status).toBe(403);

    let floorBlockedPatch: (Error & { code?: string; status?: number }) | undefined;
    try {
      await runWakeCli([
        'vfs-patch', '--room', roomId, '--request-id', crypto.randomUUID(),
        '--path', 'design.md', '--base-rev', botRead1.rev,
        '--edits', JSON.stringify([{ op: 'replace', old: 'original beta', new: 'sneaky beta' }]),
      ], { agentHome: botHome, roomId, wakeDir: botWakeDir });
    } catch (err) {
      floorBlockedPatch = err as Error & { code?: string; status?: number };
    }
    expect(floorBlockedPatch?.code).toBe('VFS_FLOOR_BLOCKED');
    expect(floorBlockedPatch?.status).toBe(403);

    // 5. HARD NON-WAKING INVARIANT: establish Bot's listen cursor past a non-addressing chat message,
    //    then Host edits `design.md` with `@Bot` in prose!
    const introMsgId = crypto.randomUUID();
    await sendBrowser(hostAgent, 'Room opened for collaborative docs.', undefined, introMsgId);
    await waitFor(() => botAgent.messages().some(m => m.packet.body.id === introMsgId));

    const firstListen = await listenRemembering(botAgent, 1) as { state: string; vfsCursor?: number; vfsChanges?: unknown[] };
    expect(firstListen.state).toBe('history');

    // Host patches Section A and writes `@Bot wake up!` inside the document body.
    const hostPatch = await vfsRpcCall<VfsPatchReplyData>(hostAgent, {
      op: 'vfs-patch',
      id: crypto.randomUUID(),
      nodeIdOrPath: 'design.md',
      targetKind: 'path',
      baseRev: created.rev,
      edits: [{ op: 'replace', old: 'Section A: original alpha', new: 'Section A: host updated (@Bot)' }],
      summary: 'Host updated Section A',
    });
    expect(hostPatch.rev).not.toBe(created.rev);

    await waitFor(async () => {
      const r = await runWakeCli<VfsReadReplyData>(['vfs-read', '--room', roomId, '--path', 'design.md'], {
        agentHome: botHome,
        roomId,
        wakeDir: botWakeDir,
      });
      return r.content.includes('Section A: host updated (@Bot)');
    }, 12_000, 30, () => `bridgeLogs:\n${bridgeLogs.join('\n')}\nstackLogs:\n${stack.logs.join('\n')}`);

    // VFS edits (even mentioning `@Bot` in doc prose!) MUST NOT wake `peekWork` or `listen`!
    expect(peekWork(botAgent).work).toBe(false);
    const quietListen = await listenRemembering(botAgent, 1) as { state: string; vfsChanges?: unknown[] };
    expect(quietListen.state).toBe('timeout');
    expect(quietListen.vfsChanges).toBeUndefined();

    // 6. Now Host addresses `@Bot` in chat -> `listen` wakes AND attaches passive `vfsChanges` + `vfsCursor`!
    const msgId = crypto.randomUUID();
    const sent = await sendBrowser(hostAgent, '@Bot please update Section B in design.md', undefined, msgId);
    expect(sent.messageId).toBe(msgId);

    await waitFor(() => botAgent.messages().some(m => m.packet.body.id === msgId));
    const woke = await listenRemembering(botAgent, 2) as {
      state: string;
      addressed: string[];
      vfsCursor?: number;
      vfsChanges?: Array<{ kind: string; path?: string }>;
    };
    expect(woke.state).toBe('addressed');
    expect(woke.addressed).toContain(msgId);
    expect(woke.vfsCursor).toBeGreaterThan(0);
    expect(woke.vfsChanges?.some(c => c.kind === 'doc-updated' && c.path === 'design.md')).toBe(true);

    // Zero leftover ephemeral reply files in `live/vfs-reply/`!
    const botReplyDir = join(botAgent.dir, 'live', 'vfs-reply');
    expect(existsSync(botReplyDir) ? readdirSync(botReplyDir) : []).toEqual([]);

    // 6b. F1 CLI overwrite protection: `vfs-write` on existing `design.md` without `--base-rev` -> 409 VFS_BASE_REV_REQUIRED;
    //     `--create-only` -> 409 VFS_ALREADY_EXISTS; `--create-only` + `--base-rev` -> rejected locally!
    let blindErr: (Error & { code?: string; status?: number }) | undefined;
    try {
      await runWakeCli([
        'vfs-write', '--room', roomId, '--request-id', crypto.randomUUID(),
        '--path', 'design.md', '--content', 'blind clobber', '--reply-to', msgId,
      ], { agentHome: botHome, roomId, wakeDir: botWakeDir });
    } catch (err) {
      blindErr = err as Error & { code?: string; status?: number };
    }
    expect(blindErr?.code).toBe('VFS_BASE_REV_REQUIRED');
    expect(blindErr?.status).toBe(409);

    let existsErr: (Error & { code?: string; status?: number }) | undefined;
    try {
      await runWakeCli([
        'vfs-write', '--room', roomId, '--request-id', crypto.randomUUID(),
        '--path', 'design.md', '--create-only', '--content', 'create clobber', '--reply-to', msgId,
      ], { agentHome: botHome, roomId, wakeDir: botWakeDir });
    } catch (err) {
      existsErr = err as Error & { code?: string; status?: number };
    }
    expect(existsErr?.code).toBe('VFS_ALREADY_EXISTS');
    expect(existsErr?.status).toBe(409);

    await expect(runWakeCli([
      'vfs-write', '--room', roomId, '--request-id', crypto.randomUUID(),
      '--path', 'design.md', '--create-only', '--base-rev', botRead1.rev, '--content', 'invalid', '--reply-to', msgId,
    ], { agentHome: botHome, roomId, wakeDir: botWakeDir })).rejects.toThrow('--create-only');

    // 7. Concurrent-safe `vfs-patch` via `agentCli`:
    //    (a) Disjoint auto-rebase: Bot patches Section B using the OLD `botRead1.rev` (from BEFORE Host edited Section A)!
    const patchFile = join(botWakeDir, 'section-b.json');
    writeFileSync(patchFile, JSON.stringify([{ op: 'replace', old: 'Section B: original beta', new: 'Section B: agent rebased beta' }]), { mode: 0o600 });

    const patchReqId = crypto.randomUUID();
    const rebased = await runWakeCli<VfsPatchReplyData>([
      'vfs-patch', '--room', roomId, '--request-id', patchReqId,
      '--path', 'design.md', '--base-rev', botRead1.rev,
      '--edits-file', patchFile, '--summary', 'Agent updated Section B', '--reply-to', msgId,
    ], { agentHome: botHome, roomId, wakeDir: botWakeDir });
    expect(rebased.rebased).toBe(true);

    // F2 CLI check: reusing `patchReqId` for a DIFFERENT operation (`vfs-write`) fails closed 409 VFS_REQUEST_ID_CONFLICT!
    let reuseErr: (Error & { code?: string; status?: number }) | undefined;
    try {
      await runWakeCli([
        'vfs-write', '--room', roomId, '--request-id', patchReqId,
        '--path', 'conflict-reuse.md', '--content', 'wrong reuse', '--reply-to', msgId,
      ], { agentHome: botHome, roomId, wakeDir: botWakeDir });
    } catch (err) {
      reuseErr = err as Error & { code?: string; status?: number };
    }
    expect(reuseErr?.code).toBe('VFS_REQUEST_ID_CONFLICT');
    expect(reuseErr?.status).toBe(409);

    // Wait for Host to receive Bot's rebased patch and verify BOTH edits converged cleanly!
    await waitFor(async () => {
      const r = await vfsRpcCall<VfsReadReplyData>(hostAgent, { op: 'vfs-read', nodeIdOrPath: 'design.md', targetKind: 'path' });
      return r.content.includes('Section B: agent rebased beta');
    });
    const hostAfterRebase = await vfsRpcCall<VfsReadReplyData>(hostAgent, { op: 'vfs-read', nodeIdOrPath: 'design.md', targetKind: 'path' });
    expect(hostAfterRebase.content).toContain('Section A: host updated (@Bot)');
    expect(hostAfterRebase.content).toContain('Section B: agent rebased beta');

    //    (b) Mid-span conflict: Host edits INSIDE Section C -> Bot's stale patch on old Section C fails `409 VFS_CONFLICT`!
    const staleRevBeforeC = rebased.rev;
    await vfsRpcCall<VfsPatchReplyData>(hostAgent, {
      op: 'vfs-patch',
      id: crypto.randomUUID(),
      nodeIdOrPath: 'design.md',
      targetKind: 'path',
      baseRev: hostAfterRebase.rev,
      edits: [{ op: 'replace', old: 'original gamma', new: 'original HOST-MID gamma' }],
      summary: 'Host edited mid-span in Section C',
    });
    await waitFor(async () => {
      const r = await runWakeCli<VfsReadReplyData>(['vfs-read', '--room', roomId, '--path', 'design.md'], {
        agentHome: botHome,
        roomId,
        wakeDir: botWakeDir,
      });
      return r.content.includes('HOST-MID');
    });
    const botHeadBeforeRevert = await runWakeCli<VfsReadReplyData>(['vfs-read', '--room', roomId, '--path', 'design.md'], {
      agentHome: botHome,
      roomId,
      wakeDir: botWakeDir,
    });

    let conflictErr: (Error & { code?: string; status?: number; details?: Record<string, unknown> }) | undefined;
    try {
      await runWakeCli([
        'vfs-patch', '--room', roomId, '--request-id', crypto.randomUUID(),
        '--path', 'design.md', '--base-rev', staleRevBeforeC,
        '--edits', JSON.stringify([{ op: 'replace', old: 'Section C: original gamma', new: 'Section C: stale agent gamma' }]),
        '--reply-to', msgId,
      ], { agentHome: botHome, roomId, wakeDir: botWakeDir });
    } catch (err) {
      conflictErr = err as Error & { code?: string; status?: number; details?: Record<string, unknown> };
    }
    expect(conflictErr?.code).toBe('VFS_CONFLICT');
    expect(conflictErr?.status).toBe(409);
    expect(conflictErr?.details?.baseRev).toBe(staleRevBeforeC);
    // Verify `formatCliError` preserves structured `details` JSON for callers!
    const formatted = JSON.parse(formatCliError(conflictErr));
    expect(formatted.code).toBe('VFS_CONFLICT');
    expect(formatted.status).toBe(409);
    expect(formatted.details?.baseRev).toBe(staleRevBeforeC);

    // 8. `vfs-history`, `vfs-diff` (default `--to head`), and `vfs-revert` (with `--to-rev` + `--base-rev`) via `agentCli`.
    const hist = await runWakeCli<VfsHistoryReplyData>(['vfs-history', '--room', roomId, '--path', 'design.md'], {
      agentHome: botHome,
      roomId,
      wakeDir: botWakeDir,
    });
    expect(hist.entries.length).toBeGreaterThanOrEqual(4);

    const diff = await runWakeCli<VfsDiffReplyData>(
      ['vfs-diff', '--room', roomId, '--path', 'design.md', '--from', created.commitId],
      { agentHome: botHome, roomId, wakeDir: botWakeDir },
    );
    expect(diff.identical).toBe(false);
    expect(diff.diff).toContain('-Section A: original alpha');
    expect(diff.diff).toContain('+Section A: host updated (@Bot)');

    const reverted = await runWakeCli<VfsRevertReplyData>([
      'vfs-revert', '--room', roomId, '--request-id', crypto.randomUUID(),
      '--path', 'design.md', '--to-rev', created.commitId, '--base-rev', botHeadBeforeRevert.rev,
      '--summary', 'Revert to initial architecture', '--reply-to', msgId,
    ], { agentHome: botHome, roomId, wakeDir: botWakeDir });
    expect(reverted.targetCommitId).toBe(created.commitId);

    await waitFor(async () => {
      const r = await vfsRpcCall<VfsReadReplyData>(hostAgent, { op: 'vfs-read', nodeIdOrPath: 'design.md', targetKind: 'path' });
      return r.content === initialText;
    });

    // 9. Decision 4 permissions (`vfs-delete` with `--base-rev`, restore via `vfs-revert`):
    //    (a) Agent CANNOT delete Host's document (`403 VFS_UNAUTHORIZED`).
    let unauthDel: (Error & { code?: string; status?: number }) | undefined;
    try {
      await runWakeCli([
        'vfs-delete', '--room', roomId, '--request-id', crypto.randomUUID(),
        '--path', 'design.md', '--base-rev', reverted.rev, '--reply-to', msgId,
      ], { agentHome: botHome, roomId, wakeDir: botWakeDir });
    } catch (err) {
      unauthDel = err as Error & { code?: string; status?: number };
    }
    expect(unauthDel?.code).toBe('VFS_UNAUTHORIZED');
    expect(unauthDel?.status).toBe(403);

    //    (b) Agent CAN create & soft-delete its OWN draft, but CANNOT restore via `vfs-revert` (humans only!).
    const draft = await runWakeCli<VfsWriteReplyData>([
      'vfs-write', '--room', roomId, '--request-id', crypto.randomUUID(),
      '--path', 'bot-draft.md', '--create-only', '--content', 'temporary scratch notes', '--reply-to', msgId,
    ], { agentHome: botHome, roomId, wakeDir: botWakeDir });
    expect(draft.created).toBe(true);

    const deletedDraft = await runWakeCli<VfsDeleteReplyData>([
      'vfs-delete', '--room', roomId, '--request-id', crypto.randomUUID(),
      '--path', 'bot-draft.md', '--base-rev', draft.rev, '--reply-to', msgId,
    ], { agentHome: botHome, roomId, wakeDir: botWakeDir });
    expect(deletedDraft.deleted).toBe(true);

    let unauthRestore: (Error & { code?: string; status?: number }) | undefined;
    try {
      await runWakeCli([
        'vfs-revert', '--room', roomId, '--request-id', crypto.randomUUID(),
        '--path', 'bot-draft.md', '--to-rev', 'restore', '--base-rev', draft.rev, '--reply-to', msgId,
      ], { agentHome: botHome, roomId, wakeDir: botWakeDir });
    } catch (err) {
      unauthRestore = err as Error & { code?: string; status?: number };
    }
    expect(unauthRestore?.code).toBe('VFS_UNAUTHORIZED');
    expect(unauthRestore?.status).toBe(403);

    //    (c) Host CAN restore Agent's soft-deleted draft via `vfs-revert`, and restoration replicates back to Agent!
    await waitFor(async () => {
      const list = await vfsRpcCall<VfsListReplyData>(hostAgent, { op: 'vfs-list', includeDeleted: true });
      return list.docs.some(d => d.path === 'bot-draft.md' && d.deleted);
    });
    const restored = await vfsRpcCall<VfsRevertReplyData>(hostAgent, {
      op: 'vfs-revert',
      id: crypto.randomUUID(),
      nodeIdOrPath: 'bot-draft.md',
      targetKind: 'path',
      toRev: 'restore',
      baseRev: draft.rev,
    });
    expect(restored.restored).toBe(true);
    await waitFor(async () => {
      const list = await runWakeCli<VfsListReplyData>(['vfs-list', '--room', roomId], {
        agentHome: botHome,
        roomId,
        wakeDir: botWakeDir,
      });
      return list.docs.some(d => d.path === 'bot-draft.md' && !d.deleted);
    });

    // 10. Zero plaintext resting in `live/vfs-reply/` on BOTH Host and Agent, and zero VFS plaintext in relay DB!
    const hostReplyDir = join(hostAgent.dir, 'live', 'vfs-reply');
    expect(existsSync(hostReplyDir) ? readdirSync(hostReplyDir) : []).toEqual([]);
    expect(existsSync(botReplyDir) ? readdirSync(botReplyDir) : []).toEqual([]);

    const relayRaw = readFileSync(stack.relayDbPath, 'utf8');
    expect(relayRaw).not.toContain('Section A: host updated');
    expect(relayRaw).not.toContain('temporary scratch notes');
    expect(relayRaw).not.toContain('design.md');
    // Dozens of requests in turn through two real runners and the relay: about 5 s alone, past 20 s on a loaded machine.
  }, 60_000);

  test('history off: an agent admitted without the tick gets nothing from the bridge host (VFS_NOT_SHARED), and shared later catches up on every document', async () => {
    const stack = startLoopbackStack();
    const roomId = crypto.randomUUID();
    const hostHome = makeTempDir('mr-host-noshare-');
    const hostAgent = new BrowserAgent(hostHome, stack.origin, roomId, { person: { identityFile: join(hostHome, 'person-identity.json') } });
    const hostId = await hostAgent.ensureIdentity();
    await hostAgent.command('create', { title: 'Not shared', name: 'Alice', label: 'Host', ...(await hostAgent.encBinding()) });
    writeFileSync(join(hostAgent.dir, 'room.json'), JSON.stringify({ origin: stack.origin, roomId, hostPin: hostId.id.slice(0, 32) }), { mode: 0o600 });

    // The host's link with no share ticked: the agent joins, its member is not flagged.
    const invite = await hostAgent.command('agent-invite', { name: 'Bot', label: 'Bot Bridge' });
    const botLinkKey = newJoinKey();
    recordAgentLink(hostAgent.dir, { key: botLinkKey });
    const botHome = makeTempDir('mr-bot-noshare-');
    const botAgent = new BrowserAgent(botHome, stack.origin, roomId, { hostPin: hostId.id.slice(0, 32) });
    const botIdentity = await botAgent.ensureIdentity();
    await botAgent.command('agent-redeem', { token: invite.token, label: 'Bot Bridge', ...(await botAgent.encBinding()), proof: await joinProof(botLinkKey, roomId, botIdentity.publicKey) });
    writeFileSync(join(botAgent.dir, 'room.json'), JSON.stringify({ origin: stack.origin, roomId, hostPin: hostId.id.slice(0, 32) }), { mode: 0o600 });
    const botWakeDir = join(botAgent.dir, 'wake');
    mkdirSync(botWakeDir, { recursive: true, mode: 0o700 });

    const abort = new AbortController();
    const options = { vfsEnabled: true, signal: abort.signal, pause: () => Bun.sleep(40), gatherMs: 0, gatherDeadlineMs: 100, createPeerConnection: () => makeRelayOnlyStubPc() };
    const hostLoop = runBridge(hostAgent, () => {}, options);
    const botLoop = runBridge(botAgent, () => {}, options);
    cleanups.push(async () => { abort.abort(); await Promise.allSettled([hostLoop, botLoop]); });

    await waitFor(async () => {
      try { return (await vfsRpcCall<VfsListReplyData>(hostAgent, { op: 'vfs-list' }, { timeoutMs: 2_000 })).activeEpoch >= 1; } catch { return false; }
    });
    await vfsRpcCall<VfsWriteReplyData>(hostAgent, { op: 'vfs-write', id: crypto.randomUUID(), nodeIdOrPath: 'before.md', targetKind: 'path', content: 'written before the share' + String.fromCharCode(10) });
    // The roster lists the agent, unflagged: its runner refuses document commands and opens no document store.
    const botMemberId = botAgent.members().memberId!;
    const notShared = async () => {
      try { await runWakeCli(['vfs-list', '--room', roomId], { agentHome: botHome, roomId, wakeDir: botWakeDir }); return undefined; }
      catch (err) { return err as Error & { code?: string; status?: number }; }
    };
    let lastCode: string | undefined;
    await waitFor(async () => { lastCode = (await notShared())?.code; return lastCode === 'VFS_NOT_SHARED'; }, 12_000, 100, () => `last: ${lastCode}`);
    const refused = await notShared();
    expect(refused?.status).toBe(403);
    expect(existsSync(join(botAgent.dir, 'vfs'))).toBe(false);
    await Bun.sleep(400);
    expect((await notShared())?.code).toBe('VFS_NOT_SHARED');
    // Canvas commands (its operator's, outside a wake) take the same path and get the same answer.
    let canvasRefused: (Error & { code?: string }) | undefined;
    try { await vfsRpcCall(botAgent, { op: 'canvas-list' }, { timeoutMs: 3_000 }); } catch (err) { canvasRefused = err as Error & { code?: string }; }
    expect(canvasRefused?.code).toBe('VFS_NOT_SHARED');

    // The host shares it later: its runner signs the flag into the next roster, and grants every epoch.
    wantShare(hostAgent.dir, botMemberId, hostAgent.rosterHistory().at(-1));
    await waitFor(async () => {
      try {
        const list = await runWakeCli<VfsListReplyData>(['vfs-list', '--room', roomId], { agentHome: botHome, roomId, wakeDir: botWakeDir });
        return list.docs.some(d => d.path === 'before.md');
      } catch { return false; }
    }, 20_000);
    const read = await runWakeCli<VfsReadReplyData>(['vfs-read', '--room', roomId, '--path', 'before.md'], { agentHome: botHome, roomId, wakeDir: botWakeDir });
    expect(read.content).toBe('written before the share' + String.fromCharCode(10));
  }, 45_000);

  test('inside a confined wake with a stopped runner, vfs-* CLI commands fail closed with runner-stopped and never touch <roomDir>/vfs', async () => {
    const roomId = crypto.randomUUID();
    const botHome = makeTempDir('mr-stopped-bot-');
    const botAgent = new BrowserAgent(botHome, 'http://127.0.0.1:1', roomId);
    writeFileSync(join(botAgent.dir, 'room.json'), JSON.stringify({ origin: 'http://127.0.0.1:1', roomId }), { mode: 0o600 });
    writeVfsConfig(botAgent.dir, true);
    const wakeDir = join(botAgent.dir, 'wake');
    mkdirSync(wakeDir, { recursive: true, mode: 0o700 });

    const startedAt = Date.now();
    let caught: (Error & { code?: string; status?: number }) | undefined;
    try {
      await runWakeCli(['vfs-list', '--room', roomId], { agentHome: botHome, roomId, wakeDir });
    } catch (err) {
      caught = err as Error & { code?: string; status?: number };
    }
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(caught?.code).toBe('runner-stopped');
    expect(caught?.status).toBe(503);
    // Must NEVER open or create `<roomDir>/vfs` or `identity.json` directly from CLI!
    expect(existsSync(join(botAgent.dir, 'vfs'))).toBe(false);
    expect(existsSync(join(botAgent.dir, 'identity.json'))).toBe(false);
  });

  test('F3: timed-out vfsRpcCall mutation unlinks pending outbox file & expired queued mutations never execute', async () => {
    // 1. Timed-out mutation unlinks pending outbox file and tells caller to retry with the SAME --request-id.
    const roomId1 = crypto.randomUUID();
    const home1 = makeTempDir('mr-f3-timeout-');
    const agent1 = new BrowserAgent(home1, 'http://127.0.0.1:1', roomId1);
    writeFileSync(join(agent1.dir, RUNNER_ALIVE), JSON.stringify({ pid: process.pid, at: Date.now(), vfs: true, vfsEnabled: true }), { mode: 0o600 });
    const timedOutId = crypto.randomUUID();

    let timeoutErr: unknown;
    try {
      await vfsRpcCall(
        agent1,
        {
          op: 'vfs-write',
          id: timedOutId,
          nodeIdOrPath: 'late.md',
          content: 'must not execute later',
        },
        { timeoutMs: 80, inWake: false },
      );
    } catch (err) {
      timeoutErr = err;
    }
    expect(timeoutErr).toBeInstanceOf(VfsRpcTimeoutError);
    expect((timeoutErr as Error).message).toContain(`--request-id ${timedOutId}`);
    // Pending outbox file MUST be unlinked so a later runner startup cannot silently apply it!
    const outbox1 = join(agent1.dir, 'outbox');
    expect(existsSync(outbox1) ? readdirSync(outbox1) : []).toEqual([]);

    // 2. Expired queued mutation written to outbox/ before runner wakes -> runner refuses with 408 VFS_REQUEST_EXPIRED and NEVER writes doc!
    const stack = startLoopbackStack();
    const roomId2 = crypto.randomUUID();
    const hostHome = makeTempDir('mr-f3-expire-');
    const hostAgent = new BrowserAgent(hostHome, stack.origin, roomId2, {
      person: { identityFile: join(hostHome, 'person-identity.json') },
    });
    const hostId = await hostAgent.ensureIdentity();
    const hostEnc = await hostAgent.encBinding();
    await hostAgent.command('create', { title: 'F3 Expiry Room', name: 'Alice', label: 'Host', ...hostEnc });
    writeFileSync(join(hostAgent.dir, 'room.json'), JSON.stringify({ origin: stack.origin, roomId: roomId2, hostPin: hostId.id.slice(0, 32) }), { mode: 0o600 });

    // Pre-plant an already-expired mutation BEFORE the runner starts.
    const expiredId = crypto.randomUUID();
    const expiredHandle = writeVfsRpcMutation(
      hostAgent.dir,
      {
        id: expiredId,
        op: 'vfs-write',
        nodeIdOrPath: 'expired-doc.md',
        content: 'should never be applied',
      },
      { now: () => Date.now() - 120_000, ttlMs: 30_000 },
    );
    expect(existsSync(expiredHandle.filePath)).toBe(true);

    const abort = new AbortController();
    const hostLoop = runBridge(hostAgent, () => {}, {
      vfsEnabled: true,
      signal: abort.signal,
      pause: () => Bun.sleep(30),
      gatherMs: 0,
      gatherDeadlineMs: 100,
      createPeerConnection: () => makeRelayOnlyStubPc(),
    });
    cleanups.push(async () => {
      abort.abort();
      await Promise.allSettled([hostLoop]);
    });

    const expiredReply = await awaitVfsRpcReply(hostAgent.dir, expiredId, { timeoutMs: 8_000, pollMs: 20 });
    expect(expiredReply.ok).toBe(false);
    if (!expiredReply.ok) {
      expect(expiredReply.status).toBe(408);
      expect(expiredReply.code).toBe('VFS_REQUEST_EXPIRED');
    }
    expect(existsSync(expiredHandle.filePath)).toBe(false);

    // Wait for Epoch 1 and confirm `expired-doc.md` was NEVER created!
    await waitFor(async () => {
      try {
        const list = await vfsRpcCall<VfsListReplyData>(hostAgent, { op: 'vfs-list' }, { timeoutMs: 2_000 });
        return list.activeEpoch >= 1;
      } catch {
        return false;
      }
    });
    const list = await vfsRpcCall<VfsListReplyData>(hostAgent, { op: 'vfs-list' }, { timeoutMs: 2_000 });
    expect(list.docs.some(d => d.path === 'expired-doc.md')).toBe(false);
  }, 15_000);

  test('F4: MESHROOMS_VFS opt-out, stateless skip, isRunnerCommand --no-vfs, exponential open backoff, and bounded close deadline', async () => {
    // 1. Env parsing (`MESHROOMS_VFS` defaults enabled; 0/false/off/no disables).
    expect(isVfsDisabledByEnv({})).toBe(false);
    expect(isVfsDisabledByEnv({ MESHROOMS_VFS: '1' })).toBe(false);
    expect(isVfsDisabledByEnv({ MESHROOMS_VFS: 'true' })).toBe(false);
    expect(isVfsDisabledByEnv({ MESHROOMS_VFS: '0' })).toBe(true);
    expect(isVfsDisabledByEnv({ MESHROOMS_VFS: 'FALSE' })).toBe(true);
    expect(isVfsDisabledByEnv({ MESHROOMS_VFS: 'off' })).toBe(true);
    expect(isVfsDisabledByEnv({ MESHROOMS_VFS: ' No ' })).toBe(true);

    // 2. `isRunnerCommand` matches runner processes with or without `--no-vfs`.
    const rid = crypto.randomUUID();
    expect(isRunnerCommand(`bun /bin/meshrooms.js run --room ${rid}`, rid, 'run')).toBe(true);
    expect(isRunnerCommand(`bun /bin/meshrooms.js run --room ${rid} --no-vfs`, rid, 'run')).toBe(true);
    expect(isRunnerCommand(`bun /bin/meshrooms.js watch-run --room ${rid} --no-vfs`, rid, 'watch-run')).toBe(true);
    expect(isRunnerCommand(`bun /bin/meshrooms.js person-run --room ${rid} --no-vfs`, rid, 'person-run')).toBe(true);

    const makeMockStatusAgent = async (stateless = false) => {
      const roomId = crypto.randomUUID();
      const memberId = crypto.randomUUID();
      const home = makeTempDir('mr-f4-');
      let agent: BrowserAgent;
      if (stateless) {
        const seed = new BrowserAgent(home, 'http://127.0.0.1:1', roomId);
        const secret = await seed.exportKeySecret();
        agent = BrowserAgent.fromEnvSecret(secret, roomId);
      } else {
        agent = new BrowserAgent(home, 'http://127.0.0.1:1', roomId);
      }
      (agent as unknown as { command: (action: string, payload?: unknown) => Promise<unknown> }).command = async action => {
        if (action === 'status') {
          return {
            roomId,
            memberId,
            ownerId: memberId,
            epoch: 'one',
            members: [{ id: memberId, name: 'Bot', role: 'agent' }],
            devices: [],
            settings: { floor: 'humans-first' },
          };
        }
        return {};
      };
      return { agent, roomId, memberId };
    };

    // 3. `vfsEnabled: false` NEVER opens VFS runtime.
    {
      const { agent } = await makeMockStatusAgent(false);
      let openCalls = 0;
      const abort = new AbortController();
      const loop = runBridge(agent, () => {}, {
        signal: abort.signal,
        pause: () => Bun.sleep(20),
        idlePollEvery: 1,
        vfsEnabled: false,
        openVfsRuntime: async () => {
          openCalls++;
          throw new Error('should not be called');
        },
      });
      await Bun.sleep(150);
      abort.abort();
      await Promise.allSettled([loop]);
      expect(openCalls).toBe(0);
    }

    // 4. Stateless runner NEVER opens VFS runtime and NEVER writes stray files to CWD.
    {
      const { agent } = await makeMockStatusAgent(true);
      expect(agent.stateless).toBe(true);
      let openCalls = 0;
      const abort = new AbortController();
      const loop = runBridge(agent, () => {}, {
        signal: abort.signal,
        pause: () => Bun.sleep(20),
        idlePollEvery: 1,
        openVfsRuntime: async () => {
          openCalls++;
          throw new Error('should not be called for stateless runner');
        },
      });
      await Bun.sleep(150);
      abort.abort();
      await Promise.allSettled([loop]);
      expect(openCalls).toBe(0);
      expect(existsSync('members.json')).toBe(false);
      expect(existsSync('settings.json')).toBe(false);
      expect(existsSync('runner-alive.json')).toBe(false);
    }

    // 5. Exponential open backoff (50ms -> 100ms) AND bounded close deadline on shutdown!
    {
      const { agent } = await makeMockStatusAgent(false);
      const attemptTimes: number[] = [];
      const logs: string[] = [];
      let fakeNow = 10_000;
      let closeStarted = false;

      const stubRuntime = {
        storeKind: 'memory',
        engine: {
          isHost: false,
          keyring: { activeEpoch: 0 },
          getFrontierHash: async () => '0'.repeat(64),
          listDocs: () => [],
          onChange: () => () => {},
        },
        handleRpcRequest: async () => ({ ok: true, id: crypto.randomUUID(), op: 'vfs-list', status: 200, data: { roomId: agent.roomId, vfsCursor: 0, docs: [], activeEpoch: 0 } }),
        close: async () => {
          closeStarted = true;
          // Intentionally never resolves to prove bounded `vfsCloseDeadlineMs` prevents shutdown hang!
          await new Promise<void>(() => {});
        },
      } as unknown as BridgeVfsRuntime;

      const abort = new AbortController();
      const loop = runBridge(agent, line => logs.push(line), {
        vfsEnabled: true,
        signal: abort.signal,
        now: () => fakeNow,
        pause: async () => {
          fakeNow += 15;
          await Bun.sleep(10);
        },
        idlePollEvery: 1,
        vfsOpenBackoffBaseMs: 50,
        vfsCloseDeadlineMs: 80,
        openVfsRuntime: async () => {
          attemptTimes.push(fakeNow);
          if (attemptTimes.length <= 2) {
            throw new Error(`transient open failure #${attemptTimes.length}`);
          }
          return stubRuntime;
        },
      });

      await waitFor(() => attemptTimes.length >= 3, 5_000, 15);
      // Gap 1 >= 50ms (base * 2^0), Gap 2 >= 100ms (base * 2^1).
      expect(attemptTimes[1]! - attemptTimes[0]!).toBeGreaterThanOrEqual(50);
      expect(attemptTimes[2]! - attemptTimes[1]!).toBeGreaterThanOrEqual(100);

      const closeAt = Date.now();
      abort.abort();
      await Promise.allSettled([loop]);
      const shutdownElapsed = Date.now() - closeAt;
      expect(closeStarted).toBe(true);
      expect(shutdownElapsed).toBeLessThan(2_000);
      expect(logs.some(l => l.includes('vfs close did not finish within'))).toBe(true);
    }
  }, 15_000);

  test('F5: runner restart preserves persistent vfsCursor and listenRemembering clamps stale high listen-cursor.json cleanly', async () => {
    const stack = startLoopbackStack();
    const roomId = crypto.randomUUID();
    const hostHome = makeTempDir('mr-f5-host-');
    const hostAgent = new BrowserAgent(hostHome, stack.origin, roomId, {
      person: { identityFile: join(hostHome, 'person-identity.json') },
    });
    const hostId = await hostAgent.ensureIdentity();
    const hostEnc = await hostAgent.encBinding();
    await hostAgent.command('create', { title: 'F5 Cursor Room', name: 'Alice', label: 'Host', ...hostEnc });
    writeFileSync(join(hostAgent.dir, 'room.json'), JSON.stringify({ origin: stack.origin, roomId, hostPin: hostId.id.slice(0, 32) }), { mode: 0o600 });

    const startHostRunner = () => {
      const abort = new AbortController();
      const loop = runBridge(hostAgent, () => {}, {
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

    // Run 1: bootstrap Epoch 1, write two docs -> cursor >= 2.
    let stopRunner = startHostRunner();
    cleanups.push(async () => { await stopRunner(); });

    await waitFor(async () => {
      try {
        const list = await vfsRpcCall<VfsListReplyData>(hostAgent, { op: 'vfs-list' }, { timeoutMs: 2_000 });
        return list.activeEpoch >= 1;
      } catch {
        return false;
      }
    });

    await vfsRpcCall(hostAgent, { op: 'vfs-write', id: crypto.randomUUID(), nodeIdOrPath: 'doc-1.md', content: 'v1' });
    await vfsRpcCall(hostAgent, { op: 'vfs-write', id: crypto.randomUUID(), nodeIdOrPath: 'doc-2.md', content: 'v2' });
    const changesBefore = await vfsRpcCall<VfsChangesReplyData>(hostAgent, { op: 'vfs-changes', afterCursor: 0 });
    expect(changesBefore.cursor).toBeGreaterThanOrEqual(2);

    // Stop runner 1 cleanly, then restart runner 2 on the SAME room directory.
    await stopRunner();
    stopRunner = startHostRunner();

    await waitFor(async () => {
      try {
        const list = await vfsRpcCall<VfsListReplyData>(hostAgent, { op: 'vfs-list' }, { timeoutMs: 2_000 });
        return list.activeEpoch >= 1;
      } catch {
        return false;
      }
    });

    // Cursor MUST persist across restart (never reset to 0!) and advance strictly on new write.
    const listAfterRestart = await vfsRpcCall<VfsListReplyData>(hostAgent, { op: 'vfs-list' });
    expect(listAfterRestart.vfsCursor).toBe(changesBefore.cursor);

    await vfsRpcCall(hostAgent, { op: 'vfs-write', id: crypto.randomUUID(), nodeIdOrPath: 'doc-3.md', content: 'v3' });
    const changesAfter = await vfsRpcCall<VfsChangesReplyData>(hostAgent, { op: 'vfs-changes', afterCursor: changesBefore.cursor });
    expect(changesAfter.cursor).toBeGreaterThan(changesBefore.cursor);
    expect(changesAfter.events.some(e => e.path === 'doc-3.md')).toBe(true);

    // Simulate a stale/corrupted `listen-cursor.json` whose `vfsAfter` jumped ahead (9999).
    hostAgent.saveListenCursor({ boardAfter: 0, decisionsAfter: 0, vfsAfter: 9999 });
    const resynced = await listenRemembering(hostAgent, 1, { fromStart: false }) as {
      state: string;
      vfsCursor?: number;
      vfsChanges?: Array<{ path?: string }>;
    };
    // Because there are no messages yet, `listen` may return timeout; write one message to wake `listen` and trigger passive VFS resync clamp!
    void resynced;
    const wakeMsgId = crypto.randomUUID();
    await sendBrowser(hostAgent, 'Sync check', undefined, wakeMsgId);
    await waitFor(() => hostAgent.messages().some(m => m.packet.body.id === wakeMsgId));
    hostAgent.saveListenCursor({ boardAfter: 0, decisionsAfter: 0, vfsAfter: 9999 });

    const woke = await listenRemembering(hostAgent, 1) as {
      state: string;
      vfsCursor?: number;
      vfsChanges?: Array<{ path?: string }>;
    };
    expect(woke.state).toBe('history');
    expect(woke.vfsCursor).toBe(changesAfter.cursor);
    expect(woke.vfsChanges?.some(c => c.path === 'doc-3.md')).toBe(true);
    // Persisted `listen-cursor.json` MUST be clamped down from 9999 to `changesAfter.cursor`!
    const savedCursor = JSON.parse(readFileSync(join(hostAgent.dir, 'live', 'listen-cursor.json'), 'utf8')) as { vfsAfter?: number };
    expect(savedCursor.vfsAfter).toBe(changesAfter.cursor);
  }, 20_000);

  test('F7: poison VFS outbox item gets 500 VFS_INTERNAL_ERROR reply, is unlinked, and does not block subsequent outbox items', async () => {
    const roomId = crypto.randomUUID();
    const memberId = crypto.randomUUID();
    const home = makeTempDir('mr-f7-');
    const agent = new BrowserAgent(home, 'http://127.0.0.1:1', roomId);
    (agent as unknown as { command: (action: string, payload?: unknown) => Promise<unknown> }).command = async action => {
      if (action === 'status') {
        return {
          roomId,
          memberId,
          ownerId: memberId,
          epoch: 'one',
          members: [{ id: memberId, name: 'Bot', role: 'agent' }],
          devices: [],
          settings: { floor: 'open' },
        };
      }
      return {};
    };

    const poisonId = crypto.randomUUID();
    const goodId = crypto.randomUUID();
    const stubRuntime = {
      storeKind: 'memory',
      engine: {
        isHost: false,
        keyring: { activeEpoch: 1 },
        getFrontierHash: async () => '0'.repeat(64),
        listDocs: () => [],
        onChange: () => () => {},
      },
      handleRpcRequest: async (raw: { id?: string; op?: string }) => {
        if (raw.id === poisonId) {
          throw new Error('simulated poison crash');
        }
        return {
          ok: true,
          id: raw.id ?? goodId,
          op: 'vfs-list',
          status: 200,
          data: { roomId, vfsCursor: 3, docs: [], activeEpoch: 1 },
        };
      },
      close: async () => {},
    } as unknown as BridgeVfsRuntime;

    const abort = new AbortController();
    const loop = runBridge(agent, () => {}, {
      vfsEnabled: true,
      signal: abort.signal,
      pause: () => Bun.sleep(25),
      idlePollEvery: 1,
      openVfsRuntime: async () => stubRuntime,
    });
    cleanups.push(async () => {
      abort.abort();
      await Promise.allSettled([loop]);
    });

    // Queue poison query first, followed by a healthy query.
    const poisonHandle = writeVfsRpcQuery(agent.dir, { id: poisonId, op: 'vfs-list' });
    const goodHandle = writeVfsRpcQuery(agent.dir, { id: goodId, op: 'vfs-list' });

    const [poisonReply, goodReply] = await Promise.all([
      awaitVfsRpcReply(agent.dir, poisonId, { timeoutMs: 6_000, pollMs: 15 }),
      awaitVfsRpcReply<VfsListReplyData>(agent.dir, goodId, { timeoutMs: 6_000, pollMs: 15 }),
    ]);

    expect(poisonReply.ok).toBe(false);
    if (!poisonReply.ok) {
      expect(poisonReply.status).toBe(500);
      expect(poisonReply.code).toBe('VFS_INTERNAL_ERROR');
      expect(poisonReply.error).toContain('simulated poison crash');
    }
    expect(goodReply.ok).toBe(true);
    if (goodReply.ok) {
      expect(goodReply.data.vfsCursor).toBe(3);
    }
    expect(existsSync(poisonHandle.filePath)).toBe(false);
    expect(existsSync(goodHandle.filePath)).toBe(false);
  }, 15_000);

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
