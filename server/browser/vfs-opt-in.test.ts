import { afterEach, expect, test } from 'bun:test';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentCli } from '../agent-cli';
import { BrowserAgent, RUNNER_ALIVE, fetchPassiveVfsChanges, vfsOptedIn, vfsRpcCall } from '../browser-agent';
import { handleMessage } from '../mcp';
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

test('the Room VFS is opt-in: on only with MESHROOMS_VFS=1', () => {
  expect(vfsOptedIn({})).toBe(false);
  expect(vfsOptedIn({ MESHROOMS_VFS: '0' })).toBe(false);
  expect(vfsOptedIn({ MESHROOMS_VFS: 'true' })).toBe(false);
  expect(vfsOptedIn({ MESHROOMS_VFS: '1' })).toBe(true);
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
  expect(caught?.message).toContain('opt-in');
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

test('A-4: VFS_DISABLED refusals carry anti-retry opt-in wording across RPC, CLI, and MCP', async () => {
  expect(VFS_DISABLED_MESSAGE).toContain('opt-in');
  expect(VFS_DISABLED_MESSAGE).toContain('MESHROOMS_VFS=1');
  expect(VFS_DISABLED_MESSAGE).toContain('Do not retry; tell the person if they need it.');

  const reply = vfsDisabledReply(crypto.randomUUID(), 'vfs-list');
  expect(reply.code).toBe('VFS_DISABLED');
  expect(reply.status).toBe(403);
  expect(reply.error).toContain('opt-in');
  expect(reply.error).toContain('Do not retry');

  const mcpRes: any = await handleMessage(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'vfs-list', arguments: {} } },
    { room: crypto.randomUUID(), vfsEnabled: false },
  );
  expect(mcpRes.result.isError).toBe(true);
  const body = JSON.parse(mcpRes.result.content[0].text);
  expect(body.code).toBe('VFS_DISABLED');
  expect(body.message).toContain('opt-in');
  expect(body.message).toContain('Do not retry');
});

test('A-4: help omits vfs-* commands when VFS is off and lists all 8 when MESHROOMS_VFS=1', async () => {
  const vfsCmds = ['vfs-list', 'vfs-read', 'vfs-write', 'vfs-patch', 'vfs-history', 'vfs-diff', 'vfs-revert', 'vfs-delete'];
  const savedVfs = process.env.MESHROOMS_VFS;
  const savedHome = process.env.MESHROOMS_AGENT_HOME;
  const isolatedHome = testDirectory('vfs-help-home');
  cleanups.push(isolatedHome.cleanup);
  try {
    process.env.MESHROOMS_AGENT_HOME = isolatedHome.path;
    delete process.env.MESHROOMS_VFS;
    const offHelp = (await agentCli(['help'])) as { usage: string[]; rules: string };
    const offText = offHelp.usage.join('\n');
    for (const cmd of vfsCmds) expect(offText).not.toContain(`${cmd} `);
    expect(offHelp.rules).not.toContain('VFS documents');

    process.env.MESHROOMS_VFS = '1';
    const onHelp = (await agentCli(['help'])) as { usage: string[]; rules: string };
    const onText = onHelp.usage.join('\n');
    for (const cmd of vfsCmds) expect(onText).toContain(`${cmd} `);
    expect(onHelp.rules).toContain('VFS documents');
  } finally {
    if (savedVfs === undefined) delete process.env.MESHROOMS_VFS; else process.env.MESHROOMS_VFS = savedVfs;
    if (savedHome === undefined) delete process.env.MESHROOMS_AGENT_HOME; else process.env.MESHROOMS_AGENT_HOME = savedHome;
  }
});

test('A-4: agent-join.md states Room VFS is opt-in / off by default and does not claim reads are unconditionally allowed', () => {
  const doc = readFileSync(join(import.meta.dir, 'agent-join.md'), 'utf8');
  expect(doc).toMatch(/Room VFS.*opt-in/i);
  expect(doc).toMatch(/off by default/i);
  expect(doc).toContain('VFS_DISABLED');
  expect(doc).toMatch(/do not retry/i);
  expect(doc).not.toContain('Read commands are always allowed');
});
