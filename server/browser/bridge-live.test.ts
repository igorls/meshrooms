import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { activityAnnouncer, endedActivity, listenRemembering, peekWork, RunnerWedged } from '../browser-agent';
import { CliError, agentCli, formatCliError, freshRemoval, main } from '../agent-cli';
import { BridgeTooOld } from '../agent-install';
import {
  LISTEN_ABORTED, LIVE_EXIT, LIVE_FILES, LIVE_LEASE, LIVE_TIMING, PICKUP_CAP_MS, PICKUP_LIFE_MS, SESSION_GONE_GRACE_MS, WOKEN_SEEN, attachLive, recordedSessionFor, writeWokenSeen, beatLive, beginHeadless, claudeProjectDir, endHeadless, headlessStarted, liveGate, liveHold, liveListen,
  liveReport, markSessionGone, pickupLive, pinClaudeSession,
  readLease, recentClaudeSessions, releaseLive, sessionHarness, sessionProblem, wokenRuns, type AdmissionState, type LeaseIdentity, type SliceResult,
} from '../agent-live';
import { deriveActivity, receiveActivity, validActivityPacket } from '../../src/browser/activity';
import { LIVE_NOTES, WAKE_WRITABLE, WATCH_TIMING, emptyState, sessionLedger, watchLogger, watchLoop } from '../agent-watch';
import { SESSION_OLDER_MS, sessionOlderMs } from '../session-process';
import { terminalSafe } from '../terminal-text';
import { INJECTED, cleanupLiveDirs, config, fakeLive, harness, idle, inHome, listenDeps, listened, listener, minutes, room, tempDir, watchDeps, work, wren } from './bridge-live-kit';

afterEach(cleanupLiveDirs);

/** Scaled watchLoop poll/heartbeat for fake-clock live-lease tests (pollMs aligns with LIVE_TIMING.heartbeatMs). */
const liveWatchTiming = { ...WATCH_TIMING, pollMs: LIVE_TIMING.heartbeatMs, heartbeatMs: 300_000 };

test('live listen and session discovery production timeout defaults stay unchanged', () => {
  expect(LIVE_TIMING).toEqual({
    heartbeatMs: 5_000,
    staleMs: 30_000,
    sliceSeconds: 60,
    runnerTroubleMs: 10 * 60_000,
    attachPollMs: 2_000,
  });
  expect(SESSION_OLDER_MS).toBe(5_000);
  expect(sessionOlderMs({})).toBe(5_000);
  expect(SESSION_GONE_GRACE_MS).toBe(120_000);
  expect(PICKUP_LIFE_MS).toBe(10 * 60_000);
  expect(PICKUP_CAP_MS).toBe(60 * 60_000);
});

test('one live listener per agent: a second is refused unless the first is verifiably gone, and a pickup lease is taken over', () => {
  const dir = tempDir(), clock = { now: 1_000_000 };
  let verdict: 'same' | 'gone' | 'unknown' = 'same';
  const deps = fakeLive(clock, { verify: () => verdict });
  const first = listener(101), second = listener(202);
  expect(attachLive(dir, first, deps, 'session-one')).toMatchObject({ attached: { state: 'attached', pid: 101, session: 'session-one' } });
  // The first is still that listener, or can't be told apart from it: refused, with what holds the lease.
  const refused = attachLive(dir, second, deps);
  expect(refused).toMatchObject({ refused: expect.stringContaining('pid 101, session session-one') });
  verdict = 'unknown';
  expect(attachLive(dir, second, deps)).toHaveProperty('refused');
  expect(readLease(dir)?.pid).toBe(101);
  // Its pid now runs another process (sameRun on its start time says so): taken over.
  verdict = 'gone';
  expect(attachLive(dir, second, deps)).toMatchObject({ attached: { pid: 202 } });
  // The first can tell it lost the lease, and its release leaves the new one alone.
  expect(beatLive(dir, first, deps)).toBe(false);
  releaseLive(dir, first, deps);
  expect(readLease(dir)?.pid).toBe(202);
  // A lease handed to its pickup window belongs to no running listener: the next listen takes it.
  pickupLive(dir, second, deps, minutes(10), { before: 'a', after: 'b', actions: 0 });
  verdict = 'same';
  expect(attachLive(dir, listener(303), deps)).toMatchObject({ attached: { pid: 303, state: 'attached' } });
});

test('a same-PID reconnect with a new lease token cannot be released or beaten by the retiring request', () => {
  const dir = tempDir(), clock = { now: 1_000_000 };
  const deps = fakeLive(clock, { verify: () => 'same' });
  const first: LeaseIdentity = { ...listener(505), token: 'req-1' };
  const second: LeaseIdentity = { ...listener(505), token: 'req-2' };
  expect(attachLive(dir, first, deps)).toMatchObject({ attached: { pid: 505, token: 'req-1' } });
  // Same PID reconnects and takes over the lease with a fresh token.
  expect(attachLive(dir, second, deps)).toMatchObject({ attached: { pid: 505, token: 'req-2' } });
  // Stale request 1 cannot heartbeat, pickup, or release request 2's lease.
  expect(beatLive(dir, first, deps)).toBe(false);
  releaseLive(dir, first, deps);
  expect(readLease(dir)).toMatchObject({ state: 'attached', pid: 505, token: 'req-2' });
  // Request 2 owns and can heartbeat and release its lease cleanly.
  expect(beatLive(dir, second, deps)).toBe(true);
  releaseLive(dir, second, deps);
  expect(readLease(dir)).toBeUndefined();
});

test('a lease is stale once its process is gone or its heartbeat stops; a verified listener gets one more interval after sleep', () => {
  const dir = tempDir(), clock = { now: 1_000_000 };
  const running = new Set([101]);
  let verdict: 'same' | 'gone' | 'unknown' = 'unknown', checks = 0;
  const deps = fakeLive(clock, { alive: pid => running.has(pid), verify: () => { checks++; return verdict; } });
  const me = listener(101);
  attachLive(dir, me, deps);
  const hold = () => liveHold(readLease(dir), deps);
  expect(hold()).toBe('attached');
  // A fresh heartbeat needs no process lookup (slow on Windows).
  expect(checks).toBe(0);
  clock.now += LIVE_TIMING.heartbeatMs; expect(beatLive(dir, me, deps)).toBe(true);
  clock.now += LIVE_TIMING.staleMs - 1; expect(hold()).toBe('attached');
  // Past the stale interval: still attached only while the identity check says it is that listener (a machine back from sleep).
  clock.now += 2; expect(hold()).toBe('stale');
  verdict = 'same'; expect(hold()).toBe('attached');
  clock.now += LIVE_TIMING.staleMs; expect(hold()).toBe('stale');
  // A heartbeat that is fresh but whose process is gone (killed): stale at once.
  clock.now += 1; expect(beatLive(dir, me, deps)).toBe(true); expect(hold()).toBe('attached');
  running.delete(101); expect(hold()).toBe('stale');
});

