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
});
