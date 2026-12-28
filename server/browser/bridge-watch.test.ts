import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { Floor } from '../../src/collab';
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDecision } from '../../src/browser/decisions';
import {
  CLAIM_NOTE, LISTEN_POLL_MS, LISTEN_TIMING, claimBrowser, listenRemembering, noteDropped, outboxProblem, peekWork, queuedMaySpeak, sendBrowser, takeDropped, validMessageWork,
} from '../browser-agent';
import { claimIssueTask, releaseIssueTask } from '../github-issues';
import { START_SETTLE_MS, agentCli, iso, runnerOwner, startFromNow } from '../agent-cli';
import { PAUSED_NOTE, TOOL_SCAN_INTERVAL_MS, WATCH_TIMING, emptyState, readHarnessOutput, watchLoop, type WatchDeps } from '../agent-watch';
import { after, alex, cleanupWatchDirs, config, deps, deviceId, harness, ledger, listenWork, listened, other, replies, room, roster, tempHome, wren, type Listened, type Room } from './bridge-watch-kit';

const savedListenPollMs = LISTEN_TIMING.pollMs;
beforeEach(() => { LISTEN_TIMING.pollMs = 10; });
afterEach(() => { LISTEN_TIMING.pollMs = savedListenPollMs; cleanupWatchDirs(); });

/** Scaled polling/heartbeat for multi-minute fake-clock watchLoop tests that do not assert heartbeat cadence. */
const fastPoll = { ...WATCH_TIMING, pollMs: 10_000, heartbeatMs: 300_000 };

test('watch production timeout defaults stay unchanged', () => {
  expect(WATCH_TIMING).toEqual({
    pollMs: 1_000,
    heartbeatMs: 15_000,
    runnerCheckMs: 60_000,
    backoffMs: 30_000,
    maxNoProgress: 3,
    busyRetryMs: 5 * 60_000,
    pausedRetryMs: 15 * 60_000,
    runTimeoutMs: 20 * 60_000,
    orphanGraceMs: 60_000,
    maxOffers: 2,
  });
  expect(TOOL_SCAN_INTERVAL_MS).toBe(2_000);
  expect(LISTEN_POLL_MS).toBe(500);
  expect(savedListenPollMs).toBe(500);
});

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
    await listenRemembering(r.agent, 0.05); // Establishes the saved cursors, like an agent that listened before.
    happen(r);
    const cursor = r.cursor(), activity = JSON.stringify(r.agent.activity());
    const peek = peekWork(r.agent);
    expect({ name, work: peek.work }).toEqual({ name, work: expected });
    // Peeking twice changes nothing: no cursor saved, no activity recorded.
    expect(peekWork(r.agent)).toEqual(peek);
    expect(r.cursor()).toBe(cursor);
    expect(JSON.stringify(r.agent.activity())).toBe(activity);
    const listened = await listenRemembering(r.agent, 0.05) as Listened;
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
  const listened = await listenRemembering(asked.agent, 0.05) as Listened;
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
  await listenRemembering(r.agent, 0.05);
  const ask = r.say('Who has the latest logo?'), named = r.say('@Wren the logo please');
  // Unclaimed, listen hands it over with the note to claim it first; a message naming Wren needs no claim.
  const heard = await listenRemembering(r.agent, 0.05) as Listened & { claim?: { messages: string[]; note: string } };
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
  const quiet = await listenRemembering(r.agent, 0.05) as Listened & { cursor?: string };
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

