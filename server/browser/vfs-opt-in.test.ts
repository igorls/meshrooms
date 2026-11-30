import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentCli, buildBridgeProcessSpec, configuredVfsEnabled, resolveWakeVfsEnabled, wakeGuard, watchBindingVfsFields } from '../agent-cli';
import { WATCH_CONFIG } from '../agent-watch';
import { BrowserAgent, DEFAULT_VFS_ENABLED, RUNNER_ALIVE, fetchPassiveVfsChanges, isVfsEnabledForAgent, parseVfsEnv, resolveVfsEnabled, runBridge, vfsRpcCall, writeVfsConfig } from '../browser-agent';
import { effectiveMcpVfsEnabled, handleMessage } from '../mcp';
import { openBridgeVfsRuntime } from '../vfs-runtime';
import { testDirectory } from '../test-directory';
import { VFS_DISABLED_MESSAGE, vfsDisabledReply } from '../vfs-rpc';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function agentWithProof(proof: Record<string, unknown> | undefined) {
  const dir = testDirectory('vfs-opt-in');
  cleanups.push(dir.cleanup);
  const agent = new BrowserAgent(dir.path, 'http://127.0.0.1:1', crypto.randomUUID());
  const now = Date.now();
  if (proof) writeFileSync(join(agent.dir, RUNNER_ALIVE), JSON.stringify({ pid: process.pid, at: now, startedAt: now, loopAt: now, ...proof }));
  return agent;
}

test('the Room VFS is enabled by default and can be explicitly disabled via env or config', () => {
  expect(DEFAULT_VFS_ENABLED).toBe(true);
  expect(resolveVfsEnabled({ env: {} })).toBe(true);
  expect(resolveVfsEnabled({ env: { MESHROOMS_VFS: '0' } })).toBe(false);
  expect(resolveVfsEnabled({ env: { MESHROOMS_VFS: 'false' } })).toBe(false);
  expect(resolveVfsEnabled({ env: { MESHROOMS_VFS: 'off' } })).toBe(false);
  expect(resolveVfsEnabled({ env: { MESHROOMS_VFS: 'no' } })).toBe(false);
  expect(resolveVfsEnabled({ env: { MESHROOMS_VFS: '1' } })).toBe(true);
  expect(parseVfsEnv({})).toBeUndefined();
  expect(parseVfsEnv({ MESHROOMS_VFS: '0' })).toBe(false);
  expect(parseVfsEnv({ MESHROOMS_VFS: 'true' })).toBeUndefined();
  expect(parseVfsEnv({ MESHROOMS_VFS: '1' })).toBe(true);
});

test('a live runner without the VFS gets vfs-* refused at once, never a timeout, and listen asks it nothing', async () => {
  const agent = agentWithProof({});
  const started = Date.now();
  let caught: (Error & { code?: string; status?: number }) | undefined;
  try {
    await vfsRpcCall(agent, { op: 'vfs-list' } as never, { timeoutMs: 10_000 });
  } catch (err) {
    caught = err as Error & { code?: string; status?: number };
  }
  expect(caught).toMatchObject({ code: 'VFS_DISABLED', status: 403 });
  expect(caught?.message).toContain('disabled');
  expect(caught?.message).toContain('Do not retry');
  expect(caught?.message).toContain('tell the person');
  expect(Date.now() - started).toBeLessThan(1_000);
  // Nothing was queued for a runner that would never answer it.
  const outbox = join(agent.dir, 'outbox');
  expect((() => { try { return readdirSync(outbox).filter(f => f.endsWith('.json')); } catch { return []; } })()).toEqual([]);
  expect(await fetchPassiveVfsChanges(agent, 0, 2_000)).toBeUndefined();
  expect(Date.now() - started).toBeLessThan(1_500);
});

test('a live runner with the VFS on still takes the request (it waits for the runner\'s answer)', async () => {
  const agent = agentWithProof({ vfs: true });
  await expect(vfsRpcCall(agent, { op: 'vfs-list' } as never, { timeoutMs: 200 })).rejects.not.toMatchObject({ code: 'VFS_DISABLED' });
});

