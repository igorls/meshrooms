import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { inspectProcess, linuxStart, parseProcStart, processInfo, retryTimedOut, runIdentity, sameRun, sameStart, type RunSync } from './agent-watch';
import { commandLine, runnerStarted, sameRunner } from './agent-cli';

const room = '00000000-0000-4000-8000-000000000001';
const command = `/usr/bin/bun --no-env-file /home/someone/.meshrooms/bin/meshrooms.js run --room ${room}`;

test('parseProcStart reads the start tick after the last ")" of /proc/<pid>/stat, whatever the command is called', () => {
  const tail = 'S 1 893183 893183 0 -1 4194560 100 0 0 0 5 6 0 0 20 0 9 0 123456789 7045152 18000 18446744073709551615';
  expect(parseProcStart(`893183 (bun.exe) ${tail}`, 'boot-1')).toBe('linux:boot-1:123456789');
  expect(parseProcStart(`893183 (my (odd) name) ${tail}`, 'boot-1')).toBe('linux:boot-1:123456789');
  expect(parseProcStart(`893183 (bun.exe) S 1`, 'boot-1')).toBeUndefined();
  expect(parseProcStart('garbage', 'boot-1')).toBeUndefined();
  expect(parseProcStart(`893183 (bun.exe) ${tail}`, '')).toBeUndefined();
});

test('a run is the same by its kernel start identity even when the wall-clock start ps prints has moved', () => {
  // The record was written when ps said 19:21:15; after the machine's clock stepped (a suspended sandbox resumed),
  // ps says 19:33:37 for the very same process. The identity is unchanged, so it still is the run.
  const run = { fingerprint: room, started: 'linux:boot-1:123456789' };
  const info = { command, started: 'linux:boot-1:123456789', startedWall: 'Thu Nov 26 19:33:37 2026' };
  expect(sameRun(run, info)).toBe(true);
  expect(runIdentity(run, info)).toBe(true);
  expect(sameRunner(room, 893183, { pid: 893183, started: run.started }, info)).toBe(true);
  // Another process that got the pid later, or after a reboot, differs in its tick or boot id.
  expect(sameRun(run, { ...info, started: 'linux:boot-1:123999999' })).toBe(false);
  expect(sameRun(run, { ...info, started: 'linux:boot-2:123456789' })).toBe(false);
  expect(runIdentity(run, { ...info, started: 'linux:boot-2:123456789' })).toBe(false);
});

test('a record from before the identity (ps wall-clock text) still matches while the clock has not moved, and not after', () => {
  const legacy = { fingerprint: room, started: 'Thu Nov 26 19:21:15 2026' };
  expect(sameRun(legacy, { command, started: 'linux:boot-1:5', startedWall: 'Thu Nov 26 19:21:15 2026' })).toBe(true);
  expect(sameRun(legacy, { command, started: 'linux:boot-1:5', startedWall: 'Thu Nov 26 19:33:37 2026' })).toBe(false);
  // Off Linux, `started` is the text itself, as before.
  expect(sameRun(legacy, { command, started: 'Thu Nov 26 19:21:15 2026' })).toBe(true);
  expect(sameStart('x', { started: 'y' })).toBe(false);
});

test.skipIf(process.platform !== 'linux')('on Linux a live process reports a stable identity that is not the wall-clock text', async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' });
  try {
    await Bun.sleep(200);
    const first = inspectProcess(child.pid!), second = inspectProcess(child.pid!);
    expect(first?.started).toMatch(/^linux:[0-9a-f-]+:\d+$/);
    expect(first?.started).toBe(linuxStart(child.pid!));
    expect(second?.started).toBe(first?.started);
    expect(first?.startedWall).toBeTruthy();
    expect(first?.startedWall).not.toBe(first?.started);
  } finally { child.kill(); }
});

/** What execFileSync throws when a lookup ran out of time and was killed. */
const timedOut = () => Object.assign(new Error('spawnSync powershell ETIMEDOUT'), { code: 'ETIMEDOUT' });

test('a process lookup that timed out is made once more; an answer, any other failure, or a second timeout is final', () => {
  let looks = 0;
  expect(retryTimedOut(() => { looks++; return 'answer'; })).toBe('answer');
  expect(looks).toBe(1);
  looks = 0;
  expect(retryTimedOut(() => { if (++looks === 1) throw timedOut(); return 'second'; })).toBe('second');
  expect(looks).toBe(2);
  // A lookup that hangs every time gives up after the second timeout, so it holds the caller for two timeouts at most.
  looks = 0;
  expect(() => retryTimedOut(() => { looks++; throw timedOut(); })).toThrow('ETIMEDOUT');
  expect(looks).toBe(2);
  // Anything else says something about the machine (no such program, access denied, an error exit): never asked again.
  for (const error of [Object.assign(new Error('spawnSync ps ENOENT'), { code: 'ENOENT' }), Object.assign(new Error('Command failed'), { status: 1 }), 'thrown text']) {
    looks = 0;
    expect(() => retryTimedOut(() => { looks++; throw error; })).toThrow();
    expect(looks).toBe(1);
  }
});

test('a look that timed out is made once more before anything is decided on it: processInfo, the command line lookup, a runner start', () => {
  const runner = `/usr/bin/bun /home/someone/.meshrooms/bin/meshrooms.js run --room ${room}`;
  // What a lookup prints, from PowerShell on Windows and from ps elsewhere. Its first call times out.
  const slowOnce = (answers: Record<string, string>) => {
    const calls: string[] = [];
    const run: RunSync = file => { calls.push(file); if (calls.length === 1) throw timedOut(); return answers[file] ?? ''; };
    return { run, calls };
  };
  // The start time, then the command line (`ps -o lstart= -o command=`).
  const identity = { powershell: `2026-01-01T00:00:00.0000000Z\r\n${runner}\r\n`, ps: `Thu Jan  1 00:00:00 2026 ${runner}\n` };
  // inspectProcess is one look, and says when it ran out of time instead of calling the process gone.
  const one = slowOnce(identity);
  expect(inspectProcess(2_147_483_000, one.run)).toEqual({ timedOut: true });
  expect(one.calls).toHaveLength(1);
  // processInfo, which callers decide on, looks once more.
  const inspect = slowOnce(identity);
  expect(processInfo(2_147_483_000, pid => inspectProcess(pid, inspect.run))).toMatchObject({ command: runner });
  expect(inspect.calls).toHaveLength(2);
  // A second timeout is final ("can't tell", as before), and a tool that isn't available is never asked again.
  let looks = 0;
  expect(processInfo(70, () => { looks++; return { timedOut: true }; })).toBeUndefined();
  expect(looks).toBe(2);
  looks = 0;
  expect(processInfo(70, () => { looks++; return { unavailable: true }; })).toBeUndefined();
  expect(looks).toBe(1);
  // The command line lookup prints the command line alone.
  const look = slowOnce({ powershell: `${runner}\r\n`, ps: `${runner}\n` });
  expect(commandLine(2_147_483_000, look.run).trim()).toBe(runner);
  expect(look.calls).toHaveLength(2);
  // Recording a runner's start already keeps asking within its own budget, a look that timed out included.
  const start = slowOnce(identity);
  expect(runnerStarted(2_147_483_000, pid => inspectProcess(pid, start.run), () => {}, 1_000)).toBeTruthy();
  expect(start.calls).toHaveLength(2);
});
