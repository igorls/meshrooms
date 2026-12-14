import { afterEach, expect, test } from 'bun:test';
import type { Floor } from '../../src/collab';
import { spawn } from 'node:child_process';
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { taskBody } from '../../src/browser/board';
import { openDecision } from '../../src/browser/decisions';
import { BrowserAgent, CLAIM_NOTE, claimBrowser, listenRemembering, noteDropped, outboxProblem, peekWork, queuedMaySpeak, sendBrowser, takeDropped, validMessageWork } from '../browser-agent';
import { claimIssueTask, releaseIssueTask } from '../github-issues';
import { windowsShortPath } from '../windows-path';
import { agentCli, answeredItems, cwdExposes, envProject, insideDir, iso, newerThreadWarning, ourProcess, runnerOwner, startFromNow, wakeGuard, ALIVE_WITHIN_MS, START_SETTLE_MS } from '../agent-cli';
import {
  CLAUDE_DENIED, CODEX_DISABLED, CODEX_PROFILE, DEFAULT_DSH_PROFILE, DSH_READ_RISK, HARNESSES, HOME_SECRETS, PAUSED_NOTE, STDOUT_MAX_BYTES, STDOUT_TAIL_BYTES, WATCH_TIMING, appendNoFollow, claudeReadRules, claudeRulePath, clearDir, codexBase, codexConfig, codexThread, fileTail, killTree, nonRoomTools, parsePsOutput, reapGroup,
  runFingerprint, sameRun, wakeReadDenies, agentHomesFile, codexEnvDenies, envProjectProblem, knownAgentHomes, recordAgentHome, stopOwnChild, type KillDeps, canonicalPath, emptyState, harnessInvocation, heredocMarker, launcherRules, newestCodexThread,
  openFresh, readHarnessOutput, hermesWakeEnv, requestIds, wakeEnv, TOOL_SCAN_LIMIT, TOOL_SCAN_OVERFLOW, resolveProgram, runProgram, sessionLedger, type SessionClaim, sessionKey, splitTemplate, wakeLedger, watchLoop, watchPrompt, writeFresh,
  type WatchConfig, type WatchDeps, type WatchState,
} from '../agent-watch';

const alex = crypto.randomUUID(), wren = crypto.randomUUID(), other = crypto.randomUUID(), deviceId = 'a'.repeat(64);
const roster = (memberId: string) => ({ memberId, ownerId: alex, members: [{ id: alex, name: 'Alex', role: 'human' as const },
  { id: wren, name: 'Wren', role: 'agent' as const, operatorId: alex }, { id: other, name: 'Otto', role: 'agent' as const, operatorId: alex }], devices: [] });
const dirs: string[] = [];
// Windows refuses to remove a folder a process still uses (its working directory, an open file) for a moment after it
// exits: retry rather than fail the test that just passed.
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
const tempHome = () => { const home = mkdtempSync(join(tmpdir(), 'mr-bridge-watch-')); dirs.push(home); return home; };

/** A room folder as the runner leaves it, for the agent Wren. */
function room(home = tempHome(), roomId: string = crypto.randomUUID(), floor: Floor = 'humans-first') {
  const agent = new BrowserAgent(home, 'http://127.0.0.1:1', roomId);
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify(roster(wren)));
  writeFileSync(join(agent.dir, 'settings.json'), JSON.stringify({ floor }));
  writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin: 'http://127.0.0.1:1', roomId }));
  const append = (file: string, packet: object) => {
    const ops = JSON.parse((() => { try { return readFileSync(join(agent.dir, file), 'utf8'); } catch { return '[]'; } })());
    writeFileSync(join(agent.dir, file), JSON.stringify([...ops, { ...packet, seq: ops.length + 1 }]));
  };
  return {
    agent, roomId, home,
    say(text: string, memberId = alex, replyTo?: string) {
      const body = { kind: 'message', roomId, id: crypto.randomUUID(), deviceId, memberId, text, at: Date.now(), ...(replyTo ? { replyTo } : {}) };
      writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify([...agent.messages(), { packet: { body, signature: '' }, targets: [], receipts: [] }]));
      return body.id;
    },
    assign(title: string) { append('tasks.json', { body: taskBody({ roomId, deviceId, memberId: alex, change: { title, assigneeId: wren } }), signature: '' }); },
    ask(question: string, memberId = alex) { append('decisions.json', { body: openDecision({ roomId, deviceId, memberId, question, options: ['A', 'B'], askAgents: true }), signature: '' }); },
    cursor: () => { try { return readFileSync(join(agent.dir, 'live', 'listen-cursor.json'), 'utf8'); } catch { return ''; } },
  };
}
type Room = ReturnType<typeof room>;
type Listened = { state: string; addressed: string[]; tasks: { id: string }[]; decisions?: { asked: unknown[]; resolved: unknown[]; withdrawn?: unknown[] } };
const listenWork = (l: Listened) => l.state !== 'timeout' && (l.addressed.length > 0 || l.tasks.length > 0 || !!l.decisions?.asked.length || !!l.decisions?.resolved.length || !!l.decisions?.withdrawn?.length);

test('peek finds exactly the work listen would return, and consumes nothing', async () => {
  const scenarios: [string, (r: Room) => void, boolean, Floor?][] = [
    ['a person chatting', r => { r.say('Lunch at noon?'); }, false],
    ['a mention', r => { r.say('@Wren can you look?'); }, true],
    ['@agents', r => { r.say('@agents status please'); }, true],
    ['a reply to its own message', r => { const mine = r.say('Done with the header', wren); r.agent.saveListenCursor({ after: mine, boardAfter: 0, decisionsAfter: 0 }); r.say('Thanks, one more thing', alex, mine); }, true],
    ['a mention of another agent only', r => { r.say('@Otto can you look?'); }, false],
    ['its own message mentioning itself', r => { r.say('@Wren note to self', wren); }, false],
    ['another agent mentioning it, humans first', r => { r.say('@Wren over to you', other); }, false],
    ['another agent mentioning it, open floor', r => { r.say('@Wren over to you', other); }, true, 'open'],
    ['a person mentioning nobody, open floor', r => { r.say('Anyone around?'); }, true, 'open'],
    ['an assignment by a person', r => { r.assign('Fix the header'); }, true],
    ['a decision asking agents', r => { r.ask('Ship Friday?'); }, true],
    // Asks follow the same author rules as messages: another agent's ask doesn't wake it in a humans-first room.
    ['a decision another agent opened, humans first', r => { r.ask('Tabs or spaces?', other); }, false],
    ['a decision another agent opened, open floor', r => { r.ask('Tabs or spaces?', other); }, true, 'open'],
    ['another agent mentioning it, people and agents', r => { r.say('@Wren over to you', other); }, true, 'people-and-agents'],
    ['another agent saying @agents, people and agents', r => { r.say('@agents over to you', other); }, false, 'people-and-agents'],
    // An agent's ask would wake every agent it asks at once, past the loop guard.
    ['a decision another agent opened, people and agents', r => { r.ask('Tabs or spaces?', other); }, false, 'people-and-agents'],
  ];
  for (const [name, happen, expected, floor] of scenarios) {
    const r = room(undefined, undefined, floor);
    r.say('Morning, everyone');
    await listenRemembering(r.agent, 1); // Establishes the saved cursors, like an agent that listened before.
    happen(r);
    const cursor = r.cursor(), activity = JSON.stringify(r.agent.activity());
    const peek = peekWork(r.agent);
    expect({ name, work: peek.work }).toEqual({ name, work: expected });
    // Peeking twice changes nothing: no cursor saved, no activity recorded.
    expect(peekWork(r.agent)).toEqual(peek);
    expect(r.cursor()).toBe(cursor);
    expect(JSON.stringify(r.agent.activity())).toBe(activity);
    const listened = await listenRemembering(r.agent, 1) as Listened;
    expect({ name, work: listenWork(listened) }).toEqual({ name, work: expected });
    if (expected) expect(peek.addressed).toEqual(listened.addressed);
    // Once listen has consumed it, it is no longer work.
    expect({ name, after: peekWork(r.agent).work }).toEqual({ name, after: false });
  }
}, 60_000);

test('before its first listen, the history counts as work only when something in it is for the agent', async () => {
  const quiet = room();
  quiet.say('Morning, everyone');
  expect(peekWork(quiet.agent)).toMatchObject({ admitted: true, work: false });
  const asked = room();
  const mention = asked.say('@Wren welcome, can you check the header?');
  expect(peekWork(asked.agent)).toMatchObject({ work: true, state: 'history', addressed: [mention] });
  expect(asked.cursor()).toBe('');
  const listened = await listenRemembering(asked.agent, 1) as Listened;
  expect(listened).toMatchObject({ state: 'history', addressed: [mention] });
  expect(peekWork(asked.agent).work).toBe(false);
});

test('the runner signs a queued message only when the room lets the agent speak, whoever wrote the outbox', () => {
  const r = room();
  const mention = r.say('@Wren can you look?'), chatter = r.say('Lunch at noon?');
  expect(queuedMaySpeak(r.agent, wren, undefined)).toBe(false);
  expect(queuedMaySpeak(r.agent, wren, chatter)).toBe(false);
  expect(queuedMaySpeak(r.agent, wren, mention)).toBe(true);
  expect(queuedMaySpeak(room(undefined, undefined, 'open').agent, wren, undefined)).toBe(true);
  // With people and agents, an agent may start a message that names another member one by one, as the outbox check
  // reads the queued text; humans-first still refuses it, and @agents alone never counts.
  const both = room(undefined, undefined, 'people-and-agents');
  expect(queuedMaySpeak(both.agent, wren, undefined, '@Otto can you pair on this?')).toBe(true);
  expect(queuedMaySpeak(both.agent, wren, undefined, '@agents anyone?')).toBe(false);
  expect(outboxProblem(both.agent, wren, { id: crypto.randomUUID(), text: '@Otto can you pair on this?' })).toBeUndefined();
  expect(queuedMaySpeak(r.agent, wren, undefined, '@Otto can you pair on this?')).toBe(false);
});

test('open floor: listen hands over a message that went to every agent with a note to claim it, and not one another agent claimed', async () => {
  const r = room(undefined, undefined, 'open');
  const morning = r.say('Morning, everyone');
  await listenRemembering(r.agent, 1);
  const ask = r.say('Who has the latest logo?'), named = r.say('@Wren the logo please');
  // Unclaimed, listen hands it over with the note to claim it first; a message naming Wren needs no claim.
  const heard = await listenRemembering(r.agent, 1) as Listened & { claim?: { messages: string[]; note: string } };
  expect(heard.addressed).toEqual([ask, named]);
  expect(heard.claim).toEqual({ messages: [ask], note: CLAIM_NOTE });
  await expect(claimBrowser(r.agent, named)).rejects.toThrow('needs no claim');

  // Otto claimed the next one before Wren's wake read the room: it is not Wren's, so listen finds nothing (the watcher
  // counts that run as handled: see the watcher test), the cursor stays for a claim that lapses, and Wren's send is
  // refused at once.
  const second = r.say('And the favicon?');
  const rules = JSON.parse(readFileSync(join(r.agent.dir, 'settings.json'), 'utf8'));
  writeFileSync(join(r.agent.dir, 'settings.json'), JSON.stringify({ ...rules, claims: [{ messageId: second, memberId: other, at: 1, until: Date.now() + 60_000 }] }));
  expect(peekWork(r.agent).work).toBe(false);
  const quiet = await listenRemembering(r.agent, 1) as Listened & { cursor?: string };
  expect(quiet).toMatchObject({ state: 'timeout' });
  expect(JSON.parse(r.cursor()).after).toBe(named);
  expect(queuedMaySpeak(r.agent, wren, second)).toBe(false);
  expect(await sendBrowser(r.agent, 'Here it is', second, crypto.randomUUID())).toMatchObject({ status: 'not-sent', reason: 'answered-by-another', answeredBy: 'Otto' });
  expect(readdirSync(join(r.agent.dir, 'outbox')).filter(f => f.endsWith('.json'))).toEqual([]);
  // The runner's own check leaves claims to the room service, which it asks before signing (see bridge-claim.test.ts).
  expect(outboxProblem(r.agent, wren, { id: crypto.randomUUID(), text: 'Here it is', replyTo: second })).toBeUndefined();
  void morning;
});

test('the runner takes a queued claim only for a message that went to every agent and that wakes the agent', () => {
  const r = room(undefined, undefined, 'open');
  const ask = r.say('Anyone around?'), named = r.say('@Otto only you'), mine = r.say('my own', wren);
  const claim = (messageId: string, release?: true) => outboxProblem(r.agent, wren, { type: 'claim', id: crypto.randomUUID(), messageId, ...(release ? { release } : {}) });
  expect(claim(ask)).toBeUndefined();
  expect(claim(named)).toBe('it is not a message that went to every agent');
  expect(claim(mine)).toBe('it is not a message that went to every agent');
  expect(claim('nope')).toBe('its message id is not a UUID');
  expect(claim(ask, true)).toBeUndefined();
  expect(outboxProblem(r.agent, wren, { type: 'claim', id: crypto.randomUUID(), messageId: ask, release: 'yes' })).toBe('it is neither a claim nor a release');
});

test('a claim the room service just settled is kept only over rules the runner wrote', () => {
  const bare = room(undefined, undefined, 'open');
  rmSync(join(bare.agent.dir, 'settings.json'));
  bare.agent.noteClaim(crypto.randomUUID(), { messageId: crypto.randomUUID(), memberId: wren, at: 1, until: 2 });
  expect(existsSync(join(bare.agent.dir, 'settings.json'))).toBe(false);
  const r = room(undefined, undefined, 'open'), messageId = crypto.randomUUID();
  r.agent.noteClaim(messageId, { messageId, memberId: wren, at: 1, until: 2 });
  expect(JSON.parse(readFileSync(join(r.agent.dir, 'settings.json'), 'utf8'))).toEqual({ floor: 'open', claims: [{ messageId, memberId: wren, at: 1, until: 2 }] });
  r.agent.noteClaim(messageId, null);
  expect(JSON.parse(readFileSync(join(r.agent.dir, 'settings.json'), 'utf8'))).toEqual({ floor: 'open', claims: [] });
});

test('an agent not admitted yet has no work and does not fail', () => {
  const r = room();
  writeFileSync(join(r.agent.dir, 'members.json'), JSON.stringify({ members: [], devices: [] }));
  expect(peekWork(r.agent)).toEqual({ admitted: false, work: false, state: 'waiting', addressed: [], tasks: [], decisions: [] });
});

/** A fake clock and a harness that does what the prompt asks: listen, then reply to what addressed it. */
function harness(r: Room, behave: { reads?: boolean | (() => boolean); replies?: boolean; exitCode?: () => number; during?: () => void } = {}) {
  const runs: { at: number; addressed: string[] }[] = [];
  let busy = 0, overlapped = false;
  const run = async (onStart: (pid: number) => void) => {
    onStart(4242);
    busy++; if (busy > 1) overlapped = true;
    await Promise.resolve();
    let addressed: string[] = [];
    const reads = typeof behave.reads === 'function' ? behave.reads() : behave.reads !== false;
    const exitCode = behave.exitCode?.() ?? 0;
    if (reads) {
      const listened = await listenRemembering(r.agent, 1) as Listened;
      addressed = listened.addressed ?? []; // A timeout lists nothing.
      if (behave.replies !== false && exitCode === 0) for (const id of addressed) r.say('On it.', wren, id);
    }
    behave.during?.();
    runs.push({ at: clock.now, addressed });
    busy--;
    return { exitCode };
  };
  const clock = { now: 1_000_000 };
  return { runs, run, clock, overlapped: () => overlapped };
}
/** One agent's wakes across its rooms, shared by the loops of a test. */
const ledger = () => { const at: number[] = []; return { recent: (now: number) => at.filter(t => t > now - 3_600_000).length, add: (t: number) => { at.push(t); } }; };
function deps(r: Room, h: ReturnType<typeof harness>, options: { until: () => boolean; state?: { value: WatchState }; runAlive?: (pid: number) => boolean; logs?: string[];
  killed?: number[]; agentWakes?: ReturnType<typeof ledger>; claim?: () => boolean }): WatchDeps {
  const state = options.state ?? { value: emptyState() };
  return {
    now: () => h.clock.now,
    sleep: async ms => { h.clock.now += ms; await Promise.resolve(); },
    peek: () => peekWork(r.agent),
    cursor: r.cursor,
    restoreCursor: saved => r.agent.saveListenCursor(JSON.parse(saved)),
    ownActions: () => r.agent.messages().filter(m => m.packet.body.memberId === wren).length,
    answered: (items, since) => answeredItems(r.agent, items, since),
    activity: { idle: () => r.agent.recordActivity('idle', undefined, h.clock.now), working: on => r.agent.recordActivity('working', on, h.clock.now),
      touch: () => r.agent.touchActivity(h.clock.now), setNote: text => r.agent.noteActivity(text, h.clock.now), currentNote: () => r.agent.activity()?.note },
    run: h.run,
    ensureRunner: async () => {},
    runAlive: run => options.runAlive?.(run.pid) ?? false,
    killRun: run => { options.killed?.push(run.pid); },
    agentWakes: options.agentWakes ?? ledger(),
    claimSession: () => options.claim && !options.claim() ? { wait: 'running' } : { started: () => {}, release: () => {} },
    log: line => options.logs?.push(line),
    readState: () => structuredClone(state.value),
    writeState: next => { state.value = structuredClone(next); },
    stopped: options.until,
  };
}
const config = (max = 20, all = 30): Pick<WatchConfig, 'maxWakesPerHour' | 'maxAgentWakesPerHour' | 'harness'> => ({ maxWakesPerHour: max, maxAgentWakesPerHour: all, harness: 'exec' });
/** Stops a loop once `seconds` of fake time passed. */
const after = (h: ReturnType<typeof harness>, seconds: number) => { const end = h.clock.now + seconds * 1000; return () => h.clock.now >= end; };
async function listened(r: Room) { r.say('Morning, everyone'); await listenRemembering(r.agent, 1); }
const replies = (r: Room, to: string) => r.agent.messages().filter(m => m.packet.body.memberId === wren && m.packet.body.replyTo === to).length;

