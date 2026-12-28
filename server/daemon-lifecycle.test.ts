/** How the daemon stops when asked, restarts for memory, and is started again after a crash (daemon-lifecycle.ts). */
import { afterEach, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DAEMON_LOG, DAEMON_RECORD, DAEMON_RETURN_MS, daemonReturning, readDaemonRecord, runningDaemon, writeDaemonRecord, type DaemonRecord } from './agent-daemon';
import { slowLookupLogger } from './agent-cli';
import { processRuns } from './browser/fake-runner';
import {
  clearKeeperState, clearStopRequest, crashRestart, DAEMON_SHUTDOWN_BUDGET_MS, DAEMON_STOP_GRACE_MS, DAEMON_STOP_REQUEST, daemonMemoryLimit, DETACHED_ENV, KEEPER_BACKOFF, keeperBackoffSeconds, keeperCommand, linuxParentName, memoryCeiling, memoryCheckTiming,
  planKeeperRestart, requestDaemonStop, shutdownBudgets, stopRequestFor, stopRequestRestarts,
} from './daemon-lifecycle';

const dirs: string[] = [], pids: number[] = [], daemonDirs: string[] = [];
afterEach(() => {
  // A daemon is asked to stop before anything is killed, so its keeper doesn't start it again.
  for (const dir of daemonDirs.splice(0)) { const pid = readDaemonRecord(dir)?.pid; if (pid) try { requestDaemonStop(dir, pid); } catch { /* Gone. */ } }
  for (const pid of pids.splice(0)) try { process.kill(pid, 'SIGKILL'); } catch { /* Gone. */ }
  for (const dir of dirs.splice(0)) try { rmSync(dir, { recursive: true, force: true }); } catch { /* Still in use on Windows. */ }
});
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), 'mr-lifecycle-')); dirs.push(dir); return dir; };
const until = async <T>(look: () => T | undefined | false, ms = 30_000) => {
  for (const by = Date.now() + ms; Date.now() < by; await Bun.sleep(100)) { const seen = look(); if (seen) return seen; }
  throw new Error('timed out');
};
const MiB = 1024 * 1024;

test('a stop request names the daemon it is for; a daemon starting clears one left for another', () => {
  const dir = tempDir();
  expect(stopRequestFor(dir)).toBeUndefined();
  requestDaemonStop(dir, 4242, 1);
  expect(stopRequestFor(dir)).toBe(4242);
  expect(JSON.parse(readFileSync(join(dir, DAEMON_STOP_REQUEST), 'utf8'))).toEqual({ pid: 4242, at: 1 });
  clearStopRequest(dir, 4242);
  expect(stopRequestFor(dir)).toBe(4242);
  clearStopRequest(dir, 7);
  expect(stopRequestFor(dir)).toBeUndefined();
  writeFileSync(join(dir, DAEMON_STOP_REQUEST), 'not json');
  expect(stopRequestFor(dir)).toBeUndefined();
  expect(stopRequestRestarts(dir)).toBe(false);
  clearStopRequest(dir);
  expect(existsSync(join(dir, DAEMON_STOP_REQUEST))).toBe(false);
  // One for `daemon restart` says so.
  requestDaemonStop(dir, 4242, 1, true);
  expect(stopRequestFor(dir)).toBe(4242);
  expect(stopRequestRestarts(dir)).toBe(true);
});

test('a daemon that stopped only to start again keeps its folders its own for a while: commands leave their runners to the next one', () => {
  const dir = tempDir(), home = tempDir(), other = tempDir(), registry = join(dir, 'agent-homes.json');
  writeFileSync(registry, '[]');
  const stopped = (extra: Partial<DaemonRecord>) => writeDaemonRecord(dir, { pid: 4242, version: 'v', at: 1_000, registry, homes: [home], stoppedAt: 10_000, ...extra } as DaemonRecord);
  // Stopped for good (daemon stop, a crash): not returning.
  stopped({});
  expect(daemonReturning(home, dir, 11_000)).toBe(false);
  // Stopped for `daemon restart`, or to restart for memory: returning, for its own folders, for DAEMON_RETURN_MS.
  stopped({ returning: true });
  expect(daemonReturning(home, dir, 11_000)).toBe(true);
  expect(daemonReturning(other, dir, 11_000)).toBe(false);
  expect(daemonReturning(home, dir, 10_000 + DAEMON_RETURN_MS)).toBe(false);
  stopped({ restarting: 'memory: over its limit' });
  expect(daemonReturning(home, dir, 11_000)).toBe(true);
  // One still running is not returning (it is there).
  writeDaemonRecord(dir, { pid: 4242, version: 'v', at: 1_000, registry, homes: [home], returning: true } as DaemonRecord);
  expect(daemonReturning(home, dir, 11_000)).toBe(false);
});

