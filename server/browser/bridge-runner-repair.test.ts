/** Replacing a stuck runner, the runner lock, recording a start, and how a runner stops and exits. */
import { expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  REPAIR_BACKOFF_MS, RUNNER_LOCK, probeRoomService, repairRunner, runRunner, runnerStarted, sameRunner, stopRunner, withRunnerLock, type FoundRunner,
  runnerProcess, type RepairDeps, hostedRecord, runnerCommandOf,
} from '../agent-cli';
import { RunnerStopped, RunnerWedged, runBridge, within } from '../browser-agent';
import { roomId, members, tempDir, room, fakeRepairs, useTempDirs } from './bridge-runner-kit';

useTempDirs();

test('a failed duplicate start cannot hide the live lock holder from repair', async () => {
  for (const person of [false, true]) {
    const dir = tempDir(), agent = { dir, person, roomId };
    writeFileSync(join(dir, 'runner.pid'), '71');
    writeFileSync(join(dir, 'runner.run.lock'), '70');
    writeFileSync(join(dir, 'runner-alive.json'), JSON.stringify({ pid: 70, at: Date.now() }));
    const inspect = { alive: (pid: number) => pid === 70, commandLine: () => `bun meshrooms.js ${person ? 'person-run' : 'run'} --room ${roomId} --vfs --no-canvas` };
    const f = fakeRepairs({});
    const runner = () => runnerProcess(agent, 0, undefined, inspect);
    expect(await repairRunner({ ...f.deps, runner })).toMatchObject({ outcome: 'kept', pid: 70 });
    expect(f.calls).not.toContain('start');
    expect(runnerProcess(agent, 0, undefined, { ...inspect, commandLine: () => 'other.exe' })).toBeUndefined();
    expect(runnerProcess(agent, 0, undefined, { ...inspect, commandLine: () => '' })).toMatchObject({ pid: 70, verified: false });
  }
});

test('a runner the daemon hosts is known by the daemon\'s command line while its record names it, and no longer once it ended', () => {
  const dir = tempDir(), agent = { dir, person: false, roomId }, daemon = 4100;
  const daemonLine = `"C:\\Users\\me\\.bun\\bin\\bun.exe" --no-env-file "C:\\Users\\me\\.meshrooms\\bin\\meshrooms.js" daemon run --approvals`;
  writeFileSync(join(dir, 'runner.pid'), String(daemon));
  writeFileSync(join(dir, 'runner.run.lock'), String(daemon));
  writeFileSync(join(dir, 'runner-alive.json'), JSON.stringify({ pid: daemon, at: Date.now() }));
  const inspect = { alive: (pid: number) => pid === daemon, commandLine: () => daemonLine };
  // No record says it hosts the room: the daemon's command line is no runner's.
  expect(runnerProcess(agent, 0, undefined, inspect)).toBeUndefined();
  expect(runnerCommandOf(agent, daemon, {})(daemonLine)).toBe(false);
  // Hosted: found, and verified by the daemon's own command line.
  writeFileSync(join(dir, 'runner.json'), JSON.stringify({ pid: daemon, version: '0.1.0', host: 'daemon' }));
  expect(runnerProcess(agent, 0, undefined, inspect)).toMatchObject({ pid: daemon, verified: true });
  expect(hostedRecord({ pid: daemon, host: 'daemon' }, daemon)).toBe(true);
  // A record for another pid doesn't make this daemon the runner, nor does any other command line.
  expect(runnerCommandOf(agent, daemon, { pid: daemon + 1, host: 'daemon' })(daemonLine)).toBe(false);
  expect(runnerCommandOf(agent, daemon, { pid: daemon, host: 'daemon' })('bun test')).toBe(false);
  // Ended: the daemon lives on, but the room's runner doesn't.
  writeFileSync(join(dir, 'runner.json'), JSON.stringify({ pid: daemon, version: '0.1.0', host: 'daemon', ended: Date.now() }));
  expect(runnerProcess(agent, 0, undefined, inspect)).toBeUndefined();
  expect(hostedRecord({ pid: daemon, host: 'daemon', ended: 1 }, daemon)).toBe(false);
  // A runner process's own command line is a runner as ever, whatever the record says.
  expect(runnerCommandOf(agent, daemon, {})(`bun meshrooms.js run --room ${roomId} --vfs`)).toBe(true);
});