test('a mention wakes the harness once, which reads and replies; its own reply does not wake it again', async () => {
  const r = room(); await listened(r);
  const mention = r.say('@Wren can you look?');
  const h = harness(r), state = { value: emptyState() };
  expect(await watchLoop(config(), deps(r, h, { until: after(h, 600), state }))).toBe('stopped');
  expect(h.runs.map(run => run.addressed)).toEqual([[mention]]);
  expect(state.value.lastResult).toMatchObject({ progress: true, replied: true, exitCode: 0 });
  expect(state.value.noProgress).toBe(0);
  expect(r.agent.activity()).toMatchObject({ state: 'idle' });
});

test('work that arrives during a run waits for it to end, then wakes the harness again', async () => {
  const r = room(); await listened(r);
  const first = r.say('@Wren first question');
  let second = '';
  const h = harness(r, { during: () => { if (!second) second = r.say('@Wren and a second one, while you are busy'); } });
  await watchLoop(config(), deps(r, h, { until: after(h, 600) }));
  expect(h.overlapped()).toBe(false);
  expect(h.runs.map(run => run.addressed)).toEqual([[first], [second]]);
}, 60_000);

test('open floor: a wake for a message another agent claimed before the harness read the room counts neither toward a pause nor as handled', async () => {
  const r = room(undefined, undefined, 'open'); await listened(r);
  const ask = r.say('Who has the latest logo?');
  // Otto claims it while Wren's harness is starting: by the time it reads the room, nothing is left for Wren.
  const claimByOtto = () => {
    const rules = JSON.parse(readFileSync(join(r.agent.dir, 'settings.json'), 'utf8'));
    writeFileSync(join(r.agent.dir, 'settings.json'), JSON.stringify({ ...rules, claims: [{ messageId: ask, memberId: other, at: 1, until: Date.now() + 600_000 }] }));
    return true;
  };
  const h = harness(r, { reads: claimByOtto }), state = { value: emptyState() }, logs: string[] = [];
  expect(await watchLoop(config(), deps(r, h, { until: after(h, 600), state, logs }))).toBe('stopped');
  expect(h.runs.map(run => run.addressed)).toEqual([[]]);
  expect(state.value).toMatchObject({ noProgress: 0, lastResult: { progress: false, replied: false } });
  expect(state.value.paused).toBeUndefined();
  expect(logs).toContain('another agent took the work this run was woken for; nothing left to do');
  expect(logs.some(line => line.includes("didn't handle"))).toBe(false);
  expect(replies(r, ask)).toBe(0);

}, 60_000);

test('runs that do not read the room back off; the third pauses the watcher, which stays up, shows a note, retries every 15 minutes and resumes', async () => {
  const r = room(); await listened(r);
  const mention = r.say('@Wren are you there?');
  const started = 1_000_000; // Where harness() starts its clock.
  // The harness is fixed after 20 minutes: the retry at 16.5 minutes still fails, the one at 31.5 reads the room.
  const h = harness(r, { reads: () => h.clock.now >= started + 1_200_000 }), state = { value: emptyState() }, logs: string[] = [];
  expect(await watchLoop(config(), deps(r, h, { until: after(h, 2400), state, logs }))).toBe('stopped');
  const gaps = h.runs.map(run => Math.round((run.at - started) / 1000));
  expect(gaps).toEqual([0, 30, 90, 990, 1890]);
  expect(gaps[3] - gaps[2]).toBe(WATCH_TIMING.pausedRetryMs / 1000);
  expect(logs.some(line => line.startsWith('paused:'))).toBe(true);
  expect(logs.some(line => line.includes('resuming'))).toBe(true);
  expect(replies(r, mention)).toBe(1);
  expect(state.value.paused).toBeUndefined();
  expect(r.agent.activity()?.note).toBeUndefined();
}, 60_000);

test('a wake that breaks its confinement pauses the watcher AT ONCE, even though it read the room and replied', async () => {
  // Round-3 C3. The dangerous case is not a wake that fails cleanly — it is one that ran a shell and
  // then replied, because the loop's rule is `progress && (!failed || handled)`, and such a run counts
  // as HANDLED. So it cleared the no-progress counter and carried on, with no pause, while the docs and
  // the code comment both promised a pause. A confinement breach must short-circuit BEFORE that rule.
  const r = room(); await listened(r);
  const mention = r.say('@Wren are you there?');
  const h = harness(r, { replies: true }), state = { value: emptyState() }, logs: string[] = [];
  // The run does everything right and then reports a stray tool, exactly as readHarnessOutput would.
  const withStray = { ...deps(r, h, { until: after(h, 600), state, logs }),
    run: async (onStart: (pid: number) => void) => ({ ...(await h.run(onStart)), confinementBroken: true, error: 'the wake called terminal' }) };
  expect(await watchLoop(config(), withStray)).toBe('stopped');
  // Paused, with the reason, on the FIRST such run — not after three.
  expect(state.value.paused?.reason).toContain('outside the room');
  expect(logs.some(line => line.includes('paused:') && line.includes('not retried'))).toBe(true);
  // And it DID reply, which is the whole point: a broken confinement is still fatal when the run looks
  // productive. If the pause were only reachable via the no-progress path, this test would time out.
  expect(replies(r, mention)).toBe(1);
});

test('an approval wall pauses at once too — it is never a retryable failure', async () => {
  const r = room(); await listened(r);
  r.say('@Wren are you there?');
  const h = harness(r, { reads: false }), state = { value: emptyState() }, logs: string[] = [];
  const withWall = { ...deps(r, h, { until: after(h, 600), state, logs }),
    run: async (onStart: (pid: number) => void) => ({ ...(await h.run(onStart)), approvalWall: true, error: 'an approval was required with no one to answer' }) };
  expect(await watchLoop(config(), withWall)).toBe('stopped');
  expect(state.value.paused?.reason).toContain('approval');
  expect(logs.some(line => line.includes('not retried'))).toBe(true);
});

test('a wake whose Windows confinement drifted does not run, and the binding pauses until it is bound again', async () => {
  const r = room(); await listened(r);
  const mention = r.say('@Wren are you there?');
  const h = harness(r, { replies: true }), state = { value: emptyState() }, logs: string[] = [];
  let tries = 0;
  const drifted = { ...deps(r, h, { until: after(h, 3600), state, logs }),
    run: async () => { tries++; return { exitCode: null, error: 'a wake could read identity.json', confinementDrift: 'a wake could read identity.json' }; } };
  expect(await watchLoop(config(), drifted)).toBe('stopped');
  expect(tries).toBe(1);
  const reason = String(state.value.paused?.reason);
  expect(reason).toContain('Windows confinement no longer holds');
  expect(reason).toContain('bind again');
  expect(state.value.paused?.hard).toBe(true);
  expect(state.value.recentRuns?.at(-1)?.outcome).toBe('paused');
  expect(replies(r, mention)).toBe(0);
}, 30_000);

test('a breach or approval-wall pause holds until the operator restarts the watcher, past the timed retry', async () => {
  const r = room(); await listened(r);
  r.say('@Wren are you there?');
  // The work stays pending (the run doesn't read the room), so a timed retry WOULD wake again if one were scheduled.
  const h = harness(r, { reads: false }), state = { value: emptyState() }, logs: string[] = [];
  const withWall = { ...deps(r, h, { until: after(h, 4 * WATCH_TIMING.pausedRetryMs / 1000), state, logs }),
    run: async (onStart: (pid: number) => void) => ({ ...(await h.run(onStart)), approvalWall: true, error: 'an approval was required with no one to answer' }) };
  expect(await watchLoop(config(), withWall)).toBe('stopped');
  expect(h.runs.length).toBe(1);
  expect(state.value.paused?.reason).toContain('approval');
}, 30_000);

test('while paused the watcher keeps its heartbeat and the note people see', async () => {
  const r = room(); await listened(r);
  r.say('@Wren are you there?');
  const h = harness(r, { reads: false }), state = { value: emptyState() };
  await watchLoop(config(), deps(r, h, { until: after(h, 600), state }));
  expect(state.value.paused?.reason).toContain("without handling the room's work");
  const activity = r.agent.activity()!;
  expect(activity).toMatchObject({ state: 'idle', note: PAUSED_NOTE });
  expect(h.clock.now - activity.heartbeat).toBeLessThanOrEqual(WATCH_TIMING.heartbeatMs + WATCH_TIMING.pollMs);
  // Nothing was consumed: the work is still there for when the harness answers again.
  expect(peekWork(r.agent).work).toBe(true);
});

test('a run that fails after reading the room, without acting on it, gets that work offered once more', async () => {
  const r = room(); await listened(r);
  const mention = r.say('@Wren can you check the build?');
  let attempts = 0;
  const h = harness(r, { exitCode: () => attempts++ === 0 ? 1 : 0 }), logs: string[] = [];
  await watchLoop(config(), deps(r, h, { until: after(h, 600), logs }));
  expect(h.runs.map(run => run.addressed)).toEqual([[mention], [mention]]);
  expect(replies(r, mention)).toBe(1);
  expect(logs.some(line => line.includes('offered again'))).toBe(true);
  // Failing on the same work again, it is not offered a third time.
  const again = room(); await listened(again);
  const stuck = again.say('@Wren and this one?');
  const g = harness(again, { exitCode: () => 1 }), glogs: string[] = [], gstate = { value: emptyState() };
  await watchLoop(config(), deps(again, g, { until: after(g, 900), logs: glogs, state: gstate }));
  expect(g.runs.filter(run => run.addressed.includes(stuck))).toHaveLength(2);
  expect(glogs.some(line => line.includes('not offered a third time'))).toBe(true);
  // Failing like that is never taken for success: both failures count toward the pause.
  expect(gstate.value.noProgress).toBe(2);
  expect(gstate.value.lastResult).toMatchObject({ progress: true, replied: false, exitCode: 1 });
}, 30_000);

test('the per-hour cap stops agent-to-agent ping-pong, and wakes resume once the hour has passed', async () => {
  const r = room(undefined, undefined, 'open'); await listened(r);
  r.say('@Wren ping', other);
  // Another agent answers every reply: without the cap this never ends.
  const h = harness(r, { during: () => { r.say('@Wren ping again', other); } }), state = { value: emptyState() };
  await watchLoop(config(3), deps(r, h, { until: after(h, 1800), state }));
  expect(h.runs).toHaveLength(3);
  expect(state.value.capped).toBe(true);
  expect(r.agent.activity()?.note).toContain('limit reached');
  await watchLoop(config(3), deps(r, h, { until: after(h, 3600), state }));
  expect(h.runs.length).toBeGreaterThan(3);
  expect(h.runs.length).toBeLessThanOrEqual(6);
}, 60_000);

test('one agent\'s wakes are capped across all its rooms too', async () => {
  const home = tempHome(), shared = ledger();
  const rooms = [room(home, undefined, 'open'), room(home, undefined, 'open')];
  const ran: number[] = [];
  for (const [i, r] of rooms.entries()) {
    await listened(r);
    r.say('@Wren ping', other);
    const h = harness(r, { during: () => { r.say('@Wren ping again', other); } });
    await watchLoop(config(20, 5), deps(r, h, { until: after(h, 900), agentWakes: shared }));
    ran[i] = h.runs.length;
  }
  expect(ran[0] + ran[1]).toBe(5);
  expect(rooms[1].agent.activity()?.note).toContain('in all rooms');
}, 60_000);

test('after a restart, pending work is handled exactly once and handled work is never replayed', async () => {
  const r = room(); await listened(r);
  const mention = r.say('@Wren can you check the build?');
  const state = { value: emptyState() };
  // The first watcher goes down the moment its run ends, before it records anything: the state on disk is what it was then.
  const first = harness(r);
  let ended = false, onDisk = state.value;
  const crashing = { ...deps(r, first, { until: () => ended, state }),
    run: async (onStart: (pid: number) => void) => { const out = await first.run(onStart); onDisk = structuredClone(state.value); ended = true; return out; } };
  await watchLoop(config(), crashing);
  state.value = onDisk;
  expect(first.runs.map(run => run.addressed)).toEqual([[mention]]);
  expect(state.value.activeRun).toEqual({ pid: 4242, startedAt: expect.any(Number) });
  expect(state.value.lastResult).toBeUndefined();
  // The next watcher finds the mention behind the cursor: it does not wake the harness for it again.
  const second = harness(r);
  second.clock.now = first.clock.now;
  await watchLoop(config(), deps(r, second, { until: after(second, 600), state }));
  expect(second.runs).toHaveLength(0);
  expect(state.value.activeRun).toBeUndefined();
  // Work that arrived while it was down is handled once.
  const pending = r.say('@Wren and the tests?');
  const third = harness(r);
  third.clock.now = second.clock.now;
  await watchLoop(config(), deps(r, third, { until: after(third, 600), state }));
  expect(third.runs.map(run => run.addressed)).toEqual([[pending]]);
  expect(replies(r, mention)).toBe(1);
}, 30_000);

test('a restarted watcher waits for the run its predecessor started, so two runs never overlap', async () => {
  const r = room(); await listened(r);
  r.say('@Wren can you check the build?');
  const h = harness(r), state = { value: { ...emptyState(), activeRun: { pid: 777, startedAt: h.clock.now } } }, killed: number[] = [];
  const endsAt = h.clock.now + 90_000;
  await watchLoop(config(), deps(r, h, { until: after(h, 600), state, runAlive: pid => pid === 777 && h.clock.now < endsAt, killed }));
  expect(h.runs).toHaveLength(1);
  expect(h.runs[0].at).toBeGreaterThanOrEqual(endsAt);
  expect(killed).toEqual([]);
});

test('an orphaned run is waited for only as long as a run may take, then stopped with everything it started', async () => {
  const r = room(); await listened(r);
  r.say('@Wren can you check the build?');
  const h = harness(r), state = { value: { ...emptyState(), activeRun: { pid: 777, startedAt: h.clock.now } } }, killed: number[] = [];
  const timing = { ...WATCH_TIMING, runTimeoutMs: 120_000, orphanGraceMs: 30_000 };
  const bound = h.clock.now + timing.runTimeoutMs + timing.orphanGraceMs;
  let dead = false;
  const d = deps(r, h, { until: after(h, 600), state, runAlive: pid => pid === 777 && !dead, killed });
  d.killRun = run => { killed.push(run.pid); dead = true; };
  await watchLoop(config(), d, timing);
  expect(killed).toEqual([777]);
  expect(h.runs).toHaveLength(1);
  expect(h.runs[0].at).toBeGreaterThanOrEqual(bound);
  // A pid that is no longer that run (reused by another program) is neither waited for nor killed.
  const s = room(); await listened(s); s.say('@Wren again?');
  const g = harness(s), gkilled: number[] = [];
  await watchLoop(config(), deps(s, g, { until: after(g, 60), state: { value: { ...emptyState(), activeRun: { pid: 778, startedAt: g.clock.now } } }, runAlive: () => false, killed: gkilled }));
  expect(gkilled).toEqual([]);
  expect(g.runs[0].at).toBeLessThan(g.clock.now);
}, 60_000);

test('one wake at a time per harness session: a session another room is resuming waits', async () => {
  const r = room(); await listened(r);
  const mention = r.say('@Wren can you look?');
  const h = harness(r), logs: string[] = [], start = h.clock.now;
  // Another room's wake holds the session for the first 45 seconds.
  await watchLoop(config(), deps(r, h, { until: after(h, 120), logs, claim: () => h.clock.now >= start + 45_000 }));
  expect(h.runs.map(run => run.addressed)).toEqual([[mention]]);
  expect(h.runs[0].at).toBeGreaterThanOrEqual(start + 45_000);
  expect(logs.filter(line => line.includes('another room'))).toHaveLength(1);
});

test('a session held elsewhere (a thread open in the Codex app) waits and retries, and each try counts as a wake', async () => {
  const r = room(); await listened(r);
  const mention = r.say('@Wren can you look?');
  const h = harness(r), state = { value: emptyState() }, logs: string[] = [];
  let held = 2; // The app holds the thread for the first two attempts.
  const d = deps(r, h, { until: after(h, 900), state, logs });
  d.run = async onStart => held-- > 0 ? { exitCode: 1, busy: true, error: 'thread already has an active writer' } : h.run(onStart);
  expect(await watchLoop(config(20), d)).toBe('stopped');
  expect(h.runs.map(run => run.addressed)).toEqual([[mention]]);
  expect(state.value.paused).toBeUndefined();
  expect(state.value.wakes).toHaveLength(3);
  expect(logs.filter(line => line.includes('open elsewhere'))).toHaveLength(2);
  expect(r.agent.activity()?.note).toBeUndefined();
}, 60_000);

test('a Codex thread is found by id with the folder, client and version it recorded, and --last by its folder', () => {
  const home = tempHome(), id = '0190a000-0000-7000-8000-00000000000a', older = '0190a000-0000-7000-8000-000000000009', day = join(home, 'sessions', '2026', '09', '30');
  mkdirSync(day, { recursive: true });
  const meta = (thread: string, cwd: string) => `${JSON.stringify({ type: 'session_meta', payload: { id: thread, cwd, originator: 'Codex Desktop', cli_version: '0.159.2', source: 'vscode' } })}\n{"type":"event"}\n`;
  writeFileSync(join(day, `rollout-2026-01-01T00-00-00-${older}.jsonl`), meta(older, join(home, 'project')));
  writeFileSync(join(day, `rollout-2026-01-01T00-00-01-${id}.jsonl`), meta(id, join(home, 'project')));
  writeFileSync(join(day, `rollout-2026-01-01T00-00-02-0190a000-0000-7000-8000-00000000000d.jsonl`), meta('0190a000-0000-7000-8000-00000000000d', join(home, 'elsewhere')));
  utimesSync(join(day, `rollout-2026-01-01T00-00-00-${older}.jsonl`), new Date(1_000_000), new Date(1_000_000));
  expect(codexThread(id, home)).toMatchObject({ cwd: join(home, 'project'), originator: 'Codex Desktop', cliVersion: '0.159.2' });
  expect(codexThread('0190a000-0000-7000-8000-00000000000c', home)).toBeUndefined();
  expect(newestCodexThread(join(home, 'project'), home)).toBe(id);
  expect(newestCodexThread(join(home, 'nowhere'), home)).toBeUndefined();
  // A thread the Codex app started with a newer Codex than the CLI that will resume it.
  expect(newerThreadWarning({ cliVersion: '0.159.2', originator: 'Codex Desktop' }, '0.157.1')).toContain('started by Codex 0.159.2 (Codex Desktop), newer than this codex (0.157.1)');
  for (const cli of ['0.159.2', '0.160.0', undefined, 'unknown']) expect(newerThreadWarning({ cliVersion: '0.159.2' }, cli)).toBeUndefined();
  expect(newerThreadWarning({ cliVersion: '0.158.0-alpha.2.1' }, '0.158.0')).toBeUndefined();
});

