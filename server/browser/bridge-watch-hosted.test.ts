import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrowserAgent, listenRemembering, peekWork } from '../browser-agent';
import { watcherLookup } from '../agent-cli';
import { beginHeadless, endHeadless, endLeftHeadless, headlessStarted, liveGate, liveHold, readLease, type LiveDeps } from '../agent-live';
import { running } from '../locks';
import { emptyState, runProgram, sessionLedger, watchLoop, type RunOutcome, type WatchConfig, type WatchDeps, type WatchState } from '../agent-watch';

// A watcher the daemon hosts (agent-cli.ts startHostedWatcher) is stopped by the daemon, not by a signal to a process of
// its own. These are the pieces that make that safe: a run it was waiting on is let go and left for the next watcher, and
// nothing takes the daemon for a watcher process it may signal.

const alex = crypto.randomUUID(), wren = crypto.randomUUID(), deviceId = 'a'.repeat(64);
const roster = { memberId: wren, ownerId: alex, members: [{ id: alex, name: 'Alex', role: 'human' as const }, { id: wren, name: 'Wren', role: 'agent' as const, operatorId: alex }], devices: [] };
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tempDir = () => { const dir = mkdtempSync(join(realpathSync(tmpdir()), 'mr-watch-hosted-')); dirs.push(dir); return dir; };

function room() {
  const home = tempDir(), roomId = crypto.randomUUID();
  const agent = new BrowserAgent(home, 'http://127.0.0.1:1', roomId);
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify(roster));
  writeFileSync(join(agent.dir, 'settings.json'), JSON.stringify({ floor: 'humans-first' }));
  writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin: 'http://127.0.0.1:1', roomId }));
  return {
    agent, home, roomId,
    say(text: string, memberId = alex, replyTo?: string) {
      const body = { kind: 'message', roomId, id: crypto.randomUUID(), deviceId, memberId, text, at: Date.now(), ...(replyTo ? { replyTo } : {}) };
      writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify([...agent.messages(), { packet: { body, signature: '' }, targets: [], receipts: [] }]));
      return body.id;
    },
    cursor: () => JSON.stringify(agent.listenCursor() ?? null),
    actions: () => agent.messages().filter(m => m.packet.body.memberId === wren).length,
  };
}
type Room = ReturnType<typeof room>;
const DAEMON = 777, RUN = 4242;
const config: Pick<WatchConfig, 'maxWakesPerHour' | 'maxAgentWakesPerHour' | 'harness'> = { maxWakesPerHour: 20, maxAgentWakesPerHour: 30, harness: 'claude' };

/** A watcher's deps in the daemon: its pid is the daemon's, and the room's live lease and session line are real files. */
function watcherDeps(r: Room, clock: { now: number }, options: { run: WatchDeps['run']; stopped: () => boolean; state: { value: WatchState }; logs: string[];
  alive: (pid: number) => boolean; ledger: ReturnType<typeof sessionLedger> }): WatchDeps {
  const live: LiveDeps = { now: () => clock.now, alive: options.alive, verify: () => 'unknown', lock: work => work() };
  return {
    now: () => clock.now,
    sleep: async ms => { clock.now += ms; await Promise.resolve(); },
    peek: () => peekWork(r.agent),
    cursor: r.cursor,
    restoreCursor: saved => { const cursor = JSON.parse(saved); if (cursor) r.agent.saveListenCursor(cursor); },
    ownActions: r.actions,
    activity: { idle: () => {}, working: () => {}, touch: () => {}, setNote: () => {}, currentNote: () => undefined },
    run: options.run, ensureRunner: async () => {},
    runAlive: run => options.alive(run.pid) ? (run.started === 'started-4242' ? true : 'unknown') : false,
    killRun: () => {},
    agentWakes: { recent: () => 0, add: () => {} },
    claimSession: () => options.ledger.claim(),
    withdrawSession: () => options.ledger.withdraw(),
    leftRunEnded: run => { options.ledger.endLeftRun(run); endLeftHeadless(r.agent.dir, run, live); },
    log: line => options.logs.push(line),
    readState: () => structuredClone(options.state.value), writeState: next => { options.state.value = structuredClone(next); },
    stopped: options.stopped,
    live: {
      check: () => liveGate(r.agent.dir, live, { cursor: r.cursor, actions: r.actions }),
      begin: () => beginHeadless(r.agent.dir, DAEMON, 21 * 60_000, live),
      started: run => headlessStarted(r.agent.dir, DAEMON, run, live),
      end: () => endHeadless(r.agent.dir, DAEMON, live),
    },
  };
}