test('stopRunner never kills its own process: a hosted runner is stopped through its host', async () => {
  let killed = 0;
  const done = await stopRunner(roomId, process.pid, { info: () => ({ command: 'bun meshrooms.js daemon run' }), record: () => ({ pid: process.pid, host: 'daemon' }),
    kill: () => { killed++; return true; }, gone: () => true, sleep: async () => {} });
  expect(done).toBe(false);
  expect(killed).toBe(0);
});

test('commands replace a stuck runner only when they own it: never while a watcher runs, never in a wake, never on a proof alone', async () => {
  const stuck: FoundRunner = { pid: 70, verified: true, stuck: true };
  const attempt = async (options: Parameters<typeof fakeRepairs>[0]) => { const f = fakeRepairs(options); return { ...await repairRunner(f.deps), calls: f.calls, logs: f.logs }; };
  // No watcher: looked at again under the lock, stopped first, and started only once it's gone and no other appeared.
  expect(await attempt({ runner: stuck })).toMatchObject({ outcome: 'restarted', pid: 901, calls: ['look', 'watcher?', 'look', 'stop 70', 'look', 'start'] });
  // A watcher runs: it owns the runner, and repairs it itself.
  expect(await attempt({ runner: stuck, watcher: true })).toMatchObject({ outcome: 'watcher', calls: ['look', 'watcher?'] });
  // In a wake the command doesn't even look.
  expect(await attempt({ runner: stuck, inWake: true })).toMatchObject({ outcome: 'wake', calls: [] });
  // Known only by its proof of life (a sandbox hides processes): never killed on that word, no second one, and said so.
  const unverified = await attempt({ runner: { ...stuck, verified: false } });
  expect(unverified).toMatchObject({ outcome: 'unverified', calls: ['look', 'watcher?', 'look'] });
  expect(unverified.logs.join()).toContain("can't be inspected");
  // One that couldn't be confirmed and stopped keeps the device: no second runner, and said so.
  const kept = await attempt({ runner: stuck, stops: false });
  expect(kept).toMatchObject({ outcome: 'not-stopped', calls: ['look', 'watcher?', 'look', 'stop 70'] });
  expect(kept.logs.join()).toContain('not starting a second one');
  // Another process holds the lock (it is repairing it): left to that one.
  expect(await attempt({ runner: stuck, busy: true })).toMatchObject({ outcome: 'busy' });
  // A healthy runner is kept; a missing one is started unless a watcher runs.
  expect(await attempt({ runner: { ...stuck, stuck: false } })).toMatchObject({ outcome: 'kept', pid: 70, calls: ['look'] });
  expect(await attempt({})).toMatchObject({ outcome: 'started', pid: 901, calls: ['look', 'watcher?', 'look', 'start'] });
  expect(await attempt({ watcher: true })).toMatchObject({ outcome: 'watcher' });
  // One listen (or the watcher) found broken is replaced like a stuck one.
  expect(await attempt({ runner: { ...stuck, stuck: false }, broken: true })).toMatchObject({ outcome: 'restarted' });
  // Another version is replaced, and says which; that is no repair, so the backoff neither applies nor starts.
  const outdated = fakeRepairs({ runner: { ...stuck, stuck: false, outdated: '0.1.0' }, lastRepair: 999_000 });
  expect(await repairRunner(outdated.deps)).toMatchObject({ outcome: 'replaced', replaced: '0.1.0' });
  expect(outdated.repaired()).toBe(999_000);
});

