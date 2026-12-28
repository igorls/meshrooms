/**
 * Real-process end-to-end tests for live listener parent-session discovery, session-gone marking,
 * and orphaned-listener exit (split from bridge-live.test.ts for parallel execution).
 */
import { afterEach, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RUNNER_ALIVE } from '../browser-agent';
import { LIVE_TIMING, attachLive, markSessionGone, pickupLive, readLease, type LeaseIdentity, type LiveDeps } from '../agent-live';
import { SESSION_OLDER_MS, sessionOlderMs } from '../session-process';
import { running } from '../locks';
import { fakeRunner } from './fake-runner';
import { cleanupLiveDirs, listened, listener, minutes, room, standInSession, tempDir } from './bridge-live-kit';

afterEach(cleanupLiveDirs);

test('a real process that ends is seen gone by the look the runner makes, and not before', async () => {
  const dir = tempDir(), child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    const deps: LiveDeps = { now: Date.now, alive: running, verify: () => 'unknown', lock: work => work() };
    const me: LeaseIdentity = { ...listener(process.pid), sessionProcess: { pid: child.pid!, name: 'stand-in' } };
    attachLive(dir, me, deps);
    pickupLive(dir, me, deps, minutes(10), { before: 'a', after: 'b', actions: 0 });
    expect(markSessionGone(dir, deps)).toBeUndefined();
    const ended = new Promise(done => child.once('exit', done));
    child.kill();
    await ended;
    // The system may keep the pid for a moment after the exit is reported.
    for (const by = Date.now() + 5_000; markSessionGone(dir, deps) === undefined && Date.now() < by;) await Bun.sleep(50);
    expect(readLease(dir)).toMatchObject({ state: 'pickup', sessionGone: expect.any(Number) });
  } finally { child.kill(); }
}, 20_000);

test('real processes: a listener started through a shell names the process that started it, the runner sees that process end, and an orphaned listener leaves', async () => {
  // Pin unchanged production defaults before injecting faster age/heartbeat timings for this real-process test.
  expect(SESSION_OLDER_MS).toBe(5_000);
  expect(sessionOlderMs({})).toBe(5_000);
  expect(LIVE_TIMING.heartbeatMs).toBe(5_000);

  const r = room(); await listened(r);
  const pids: number[] = [], fakes: { kill: () => void }[] = [];
  const until = async (what: string, done: () => boolean, ms = 40_000) => { for (const by = Date.now() + ms; !done();) { if (Date.now() > by) throw new Error(`timed out waiting for ${what}`); await Bun.sleep(50); } };
  const deps: LiveDeps = { now: Date.now, alive: running, verify: () => 'unknown', lock: work => work() };
  const fastRealEnv = { MESHROOMS_SESSION_OLDER_MS: '1000', MESHROOMS_LIVE_HEARTBEAT_MS: '500' };
  // On Unix `ps -o lstart=` has 1-second resolution, so wait >2s after the stand-in process boots to guarantee >=1s difference;
  // on Windows WMI CreationDate has sub-millisecond precision so 1.2s after boot is strictly > 1s.
  const ageWaitMs = process.platform === 'win32' ? 1_200 : 2_100;
  try {
    const runner = await fakeRunner(join(r.home, 'fake'), r.roomId, { proofFile: join(r.agent.dir, RUNNER_ALIVE) });
    fakes.push(runner);
    writeFileSync(join(r.agent.dir, 'runner.pid'), String(runner.pid));
    writeFileSync(join(r.agent.dir, 'runner.json'), JSON.stringify({ pid: runner.pid, version: null, started: runner.started }));

    // A session that has been running for a while asks for its listen.
    const first = standInSession(r.home, r.roomId, 'first', fastRealEnv);
    pids.push(first.pid);
    await first.waitReady();
    await Bun.sleep(ageWaitMs);
    first.startListening();
    await until('the listener to attach', () => readLease(r.agent.dir)?.state === 'attached');
    const attached = readLease(r.agent.dir)!;
    pids.push(attached.pid);
    // Found by walking up from the listener, past the shell that wraps the command.
    expect(attached.sessionProcess).toEqual({ pid: first.pid, name: `harness${process.platform === 'win32' ? '.exe' : ''}` });

    // Work arrives: the listener hands it over and ends; the lease still names the session's process.
    r.say('@Wren can you look?');
    await until('the listener to return the work', () => readLease(r.agent.dir)?.state === 'pickup');
    expect(readLease(r.agent.dir)).toMatchObject({ state: 'pickup', sessionProcess: { pid: first.pid } });
    expect(markSessionGone(r.agent.dir, deps)).toBeUndefined();
    // The session's window is closed in the middle of the work.
    await first.end();
    await until('the session to be seen gone', () => markSessionGone(r.agent.dir, deps) !== undefined, 10_000);
    expect(readLease(r.agent.dir)).toMatchObject({ state: 'pickup', sessionGone: expect.any(Number) });

    // Another session listens, and is closed while its listener waits: left alone the listener would wait for a day.
    const second = standInSession(r.home, r.roomId, 'second', fastRealEnv);
    pids.push(second.pid);
    await second.waitReady();
    await Bun.sleep(ageWaitMs);
    second.startListening();
    await until('the second listener to attach', () => { const lease = readLease(r.agent.dir); return lease?.state === 'attached' && lease.sessionProcess?.pid === second.pid; });
    const waiting = readLease(r.agent.dir)!;
    pids.push(waiting.pid);
    expect(waiting).not.toHaveProperty('sessionGone');
    await second.end();
    await until('the orphaned listener to leave', () => !running(waiting.pid));
    expect(readLease(r.agent.dir)?.state).not.toBe('attached');
  } finally {
    for (const pid of pids) { try { process.kill(pid); } catch { /* Gone. */ } }
    for (const fake of fakes) fake.kill();
    // Windows refuses to remove a program that still runs: give the last of them a moment.
    await Bun.sleep(200);
  }
}, 180_000);