test('a hosted watcher stopped mid-run lets the run go: its record, offer, live lease and session turn stay for the next watcher, which waits for it', async () => {
  const r = room();
  r.say('Morning, everyone'); await listenRemembering(r.agent, 1);
  const mention = r.say('@Wren can you look?');
  const clock = { now: 1_000_000 }, state = { value: emptyState() }, logs: string[] = [], locks = tempDir();
  // The run lives on after its watcher stopped, until the test says it ended.
  let runLives = true, stop = false;
  const alive = (pid: number) => pid === DAEMON || (pid === RUN && runLives);
  const ledger = sessionLedger(locks, 'session', r.roomId, { alive, holdMs: 21 * 60_000, ownedMs: 60_000, freshMs: 30_000, now: () => clock.now, pid: DAEMON });
  // The first watcher: the run starts (its start time read a moment later, as the daemon's table gives it), then the daemon
  // stops the watcher. A later start time for a run that is no longer the one recorded changes nothing.
  const first: WatchDeps['run'] = async onStart => {
    onStart(RUN, { fingerprint: 'room' });
    onStart(RUN, { fingerprint: 'room', started: 'started-4242' }, true);
    onStart(RUN + 1, { fingerprint: 'room', started: 'someone-else' }, true);
    stop = true;
    return { exitCode: null, interrupted: true } satisfies RunOutcome;
  };
  expect(await watchLoop(config, watcherDeps(r, clock, { run: first, stopped: () => stop, state, logs, alive, ledger }))).toBe('stopped');
  expect(logs).toContain('the watcher stopped during a run: the run goes on, and the next watcher waits for it and settles it');
  // Left as a watcher process that ended mid-run leaves them: the run with its whole identity, the offer, the lease, the turn.
  expect(state.value.activeRun).toMatchObject({ pid: RUN, fingerprint: 'room', started: 'started-4242' });
  expect(state.value.offer?.items).toEqual([{ id: mention, kind: 'message' }]);
  expect(readLease(r.agent.dir)).toMatchObject({ state: 'headless', pid: DAEMON, run: RUN });
  expect(ledger.read().running).toMatchObject({ room: r.roomId, watcher: DAEMON, run: RUN });
  // Nothing was settled: no result, and the wake counts as one.
  expect(state.value.lastResult).toBeUndefined();
  expect(state.value.wakes).toHaveLength(1);

  // The next watcher (the same daemon pid, started again) waits for that run, then wakes for the work it left unanswered.
  const runs: string[][] = [];
  stop = false;
  const next: WatchDeps['run'] = async onStart => {
    onStart(RUN + 7, { fingerprint: 'room', started: 'started-4249' });
    const listened = await listenRemembering(r.agent, 1) as { addressed: string[] };
    for (const id of listened.addressed) r.say('On it.', wren, id);
    runs.push(listened.addressed);
    stop = true;
    return { exitCode: 0 };
  };
  let waited = 0;
  const deps = watcherDeps(r, clock, { run: next, stopped: () => stop, state, logs, alive, ledger });
  const sleep = deps.sleep;
  deps.sleep = async ms => { if (runLives && ++waited >= 5) runLives = false; await sleep(ms); };
  expect(await watchLoop(config, deps)).toBe('stopped');
  expect(logs).toContain(`waiting for the harness run the previous watcher started (pid ${RUN}) to finish`);
  expect(waited).toBeGreaterThanOrEqual(5);
  expect(runs).toEqual([[mention]]);
  expect(state.value.activeRun).toBeUndefined();
  expect(state.value.offer).toBeUndefined();
  expect(state.value.lastResult).toMatchObject({ exitCode: 0, replied: true });
  // Its own run ended normally: the lease and the session's turn are given back.
  expect(readLease(r.agent.dir)).toBeUndefined();
  expect(ledger.read().running).toBeUndefined();
});