test('a stuck runner is replaced at most once in the backoff, and a runner that appeared meanwhile is kept', async () => {
  const stuck: FoundRunner = { pid: 70, verified: true, stuck: true };
  const first = fakeRepairs({ runner: stuck });
  expect(await repairRunner(first.deps)).toMatchObject({ outcome: 'restarted' });
  expect(first.repaired()).toBe(1_000_000);
  // Replaced again within the backoff: left alone, and said so.
  const soon = fakeRepairs({ runner: stuck, lastRepair: 1_000_000 - REPAIR_BACKOFF_MS + 1 });
  expect(await repairRunner(soon.deps)).toMatchObject({ outcome: 'backoff', pid: 70 });
  expect(soon.calls).not.toContain('stop 70');
  expect(soon.logs.join()).toContain('already replaced');
  expect(await repairRunner(fakeRepairs({ runner: stuck, lastRepair: 1_000_000 - REPAIR_BACKOFF_MS }).deps)).toMatchObject({ outcome: 'restarted' });
  // A stop that failed replaced nothing: it is not recorded, so the next try isn't held back by a replacement that never was.
  const failedStop = fakeRepairs({ runner: stuck, stops: false });
  expect(await repairRunner(failedStop.deps)).toMatchObject({ outcome: 'not-stopped' });
  expect(failedStop.repaired()).toBeUndefined();
  // A runner found broken, but another took its place before the lock was taken: that one gets its own time.
  const f = fakeRepairs({ runner: { ...stuck, stuck: false }, broken: true });
  const look = f.deps.runner;
  let looks = 0;
  f.deps.runner = () => ++looks === 1 ? look() : { pid: 71, verified: true, stuck: false };
  expect(await repairRunner(f.deps)).toMatchObject({ outcome: 'kept', pid: 71 });
  // A live runner that appeared while the stuck one was stopped (a bridge that doesn't take the lock): no second one.
  const g = fakeRepairs({ runner: stuck });
  const stop = g.deps.stop;
  let appeared = false;
  g.deps.stop = async pid => { const done = await stop(pid); appeared = true; return done; };
  const gLook = g.deps.runner;
  g.deps.runner = () => appeared ? { pid: 72, verified: true, stuck: false } : gLook();
  expect(await repairRunner(g.deps)).toMatchObject({ outcome: 'kept', pid: 72 });
  expect(g.calls).not.toContain('start');
  // But the runner just stopped can still seem there for a moment (its proof stays fresh; on Linux it may not be reaped
  // yet): that is not another runner, and the new one starts.
  const h = fakeRepairs({ runner: stuck });
  const hStop = h.deps.stop;
  let stopped = false;
  h.deps.stop = async pid => { stopped = await hStop(pid); return stopped; };
  const hLook = h.deps.runner;
  h.deps.runner = () => stopped && !h.calls.includes('start') ? { ...stuck, stuck: false } : hLook();
  expect(await repairRunner(h.deps)).toMatchObject({ outcome: 'restarted', pid: 901 });
  expect(h.calls.at(-1)).toBe('start');
});

test('a runner whose polls keep failing is replaced when the room service answers this process, and kept through an outage', async () => {
  // The fakes' clock stands at 1,000,000: polls failing for two minutes, or for thirty seconds.
  const failing = (ms: number): FoundRunner => ({ pid: 70, verified: true, stuck: false, polledAt: 1_000_000 - ms, silence: { since: 1_000_000 - ms, failure: 'fetch failed' } });
  // The service answers this process: the runner's own networking is broken, and a fresh one fixes it. Asked once.
  const isolated = fakeRepairs({ runner: failing(120_000), serviceAnswers: true });
  expect(await repairRunner(isolated.deps)).toMatchObject({ outcome: 'restarted', pid: 901 });
  expect(isolated.calls).toEqual(['look', 'watcher?', 'probe', 'watcher?', 'look', 'watcher?', 'stop 70', 'look', 'start']);
  expect(isolated.logs.join()).toContain(`room service answers but the runner's polls fail since ${new Date(1_000_000 - 120_000).toISOString()}: replacing`);
  expect(isolated.repaired()).toBe(1_000_000);
  // Within the backoff: left alone, and said so.
  const soon = fakeRepairs({ runner: failing(120_000), serviceAnswers: true, lastRepair: 1_000_000 - 60_000 });
  expect(await repairRunner(soon.deps)).toMatchObject({ outcome: 'backoff', pid: 70 });
  expect(soon.calls).not.toContain('stop 70');
  // The service doesn't answer this process either: an outage. Reported, never a kill.
  const outage = fakeRepairs({ runner: failing(120_000), serviceAnswers: false });
  expect(await repairRunner(outage.deps)).toMatchObject({ outcome: 'kept', pid: 70 });
  expect(outage.calls).toEqual(['look', 'watcher?', 'probe']);
  expect(outage.repaired()).toBeUndefined();
  // The service answered the runner's polls, with a rate limit or a server error: it was reached, so a healthy probe
  // proves nothing about the runner's networking. Kept, and no request is made.
  for (const status of [429, 500]) {
    const rejected = fakeRepairs({ runner: { ...failing(120_000), silence: { since: 1_000_000 - 120_000, failure: 'Rejected', status } }, serviceAnswers: true });
    expect(await repairRunner(rejected.deps)).toMatchObject({ outcome: 'kept', pid: 70 });
    expect(rejected.calls).not.toContain('probe');
    expect(rejected.repaired()).toBeUndefined();
  }
  // Failing for under a minute: nothing to check yet, so no request is made.
  const brief = fakeRepairs({ runner: failing(30_000), serviceAnswers: true });
  expect(await repairRunner(brief.deps)).toMatchObject({ outcome: 'kept' });
  expect(brief.calls).not.toContain('probe');
  // Only the runner's owner asks: never while a watcher runs, never in a wake.
  const watched = fakeRepairs({ runner: failing(120_000), serviceAnswers: true, watcher: true });
  expect(await repairRunner(watched.deps)).toMatchObject({ outcome: 'kept' });
  expect(watched.calls).not.toContain('probe');
  const woken = fakeRepairs({ runner: failing(120_000), serviceAnswers: true, inWake: true });
  expect(await repairRunner(woken.deps)).toMatchObject({ outcome: 'wake' });
  expect(woken.calls).toEqual([]);
});