test('the memory limit grows with the rooms hosted, and MESHROOMS_DAEMON_MEMORY_MB sets it outright', () => {
  expect(daemonMemoryLimit(0, {})).toBe(1024 * MiB);
  expect(daemonMemoryLimit(26, {})).toBe((1024 + 26 * 64) * MiB);
  expect(daemonMemoryLimit(26, { MESHROOMS_DAEMON_MEMORY_MB: '512' })).toBe(512 * MiB);
  for (const bad of ['', '0', '-5', '1.5', 'lots']) expect(daemonMemoryLimit(1, { MESHROOMS_DAEMON_MEMORY_MB: bad })).toBe((1024 + 64) * MiB);
  expect(memoryCheckTiming({})).toEqual({});
  expect(memoryCheckTiming({ MESHROOMS_DAEMON_MEMORY_CHECK: '0, 0' })).toEqual({ sustainMs: 0, minUptimeMs: 0 });
  expect(memoryCheckTiming({ MESHROOMS_DAEMON_MEMORY_CHECK: '5' })).toEqual({});
});

test('memory restarts only after staying over the limit, garbage collected, for the sustain time, and not soon after starting', () => {
  let clock = 0, rss = 100 * MiB, collected = 0, freed = 0;
  const ceiling = memoryCeiling({ rss: () => rss, collect: () => { collected++; rss -= freed; }, now: () => clock, limit: () => 200 * MiB, startedAt: 0,
    sustainMs: 60_000, minUptimeMs: 600_000 });
  expect(ceiling()).toBeUndefined();
  expect(collected).toBe(0);
  // Over, but garbage: a collection brings it under, and nothing is counted.
  rss = 250 * MiB; freed = 100 * MiB;
  expect(ceiling()).toBeUndefined();
  expect(collected).toBe(1);
  // Over after a collection: counted from now; not yet long enough, nor has the daemon run long enough.
  rss = 250 * MiB; freed = 0; clock = 10_000;
  expect(ceiling()).toBeUndefined();
  clock = 100_000;
  expect(ceiling()).toBeUndefined();
  // Back under for a moment: the count starts again.
  rss = 150 * MiB; expect(ceiling()).toBeUndefined();
  rss = 250 * MiB; clock = 600_000; expect(ceiling()).toBeUndefined();
  clock = 640_000; expect(ceiling()).toBeUndefined();
  clock = 661_000;
  expect(ceiling()).toEqual({ rss: 250 * MiB, limit: 200 * MiB });
  // A last collection that frees enough at the end: no restart, and the count starts again.
  clock = 700_000; freed = 100 * MiB;
  expect(ceiling()).toBeUndefined();
});

test('what starts the daemon again after a crash: the app, a keeper, launchd, systemd, or nothing', () => {
  const label = 'dev.wormdb.meshrooms.agent-daemon';
  expect(crashRestart({ detached: true, approvals: true, env: {}, platform: 'win32', launchdLabel: label })).toBe('app');
  expect(crashRestart({ detached: true, approvals: false, env: {}, platform: 'win32', launchdLabel: label })).toBe('keeper');
  expect(crashRestart({ detached: false, approvals: false, env: { XPC_SERVICE_NAME: label }, platform: 'darwin', launchdLabel: label })).toBe('launchd');
  expect(crashRestart({ detached: false, approvals: false, env: { XPC_SERVICE_NAME: '0' }, platform: 'darwin', launchdLabel: label })).toBe('none');
  expect(crashRestart({ detached: false, approvals: false, env: { INVOCATION_ID: 'abc' }, platform: 'linux', launchdLabel: label, parentName: 'systemd' })).toBe('systemd');
  // INVOCATION_ID inherited from a unit further up (a CI runner, a terminal run as a unit): not the unit's own process.
  expect(crashRestart({ detached: false, approvals: false, env: { INVOCATION_ID: 'abc' }, platform: 'linux', launchdLabel: label, parentName: 'bash' })).toBe('none');
  expect(crashRestart({ detached: false, approvals: false, env: { INVOCATION_ID: 'abc' }, platform: 'linux', launchdLabel: label })).toBe('none');
  expect(crashRestart({ detached: false, approvals: false, env: {}, platform: 'linux', launchdLabel: label, parentName: 'systemd' })).toBe('none');
});