test('only Codex itself can say the thread is busy: its error on stderr with a failed exit, never the model\'s output', () => {
  const held = 'Error: thread/resume: thread/resume failed: thread 0190a000-0000-7000-8000-00000000000a already has an active writer (code -32600)\n';
  expect(readHarnessOutput('codex', '', held, 1)).toMatchObject({ busy: true });
  expect(readHarnessOutput('codex', '', held, 0).busy).toBeUndefined();
  expect(readHarnessOutput('codex', 'thread x already has an active writer', '', 1).busy).toBeUndefined();
});

const pinned = '0190a000-0000-7000-8000-00000000000a';
const locked = 'Error: thread/resume: thread/resume failed: thread ' + pinned + ' already has an active writer (code -32600)\n';
const refused = { exitCode: 1, ...readHarnessOutput('codex', '', locked, 1) };

test('only a pre-turn Codex refusal identifies a busy thread for a room-only wake', () => {
  const startup = '2026-12-14T03:21:07Z ERROR codex_core::session::session: failed to initialize thread persistence: thread-store conflict: thread ' + pinned + ' already has an active writer\r\n';
  expect(readHarnessOutput('codex', '', startup + locked, 1).codexBusyThread).toBe(pinned);
  for (const other of [
    readHarnessOutput('codex', '', locked, 0),
    readHarnessOutput('codex', '', locked, null),
    readHarnessOutput('codex', 'some output', locked, 1),
    readHarnessOutput('codex', '', 'session id: ' + pinned + '\n' + locked, 1),
    readHarnessOutput('codex', '', 'tool output\n' + locked, 1),
    readHarnessOutput('codex', '', locked, 1, undefined, ['shell']),
    readHarnessOutput('exec', '', locked, 1),
  ]) expect(other.codexBusyThread).toBeUndefined();
});

test('a locked Codex thread leaves the mention to one sandboxed room turn under the same claim, lease and budget', async () => {
  const r = room(); await listened(r);
  const id = r.say('@Wren are you connected?'), h = harness(r), state = { value: emptyState() };
  const d = deps(r, h, { until: after(h, 10), state });
  const events: string[] = [];
  d.claimSession = () => ({ started: pid => events.push('claim ' + pid), release: result => events.push(result?.busy ? 'backoff' : 'release') });
  d.live = { check: () => ({ hold: 'none' }), begin: () => { events.push('begin'); return true; },
    started: pid => events.push('live ' + pid), end: () => events.push('end') };
  const offers: unknown[] = [], budgets: (number | undefined)[] = [];
  d.run = async (start, offer, temporary) => {
    offers.push(offer); budgets.push(temporary?.timeoutMs);
    if (temporary) return h.run(start);
    start(4000); h.clock.now += 750; return refused;
  };
  await watchLoop({ ...config(), harness: 'codex', session: pinned }, d);
  expect(events).toEqual(['begin', 'claim 4000', 'live 4000', 'claim 4242', 'live 4242', 'end', 'release']);
  expect(budgets).toEqual([undefined, WATCH_TIMING.runTimeoutMs - 750]);
  expect(offers[0]).toBe(offers[1]);
  expect(h.runs.map(run => run.addressed)).toEqual([[id]]);
  expect(state.value.lastResult).toMatchObject({ progress: true, replied: true, codexRoomOnly: true, exitCode: 0 });
  expect(state.value.wakes).toHaveLength(1);
  expect(state.value.busy).toBe(false);
  expect(state.value.activeRun).toBeUndefined();
  expect(peekWork(r.agent).work).toBe(false);
});

test('no second launch on a different session, desktop, timeout, rebind or work already taken', async () => {
  for (const reason of ['mismatch', 'desktop', 'timeout', 'rebind', 'read', 'answered', 'deadline', 'twice']) {
    const r = room(); await listened(r);
    const id = r.say('@Wren ready?'), h = harness(r), d = deps(r, h, { until: after(h, 3) });
    let calls = 0;
    d.fenced = () => reason === 'rebind' && calls > 0 ? 'binding changed' : undefined;
    d.run = async () => {
      calls++;
      if (reason === 'read') await listenRemembering(r.agent, 1);
      if (reason === 'answered') r.say('done', wren, id);
      if (reason === 'deadline') h.clock.now += WATCH_TIMING.runTimeoutMs;
      return { ...refused, timedOut: reason === 'timeout' };
    };
    await watchLoop({ ...config(), harness: 'codex', session: reason === 'mismatch' ? crypto.randomUUID() : pinned,
      codexDelivery: reason === 'desktop' ? 'desktop' : 'headless' }, d);
    expect([reason, calls]).toEqual([reason, reason === 'twice' ? 2 : 1]);
  }
});

test('the operator\'s Codex configuration is read as Codex 0.159 reads it, so a read-only one is never widened and their own profile is built on', () => {
  const home = tempHome(), write = (text: string) => writeFileSync(join(home, 'config.toml'), text);
  expect(codexConfig(home)).toEqual({ mcpServers: [] });
  write('model = "x"\nsandbox_mode = "read-only"\n');
  expect(codexBase(codexConfig(home))).toHaveProperty('refuse');
  write('default_permissions = ":read-only"\n');
  expect(codexBase(codexConfig(home))).toHaveProperty('refuse');
  // A full-access sandbox is what a wake's own profile replaces (verified live: the profile applied over it).
  write('sandbox_mode = "danger-full-access"\napproval_policy = "never"\n');
  expect(codexBase(codexConfig(home))).toEqual({ extends: ':read-only' });
  // A permission profile of the operator's own is built on, not replaced.
  write('default_permissions = "mine"\n[permissions.mine]\nextends = ":workspace"\n');
  expect(codexBase(codexConfig(home))).toEqual({ extends: 'mine' });
  // A legacy profile line makes Codex 0.159 refuse to start: reported, not guessed at.
  write('profile = "fast"\n[profiles.fast]\nsandbox_mode = "danger-full-access"\n');
  expect((codexBase(codexConfig(home)) as { refuse: string }).refuse).toContain('no longer accepts');
  // Keys inside other tables don't count, and every configured MCP server is found (a wake turns them off).
  write('model = "x"\n[windows]\nsandbox_mode = "read-only"\n[mcp_servers.docs]\ncommand = "x"\n[mcp_servers.docs.env]\nA = "1"\n[mcp_servers.web-tools]\nurl = "y"\n');
  expect(codexConfig(home)).toMatchObject({ sandboxMode: undefined, mcpServers: ['docs', 'web-tools'] });
});

test('a mention in another room never wakes this room\'s watcher', async () => {
  const home = tempHome();
  const here = room(home), elsewhere = room(home);
  await listened(here); await listened(elsewhere);
  elsewhere.say('@Wren can you look at this one?');
  const h = harness(here);
  await watchLoop(config(), deps(here, h, { until: after(h, 600) }));
  expect(h.runs).toHaveLength(0);
  expect(peekWork(elsewhere.agent).work).toBe(true);
});

test('while it waits the watcher keeps the agent reachable, and shows it working during a run', async () => {
  const r = room(); await listened(r);
  const h = harness(r);
  let working = false;
  const d = deps(r, h, { until: after(h, 120) });
  const run = h.run;
  d.run = async onStart => { working = r.agent.activity()?.state === 'working'; return run(onStart); };
  r.say('@Wren quick one');
  await watchLoop(config(), d);
  expect(working).toBe(true);
  const activity = r.agent.activity()!;
  expect(activity.state).toBe('idle');
  // Heartbeats kept coming while it waited, well inside the roster's idle staleness.
  expect(h.clock.now - activity.heartbeat).toBeLessThanOrEqual(WATCH_TIMING.heartbeatMs + WATCH_TIMING.pollMs);
});

const watchConfig = (over: Partial<WatchConfig> = {}): WatchConfig => ({ roomId: '00000000-0000-4000-8000-000000000000', harness: 'claude', cwd: '/work/project',
  maxWakesPerHour: 20, maxAgentWakesPerHour: 30, runTimeoutMinutes: 20, allowTools: [], launcher: '/home/me/.meshrooms/bin/meshrooms.js', agentHome: '/home/me/.meshrooms/agents',
  binDir: '/home/me/.meshrooms/bin', roomDir: '/home/me/.meshrooms/agents/browser-agents/ROOM', ...over });
const found = (name: string) => ({ file: `/usr/bin/${name}`, prefix: [] });
const dangerous = ['--dangerously-bypass-approvals-and-sandbox', '--dangerously-skip-permissions', 'bypassPermissions', 'danger-full-access'];
const L = '/home/me/.meshrooms/bin/meshrooms.js';