test('the probe asks the room service\'s health endpoint at the runner\'s origin, and anything but ok: true is an outage', async () => {
  const asked: string[] = [];
  const answer = (response: () => Response | Promise<Response>) => (async (url: string | URL | Request) => { asked.push(String(url)); return response(); }) as unknown as typeof fetch;
  expect(await probeRoomService('https://rooms.example', answer(() => Response.json({ ok: true })))).toBe(true);
  expect(asked).toEqual(['https://rooms.example/api/lobby/health']);
  expect(await probeRoomService('https://rooms.example', answer(() => Response.json({ ok: false })))).toBe(false);
  expect(await probeRoomService('https://rooms.example', answer(() => new Response('down', { status: 503 })))).toBe(false);
  expect(await probeRoomService('https://rooms.example', answer(() => new Response('<html>', { status: 200 })))).toBe(false);
  expect(await probeRoomService('https://rooms.example', answer(() => { throw new Error('fetch failed'); }))).toBe(false);
  // One that never answers gives up after its timeout.
  const hang = ((_: unknown, init?: RequestInit) => new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('timed out'))))) as unknown as typeof fetch;
  expect(await probeRoomService('https://rooms.example', hang, 100)).toBe(false);
});

test('two commands repairing one stuck runner at once start exactly one runner between them, thanks to the runner lock', async () => {
  const dir = tempDir();
  const race = async (lock: RepairDeps['lock']) => {
    // One shared runner table, as runner.pid is on disk; stopping and starting each take a moment, as they do for real.
    const table = { pid: 70 as number | undefined, stuck: true }, starts: number[] = [];
    const deps = (): RepairDeps => ({ inWake: false, watcherRuns: () => false, lock, probe: async () => false,
      runner: () => table.pid === undefined ? undefined : { pid: table.pid, verified: true, stuck: table.stuck },
      stop: async () => { await Bun.sleep(100); table.pid = undefined; return true; },
      start: async () => { await Bun.sleep(100); const pid = 100 + starts.length; starts.push(pid); table.pid = pid; table.stuck = false; return pid; },
      lastRepair: () => undefined, recordRepair: () => {}, now: Date.now, log: () => {} });
    const outcomes = await Promise.all([repairRunner(deps()), repairRunner(deps())]);
    return { starts, outcomes: outcomes.map(o => o.outcome).sort() };
  };
  // With the lock: the second looks again once the first is done, and keeps the runner the first started.
  expect(await race(work => withRunnerLock(dir, work))).toEqual({ starts: [100], outcomes: ['kept', 'restarted'] });
  expect(existsSync(join(dir, RUNNER_LOCK))).toBe(false);
  // Without it, both stop and both start: the second runner this test exists to rule out.
  expect((await race(async work => work())).starts).toHaveLength(2);
});

