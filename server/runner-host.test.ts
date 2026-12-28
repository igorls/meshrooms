/** Runners hosted in the daemon's process: one per room folder and device, stopped through their own signal. */
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HOSTED_RUNNERS_FILE, RUNNER_LOG, WATCHER_LOG, hostedRunnersEnabled, hostedWatchersEnabled, localPeersEnabled, writeHostedRunners, writeRunnerSettings } from './agent-daemon';
import { abortablePause, createRunnerHost, runnerLog, VFS_OPEN_TURN_MAX_MS, type HostedControl } from './runner-host';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tempDir = () => { const dir = mkdtempSync(join(realpathSync(tmpdir()), 'mr-runner-host-')); dirs.push(dir); return dir; };

/** A host whose runners log to memory, and a runner that runs until it is stopped (or told to end otherwise). */
function fixture(options: { pid?: number } = {}) {
  const lines = new Map<string, string[]>(), ended: { dir: string; code: number | null; signal?: string | null }[] = [], hostLines: string[] = [];
  let pauses = 0;
  const host = createRunnerHost({
    pid: options.pid ?? 4242,
    openLog: dir => ({ write: line => { lines.set(dir, [...lines.get(dir) ?? [], line]); }, close: () => {} }),
    beforePause: () => { pauses++; },
    onEnd: (dir, exit) => { ended.push({ dir, code: exit.code, ...(exit.signal ? { signal: exit.signal } : {}) }); },
    log: line => hostLines.push(line),
  });
  /** As runBridge's loop: passes with pauses between, until its signal aborts. */
  const untilStopped = async (control: HostedControl) => { while (!control.signal.aborted) await control.pause(60_000); };
  return { host, lines, ended, hostLines, untilStopped, pauses: () => pauses };
}

test('each room folder gets one runner, known by the daemon\'s pid, and a second start for it is refused', async () => {
  const f = fixture();
  const a = f.host.start('/agents/browser-agents/room-a', f.untilStopped), b = f.host.start('/agents/browser-agents/room-b', f.untilStopped);
  expect(a).toMatchObject({ pid: 4242, hosted: true });
  expect(b.pid).toBe(4242);
  expect(f.host.size).toBe(2);
  expect(f.host.get('/agents/browser-agents/room-a')).toBe(a);
  expect(() => f.host.start('/agents/browser-agents/room-a', f.untilStopped)).toThrow(/already serves/);
  expect(await f.host.stopAll()).toBe(0);
  expect(f.host.size).toBe(0);
});

test('a stop ends a runner in its pause at once, records how it ended, and frees the folder for a new start', async () => {
  const f = fixture();
  const handle = f.host.start('/r/1', f.untilStopped);
  await Bun.sleep(5);
  const before = Date.now();
  expect(await f.host.stop('/r/1')).toBe(true);
  // A minute's pause doesn't hold the stop: the pause ends on the abort.
  expect(Date.now() - before).toBeLessThan(1_000);
  expect(handle.exit).toMatchObject({ code: 0, signal: 'stop' });
  expect(f.ended).toEqual([{ dir: '/r/1', code: 0, signal: 'stop' }]);
  expect(f.host.get('/r/1')).toBeUndefined();
  expect(f.pauses()).toBeGreaterThan(0);
  // Stopping what doesn't run is done already.
  expect(await f.host.stop('/r/1')).toBe(true);
  const again = f.host.start('/r/1', f.untilStopped);
  expect(again).not.toBe(handle);
  await f.host.stopAll();
});

test('a runner ends with the code it gave, as a process exits with one, and a failure is logged with code 1', async () => {
  const f = fixture();
  const duplicate = f.host.start('/r/dup', async control => { control.log('another runner already serves this'); control.exit(7); });
  const failing = f.host.start('/r/fail', async () => { throw new Error('boom'); });
  await Bun.sleep(5);
  expect(duplicate.exit).toMatchObject({ code: 7 });
  expect(duplicate.exit?.signal).toBeUndefined();
  expect(failing.exit).toMatchObject({ code: 1 });
  expect(f.lines.get('/r/fail')?.[0]).toContain('the runner failed: Error: boom');
  expect(f.host.size).toBe(0);
});