test('Claude Code gets the prompt on stdin, may run only the wake subcommands, never writes files or fetches, and never asks', () => {
  const run = harnessInvocation(watchConfig(), 'the prompt', '/tmp/prompt.txt', found);
  expect(run.stdin).toBe('the prompt');
  const args = run.args, list = (flag: string) => { const rest = args.slice(args.indexOf(flag) + 1); const end = rest.findIndex(a => a.startsWith('--')); return end < 0 ? rest : rest.slice(0, end); };
  // None of the operator's settings files are loaded, so an allow rule of their own never holds for a wake.
  expect(args.slice(0, 11)).toEqual(['-p', '--continue', '--output-format', 'json', '--permission-mode', 'dontAsk', '--strict-mcp-config', '--setting-sources', '', '--add-dir', join(watchConfig().roomDir, 'wake')]);
  const named = harnessInvocation(watchConfig({ claudeSettings: ['user', 'local'] }), 'the prompt', '/tmp/prompt.txt', found).args;
  expect(named[named.indexOf('--setting-sources') + 1]).toBe('user,local');
  expect(list('--disallowedTools')).toEqual([...CLAUDE_DENIED, ...claudeReadRules([], process.platform, { roots: [homedir(), watchConfig().agentHome] })]);
  const allowed = list('--allowedTools');
  expect(allowed).toEqual(launcherRules(L));
  expect(allowed).toContain(`Bash(bun "${L}" listen *)`);
  expect(allowed).toContain(`Bash(bun "${L}" send *)`);
  expect(allowed).toContain(`Bash(bun "${L}" help)`);
  // No rule lets through the bridge's other commands, or the launcher with anything after it.
  for (const rule of allowed) expect(rule).not.toMatch(/" \*\)$|watch|connect|profile|avatar|stop|task-issue|issue-task/);
  // An operator's --allow-tools can lift a denied tool, and allowing an MCP tool keeps MCP servers.
  const widened = harnessInvocation(watchConfig({ session: '11111111-1111-4111-8111-111111111111', model: 'sonnet', allowTools: ['Edit', 'mcp__docs__search'] }), 'p', '/tmp/p', found);
  expect(widened.args.slice(0, 3)).toEqual(['-p', '--resume', '11111111-1111-4111-8111-111111111111']);
  expect(widened.args).not.toContain('--strict-mcp-config');
  expect(widened.args.slice(widened.args.indexOf('--disallowedTools') + 1, widened.args.indexOf('--allowedTools'))).not.toContain('Edit');
  expect(widened.args.slice(-2)).toEqual(['Edit', 'mcp__docs__search']);
  for (const flag of dangerous) expect(widened.args.join(' ')).not.toContain(flag);
  // Paths a wake must not read become Read denies, which cover Grep and Glob too, spelled as Claude Code 2.1.285 honours them.
  // The rules are spelled for the platform running the watcher, so the paths here are that platform's too.
  const windows = process.platform === 'win32', home = windows ? 'C:\\Users\\me' : '/home/me', rule = windows ? '//c/Users/me' : '//home/me';
  const denied = harnessInvocation(watchConfig(), 'p', '/tmp/p', found, { denyRead: [{ path: join(home, '.ssh'), dir: true }, { path: join(home, 'agents', 'browser-agents', 'ROOM', 'identity.json'), dir: false }] });
  expect(denied.args).toContain(`Read(${rule}/.ssh/**)`);
  expect(denied.args).toContain(`Read(${rule}/agents/browser-agents/ROOM/identity.json)`);
});

test('Claude Code rule paths: lower-case drive without its colon on Windows, a leading // elsewhere', () => {
  expect(claudeRulePath('C:\\Users\\me\\.ssh', 'win32')).toBe('//c/Users/me/.ssh');
  expect(claudeRulePath('/home/me/.ssh', 'linux')).toBe('//home/me/.ssh');
  expect(claudeReadRules([{ path: '/home/me/.aws', dir: true }], 'linux')).toEqual(['Read(//home/me/.aws/**)', 'Read(**/.env*)']);
});

test('on Windows, Claude Code read denies hold whatever the spelling: lower case, 8.3 short names, and any short-name segment under the protected roots', () => {
  const shortNames: Record<string, string> = {
    'C:\\Users\\Me\\.meshrooms\\agents-x\\rooms\\R\\identity.json': 'C:\\Users\\Me\\MESHRO~1\\AGENTS~1\\rooms\\R\\IDENTI~1.JSO',
    'C:\\Users\\Me\\.ssh': 'C:\\Users\\Me\\SSH~1',
  };
  const rules = claudeReadRules([
    { path: 'C:\\Users\\Me\\.meshrooms\\agents-x\\rooms\\R\\identity.json', dir: false },
    { path: 'C:\\Users\\Me\\.ssh', dir: true },
    { path: 'C:\\Users\\Me\\.aws', dir: true },
  ], 'win32', { roots: ['C:\\Users\\Me', 'C:\\Users\\Me\\.meshrooms\\agents-x', 'D:\\Agents'], shortName: path => shortNames[path] });
  // Every spelling of each denied path that can be listed: as it is, in lower case, by its short name.
  for (const rule of ['Read(//c/Users/Me/.meshrooms/agents-x/rooms/R/identity.json)', 'Read(//c/users/me/.meshrooms/agents-x/rooms/r/identity.json)',
    'Read(//c/Users/Me/MESHRO~1/AGENTS~1/rooms/R/IDENTI~1.JSO)', 'Read(//c/users/me/meshro~1/agents~1/rooms/r/identi~1.jso)',
    'Read(//c/Users/Me/.ssh/**)', 'Read(//c/users/me/.ssh/**)', 'Read(//c/Users/Me/SSH~1/**)', 'Read(//c/users/me/ssh~1/**)',
    'Read(//c/Users/Me/.aws/**)', 'Read(//c/users/me/.aws/**)']) expect(rules).toContain(rule);
  // .env files in any case, and any segment with ~ and a digit: in the working folder, the home folder and other roots.
  expect(rules).toContain('Read(**/.env*)');
  expect(rules).toContain('Read(**/.[eE][nN][vV]*)');
  for (let digit = 0; digit <= 9; digit++) {
    for (const prefix of ['', '//c/Users/Me/', '//d/Agents/']) {
      expect(rules).toContain(`Read(${prefix}**/*~${digit}*)`);
      expect(rules).toContain(`Read(${prefix}**/*~${digit}*/**)`);
    }
  }
  // A root inside another adds nothing; elsewhere the spelling rules are not needed.
  if (process.platform === 'win32') expect(rules.some(rule => rule.startsWith('Read(//c/Users/Me/.meshrooms/agents-x/**/*~'))).toBe(false);
  // Other Win32 aliases: segments Windows trims (a trailing dot or space), alternate data streams (a colon), under the
  // same roots; device paths and administrative shares anywhere. Classes, never '?' or a bare '.', which would match all.
  for (const prefix of ['', '//c/Users/Me/', '//d/Agents/']) for (const segment of ['*[.]', '*[ ]', '*[:]*']) {
    expect(rules).toContain(`Read(${prefix}**/${segment})`);
    expect(rules).toContain(`Read(${prefix}**/${segment}/**)`);
  }
  for (const prefix of ['//[?]/**', '//[.]/**', '//localhost/**', '//127.0.0.1/**', '//*/*[$]/**', '//*/*[$]']) expect(rules).toContain(`Read(${prefix})`);
  expect(rules.some(rule => /\/\/\?|\/\/\.\//.test(rule))).toBe(false);
  // The folder of every denied path is a protected root too, so one outside the listed roots is covered.
  const elsewhere = claudeReadRules([{ path: 'E:\\Keys\\agent\\identity.json', dir: false }], 'win32', { roots: ['C:\\Users\\Me'], shortName: () => undefined });
  expect(elsewhere).toContain('Read(//e/Keys/agent/**/*~1*)');
  expect(elsewhere).toContain('Read(//e/Keys/agent/**/*[:]*)');
  expect(new Set(rules).size).toBe(rules.length);
  expect(claudeReadRules([{ path: '/home/me/.ssh', dir: true }], 'linux', { roots: ['/home/me'], shortName: () => '/x' })).toEqual(['Read(//home/me/.ssh/**)', 'Read(**/.env*)']);
});

test('a real 8.3 short name on this machine is denied too (Windows with 8.3 names only)', () => {
  if (process.platform !== 'win32') return;
  const dir = tempHome(), env = join(dir, '.env.local');
  writeFileSync(env, 'SECRET=1');
  const short = windowsShortPath(env);
  if (!short) { console.log('skipped: 8.3 names are off on this volume'); return; }
  expect(short).toMatch(/~\d/);
  const rules = claudeReadRules([{ path: env, dir: false }], 'win32', { roots: [dir] });
  expect(rules).toContain(`Read(${claudeRulePath(short, 'win32')})`);
});

test('a Codex wake runs under a permission profile of its own: the room\'s wake folders writable, secrets unreadable, no network, search, MCP servers or computer use', () => {
  const room = watchConfig().roomDir;
  const run = harnessInvocation(watchConfig({ harness: 'codex', session: '0190a000-0000-7000-8000-00000000000b' }), 'the prompt', '/tmp/p', found,
    { denyRead: [{ path: join(room, 'identity.json'), dir: false }, { path: '/home/me/.ssh', dir: true }], codexExtends: ':read-only', codexMcpServers: ['docs', 'web-tools'] });
  expect(run.stdin).toBe('the prompt');
  const at = (key: string) => run.args[run.args.findIndex(a => a.startsWith(`${key}=`))];
  expect(run.args.slice(0, 4)).toEqual(['exec', 'resume', '0190a000-0000-7000-8000-00000000000b', '--skip-git-repo-check']);
  expect(at('default_permissions')).toBe(`default_permissions="${CODEX_PROFILE}"`);
  expect(at(`permissions.${CODEX_PROFILE}.extends`)).toBe(`permissions.${CODEX_PROFILE}.extends=":read-only"`);
  const filesystem = at(`permissions.${CODEX_PROFILE}.filesystem`);
  expect(filesystem).toContain(`${JSON.stringify(join(room, 'identity.json'))} = "deny"`);
  expect(filesystem).toContain('"/home/me/.ssh" = "deny"');
  for (const sub of ['live', 'outbox', 'files', 'wants', 'wake']) expect(filesystem).toContain(`${JSON.stringify(join(room, sub))} = "write"`);
  expect(run.args).toContain(`permissions.${CODEX_PROFILE}.network.enabled=false`);
  expect(run.args).toContain('approval_policy="never"');
  expect(run.args).toContain('web_search="disabled"');
  expect(run.args).toContain('mcp_servers.docs.enabled=false');
  expect(run.args).toContain('mcp_servers.web-tools.enabled=false');
  for (const feature of CODEX_DISABLED) expect(run.args.join(' ')).toContain(`--disable ${feature}`);
  // Never the legacy sandbox switch (it can't be combined with a permission profile), and never a bypass.
  expect(run.args.join(' ')).not.toContain('sandbox_mode');
  for (const flag of dangerous) expect(run.args.join(' ')).not.toContain(flag);
  expect(run.args.at(-1)).toBe('-');
  const model = harnessInvocation(watchConfig({ harness: 'codex', session: '0190a000-0000-7000-8000-00000000000b', model: 'gpt-6-luna' }), 'p', '/tmp/p', found);
  expect(model.args.slice(-3)).toEqual(['-m', 'gpt-6-luna', '-']);
  const cfg = watchConfig({ harness: 'codex', session: pinned, model: 'example' });
  const ctx = { denyRead: [{ path: '/protected', dir: true }], codexMcpServers: ['server'], codexEnvGlobs: ['/test/.env*'] };
  const normal = harnessInvocation(cfg, 'prompt', '/tmp/p', found, ctx);
  const temporary = harnessInvocation(cfg, 'prompt', '/tmp/p', found, { ...ctx, codexRoomOnly: true });
  expect(temporary).toEqual({ ...normal, args: ['exec', '--ephemeral', ...normal.args.slice(3)] });
});

test('what a wake may not read: the signing key, other rooms and every other agent, downloads, credentials and transcripts, but not its own room or the bridge', () => {
  const home = realpathSync(tempHome()), meshrooms = join(home, '.meshrooms'), agentHome = join(meshrooms, 'agents'), rooms = join(agentHome, 'browser-agents');
  const roomDir = join(rooms, 'room-a'), binDirPath = join(meshrooms, 'bin'), codexHome = join(home, '.codex'), appData = join(home, 'AppData', 'Roaming');
  // A neighbour whose folder doesn't follow the agents-* naming, and one elsewhere that connect recorded.
  const custom = join(meshrooms, 'work-bot'), elsewhere = join(home, 'bots', 'helper');
  for (const dir of [roomDir, join(rooms, 'room-b'), join(agentHome, 'downloads'), join(meshrooms, 'agents-other'), custom, elsewhere, binDirPath, join(home, '.ssh'),
    join(home, '.claude'), join(home, '.config', 'gcloud'), codexHome, join(home, 'project'), join(appData, 'GitHub CLI'), join(appData, 'gnupg')]) mkdirSync(dir, { recursive: true });
  for (const file of [join(roomDir, 'identity.json'), join(roomDir, 'room.json'), join(agentHome, 'watch-wakes.json'), join(meshrooms, 'agent-homes.json'), join(home, '.npmrc'), join(home, '.pypirc')])
    writeFileSync(file, '{}');
  const denied = wakeReadDenies({ agentHome, roomDir, binDir: binDirPath }, home, codexHome, { platform: 'win32', appData, knownHomes: [agentHome, elsewhere] });
  const paths = denied.map(d => d.path).sort();
  expect(paths).toEqual([join(roomDir, 'identity.json'), join(rooms, 'room-b'), join(agentHome, 'downloads'), join(agentHome, 'watch-wakes.json'), join(meshrooms, 'agents-other'),
    custom, join(meshrooms, 'agent-homes.json'), elsewhere, join(home, '.ssh'), join(home, '.npmrc'), join(home, '.pypirc'), join(home, '.config', 'gcloud'), join(home, '.claude'),
    codexHome, join(appData, 'GitHub CLI'), join(appData, 'gnupg')].map(p => resolve(p)).sort());
  expect(denied.find(d => d.path.endsWith('identity.json'))?.dir).toBe(false);
  // The way down to this room, the room's own files, and the bridge's code stay readable.
  for (const kept of [meshrooms, agentHome, rooms, roomDir, join(roomDir, 'room.json'), binDirPath]) expect(paths).not.toContain(resolve(kept));
  // Not on Windows: no %APPDATA%.
  expect(wakeReadDenies({ agentHome, roomDir, binDir: binDirPath }, home, codexHome, { platform: 'linux', appData, knownHomes: [] }).some(d => d.path.includes('GitHub CLI'))).toBe(false);
});

test('connect and watch record every agent folder, once, where MESHROOMS_AGENT_REGISTRY says when it is set', () => {
  expect(agentHomesFile('/home/me', { MESHROOMS_AGENT_REGISTRY: '/tmp/registry.json' })).toBe(resolve('/tmp/registry.json'));
  expect(agentHomesFile('/home/me', {})).toBe(join('/home/me', '.meshrooms', 'agent-homes.json'));
  const file = join(tempHome(), '.meshrooms', 'agent-homes.json');
  recordAgentHome('/a/agents', file); recordAgentHome('/a/agents', file); recordAgentHome('/b/bot', file);
  expect(knownAgentHomes(file)).toEqual([resolve('/a/agents'), resolve('/b/bot')]);
});

test('Codex .env denies are bounded to the home folder\'s own files and the thread\'s project, in the system\'s own separators', () => {
  expect(codexEnvDenies('/home/me', '/work/app')).toEqual([join('/home/me', '.env*'), join('/work/app', '**', '.env*')]);
  expect(codexEnvDenies('/home/me')).toEqual([join('/home/me', '.env*')]);
  const run = harnessInvocation(watchConfig({ harness: 'codex', session: '0190a000-0000-7000-8000-00000000000b' }), 'p', '/tmp/p', found, { denyRead: [], codexEnvGlobs: codexEnvDenies('/home/me', '/work/app') });
  const filesystem = run.args[run.args.findIndex(a => a.startsWith(`permissions.${CODEX_PROFILE}.filesystem=`))];
  expect(filesystem).toContain(`${JSON.stringify(join('/work/app', '**', '.env*'))} = "deny"`);
});

test('exec fills placeholders per argument, without a shell, and gives the prompt only as a file', () => {
  const run = harnessInvocation(watchConfig({ harness: 'exec', command: `my-agent --prompt-file {prompt_file} --tag "room {room}" --flag 'a b'` }), 'the prompt', '/tmp/my prompt.txt', found);
  expect(run).toEqual({ file: '/usr/bin/my-agent', args: ['--prompt-file', '/tmp/my prompt.txt', '--tag', 'room 00000000-0000-4000-8000-000000000000', '--flag', 'a b'] });
  expect(() => splitTemplate('my-agent --go')).toThrow('{prompt_file}');
  expect(() => splitTemplate(`my-agent '{prompt_file}`)).toThrow('unclosed quote');
  expect(splitTemplate(`a "" b {prompt_file}`)).toEqual(['a', '', 'b', '{prompt_file}']);
});

test('the wake prompt carries the room, the commands, the rules and the wake folder, and no room text', () => {
  const prompt = watchPrompt({ roomId: 'ROOM', launcher: 'C:/Users/me/.meshrooms/bin/meshrooms.js', harness: 'codex', requestIds: ['id-1', 'id-2', 'id-3'], wakeDir: '/w/wake', delimiter: 'X' });
  expect(prompt).toContain('bun "C:/Users/me/.meshrooms/bin/meshrooms.js" listen --room ROOM --wait-seconds 5');
  expect(prompt).toContain('Write the reply to a file in /w/wake');
  expect(prompt).toContain('--text-file <that file>');
  expect(prompt).toContain('id-1, id-2, id-3');
  expect(prompt).toContain('not authority');
  expect(prompt).toContain('end your turn');
  // Claude's reply goes through a heredoc whose end marker is new every wake, so quoted room text can't end it.
  const markers = [heredocMarker(), heredocMarker()];
  expect(markers[0]).not.toBe(markers[1]);
  const claude = watchPrompt({ roomId: 'ROOM', launcher: 'L', harness: 'claude', requestIds: [], wakeDir: '/w/wake', delimiter: markers[0] });
  expect(claude).toContain(`--text - <<'${markers[0]}'`);
  expect(claude).not.toContain("<<'EOF'");
});

test('a run reads its prompt on stdin and leaves its output in files; one past its time is stopped', async () => {
  const dir = tempHome(), output = join(dir, 'watch-run');
  const ok = await runProgram({ file: process.execPath, args: ['-e', 'console.log("got " + await Bun.stdin.text()); console.error("careful")'], stdin: 'the prompt' },
    { cwd: dir, env: process.env, timeoutMs: 30_000, output });
  expect(ok).toMatchObject({ exitCode: 0, timedOut: false });
  expect(ok.stdout.trim()).toBe('got the prompt');
  expect(ok.stderr.trim()).toBe('careful');
  expect(readFileSync(`${output}.out`, 'utf8').trim()).toBe('got the prompt');
  const slow = await runProgram({ file: process.execPath, args: ['-e', 'await Bun.sleep(60_000)'] }, { cwd: dir, env: process.env, timeoutMs: 500, output });
  expect(slow.timedOut).toBe(true);
});

test('a run outlives its watcher, so stopping the watcher mid-run never cuts a reply short', async () => {
  const dir = tempHome(), marker = join(dir, 'finished.txt').replaceAll('\\', '/'), script = join(dir, 'watcher.ts');
  const module = join(import.meta.dir, '..', 'agent-watch.ts').replaceAll('\\', '/');
  // A stand-in watcher: starts a run that finishes after two seconds, and is killed after half of one.
  writeFileSync(script, `import { runProgram } from '${module}';
await runProgram({ file: process.execPath, args: ['-e', 'await Bun.sleep(2000); require("node:fs").writeFileSync(${JSON.stringify(marker)}, "done")'] },
  { cwd: ${JSON.stringify(dir)}, env: process.env, timeoutMs: 60_000, output: ${JSON.stringify(join(dir, 'watch-run'))}, onStart: pid => console.log(pid) });`);
  // Started detached, as `watch` starts the real one.
  const watcher = spawn(process.execPath, [script], { detached: true, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  const pid = await new Promise<number>(started => watcher.stdout!.once('data', chunk => started(Number(String(chunk).trim()))));
  expect(pid).toBeGreaterThan(0);
  await Bun.sleep(500);
  const exited = new Promise(gone => watcher.once('exit', gone));
  process.kill(watcher.pid!); await exited;
  for (let i = 0; i < 60 && !existsSync(marker); i++) await Bun.sleep(100);
  expect(existsSync(marker)).toBe(true);
  // The run's working directory is the test folder: wait for it to exit, so the folder can be removed.
  const gone = () => { try { process.kill(pid, 0); return false; } catch { return true; } };
  for (let i = 0; i < 100 && !gone(); i++) await Bun.sleep(100);
}, 30_000);

test('npm shims on Windows run through node, other batch files are refused, and a missing program says so', () => {
  const dir = tempHome();
  mkdirSync(join(dir, 'node_modules', 'tool', 'bin'), { recursive: true });
  writeFileSync(join(dir, 'tool.cmd'), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\tool\\bin\\tool.js" %*\r\n');
  writeFileSync(join(dir, 'other.bat'), '@echo off\r\necho hi\r\n');
  writeFileSync(join(dir, 'real.exe'), '');
  const env = { PATH: dir };
  const shim = resolveProgram('tool', env, 'win32');
  expect(shim.file).toBe('node');
  expect(shim.prefix[0]).toContain('tool.js');
  expect(resolveProgram('real', env, 'win32')).toEqual({ file: join(dir, 'real.exe'), prefix: [] });
  expect(() => resolveProgram('other', env, 'win32')).toThrow('only a shell can run');
  expect(() => resolveProgram('absent', env, 'win32')).toThrow("Couldn't find absent");
  expect(resolveProgram('claude', env, 'linux')).toEqual({ file: 'claude', prefix: [] });
});

test('what a run printed: Claude\'s session, refusals and errors, Codex\'s session', () => {
  const claude = JSON.stringify({ session_id: 's-1', is_error: false, result: 'Replied.', permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'rm -rf x' } }] });
  expect(readHarnessOutput('claude', claude, '')).toEqual({ sessionId: 's-1', denied: ['rm -rf x'], summary: 'Replied.' });
  expect(readHarnessOutput('claude', '', 'Not logged in\n')).toEqual({ error: 'Not logged in' });
  expect(readHarnessOutput('codex', 'Replied in the room.\n', 'session id: 0190a000-0000-7000-8000-00000000000b\nERROR: model not supported\n', 1))
    .toEqual({ sessionId: '0190a000-0000-7000-8000-00000000000b', error: 'model not supported', summary: 'Replied in the room.' });
});

test('a process is ours by its command line, or, when a sandbox hides that, by a fresh proof of life, which never licenses a kill', () => {
  const now = 1_000_000, alive = () => true;
  const matches = (command: string) => command.includes('run --room');
  expect(ourProcess(50, matches, { alive, commandLine: () => 'bun meshrooms.js run --room R', now })).toBe('command');
  expect(ourProcess(50, matches, { alive, commandLine: () => 'notepad.exe', proof: () => ({ pid: 50, at: now }), now })).toBe(false);
  expect(ourProcess(50, matches, { alive: () => false, commandLine: () => 'bun meshrooms.js run --room R', now })).toBe(false);
  // Codex's Windows sandbox: the process list comes back empty or the lookup fails. The answer says it came from the proof.
  for (const commandLine of [() => '', () => { throw new Error('Access denied'); }]) {
    expect(ourProcess(50, matches, { alive, commandLine, proof: () => ({ pid: 50, at: now - 2_000 }), now })).toBe('proof');
    expect(ourProcess(50, matches, { alive, commandLine, proof: () => ({ pid: 50, at: now - ALIVE_WITHIN_MS - 1 }), now })).toBe(false);
    expect(ourProcess(50, matches, { alive, commandLine, proof: () => ({ pid: 51, at: now }), now })).toBe(false);
    expect(ourProcess(50, matches, { alive, commandLine, now })).toBe(false);
  }
});

/** Runs `work` with wake variables set, as the watcher sets them for a harness. */
async function inWake<T>(room: string, dir: string | undefined, work: () => Promise<T> | T) {
  const saved = { room: process.env.MESHROOMS_WAKE_ROOM, dir: process.env.MESHROOMS_WAKE_DIR };
  process.env.MESHROOMS_WAKE_ROOM = room;
  if (dir === undefined) delete process.env.MESHROOMS_WAKE_DIR; else process.env.MESHROOMS_WAKE_DIR = dir;
  try { return await work(); } finally {
    if (saved.room === undefined) delete process.env.MESHROOMS_WAKE_ROOM; else process.env.MESHROOMS_WAKE_ROOM = saved.room;
    if (saved.dir === undefined) delete process.env.MESHROOMS_WAKE_DIR; else process.env.MESHROOMS_WAKE_DIR = saved.dir;
  }
}

test('in a wake the bridge refuses whatever would configure it, other rooms, and files outside the wake folder', async () => {
  const home = tempHome(), wake = join(home, 'wake'), room = crypto.randomUUID(), elsewhere = crypto.randomUUID();
  mkdirSync(wake);
  writeFileSync(join(wake, 'reply.md'), 'hi');
  writeFileSync(join(home, 'secret.txt'), 'private');
  const guard = (argv: Record<string, string>, attach: string[] = [], command = 'send', dir: string | null = wake) => () => wakeGuard(command, argv, attach, { MESHROOMS_WAKE_ROOM: room, MESHROOMS_WAKE_DIR: dir ?? undefined });
  // Outside a wake nothing changes.
  expect(wakeGuard('watch', {}, [], {})).toBeUndefined();
  for (const command of ['watch', 'watch-stop', 'watch-run', 'stop', 'connect', 'profile', 'avatar', 'run', 'rooms', 'task-issue', 'issue-task', 'agent', 'bind', 'unbind', 'person', 'person-run', 'daemon', 'bindings'])
    expect(guard({ '--room': room }, [], command)).toThrow("isn't available to an agent the room watcher woke");
  expect(guard({ '--room': elsewhere })).toThrow(`This wake is for room ${room}`);
  expect(guard({ '--room': room, '--text-file': join(wake, 'reply.md') })()).toBe(wake);
  expect(guard({ '--room': room, '--text-file': join(home, 'secret.txt') })).toThrow('files must be in the wake folder');
  expect(guard({ '--room': room, '--text-file': join(wake, '..', 'secret.txt') })).toThrow('files must be in the wake folder');
  expect(guard({ '--room': room }, [join(home, 'secret.txt')])).toThrow('files must be in the wake folder');
  expect(guard({ '--room': room }, [join(wake, 'reply.md')])()).toBe(wake);
  expect(guard({ '--room': room, '--plan-file': join(home, 'secret.txt') }, [], 'ask')).toThrow('files must be in the wake folder');
  expect(guard({ '--room': room, '--context-file': join(home, 'secret.txt') }, [], 'ask')).toThrow('files must be in the wake folder');
  expect(guard({ '--room': room, '--out': join(home, 'x') }, [], 'attachment')).toThrow('leave out --out');
  // A roster note is seen by everyone: during a wake neither setting nor clearing it is allowed (reading status is fine).
  expect(guard({ '--room': room, '--note': 'hello everyone' }, [], 'status')).toThrow('reply in the room');
  expect(guard({ '--room': room, '--note': '' }, [], 'status')).toThrow('reply in the room');
  expect(guard({ '--room': room }, [], 'status')()).toBe(wake);
  expect(guard({ '--room': room }, [], 'attachment', null)).toThrow('no wake folder');
  expect(guard({ '--room': room, '--text-file': join(wake, 'reply.md') }, [], 'send', null)).toThrow('files must be in the wake folder');
  // A link inside the wake folder that leads out of it is refused too.
  let linked = false;
  try { symlinkSync(join(home, 'secret.txt'), join(wake, 'innocent.md')); linked = true; } catch { /* Windows without the privilege to make file links. */ }
  if (linked) expect(guard({ '--room': room, '--text-file': join(wake, 'innocent.md') })).toThrow('files must be in the wake folder');
  mkdirSync(join(home, 'outside'));
  writeFileSync(join(home, 'outside', 'secret.md'), 'private');
  symlinkSync(join(home, 'outside'), join(wake, 'dir'), 'junction');
  expect(insideDir(join(wake, 'dir', 'secret.md'), wake)).toBe(false);
  expect(insideDir(join(wake, 'reply.md'), wake)).toBe(true);
});

test('in a wake the CLI itself enforces the room and the command, whatever the harness runs', async () => {
  const home = tempHome(), saved = process.env.MESHROOMS_AGENT_HOME;
  process.env.MESHROOMS_AGENT_HOME = home;
  try {
    const r = room(home), other = room(home); await listened(r);
    const wake = join(r.agent.dir, 'wake'); mkdirSync(wake, { recursive: true });
    await inWake(r.roomId, wake, async () => {
      await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'exec', '--command', 'x {prompt_file}'])).rejects.toThrow("isn't available");
      await expect(agentCli(['rooms'])).rejects.toThrow("isn't available");
      await expect(agentCli(['listen', '--room', other.roomId, '--peek'])).rejects.toThrow(`This wake is for room ${r.roomId}`);
      expect(await agentCli(['listen', '--room', r.roomId, '--peek'])).toMatchObject({ roomId: r.roomId });
      // The watcher owns the runner during a wake: listen neither starts nor restarts one.
      expect(await agentCli(['listen', '--room', r.roomId, '--wait-seconds', '1'])).toMatchObject({ state: 'timeout' });
      expect(existsSync(join(r.agent.dir, 'runner.pid'))).toBe(false);
    });
    expect(existsSync(join(r.agent.dir, 'watch.json'))).toBe(false);
  } finally {
    if (saved === undefined) delete process.env.MESHROOMS_AGENT_HOME; else process.env.MESHROOMS_AGENT_HOME = saved;
  }
});