test('the runner lock waits for its holder, gives up after its wait, and takes over one whose holder is gone', async () => {
  const dir = tempDir(), lock = join(dir, RUNNER_LOCK);
  // Held by a live process (this one): a second taker waits, then gives up without running its work.
  writeFileSync(lock, String(process.pid));
  let ran = false;
  expect(await withRunnerLock(dir, async () => { ran = true; }, 300)).toBe('busy');
  expect(ran).toBe(false);
  // Its holder crashed: the lock names a process that is gone, so it is taken over.
  writeFileSync(lock, '2147483000');
  expect(await withRunnerLock(dir, async () => 'done', 300)).toBe('done');
  expect(existsSync(lock)).toBe(false);
  // A file that names no process is never taken over.
  writeFileSync(lock, 'junk');
  await expect(withRunnerLock(dir, async () => 'done', 300)).rejects.toThrow("doesn't name the runner start that made it");
});

test('recording a runner start asks until the system reports when the process started', () => {
  let looks = 0;
  const started = runnerStarted(70, () => ++looks < 3 ? undefined : { started: '2026-01-01T00:00:00.0000000Z' }, () => {}, 1_000);
  expect(started).toBe('2026-01-01T00:00:00.0000000Z');
  expect(looks).toBe(3);
});

test('recording a runner start stops asking once its budget has passed', () => {
  let now = 0, slept = 0;
  const started = runnerStarted(70, () => undefined, ms => { slept += ms; now += ms; }, 250, () => now);
  expect(started).toBeUndefined();
  expect(slept).toBe(250);
});

test('H-6: runnerStarted bails immediately when process inspection is unavailable in a sandbox or container', () => {
  let looks = 0, slept = 0;
  const started = runnerStarted(70, () => { looks++; return { unavailable: true }; }, ms => { slept += ms; }, 15_000);
  expect(started).toBeUndefined();
  expect(looks).toBe(1);
  expect(slept).toBe(0);
});

test('H-8: locks only fall back from hardlink on no-hardlink errnos, retry brief empty locks, and reclaim expired short-held locks', async () => {
  const { takeLock, tryLock } = await import('../locks');
  const { utimesSync } = await import('node:fs');
  const dir = tempDir();
  // takeLock rethrows unexpected errors like ENOSPC instead of falling back to wx.
  const enospcPath = join(dir, 'enospc.lock');
  expect(() => takeLock(enospcPath, () => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); })).toThrow('no space');
  expect(existsSync(enospcPath)).toBe(false);
  // takeLock DOES fall back to wx on ENOTSUP/EXDEV/EPERM/ENOSYS/EOPNOTSUPP.
  const fallbackPath = join(dir, 'notsup.lock');
  takeLock(fallbackPath, () => { throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' }); });
  expect(existsSync(fallbackPath)).toBe(true);

  // An expired short-held runner.lock (even with junk/crashed content) ages out past maxAgeMs instead of deadlocking forever.
  const runnerLock = join(dir, RUNNER_LOCK);
  writeFileSync(runnerLock, '');
  const old = new Date(Date.now() - 180_000);
  utimesSync(runnerLock, old, old);
  expect(await withRunnerLock(dir, async () => 'recovered', 300)).toBe('recovered');
  expect(existsSync(runnerLock)).toBe(false);

  // Stale reclaim marker with maxAgeMs is cleared instead of throwing permanently.
  const aged = join(dir, 'aged.lock');
  writeFileSync(aged, String(process.pid));
  writeFileSync(`${aged}.reclaim`, '2147483000');
  utimesSync(aged, old, old);
  utimesSync(`${aged}.reclaim`, old, old);
  expect(tryLock(aged, 'aged', undefined, { maxAgeMs: 30_000 })).toBe(false);
  expect(existsSync(`${aged}.reclaim`)).toBe(false);
  expect(tryLock(aged, 'aged', undefined, { maxAgeMs: 30_000 })).toBe(true);
});