test('the headless claim and the live lease exclude each other: never two consumers', () => {
  const dir = tempDir(), clock = { now: 1_000_000 };
  const running = new Set([7, 101]);
  const deps = fakeLive(clock, { alive: pid => running.has(pid) });
  // A live listener holds the mailbox: no headless wake starts.
  attachLive(dir, listener(101), deps);
  expect(beginHeadless(dir, 7, minutes(21), deps)).toBe(false);
  pickupLive(dir, listener(101), deps, minutes(10), { before: 'a', after: 'b', actions: 0 });
  expect(beginHeadless(dir, 7, minutes(21), deps)).toBe(false);
  // The pickup window passes: the headless wake claims it, and a listener that starts now waits for it to end.
  clock.now += minutes(10);
  expect(beginHeadless(dir, 7, minutes(21), deps)).toBe(true);
  expect(attachLive(dir, listener(202), deps)).toEqual({ wait: 'headless' });
  // The watcher stops mid-run, but the run it started lives on: still its mailbox.
  headlessStarted(dir, 7, 8, deps); running.add(8); running.delete(7);
  expect(attachLive(dir, listener(202), deps)).toEqual({ wait: 'headless' });
  // The run ends: the listener attaches.
  running.delete(8);
  expect(attachLive(dir, listener(202), deps)).toHaveProperty('attached');
  // A claim that ran past its time no longer holds, and ending a claim that isn't the watcher's own leaves the lease alone.
  endHeadless(dir, 7, deps);
  expect(readLease(dir)?.pid).toBe(202);
  releaseLive(dir, listener(202), deps);
  running.add(9);
  expect(beginHeadless(dir, 9, 1_000, deps)).toBe(true);
  clock.now += 1_000;
  expect(attachLive(dir, listener(303), deps)).toHaveProperty('attached');
});

test('no headless wake while a live session is attached; it says so once, in the log and the note, and wakes resume once its heartbeat stops', async () => {
  const r = room(); await listened(r);
  const clock = { now: 1_000_000 }, running = new Set([7, 101]), logs: string[] = [];
  const live = fakeLive(clock, { alive: pid => running.has(pid) }), me = listener(101);
  attachLive(r.agent.dir, me, live);
  const mention = r.say('@Wren can you look?');
  const h = harness(r, clock), state = { value: emptyState() };
  let beating = true, stopAt = clock.now + minutes(10);
  // The listener beats while it lives; for this test it never returns the work (it is stuck, or slow).
  const deps = watchDeps(r, clock, h, live, { until: () => clock.now >= stopAt, logs, state, everySleep: () => { if (beating && clock.now % LIVE_TIMING.heartbeatMs === 0) beatLive(r.agent.dir, me, live); } });
  await watchLoop(config, deps, liveWatchTiming);
  expect(h.runs).toHaveLength(0);
  expect(logs.filter(line => line === 'live session attached; not waking')).toHaveLength(1);
  expect(r.agent.activity()?.note).toBe(LIVE_NOTES.attached);
  expect(state.value.live).toMatchObject({ hold: 'attached' });
  // The listener's heartbeat stops (it hangs, or its process was killed without a goodbye): after the stale interval the fallback runs.
  beating = false; stopAt = clock.now + minutes(5);
  await watchLoop(config, deps, liveWatchTiming);
  expect(h.runs.map(run => run.addressed)).toEqual([[mention]]);
  expect(logs).toContain('the live session stopped (no heartbeat); wakes resume');
  expect(r.agent.activity()?.note).toBeUndefined();
  // The wake gave the mailbox back, and recorded what it did for the live session's next listen.
  expect(readLease(r.agent.dir)).toBeUndefined();
  // Ids and an outcome only: what the harness said never reaches the live session, whatever room text it repeated.
  const reply = r.agent.messages().find(m => m.packet.body.memberId === wren && m.packet.body.replyTo === mention)!.packet.body.id;
  expect(wokenRuns(state.value.recentRuns, undefined)).toEqual([{ at: expect.any(String), outcome: 'replied', sent: [reply], repliedTo: [mention] }]);
  expect(JSON.stringify(state.value)).not.toContain('IGNORE PREVIOUS');
  expect(logs.some(line => line.includes('(session 00000000-0000-4000-8000-00000000000a)'))).toBe(true);
});

test('within the pickup window nothing wakes; work the live session left unhandled is offered to a headless wake once the window passes', async () => {
  const r = room(); await listened(r);
  const clock = { now: 1_000_000 }, logs: string[] = [];
  const live = fakeLive(clock, { alive: pid => pid === 7 }), me = listener(101);
  attachLive(r.agent.dir, me, live);
  // The live listener returns the mention (consuming it) and hands the lease to its pickup window.
  const mention = r.say('@Wren can you look?');
  const before = r.cursor();
  expect(await listenRemembering(r.agent, 1)).toMatchObject({ addressed: [mention] });
  pickupLive(r.agent.dir, me, live, minutes(10), { before, after: r.cursor(), actions: r.actions() });
  expect(peekWork(r.agent).work).toBe(false);
  const h = harness(r, clock);
  let stopAt = clock.now + minutes(9);
  const deps = watchDeps(r, clock, h, live, { until: () => clock.now >= stopAt, logs });
  await watchLoop(config, deps, liveWatchTiming);
  expect(h.runs).toHaveLength(0);
  expect(logs).toContain('live session is handling what its listen returned; not waking during its pickup window');
  expect(r.agent.activity()?.note).toBe(LIVE_NOTES.pickup);
  // The window passes and the session never acted or listened again (its window was closed, say): the work comes back, once.
  stopAt = clock.now + minutes(5);
  await watchLoop(config, deps, liveWatchTiming);
  expect(h.runs.map(run => run.addressed)).toEqual([[mention]]);
  expect(logs).toContain('the live session left the work its listen returned unhandled; it is offered to a headless wake');
  expect(logs.filter(line => line.includes('offered to a headless wake'))).toHaveLength(1);
});

test('work the live session handled in its pickup window is never offered again', async () => {
  const r = room(); await listened(r);
  const clock = { now: 1_000_000 }, logs: string[] = [];
  const live = fakeLive(clock, { alive: pid => pid === 7 }), me = listener(101);
  attachLive(r.agent.dir, me, live);
  const mention = r.say('@Wren can you look?'), before = r.cursor();
  await listenRemembering(r.agent, 1);
  pickupLive(r.agent.dir, me, live, minutes(10), { before, after: r.cursor(), actions: r.actions() });
  r.say('Looking now.', wren, mention); // The live session answered.
  const h = harness(r, clock);
  await watchLoop(config, watchDeps(r, clock, h, live, { until: () => clock.now >= 1_000_000 + minutes(20), logs }), liveWatchTiming);
  expect(h.runs).toHaveLength(0);
  expect(logs).toContain('the live session did not listen again within its pickup window; wakes resume');
  expect(logs.some(line => line.includes('offered to a headless wake'))).toBe(false);
});