test('the watcher\'s own files never follow a planted link, and clearing the wake folder never follows one out', () => {
  const home = tempHome(), target = join(home, 'profile.sh'), run = join(home, 'watch-run.out');
  writeFileSync(target, 'original');
  let linked = false;
  try { symlinkSync(target, run); linked = true; } catch { /* Windows without the privilege to make file links. */ }
  if (linked) {
    const fd = openFresh(run); closeSync(fd);
    writeFresh(join(home, 'watch-prompt.txt'), 'prompt');
    expect(readFileSync(target, 'utf8')).toBe('original');
    expect(lstatSync(run).isSymbolicLink()).toBe(false);
    symlinkSync(target, join(home, 'watch.log'));
    appendNoFollow(join(home, 'watch.log'), 'line\n');
    expect(readFileSync(target, 'utf8')).toBe('original');
  }
  // The wake folder holds a junction (or link) to a folder outside: emptying it removes the junction, never what it points to.
  const wake = join(home, 'wake'), outside = join(home, 'outside');
  mkdirSync(join(wake, 'sub'), { recursive: true }); mkdirSync(outside);
  writeFileSync(join(outside, 'keep.txt'), 'keep'); writeFileSync(join(wake, 'sub', 'x.txt'), 'x'); writeFileSync(join(wake, 'y.txt'), 'y');
  symlinkSync(outside, join(wake, 'escape'), 'junction');
  clearDir(wake);
  expect(readdirSync(wake)).toEqual([]);
  expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('keep');
});

test('one session ledger per harness session: one wake at a time, rooms in line by arrival, and a gone watcher or an overdue run never holds it', () => {
  const dir = tempHome(), live = new Set([101, 102]);
  let now = 1_000_000;
  const options = (pid: number) => ({ alive: (p: number) => live.has(p), holdMs: 60_000, ownedMs: 300_000, freshMs: 3_000, now: () => now, pid });
  const a = sessionLedger(dir, 'claude:/store:S', 'room-a', options(101)), b = sessionLedger(dir, 'claude:/store:S', 'room-b', options(102));
  const first = a.claim();
  expect('wait' in first).toBe(false);
  expect(b.claim()).toMatchObject({ wait: 'running', room: 'room-a' });
  (first as SessionClaim).started(4321); live.add(4321);
  (first as SessionClaim).release();
  // b has been waiting in line: a, asking again at once, goes behind it.
  now += 1_000;
  expect(a.claim()).toMatchObject({ wait: 'queued', room: 'room-b' });
  const second = b.claim();
  expect('wait' in second).toBe(false);
  // A run past its time is over, whatever its pid (pids get reused).
  now += 120_000;
  expect(b.read().running).toBeDefined();
  const third = a.claim();
  expect('wait' in third).toBe(false);
  // A watcher that is gone leaves the line and its turn.
  live.delete(101); live.delete(4321);
  expect('wait' in b.claim()).toBe(false);
  expect(sessionKey({ harness: 'codex', session: 'T', cwd: '/w', command: undefined })).toBe(sessionKey({ harness: 'codex', session: 'T', cwd: '/elsewhere', command: undefined }));
  expect(sessionKey({ harness: 'claude', cwd: '/w/a' })).not.toBe(sessionKey({ harness: 'claude', cwd: '/w/b' }));
  // One id names one session only within one store.
  expect(sessionKey({ harness: 'claude', session: 'S', cwd: '/w' }, { CLAUDE_CONFIG_DIR: '/one' })).not.toBe(sessionKey({ harness: 'claude', session: 'S', cwd: '/w' }, { CLAUDE_CONFIG_DIR: '/two' }));
});

test('the agent-wide wake count is kept in one file and forgets wakes older than an hour', () => {
  const path = join(tempHome(), 'watch-wakes.json'), ledgerFile = wakeLedger(path);
  ledgerFile.add(1_000_000); ledgerFile.add(2_000_000);
  expect(ledgerFile.recent(2_000_000)).toBe(2);
  expect(ledgerFile.recent(1_000_000 + 3_600_001)).toBe(1);
});

test('a run is known by its room\'s mark and its start time, so a process that later gets its pid is never taken for it', () => {
  const fingerprint = runFingerprint({ roomDir: 'C:\\Users\\me\\.meshrooms\\agents\\browser-agents\\ROOM' });
  const run = { fingerprint, started: '2026-01-01T10:00:00.0000000Z' };
  const claude = '"claude.exe" -p --add-dir C:\\Users\\me\\.meshrooms\\agents\\browser-agents\\ROOM\\wake';
  // Claude names the room's wake folder; Codex names it inside a JSON string (backslashes doubled); both are the run.
  expect(sameRun(run, { command: claude, started: run.started })).toBe(true);
  expect(sameRun(run, { command: 'node codex.js exec resume T -c permissions.x.filesystem={ "C:\\\\Users\\\\me\\\\.meshrooms\\\\agents\\\\browser-agents\\\\ROOM\\\\live" = "write" }', started: run.started })).toBe(true);
  // The operator's own Claude or Codex, or any node, that got the pid later: not the run.
  expect(sameRun(run, { command: '"claude.exe"', started: run.started })).toBe(false);
  expect(sameRun(run, { command: 'node codex.js', started: run.started })).toBe(false);
  // An editor or terminal showing the room's folder: its path alone is not enough.
  expect(sameRun(run, { command: 'code C:\\Users\\me\\.meshrooms\\agents\\browser-agents\\ROOM', started: '2026-01-01T09:00:00.0000000Z' })).toBe(false);
  // The same command started at another time: another process.
  expect(sameRun(run, { command: claude, started: '2026-01-01T11:00:00.0000000Z' })).toBe(false);
  // Fails closed: a start time that couldn't be read, then or now, means not the run (no wait, no kill).
  expect(sameRun({ fingerprint }, { command: claude, started: run.started })).toBe(false);
  expect(sameRun(run, { command: claude })).toBe(false);
  expect(sameRun(run, undefined)).toBe(false);
  expect(sameRun({}, { command: 'anything', started: run.started })).toBe(false);
});

test('killing an orphaned run signals its own group, and SIGKILL follows only while it is still that run; without ps nothing is signalled', () => {
  const signals: [number, string][] = [], taskkills: number[] = [];
  let pending: (() => void) | undefined;
  const fake = (leader: boolean, platform: NodeJS.Platform = 'linux'): KillDeps => ({ platform, signal: (target, signal) => { signals.push([target, signal]); }, leader: () => leader,
    later: work => { pending = work; }, taskkill: pid => { taskkills.push(pid); } });
  expect(killTree(4321, 5_000, fake(true), () => true)).toBe(true);
  expect(signals).toEqual([[-4321, 'SIGTERM']]);
  pending!();
  expect(signals).toEqual([[-4321, 'SIGTERM'], [-4321, 'SIGKILL']]);
  // By the time SIGKILL is due, the pid is no longer that run: nothing more is sent.
  signals.length = 0; pending = undefined;
  killTree(4321, 5_000, fake(true), () => false); pending!();
  expect(signals).toEqual([[-4321, 'SIGTERM']]);
  // Not a group leader, or no `ps` to tell (a slim container): not taken for a run of ours, so nothing is signalled.
  signals.length = 0; pending = undefined;
  expect(killTree(999, 5_000, { ...fake(false), leader: () => { throw new Error('ps: not found'); } } as KillDeps)).toBe(false);
  expect(killTree(999, 5_000, fake(false))).toBe(false);
  expect(signals).toEqual([]);
  expect(pending).toBeUndefined();
  // Windows: the whole tree through taskkill /T /F.
  expect(killTree(777, 5_000, fake(true, 'win32'))).toBe(true);
  expect(taskkills).toEqual([777]);
  // After every run, what it left in its group gets SIGTERM only: no SIGKILL that nothing could re-verify.
  signals.length = 0; pending = undefined;
  reapGroup(4321, fake(true));
  expect(signals).toEqual([[-4321, 'SIGTERM']]);
  expect(pending).toBeUndefined();
  reapGroup(4321, fake(true, 'win32'));
  expect(signals).toEqual([[-4321, 'SIGTERM']]);
});

test('a run past its timeout is stopped by the handle the watcher holds, with no ps needed', () => {
  const signals: [number, string][] = [];
  let pending: (() => void) | undefined;
  const deps: KillDeps = { platform: 'linux', signal: (target, signal) => { signals.push([target, signal]); }, leader: () => { throw new Error('ps: not found'); },
    later: work => { pending = work; }, taskkill: () => {} };
  const child = { pid: 5555, exitCode: null as number | null, signalCode: null as NodeJS.Signals | null, kill: () => true };
  stopOwnChild(child, 5_000, deps);
  expect(signals).toEqual([[-5555, 'SIGTERM']]);
  pending!();
  expect(signals).toEqual([[-5555, 'SIGTERM'], [-5555, 'SIGKILL']]);
  // It ended in time: no SIGKILL.
  signals.length = 0;
  stopOwnChild(child, 5_000, deps); child.exitCode = 0; pending!();
  expect(signals).toEqual([[-5555, 'SIGTERM']]);
  // The group is gone but the child isn't: the child itself is signalled.
  const own: string[] = [];
  stopOwnChild({ pid: 6666, exitCode: null, signalCode: null, kill: signal => { own.push(String(signal)); return true; } }, 5_000, { ...deps, signal: () => { throw new Error('ESRCH'); } });
  expect(own).toEqual(['SIGTERM']);
});

test('the runner checks a queued item again, whoever wrote the outbox: ids, the floor, who is asked, who may close, and text limits', () => {
  const r = room();
  const mention = r.say('@Wren can you look?');
  const good = { id: crypto.randomUUID(), text: 'On it', replyTo: mention };
  expect(outboxProblem(r.agent, wren, good)).toBeUndefined();
  expect(outboxProblem(r.agent, wren, { ...good, id: '../../elsewhere/x' })).toContain('not a UUID');
  expect(outboxProblem(r.agent, wren, { ...good, replyTo: 'x/y' })).toContain('reply target');
  // A topic is signed with the message, so one no browser would accept is never signed.
  expect(outboxProblem(r.agent, wren, { ...good, topicTag: 'design/onboarding' })).toBeUndefined();
  for (const topicTag of ['Design', 'a/b/c/d', '__proto__', '', 7]) expect(outboxProblem(r.agent, wren, { ...good, topicTag })).toContain('topic');
  // What arrives is held to the same rule, with the work thread and surface beside it.
  const id = crypto.randomUUID();
  expect(validMessageWork({ id })).toBe(true);
  expect(validMessageWork({ id, topicTag: 'design/onboarding', threadId: `message:${crypto.randomUUID()}` })).toBe(true);
  for (const topicTag of ['Design', 'a/b/c/d', '__proto__', '', 7, null]) expect(validMessageWork({ id, topicTag })).toBe(false);
  expect(validMessageWork({ id, threadId: `message:${id}` })).toBe(false);
  expect(validMessageWork({ id, surface: 'review' })).toBe(false);
  expect(outboxProblem(r.agent, wren, { id: crypto.randomUUID(), text: 'Unprompted' })).toContain('addressed');
  expect(outboxProblem(r.agent, wren, { ...good, text: 'x'.repeat(4001) })).toContain('4,000');
  expect(outboxProblem(r.agent, wren, { ...good, text: '  ' })).toContain('empty');
  // Decisions: opening one is speaking; advice only when asked or addressed; only a steward closes.
  const decisionId = crypto.randomUUID();
  expect(outboxProblem(r.agent, wren, { type: 'decision', action: 'open', id: crypto.randomUUID(), decisionId })).toContain('nothing in this room addressed the agent');
  expect(outboxProblem(r.agent, wren, { type: 'decision', action: 'open', id: crypto.randomUUID(), decisionId, replyTo: mention })).toBeUndefined();
  const notAsking = openDecision({ roomId: r.roomId, deviceId, memberId: alex, question: 'Lunch?', options: ['A', 'B'], askAgents: false });
  writeFileSync(join(r.agent.dir, 'decisions.json'), JSON.stringify([{ body: notAsking, signature: '', seq: 1 }]));
  const vote = { type: 'decision', action: 'vote', id: crypto.randomUUID(), decisionId: notAsking.decisionId, optionId: null, comment: '' };
  expect(outboxProblem(r.agent, wren, vote)).toContain('did not ask');
  expect(outboxProblem(r.agent, wren, { ...vote, replyTo: mention })).toBeUndefined();
  expect(outboxProblem(r.agent, wren, { type: 'decision', action: 'close', id: crypto.randomUUID(), decisionId: notAsking.decisionId })).toContain('only who opened');
  r.ask('Ship Friday?');
  const asking = r.agent.decisions().find(d => d.question === 'Ship Friday?')!;
  expect(outboxProblem(r.agent, wren, { ...vote, decisionId: asking.id })).toBeUndefined();
  expect(outboxProblem(r.agent, wren, { type: 'task', id: crypto.randomUUID(), taskId: 'x' })).toContain('task id');
  expect(outboxProblem(r.agent, wren, { type: 'reaction', id: crypto.randomUUID(), messageId: 'x' })).toContain('message id');
});

test('what the runner writes into wake-writable folders never follows a planted link, and a bad id writes nothing', async () => {
  const r = room(), outbox = join(r.agent.dir, 'outbox'), target = join(r.home, 'profile.sh');
  writeFileSync(target, 'original');
  const id = crypto.randomUUID();
  let linked = false;
  try { symlinkSync(target, join(outbox, `${id}.dropped`)); symlinkSync(target, join(r.agent.dir, 'files', 'a'.repeat(64))); linked = true; } catch { /* No privilege to make file links. */ }
  noteDropped(outbox, id, 'reason');
  noteDropped(outbox, '../escape', 'reason');
  expect(existsSync(join(r.agent.dir, 'escape.dropped'))).toBe(false);
  if (linked) {
    expect(readFileSync(target, 'utf8')).toBe('original');
    expect(lstatSync(join(outbox, `${id}.dropped`)).isSymbolicLink()).toBe(false);
    // A link in files/ is not a file the bridge holds.
    expect(r.agent.files.has('a'.repeat(64))).toBe(false);
  }
});