test('A-4: VFS_DISABLED refusals carry anti-retry wording across RPC, CLI, and MCP', async () => {
  expect(VFS_DISABLED_MESSAGE).toContain('disabled');
  expect(VFS_DISABLED_MESSAGE).toContain('MESHROOMS_VFS=0');
  expect(VFS_DISABLED_MESSAGE).toContain('--no-vfs');
  expect(VFS_DISABLED_MESSAGE).toContain('Do not retry; tell the person if they need it.');

  const reply = vfsDisabledReply(crypto.randomUUID(), 'vfs-list');
  expect(reply.code).toBe('VFS_DISABLED');
  expect(reply.status).toBe(403);
  expect(reply.error).toContain('disabled');
  expect(reply.error).toContain('Do not retry');

  const mcpRes: any = await handleMessage(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'vfs-list', arguments: {} } },
    { room: crypto.randomUUID(), vfsEnabled: false },
  );
  expect(mcpRes.result.isError).toBe(true);
  const body = JSON.parse(mcpRes.result.content[0].text);
  expect(body.code).toBe('VFS_DISABLED');
  expect(body.message).toContain('disabled');
  expect(body.message).toContain('Do not retry');
});

test('A-4: help lists all 8 vfs-* commands by default and omits them when MESHROOMS_VFS=0', async () => {
  const vfsCmds = ['vfs-list', 'vfs-read', 'vfs-write', 'vfs-patch', 'vfs-history', 'vfs-diff', 'vfs-revert', 'vfs-delete'];
  const savedVfs = process.env.MESHROOMS_VFS;
  const savedHome = process.env.MESHROOMS_AGENT_HOME;
  const isolatedHome = testDirectory('vfs-help-home');
  cleanups.push(isolatedHome.cleanup);
  try {
    process.env.MESHROOMS_AGENT_HOME = isolatedHome.path;
    delete process.env.MESHROOMS_VFS;
    const defaultHelp = (await agentCli(['help'])) as { usage: string[]; rules: string };
    const defaultText = defaultHelp.usage.join('\n');
    for (const cmd of vfsCmds) expect(defaultText).toContain(`${cmd} `);
    expect(defaultHelp.rules).toContain('VFS documents');

    process.env.MESHROOMS_VFS = '0';
    const offHelp = (await agentCli(['help'])) as { usage: string[]; rules: string };
    const offText = offHelp.usage.join('\n');
    for (const cmd of vfsCmds) expect(offText).not.toContain(`${cmd} `);
    expect(offHelp.rules).not.toContain('VFS documents');
  } finally {
    if (savedVfs === undefined) delete process.env.MESHROOMS_VFS; else process.env.MESHROOMS_VFS = savedVfs;
    if (savedHome === undefined) delete process.env.MESHROOMS_AGENT_HOME; else process.env.MESHROOMS_AGENT_HOME = savedHome;
  }
});

test('A-4: agent-join.md states Room VFS is enabled by default with opt-out and does not claim reads are unconditionally allowed', () => {
  const doc = readFileSync(join(import.meta.dir, 'agent-join.md'), 'utf8');
  expect(doc).toMatch(/Room VFS.*enabled by default/i);
  expect(doc).toContain('--no-vfs');
  expect(doc).toContain('MESHROOMS_VFS=0');
  expect(doc).toContain('VFS_DISABLED');
  expect(doc).toMatch(/do not retry/i);
  expect(doc).not.toContain('Read commands are always allowed');
});

test('PR #226-1: buildBridgeProcessSpec passes --vfs + MESHROOMS_VFS=1 by default and --no-vfs + MESHROOMS_VFS=0 on explicit opt-out', () => {
  const dir = testDirectory('vfs-bridge-spec');
  cleanups.push(dir.cleanup);
  const roomId = crypto.randomUUID();
  const roomDir = join(dir.path, 'rooms', roomId);
  mkdirSync(roomDir, { recursive: true });
  const folder = { dir: roomDir, roomId, person: false };
  const target = { script: '/bin/meshrooms.js', version: '0.2.0', source: 'installed' as const };

  const defaultSpec = buildBridgeProcessSpec(folder, target, 'run', {});
  expect(defaultSpec.vfsEnabled).toBe(true);
  expect(defaultSpec.args).toContain('--vfs');
  expect(defaultSpec.args).not.toContain('--no-vfs');
  expect(defaultSpec.env.MESHROOMS_VFS).toBe('1');

  const optOutSpec = buildBridgeProcessSpec(folder, target, 'run', { MESHROOMS_VFS: '0' });
  expect(optOutSpec.vfsEnabled).toBe(false);
  expect(optOutSpec.args).toContain('--no-vfs');
  expect(optOutSpec.args).not.toContain('--vfs');
  expect(optOutSpec.env.MESHROOMS_VFS).toBe('0');

  writeVfsConfig(roomDir, false);
  const cfgOffSpec = buildBridgeProcessSpec(folder, target, 'person-run', {});
  expect(cfgOffSpec.vfsEnabled).toBe(false);
  expect(cfgOffSpec.args).toContain('--no-vfs');
  expect(cfgOffSpec.env.MESHROOMS_VFS).toBe('0');
});