test('a runner is stopped only while it still is this room\'s runner, and nothing new starts until it is gone', async () => {
  const room = '0190a000-0000-7000-8000-00000000000a', command = `bun /opt/meshrooms/bin/meshrooms.js run --room ${room}`, started = '2026-01-01T10:00:00.0000000Z';
  const record = { pid: 70, started };
  expect(sameRunner(room, 70, record, { command, started })).toBe(true);
  expect(sameRunner(room, 70, record, { command, started: '2026-01-01T11:00:00.0000000Z' })).toBe(false); // Its pid, reused.
  expect(sameRunner(room, 70, record, { command })).toBe(false); // A start time it can't read: fails closed.
  expect(sameRunner(room, 70, record, { command: 'bun test', started })).toBe(false);
  expect(sameRunner(room, 70, record, { command: command.replace(room, crypto.randomUUID()), started })).toBe(false);
  expect(sameRunner(room, 70, record, undefined)).toBe(false);
  // A runner started before start times were recorded is known by its exact command line, as before.
  expect(sameRunner(room, 70, { pid: 70 }, { command })).toBe(true);
  expect(sameRunner(room, 70, { pid: 71, started }, { command })).toBe(true);

  const stop = async (info: { command: string; started?: string } | undefined, kills: boolean, goneAfter: number) => {
    let looks = 0, killed = 0;
    const done = await stopRunner(room, 70, { info: () => info, record: () => record, kill: (_pid, stillSame) => { killed++; expect(stillSame()).toBe(!!info); return kills; },
      gone: () => ++looks > goneAfter, sleep: async () => {} });
    return { done, killed };
  };
  expect(await stop({ command, started }, true, 3)).toEqual({ done: true, killed: 1 });
  expect(await stop({ command, started: 'later' }, true, 0)).toEqual({ done: false, killed: 0 });
  expect(await stop(undefined, true, 0)).toEqual({ done: false, killed: 0 });
  // Not its own process group (or no ps to tell): not signalled, so not stopped.
  expect(await stop({ command, started }, false, 0)).toEqual({ done: false, killed: 1 });
  // It never went: the caller must not start another.
  expect(await stop({ command, started }, true, Infinity)).toEqual({ done: false, killed: 1 });
});

test('run exits when the runner wedges, so nothing of it lingers beside the next one; other failures still surface', async () => {
  const r = room(), exits: number[] = [], logs: string[] = [];
  const deps = (bridge: () => Promise<unknown>) => ({ check: async () => {}, bridge, exit: (code: number) => { exits.push(code); }, log: (line: string) => logs.push(line) });
  await runRunner(r.agent, deps(async () => { throw new RunnerWedged("The runner's outbox step never finished; start the runner again."); }));
  expect(exits).toEqual([1]);
  expect(logs).toEqual(["The runner's outbox step never finished; start the runner again."]);
  await expect(runRunner(r.agent, deps(async () => { throw Object.assign(new Error('This room was closed by its host.'), { status: 410, code: 'room-closed' }); }))).rejects.toThrow('closed by its host');
  expect(exits).toEqual([1]);
});

test('a second runner exits with 7 and names the first instead of starting, and a runner that is stopped on purpose exits with its code and gives its lock back', async () => {
  const r = room(), exits: number[] = [], logs: string[] = [];
  let bridged = 0, released = 0;
  const base = { check: async () => {}, exit: (code: number) => { exits.push(code); }, log: (line: string) => logs.push(line) };
  await runRunner(r.agent, { ...base, claim: () => ({ ok: false as const, holder: 4242, scope: 'folder' as const }), bridge: async () => { bridged++; } });
  expect(exits).toEqual([7]);
  expect(bridged).toBe(0);
  expect(logs).toHaveLength(1);
  expect(logs[0]).toContain('pid 4242');
  expect(logs[0]).toContain('agent folder');
  // The same for another folder with this device's identity.
  await runRunner(r.agent, { ...base, claim: () => ({ ok: false as const, holder: undefined, scope: 'device' as const }), bridge: async () => { bridged++; } });
  expect(exits).toEqual([7, 7]);
  expect(logs[1]).toContain('device');
  // Holding the lock: the bridge runs, is handed the stop check, and the lock is released however it ends.
  const claim = { ok: true as const, held: () => true, release: () => { released++; } };
  let asked: (() => unknown) | undefined;
  await runRunner(r.agent, { ...base, claim: () => claim, parentAlive: () => true, bridge: async (_agent, extra) => { asked = extra.shouldStop; } }, { parent: 99 });
  expect(released).toBe(1);
  expect(asked?.()).toBeUndefined();
  await runRunner(r.agent, { ...base, claim: () => claim, parentAlive: () => false, bridge: async (_agent, extra) => { throw new RunnerStopped(extra.shouldStop()!.reason, extra.shouldStop()!.code); } }, { parent: 99 });
  expect(exits.at(-1)).toBe(6);
  expect(released).toBe(2);
  await expect(runRunner(r.agent, { ...base, claim: () => claim, bridge: async () => { throw new Error('boom'); } })).rejects.toThrow('boom');
  expect(released).toBe(3);
});