test('once a run a stopped hosted watcher left has ended, its session turn and live claim end too, though the daemon lives on', async () => {
  const r = room();
  r.say('Morning, everyone'); await listenRemembering(r.agent, 1);
  const mention = r.say('@Wren can you look?');
  const clock = { now: 2_000_000 }, state = { value: emptyState() }, logs: string[] = [], locks = tempDir();
  let runLives = true, stop = false;
  const alive = (pid: number) => pid === DAEMON || (pid === RUN && runLives);
  const options = { alive, holdMs: 21 * 60_000, ownedMs: 60_000, freshMs: 30_000, now: () => clock.now, pid: DAEMON };
  const ledger = sessionLedger(locks, 'session', r.roomId, options), other = sessionLedger(locks, 'session', 'another-room', options);
  const live: LiveDeps = { now: () => clock.now, alive, verify: () => 'unknown', lock: work => work() };
  const first: WatchDeps['run'] = async onStart => { onStart(RUN, { fingerprint: 'room', started: 'started-4242' }); stop = true; return { exitCode: null, interrupted: true }; };
  expect(await watchLoop(config, watcherDeps(r, clock, { run: first, stopped: () => stop, state, logs, alive, ledger }))).toBe('stopped');
  // While the run goes on, it holds the session (another room of it waits) and the mailbox (a live listener waits).
  expect(other.claim()).toMatchObject({ wait: 'running', room: r.roomId });
  expect(liveHold(readLease(r.agent.dir), live)).toBe('headless');

  // The next watcher of the room, in the same daemon: the run answers the room and ends, and leaves it no work.
  stop = false;
  let waited = 0, wakes = 0;
  const deps = watcherDeps(r, clock, { run: async () => { wakes++; return { exitCode: 0 }; }, stopped: () => stop, state, logs, alive, ledger });
  const sleep = deps.sleep;
  deps.sleep = async ms => {
    if (++waited === 3) { await listenRemembering(r.agent, 1); r.say('On it.', wren, mention); runLives = false; }
    if (waited > 12) stop = true;
    await sleep(ms);
  };
  expect(await watchLoop(config, deps)).toBe('stopped');
  expect(logs).toContain(`waiting for the harness run the previous watcher started (pid ${RUN}) to finish`);
  expect(wakes).toBe(0);
  // Well before the turn's time ran out (21 min): the session is free for the other room, and the mailbox for a listener.
  expect(clock.now - 2_000_000).toBeLessThan(5 * 60_000);
  expect(ledger.read().running).toBeUndefined();
  expect('started' in (other.claim() as object)).toBe(true);
  expect(readLease(r.agent.dir)).toBeUndefined();
});

test('a run whose watcher stops is let go, never killed: it resolves as interrupted at once, and the harness goes on to finish', async () => {
  const dir = tempDir(), done = join(dir, 'done.txt');
  const script = join(dir, 'harness.js');
  writeFileSync(script, `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(done)}, 'finished'), 1500);`);
  const stop = new AbortController();
  let started: number | undefined;
  const at = Date.now();
  const result = await runProgram({ file: process.execPath, args: [script] }, { cwd: dir, env: process.env, timeoutMs: 60_000, output: join(dir, 'run'),
    onStart: pid => { started = pid; setTimeout(() => stop.abort(), 50); }, signal: stop.signal });
  expect(result.interrupted).toBe(true);
  expect(result.exitCode).toBeNull();
  expect(started).toBeGreaterThan(0);
  expect(Date.now() - at).toBeLessThan(1_200);
  expect(existsSync(done)).toBe(false);
  for (const by = Date.now() + 15_000; !existsSync(done) && Date.now() < by;) await Bun.sleep(100);
  expect(readFileSync(done, 'utf8')).toBe('finished');
  // Stopped before it began: bails before spawn, so no child process is started at all.
  const early = new AbortController(); early.abort();
  let earlyPid: number | undefined;
  const second = await runProgram({ file: process.execPath, args: ['-e', '0'] }, { cwd: dir, env: process.env, timeoutMs: 60_000, output: join(dir, 'run2'),
    onStart: pid => { earlyPid = pid; }, signal: early.signal });
  expect(second.interrupted).toBe(true);
  expect(earlyPid).toBeUndefined();
  // The first harness ends on its own (the folder it runs in is removed after the test).
  for (const by = Date.now() + 15_000; running(started!) && Date.now() < by;) await Bun.sleep(100);
  expect(running(started!)).toBe(false);
}, 30_000);