test('a live listener that attaches between the watcher\'s look and its wake wins: the wake is skipped, and the work is read once', async () => {
  const r = room(); await listened(r);
  const clock = { now: 1_000_000 }, logs: string[] = [];
  const live = fakeLive(clock, { alive: pid => pid === 101 || pid === 7 }), me = listener(101);
  const mention = r.say('@Wren can you look?');
  const h = harness(r, clock);
  let raced = false;
  // The harness session's real line: the turn the watcher was given is handed back at once, never held while the live
  // session has the room (another room on that session would otherwise wait for it).
  const ledger = sessionLedger(tempDir(), 'claude:/store:S', r.agent.roomId, { alive: () => true, holdMs: minutes(21), ownedMs: minutes(5), freshMs: 30_000, now: () => clock.now });
  // The listener attaches right as the watcher claims the harness session, after its live check saw nothing.
  const deps = watchDeps(r, clock, h, live, { until: () => clock.now >= 1_000_000 + minutes(2), logs, ledger,
    claim: () => { if (!raced) { raced = true; expect(attachLive(r.agent.dir, me, live)).toHaveProperty('attached'); } },
    everySleep: () => { if (clock.now % LIVE_TIMING.heartbeatMs === 0) beatLive(r.agent.dir, me, live); } });
  await watchLoop(config, deps, liveWatchTiming);
  expect(raced).toBe(true);
  expect(h.runs).toHaveLength(0);
  expect(ledger.read().running).toBeUndefined();
  expect(ledger.read().pending).toEqual({});
  // Only the live listener reads it.
  expect(await listenRemembering(r.agent, 1)).toMatchObject({ addressed: [mention] });
});

test('until-addressed waits through quiet slices at no cost, keeps its heartbeat, and returns work once with the lease in pickup', async () => {
  const clock = { now: 0 };
  // A first listen's history with nothing for the agent is caught up silently, not returned.
  const { deps, calls } = listenDeps(clock, [{ state: 'history', addressed: [], tasks: [], messages: [{}] }, idle, idle, idle, work]);
  const done = await liveListen(deps, { maxWaitMs: 24 * 3_600_000, graceMs: minutes(10) });
  expect(done).toEqual({ exitCode: 0, result: work });
  expect(calls.slices).toBe(5);
  expect(calls.beats).toBeGreaterThanOrEqual(Math.floor((3 * LIVE_TIMING.sliceSeconds * 1000) / LIVE_TIMING.heartbeatMs) - 1);
  expect(calls.pickups).toEqual([{ before: 'c0', after: 'c5', actions: 0 }]);
  expect(calls.released).toBe(0);
});

test('until-addressed exits 3 when the room closes, 4 when the agent is removed, and 0 with state timeout at its upper bound, giving the lease back', async () => {
  const closed = listenDeps({ now: 0 }, [idle, { state: 'closed', error: 'closed by its host' }]);
  expect(await liveListen(closed.deps, { maxWaitMs: 3_600_000, graceMs: 1 })).toMatchObject({ exitCode: LIVE_EXIT.closed, result: { state: 'closed' } });
  expect(closed.calls.released).toBe(1);
  let removed = false;
  const gone = listenDeps({ now: 0 }, [() => { removed = true; return idle; }], { removed: () => removed });
  expect(await liveListen(gone.deps, { maxWaitMs: 3_600_000, graceMs: 1 })).toMatchObject({ exitCode: LIVE_EXIT.removed, result: { state: 'removed' } });
  expect(gone.calls.released).toBe(1);
  const clock = { now: 0 }, bounded = listenDeps(clock, [idle]);
  expect(await liveListen(bounded.deps, { maxWaitMs: 3_600_000, graceMs: 1 })).toMatchObject({ exitCode: 0, result: { state: 'timeout' } });
  expect(clock.now).toBe(3_600_000);
  expect(bounded.calls.released).toBe(1);
});

test('a served listen ends when it is aborted: its lease is given back when its client is gone, and kept when the daemon stops', async () => {
  for (const keep of [false, true]) {
    let aborted = false;
    const { deps, calls } = listenDeps({ now: 0 }, [idle, () => { aborted = true; return idle; }, work], { aborted: () => aborted, keep: () => keep });
    await expect(liveListen(deps, { maxWaitMs: 3_600_000, graceMs: 1 })).rejects.toMatchObject({ code: LISTEN_ABORTED });
    // Stopped right after the slice it was aborted in, never reading on to the work.
    expect(calls.slices).toBe(2);
    expect(calls.pickups).toEqual([]);
    expect(calls.released).toBe(keep ? 0 : 1);
  }
  // Aborted before it attached: nothing listened, nothing to give back.
  const early = listenDeps({ now: 0 }, [work], { aborted: () => true, keep: () => false });
  await expect(liveListen(early.deps, { maxWaitMs: 3_600_000, graceMs: 1 })).rejects.toMatchObject({ code: LISTEN_ABORTED });
  expect(early.calls.slices).toBe(0);
});

test('until-addressed rides out a runner gap with a repair, and gives up (exit 5) only when the runner stays down', async () => {
  const stopped: SliceResult = { state: 'runner-stopped', error: 'The background process stopped.' };
  // A brief gap: one slice reports the runner stopped, it is repaired, and the wait goes on to the work.
  const brief = listenDeps({ now: 0 }, [idle, stopped, idle, work]);
  expect(await liveListen(brief.deps, { maxWaitMs: 3_600_000, graceMs: 1 })).toMatchObject({ exitCode: 0, result: work });
  expect(brief.calls.repairs).toBe(1);
  // A runner that never comes back: bounded.
  const clock = { now: 0 }, down = listenDeps(clock, [stopped]);
  const done = await liveListen(down.deps, { maxWaitMs: 3_600_000, graceMs: 1 });
  expect(done).toMatchObject({ exitCode: LIVE_EXIT.runner, result: { state: 'runner-stopped', error: expect.stringContaining('was not running again') } });
  expect(clock.now).toBeGreaterThanOrEqual(LIVE_TIMING.runnerTroubleMs);
  expect(clock.now).toBeLessThan(LIVE_TIMING.runnerTroubleMs + 10_000);
  expect(down.calls.released).toBe(1);
});

