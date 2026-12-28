/**
 * Session ledger, orphan run identification, registry failure halts, cross-room isolation, and reply idempotency tests
 * split out of bridge-coalesce.test.ts for parallel execution.
 */
import { afterEach, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { wakePrompt } from '../agent-cli';
import {
  HALTED_NOTE, LEDGER_LOCK_MAX_AGE_MS, WATCH_TIMING, canonicalPath, emptyState, processInfo, readHarnessOutput, replyKey, replyRequestId, runFingerprint, runIdentity,
  sessionKey, sessionLedger, wakeReadDenies, watchLoop, writeFresh,
} from '../agent-watch';
import { peekWork } from '../browser-agent';
import { processRuns } from './fake-runner';
import { alex, cleanupCoalesceDirs, deliveries, exec, machine, tempDir, wren } from './bridge-coalesce-kit';

afterEach(cleanupCoalesceDirs);

const longPollTiming = { ...WATCH_TIMING, pollMs: 10_000, heartbeatMs: 300_000 };

test('a watcher restarted while its run still goes (a crash mid-run) waits for it and dispatches nothing twice', async () => {
  const m = machine(), r = m.room();
  const mention = r.say('@Wren can you check the build?');
  // The previous watcher wrote down its offer and started a run, then died; the run goes on, detached.
  const w = m.watcher(r, { until: m.at(600) });
  const offer = { at: m.clock.now, before: JSON.stringify(r.agent.listenCursor()), items: [{ id: mention, kind: 'message' as const }] };
  const prompt = wakePrompt(w.config, wren, m.key, { items: offer.items, answered: [] });
  const promptFile = join(r.agent.dir, 'watch-prompt.txt');
  writeFresh(promptFile, prompt);
  const releaseFile = join(m.base, 'release-orphan');
  r.control({ waitFile: releaseFile, waitMaxMs: 20_000 });
  const child = spawn(process.execPath, [join(m.base, 'fake-harness.js'), promptFile, runFingerprint(w.config)], { detached: true, stdio: 'ignore', windowsHide: true,
    env: { ...process.env, MESHROOMS_WAKE_ROOM: r.roomId, FAKE_CONTROL: r.controlFile } });
  // This test spans two clocks: the child takes real time, while watcher sleeps advance fake time.
  // Release the child once the restarted watcher has confirmed its real pid/start time and entered the orphan wait.
  const exited = new Promise<void>((done, fail) => {
    child.once('error', fail);
    child.once('exit', code => code === 0 ? done() : fail(new Error(`orphan harness exited ${code}`)));
  });
  const sleep = w.deps.sleep;
  w.deps.sleep = async ms => {
    if (!existsSync(releaseFile)) writeFileSync(releaseFile, '1');
    await exited;
    await sleep(ms);
  };
  try {
    let started: string | undefined;
    for (const by = Date.now() + 20_000; !(started = processInfo(child.pid!)?.started);) { if (Date.now() > by) throw new Error('no start time'); await Bun.sleep(50); }
    const run = { pid: child.pid!, startedAt: m.clock.now, fingerprint: runFingerprint(w.config), started };
    w.state.value = { ...emptyState(), activeRun: run, offer };
    // The real identity check: the run is known by its room's mark (on its command line) and its start time.
    w.deps.runAlive = orphan => processRuns(orphan.pid) ? runIdentity(orphan, processInfo(orphan.pid)) : false;
    const logs: string[] = [];
    w.deps.log = line => logs.push(line);
    await watchLoop(exec, w.deps, longPollTiming);
    expect(logs.some(line => line.includes('waiting for the harness run the previous watcher started'))).toBe(true);
    // Its reply counts: the offer it settled is not offered again, and nothing ran a second time.
    expect(deliveries(m.shared)).toHaveLength(1);
    expect(r.replies(mention)).toBe(1);
    expect(w.state.value.offer).toBeUndefined();
    expect(w.state.value.obligations ?? {}).toEqual({});
  } finally { try { process.kill(child.pid!, 'SIGKILL'); } catch { /* Gone. */ } }
}, 60_000);

test('a broken ownership registry is a visible coordination failure: no fail-open, no retry loop, for every room on the session, until bound again', async () => {
  const m = machine(), a = m.room(), b = m.room(), registry = join(m.base, 'registry-broken');
  writeFileSync(registry, '1');
  a.control({ registry }); b.control({ registry });
  a.say('@Wren in A');
  const wa = m.watcher(a, { until: m.at(3600) });
  await watchLoop(exec, wa.deps, longPollTiming);
  // One try, then nothing for an hour.
  expect(deliveries(m.shared)).toEqual([expect.objectContaining({ broken: true })]);
  expect(wa.state.value.halted?.reason).toContain('ActiveSessionRegistryError');
  expect(a.agent.activity()?.note).toBe(HALTED_NOTE);
  expect(wa.ledger.read().halted).toBeDefined();
  // Room B on the same session doesn't offer either.
  b.say('@Wren in B');
  const wb = m.watcher(b, { until: m.at(7200) });
  await watchLoop(exec, wb.deps, longPollTiming);
  expect(deliveries(m.shared)).toHaveLength(1);
  expect(b.agent.activity()?.note).toBe(HALTED_NOTE);
  // Fixed and bound again (a new generation, the ledger's halt cleared by bind): served.
  unlinkSync(registry);
  wb.ledger.clearHalt();
  const again = m.watcher(b, { until: m.at(7800), generation: 'g2' });
  await watchLoop({ ...exec, generation: 'g2' }, again.deps, longPollTiming);
  expect(deliveries(m.shared).filter(d => d.replied?.length)).toHaveLength(1);
}, 60_000);

test('one room can\'t hold up another on the same session: one that keeps failing, or is paused on a breach, leaves the session to the other', async () => {
  const m = machine(), a = m.room(), b = m.room();
  // A's harness never reads the room; then A is held by a hard pause. B must still be served each time it has work.
  a.control({ exitCode: 1, noListen: true, sleepMs: 20 }); b.control({});
  a.say('@Wren in A');
  let bServed = 0, bMentions = 0;
  const end = 1_000_000 + 2 * 3_600_000;
  m.hooks.push(() => {
    // B gets a new mention every ten minutes.
    if (m.clock.now >= 1_000_000 + bMentions * 600_000 && bMentions < 6) { b.say(`@Wren in B ${bMentions}`); bMentions++; }
  });
  const wa = m.watcher(a, { until: () => m.clock.now >= end }), wb = m.watcher(b, { until: () => m.clock.now >= end });
  await Promise.all([watchLoop(exec, wa.deps, longPollTiming), watchLoop(exec, wb.deps, longPollTiming)]);
  bServed = deliveries(m.shared).filter(d => d.room === b.roomId).reduce((n, d) => n + (d.replied?.length ?? 0), 0);
  expect(bServed).toBe(bMentions);
  expect(wa.state.value.paused).toBeDefined();
  // A breach in A pauses A's binding only.
  const c = m.room(), d = m.room();
  c.say('@Wren in C');
  const dMention = d.say('@Wren in D');
  const wc = m.watcher(c, { until: m.at(3 * 3600), outcome: out => ({ ...out, confinementBroken: true }) }), wd = m.watcher(d, { until: m.at(3 * 3600) });
  await Promise.all([watchLoop(exec, wc.deps, longPollTiming), watchLoop(exec, wd.deps, longPollTiming)]);
  expect(wc.state.value.paused).toMatchObject({ hard: true });
  expect(d.replies(dMention)).toBe(1);
  expect(peekWork(d.agent).work).toBe(false);
  expect(deliveries(m.shared).filter(x => x.room === d.roomId && x.replied?.length)).toHaveLength(1);
}, 120_000);

test('a session claim whose wake crashed expires: a gone watcher and run release it, and an overdue one is over', () => {
  const dir = tempDir(), live = new Set([301, 302]);
  let now = 1_000_000;
  const options = (pid: number) => ({ alive: (p: number) => live.has(p), holdMs: 60_000, ownedMs: 300_000, freshMs: 30_000, now: () => now, pid });
  const a = sessionLedger(dir, 'k', 'A', options(301)), b = sessionLedger(dir, 'k', 'B', options(302));
  const claim = a.claim();
  expect('wait' in claim).toBe(false);
  if (!('wait' in claim)) claim.started(4040);
  live.add(4040);
  expect(b.claim()).toMatchObject({ wait: 'running' });
  // A's watcher and its run both die (a crash): the claim is released at once.
  live.delete(301); live.delete(4040);
  expect('wait' in b.claim()).toBe(false);
  // A claim held past its lease is over even with its holders alive.
  const c = sessionLedger(dir, 'k2', 'C', options(302)), d = sessionLedger(dir, 'k2', 'D', { ...options(303) });
  live.add(303);
  expect('wait' in c.claim()).toBe(false);
  expect(d.claim()).toMatchObject({ wait: 'running' });
  now += 61_000;
  expect('wait' in d.claim()).toBe(false);
});

test('every room bound to one session computes one key, however the session is spelled; different sessions never share one', () => {
  const dir = tempDir(), store = join(dir, 'claude-config');
  mkdirSync(store);
  const key = (config: { harness: 'claude' | 'codex' | 'hermes'; session?: string; cwd: string }, env: Record<string, string>) => sessionKey(config, env, dir);
  const base = key({ harness: 'claude', session: 'S1', cwd: dir }, { CLAUDE_CONFIG_DIR: store });
  expect(key({ harness: 'claude', session: ' S1 ', cwd: join(dir, 'x', '..') }, { CLAUDE_CONFIG_DIR: `${store}${process.platform === 'win32' ? '\\' : '/'}` })).toBe(base);
  if (process.platform === 'win32') expect(key({ harness: 'claude', session: 'S1', cwd: dir }, { CLAUDE_CONFIG_DIR: store.toUpperCase().replaceAll('\\', '/') })).toBe(base);
  expect(canonicalPath(store)).toBe(canonicalPath(`${store}/.`));
  expect(key({ harness: 'claude', session: 'S2', cwd: dir }, { CLAUDE_CONFIG_DIR: store })).not.toBe(base);
  expect(key({ harness: 'codex', session: 'S1', cwd: dir }, { CODEX_HOME: store })).not.toBe(base);
  expect(key({ harness: 'claude', session: 'S1', cwd: dir }, { CLAUDE_CONFIG_DIR: join(dir, 'another') })).not.toBe(base);
  // Without an id, the folder decides; with one, it doesn't.
  expect(key({ harness: 'claude', cwd: join(dir, 'a') }, {})).not.toBe(key({ harness: 'claude', cwd: join(dir, 'b') }, {}));
  expect(key({ harness: 'hermes', session: 'S1', cwd: join(dir, 'a') }, {})).toBe(key({ harness: 'hermes', session: 'S1', cwd: join(dir, 'b') }, {}));
  // A uuid is one id in either case; other ids keep theirs.
  const id = '0190A000-ABCD-7000-8000-00000000000F';
  expect(key({ harness: 'claude', session: id, cwd: dir }, { CLAUDE_CONFIG_DIR: store })).toBe(key({ harness: 'claude', session: ` ${id.toLowerCase()}`, cwd: dir }, { CLAUDE_CONFIG_DIR: store }));
  expect(key({ harness: 'codex', session: id, cwd: dir }, {})).toBe(key({ harness: 'codex', session: id.toLowerCase(), cwd: dir }, {}));
  expect(key({ harness: 'hermes', session: '20260101_000000_ABCDEF', cwd: dir }, {})).not.toBe(key({ harness: 'hermes', session: '20260101_000000_abcdef', cwd: dir }, {}));
  // What a hand-edited watch.json holds is not trusted to be text.
  expect(() => sessionKey({ harness: 'exec', cwd: dir, command: 42 as unknown as string })).not.toThrow();
  // exec: the folder and the command as it runs, so {room} is filled in; a template without it is one key for every room.
  const grok = { harness: 'exec' as const, cwd: dir, command: 'bun "/l/meshrooms.js" grok wake --room {room} --prompt-file {prompt_file}' };
  expect(sessionKey({ ...grok, roomId: 'room-a' })).not.toBe(sessionKey({ ...grok, roomId: 'room-b' }));
  expect(sessionKey({ ...grok, roomId: 'room-a' })).toBe(sessionKey({ ...grok, roomId: 'room-a', command: ` ${grok.command} ` }));
  const plain = { harness: 'exec' as const, cwd: dir, command: 'my-agent {prompt_file}' };
  expect(sessionKey({ ...plain, roomId: 'room-a' })).toBe(sessionKey({ ...plain, roomId: 'room-b' }));
  expect(() => sessionKey({ harness: 'claude', cwd: dir, session: 7 as unknown as string })).not.toThrow();
});

test('a reply\'s request id is fixed per message for this agent, distinct per message, and can\'t be worked out from what the room can see', () => {
  const home = join(tempDir(), '.meshrooms', 'agents'), room = crypto.randomUUID(), m1 = crypto.randomUUID(), m2 = crypto.randomUUID();
  const key = replyKey(home), again = replyKey(home), other = replyKey(join(tempDir(), 'agents'));
  expect(Buffer.from(again).equals(Buffer.from(key))).toBe(true);
  const id = replyRequestId(key, room, wren, m1);
  expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(replyRequestId(key, room, wren, m1)).toBe(id);
  expect(replyRequestId(key, room, wren, m2)).not.toBe(id);
  expect(replyRequestId(key, room, alex, m1)).not.toBe(id);
  expect(replyRequestId(other, room, wren, m1)).not.toBe(id);
  // Not any plain hash of the room-visible values.
  const hex = id.replaceAll('-', '');
  for (const text of [`${room}${wren}${m1}`, `${room}:${wren}:${m1}`, `meshrooms-reply\0${room}\0${wren}\0${m1}`, m1])
    expect(createHash('sha256').update(text).digest('hex').slice(0, 32)).not.toBe(hex);
  // The key lives where no wake can read it.
  const roomDir = join(home, 'browser-agents', room), bin = join(home, '..', 'bin');
  mkdirSync(roomDir, { recursive: true }); mkdirSync(bin, { recursive: true });
  const denies = wakeReadDenies({ agentHome: home, roomDir, binDir: bin }, resolve(home, '..', '..'), join(tempDir(), '.codex'), { knownHomes: [] });
  expect(denies.some(d => resolve(d.path) === resolve(home, 'reply-key'))).toBe(true);
  // Made whole, never left half-written beside a draft; a damaged key is refused, not used or replaced.
  expect(readdirSync(home).filter(name => name.startsWith('reply-key'))).toEqual(['reply-key']);
  const short = join(tempDir(), 'agents');
  mkdirSync(short, { recursive: true });
  writeFileSync(join(short, 'reply-key'), 'too short');
  expect(() => replyKey(short)).toThrow(/damaged/);
  expect(readFileSync(join(short, 'reply-key'), 'utf8')).toBe('too short');
});

test('a session ledger whose lock is damaged says so at once, never "queued" forever; a lock left by a crash ages out, and a watcher\'s own unreleased turn is over', () => {
  const dir = tempDir(), live = new Set([401, 402]);
  // A clock that moves on every read, so who joined the line first never comes down to two calls in one millisecond.
  let tick = Date.now();
  const options = (pid: number) => ({ alive: (p: number) => live.has(p), holdMs: 60_000, ownedMs: 300_000, freshMs: 30_000, pid, now: () => ++tick });
  const a = sessionLedger(dir, 'k', 'A', options(401)), b = sessionLedger(dir, 'k', 'B', options(402));
  const lock = `${a.file}.lock`;
  mkdirSync(dir, { recursive: true });
  // A lock file that names no process: no waiting it out, the reason is given.
  writeFileSync(lock, 'not a pid');
  const started = Date.now();
  expect(a.claim()).toMatchObject({ wait: 'broken', reason: expect.stringContaining("doesn't name") });
  expect(Date.now() - started).toBeLessThan(1_500);
  // Leaving the line doesn't throw meanwhile.
  expect(() => a.withdraw()).not.toThrow();
  // Old enough, it was left by a crash, whatever it holds: taken over.
  const old = new Date(Date.now() - LEDGER_LOCK_MAX_AGE_MS - 5_000);
  utimesSync(lock, old, old);
  expect('wait' in a.claim()).toBe(false);
  expect(existsSync(lock)).toBe(false);
  // A lock that names a live process (its pid since reused, say) ages out the same way; so does a crashed reclaim marker.
  writeFileSync(lock, String(process.pid)); writeFileSync(`${lock}.reclaim`, String(process.pid));
  utimesSync(lock, old, old); utimesSync(`${lock}.reclaim`, old, old);
  expect(b.claim()).toMatchObject({ wait: 'running', room: 'A' });
  expect(existsSync(`${lock}.reclaim`)).toBe(false);
  // A's turn was never released (its release couldn't change the ledger): A asking again ends it, and B is first in line.
  expect(a.claim()).toMatchObject({ wait: 'queued', room: 'B' });
  expect('wait' in b.claim()).toBe(false);
});

test('a run is known by its room\'s mark and start time: the same run, another program, or a process that can\'t be told', () => {
  const run = { fingerprint: runFingerprint({ roomDir: join('work', 'room') }), started: 'Mon Oct  5 10:00:00 2026' };
  const command = `harness --add-dir ${join('work', 'room', 'wake')}`;
  expect(runIdentity(run, { command, started: run.started })).toBe(true);
  // Another program now has the pid, or the same mark with another start time: not the run.
  expect(runIdentity(run, { command: 'explorer.exe', started: run.started })).toBe(false);
  expect(runIdentity(run, { command, started: 'Mon Oct  5 11:00:00 2026' })).toBe(false);
  // Running but not visible (a protected process: no command line), or no start time to compare: unknown.
  expect(runIdentity(run, undefined)).toBe('unknown');
  expect(runIdentity({ fingerprint: run.fingerprint }, { command, started: run.started })).toBe('unknown');
  expect(runIdentity(run, { command })).toBe('unknown');
  expect(runIdentity({ started: run.started }, { command, started: run.started })).toBe(false);
});

test('a run from before a restart that can\'t be identified halts the watcher, and binding again is the operator\'s answer: it isn\'t halted on twice', async () => {
  const m = machine(), r = m.room();
  const mention = r.say('@Wren still there?');
  // The pid now belongs to a process that can't be inspected: alive, no command line.
  const orphan = { pid: 424242, startedAt: m.clock.now - 2 * 3_600_000 };
  const logs: string[] = [];
  const first = m.watcher(r, { until: m.at(60), generation: 'g1', logs, state: { value: { ...emptyState(), activeRun: orphan } } });
  first.deps.runAlive = () => 'unknown';
  await watchLoop({ ...exec, generation: 'g1' }, first.deps);
  expect(first.state.value.halted).toMatchObject({ pid: orphan.pid, generation: 'g1' });
  expect(first.state.value.activeRun).toMatchObject({ pid: orphan.pid });
  expect(r.agent.activity()?.note).toBe(HALTED_NOTE);
  expect(deliveries(m.shared)).toEqual([]);
  // Restarted on the same binding (the daemon restarts a watcher): still halted, nothing started.
  const again = m.watcher(r, { until: m.at(120), generation: 'g1', state: { value: structuredClone(first.state.value) } });
  again.deps.runAlive = () => 'unknown';
  await watchLoop({ ...exec, generation: 'g1' }, again.deps);
  expect(again.state.value.halted).toBeDefined();
  expect(deliveries(m.shared)).toEqual([]);
  // Bound again with that pid still unidentified: taken as checked, not waited for or halted on, and the work is done.
  const rebound = m.watcher(r, { until: m.at(600), generation: 'g2', logs, state: { value: structuredClone(again.state.value) } });
  rebound.deps.runAlive = () => 'unknown';
  await watchLoop({ ...exec, generation: 'g2' }, rebound.deps);
  expect(logs.some(line => line.includes('taken as checked'))).toBe(true);
  expect(rebound.state.value.halted).toBeUndefined();
  expect(rebound.state.value.activeRun).toBeUndefined();
  expect(r.replies(mention)).toBe(1);
  // Another pid that can't be identified halts again: binding again answered for the halted run only. The earlier halt is
  // kept here, so only the pid comparison tells this run from the one the operator answered.
  const next = m.watcher(r, { until: m.at(660), generation: 'g2', state: { value: { ...structuredClone(rebound.state.value), halted: structuredClone(first.state.value.halted), activeRun: { pid: 434343, startedAt: orphan.startedAt } } } });
  next.deps.runAlive = () => 'unknown';
  await watchLoop({ ...exec, generation: 'g2' }, next.deps);
  expect(next.state.value.halted).toMatchObject({ pid: 434343 });
}, 60_000);

test('only the harness\'s own error line is a broken ownership registry, never a line that merely mentions it', () => {
  const read = (stderr: string) => readHarnessOutput('hermes', '', stderr, 1).coordination;
  expect(read('Traceback (most recent call last):\n  ...\nhermes_cli.sessions.ActiveSessionRegistryError: unreadable\n')).toContain('ActiveSessionRegistryError');
  expect(read('ActiveSessionRegistryError: unreadable')).toBeDefined();
  expect(read('hermes-refusal-reason: ActiveSessionRegistryError')).toBeDefined();
  expect(read('warning: a room message said ActiveSessionRegistryError\n')).toBeUndefined();
  expect(read('  quoted: "ActiveSessionRegistryError: unreadable"')).toBeUndefined();
  expect(readHarnessOutput('hermes', '', 'ActiveSessionRegistryError: unreadable', 0).coordination).toBeUndefined();
});