test('a runner whose device was removed (403) says so once, stops retrying and exits with 4, leaving the proof that it was removed', async () => {
  let polls = 0;
  const r = room({ status: () => { polls++; return Promise.reject(Object.assign(new Error('This device was removed from the room.'), { status: 403 })); } });
  const logs: string[] = [];
  const outcome = await runBridge(r.agent, line => logs.push(line), { pause: r.pause, deniedExitMs: 300 }).then(() => undefined, error => error);
  expect(outcome).toBeInstanceOf(RunnerStopped);
  expect((outcome as RunnerStopped).code).toBe(4);
  // Many polls, one line: the refusal is not logged on every pass.
  expect(polls).toBeGreaterThan(3);
  expect(logs.filter(line => line.includes('refused this device (403)'))).toHaveLength(1);
  expect(logs.some(line => line.includes('exiting without retrying'))).toBe(true);
  expect(r.proof().removedSince).toBeGreaterThan(0);
  // It no longer polls once it has gone.
  const settled = polls;
  await Bun.sleep(100);
  expect(polls).toBe(settled);
});

test("a runner whose agent's place was handed to another agent app sends nothing more for it and stops (Replace agent)", async () => {
  // The old agent app was stuck (out of quota) while its operator replaced it; it recovers with a reply in its outbox.
  const actions: string[] = [];
  const r = room({
    answer: async action => { actions.push(action); return {}; },
    status: () => Promise.resolve({ roomId, epoch: 'one', replaced: { at: Date.now() } }),
  });
  const reply = r.queue('Deploy finished');
  const logs: string[] = [];
  const outcome = await runBridge(r.agent, line => logs.push(line), { pause: r.pause, deniedExitMs: 300 }).then(() => undefined, error => error);
  expect(outcome).toBeInstanceOf(RunnerStopped);
  expect((outcome as RunnerStopped).code).toBe(4);
  expect((outcome as RunnerStopped).message).toBe('This agent’s place in the room was handed to another agent app.');
  expect(logs.filter(line => line === 'this agent’s place in the room was handed to another agent app')).toHaveLength(1);
  // Nothing it had queued went out under the agent's name, and it asked the room for nothing but its status.
  expect(r.stored(reply)).toBe(0);
  expect(actions).toEqual([]);
});

test('a runner answered "not admitted" after it was a member exits once the removal has lasted, and one that is admitted again before then goes on', async () => {
  const r = room({ status: () => Promise.resolve({ roomId, epoch: 'one', members, devices: [], settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true } }) });
  const logs: string[] = [];
  const outcome = await runBridge(r.agent, line => logs.push(line), { pause: r.pause, deniedExitMs: 300 }).then(() => undefined, error => error);
  expect(outcome).toBeInstanceOf(RunnerStopped);
  expect((outcome as RunnerStopped).code).toBe(4);
  expect(logs.filter(line => line === 'not admitted to this room')).toHaveLength(1);
  // A brief refusal that ends before the limit never stops the runner.
  let refuse = true;
  const brief = room({ status: () => refuse ? Promise.reject(Object.assign(new Error('not admitted to this room'), { status: 403 })) : undefined });
  const controller = new AbortController();
  const running = runBridge(brief.agent, () => {}, { pause: brief.pause, deniedExitMs: 5_000, signal: controller.signal }).then(() => 'ended', error => error);
  await Bun.sleep(150);
  refuse = false;
  await brief.until(() => brief.proof().polledAt > 0);
  expect(brief.proof().removedSince).toBeUndefined();
  controller.abort();
  expect(await running).toBe('ended');
});

test('a runner asked to stop (its parent is gone, or another runner took its place) retires its peers and exits with that code', async () => {
  const r = room();
  const logs: string[] = [];
  let stop: { reason: string; code: 6 | 8 } | undefined;
  const bridge = runBridge(r.agent, line => logs.push(line), { pause: r.pause, shouldStop: () => stop }).then(() => undefined, error => error);
  await r.until(() => r.state.polls >= 3);
  stop = { reason: 'its parent process (pid 1) is gone', code: 6 };
  const outcome = await bridge;
  expect(outcome).toBeInstanceOf(RunnerStopped);
  expect((outcome as RunnerStopped).code).toBe(6);
  expect(logs).toContain('stopping: its parent process (pid 1) is gone');
});