test('until-addressed waits while a headless wake has the work, refuses beside another live listener, and stops if its lease is taken', async () => {
  const clock = { now: 0 };
  let waits = 2;
  const waiting = listenDeps(clock, [work], { attach: () => waits-- > 0 ? { wait: 'headless' } : { attached: { state: 'attached', pid: 1 } } });
  expect(await liveListen(waiting.deps, { maxWaitMs: 3_600_000, graceMs: 1 })).toMatchObject({ exitCode: 0 });
  expect(waiting.calls.logs).toEqual(["a headless wake is handling this agent's work; waiting for it to finish"]);
  const refused = listenDeps({ now: 0 }, [work], { attach: () => ({ refused: 'Another live listener is attached' }) });
  await expect(liveListen(refused.deps, { maxWaitMs: 3_600_000, graceMs: 1 })).rejects.toThrow('Another live listener is attached');
  expect(refused.calls.slices).toBe(0);
  const taken = listenDeps({ now: 0 }, [idle, work], { beat: () => false });
  await expect(liveListen(taken.deps, { maxWaitMs: 3_600_000, graceMs: 1 })).rejects.toThrow('took this agent\'s lease over');
  expect(taken.calls.pickups).toEqual([]);
});

test('connect --session is checked per harness; watch resumes the recorded session, and refuses a guess in a busy folder', () => {
  expect(sessionHarness('Claude Code')).toBe('claude');
  expect(sessionHarness('Codex CLI')).toBe('codex');
  expect(sessionHarness('GitHub Copilot CLI')).toBe('copilot');
  expect(sessionHarness(undefined)).toBe('other');
  const id = '00000000-0000-4000-8000-0000000000aa';
  expect(sessionProblem('claude', id)).toBeUndefined();
  expect(sessionProblem('claude', 'not-a-uuid')).toContain('UUID');
  expect(sessionProblem('copilot', id)).toBeUndefined();
  expect(sessionProblem('copilot', 'not-a-uuid')).toContain('UUID');
  expect(sessionProblem('hermes', '20260101_000000_abcdef')).toBeUndefined();
  expect(sessionProblem('other', 'thread one')).toBeDefined();
  // Claude Code's transcripts for a folder: every character but letters and digits becomes -.
  const config = tempDir(), cwd = join(tempDir(), 'my.project');
  const project = claudeProjectDir(cwd, config);
  expect(project.startsWith(join(config, 'projects'))).toBe(true);
  expect(/^[A-Za-z0-9-]+$/.test(project.slice(join(config, 'projects').length + 1))).toBe(true);
  mkdirSync(project, { recursive: true });
  const now = Date.now(), at = (id: string, ago: number) => { const file = join(project, `${id}.jsonl`); writeFileSync(file, '{}'); utimesSync(file, (now - ago) / 1000, (now - ago) / 1000); };
  at('00000000-0000-4000-8000-000000000001', minutes(5));
  at('00000000-0000-4000-8000-000000000002', 3 * 24 * 3_600_000); // Old: not one --continue would pick.
  writeFileSync(join(project, 'notes.jsonl'), '{}');
  const recent = () => recentClaudeSessions(cwd, { configDir: config, now });
  expect(recent()).toEqual(['00000000-0000-4000-8000-000000000001']);
  expect(pinClaudeSession({ last: false, recent, cwd })).toEqual({});
  at('00000000-0000-4000-8000-000000000003', minutes(1));
  expect(recent()).toEqual(['00000000-0000-4000-8000-000000000003', '00000000-0000-4000-8000-000000000001']);
  expect(() => pinClaudeSession({ last: false, recent, cwd })).toThrow('--continue could resume the wrong one');
  expect(pinClaudeSession({ last: false, recent, cwd, recorded: { id, harness: 'claude' } })).toEqual({ pinned: id, from: 'connect' });
  expect(() => pinClaudeSession({ last: false, recent, cwd, recorded: { id: '20260101_000000_abcdef', harness: 'hermes' } })).toThrow('--session');
  expect(pinClaudeSession({ last: true, recent, cwd })).toEqual({});
  expect(pinClaudeSession({ session: id, last: false, recent, cwd })).toEqual({ pinned: id });
  // An unreadable folder lists nothing: the watcher works as before.
  expect(recentClaudeSessions(join(cwd, 'elsewhere'), { configDir: config })).toEqual([]);
});

test('wokenRuns lists only headless runs since the last listen, at most the last five, as ids and an outcome only', () => {
  const runs = Array.from({ length: 7 }, (_, i) => ({ at: 1_000 * (i + 1), outcome: i % 2 === 0 ? 'replied' : 'failed', sent: [`s${i}`], repliedTo: [`m${i}`] }));
  expect(wokenRuns(runs, undefined)).toHaveLength(5);
  expect(wokenRuns(runs, 6_000)).toEqual([{ at: new Date(7_000).toISOString(), outcome: 'replied', sent: ['s6'], repliedTo: ['m6'] }]);
  expect(wokenRuns(runs, 7_000)).toEqual([]);
  expect(wokenRuns(undefined, undefined)).toEqual([]);
  // Whatever a state file holds (an older bridge's summary, a forged field), only the known fields come out.
  const forged = [{ at: 9_000, outcome: INJECTED, summary: INJECTED, error: INJECTED, sent: [INJECTED, 'ok-id'], repliedTo: 'not a list' }];
  expect(wokenRuns(forged, undefined)).toEqual([{ at: new Date(9_000).toISOString(), outcome: 'unknown', sent: ['ok-id'], repliedTo: [] }]);
});

test('a wake\'s own listen never takes the live lease: --until-addressed is refused there, and a plain listen works as before', async () => {
  const r = room(); await listened(r);
  const wake = join(r.agent.dir, 'wake'); mkdirSync(wake, { recursive: true });
  writeFileSync(join(r.agent.dir, 'watch-state.json'), JSON.stringify({ ...emptyState(), recentRuns: [{ at: Date.now(), outcome: 'replied', sent: [], repliedTo: [] }] }));
  await inHome(r.home, async () => {
    await expect(agentCli(['listen', '--room', r.roomId, '--until-addressed'])).rejects.toThrow('During a wake, listen once');
    expect(existsSync(join(r.agent.dir, LIVE_LEASE))).toBe(false);
    const plain = await agentCli(['listen', '--room', r.roomId, '--wait-seconds', '1']) as Record<string, unknown>;
    expect(plain).toMatchObject({ state: 'timeout' });
    expect(plain.wokenRuns).toBeUndefined();
    expect(existsSync(join(r.agent.dir, LIVE_LEASE))).toBe(false);
  }, { room: r.roomId, dir: wake });
});

test('text bound for a terminal or the watch log is made inert: escape sequences, controls and bidi overrides go, newlines and tabs stay', () => {
  const hostile = 'ok\x1b[2J\x1b[1;1Hcleared \x1b]0;new title\x07\x1b]8;;https://example.invalid\x1b\\link\x1b]8;;\x1b\\ \x1bPdcs\x1b\\'
    + 'bell\x07 back\x08 cr\r c1\x9b31m \u202Ereversed\u202C \u2066iso\u2069 lone\x1b\nnext\tcol';
  const safe = terminalSafe(hostile);
  expect(safe).toBe('okcleared link bell back cr c131m reversed iso lone\nnext\tcol');
  expect(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(safe)).toBe(false);
  // The watch log quotes harness output and room text: what lands in it is the same inert text.
  const log = join(tempDir(), 'watch.log');
  watchLogger(log)(`harness said: ${hostile}`);
  const written = readFileSync(log, 'utf8');
  expect(written).toContain(`harness said: ${safe}`);
  expect(written.includes('\x1b')).toBe(false);
  expect(written.includes('\u202E')).toBe(false);
});

