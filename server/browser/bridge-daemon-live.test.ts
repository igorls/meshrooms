/**
 * Real-daemon singleton, stop, crash lock takeover, and stale-heartbeat takeover E2E test
 * (split from server/browser/bridge-daemon.test.ts for parallel execution).
 */
import { afterEach, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentCli } from '../agent-cli';
import { DAEMON_LOCK, DAEMON_LOG, DAEMON_RECORD, readDaemonRecord, runningDaemon } from '../agent-daemon';
import { processRuns } from './fake-runner';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
const tempDir = () => { const dir = mkdtempSync(join(realpathSync(tmpdir()), 'mr-bridge-daemon-live-')); dirs.push(dir); return dir; };

async function inFolders<T>(dir: string, work: () => Promise<T>) {
  const keys = ['MESHROOMS_AGENT_HOME', 'MESHROOMS_AGENT_REGISTRY', 'MESHROOMS_DAEMON_DIR'] as const;
  const saved = keys.map(key => process.env[key]);
  process.env.MESHROOMS_AGENT_HOME = join(dir, 'agents'); process.env.MESHROOMS_AGENT_REGISTRY = join(dir, 'agent-homes.json'); delete process.env.MESHROOMS_DAEMON_DIR;
  try { return await work(); } finally { keys.forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]; }); }
}

test('the real daemon: one per user, seen by status, stopped by stop, and a crashed one\'s lock taken over by the next', async () => {
  const dir = tempDir(), registry = join(dir, 'agent-homes.json'), daemon = join(dir, 'daemon');
  writeFileSync(registry, '[]');
  // MESHROOMS_LOCAL_PORT 0: the daemon's local API takes a free port, never the real one (4310).
  const env: Record<string, string | undefined> = { ...process.env, MESHROOMS_AGENT_REGISTRY: registry, MESHROOMS_AGENT_HOME: join(dir, 'agents'), MESHROOMS_LOCAL_PORT: '0' };
  delete env.MESHROOMS_DAEMON_DIR;
  const cli = join(import.meta.dir, '..', 'agent-cli.ts');
  const pids: number[] = [];
  const spawnDaemon = () => {
    const child = spawn(process.execPath, [cli, 'daemon', 'run'], { env, stdio: 'ignore', detached: true, windowsHide: true });
    child.unref(); pids.push(child.pid!); return child.pid!;
  };
  const until = async <T>(look: () => T | undefined) => { for (const by = Date.now() + 30_000; Date.now() < by; await Bun.sleep(100)) { const seen = look(); if (seen) return seen; } throw new Error('timed out'); };
  try {
    const first = spawnDaemon();
    await until(() => runningDaemon(processRuns, daemon)?.pid === first);
    await inFolders(dir, async () => {
      expect(await agentCli(['daemon', 'status'])).toMatchObject({ running: true, pid: first, rooms: [] });
    });
    // A second one finds the lock held and leaves.
    const second = spawnDaemon();
    await until(() => !processRuns(second) || undefined);
    expect(processRuns(first)).toBe(true);
    // A crash leaves the lock behind; the next daemon takes it over.
    process.kill(first, 'SIGKILL');
    await until(() => !processRuns(first) || undefined);
    const third = spawnDaemon();
    await until(() => runningDaemon(processRuns, daemon)?.pid === third);
    // It knows the one before it crashed, reads stop requests, and (run by hand) nothing starts it again after a crash.
    expect(runningDaemon(processRuns, daemon)).toMatchObject({ stopRequests: true, crashRestart: 'none', previousEnd: expect.stringContaining(`pid ${first},`) });
    expect(runningDaemon(processRuns, daemon)!.previousEnd).toContain('ended without stopping');
    await inFolders(dir, async () => {
      // Asked, not killed: it ends by itself (on Windows a kill would end it before it records anything), with no force.
      const stopped = await agentCli(['daemon', 'stop']) as Record<string, unknown>;
      expect(stopped).toMatchObject({ stopped: true, pid: third });
      expect(stopped.forced).toBeUndefined();
      expect(await agentCli(['daemon', 'status'])).toMatchObject({ running: false, pid: null });
    });
    expect(readDaemonRecord(daemon)).toMatchObject({ pid: third, stoppedAt: expect.any(Number) });
    expect(readFileSync(join(daemon, DAEMON_LOG), 'utf8')).toContain('asked to stop (daemon stop)');
    // A lock naming a live process that isn't the daemon (here this test's own process) is kept while the daemon's
    // heartbeat is fresh: whatever runs, a daemon that beats recently has it.
    writeFileSync(join(daemon, DAEMON_LOCK), String(process.pid));
    const record = { pid: process.pid, startedAt: Date.now(), at: Date.now(), version: 'test', registry, rooms: [] };
    writeFileSync(join(daemon, DAEMON_RECORD), JSON.stringify(record));
    const kept = spawnDaemon();
    await until(() => !processRuns(kept) || undefined);
    expect(readFileSync(join(daemon, DAEMON_LOCK), 'utf8')).toBe(String(process.pid));
    // After a reboot the lock's pid can be another program's: with no recent heartbeat, the next daemon takes the lock
    // over rather than leaving for good.
    writeFileSync(join(daemon, DAEMON_RECORD), JSON.stringify({ ...record, at: Date.now() - 120_000 }));
    const fourth = spawnDaemon();
    await until(() => runningDaemon(processRuns, daemon)?.pid === fourth);
  } finally { for (const pid of pids) try { process.kill(pid, 'SIGKILL'); } catch { /* Gone. */ } }
}, 90_000);