test('the parent\'s name on Linux comes from /proc, and is undefined where that can\'t be read', () => {
  const paths: string[] = [];
  expect(linuxParentName(42, path => { paths.push(path); return 'systemd\n'; })).toBe('systemd');
  expect(paths).toEqual(['/proc/42/comm']);
  expect(linuxParentName(42, () => { throw new Error('ENOENT'); })).toBeUndefined();
  expect(linuxParentName(42, () => '\n')).toBeUndefined();
});

test('a slow lookup is logged with where it came from, at most once a minute for each place', () => {
  const lines: string[] = [];
  let clock = 0;
  const observe = slowLookupLogger(line => lines.push(line), () => clock);
  const stack = ['Error', '    at lookupRun (agent-watch.ts:1:1)', '    at retryTimedOut (agent-watch.ts:2:2)', '    at commandLine (agent-cli.ts:3:3)',
    '    at watcherLookup (agent-cli.ts:4:4)', '    at async startWatcher (agent-cli.ts:5:5)', '    at tick (agent-daemon.ts:6:6)', '    at more (x.ts:7:7)'].join('\n');
  observe(400, stack);
  expect(lines).toEqual([]);
  observe(3_600, stack);
  expect(lines).toEqual(['a process lookup held every hosted room still for 3.6 s (from watcherLookup < startWatcher < tick < more)']);
  clock = 30_000; observe(2_000, stack);
  expect(lines).toHaveLength(1);
  clock = 61_000; observe(2_000, stack);
  expect(lines).toHaveLength(2);
  // Which process it looked at, and what the daemon knew of it.
  const described = slowLookupLogger(line => lines.push(line), () => clock, 1_000, pid => `about ${pid}`);
  described(1_500, stack, ['-NoProfile', '-Command', '(Get-CimInstance Win32_Process -Filter "ProcessId=4242").CommandLine']);
  expect(lines.at(-1)).toBe('a process lookup of pid 4242 (about 4242) held every hosted room still for 1.5 s (from watcherLookup < startWatcher < tick < more)');
});

/** A process standing in for the daemon: the keeper waits for it. */
const standIn = () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  pids.push(child.pid!);
  return child;
};
/** Runs the keeper for `pid` in `dir`, with a start command that only leaves a mark (a script: no quotes to pass on). */
const keeper = (dir: string, pid: number, mark: string) => {
  const script = join(dir, 'mark.js');
  writeFileSync(script, "require('fs').writeFileSync(process.argv[2], 'started')");
  const start = [process.execPath, script, mark];
  const command = keeperCommand({ platform: process.platform, pid, dir, start, delaySeconds: 0, systemRoot: process.env.SystemRoot });
  const child = spawn(command.file, command.args, { stdio: 'ignore', windowsHide: true });
  pids.push(child.pid!);
  return new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));
};

test('keeper crash restart applies exponential backoff and trips a circuit breaker on rapid crash loops', () => {
  expect(keeperBackoffSeconds(1)).toBe(5);
  expect(keeperBackoffSeconds(2)).toBe(10);
  expect(keeperBackoffSeconds(3)).toBe(20);
  expect(keeperBackoffSeconds(4)).toBe(40);
  expect(keeperBackoffSeconds(5)).toBe(80);
  expect(keeperBackoffSeconds(10)).toBe(KEEPER_BACKOFF.maxSeconds);

  const dir = tempDir();
  let now = 10_000_000;
  // Clean start: no prior crashes -> 5 s delay.
  expect(planKeeperRestart(dir, undefined, { currentPid: 100, askedToStop: false, now })).toEqual({ spawn: true, crashes: 0, delaySeconds: 5, circuitOpen: false });
  // Rapid crashes back off exponentially and trip the circuit breaker at maxRapidCrashes.
  const expectedDelays = [10, 20, 40, 80];
  for (let i = 0; i < KEEPER_BACKOFF.maxRapidCrashes - 1; i++) {
    now += 5_000;
    const plan = planKeeperRestart(dir, { pid: 100 + i, startedAt: now - 3_000, at: now - 1_000 }, { currentPid: 101 + i, askedToStop: false, now });
    expect(plan).toEqual({ spawn: true, crashes: i + 1, delaySeconds: expectedDelays[i], circuitOpen: false });
  }
  now += 5_000;
  const tripped = planKeeperRestart(dir, { pid: 200, startedAt: now - 3_000, at: now - 1_000 }, { currentPid: 201, askedToStop: false, now });
  expect(tripped).toEqual({ spawn: false, crashes: KEEPER_BACKOFF.maxRapidCrashes, circuitOpen: true });

  // A clean stop resets the streak.
  const resetByStop = planKeeperRestart(dir, { pid: 201, startedAt: now - 3_000, at: now - 1_000, stoppedAt: now - 500 }, { currentPid: 202, askedToStop: false, now });
  expect(resetByStop).toEqual({ spawn: true, crashes: 0, delaySeconds: 5, circuitOpen: false });

  // A stable daemon (>= stableMs uptime) that crashes later resets the streak too.
  planKeeperRestart(dir, { pid: 300, startedAt: now - 2_000, at: now - 1_000 }, { currentPid: 301, askedToStop: false, now });
  const afterStable = planKeeperRestart(dir, { pid: 301, startedAt: now - KEEPER_BACKOFF.stableMs - 10_000, at: now - 1_000 }, { currentPid: 302, askedToStop: false, now });
  expect(afterStable).toEqual({ spawn: true, crashes: 0, delaySeconds: 5, circuitOpen: false });
  clearKeeperState(dir);
});