test('PR #226-2: legacy { noVfs: true } binding inherits default-on VFS while explicit { noVfs: true, noVfsExplicit: true } disables it', () => {
  const dir = testDirectory('vfs-legacy-binding');
  cleanups.push(dir.cleanup);
  const roomId = crypto.randomUUID();
  const roomDir = join(dir.path, 'rooms', roomId);
  mkdirSync(roomDir, { recursive: true });

  // Bare legacy binding written before VFS became default-on -> upgrades cleanly to enabled!
  writeFileSync(join(roomDir, WATCH_CONFIG), JSON.stringify({ roomId, harness: 'claude', noVfs: true, enabled: true }));
  expect(configuredVfsEnabled(roomDir, dir.path, {})).toBe(true);

  // Explicit opt-out binding -> disables VFS!
  writeFileSync(join(roomDir, WATCH_CONFIG), JSON.stringify({ roomId, harness: 'claude', noVfs: true, noVfsExplicit: true, enabled: true }));
  expect(configuredVfsEnabled(roomDir, dir.path, {})).toBe(false);
});

test('PR #226-3: wake-level resolveWakeVfsEnabled matches runner precedence (env > room config > explicit binding > default) and fails closed on runner proof false', () => {
  const dir = testDirectory('vfs-wake-precedence');
  cleanups.push(dir.cleanup);
  const roomId = crypto.randomUUID();
  const roomDir = join(dir.path, 'rooms', roomId);
  mkdirSync(roomDir, { recursive: true });

  const explicitOffBinding = { agentHome: dir.path, noVfs: true, noVfsExplicit: true };
  const legacyOffBinding = { agentHome: dir.path, noVfs: true };

  // Legacy binding gets default-on
  expect(resolveWakeVfsEnabled(legacyOffBinding, roomDir, {})).toBe(true);
  // Explicit binding opt-out disables VFS when no env or room config overrides it
  expect(resolveWakeVfsEnabled(explicitOffBinding, roomDir, {})).toBe(false);
  // Room vfs-config.json beats explicit binding opt-out
  writeVfsConfig(roomDir, true);
  expect(resolveWakeVfsEnabled(explicitOffBinding, roomDir, {})).toBe(true);
  // MESHROOMS_VFS=0 beats room vfs-config.json=true
  expect(resolveWakeVfsEnabled(explicitOffBinding, roomDir, { MESHROOMS_VFS: '0' })).toBe(false);
  // MESHROOMS_VFS=1 beats room vfs-config.json=false and explicit binding opt-out
  writeVfsConfig(roomDir, false);
  expect(resolveWakeVfsEnabled(explicitOffBinding, roomDir, { MESHROOMS_VFS: '1' })).toBe(true);

  // Live runner proof vfsEnabled: true permits wake VFS
  writeFileSync(join(roomDir, RUNNER_ALIVE), JSON.stringify({ pid: process.pid, at: Date.now(), vfsEnabled: true }));
  expect(resolveWakeVfsEnabled(explicitOffBinding, roomDir, { MESHROOMS_VFS: '1' })).toBe(true);
  // Live runner proof vfsEnabled: false ALWAYS fails closed (even when env/config say true!)
  writeFileSync(join(roomDir, RUNNER_ALIVE), JSON.stringify({ pid: process.pid, at: Date.now(), vfsEnabled: false }));
  expect(resolveWakeVfsEnabled(legacyOffBinding, roomDir, { MESHROOMS_VFS: '1' })).toBe(false);
});