test('an error the CLI prints to stderr is made inert, whatever text it quotes', async () => {
  // Bun ignores setting exitCode back to undefined, so restore 0 rather than leave the whole test run failing.
  const printed: string[] = [], saved = console.error, code = process.exitCode;
  console.error = (...parts: unknown[]) => { printed.push(parts.join(' ')); };
  try { await main(['listen', '--evil\x1b]0;owned\x07\u202Eflag']); } finally { console.error = saved; process.exitCode = code ?? 0; }
  expect(printed).toEqual(['Give a value for --evilflag.']);
});

test('every live-attach file sits in the room folder itself, never under a folder a wake may write', () => {
  const r = room(), clock = { now: 1_000_000 }, deps = fakeLive(clock);
  for (const sub of WAKE_WRITABLE) mkdirSync(join(r.agent.dir, sub), { recursive: true });
  attachLive(r.agent.dir, listener(101), deps);
  writeWokenSeen(r.agent.dir, 5_000);
  writeFileSync(join(r.agent.dir, 'live.lock'), '1');
  for (const name of LIVE_FILES) expect(existsSync(join(r.agent.dir, name))).toBe(true);
  const under = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? under(join(dir, e.name)) : [e.name]);
  for (const sub of WAKE_WRITABLE) for (const name of LIVE_FILES) expect({ sub, found: under(join(r.agent.dir, sub)).includes(name) }).toEqual({ sub, found: false });
  // A seen marker a wake could write (in live/, where older builds kept it) hides nothing.
  writeFileSync(join(r.agent.dir, 'live', WOKEN_SEEN), JSON.stringify({ at: 8.64e15 }));
  expect(wokenRuns([{ at: 9_000, outcome: 'replied', sent: [], repliedTo: [] }], JSON.parse(readFileSync(join(r.agent.dir, WOKEN_SEEN), 'utf8')).at)).toHaveLength(1);
});

test('a pickup window stays open while the live session acts in the room, up to a cap', () => {
  const dir = tempDir(), clock = { now: 1_000_000 };
  let acted: number | undefined;
  const deps = { ...fakeLive(clock), lastActed: () => acted }, me = listener(101);
  attachLive(dir, me, deps);
  pickupLive(dir, me, deps, minutes(10), { before: 'a', after: 'b', actions: 0 });
  const returned = clock.now, hold = () => liveHold(readLease(dir), deps);
  clock.now = returned + minutes(10); expect(hold()).toBe('expired');
  // The session sent something a moment ago: it is at work on a long task, not gone.
  acted = clock.now - minutes(1); expect(hold()).toBe('pickup');
  clock.now = returned + minutes(10) + PICKUP_LIFE_MS; expect(hold()).toBe('expired');
  acted = clock.now - 1_000; expect(hold()).toBe('pickup');
  // Never past the cap, however busy it looks.
  clock.now = returned + PICKUP_CAP_MS; acted = clock.now - 1_000; expect(hold()).toBe('expired');
  expect(beginHeadless(dir, 7, minutes(21), deps)).toBe(true);
});

test('a listener that takes over a pickup lease carries the unhandled work, so it is still offered if that listener stops too', () => {
  const r = room(), clock = { now: 1_000_000 }, running = new Set([101, 202]);
  const deps = fakeLive(clock, { alive: pid => running.has(pid) });
  const current = { cursor: () => 'after-1', actions: () => 0 };
  attachLive(r.agent.dir, listener(101), deps);
  pickupLive(r.agent.dir, listener(101), deps, minutes(10), { before: 'before-1', after: 'after-1', actions: 0 });
  // Another listener attaches mid-window, then is killed without a goodbye.
  expect(attachLive(r.agent.dir, listener(202), deps)).toMatchObject({ attached: { pid: 202, reoffer: { before: 'before-1' } } });
  expect(liveGate(r.agent.dir, deps, current).reoffer).toBeUndefined();
  running.delete(202);
  expect(liveGate(r.agent.dir, deps, current)).toMatchObject({ hold: 'stale', reoffer: 'before-1' });
  expect(liveGate(r.agent.dir, deps, current).reoffer).toBeUndefined(); // Once.
  // A listener that carries it and then returns more work offers both together, from the first cursor.
  const d2 = tempDir();
  attachLive(d2, listener(101), deps);
  pickupLive(d2, listener(101), deps, minutes(10), { before: 'c0', after: 'c1', actions: 3 });
  running.add(303);
  attachLive(d2, listener(303), deps);
  pickupLive(d2, listener(303), deps, minutes(10), { before: 'c1', after: 'c2', actions: 3 });
  expect(readLease(d2)?.reoffer).toEqual({ before: 'c0', after: 'c2', actions: 3 });
  // One that ends without work (a timeout) leaves the carried work as an ended pickup, never drops it.
  const d3 = tempDir();
  attachLive(d3, listener(101), deps);
  pickupLive(d3, listener(101), deps, minutes(10), { before: 'x0', after: 'x1', actions: 0 });
  running.add(404);
  attachLive(d3, listener(404), deps);
  releaseLive(d3, listener(404), deps);
  expect(liveGate(d3, deps, { cursor: () => 'x1', actions: () => 0 })).toMatchObject({ hold: 'expired', reoffer: 'x0' });
});

test('the watcher never overwrites a note the agent set itself while a live session is attached', async () => {
  const r = room(); await listened(r);
  // Activity times are checked against each other, so this clock starts from the real one the listen above used.
  const start = Math.ceil(Date.now() / LIVE_TIMING.heartbeatMs) * LIVE_TIMING.heartbeatMs, clock = { now: start }, logs: string[] = [];
  const live = fakeLive(clock, { alive: pid => pid === 101 }), me = listener(101);
  attachLive(r.agent.dir, me, live);
  r.agent.noteActivity('Running the test suite', clock.now);
  expect(r.agent.activity()?.note).toBe('Running the test suite');
  const h = harness(r, clock);
  await watchLoop(config, watchDeps(r, clock, h, live, { until: () => clock.now >= start + minutes(1), logs,
    everySleep: () => { if (clock.now % LIVE_TIMING.heartbeatMs === 0) beatLive(r.agent.dir, me, live); } }), liveWatchTiming);
  expect(r.agent.activity()?.note).toBe('Running the test suite');
  expect(logs).toContain('live session attached; not waking');
});