test('daemon teardown budgets stay strictly inside DAEMON_STOP_GRACE_MS', () => {
  expect(DAEMON_SHUTDOWN_BUDGET_MS).toBeLessThan(DAEMON_STOP_GRACE_MS);
  const full = shutdownBudgets({ hasListens: true, hasWatchers: true, hasRunners: true });
  expect(full.totalMs).toBeLessThanOrEqual(DAEMON_SHUTDOWN_BUDGET_MS);
  expect(full.listensMs).toBeGreaterThan(0);
  expect(full.watchersMs).toBeGreaterThan(0);
  expect(full.runnersMs).toBeGreaterThan(0);
  const hostedOnly = shutdownBudgets({ hasWatchers: true, hasRunners: true });
  expect(hostedOnly.totalMs).toBeLessThanOrEqual(DAEMON_SHUTDOWN_BUDGET_MS);
});

test('the keeper starts the daemon again after it ended unasked, and never after a stop or once another daemon took over', async () => {
  const dir = tempDir();
  const record = (pid: number, extra: Record<string, unknown> = {}) => writeFileSync(join(dir, DAEMON_RECORD), JSON.stringify({ pid, startedAt: 1, at: 1, version: 't', registry: '', rooms: [], ...extra }));
  // Crashed: its record names it and says nothing of a stop.
  {
    const daemon = standIn(), mark = join(dir, 'crashed.mark');
    record(daemon.pid!);
    const done = keeper(dir, daemon.pid!, mark);
    await Bun.sleep(500);
    expect(existsSync(mark)).toBe(false);
    daemon.kill('SIGKILL');
    await done;
    expect(readFileSync(mark, 'utf8')).toBe('started');
  }
  // Stopped: its record says so.
  {
    const daemon = standIn(), mark = join(dir, 'stopped.mark');
    record(daemon.pid!, { stoppedAt: 2 });
    const done = keeper(dir, daemon.pid!, mark);
    daemon.kill('SIGKILL');
    await done;
    expect(existsSync(mark)).toBe(false);
  }
  // Asked to stop, then killed (it didn't stop in time): the request names it.
  {
    const daemon = standIn(), mark = join(dir, 'asked.mark');
    record(daemon.pid!);
    requestDaemonStop(dir, daemon.pid!);
    const done = keeper(dir, daemon.pid!, mark);
    daemon.kill('SIGKILL');
    await done;
    expect(existsSync(mark)).toBe(false);
    clearStopRequest(dir);
  }
  // Another daemon's record has replaced its own: that one runs, nothing to start.
  {
    const daemon = standIn(), mark = join(dir, 'replaced.mark');
    record(daemon.pid! + 1_000_000);
    const done = keeper(dir, daemon.pid!, mark);
    daemon.kill('SIGKILL');
    await done;
    expect(existsSync(mark)).toBe(false);
  }
}, 120_000);

