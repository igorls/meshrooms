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
  FIRST_LISTEN_GRACE_MS,
  LISTEN_POLL_MS,
  LISTEN_TIMING,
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

describe('Bridge Room VFS lifecycle (confined wake, F3, F4, shared store, F5, F7)', () => {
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

  test('a runner that shares its process: its store opens outside the pass, one turn at a time, and one that opens after the runner ended is closed', async () => {
    const roomId = crypto.randomUUID(), memberId = crypto.randomUUID();
    const agent = new BrowserAgent(makeTempDir('mr-hosted-vfs-'), 'http://127.0.0.1:1', roomId);
    (agent as unknown as { command: (action: string) => Promise<unknown> }).command = async action => action === 'status'
      ? { roomId, memberId, ownerId: memberId, epoch: 'one', members: [{ id: memberId, name: 'Bot', role: 'agent' }], devices: [], settings: { floor: 'humans-first' } }
      : {};
    const stub = (closed: { count: number }) => ({
      storeKind: 'memory',
      engine: { isHost: false, keyring: { activeEpoch: 0 }, getFrontierHash: async () => '0'.repeat(64), listDocs: () => [], onChange: () => () => {} },
      handleRpcRequest: async () => ({ ok: true }),
      close: async () => { closed.count++; },
    }) as unknown as BridgeVfsRuntime;

    // The turn is taken by someone else: no open, and the pass goes on.
    {
      let opens = 0, asked = 0;
      const abort = new AbortController();
      const loop = runBridge(agent, () => {}, { vfsEnabled: true, signal: abort.signal, pause: () => Bun.sleep(10), idlePollEvery: 1,
        vfsOpenTurn: () => { asked++; return undefined; },
        openVfsRuntime: async () => { opens++; return stub({ count: 0 }); } });
      await waitFor(() => asked >= 3, 5_000, 10);
      abort.abort();
      await Promise.allSettled([loop]);
      expect(opens).toBe(0);
    }

    // An open slower than the runner: the runner ends (its pass never waited on it), and the store, once open, is closed
    // and its turn given back.
    {
      const closed = { count: 0 }, logs: string[] = [];
      let finishOpen!: () => void, opened = 0, held = 0, released = 0;
      const abort = new AbortController();
      const loop = runBridge(agent, line => logs.push(line), { vfsEnabled: true, signal: abort.signal, pause: () => Bun.sleep(10), idlePollEvery: 1,
        vfsOpenTurn: () => { held++; return () => { released++; }; },
        openVfsRuntime: async () => { opened++; await new Promise<void>(done => { finishOpen = done; }); return stub(closed); } });
      await waitFor(() => opened === 1, 5_000, 10);
      // Passes go on while it opens: not taken for a step that never finishes, and not opened twice.
      await Bun.sleep(100);
      expect(opened).toBe(1);
      expect(held).toBe(1);
      abort.abort();
      await Promise.allSettled([loop]);
      expect(closed.count).toBe(0);
      finishOpen();
      await waitFor(() => closed.count === 1, 5_000, 10);
      expect(released).toBe(1);
      expect(logs.some(l => l.includes('vfs:') && l.includes('opened'))).toBe(false);
    }

    // An open still in flight when the runner retires that finishes within vfsCloseDeadlineMs is awaited by retireAll
    // so its store is closed and vfsOpenTurn released BEFORE runBridge resolves (no lock collision on replacement).
    {
      const closed = { count: 0 };
      let opened = 0, released = 0;
      const abort = new AbortController();
      const loop = runBridge(agent, () => {}, {
        vfsEnabled: true,
        vfsCloseDeadlineMs: 2_000,
        signal: abort.signal,
        pause: () => Bun.sleep(10),
        idlePollEvery: 1,
        vfsOpenTurn: () => () => { released++; },
        openVfsRuntime: async () => {
          opened++;
          await Bun.sleep(120);
          return stub(closed);
        },
      });
      await waitFor(() => opened === 1, 5_000, 10);
      abort.abort();
      await Promise.allSettled([loop]);
      expect(closed.count).toBe(1);
      expect(released).toBe(1);
    }
  }, 20_000);

  test('a relay client made after the runner ended is stopped, never started', async () => {
    const roomId = crypto.randomUUID(), memberId = crypto.randomUUID();
    const agent = new BrowserAgent(makeTempDir('mr-hosted-relay-'), 'http://127.0.0.1:1', roomId);
    (agent as unknown as { command: (action: string) => Promise<unknown> }).command = async action => action === 'status'
      ? { roomId, memberId, ownerId: memberId, epoch: 'one', relayUrl: 'ws://127.0.0.1:1/relay', members: [{ id: memberId, name: 'Bot', role: 'agent' }], devices: [], settings: { floor: 'humans-first' } }
      : {};
    let made = 0, started = 0, stopped = 0, finish!: () => void;
    (agent as unknown as { createRelayClient: () => Promise<unknown> }).createRelayClient = async () => {
      made++;
      await new Promise<void>(done => { finish = done; });
      return { start: () => { started++; }, stop: () => { stopped++; }, watchStatus: () => {}, statusLive: false };
    };
    const abort = new AbortController();
    const loop = runBridge(agent, () => {}, { vfsEnabled: false, signal: abort.signal, pause: () => Bun.sleep(10), idlePollEvery: 1 });
    await waitFor(() => made === 1, 5_000, 10);
    abort.abort();
    await Promise.allSettled([loop]);
    finish();
    await waitFor(() => stopped === 1, 5_000, 10);
    expect(started).toBe(0);
  }, 20_000);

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
    expect(FIRST_LISTEN_GRACE_MS).toBe(3_000);
    expect(LISTEN_POLL_MS).toBe(500);
    const savedListenTiming = { ...LISTEN_TIMING };
    LISTEN_TIMING.firstListenGraceMs = 150;
    LISTEN_TIMING.pollMs = 20;
    try {
      hostAgent.saveListenCursor({ boardAfter: 0, decisionsAfter: 0, vfsAfter: 9999 });
      const resynced = await listenRemembering(hostAgent, 0.1, { fromStart: false }) as {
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

      const woke = await listenRemembering(hostAgent, 0.2) as {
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
    } finally {
      Object.assign(LISTEN_TIMING, savedListenTiming);
    }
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
});