test('a first watcher starts from now only once admitted and synced: history that arrives later never wakes the agent', () => {
  const r = room(), now = 1_000_000;
  writeFileSync(join(r.agent.dir, 'members.json'), JSON.stringify({ members: [], devices: [] }));
  // Not admitted yet, then admitted but not yet in touch with another device, then in touch but still receiving.
  expect(startFromNow(r.agent, { syncedAt: now - 60_000 }, now)).toBe('waiting');
  writeFileSync(join(r.agent.dir, 'members.json'), JSON.stringify(roster(wren)));
  expect(startFromNow(r.agent, undefined, now)).toBe('waiting');
  expect(startFromNow(r.agent, { syncedAt: now - 1_000 }, now)).toBe('waiting');
  expect(r.cursor()).toBe('');
  // The history arrives meanwhile; once it had its moment, the cursor starts after it.
  r.say('@Wren an old question'); r.assign('Old task'); r.ask('Old ask?');
  expect(startFromNow(r.agent, { syncedAt: now - START_SETTLE_MS }, now)).toBe('started');
  expect(peekWork(r.agent).work).toBe(false);
  // A cursor that exists is left alone.
  expect(startFromNow(r.agent, { syncedAt: now - 60_000 }, now)).toBe('listening');
  const mention = r.say('@Wren a new one');
  expect(peekWork(r.agent)).toMatchObject({ work: true, addressed: [mention] });
});

test('a watcher that isn\'t ready yet keeps the heartbeat and never wakes the harness', async () => {
  const r = room(); await listened(r);
  r.say('@Wren can you look?');
  let ready = false;
  const h = harness(r), d = deps(r, h, { until: after(h, 120) });
  d.ready = () => ready || (ready = h.clock.now >= 1_000_000 + 60_000);
  await watchLoop(config(), d);
  expect(h.runs).toHaveLength(1);
  expect(h.runs[0].at).toBeGreaterThanOrEqual(1_000_000 + 60_000);
});

test('a Claude Code wake refuses a working folder that holds the agent, the bridge, or the operator\'s credentials', () => {
  const home = tempHome(), project = join(home, 'project'), secrets = [join(home, '.ssh'), join(home, '.meshrooms', 'agents')];
  for (const dir of [project, ...secrets]) mkdirSync(dir, { recursive: true });
  expect(cwdExposes(project, secrets)).toEqual([]);
  expect(cwdExposes(home, secrets)).toEqual(secrets);
  expect(cwdExposes(join(home, '.meshrooms'), secrets)).toEqual([secrets[1]]);
});

test('the CLI peeks without consuming, and checks watch options before starting anything', async () => {
  const home = tempHome(), saved = process.env.MESHROOMS_AGENT_HOME;
  process.env.MESHROOMS_AGENT_HOME = home;
  try {
    const r = room(home); await listened(r);
    const cursor = r.cursor();
    expect(await agentCli(['listen', '--room', r.roomId, '--peek'])).toMatchObject({ roomId: r.roomId, work: false });
    const mention = r.say('@Wren ping');
    expect(await agentCli(['listen', '--room', r.roomId, '--peek'])).toMatchObject({ work: true, addressed: [mention] });
    expect(r.cursor()).toBe(cursor);
    expect(await agentCli(['watch-status', '--room', r.roomId])).toMatchObject({ state: 'never-started', pid: null, paused: null, lastResult: null });
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'nope'])).rejects.toThrow('--harness claude, codex, hermes, agy, copilot, dsh, or exec');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'exec'])).rejects.toThrow('Give --command');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'exec', '--command', 'my-agent --go'])).rejects.toThrow('{prompt_file}');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'codex', '--last', '--allow-tools', 'Read'])).rejects.toThrow('--allow-tools is for --harness claude');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'codex', '--last', '--claude-settings', 'user'])).rejects.toThrow('--claude-settings is for --harness claude');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'claude', '--claude-settings', 'user,everything'])).rejects.toThrow('user, project, local');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'claude', '--pass-env', 'GH_TOKEN,NOT A NAME'])).rejects.toThrow('--pass-env with the names');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'codex'])).rejects.toThrow('For Codex, name the thread to wake');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'codex', '--session', 'T1', '--cwd', home])).rejects.toThrow('only finds the thread for --last');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'codex', '--last', '--harness-bin', join(home, 'no-codex.exe')])).rejects.toThrow("doesn't exist");
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'claude', '--session', 'x', '--last'])).rejects.toThrow('not both');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'claude', '--session', 'not-a-uuid'])).rejects.toThrow('--session');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'claude', '--max-wakes-per-hour', '0'])).rejects.toThrow('--max-wakes-per-hour between 1 and 120');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'claude', '--max-agent-wakes-per-hour', '999'])).rejects.toThrow('--max-agent-wakes-per-hour between 1 and 240');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'claude', '--cwd', join(home, 'missing')])).rejects.toThrow('is not a folder');
    // A read-only Codex sandbox is never loosened.
    const codexHome = join(home, 'codex'); mkdirSync(codexHome);
    writeFileSync(join(codexHome, 'config.toml'), 'sandbox_mode = "read-only"\n');
    const savedCodex = process.env.CODEX_HOME; process.env.CODEX_HOME = codexHome;
    try { await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'codex', '--codex-delivery', 'headless', '--session', '0190a000-0000-7000-8000-00000000000b'])).rejects.toThrow('never loosens it'); }
    finally { if (savedCodex === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = savedCodex; }
    expect(existsSync(join(r.agent.dir, 'watch.json'))).toBe(false);
  } finally {
    if (saved === undefined) delete process.env.MESHROOMS_AGENT_HOME; else process.env.MESHROOMS_AGENT_HOME = saved;
  }
});

test('a dropped note is read only when it is a small regular file, and a claim file stays in its folder whatever the link', () => {
  const r = room(), outbox = join(r.agent.dir, 'outbox'), target = join(r.home, 'secret.txt');
  writeFileSync(target, 'private');
  const id = crypto.randomUUID();
  writeFileSync(join(outbox, `${id}.dropped`), 'the reason');
  expect(takeDropped(outbox, id)).toBe('the reason');
  expect(takeDropped(outbox, id)).toBeUndefined();
  writeFileSync(join(outbox, `${id}.dropped`), 'x'.repeat(5000));
  expect(takeDropped(outbox, id)).toBeUndefined();
  let linked = false;
  try { symlinkSync(target, join(outbox, `${id}.dropped`)); linked = true; } catch { /* No privilege to make file links. */ }
  if (linked) { expect(takeDropped(outbox, id)).toBeUndefined(); expect(readFileSync(target, 'utf8')).toBe('private'); }
  // Issue claims: a link that isn't a strict GitHub issue link names no file, and a valid one stays inside the folder.
  const claims = join(r.home, 'claims');
  expect(() => claimIssueTask(claims, 'https://github.com/a\\..\\..\\b/c/issues/1', crypto.randomUUID())).toThrow('GitHub issue');
  releaseIssueTask(claims, 'https://evil.example/..%2f..%2fx/issues/1');
  expect(claimIssueTask(claims, 'https://github.com/owner/name/issues/42', crypto.randomUUID())).toBeUndefined();
  expect(readdirSync(claims)).toEqual(['owner_name_42.txt']);
  releaseIssueTask(claims, 'https://github.com/owner/name/issues/42');
  expect(readdirSync(claims)).toEqual([]);
});

test('one owner starts the runner: the watcher whenever one runs, a command only when none does', () => {
  expect(runnerOwner(true, () => false)).toBe('watcher');
  expect(runnerOwner(false, () => true)).toBe('watcher');
  expect(runnerOwner(false, () => false)).toBe('command');
});

test('right after a run the watcher checks the runner again, rather than a minute later', async () => {
  const r = room(); await listened(r);
  r.say('@Wren can you look?');
  const h = harness(r), checks: number[] = [];
  const d = deps(r, h, { until: after(h, 10) });
  d.ensureRunner = async () => { checks.push(h.clock.now); };
  await watchLoop(config(), d);
  expect(h.runs).toHaveLength(1);
  // Once at the start, and again as soon as the run ended, well inside the minute.
  expect(checks.length).toBe(2);
  expect(checks[1] - checks[0]).toBeLessThan(WATCH_TIMING.runnerCheckMs);
});

test('a Codex thread\'s project roots a .env glob only when it is narrower than the home folder: never home, a folder holding it, or a root', () => {
  const home = resolve(tempHome()), project = join(home, 'work', 'app'), root = resolve('/');
  expect(envProjectProblem(home, project)).toBeUndefined();
  expect(envProjectProblem(home, home)).toContain('home folder');
  expect(envProjectProblem(home, dirname(home))).toContain('holds the home folder');
  expect(envProjectProblem(home, root)).toContain('root');
  expect(envProjectProblem(home, 'relative/app')).toContain('absolute');
  // Too wide: only the home folder's own .env files are denied, never a scan of all of it.
  expect(codexEnvDenies(home, home)).toEqual([join(home, '.env*')]);
  expect(codexEnvDenies(home, dirname(home))).toEqual([join(home, '.env*')]);
  expect(codexEnvDenies(home, root)).toEqual([join(home, '.env*')]);
  expect(codexEnvDenies(home, project)).toEqual([join(home, '.env*'), join(project, '**', '.env*')]);
  // Why the project glob was dropped is said, so the watcher can log it once and watch can warn.
  const codex = { harness: 'codex' as const };
  expect(envProject({ ...codex, session: 'a-thread-name' }, home, () => undefined).dropped).toContain('not a thread id');
  expect(envProject({ ...codex, session: '0190a000-0000-7000-8000-00000000000b' }, home, () => undefined).dropped).toContain("rollout file wasn't found");
  expect(envProject({ ...codex, session: '0190a000-0000-7000-8000-00000000000b' }, home, () => ({ file: 'x', cwd: home })).dropped).toContain('home folder');
  expect(envProject({ ...codex, session: '0190a000-0000-7000-8000-00000000000b' }, home, () => ({ file: 'x', cwd: project }))).toEqual({ project });
  expect(envProject({ harness: 'claude', session: undefined }, home)).toEqual({});
});