test('runProgram detaches its abort listener when a wake finishes or fails so completed wakes never leak on control.signal', async () => {
  const dir = tempDir();
  const control = new AbortController();
  let active = 0;
  const add = control.signal.addEventListener.bind(control.signal);
  const remove = control.signal.removeEventListener.bind(control.signal);
  const spy = new Proxy(control.signal, {
    get(target, prop, receiver) {
      if (prop === 'addEventListener') return (...args: Parameters<typeof add>) => { if (args[0] === 'abort') active++; return add(...args); };
      if (prop === 'removeEventListener') return (...args: Parameters<typeof remove>) => { if (args[0] === 'abort') active--; return remove(...args); };
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
  // Completed run: abort listener is removed on close.
  const ok = await runProgram({ file: process.execPath, args: ['-e', 'process.exit(0)'] }, { cwd: dir, env: process.env, timeoutMs: 30_000, output: join(dir, 'ok'), signal: spy });
  expect(ok.exitCode).toBe(0);
  expect(active).toBe(0);
  // Spawn failure: abort listener is not left attached.
  const failed = await runProgram({ file: join(dir, 'no-such-program-xyz'), args: [] }, { cwd: dir, env: process.env, timeoutMs: 30_000, output: join(dir, 'fail'), signal: spy });
  expect(failed.exitCode).toBeNull();
  expect(active).toBe(0);
}, 30_000);

test('a late onStart(later=true) callback resolving after the watcher stopped never clobbers watch-state.json', async () => {
  const r = room();
  r.say('Morning'); await listenRemembering(r.agent, 1);
  r.say('@Wren ping');
  const clock = { now: 3_000_000 }, state = { value: emptyState() }, logs: string[] = [], locks = tempDir();
  let stop = false;
  let fireLater!: () => void;
  const alive = (pid: number) => pid === DAEMON || pid === RUN;
  const ledger = sessionLedger(locks, 'session', r.roomId, { alive, holdMs: 21 * 60_000, ownedMs: 60_000, freshMs: 30_000, now: () => clock.now, pid: DAEMON });
  const run: WatchDeps['run'] = async onStart => {
    onStart(RUN, { fingerprint: 'room' });
    fireLater = () => onStart(RUN, { fingerprint: 'room', started: 'late-start-time' }, true);
    stop = true;
    return { exitCode: null, interrupted: true };
  };
  expect(await watchLoop(config, watcherDeps(r, clock, { run, stopped: () => stop, state, logs, alive, ledger }))).toBe('stopped');
  // Simulate runWatch writing stoppedAt after watchLoop exits.
  state.value = { ...state.value, stoppedAt: clock.now + 500 };
  // Now the unawaited hosted.fresh() resolves and tries to write the stale state: must be a no-op.
  fireLater();
  expect(state.value.stoppedAt).toBe(clock.now + 500);
  expect(state.value.activeRun?.started).toBeUndefined();
});

test('a hosted watcher is known by the daemon\'s command line and its own state, and is never taken for a watcher process', () => {
  const dir = tempDir(), roomId = crypto.randomUUID(), now = 5_000_000, folder = { dir, roomId };
  writeFileSync(join(dir, 'watch.pid'), String(DAEMON));
  const daemon = 'bun /x/meshrooms.js daemon run', hosted = { pid: DAEMON, host: 'daemon' as const, startedAt: now - 60_000, aliveAt: now - 1_000 };
  const base = { alive: (pid: number) => pid === DAEMON, commandLine: () => daemon, state: () => hosted as Partial<WatchState>, pidWrittenAt: () => now - 60_000, now };
  expect(watcherLookup(folder, base)).toEqual({ pid: DAEMON, how: 'hosted' });
  // A daemon whose state doesn't say it hosts this room's watcher, or says it stopped, or names another pid: no watcher.
  expect(watcherLookup(folder, { ...base, state: () => ({ ...hosted, host: undefined }) })).toBeUndefined();
  expect(watcherLookup(folder, { ...base, state: () => ({ ...hosted, stoppedAt: now - 500 }) })).toBeUndefined();
  expect(watcherLookup(folder, { ...base, state: () => ({ ...hosted, pid: DAEMON + 1 }) })).toBeUndefined();
  // A program that isn't the daemon, whatever the state says: no watcher at all.
  expect(watcherLookup(folder, { ...base, commandLine: () => 'notepad.exe' })).toBeUndefined();
  // A daemon whose command line can't be read is judged by its proof, as any process is: 'proof', which nothing stops.
  expect(watcherLookup(folder, { ...base, commandLine: () => '' })).toEqual({ pid: DAEMON, how: 'proof' });
});