test('a mention wakes the harness once, which reads and replies; its own reply does not wake it again', async () => {
  const r = room(); await listened(r);
  const mention = r.say('@Wren can you look?');
  const h = harness(r), state = { value: emptyState() };
  expect(await watchLoop(config(), deps(r, h, { until: after(h, 600), state }), fastPoll)).toBe('stopped');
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
  await watchLoop(config(), deps(r, h, { until: after(h, 600) }), fastPoll);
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
  expect(await watchLoop(config(), deps(r, h, { until: after(h, 600), state, logs }), fastPoll)).toBe('stopped');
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
  expect(await watchLoop(config(), deps(r, h, { until: after(h, 2400), state, logs }), fastPoll)).toBe('stopped');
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
  expect(await watchLoop(config(), withStray, fastPoll)).toBe('stopped');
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
  expect(await watchLoop(config(), withWall, fastPoll)).toBe('stopped');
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
  expect(await watchLoop(config(), drifted, fastPoll)).toBe('stopped');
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
  expect(await watchLoop(config(), withWall, fastPoll)).toBe('stopped');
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
  await watchLoop(config(), deps(r, h, { until: after(h, 600), logs }), fastPoll);
  expect(h.runs.map(run => run.addressed)).toEqual([[mention], [mention]]);
  expect(replies(r, mention)).toBe(1);
  expect(logs.some(line => line.includes('offered again'))).toBe(true);
  // Failing on the same work again, it is not offered a third time.
  const again = room(); await listened(again);
  const stuck = again.say('@Wren and this one?');
  const g = harness(again, { exitCode: () => 1 }), glogs: string[] = [], gstate = { value: emptyState() };
  await watchLoop(config(), deps(again, g, { until: after(g, 900), logs: glogs, state: gstate }), fastPoll);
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
  await watchLoop(config(3), deps(r, h, { until: after(h, 1800), state }), fastPoll);
  expect(h.runs).toHaveLength(3);
  expect(state.value.capped).toBe(true);
  expect(r.agent.activity()?.note).toContain('limit reached');
  await watchLoop(config(3), deps(r, h, { until: after(h, 3600), state }), fastPoll);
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
    await watchLoop(config(20, 5), deps(r, h, { until: after(h, 900), agentWakes: shared }), fastPoll);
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
  await watchLoop(config(), crashing, fastPoll);
  state.value = onDisk;
  expect(first.runs.map(run => run.addressed)).toEqual([[mention]]);
  expect(state.value.activeRun).toEqual({ pid: 4242, startedAt: expect.any(Number) });
  expect(state.value.lastResult).toBeUndefined();
  // The next watcher finds the mention behind the cursor: it does not wake the harness for it again.
  const second = harness(r);
  second.clock.now = first.clock.now;
  await watchLoop(config(), deps(r, second, { until: after(second, 600), state }), fastPoll);
  expect(second.runs).toHaveLength(0);
  expect(state.value.activeRun).toBeUndefined();
  // Work that arrived while it was down is handled once.
  const pending = r.say('@Wren and the tests?');
  const third = harness(r);
  third.clock.now = second.clock.now;
  await watchLoop(config(), deps(r, third, { until: after(third, 600), state }), fastPoll);
  expect(third.runs.map(run => run.addressed)).toEqual([[pending]]);
  expect(replies(r, mention)).toBe(1);
}, 30_000);

test('a restarted watcher waits for the run its predecessor started, so two runs never overlap', async () => {
  const r = room(); await listened(r);
  r.say('@Wren can you check the build?');
  const h = harness(r), state = { value: { ...emptyState(), activeRun: { pid: 777, startedAt: h.clock.now } } }, killed: number[] = [];
  const endsAt = h.clock.now + 90_000;
  await watchLoop(config(), deps(r, h, { until: after(h, 600), state, runAlive: pid => pid === 777 && h.clock.now < endsAt, killed }), fastPoll);
  expect(h.runs).toHaveLength(1);
  expect(h.runs[0].at).toBeGreaterThanOrEqual(endsAt);
  expect(killed).toEqual([]);
});

test('an orphaned run is waited for only as long as a run may take, then stopped with everything it started', async () => {
  const r = room(); await listened(r);
  r.say('@Wren can you check the build?');
  const h = harness(r), state = { value: { ...emptyState(), activeRun: { pid: 777, startedAt: h.clock.now } } }, killed: number[] = [];
  const timing = { ...fastPoll, runTimeoutMs: 120_000, orphanGraceMs: 30_000 };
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
  await watchLoop(config(), deps(s, g, { until: after(g, 60), state: { value: { ...emptyState(), activeRun: { pid: 778, startedAt: g.clock.now } } }, runAlive: () => false, killed: gkilled }), fastPoll);
  expect(gkilled).toEqual([]);
  expect(g.runs[0].at).toBeLessThan(g.clock.now);
}, 60_000);