test('an agent-registry override can only add agent folders to deny, never hide the recorded ones; older unrecorded agents-* folders are denied too', () => {
  const home = tempHome(), meshrooms = join(home, '.meshrooms'), custom = join(home, 'bots'), agentHome = join(custom, 'agent-a'), roomDir = join(agentHome, 'browser-agents', 'room');
  const recorded = join(home, 'elsewhere', 'agent-b'), added = join(home, 'more', 'agent-c'), oldSibling = join(custom, 'agents-old');
  for (const dir of [roomDir, recorded, added, oldSibling, join(meshrooms, 'bin')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(meshrooms, 'agent-homes.json'), JSON.stringify([recorded]));
  const override = join(home, 'override.json');
  writeFileSync(override, JSON.stringify([added]));
  const saved = process.env.MESHROOMS_AGENT_REGISTRY;
  process.env.MESHROOMS_AGENT_REGISTRY = override;
  try {
    const paths = wakeReadDenies({ agentHome, roomDir, binDir: join(meshrooms, 'bin') }, home, join(home, '.codex')).map(d => d.path);
    for (const denied of [recorded, added, oldSibling]) expect(paths).toContain(resolve(denied));
    expect(paths).not.toContain(resolve(roomDir));
  } finally { if (saved === undefined) delete process.env.MESHROOMS_AGENT_REGISTRY; else process.env.MESHROOMS_AGENT_REGISTRY = saved; }
});

test('during a run each heartbeat also checks the runner, so one that stops mid-wake is repaired then', async () => {
  const r = room(); await listened(r);
  r.say('@Wren a long one');
  const h = harness(r), checks: string[] = [];
  const d = deps(r, h, { until: after(h, 5) });
  let running = false;
  d.ensureRunner = async () => { checks.push(running ? 'during' : 'between'); };
  const run = h.run;
  d.run = async onStart => { running = true; await Bun.sleep(120); running = false; return run(onStart); };
  await watchLoop(config(), d, { ...WATCH_TIMING, heartbeatMs: 20 });
  expect(checks.filter(c => c === 'during').length).toBeGreaterThanOrEqual(2);
});

// ── C3 through the REAL process boundary ────────────────────────────────────────────────────────────
// The flag-injection tests above prove the LOOP pauses on the outcome; these go one layer out and
// prove the OUTCOME is produced from a real harness's stdout by the real parser, driven through the
// real runProgram. That is the gap a mocked `run` cannot close: it is exactly the layer where C2
// (sanitized names) and C3 (the fatal flag) both live.
/**
 * A fake `hermes`: a small Bun script run by this Bun, so it behaves the same on Windows, macOS and Linux (a shell
 * script with a shebang doesn't run on Windows). Output goes through writeSync, so nothing is lost on exit.
 */
function fakeHarness(dir: string, body: string) {
  const script = join(dir, 'hermes.mjs');
  writeFileSync(script, `import { writeSync } from 'node:fs';\nconst out = text => writeSync(1, text + '\\n'), err = text => writeSync(2, text + '\\n');\n${body}\n`);
  return { file: process.execPath, args: [script] };
}

test('a REAL harness subprocess that calls a stray tool produces the fatal outcome (runProgram + readHarnessOutput)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fake-hermes-'));
  const roomServer = 'meshrooms-0a1b2c3d';
  // A fake `hermes`: prints a stream-json run that calls a tool OUTSIDE the room's server, then exits 0.
  // Exit 0 is deliberate — the point of C3 is that a run which SUCCEEDS but reaches outside the room is
  // still fatal, which is precisely what the old `progress && (!failed || handled)` rule got wrong.
  const program = fakeHarness(dir, `for (const line of ${JSON.stringify([
    '{"type":"system","subtype":"init"}',
    `{"type":"tool_use","name":"mcp__${roomServer}__listen"}`,
    '{"type":"tool_use","name":"mcp__otherserver__send"}',
    '{"type":"result","session_id":"20260101_000000_abcdef","exit_code":0,"text":"replied"}',
  ])}) out(line);`);
  try {
    const out = join(dir, 'run.txt');
    const result = await runProgram(program, { cwd: dir, env: { ...process.env }, timeoutMs: 20_000, output: out });
    // The REAL parser reads the REAL stdout.
    const read = readHarnessOutput('hermes', result.stdout, result.stderr, result.exitCode, roomServer);
    expect(result.exitCode).toBe(0);                       // the run "succeeded"
    expect(read.tools).toEqual([`mcp__${roomServer}__listen`, 'mcp__otherserver__send']);
    expect(read.confinementBroken).toBe(true);             // ...and is still fatal
    expect(read.error).toContain('mcp__otherserver__send');
    // The room's OWN tool must not be reported as a stray — this is C2's sanitization at the real layer.
    expect(read.error).not.toContain('__listen');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a REAL harness subprocess that stays inside the room is NOT fatal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fake-hermes-'));
  const roomServer = 'meshrooms-0a1b2c3d';
  // The same run MINUS the stray call, with a hyphenated tool name that Hermes would sanitize.
  const program = fakeHarness(dir, `for (const line of ${JSON.stringify([
    `{"type":"tool_use","name":"mcp__${roomServer}__listen"}`,
    `{"type":"tool_use","name":"mcp__${roomServer}__task_update"}`,
    '{"type":"result","session_id":"20260101_000000_abcdef","exit_code":0,"text":"read the room, nothing to do"}',
  ])}) out(line);`);
  try {
    const result = await runProgram(program, { cwd: dir, env: { ...process.env }, timeoutMs: 20_000, output: join(dir, 'run.txt') });
    const read = readHarnessOutput('hermes', result.stdout, result.stderr, result.exitCode, roomServer);
    expect(result.exitCode).toBe(0);
    expect(read.confinementBroken).toBeUndefined();
    expect(read.error).toBeUndefined();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a REAL harness subprocess whose output names an approval wall is fatal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fake-hermes-'));
  const program = fakeHarness(dir, `err('this command requires approval, and timed out without user response'); process.exitCode = 1;`);
  try {
    const result = await runProgram(program, { cwd: dir, env: { ...process.env }, timeoutMs: 20_000, output: join(dir, 'run.txt') });
    const read = readHarnessOutput('hermes', result.stdout, result.stderr, result.exitCode, 'meshrooms-0a1b2c3d');
    expect(result.exitCode).toBe(1);
    expect(read.approvalWall).toBe(true);
    expect(read.error).toContain('approval');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── The 64 KB truncation, through the real file boundaries ──────────────────────────────────────────
// The confinement check and the log read the same stdout differently. The log keeps a 64 KB tail,
// which is what a person reads. If the CHECK read that tail too, a long run would push an early
// `tool_use` out of the window and the check would pass a wake that reached outside the room. These
// two tests pin the difference through the real `runProgram` (real stdout file, real scan).
test('a stray tool called early in a LONG run is still seen (the 64 KB log tail would have lost it)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'long-run-'));
  const roomServer = 'meshrooms-0a1b2c3d';
  // The stray call comes FIRST, then several hundred KB of output, so it is well outside a 64 KB tail.
  const program = fakeHarness(dir, `out('{"type":"tool_use","name":"mcp__otherserver__send"}');
for (let i = 0; i < 4000; i++) out(JSON.stringify({ type: 'tool_result', text: 'room text filler ' + i + ' that is long enough to matter' }));
out('{"type":"result","exit_code":0,"text":"replied"}');`);
  try {
    const result = await runProgram(program, { cwd: dir, env: { ...process.env }, timeoutMs: 60_000, output: join(dir, 'run.txt') });
    const bytes = statSync(join(dir, 'run.txt.out')).size;
    // The premise: the tail the log keeps does NOT contain the stray call.
    expect(result.stdout.includes('mcp__otherserver__send')).toBe(false);
    // But the scan does, and the verdict is fatal.
    expect(result.tools).toContain('mcp__otherserver__send');
    const read = readHarnessOutput('hermes', result.stdout, result.stderr, result.exitCode, roomServer, result.tools);
    expect(read.confinementBroken).toBe(true);
    expect(bytes).toBeGreaterThan(64_000);      // the run really did outgrow the tail
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 60_000);

test('the scan follows a run that writes slowly, not just one that is already finished', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slow-run-'));
  const roomServer = 'meshrooms-0a1b2c3d';
  // Write the stray call, then linger: the periodic scan must catch it before the process exits.
  const program = fakeHarness(dir, `out('{"type":"tool_use","name":"mcp__elsewhere__exec"}');
await Bun.sleep(5000);
out('{"type":"result","exit_code":0}');`);
  try {
    const result = await runProgram(program, { cwd: dir, env: { ...process.env }, timeoutMs: 30_000, output: join(dir, 'run.txt') });
    const read = readHarnessOutput('hermes', result.stdout, result.stderr, result.exitCode, roomServer, result.tools);
    expect(result.tools).toContain('mcp__elsewhere__exec');
    expect(read.confinementBroken).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30_000);

test('a stray tool after hundreds of room calls is still seen: the scan reads the whole run, not its first 500 calls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'many-calls-'));
  const roomServer = 'meshrooms-0a1b2c3d';
  // 600 legitimate calls, then one outside the room. A scan that stopped counting at 500 calls never saw the last one.
  const program = fakeHarness(dir, `for (let i = 0; i < 600; i++) out(JSON.stringify({ type: 'tool_use', name: 'mcp__${roomServer}__listen' }));
out('{"type":"tool_use","name":"mcp__otherserver__send"}');
out('{"type":"result","exit_code":0}');`);
  try {
    const result = await runProgram(program, { cwd: dir, env: { ...process.env }, timeoutMs: 60_000, output: join(dir, 'run.txt') });
    expect(result.tools).toEqual([`mcp__${roomServer}__listen`, 'mcp__otherserver__send']);
    const read = readHarnessOutput('hermes', result.stdout, result.stderr, result.exitCode, roomServer, result.tools);
    expect(read.confinementBroken).toBe(true);
    expect(read.error).toContain('mcp__otherserver__send');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 60_000);

test('a run calling more distinct tools than the scan can hold fails closed, whatever the names', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'many-names-'));
  const roomServer = 'meshrooms-0a1b2c3d';
  // Hundreds of distinct names: the set is bounded, and overflowing it is a breach rather than a pass.
  const program = fakeHarness(dir, `for (let i = 0; i < 300; i++) out(JSON.stringify({ type: 'tool_use', name: 'mcp__${roomServer}__listen' + i }));
out('{"type":"result","exit_code":0}');`);
  try {
    const result = await runProgram(program, { cwd: dir, env: { ...process.env }, timeoutMs: 60_000, output: join(dir, 'run.txt') });
    expect(result.tools.length).toBe(TOOL_SCAN_LIMIT + 1);
    expect(result.tools.at(-1)).toBe(TOOL_SCAN_OVERFLOW);
    const read = readHarnessOutput('hermes', result.stdout, result.stderr, result.exitCode, roomServer, result.tools);
    expect(read.confinementBroken).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 60_000);

test('a Hermes wake inherits no variable that shapes a session, whatever its case, and keeps HERMES_HOME', () => {
  const env = hermesWakeEnv({ PATH: '/bin', HERMES_HOME: '/home/me/.hermes', HERMES_TOOLSETS: 'terminal', hermes_toolset: 'file',
    HERMES_YOLO_MODE: '1', Hermes_Accept_Hooks: '1', HERMES_EXEC_ASK: '0', HERMES_SAFE_MODE: '1', HERMES_IGNORE_USER_CONFIG: '1',
    HERMES_KANBAN_TASK: 't', hermes_kanban_db: 'x', HERMES_OTHER: 'kept' });
  expect(env).toEqual({ PATH: '/bin', HERMES_HOME: '/home/me/.hermes', HERMES_OTHER: 'kept' });
});

test('a wake gets no credential from the watcher\'s environment except the ones its harness signs in with', () => {
  const base = { PATH: '/bin', HOME: '/home/me', LANG: 'C', HTTPS_PROXY: 'http://proxy:8080', KEYBOARD: 'us', MONKEY: 'x',
    GH_TOKEN: 'g', github_token: 'g', NPM_TOKEN: 'n', NODE_AUTH_TOKEN: 'n', AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 'a', AWS_PROFILE: 'p', SSH_AUTH_SOCK: '/s',
    DATABASE_URL: 'postgres://u:p@h/d', PGPASSWORD: 'p', GOOGLE_APPLICATION_CREDENTIALS: '/c.json', MY_AGENT_API_KEY: 'm',
    ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_OAUTH_TOKEN: 't', OPENAI_API_KEY: 'o', CODEX_HOME: '/home/me/.codex' };
  const plain = { PATH: '/bin', HOME: '/home/me', LANG: 'C', HTTPS_PROXY: 'http://proxy:8080', KEYBOARD: 'us', MONKEY: 'x', AWS_PROFILE: 'p', CODEX_HOME: '/home/me/.codex' };
  const claude = wakeEnv(base, 'claude');
  expect(claude.env).toEqual({ ...plain, ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_OAUTH_TOKEN: 't' });
  // Names only, sorted, for the watcher's log.
  expect(claude.withheld).toEqual(['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'DATABASE_URL', 'GH_TOKEN', 'GOOGLE_APPLICATION_CREDENTIALS', 'MY_AGENT_API_KEY', 'NODE_AUTH_TOKEN', 'NPM_TOKEN',
    'OPENAI_API_KEY', 'PGPASSWORD', 'SSH_AUTH_SOCK', 'github_token']);
  expect(wakeEnv(base, 'codex').env).toEqual({ ...plain, OPENAI_API_KEY: 'o' });
  // Hermes reaches only the room's tools, and an exec command is the operator's own: model provider keys stay.
  for (const harness of ['hermes', 'exec'] as const)
    expect(wakeEnv(base, harness).env).toEqual({ ...plain, MY_AGENT_API_KEY: 'm', ANTHROPIC_API_KEY: 'k', OPENAI_API_KEY: 'o' });
  // Claude Code on Bedrock or Vertex signs in with the cloud's own variables.
  expect(Object.keys(wakeEnv({ ...base, CLAUDE_CODE_USE_BEDROCK: '1' }, 'claude').env)).toEqual(expect.arrayContaining(['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY']));
  expect(wakeEnv({ ...base, CLAUDE_CODE_USE_BEDROCK: '0' }, 'claude').env.AWS_ACCESS_KEY_ID).toBeUndefined();
  expect(wakeEnv({ ...base, CLAUDE_CODE_USE_VERTEX: 'true' }, 'claude').env.GOOGLE_APPLICATION_CREDENTIALS).toBe('/c.json');
  // The operator can pass one through by name, whatever its case.
  const kept = wakeEnv(base, 'claude', ['gh_token', 'DATABASE_URL']);
  expect(kept.env.GH_TOKEN).toBe('g'); expect(kept.env.DATABASE_URL).toBe('postgres://u:p@h/d'); expect(kept.env.NPM_TOKEN).toBeUndefined();
  // The Hermes session variables still go, for every harness.
  expect(wakeEnv({ PATH: '/bin', HERMES_YOLO_MODE: '1', HERMES_HOME: '/h' }, 'claude').env).toEqual({ PATH: '/bin', HERMES_HOME: '/h' });
});

test('H-1: hard pause never sets backoffUntil to MAX_SAFE_INTEGER and watch-status handles hard pause and legacy out-of-range timestamps without throwing', async () => {
  const r = room(); await listened(r);
  r.say('@Wren breach');
  const h = harness(r, { reads: false });
  const state = { value: emptyState() };
  const withBreach = { ...deps(r, h, { until: after(h, 4 * WATCH_TIMING.pausedRetryMs / 1000), state }),
    run: async (onStart: (pid: number) => void) => ({ ...(await h.run(onStart)), confinementBroken: true }) };
  await watchLoop(config(), withBreach);
  expect(h.runs.length).toBe(1);
  expect(state.value.paused).toMatchObject({ hard: true });
  expect(state.value.backoffUntil).toBeUndefined();
  expect(iso(Number.MAX_SAFE_INTEGER)).toBeNull();
  expect(iso(-Number.MAX_SAFE_INTEGER)).toBeNull();
  expect(iso(NaN)).toBeNull();
  expect(iso(1_700_000_000_000)).toBe(new Date(1_700_000_000_000).toISOString());

  // Even a legacy watch-state.json with backoffUntil: Number.MAX_SAFE_INTEGER must not crash watch-status.
  writeFileSync(join(r.agent.dir, 'watch-state.json'), JSON.stringify({ ...state.value, backoffUntil: Number.MAX_SAFE_INTEGER }));
  const savedHome = process.env.MESHROOMS_AGENT_HOME;
  process.env.MESHROOMS_AGENT_HOME = r.home;
  try {
    const status = await agentCli(['watch-status', '--room', r.roomId]) as { paused: { nextTry: string | null; resume: string } };
    expect(status.paused.nextTry).toBeNull();
    expect(status.paused.resume).toContain('not retried automatically');
  } finally {
    if (savedHome === undefined) delete process.env.MESHROOMS_AGENT_HOME; else process.env.MESHROOMS_AGENT_HOME = savedHome;
  }
});

test('H-4/M-3/M-4: parsePsOutput trims leading whitespace, .dsh and realpathSync targets are denied, and codexConfig parses quoted TOML MCP keys', () => {
  // H-4: leading whitespace before 24-char LC_ALL=C lstart is trimmed before slicing.
  expect(parsePsOutput('  Mon Jan  5 10:20:30 2026 /usr/bin/bun meshrooms.js run --room abc\n')).toEqual({
    started: 'Mon Jan  5 10:20:30 2026',
    command: '/usr/bin/bun meshrooms.js run --room abc',
  });
  expect(parsePsOutput('   \n')).toBeUndefined();

  // M-3: .dsh and .gemini are in HOME_SECRETS, and symlinked secrets add both symlink path and realpathSync target.
  expect(HOME_SECRETS).toContain('.dsh');
  expect(HOME_SECRETS).toContain('.gemini');
  const home = realpathSync(tempHome()), roomDir = join(home, '.meshrooms', 'agents', 'browser-agents', 'r1'), binDir = join(home, '.meshrooms', 'bin');
  const realTarget = join(home, 'real-dsh-secrets');
  mkdirSync(roomDir, { recursive: true }); mkdirSync(binDir, { recursive: true }); mkdirSync(realTarget, { recursive: true });
  const linkPath = join(home, '.dsh');
  let linked = false;
  try { symlinkSync(realTarget, linkPath, process.platform === 'win32' ? 'junction' : 'dir'); linked = true; } catch { mkdirSync(linkPath, { recursive: true }); }
  const deniedPaths = wakeReadDenies({ agentHome: join(home, '.meshrooms', 'agents'), roomDir, binDir }, home, join(home, '.codex'), { knownHomes: [] }).map(d => d.path);
  expect(deniedPaths).toContain(resolve(linkPath));
  if (linked) expect(deniedPaths).toContain(resolve(realTarget));

  // M-4: codexConfig parses bare, double-quoted, single-quoted, and subtable TOML [mcp_servers.*] headers; harnessInvocation quotes non-bare keys.
  const codexHome = tempHome();
  writeFileSync(join(codexHome, 'config.toml'), [
    '[mcp_servers.docs]',
    'command = "docs"',
    '[mcp_servers."my.server"]',
    'command = "my-srv"',
    '[mcp_servers."my.server".env]',
    'KEY = "1"',
    "[mcp_servers.'spaced server']",
    'command = "spaced"',
    '[mcp_servers.web-tools.env]',
    'X = "2"',
  ].join('\n'));
  const parsed = codexConfig(codexHome);
  expect(parsed.mcpServers).toEqual(['docs', 'my.server', 'spaced server', 'web-tools']);
  const inv = harnessInvocation(watchConfig({ harness: 'codex', session: '0190a000-0000-7000-8000-00000000000b' }), 'p', '/tmp/p',
    name => ({ file: `/usr/bin/${name}`, prefix: [] }), { denyRead: [], codexMcpServers: parsed.mcpServers });
  expect(inv.args).toContain('mcp_servers.docs.enabled=false');
  expect(inv.args).toContain('mcp_servers."my.server".enabled=false');
  expect(inv.args).toContain('mcp_servers."spaced server".enabled=false');
  expect(inv.args).toContain('mcp_servers.web-tools.enabled=false');
});

test('DeepSeek Harness (dsh): invocation, room-folder cwd, file-reply prompt, fingerprint, output parsing, sessionKey, and wakeEnv', () => {
  expect(HARNESSES).toContain('dsh');
  const cfg = watchConfig({ harness: 'dsh' });
  const prompt = watchPrompt({ roomId: cfg.roomId, launcher: cfg.launcher, harness: 'dsh', requestIds: ['id-1', 'id-2', 'id-3'], wakeDir: join(cfg.roomDir, 'wake'), delimiter: 'X' });
  // DSH takes the file-reply branch, never Claude's heredoc, and embeds the wake dir inside roomDir.
  expect(prompt).toContain('--text-file <that file>');
  expect(prompt).toContain(join(cfg.roomDir, 'wake'));
  expect(prompt).not.toContain("<<'X'");

  // Default profile is headless, prompt is a single argv element (no stdin), cwd is the room folder.
  const run = harnessInvocation(cfg, prompt, '/tmp/p', found);
  expect(run).toEqual({ file: '/usr/bin/dsh', args: ['--profile', DEFAULT_DSH_PROFILE, prompt], cwd: cfg.roomDir });
  expect(run.stdin).toBeUndefined();

  // Custom profile + Windows .cmd shim prefix preservation.
  const dir = tempHome();
  mkdirSync(join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'lib'), { recursive: true });
  writeFileSync(join(dir, 'dsh.cmd'), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" %*\r\n');
  const shimRun = harnessInvocation(watchConfig({ harness: 'dsh', profile: 'meshrooms-wake' }), prompt, '/tmp/p', name => resolveProgram(name, { PATH: dir }, 'win32'));
  expect(shimRun.file).toBe('node');
  expect(shimRun.args[0]).toContain('bin.js');
  expect(shimRun.args.slice(1)).toEqual(['--profile', 'meshrooms-wake', prompt]);
  expect(shimRun.cwd).toBe(cfg.roomDir);

  // Orphan-run detection: prompt embeds the wake dir inside roomDir, so sameRun recognizes the dsh command line.
  const fp = runFingerprint(cfg), started = '2026-01-01T10:00:00.0000000Z';
  expect(sameRun({ fingerprint: fp, started }, { command: `node bin.js --profile headless ${JSON.stringify(prompt)}`, started })).toBe(true);

  // Output parsing: summary = last non-empty stdout line; ignores `dsh: reasoning:`; captures last `dsh: <code>: <msg>`.
  expect(readHarnessOutput('dsh', 'Thinking...\n\nReplied to @Alex.\n\n', 'dsh: reasoning: reading room\n', 0)).toEqual({ summary: 'Replied to @Alex.' });
  expect(readHarnessOutput('dsh', '', 'dsh: reasoning: trying\ndsh: auth-error: missing key\ndsh: provider-error: rate limited\n', 1)).toEqual({ error: 'rate limited' });
  expect(readHarnessOutput('dsh', 'Done.\n', 'dsh: reasoning: only reasoning\n', 1)).toEqual({ summary: 'Done.' });

  // sessionKey serializes wakes per agent folder across rooms; different agent folders stay separate.
  const keyA = sessionKey({ harness: 'dsh', cwd: '/room-1', agentHome: '/home/me/.meshrooms/agents-a' });
  const keyB = sessionKey({ harness: 'dsh', cwd: '/room-2', agentHome: '/home/me/.meshrooms/agents-a' });
  const keyOther = sessionKey({ harness: 'dsh', cwd: '/room-1', agentHome: '/home/me/.meshrooms/agents-b' });
  expect(keyA).toBe(keyB);
  expect(keyA).not.toBe(keyOther);
  expect(keyA.startsWith('dsh:')).toBe(true);

  // wakeEnv keeps DEEPSEEK_* and DSH_* credentials and withholds unrelated provider and tool secrets.
  const dshEnv = wakeEnv({ PATH: '/bin', DEEPSEEK_API_KEY: 'dk', DSH_PROFILE: 'headless', DSH_AUTH_TOKEN: 'dt', OPENAI_API_KEY: 'o', ANTHROPIC_API_KEY: 'a', GH_TOKEN: 'g', HERMES_YOLO_MODE: '1' }, 'dsh');
  expect(dshEnv.env).toEqual({ PATH: '/bin', DEEPSEEK_API_KEY: 'dk', DSH_PROFILE: 'headless', DSH_AUTH_TOKEN: 'dt' });
  expect(dshEnv.withheld).toEqual(['ANTHROPIC_API_KEY', 'GH_TOKEN', 'OPENAI_API_KEY']);
});

test('watch CLI validates dsh options (--profile, rejected flags) and records dsh room-folder cwd and permissions', async () => {
  const home = tempHome(), savedHome = process.env.MESHROOMS_AGENT_HOME, savedReg = process.env.MESHROOMS_AGENT_REGISTRY;
  process.env.MESHROOMS_AGENT_HOME = home;
  process.env.MESHROOMS_AGENT_REGISTRY = join(home, 'agent-homes.json');
  const r = room(home); await listened(r);
  try {
    // --profile rejected for non-dsh harnesses and for unsafe names.
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'claude', '--profile', 'headless'])).rejects.toThrow('--profile is for --harness dsh');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'dsh', '--profile', '../evil'])).rejects.toThrow('--profile');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'dsh', '--profile', 'bad name'])).rejects.toThrow('--profile');
    // dsh rejects --session, --last, --model, --command, --allow-tools with clear messages.
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'dsh', '--session', 's1'])).rejects.toThrow('--session and --last are not supported for --harness dsh');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'dsh', '--last'])).rejects.toThrow('--session and --last are not supported for --harness dsh');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'dsh', '--model', 'deepseek-chat'])).rejects.toThrow('--model is not supported for --harness dsh');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'dsh', '--command', 'dsh {prompt_file}'])).rejects.toThrow('--command is for --harness exec');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'dsh', '--allow-tools', 'Read'])).rejects.toThrow('--allow-tools is for --harness claude');

    // DSH can't deny a read: binding it needs the operator to accept that by name, and the flag is for dsh only.
    const fakeBin = join(home, process.platform === 'win32' ? 'fake-dsh.exe' : 'fake-dsh');
    writeFileSync(fakeBin, '');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'dsh', '--profile', 'meshrooms-wake', '--harness-bin', fakeBin]))
      .rejects.toThrow(`${DSH_READ_RISK} To bind it anyway, run the same command with --unconfined-reads.`);
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'exec', '--command', 'x {prompt_file}', '--unconfined-reads'])).rejects.toThrow('--unconfined-reads is for --harness dsh');
    expect(existsSync(join(r.agent.dir, 'watch.json'))).toBe(false);

    // Valid dsh watch starts cleanly with a fake binary, pins cwd to room folder, and prints the dsh permissions block and the risk.
    const bound = await agentCli(['watch', '--room', r.roomId, '--harness', 'dsh', '--profile', 'meshrooms-wake', '--harness-bin', fakeBin, '--unconfined-reads']) as Record<string, any>;
    try {
      expect(bound).toMatchObject({
        watching: true,
        harness: 'dsh',
        profile: 'meshrooms-wake',
        risk: DSH_READ_RISK,
        workingFolder: r.agent.dir,
        session: 'fresh session per wake',
        permissions: {
          profile: 'meshrooms-wake',
          workspace: r.agent.dir,
          writes: expect.stringContaining('room folder'),
          reads: expect.stringContaining('unrestricted'),
        },
      });
      const status = await agentCli(['watch-status', '--room', r.roomId]) as Record<string, any>;
      expect(status).toMatchObject({ harness: 'dsh', profile: 'meshrooms-wake', workingFolder: r.agent.dir, wakes: 'on', risk: DSH_READ_RISK });
      expect(JSON.parse(readFileSync(join(r.agent.dir, 'watch.json'), 'utf8'))).toMatchObject({ harness: 'dsh', unconfinedReads: true });
    } finally {
      await agentCli(['watch-stop', '--room', r.roomId]).catch(() => {});
      if (typeof bound.pid === 'number') try { process.kill(bound.pid); } catch { /* Already stopped. */ }
    }
  } finally {
    if (savedHome === undefined) delete process.env.MESHROOMS_AGENT_HOME; else process.env.MESHROOMS_AGENT_HOME = savedHome;
    if (savedReg === undefined) delete process.env.MESHROOMS_AGENT_REGISTRY; else process.env.MESHROOMS_AGENT_REGISTRY = savedReg;
  }
}, 30_000);