test('a runner that doesn\'t end in time keeps its folder and device: no second runner starts beside it', async () => {
  const f = fixture();
  let release!: () => void;
  const stuck = new Promise<void>(done => { release = done; });
  f.host.start('/r/stuck', async () => { await stuck; });
  expect(f.host.claimDevice('/r/stuck', 'device-1')).toBe(true);
  expect(await f.host.stop('/r/stuck', 20)).toBe(false);
  expect(f.hostLines.join('\n')).toContain("hasn't ended");
  expect(f.host.get('/r/stuck')).toBeDefined();
  expect(() => f.host.start('/r/stuck', f.untilStopped)).toThrow(/already serves/);
  // A copy of the folder elsewhere has the same device: refused while the stuck runner holds it.
  f.host.start('/copy/stuck', f.untilStopped);
  expect(f.host.claimDevice('/copy/stuck', 'device-1')).toBe(false);
  release();
  await Bun.sleep(5);
  expect(f.host.get('/r/stuck')).toBeUndefined();
  // Once it ended, the device is free.
  expect(f.host.claimDevice('/copy/stuck', 'device-1')).toBe(true);
  await f.host.stopAll();
});

test('a device claim needs a live runner of the folder, and the same folder may claim its device again', () => {
  const f = fixture();
  expect(f.host.claimDevice('/r/none', 'device-2')).toBe(false);
  f.host.start('/r/a', f.untilStopped);
  expect(f.host.claimDevice('/r/a', 'device-2')).toBe(true);
  expect(f.host.claimDevice('/r/a', 'device-2')).toBe(true);
  return f.host.stopAll();
});

test.if(process.platform === 'win32')('room folders are one folder whatever their case on Windows', async () => {
  const f = fixture();
  f.host.start('C:\\Agents\\browser-agents\\ROOM', f.untilStopped);
  expect(() => f.host.start('c:\\agents\\browser-agents\\room', f.untilStopped)).toThrow(/already serves/);
  await f.host.stopAll();
});

test('the pause ends at its time or at the abort, whichever is first', async () => {
  const abort = new AbortController();
  const at = Date.now();
  await abortablePause(abort.signal, 10);
  expect(Date.now() - at).toBeGreaterThanOrEqual(5);
  const long = abortablePause(abort.signal, 60_000);
  abort.abort();
  await long;
  // An aborted signal doesn't pause at all.
  await abortablePause(abort.signal, 60_000);
});

test('a runner\'s lines go to its room\'s runner.log, as a runner process\'s stderr does', () => {
  const dir = tempDir();
  const log = runnerLog(dir);
  log.write('channel open to 3cde5aac');
  log.write('status: ok');
  log.close();
  // Closed: further lines are dropped, never thrown.
  log.write('late');
  expect(readFileSync(join(dir, RUNNER_LOG), 'utf8')).toBe('channel open to 3cde5aac\nstatus: ok\n');
});

test('a runner whose end can\'t be recorded still ends, and the host says so in its own log', async () => {
  const hostLines: string[] = [];
  const host = createRunnerHost({ openLog: () => ({ write: () => {}, close: () => {} }), onEnd: () => { throw new Error('disk full'); }, log: line => hostLines.push(line) });
  const handle = host.start('/r/full', async control => { while (!control.signal.aborted) await control.pause(60_000); });
  expect(await host.stop('/r/full', 5_000)).toBe(true);
  expect(handle.exit).toMatchObject({ code: 0, signal: 'stop' });
  expect(hostLines.join('\n')).toContain("couldn't record that its runner ended: disk full");
});

test('hosting is on unless the daemon folder\'s runners.json turns it off, and the environment decides over the file', () => {
  const dir = tempDir();
  expect(hostedRunnersEnabled(dir, {})).toBe(true);
  writeHostedRunners(dir, true);
  expect(hostedRunnersEnabled(dir, {})).toBe(true);
  expect(hostedRunnersEnabled(dir, { MESHROOMS_HOSTED_RUNNERS: '0' })).toBe(false);
  writeHostedRunners(dir, false);
  expect(hostedRunnersEnabled(dir, {})).toBe(false);
  expect(hostedRunnersEnabled(dir, { MESHROOMS_HOSTED_RUNNERS: 'on' })).toBe(true);
  // A file that isn't JSON, or doesn't say false, leaves the default: on.
  writeFileSync(join(dir, HOSTED_RUNNERS_FILE), 'hosted');
  expect(hostedRunnersEnabled(dir, {})).toBe(true);
  writeFileSync(join(dir, HOSTED_RUNNERS_FILE), '{}');
  expect(hostedRunnersEnabled(dir, {})).toBe(true);
  expect(hostedRunnersEnabled(dir, { MESHROOMS_HOSTED_RUNNERS: 'off' })).toBe(false);
});