test('PR #226-5: runner VFS open failure returns sanitized 503 VFS_STORAGE_CLOSED (<1s, no host path), does not stall listen, and recovers cleanly on retry', async () => {
  const dir = testDirectory('vfs-open-fail-fast');
  cleanups.push(dir.cleanup);
  const roomId = crypto.randomUUID();
  const memberId = crypto.randomUUID();
  const abort = new AbortController();

  const agent = new BrowserAgent(dir.path, 'http://127.0.0.1:1', roomId);
  const id = await agent.ensureIdentity();
  // Stub agent.command('status') to return an admitted status with zero network calls.
  (agent as any).command = async (action: string) => {
    if (action === 'status') {
      return {
        roomId,
        title: 'Fail-Fast VFS Room',
        epoch: 'e1',
        hostOnline: true,
        deviceId: id.id,
        memberId,
        ownerId: memberId,
        members: [{ id: memberId, name: 'Agent', role: 'agent' }],
        devices: [{ id: id.id, publicKey: id.publicKey, label: 'Agent', memberId, admittedAt: 1, session: 's-1' }],
      };
    }
    return {};
  };

  let openAttempts = 0;
  let allowOpen = false;
  const runnerDone = runBridge(agent, () => {}, {
    vfsEnabled: true,
    pause: async () => { await Bun.sleep(20); },
    signal: abort.signal,
    vfsOpenBackoffBaseMs: 50,
    openVfsRuntime: async opts => {
      openAttempts++;
      if (!allowOpen) {
        throw new Error('/var/private-room/vfs/room.db: disk full');
      }
      return openBridgeVfsRuntime(opts);
    },
  });

  try {
    // Wait until runner has attempted (and failed) opening VFS and published runner-alive.json.
    const deadline = Date.now() + 3_000;
    while (openAttempts === 0 && Date.now() < deadline) await Bun.sleep(20);
    expect(openAttempts).toBeGreaterThanOrEqual(1);

    const startedRpc = Date.now();
    let caught: (Error & { code?: string; status?: number }) | undefined;
    try {
      await vfsRpcCall(agent, { op: 'vfs-list' } as never, { timeoutMs: 10_000 });
    } catch (err) {
      caught = err as Error & { code?: string; status?: number };
    }
    const rpcElapsed = Date.now() - startedRpc;
    expect(caught).toMatchObject({ code: 'VFS_STORAGE_CLOSED', status: 503 });
    expect(caught?.message).toContain('Do not retry');
    // Must NEVER leak local host paths or raw storage error text!
    expect(caught?.message).not.toContain('/var/private-room');
    expect(caught?.message).not.toContain('disk full');
    expect(rpcElapsed).toBeLessThan(1_000);

    // fetchPassiveVfsChanges must also resolve immediately without stalling for 1,000 ms!
    const startedPassive = Date.now();
    const passive = await fetchPassiveVfsChanges(agent, 0, 1_000);
    expect(passive).toBeUndefined();
    expect(Date.now() - startedPassive).toBeLessThan(500);

    // Retry recovery: allow openVfsRuntime to succeed -> vfsOpenError clears and vfs-list succeeds!
    allowOpen = true;
    let recovered: unknown;
    const recoverDeadline = Date.now() + 3_000;
    while (Date.now() < recoverDeadline) {
      try {
        recovered = await vfsRpcCall(agent, { op: 'vfs-list' } as never, { timeoutMs: 1_000 });
        break;
      } catch {
        await Bun.sleep(30);
      }
    }
    expect(recovered).toBeDefined();
  } finally {
    abort.abort();
    await runnerDone;
  }
});

test('Polish-2: watchBindingVfsFields persists explicit opt-out marker and upgrades legacy bindings', () => {
  const dir = testDirectory('vfs-watch-fields');
  cleanups.push(dir.cleanup);
  const roomDir = join(dir.path, 'browser-agents', crypto.randomUUID());
  mkdirSync(roomDir, { recursive: true });

  // Explicit --no-vfs persists both noVfs + noVfsExplicit.
  expect(watchBindingVfsFields({ roomDir, agentHome: dir.path, env: {}, explicitVfs: false }))
    .toEqual({ noVfs: true, noVfsExplicit: true });
  // Explicit MESHROOMS_VFS=0 persists both noVfs + noVfsExplicit.
  expect(watchBindingVfsFields({ roomDir, agentHome: dir.path, env: { MESHROOMS_VFS: '0' } }))
    .toEqual({ noVfs: true, noVfsExplicit: true });
  // Default and explicit --vfs omit both markers.
  expect(watchBindingVfsFields({ roomDir, agentHome: dir.path, env: {} })).toEqual({});
  expect(watchBindingVfsFields({ roomDir, agentHome: dir.path, env: {}, explicitVfs: true })).toEqual({});
  // Bare legacy { noVfs: true } upgrades cleanly (omits both markers).
  expect(watchBindingVfsFields({ roomDir, agentHome: dir.path, env: {}, priorBinding: { noVfs: true } })).toEqual({});
  // Existing explicit opt-out carries forward unless overridden.
  expect(watchBindingVfsFields({ roomDir, agentHome: dir.path, env: {}, priorBinding: { noVfs: true, noVfsExplicit: true } }))
    .toEqual({ noVfs: true, noVfsExplicit: true });
  expect(watchBindingVfsFields({ roomDir, agentHome: dir.path, env: {}, explicitVfs: true, priorBinding: { noVfs: true, noVfsExplicit: true } }))
    .toEqual({});
});