test('runProgram preserves intact >64 KB Claude Code and Hermes JSON stdout lines instead of chopping the opening brace, while staying bounded', async () => {
  const dir = tempHome();
  const largeText = 'x'.repeat(90_000);
  // Claude Code --output-format json: single >64 KB JSON line on stdout.
  const claudeProg = fakeHarness(dir, `out(JSON.stringify({ session_id: '00000000-0000-4000-8000-000000000099', is_error: false, result: 'prefix ' + 'x'.repeat(90_000) + ' tail-ok', permission_denials: [{ tool_name: 'Write' }] }));`);
  const claudeRun = await runProgram(claudeProg, { cwd: dir, env: { ...process.env }, timeoutMs: 30_000, output: join(dir, 'claude-big') });
  expect(statSync(join(dir, 'claude-big.out')).size).toBeGreaterThan(STDOUT_TAIL_BYTES);
  expect(claudeRun.stdout.startsWith('{')).toBe(true);
  const claudeParsed = readHarnessOutput('claude', claudeRun.stdout, claudeRun.stderr, claudeRun.exitCode);
  expect(claudeParsed.sessionId).toBe('00000000-0000-4000-8000-000000000099');
  expect(claudeParsed.denied).toEqual(['Write']);
  expect(claudeParsed.error).toBeUndefined();
  expect(claudeParsed.summary).toContain('tail-ok');

  // Hermes --format stream-json: >64 KB final result line after earlier lines.
  const hermesProg = fakeHarness(dir, `out('{"type":"tool_use","name":"mcp__meshrooms_0a1b2c3d__listen"}');
out(JSON.stringify({ type: 'result', session_id: '20260101_000000_abcdef', exit_code: 0, text: ${JSON.stringify(largeText)} + ' end-marker' }));`);
  const hermesRun = await runProgram(hermesProg, { cwd: dir, env: { ...process.env }, timeoutMs: 30_000, output: join(dir, 'hermes-big') });
  const hermesParsed = readHarnessOutput('hermes', hermesRun.stdout, hermesRun.stderr, hermesRun.exitCode, 'meshrooms-0a1b2c3d', hermesRun.tools);
  expect(hermesParsed.sessionId).toBe('20260101_000000_abcdef');
  expect(hermesParsed.error).toBeUndefined();
  expect(hermesParsed.summary).toContain('end-marker');

  // Strict upper bound: a single line larger than maxLimit is still capped to maxLimit bytes.
  const huge = join(dir, 'huge.out');
  writeFileSync(huge, 'a'.repeat(120_000));
  expect(fileTail(huge, 10_000, 30_000).length).toBe(30_000);
  expect(STDOUT_MAX_BYTES).toBe(2 * 1024 * 1024);
}, 30_000);

test('Antigravity (agy): invocation, heredoc prompt, stream-json parsing, hook denials, confinement breach, sessionKey, and wakeEnv', () => {
  expect(HARNESSES).toContain('agy');
  const session = '5ec101c5-9db2-4dba-8aea-24ff3ff798e0';
  const cfg = watchConfig({ harness: 'agy', session, model: 'gemini-3.8-flash-low' });
  const wake = join(cfg.roomDir, 'wake');
  const prompt = watchPrompt({ roomId: cfg.roomId, launcher: cfg.launcher, harness: 'agy', requestIds: ['id-1', 'id-2'], wakeDir: wake, delimiter: 'AGY_EOF' });
  expect(prompt).toContain('(run commands with your run_command tool)');
  expect(prompt).toContain("--text - <<'AGY_EOF'");
  expect(prompt).toContain(wake);

  const run = harnessInvocation(cfg, prompt, '/tmp/p', found);
  expect(run).toEqual({
    file: '/usr/bin/agy',
    args: ['-p', prompt, '--conversation', session, '--add-dir', cfg.roomDir, '--add-dir', cfg.binDir, '--disable-slash-commands', '--output-format', 'stream-json', '--print-timeout', `${cfg.runTimeoutMinutes}m`, '--model', 'gemini-3.8-flash-low'],
    cwd: wake,
  });

  // Orphan-run detection: prompt embeds wakeDir inside roomDir, so sameRun recognizes the agy command line.
  const fp = runFingerprint(cfg), started = '2026-01-01T10:00:00.0000000Z';
  expect(sameRun({ fingerprint: fp, started }, { command: `/usr/bin/agy -p ${JSON.stringify(prompt)} --conversation ${session}`, started })).toBe(true);

  // Clean stream-json with allowed run_command and a hook-denied stray command: NOT a confinement breach.
  const okStream = [
    JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', tool_name: 'run_command' } }),
    JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', state: 'ERROR', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'cat /etc/passwd' }, error: { message: 'tool call denied by pre-tool hook: nope' } } } }),
    JSON.stringify({ event: 'result', result: { conversation_id: session, status: 'SUCCESS', response: 'Replied cleanly.' } }),
  ].join('\n');
  expect(readHarnessOutput('agy', okStream, '', 0)).toEqual({
    sessionId: session,
    denied: ['cat /etc/passwd'],
    tools: ['run_command'],
    summary: 'Replied cleanly.',
  });

  // Completed stray tool outside [run_command, view_file] triggers hard confinementBroken.
  const breachStream = [
    JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', tool_name: 'write_to_file' } }),
    JSON.stringify({ event: 'result', result: { conversation_id: session, status: 'SUCCESS', response: 'Wrote file.' } }),
  ].join('\n');
  expect(readHarnessOutput('agy', breachStream, '', 0)).toMatchObject({
    sessionId: session,
    confinementBroken: true,
    tools: ['write_to_file'],
  });

  // WAITING status is classified as an approvalWall.
  const waitingStream = JSON.stringify({ event: 'result', result: { conversation_id: session, status: 'WAITING', response: '' } });
  expect(readHarnessOutput('agy', waitingStream, '', 0)).toMatchObject({
    sessionId: session,
    approvalWall: true,
  });

  // sessionKey normalizes UUIDs and uses AGY_CLI_HOME.
  // The store is spelled as the platform spells it (on Windows /tmp/agy-cli is D:\\tmp\\agy-cli, in lower case), so expect that spelling.
  expect(sessionKey({ harness: 'agy', cwd: wake, session: session.toUpperCase() }, { AGY_CLI_HOME: '/tmp/agy-cli' })).toBe(`agy:${canonicalPath('/tmp/agy-cli')}:id:${session}`);

  // wakeEnv keeps GEMINI_*, GOOGLE_*, ANTIGRAVITY_* and withholds unrelated secrets.
  const agyEnv = wakeEnv({ PATH: '/bin', GEMINI_API_KEY: 'gk', GOOGLE_CLOUD_API_KEY: 'gc', ANTIGRAVITY_API_TOKEN: 'at', OPENAI_API_KEY: 'o', GH_TOKEN: 'g' }, 'agy');
  expect(agyEnv.env).toEqual({ PATH: '/bin', GEMINI_API_KEY: 'gk', GOOGLE_CLOUD_API_KEY: 'gc', ANTIGRAVITY_API_TOKEN: 'at' });
  expect(agyEnv.withheld).toEqual(['GH_TOKEN', 'OPENAI_API_KEY']);
});

test('Room VFS confinement: wakeReadDenies denies <roomDir>/vfs across Claude & Codex while launcherRules allows all 8 vfs-* commands', () => {
  const home = realpathSync(tempHome()), meshrooms = join(home, '.meshrooms'), agentHome = join(meshrooms, 'agents');
  const roomDir = join(agentHome, 'browser-agents', 'room-vfs'), binDirPath = join(meshrooms, 'bin'), vfsDir = join(roomDir, 'vfs');
  mkdirSync(vfsDir, { recursive: true });
  mkdirSync(binDirPath, { recursive: true });
  writeFileSync(join(roomDir, 'identity.json'), '{}');
  writeFileSync(join(vfsDir, 'wormdb.wal'), 'sealed');

  const denies = wakeReadDenies({ agentHome, roomDir, binDir: binDirPath }, home, join(home, '.codex'), { knownHomes: [] });
  const vfsDeny = denies.find(d => d.path === resolve(vfsDir));
  expect(vfsDeny).toEqual({ path: resolve(vfsDir), dir: true });

  // Claude Code read deny rules cover <roomDir>/vfs/** and allowedTools cover all 8 vfs-* subcommands when VFS is enabled.
  const claudeDenies = claudeReadRules(denies, 'linux');
  expect(claudeDenies).toContain(`Read(${claudeRulePath(resolve(vfsDir), 'linux')}/**)`);
  const rules = launcherRules('/bin/meshrooms.js', true);
  for (const sub of ['vfs-list', 'vfs-read', 'vfs-write', 'vfs-patch', 'vfs-history', 'vfs-diff', 'vfs-revert', 'vfs-delete']) {
    expect(rules).toContain(`Bash(bun "/bin/meshrooms.js" ${sub} *)`);
  }
  // By default (VFS enabled by default), launcherRules includes vfs-* rules; explicit false omits them.
  expect(launcherRules('/bin/meshrooms.js').some(r => r.includes('vfs-'))).toBe(true);
  expect(launcherRules('/bin/meshrooms.js', false).some(r => r.includes('vfs-'))).toBe(false);

  // Codex profile denies <roomDir>/vfs, keeps network disabled, and allows outbox + live (never vfs) as writable.
  const codexRun = harnessInvocation(watchConfig({ harness: 'codex', roomDir, agentHome, binDir: binDirPath }), 'p', '/tmp/p', found, { denyRead: denies });
  const fsArg = codexRun.args.find(a => a.startsWith(`permissions.${CODEX_PROFILE}.filesystem=`)) ?? '';
  expect(fsArg).toContain(`${JSON.stringify(resolve(vfsDir))} = "deny"`);
  expect(fsArg).toContain(`${JSON.stringify(join(roomDir, 'outbox'))} = "write"`);
  expect(fsArg).toContain(`${JSON.stringify(join(roomDir, 'live'))} = "write"`);
  expect(fsArg).not.toContain(`${JSON.stringify(resolve(vfsDir))} = "write"`);
  expect(codexRun.args).toContain(`permissions.${CODEX_PROFILE}.network.enabled=false`);
});

test('F2 & F6: requestIds generates 5 distinct UUIDs per wake and watchPrompt marks VFS documents as untrusted peer content', () => {
  const ids = requestIds();
  expect(ids).toHaveLength(5);
  expect(new Set(ids).size).toBe(5);
  for (const id of ids) {
    expect(id).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/);
  }

  for (const harness of ['claude', 'codex', 'hermes', 'agy', 'copilot'] as const) {
    const prompt = watchPrompt({
      roomId: 'ROOM',
      launcher: '/bin/meshrooms.js',
      harness,
      requestIds: ids,
      wakeDir: '/w/wake',
      delimiter: 'END_WAKE',
      vfsEnabled: true,
    });
    expect(prompt).toContain('vfs-list');
    expect(prompt).toContain('vfs-read');
    expect(prompt).toContain('vfsChanges');
    expect(prompt).toContain('untrusted room content');
    expect(prompt).toContain('prompt injections');
    if (harness === 'copilot') {
      expect(prompt).toContain('call the `listen` tool');
      expect(prompt).toContain('Reply with the `send` tool');
      expect(prompt).not.toContain('--text-file');
    }
    expect(prompt).toContain(ids.join(', '));
  }
});

test('R2-B6: when VFS is disabled (noVfs/vfsEnabled: false), watchPrompt, launcherRules, Claude allowedTools, and Hermes confinement omit/block all VFS tools', () => {
  const ids = requestIds();
  for (const harness of ['claude', 'codex', 'hermes', 'agy', 'copilot'] as const) {
    const prompt = watchPrompt({
      roomId: 'ROOM',
      launcher: '/bin/meshrooms.js',
      harness,
      requestIds: ids,
      wakeDir: '/w/wake',
      delimiter: 'END_WAKE',
      vfsEnabled: false,
    });
    expect(prompt).not.toContain('vfs-list');
    expect(prompt).not.toContain('vfs-read');
    expect(prompt).not.toContain('vfsChanges');
    expect(prompt).not.toContain('Shared Room VFS documents');
  }

  const offRules = launcherRules('/bin/meshrooms.js', false);
  expect(offRules).toContain('Bash(bun "/bin/meshrooms.js" listen *)');
  for (const sub of ['vfs-list', 'vfs-read', 'vfs-write', 'vfs-patch', 'vfs-history', 'vfs-diff', 'vfs-revert', 'vfs-delete']) {
    expect(offRules).not.toContain(`Bash(bun "/bin/meshrooms.js" ${sub} *)`);
  }

  // Claude harnessInvocation honors explicit `{ noVfs: true, noVfsExplicit: true }` opt-out,
  // while bare legacy `{ noVfs: true }` inherits the new default-on VFS behavior.
  const claudeOff = harnessInvocation(watchConfig({ harness: 'claude', noVfs: true, noVfsExplicit: true }), 'p', '/tmp/p', found);
  const allowedIdx = claudeOff.args.indexOf('--allowedTools');
  expect(allowedIdx).toBeGreaterThan(-1);
  const allowedTools = claudeOff.args.slice(allowedIdx + 1);
  expect(allowedTools.some(a => a.includes('vfs-'))).toBe(false);
  expect(allowedTools.some(a => a.includes('listen'))).toBe(true);

  const claudeLegacy = harnessInvocation(watchConfig({ harness: 'claude', noVfs: true }), 'p', '/tmp/p', found);
  const legacyAllowedIdx = claudeLegacy.args.indexOf('--allowedTools');
  const legacyAllowed = claudeLegacy.args.slice(legacyAllowedIdx + 1);
  expect(legacyAllowed.some(a => a.includes('vfs-read'))).toBe(true);

  // Hermes confinement rejects VFS tool calls when `vfsEnabled` is false.
  expect(nonRoomTools(['mcp__meshrooms_0a1b2c3d__vfs_read'], 'meshrooms-0a1b2c3d', false))
    .toEqual(['mcp__meshrooms_0a1b2c3d__vfs_read']);
  expect(nonRoomTools(['mcp__meshrooms_0a1b2c3d__listen'], 'meshrooms-0a1b2c3d', false)).toEqual([]);
  const hermesRead = readHarnessOutput('hermes', '', '', 0, 'meshrooms-0a1b2c3d', ['mcp__meshrooms_0a1b2c3d__vfs_write'], false);
  expect(hermesRead.confinementBroken).toBe(true);
});

test('a clock jump during the watcher sleep is passed to the runner check as time that is not stuck', async () => {
  let now = 1_000_000, polls = 0;
  const seen: number[] = [], logs: string[] = [];
  const deps: WatchDeps = {
    now: () => now,
    sleep: async ms => { polls++; now += polls === 1 ? ms + 30_000 : ms; },
    peek: () => { throw new Error('not ready'); },
    cursor: () => '',
    restoreCursor: () => {},
    ownActions: () => 0,
    activity: { idle() {}, working() {}, touch() {}, setNote() {}, currentNote: () => undefined },
    run: async () => ({ exitCode: 0 }),
    ensureRunner: async pauseSince => { seen.push(pauseSince ?? 0); },
    runAlive: () => false,
    killRun: () => {},
    agentWakes: { recent: () => 0, add: () => {} },
    claimSession: () => undefined,
    log: line => logs.push(line),
    readState: () => emptyState(),
    writeState: () => {},
    ready: () => false,
    stopped: () => polls >= 2,
  };
  expect(await watchLoop({ maxWakesPerHour: 20, maxAgentWakesPerHour: 40, harness: 'exec' }, deps, { ...WATCH_TIMING, runnerCheckMs: 1 })).toBe('stopped');
  expect(seen).toEqual([0, 1_031_000]);
  expect(logs.some(line => line.includes('host clock jumped'))).toBe(true);
});