test('local connections are on unless runners.json turns them off, and setting one keeps the other', () => {
  const dir = tempDir();
  expect(localPeersEnabled(dir, {})).toBe(true);
  writeRunnerSettings(dir, { localPeers: false });
  expect(localPeersEnabled(dir, {})).toBe(false);
  expect(localPeersEnabled(dir, { MESHROOMS_LOCAL_PEERS: '1' })).toBe(true);
  writeHostedRunners(dir, false);
  expect(JSON.parse(readFileSync(join(dir, HOSTED_RUNNERS_FILE), 'utf8'))).toEqual({ localPeers: false, hosted: false });
  writeRunnerSettings(dir, { localPeers: true });
  expect(JSON.parse(readFileSync(join(dir, HOSTED_RUNNERS_FILE), 'utf8'))).toEqual({ localPeers: true, hosted: false });
  expect(localPeersEnabled(dir, { MESHROOMS_LOCAL_PEERS: 'off' })).toBe(false);
  // Not an object: the defaults, and a write replaces it.
  writeFileSync(join(dir, HOSTED_RUNNERS_FILE), '[false]');
  expect([hostedRunnersEnabled(dir, {}), localPeersEnabled(dir, {})]).toEqual([true, true]);
  writeRunnerSettings(dir, { localPeers: false });
  expect(JSON.parse(readFileSync(join(dir, HOSTED_RUNNERS_FILE), 'utf8'))).toEqual({ localPeers: false });
});

test('hosted watchers are on unless runners.json turns them off, and a watcher host names watchers in its lines and log', async () => {
  const dir = tempDir();
  expect(hostedWatchersEnabled(dir, {})).toBe(true);
  writeRunnerSettings(dir, { watchers: false });
  expect(hostedWatchersEnabled(dir, {})).toBe(false);
  expect(hostedWatchersEnabled(dir, { MESHROOMS_HOSTED_WATCHERS: 'on' })).toBe(true);
  writeRunnerSettings(dir, { watchers: true });
  expect(hostedWatchersEnabled(dir, { MESHROOMS_HOSTED_WATCHERS: '0' })).toBe(false);
  expect(JSON.parse(readFileSync(join(dir, HOSTED_RUNNERS_FILE), 'utf8'))).toEqual({ watchers: true });
  // A watcher host: what it says names watchers, and a room's lines go to its watcher.log.
  const hostLines: string[] = [];
  const room = tempDir();
  const host = createRunnerHost({ pid: 4242, kind: 'watcher', openLog: roomDir => runnerLog(roomDir, WATCHER_LOG), log: line => hostLines.push(line) });
  host.start(room, async () => { throw new Error('the binding is off'); });
  expect(() => host.start(room, async () => {})).toThrow('a watcher hosted by this daemon already serves');
  for (let i = 0; i < 50 && host.get(room); i++) await Bun.sleep(10);
  expect(readFileSync(join(room, WATCHER_LOG), 'utf8')).toContain('the watcher failed: Error: the binding is off');
  // One that won't stop in time keeps the folder, and says so as a watcher.
  host.start(room, () => new Promise(() => {}));
  expect(await host.stop(room, 20)).toBe(false);
  expect(hostLines.some(line => line.includes("its watcher hasn't ended"))).toBe(true);
});

test('runners started together start apart, and one stopped before its turn never runs', async () => {
  const lines: string[] = [];
  const host = createRunnerHost({ pid: 4242, openLog: () => ({ write: line => lines.push(line), close: () => {} }), startSpacingMs: 60 });
  const began: Record<string, number> = {}, t0 = performance.now();
  const run = (name: string) => async (control: HostedControl) => { began[name] = performance.now() - t0; await new Promise(done => control.signal.addEventListener('abort', done)); };
  const a = tempDir(), b = tempDir(), c = tempDir();
  host.start(a, run('a'));
  host.start(b, run('b'));
  const third = host.start(c, run('c'));
  // The third is stopped while it waits for its turn: it ends as stopped, without running.
  expect(await host.stop(c)).toBe(true);
  expect(third.exit).toMatchObject({ code: 0, signal: 'stop' });
  await Bun.sleep(150);
  expect(began.a).toBeLessThan(40);
  expect(began.b).toBeGreaterThanOrEqual(50);
  expect(began.c).toBeUndefined();
  await host.stopAll();
});

test('one turn at a time to open a room store, given back by its holder, or taken from one that held it too long', () => {
  let clock = 1_000;
  const host = createRunnerHost({ pid: 4242, now: () => clock, openLog: () => ({ write: () => {}, close: () => {} }) });
  let turn!: HostedControl['vfsOpenTurn'];
  host.start(tempDir(), async control => { turn = control.vfsOpenTurn; await new Promise(done => control.signal.addEventListener('abort', done)); });
  const first = turn();
  expect(first).toBeDefined();
  expect(turn()).toBeUndefined();
  first!();
  const second = turn();
  expect(second).toBeDefined();
  // Held past the limit (an open that never ends): another takes it, and the old holder's release doesn't free the new one's.
  clock += VFS_OPEN_TURN_MAX_MS;
  const third = turn();
  expect(third).toBeDefined();
  second!();
  expect(turn()).toBeUndefined();
  third!();
  expect(turn()).toBeDefined();
  return host.stopAll();
});