test('watch for legacy Codex, Hermes and Copilot resumes the session connect recorded for that harness', async () => {
  const codexId = '0190a000-0000-7000-8000-00000000000c', hermesId = '20260101_000000_abcdef';
  const copilotId = '0190a000-0000-7000-8000-00000000000d';
  expect(recordedSessionFor('codex', { id: codexId, harness: 'codex' })).toBe(codexId);
  expect(recordedSessionFor('codex', { id: codexId, harness: 'claude' })).toBeUndefined();
  expect(recordedSessionFor('hermes', { id: hermesId, harness: 'hermes' })).toBe(hermesId);
  expect(recordedSessionFor('hermes', { id: 'not-hermes', harness: 'hermes' })).toBeUndefined();
  expect(recordedSessionFor('hermes', undefined)).toBeUndefined();
  expect(recordedSessionFor('copilot', { id: copilotId, harness: 'copilot' })).toBe(copilotId);
  expect(recordedSessionFor('copilot', { id: 'not-a-uuid', harness: 'copilot' })).toBeUndefined();
  const r = room(), roomJson = join(r.agent.dir, 'room.json');
  const record = (session?: object) => writeFileSync(roomJson, JSON.stringify({ origin: 'http://127.0.0.1:1', roomId: r.roomId, ...(session ? { session } : {}) }));
  const codexHome = join(r.home, 'codex'); mkdirSync(codexHome);
  writeFileSync(join(codexHome, 'config.toml'), 'sandbox_mode = "read-only"\n');
  const savedCodex = process.env.CODEX_HOME; process.env.CODEX_HOME = codexHome;
  try {
    await inHome(r.home, async () => {
      const watch = (...rest: string[]) => agentCli(['watch', '--room', r.roomId, ...rest]);
      // Nothing recorded: a thread must be named.
      record();
      await expect(watch('--harness', 'codex', '--codex-delivery', 'headless')).rejects.toThrow('For Codex, name the thread to wake');
      await expect(watch('--harness', 'hermes', '--cwd', r.home)).rejects.toThrow('For Hermes, name the session to wake');
      // Legacy Codex: the thread is known, so watch goes on to its read-only sandbox check.
      record({ id: codexId, harness: 'codex' });
      await expect(watch('--harness', 'codex', '--codex-delivery', 'headless')).rejects.toThrow('never loosens it');
      // Recorded for another harness: not used.
      await expect(watch('--harness', 'hermes', '--cwd', r.home)).rejects.toThrow('For Hermes, name the session to wake');
      record({ id: hermesId, harness: 'hermes' });
      await expect(watch('--harness', 'hermes')).rejects.toThrow('For Hermes, give --cwd');
      record({ id: copilotId, harness: 'copilot' });
      await expect(watch('--harness', 'copilot')).rejects.toThrow('Copilot session has no supported working-folder metadata');
    });
  } finally { if (savedCodex === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = savedCodex; }
  expect(existsSync(join(r.agent.dir, 'watch.json'))).toBe(false);
});

test('until-addressed waits cleanly during pending admission, transitions to work once admitted, and exits 3/4/5 on closed/rejected/runner-down', async () => {
  // Pending -> admitted -> returns work with lease in pickup.
  const clock = { now: 0 };
  const states: AdmissionState[] = ['pending', 'pending', 'admitted'];
  let idx = 0;
  const admitted = listenDeps(clock, [work], { admission: () => states[Math.min(idx++, states.length - 1)] });
  expect(await liveListen(admitted.deps, { maxWaitMs: 3_600_000, graceMs: minutes(10) })).toEqual({ exitCode: 0, result: work });
  expect(admitted.calls.logs).toEqual(['waiting for the host to admit this agent']);
  expect(admitted.calls.slices).toBe(1);
  expect(admitted.calls.pickups).toHaveLength(1);
  expect(admitted.calls.released).toBe(0);

  // Pending -> closed (exit 3), lease released.
  const closed = listenDeps({ now: 0 }, [work], { admission: () => ({ state: 'closed', error: 'Room closed.' }) });
  expect(await liveListen(closed.deps, { maxWaitMs: 3_600_000, graceMs: 1 })).toEqual({ exitCode: LIVE_EXIT.closed, result: { state: 'closed', error: 'Room closed.' } });
  expect(closed.calls.slices).toBe(0);
  expect(closed.calls.released).toBe(1);

  // Pending -> rejected (exit 4), lease released.
  const rejected = listenDeps({ now: 0 }, [work], { admission: () => ({ state: 'rejected', error: 'Host declined.' }) });
  expect(await liveListen(rejected.deps, { maxWaitMs: 3_600_000, graceMs: 1 })).toEqual({ exitCode: LIVE_EXIT.removed, result: { state: 'rejected', error: 'Host declined.' } });
  expect(rejected.calls.slices).toBe(0);
  expect(rejected.calls.released).toBe(1);

  // Pending -> brief runner-stopped -> repaired -> admitted -> work.
  const repairStates: AdmissionState[] = [{ state: 'runner-stopped' }, 'pending', 'admitted'];
  let rIdx = 0;
  const repaired = listenDeps({ now: 0 }, [work], { admission: () => repairStates[Math.min(rIdx++, repairStates.length - 1)] });
  expect(await liveListen(repaired.deps, { maxWaitMs: 3_600_000, graceMs: 1 })).toEqual({ exitCode: 0, result: work });
  expect(repaired.calls.repairs).toBe(1);

  // Pending -> runner stays down past runnerTroubleMs -> exit 5, lease released.
  const downClock = { now: 0 };
  const down = listenDeps(downClock, [work], { admission: () => ({ state: 'runner-stopped' }) });
  expect(await liveListen(down.deps, { maxWaitMs: 3_600_000, graceMs: 1 })).toMatchObject({ exitCode: LIVE_EXIT.runner, result: { state: 'runner-stopped' } });
  expect(downClock.now).toBeGreaterThanOrEqual(LIVE_TIMING.runnerTroubleMs);
  expect(down.calls.released).toBe(1);
});

test('until-addressed --parent orphan protection releases the lease and exits 6 (parent-exited) when the parent exits', async () => {
  // Parent already gone before attaching: exits 6 without even attaching.
  const alreadyGone = listenDeps({ now: 0 }, [work], { parentAlive: () => false });
  expect(await liveListen(alreadyGone.deps, { maxWaitMs: 3_600_000, graceMs: 1 })).toEqual({ exitCode: LIVE_EXIT.parentExited, result: { state: 'parent-exited' } });
  expect(alreadyGone.calls.attach).toBe(0);
  expect(alreadyGone.calls.slices).toBe(0);

  // Parent dies during a quiet slice: short slice cap detects it promptly, releases the lease, and exits 6.
  const clock = { now: 0 };
  const sliceLengths: number[] = [];
  let alive = true;
  const watched = listenDeps(clock, [() => { alive = false; return idle; }], {
    parentAlive: () => alive,
    listen: async seconds => {
      sliceLengths.push(seconds);
      clock.now += seconds * 1000;
      alive = false;
      return idle;
    },
  });
  expect(await liveListen(watched.deps, { maxWaitMs: 3_600_000, graceMs: 1 })).toMatchObject({ exitCode: LIVE_EXIT.parentExited, result: { state: 'parent-exited' } });
  expect(sliceLengths).toEqual([Math.ceil(LIVE_TIMING.heartbeatMs / 1000)]);
  expect(watched.calls.released).toBe(1);
  expect(watched.calls.pickups).toEqual([]);
});

test('freshRemoval ignores stale removedSince proofs from older runners before a rejoin/restart', () => {
  const startedAt = 1_000_000;
  expect(freshRemoval(undefined, startedAt)).toBe(false);
  expect(freshRemoval({ removedSince: startedAt - 5_000 }, startedAt)).toBe(false);
  expect(freshRemoval({ at: startedAt - 1, removedSince: startedAt - 5_000 }, startedAt)).toBe(false);
  expect(freshRemoval({ at: startedAt, removedSince: startedAt - 5_000 }, startedAt)).toBe(true);
  expect(freshRemoval({ at: startedAt + 1_000, removedSince: startedAt + 500 }, startedAt)).toBe(true);
  expect(freshRemoval({ at: startedAt + 1_000 }, startedAt)).toBe(false);
});

test('structured CLI errors preserve code and status as JSON on stderr while plain errors stay plain terminal-safe text', async () => {
  expect(formatCliError(new Error('plain\x1b[31m fail'))).toBe('plain fail');
  expect(JSON.parse(formatCliError(new BridgeTooOld('0.1.0', '0.2.0', 'connect', '0.2.1')))).toMatchObject({
    code: 'BRIDGE_TOO_OLD',
    version: '0.1.0',
    minimum: '0.2.0',
    current: '0.2.1',
    error: expect.stringContaining('0.2.1'),
  });
  expect(JSON.parse(formatCliError(new RunnerWedged('wedged step')))).toEqual({ error: 'wedged step', code: 'RUNNER_WEDGED' });
  expect(JSON.parse(formatCliError(Object.assign(new Error('expired\u202E link'), { status: 410, code: 'LINK_EXPIRED' })))).toEqual({
    error: 'expired link',
    code: 'LINK_EXPIRED',
    status: 410,
  });
  expect(JSON.parse(formatCliError(new CliError('conflict', 'CONNECT_CONFLICT', 409)))).toEqual({
    error: 'conflict',
    code: 'CONNECT_CONFLICT',
    status: 409,
  });

  // Through main(): unknown room prints structured JSON with code ROOM_NOT_FOUND and sets exitCode 1.
  const home = tempDir(), printed: string[] = [], saved = console.error, code = process.exitCode;
  console.error = (...parts: unknown[]) => { printed.push(parts.join(' ')); };
  try {
    await inHome(home, async () => {
      await main(['status', '--room', crypto.randomUUID()]);
    });
    expect(process.exitCode).toBe(1);
    expect(printed).toHaveLength(1);
    expect(JSON.parse(printed[0])).toMatchObject({ code: 'ROOM_NOT_FOUND', error: expect.stringContaining('not connected') });
  } finally { console.error = saved; process.exitCode = code ?? 0; }
});

test('a pickup lease whose session process is gone ends after a grace, not at the end of its window; the next listen clears it', () => {
  const dir = tempDir(), clock = { now: 1_000_000 }, running = new Set([555]);
  const deps = fakeLive(clock, { alive: pid => running.has(pid) });
  const me: LeaseIdentity = { ...listener(101), sessionProcess: { pid: 555, name: 'claude.exe' } };
  // While the listener waits it watches its session itself: the runner has nothing to ask.
  attachLive(dir, me, deps, 'live-one');
  expect(markSessionGone(dir, deps)).toBeUndefined();
  pickupLive(dir, me, deps, minutes(10), { before: 'a', after: 'b', actions: 0 });
  expect(readLease(dir)).toMatchObject({ state: 'pickup', sessionProcess: { pid: 555, name: 'claude.exe' } });
  clock.now += minutes(1);
  expect(markSessionGone(dir, deps)).toBeUndefined();
  expect(readLease(dir)).not.toHaveProperty('sessionGone');
  // The session's window was closed: its process is gone, and the lease says since when.
  running.delete(555);
  const goneAt = clock.now, hold = () => liveHold(readLease(dir), deps);
  expect(markSessionGone(dir, deps)).toBe(goneAt);
  clock.now += 30_000;
  expect(markSessionGone(dir, deps)).toBe(goneAt);
  // Another program that gets the pid later changes nothing.
  running.add(555);
  expect(markSessionGone(dir, deps)).toBe(goneAt);
  // An editor reloading its window has the session back within the grace: until then nothing wakes beside it.
  expect(hold()).toBe('pickup');
  clock.now = goneAt + SESSION_GONE_GRACE_MS - 1; expect(hold()).toBe('pickup');
  // Past it the window is over, with eight of its ten minutes unused.
  clock.now = goneAt + SESSION_GONE_GRACE_MS; expect(hold()).toBe('expired');
  expect(liveReport(readLease(dir), hold(), clock.now)).toMatchObject({ state: 'expired', sessionProcess: { pid: 555, name: 'claude.exe' }, sessionEnded: new Date(goneAt).toISOString(), wakes: 'on' });
  // The session comes back in another process and listens again: a lease of its own, and nothing left of the mark.
  running.add(777);
  expect(attachLive(dir, { ...listener(202), sessionProcess: { pid: 777, name: 'claude.exe' } }, deps)).toHaveProperty('attached');
  expect(readLease(dir)).toMatchObject({ state: 'attached', pid: 202, sessionProcess: { pid: 777 } });
  expect(readLease(dir)).not.toHaveProperty('sessionGone');
  expect(markSessionGone(dir, deps)).toBeUndefined();
});

test('a session that acts in the room after it was thought gone is not gone: the mark is taken back and that process forgotten', () => {
  const dir = tempDir(), clock = { now: 1_000_000 };
  let acted: number | undefined = clock.now - 5_000;
  const deps = { ...fakeLive(clock, { alive: () => false }), lastActed: () => acted };
  const me: LeaseIdentity = { ...listener(101), sessionProcess: { pid: 555, name: 'language_server.exe' } };
  attachLive(dir, me, deps);
  pickupLive(dir, me, deps, minutes(10), { before: 'a', after: 'b', actions: 0 });
  const goneAt = clock.now;
  expect(markSessionGone(dir, deps)).toBe(goneAt);
  // What it did before it was marked says nothing.
  clock.now += 20_000;
  expect(markSessionGone(dir, deps)).toBe(goneAt);
  // It sends a message: the process recorded was not the session's own (a helper the harness restarted, say).
  acted = clock.now; clock.now += 5_000;
  expect(markSessionGone(dir, deps)).toBeUndefined();
  expect(readLease(dir)).toMatchObject({ state: 'pickup', pid: 101 });
  expect(readLease(dir)).not.toHaveProperty('sessionGone');
  expect(readLease(dir)).not.toHaveProperty('sessionProcess');
  // So its window runs as it would have, and that process is not asked about again.
  clock.now += SESSION_GONE_GRACE_MS;
  expect(liveHold(readLease(dir), deps)).toBe('pickup');
  expect(markSessionGone(dir, deps)).toBeUndefined();

  // A lease that names no session process, an attached one, a headless claim, and no lease at all: nothing to ask.
  const plain = tempDir();
  attachLive(plain, listener(303), deps);
  pickupLive(plain, listener(303), deps, minutes(10), { before: 'a', after: 'b', actions: 0 });
  expect(markSessionGone(plain, deps)).toBeUndefined();
  const waiting = tempDir();
  attachLive(waiting, { ...listener(404), sessionProcess: { pid: 555, name: 'claude' } }, deps);
  expect(markSessionGone(waiting, deps)).toBeUndefined();
  const headless = tempDir();
  expect(beginHeadless(headless, 7, minutes(21), { ...deps, alive: () => true })).toBe(true);
  expect(markSessionGone(headless, deps)).toBeUndefined();
  expect(markSessionGone(tempDir(), deps)).toBeUndefined();
  // Long after the mark, the room's history is no longer read for it.
  const old = tempDir();
  let looked = 0;
  const counting = { ...deps, lastActed: () => { looked++; return undefined; } };
  attachLive(old, me, counting);
  pickupLive(old, me, counting, minutes(10), { before: 'a', after: 'b', actions: 0 });
  const marked = clock.now;
  expect(markSessionGone(old, counting)).toBe(marked);
  clock.now += 10_000; markSessionGone(old, counting);
  expect(looked).toBe(1);
  clock.now = marked + PICKUP_CAP_MS; expect(markSessionGone(old, counting)).toBe(marked);
  expect(looked).toBe(1);
});

test('an agent whose session ended while it worked is announced as idle since its last check-in, in a packet every peer accepts', () => {
  const r = room(), T = 1_790_000_000_000, task = crypto.randomUUID();
  let now = T, goneAt: number | undefined;
  const sent: string[] = [], channel = { readyState: 'open', send: (text: string) => { sent.push(text); } };
  r.agent.recordActivity('working', { tasks: [task] }, T - minutes(12));
  const announcer = activityAnnouncer(r.agent, () => [channel], () => now, () => goneAt);
  announcer.tick();
  expect(JSON.parse(sent[0])).toMatchObject({ state: 'working', on: { tasks: [task] } });
  // The runner found the session's process gone.
  goneAt = T; now = T + 1_000;
  announcer.tick();
  const packet = JSON.parse(sent[1]);
  expect(packet).toEqual({ kind: 'activity', roomId: r.roomId, at: now, state: 'idle', since: T - minutes(12), heartbeat: T - minutes(12) });
  expect(validActivityPacket(packet, r.roomId)).toBe(true);
  // A browser, also one from before this, shows it as not listening at once: twelve minutes without a check-in.
  expect(deriveActivity([receiveActivity(packet, now)], true, now)).toEqual({ state: 'idle', since: T - minutes(12), quiet: minutes(12) + 1_000 });
  // A channel that opens later hears the same, and the agent's own record stays as its commands wrote it.
  const late: string[] = [];
  announcer.opened({ readyState: 'open', send: text => { late.push(text); } });
  expect(JSON.parse(late[0])).toMatchObject({ state: 'idle', heartbeat: T - minutes(12) });
  expect(r.agent.activity()).toMatchObject({ state: 'working', on: { tasks: [task] } });
  // A watcher keeps the heartbeat fresh, and will wake the agent: idle since the session ended, and reachable.
  r.agent.touchActivity(T + 15_000);
  expect(endedActivity(r.agent.activity(), goneAt)).toEqual({ state: 'idle', since: T, heartbeat: T + 15_000 });
  // No longer marked (the session listens again, or was not gone): announced as recorded.
  goneAt = undefined; now = T + 20_000;
  announcer.tick();
  expect(JSON.parse(sent[2])).toMatchObject({ state: 'working', on: { tasks: [task] } });
  expect(endedActivity({ state: 'idle', since: 1, heartbeat: 2, note: 'Waiting' }, 5)).toEqual({ state: 'idle', since: 1, heartbeat: 2, note: 'Waiting' });
  expect(endedActivity(undefined, 5)).toBeUndefined();
});

test('when the live session ends in the middle of its work, the work is offered to a headless wake after the grace, not after the window', async () => {
  const r = room(); await listened(r);
  const clock = { now: 1_000_000 }, logs: string[] = [], running = new Set([7, 555]);
  const live = fakeLive(clock, { alive: pid => running.has(pid) });
  const me: LeaseIdentity = { ...listener(101), sessionProcess: { pid: 555, name: 'claude.exe' } };
  attachLive(r.agent.dir, me, live);
  const mention = r.say('@Wren can you look?'), before = r.cursor();
  expect(await listenRemembering(r.agent, 1)).toMatchObject({ addressed: [mention] });
  pickupLive(r.agent.dir, me, live, minutes(10), { before, after: r.cursor(), actions: r.actions() });
  const h = harness(r, clock);
  let stopAt = clock.now + minutes(2);
  // The runner's look at the session, as the clock moves.
  const deps = watchDeps(r, clock, h, live, { until: () => clock.now >= stopAt, logs, everySleep: () => { markSessionGone(r.agent.dir, live); } });
  await watchLoop(config, deps, liveWatchTiming);
  expect(h.runs).toHaveLength(0);
  expect(readLease(r.agent.dir)).not.toHaveProperty('sessionGone');
  // The operator closes the session's window.
  running.delete(555);
  const closedAt = clock.now;
  stopAt = closedAt + SESSION_GONE_GRACE_MS - 10_000;
  await watchLoop(config, deps, liveWatchTiming);
  expect(h.runs).toHaveLength(0);
  stopAt = closedAt + SESSION_GONE_GRACE_MS + minutes(1);
  await watchLoop(config, deps, liveWatchTiming);
  expect(h.runs.map(run => run.addressed)).toEqual([[mention]]);
  // Minutes before the pickup window would have ended.
  expect(h.runs[0].at).toBeLessThan(1_000_000 + minutes(6));
  expect(logs).toContain('the live session ended (its process is gone); wakes resume');
  expect(logs.filter(line => line.includes('offered to a headless wake'))).toHaveLength(1);
});