test('one wake at a time per harness session: a session another room is resuming waits', async () => {
  const r = room(); await listened(r);
  const mention = r.say('@Wren can you look?');
  const h = harness(r), logs: string[] = [], start = h.clock.now;
  // Another room's wake holds the session for the first 45 seconds.
  await watchLoop(config(), deps(r, h, { until: after(h, 120), logs, claim: () => h.clock.now >= start + 45_000 }), { ...WATCH_TIMING, pollMs: 5_000, heartbeatMs: 300_000 });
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
  expect(await watchLoop(config(20), d, fastPoll)).toBe('stopped');
  expect(h.runs.map(run => run.addressed)).toEqual([[mention]]);
  expect(state.value.paused).toBeUndefined();
  expect(state.value.wakes).toHaveLength(3);
  expect(logs.filter(line => line.includes('open elsewhere'))).toHaveLength(2);
  expect(r.agent.activity()?.note).toBeUndefined();
}, 60_000);

const pinned = '0190a000-0000-7000-8000-00000000000a';
const locked = 'Error: thread/resume: thread/resume failed: thread ' + pinned + ' already has an active writer (code -32600)\n';
const refused = { exitCode: 1, ...readHarnessOutput('codex', '', locked, 1) };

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
      if (reason === 'read') await listenRemembering(r.agent, 0.05);
      if (reason === 'answered') r.say('done', wren, id);
      if (reason === 'deadline') h.clock.now += WATCH_TIMING.runTimeoutMs;
      return { ...refused, timedOut: reason === 'timeout' };
    };
    await watchLoop({ ...config(), harness: 'codex', session: reason === 'mismatch' ? crypto.randomUUID() : pinned,
      codexDelivery: reason === 'desktop' ? 'desktop' : 'headless' }, d);
    expect([reason, calls]).toEqual([reason, reason === 'twice' ? 2 : 1]);
  }
});

test('a mention in another room never wakes this room\'s watcher', async () => {
  const home = tempHome();
  const here = room(home), elsewhere = room(home);
  await listened(here); await listened(elsewhere);
  elsewhere.say('@Wren can you look at this one?');
  const h = harness(here);
  await watchLoop(config(), deps(here, h, { until: after(h, 600) }), fastPoll);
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
  await watchLoop(config(), d, fastPoll);
  expect(h.runs).toHaveLength(1);
  expect(h.runs[0].at).toBeGreaterThanOrEqual(1_000_000 + 60_000);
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

test('H-1: hard pause never sets backoffUntil to MAX_SAFE_INTEGER and watch-status handles hard pause and legacy out-of-range timestamps without throwing', async () => {
  const r = room(); await listened(r);
  r.say('@Wren breach');
  const h = harness(r, { reads: false });
  const state = { value: emptyState() };
  const withBreach = { ...deps(r, h, { until: after(h, 4 * WATCH_TIMING.pausedRetryMs / 1000), state }),
    run: async (onStart: (pid: number) => void) => ({ ...(await h.run(onStart)), confinementBroken: true }) };
  await watchLoop(config(), withBreach, fastPoll);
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

test('a clock jump during the watcher sleep is passed to the runner check as time that is not stuck', async () => {
  let now = 1_000_000, polls = 0;
  const seen: number[] = [], logs: string[] = [];
  const d: WatchDeps = {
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
  expect(await watchLoop({ maxWakesPerHour: 20, maxAgentWakesPerHour: 40, harness: 'exec' }, d, { ...WATCH_TIMING, runnerCheckMs: 1 })).toBe('stopped');
  expect(seen).toEqual([0, 1_031_000]);
  expect(logs.some(line => line.includes('host clock jumped'))).toBe(true);
});