test('a daemon asked to stop for a restart says so, and records that the next one comes', async () => {
  const home = tempDir(), daemonDir = join(home, '.meshrooms', 'daemon');
  mkdirSync(daemonDir, { recursive: true });
  daemonDirs.push(daemonDir);
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, USERPROFILE: home, MESHROOMS_LOCAL_PORT: '0' };
  for (const key of ['MESHROOMS_DAEMON_DIR', 'MESHROOMS_AGENT_HOME', 'MESHROOMS_AGENT_REGISTRY', 'MESHROOMS_PERSON_HOME', 'MESHROOMS_HOSTED_RUNNERS', DETACHED_ENV]) delete env[key];
  writeFileSync(join(home, '.meshrooms', 'agent-homes.json'), '[]');
  const daemon = spawn(process.execPath, [join(import.meta.dir, 'agent-cli.ts'), 'daemon', 'run'], { env, stdio: 'ignore', windowsHide: true });
  pids.push(daemon.pid!);
  await until(() => runningDaemon(processRuns, daemonDir)?.pid === daemon.pid);
  requestDaemonStop(daemonDir, daemon.pid!, Date.now(), true);
  await until(() => !processRuns(daemon.pid!));
  expect(readDaemonRecord(daemonDir)).toMatchObject({ pid: daemon.pid, stoppedAt: expect.any(Number), returning: true });
  expect(readFileSync(join(daemonDir, DAEMON_LOG), 'utf8')).toContain('asked to stop (daemon restart): the next daemon starts right away');
}, 60_000);

test('a daemon started in the background stops when asked, restarts itself for memory into a successor, and that one says why', async () => {
  // A home of its own: the successor runs as `daemon start` would start it, without this test's MESHROOMS_* settings,
  // so its folders (and the first one's) are the sandbox home's defaults.
  const home = tempDir(), daemonDir = join(home, '.meshrooms', 'daemon');
  mkdirSync(daemonDir, { recursive: true });
  daemonDirs.push(daemonDir);
  // The sandbox home's own folders, as the successor's: no MESHROOMS_* folder settings (the daemon's folder follows the registry's).
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, USERPROFILE: home, MESHROOMS_LOCAL_PORT: '0',
    [DETACHED_ENV]: '1', MESHROOMS_DAEMON_MEMORY_MB: '1', MESHROOMS_DAEMON_MEMORY_CHECK: '0,0' };
  for (const key of ['MESHROOMS_DAEMON_DIR', 'MESHROOMS_AGENT_HOME', 'MESHROOMS_AGENT_REGISTRY', 'MESHROOMS_PERSON_HOME', 'MESHROOMS_HOSTED_RUNNERS']) delete env[key];
  writeFileSync(join(home, '.meshrooms', 'agent-homes.json'), '[]');
  const cli = join(import.meta.dir, 'agent-cli.ts');
  const first = spawn(process.execPath, [cli, 'daemon', 'run'], { env, stdio: 'ignore', detached: true, windowsHide: true });
  first.unref(); pids.push(first.pid!);
  // Over its (1 MiB) limit from the first look: it stops cleanly and starts its successor, which reads why.
  const next = await until(() => { const r = runningDaemon(processRuns, daemonDir); return r && r.pid !== first.pid && r; }, 90_000);
  pids.push(next.pid);
  if (next.keeper) pids.push(next.keeper);
  await until(() => !processRuns(first.pid!));
  expect(next.previousEnd).toContain(`the daemon before (pid ${first.pid}) restarted: memory:`);
  const log = readFileSync(join(daemonDir, DAEMON_LOG), 'utf8');
  // The first one ran with a keeper (started in the background, not by the app), and said why it restarted.
  const firstKeeper = Number(new RegExp(`started \\(pid ${first.pid}\\).*by its keeper \\(pid (\\d+)\\)`).exec(log)?.[1]);
  expect(firstKeeper).toBeGreaterThan(0);
  pids.push(firstKeeper);
  expect(log).toContain('stopping cleanly to start again');
  expect(log).toContain(`started the next daemon (pid ${next.pid})`);
  // The successor too: started in the background by the first one, a keeper of its own, and it reads stop requests.
  expect(next).toMatchObject({ stopRequests: true, crashRestart: 'keeper' });
  // The first one's keeper saw it stopped, and ended without starting anything.
  await until(() => !processRuns(firstKeeper), 30_000);
  // Asked to stop (as daemon stop asks), the successor ends cleanly: its record says stopped, and nothing was killed.
  requestDaemonStop(daemonDir, next.pid);
  await until(() => !processRuns(next.pid), 45_000);
  expect(readDaemonRecord(daemonDir)).toMatchObject({ pid: next.pid, stoppedAt: expect.any(Number) });
  expect(readFileSync(join(daemonDir, DAEMON_LOG), 'utf8')).toContain('asked to stop (daemon stop)');
  expect(existsSync(join(daemonDir, DAEMON_STOP_REQUEST))).toBe(false);
  if (next.keeper) await until(() => !processRuns(next.keeper!), 30_000);
}, 240_000);