test('Polish-3: effectiveMcpVfsEnabled, isVfsEnabledForAgent, wakeGuard, and help agree on explicit binding opt-out vs legacy binding', async () => {
  const dir = testDirectory('vfs-binding-consistency');
  cleanups.push(dir.cleanup);
  const roomId = crypto.randomUUID();
  const roomDir = join(dir.path, 'browser-agents', roomId);
  const wakeDir = join(roomDir, 'wake');
  mkdirSync(wakeDir, { recursive: true });
  const agent = new BrowserAgent(dir.path, 'http://127.0.0.1:1', roomId);

  const savedVfs = process.env.MESHROOMS_VFS;
  const savedHome = process.env.MESHROOMS_AGENT_HOME;
  try {
    delete process.env.MESHROOMS_VFS;
    process.env.MESHROOMS_AGENT_HOME = dir.path;

    // 1. Bare legacy { noVfs: true } -> ALL FOUR treat VFS as ENABLED!
    writeFileSync(join(roomDir, WATCH_CONFIG), JSON.stringify({ roomId, harness: 'claude', noVfs: true, enabled: true }));
    expect(effectiveMcpVfsEnabled({ room: roomId, roomDir, agentHome: dir.path }, {})).toBe(true);
    expect(isVfsEnabledForAgent(agent, {})).toBe(true);
    expect(() => wakeGuard('vfs-list', { '--room': roomId }, [], { MESHROOMS_WAKE_ROOM: roomId, MESHROOMS_WAKE_DIR: wakeDir, MESHROOMS_AGENT_HOME: dir.path })).not.toThrow();
    const legacyHelp = (await agentCli(['help', '--room', roomId])) as { usage: string[] };
    expect(legacyHelp.usage.join('\n')).toContain('vfs-list ');

    // 2. Explicit { noVfs: true, noVfsExplicit: true } -> ALL FOUR treat VFS as DISABLED!
    writeFileSync(join(roomDir, WATCH_CONFIG), JSON.stringify({ roomId, harness: 'claude', noVfs: true, noVfsExplicit: true, enabled: true }));
    expect(effectiveMcpVfsEnabled({ room: roomId, roomDir, agentHome: dir.path }, {})).toBe(false);
    expect(isVfsEnabledForAgent(agent, {})).toBe(false);
    expect(() => wakeGuard('vfs-list', { '--room': roomId }, [], { MESHROOMS_WAKE_ROOM: roomId, MESHROOMS_WAKE_DIR: wakeDir, MESHROOMS_AGENT_HOME: dir.path })).toThrow(/disabled/i);
    const offHelp = (await agentCli(['help', '--room', roomId])) as { usage: string[] };
    expect(offHelp.usage.join('\n')).not.toContain('vfs-list ');

    // 3. MESHROOMS_VFS=1 overrides explicit binding opt-out across ALL FOUR!
    expect(effectiveMcpVfsEnabled({ room: roomId, roomDir, agentHome: dir.path }, { MESHROOMS_VFS: '1' })).toBe(true);
    expect(isVfsEnabledForAgent(agent, { MESHROOMS_VFS: '1' })).toBe(true);
    expect(() => wakeGuard('vfs-list', { '--room': roomId }, [], { MESHROOMS_WAKE_ROOM: roomId, MESHROOMS_WAKE_DIR: wakeDir, MESHROOMS_AGENT_HOME: dir.path, MESHROOMS_VFS: '1' })).not.toThrow();
    process.env.MESHROOMS_VFS = '1';
    const envOnHelp = (await agentCli(['help', '--room', roomId])) as { usage: string[] };
    expect(envOnHelp.usage.join('\n')).toContain('vfs-list ');
    delete process.env.MESHROOMS_VFS;

    // 4. Room vfs-config.json: true overrides explicit binding opt-out across ALL FOUR!
    writeVfsConfig(roomDir, true);
    expect(effectiveMcpVfsEnabled({ room: roomId, roomDir, agentHome: dir.path }, {})).toBe(true);
    expect(isVfsEnabledForAgent(agent, {})).toBe(true);
    expect(() => wakeGuard('vfs-list', { '--room': roomId }, [], { MESHROOMS_WAKE_ROOM: roomId, MESHROOMS_WAKE_DIR: wakeDir, MESHROOMS_AGENT_HOME: dir.path })).not.toThrow();
    const cfgOnHelp = (await agentCli(['help', '--room', roomId])) as { usage: string[] };
    expect(cfgOnHelp.usage.join('\n')).toContain('vfs-list ');
  } finally {
    if (savedVfs === undefined) delete process.env.MESHROOMS_VFS; else process.env.MESHROOMS_VFS = savedVfs;
    if (savedHome === undefined) delete process.env.MESHROOMS_AGENT_HOME; else process.env.MESHROOMS_AGENT_HOME = savedHome;
  }
});
