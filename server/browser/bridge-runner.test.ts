/** The runner's pass loop: deadlines, the live-session look, renames, outbox delivery, pauses and status polls. */
import { expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildBridgeProcessSpec, listenNotes, repairRunner, roomServiceReport, runnerHealth, runnerReport } from '../agent-cli';
import { runnerMemoryCheck } from '../runner-memory';
import {
  CONNECTING_POLL_MS, PENDING_PROFILE, RUNNER_ALIVE, RUNNER_HEARTBEAT_MS, RUNNER_STALE_MS, RUNNER_STUCK_MS, RunnerWedged, SESSION_PROBE_MS, SETTINGS_REFRESH_MS, STALL_POLL_BACKOFF_MAX_MS, outboxProblem, runBridge, runnerStopped,
  runnerStuck, runnerTrouble, serviceSilence, settleWithin, stuckFor, within,
} from '../browser-agent';
import { PAUSE_GAP_MS, PAUSE_WALL_BACKSTOP_MS, createPauseGrace, pauseExcess, stalledTransport } from '../pause-clock';
import { mentionedIds } from '../../src/collab';
import { roomId, alex, wren, members, room, fakeRepairs, useTempDirs, deviceKey } from './bridge-runner-kit';

useTempDirs();

test('an idle runner never asks the uncached reader for the transcript just to check deliveries', async () => {
  const r = room();
  const stop = new AbortController();
  let passes = 0, reads = 0;
  const messages = r.agent.messages.bind(r.agent);
  r.agent.messages = () => { reads++; return messages(); };
  const queued = r.queue('one newly signed message');
  await runBridge(r.agent, () => {}, {
    signal: stop.signal, relay: false, bridgeVersions: async () => undefined,
    pause: async () => { if (++passes >= 10) stop.abort(); },
  });
  expect(messages().some(m => m.packet.body.id === queued)).toBe(true);
  expect(reads).toBe(0);
});

test('runner checks use the latest floor and load the transcript only when the rule needs it', () => {
  const { agent } = room();
  const settings = join(agent.dir, 'settings.json');
  const item = { id: crypto.randomUUID(), text: 'reply' };
  const body = { kind: 'message' as const, id: crypto.randomUUID(), roomId, memberId: alex, deviceId: 'a'.repeat(64), text: '@Wren please check', at: 1 };
  const stored = [{ packet: { body, signature: 'x' }, targets: [], receipts: [] }];
  let reads = 0;
  const read = () => { reads++; return stored; };
  writeFileSync(settings, JSON.stringify({ floor: 'open' }));
  expect(outboxProblem(agent, wren, item, read)).toBeUndefined();
  expect(reads).toBe(0);
  writeFileSync(settings, JSON.stringify({ floor: 'humans-first' }));
  expect(outboxProblem(agent, wren, item, read)).toContain('nothing in this room addressed');
  expect(outboxProblem(agent, wren, { ...item, replyTo: body.id }, read)).toBeUndefined();
  expect(reads).toBe(1);
  expect(outboxProblem(agent, wren, { ...item, replyTo: body.id }, () => [])).toContain('nothing in this room addressed');
  writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify(stored));
  expect(agent.view(read).messages).toEqual(agent.view().messages);
});

test('production runner timeout defaults stay unchanged', () => {
  expect(SETTINGS_REFRESH_MS).toBe(5_000);
  expect(SESSION_PROBE_MS).toBe(5_000);
  expect(CONNECTING_POLL_MS).toBe(10_000);
  expect(RUNNER_HEARTBEAT_MS).toBe(1_000);
});

test('files saved every pass are written only when they change, and settings.json is kept fresh for doctor', async () => {
  let title = 'First';
  const status = () => Promise.resolve({ roomId, memberId: wren, ownerId: alex, epoch: 'one', title, members, devices: [],
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true } });
  const r = room({ status });
  const membersFile = join(r.agent.dir, 'members.json'), settingsFile = join(r.agent.dir, 'settings.json');
  const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
  const stop = new AbortController();
  const refreshMs = 1_000;
  const running = runBridge(r.agent, () => {}, { signal: stop.signal, relay: false, bridgeVersions: async () => undefined, pause: r.pause, settingsRefreshMs: refreshMs });
  await r.until(() => { try { return read(membersFile).title === 'First' && typeof read(settingsFile).checkedAt === 'number'; } catch { return false; } });
  // Marked on disk: a pass that rewrote either file would drop the mark.
  writeFileSync(membersFile, JSON.stringify({ ...read(membersFile), mark: true }));
  writeFileSync(settingsFile, JSON.stringify({ ...read(settingsFile), mark: true }));
  const polls = r.state.polls;
  await r.until(() => r.state.polls >= polls + 3);
  expect(read(membersFile).mark).toBe(true);
  expect(read(settingsFile).mark).toBe(true);
  // A change is written at the next pass.
  title = 'Second';
  await r.until(() => read(membersFile).title === 'Second');
  expect(read(membersFile).mark).toBeUndefined();
  // settings.json, unchanged, is still written again within settingsRefreshMs, so its checkedAt stays fresh.
  const before = read(settingsFile).checkedAt;
  await r.until(() => read(settingsFile).mark === undefined);
  expect(read(settingsFile).checkedAt).toBeGreaterThan(before);
  expect(Date.now() - read(settingsFile).checkedAt).toBeLessThan(refreshMs + 2_000);
  stop.abort();
  await running;
}, 30_000);

test('room runners keep the baseline compiler and respect an explicit operator preference', () => {
  const { agent } = room();
  const target = { script: '/bin/meshrooms.js' };
  const spec = (verb: 'run' | 'person-run' | 'watch-run', env = {}) => buildBridgeProcessSpec(agent, target, verb, env);
  for (const verb of ['run', 'person-run'] as const) {
    expect(spec(verb).env.BUN_JSC_useDFGJIT).toBe('false');
    expect(spec(verb).env.BUN_JSC_thresholdForJITAfterWarmUp).toBe('40000');
    expect(spec(verb, { BUN_JSC_thresholdForJITAfterWarmUp: '800' }).env.BUN_JSC_thresholdForJITAfterWarmUp).toBe('800');
    expect(spec(verb).env.BUN_JSC_useJIT).toBeUndefined();
    expect(spec(verb, { BUN_JSC_useDFGJIT: 'true' }).env.BUN_JSC_useDFGJIT).toBe('true');
    expect(spec(verb, { BUN_JSC_useDFGJIT: 'true' }).env.BUN_JSC_thresholdForJITAfterWarmUp).toBeUndefined();
  }
  expect(spec('watch-run').env.BUN_JSC_useDFGJIT).toBeUndefined();
  expect(spec('watch-run').env.BUN_JSC_thresholdForJITAfterWarmUp).toBeUndefined();
});

test('memory checks between passes skip busy and small heaps, back off and adapt to retained room state', () => {
  const mib = 1024 * 1024;
  let at = 0, heap = 8, cpu = 0, collections = 0;
  const check = runnerMemoryCheck({
    now: () => at, cpuMs: () => cpu, bytes: () => heap * mib,
    collect: () => { collections++; heap = 40; },
  });
  check();
  at += 20_000; check();
  expect(collections).toBe(0);
  heap = 90; cpu += 15_000; at += 20_000; check();
  expect(collections).toBe(0);
  at += 20_000; check();
  expect(collections).toBe(1);
  heap = 100; at += 30_000; check();
  expect(collections).toBe(1);
  heap = 43; at += 150_000; check();
  expect(collections).toBe(1);
  heap = 90; at += 20_000; check();
  expect(collections).toBe(2);
});

test('a bounded wait says whether work settled in time, without cancelling it or leaving a late rejection unhandled', async () => {
  expect(await within(Promise.resolve(), 1_000)).toBe(true);
  expect(await within(Promise.reject(new Error('no')), 1_000)).toBe(true);
  expect(await within(new Promise(() => {}), 30)).toBe(false);
  let fail!: (error: Error) => void;
  const late = new Promise<number>((_, reject) => { fail = reject; });
  const results = await settleWithin([Promise.resolve(1), late, new Promise<number>(() => {})], 30);
  expect(results).toEqual([{ status: 'fulfilled', value: 1 }, undefined, undefined]);
  // Rejected after its wait was given up: handled, so the runner never dies of an unhandled rejection.
  fail(new Error('too late'));
  await Bun.sleep(10);
});

// The steps below never finish, so the deadlines race nothing: each only decides when the pass stops waiting.
test('a pass step that never finishes is cut off by its deadline, reported once, not started again, and the loop keeps coming round', async () => {
  let profiles = 0;
  const r = room({ answer: async action => { if (action === 'profile') { profiles++; return new Promise(() => {}); } return {}; } });
  writeFileSync(join(r.agent.dir, PENDING_PROFILE), JSON.stringify({ model: 'test-model' }));
  const logs: string[] = [];
  const bridge = runBridge(r.agent, line => logs.push(line), { deadlines: { profile: 100 }, heartbeatMs: 100, pause: r.pause }).catch(error => error);
  try {
    await r.until(() => profiles === 1);
    const hung = Date.now(), before = r.state.polls;
    // Without the deadline the pass would wait on the profile report forever, and the device would drop out of the room.
    await r.until(() => r.state.polls >= before + 5);
    expect(logs.filter(line => line.includes('profile did not finish within 0.1 s'))).toHaveLength(1);
    expect(profiles).toBe(1);
    // Its proof says the loop still comes round and the room service answers.
    await r.until(() => r.proof().loopAt > hung && r.proof().polledAt > hung);
    const proof = r.proof();
    expect(proof.pid).toBe(process.pid);
    expect(proof.failingSince).toBeUndefined();
    expect(runnerTrouble(r.agent, 0)).toBeUndefined();
  } finally { r.state.closed = true; }
  expect(String(await bridge)).toContain('closed by its host');
}, 40_000);

test('the runner asks every few seconds whether the live session still runs; a look that fails is logged and asked again, and the loop keeps coming round', async () => {
  const lookAt: number[] = [];
  const r = room(), logs: string[] = [];
  const probeMs = 500;
  const bridge = runBridge(r.agent, line => logs.push(line), {
    pause: r.pause, sessionProbeMs: probeMs, heartbeatMs: 50,
    sessionGone: () => { lookAt.push(Date.now()); if (lookAt.length === 1) throw new Error('lease unreadable'); return undefined; },
  }).catch(error => error);
  try {
    await r.until(() => lookAt.length >= 1);
    const before = r.state.polls;
    expect(logs.filter(line => line.includes('session check: lease unreadable'))).toHaveLength(1);
    await r.until(() => r.state.polls >= before + 3);
    // Not on every tick: the next look comes sessionProbeMs later.
    await r.until(() => lookAt.length >= 2);
    expect(lookAt[1]! - lookAt[0]!).toBeGreaterThanOrEqual(probeMs - 80);
    expect(logs.filter(line => line.includes('session check'))).toHaveLength(1);
  } finally { r.state.closed = true; }
  expect(String(await bridge)).toContain('closed by its host');
}, 40_000);

test('an agent renamed in the room takes the new name from the next status: its members file, mentions and own participant follow, the old @name stops matching', async () => {
  const renamed = members.map(m => m.id === wren ? { ...m, name: 'Scout' } : m);
  let current = members;
  const r = room({ status: () => ({ roomId, memberId: wren, ownerId: alex, epoch: 'one', members: current, devices: [], settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true } }) as unknown as Promise<unknown> });
  const logs: string[] = [];
  const bridge = runBridge(r.agent, line => logs.push(line), { pause: r.pause }).catch(error => error);
  const nameOnDisk = () => JSON.parse(readFileSync(join(r.agent.dir, 'members.json'), 'utf8')).members.find((m: { id: string }) => m.id === wren).name as string;
  const me = () => r.agent.view().participants.find(p => p.id === wren)!;
  try {
    await r.until(() => r.state.polls >= 2);
    expect(nameOnDisk()).toBe('Wren');
    expect(mentionedIds('@Wren hello', r.agent.view().participants)).toEqual([wren]);

    current = renamed;
    await r.until(() => nameOnDisk() === 'Scout');
    // The agent's own participant, and so every rule that matches by name, uses the new name from then on.
    expect(me()).toMatchObject({ name: 'Scout', role: 'agent', state: 'local' });
    expect(mentionedIds('@Scout hello', r.agent.view().participants)).toEqual([wren]);
    expect(mentionedIds('@agents hello', r.agent.view().participants)).toEqual([wren]);
    expect(mentionedIds('@Wren hello', r.agent.view().participants)).toEqual([]);
    // What it said under the old name is still its own: messages point at the member, not at a name.
    expect(r.agent.members().memberId).toBe(wren);
  } finally { r.state.closed = true; }
  expect(String(await bridge)).toContain('closed by its host');
}, 40_000);

test("an agent's runner records whether each device in the room is online, so attachments can say whether a file's holder is reachable", async () => {
  // Device records whose id is their key's hash (any other is dropped as the service's invention, roster-trust.ts).
  const r = room({ status: () => ({ roomId, memberId: wren, ownerId: alex, epoch: 'one', members, devices, settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true } }) as unknown as Promise<unknown> });
  const [one, two] = [await deviceKey(r.agent, true), await deviceKey(r.agent, true)];
  const devices = [{ id: one.id, publicKey: one.publicKey, memberId: alex, session: 'live' }, { id: two.id, publicKey: two.publicKey, memberId: alex }];
  const bridge = runBridge(r.agent, () => {}, { pause: r.pause }).catch(error => error);
  try {
    await r.until(() => r.agent.members().devices.length === 2);
    // Only whether it is online is kept, never the session itself.
    expect(r.agent.members().devices).toEqual([{ id: one.id, publicKey: one.publicKey, memberId: alex, online: true }, { id: two.id, publicKey: two.publicKey, memberId: alex, online: false }]);
  } finally { r.state.closed = true; }
  expect(String(await bridge)).toContain('closed by its host');
}, 40_000);

test('an outbox delivery the pass stops waiting for is never run twice: each message is signed and stored once, and none is lost', async () => {
  const r = room(), logs: string[] = [];
  let release!: () => void, signed = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const sign = r.agent.sign.bind(r.agent);
  (r.agent as unknown as { sign: (value: unknown) => Promise<string> }).sign = async value => {
    if ((value as { kind?: string })?.kind === 'message') { signed++; await gate; }
    return sign(value);
  };
  const first = r.queue('First, held up while signing');
  const bridge = runBridge(r.agent, line => logs.push(line), { deadlines: { outbox: 100, decisions: 100 }, pause: r.pause }).catch(error => error);
  try {
    await r.until(() => signed === 1);
    const before = r.state.polls;
    const second = r.queue('Second, queued while the first is stuck');
    await r.until(() => r.state.polls >= before + 5);
    // The pass moved on and kept polling; the stuck delivery was not started again, so nothing was signed twice.
    expect(logs.filter(line => line.includes('outbox did not finish within 0.1 s'))).toHaveLength(1);
    expect(signed).toBe(1);
    // Both are still in the outbox, the durable queue: nothing is lost while the delivery hangs.
    expect(r.outbox()).toHaveLength(2);
    expect(r.stored(first)).toBe(0);
    release();
    await r.until(() => r.outbox().length === 0);
    const settled = r.state.polls;
    await r.until(() => r.state.polls >= settled + 5);
    expect(r.stored(first)).toBe(1);
    expect(r.stored(second)).toBe(1);
    expect(signed).toBe(2);
  } finally { release(); r.state.closed = true; }
  expect(String(await bridge)).toContain('closed by its host');
}, 40_000);

test('a step that never finishes stops the runner, so a fresh one takes over, and its message stays queued', async () => {
  const r = room(), logs: string[] = [];
  const sign = r.agent.sign.bind(r.agent);
  (r.agent as unknown as { sign: (value: unknown) => Promise<string> }).sign = value => (value as { kind?: string })?.kind === 'message' ? new Promise(() => {}) : sign(value);
  const id = r.queue('Never signed');
  const error = await runBridge(r.agent, line => logs.push(line), { deadlines: { outbox: 50, wedged: 200 }, heartbeatMs: 40, pause: r.pause }).catch(caught => caught);
  expect(error).toBeInstanceOf(RunnerWedged);
  expect(logs.some(line => line.includes('outbox has not finished') && line.includes('fresh runner'))).toBe(true);
  expect(r.outbox()).toHaveLength(1);
  expect(r.stored(id)).toBe(0);
  // Its ticker is stopped: the proof no longer moves (the ticker ran every 40 ms; 180 ms would have rewritten it).
  const at = r.proof().at;
  await Bun.sleep(180);
  expect(r.proof().at).toBe(at);
}, 30_000);

test('a room service that fails or never answers is recorded as such, and the runner carries on rather than being taken for stuck', async () => {
  let failing: 'rejected' | 'error' | 'hang' | undefined = 'rejected';
  const r = room({ status: () => failing === 'rejected' ? Promise.reject(Object.assign(new Error('Too many requests.'), { status: 429 }))
    : failing === 'error' ? Promise.reject(new Error('fetch failed')) : failing === 'hang' ? new Promise(() => {}) : undefined });
  const bridge = runBridge(r.agent, () => {}, { deadlines: { poll: 100 }, heartbeatMs: 40, pause: r.pause }).catch(error => error);
  try {
    // The service answered, with a rejection: its HTTP status is recorded, so this is never taken for a cut-off runner.
    await r.until(() => r.state.polls >= 3 && serviceSilence(r.proof())?.status === 429);
    const since = r.proof().failingSince;
    // The request itself fails: no status, a transport failure.
    failing = 'error';
    await r.until(() => serviceSilence(r.proof())?.failure === 'fetch failed');
    expect(serviceSilence(r.proof())?.status).toBeUndefined();
    expect(r.proof().failingSince).toBe(since);
    // A poll that never answers is cut off too, so the loop still comes round; the outage keeps its first moment.
    failing = 'hang';
    await r.until(() => (serviceSilence(r.proof())?.failure ?? '').includes('did not answer within 0.1 s'));
    expect(r.proof().failingSince).toBe(since);
    expect(r.proof().polledAt).toBeUndefined();
    expect(runnerTrouble(r.agent, 0)).toBeUndefined();
    // The service answers again: the outage is over.
    failing = undefined;
    await r.until(() => typeof r.proof().polledAt === 'number' && r.proof().failingSince === undefined);
  } finally { r.state.closed = true; failing = undefined; }
  expect(String(await bridge)).toContain('closed by its host');
}, 40_000);

test('only a loop that stopped coming round counts against a runner: an outage of the room service never does', () => {
  const r = room(), now = Date.now(), prove = (proof: object) => writeFileSync(join(r.agent.dir, RUNNER_ALIVE), JSON.stringify({ pid: process.pid, at: now, ...proof }));
  // Its process ticks along, but its loop hasn't come round for twenty minutes.
  prove({ startedAt: now - 30 * 60_000, loopAt: now - 20 * 60_000, polledAt: now - 20 * 60_000 });
  expect(runnerTrouble(r.agent, 0, now)).toBe('stuck');
  expect(runnerStopped(r.agent, 0, now)).toBe(true);
  expect(runnerStuck({ loopAt: now - RUNNER_STUCK_MS - 1 }, now)).toBe(true);
  expect(runnerStuck({ loopAt: now - RUNNER_STUCK_MS + 1_000 }, now)).toBe(false);
  // Its loop comes round, but the room service hasn't answered for twenty minutes: an outage, not a stuck runner.
  prove({ startedAt: now - 30 * 60_000, loopAt: now - 1_000, polledAt: now - 20 * 60_000, failingSince: now - 20 * 60_000, failure: 'fetch failed' });
  expect(runnerTrouble(r.agent, 0, now)).toBeUndefined();
  expect(serviceSilence(JSON.parse(readFileSync(join(r.agent.dir, RUNNER_ALIVE), 'utf8')))).toEqual({ since: now - 20 * 60_000, failure: 'fetch failed' });
  // A runner just started or replaced gets its full minute from then, whatever its predecessor's proof said.
  prove({ loopAt: now - 20 * 60_000 });
  expect(runnerTrouble(r.agent, now - 10_000, now)).toBeUndefined();
  expect(stuckFor({ loopAt: now - 20 * 60_000 }, now, now - 10_000)).toBe(10_000);
  // A runner from before loopAt was recorded is never taken for a stuck one.
  prove({ startedAt: now - 30 * 60_000 });
  expect(runnerTrouble(r.agent, 0, now)).toBeUndefined();
  expect(stuckFor({ pid: 1, at: now }, now)).toBeUndefined();
});

test('time the host was paused is not stuck time, and a loop that stays hung after the resume still is', async () => {
  // A paused VM stepped the wall clock by about 25 s while the monotonic clock advanced about 5 s. Past a 1 s tick
  // that monotonic gap is under 5 s, so a detector that only watches it misses the freeze. The wall gap does not.
  expect(pauseExcess(25_500, 1_000)).toBe(24_500);
  expect(pauseExcess(5_200, 1_000)).toBe(0);
  expect(pauseExcess(1_050, 1_000)).toBe(0);
  expect(pauseExcess(6_001, 1_000)).toBe(5_001);
  const resumed = 5_000_000;
  const grace = createPauseGrace();
  expect(grace.note(2_000, 2_000, resumed)).toBe(0);
  expect(grace.resumedAt).toBe(0);
  expect(grace.note(32_000, 2_000, resumed)).toBe(30_000);
  expect(grace.since(resumed - 10_000)).toBe(resumed);
  // The heartbeat and the loop are both from before the resume. Right after, the runner is kept.
  const paused = { pid: 50, at: resumed - 40_000, loopAt: resumed - 45_000, polledAt: resumed - 45_000 };
  expect(runnerHealth(50, paused, resumed + 500, resumed)).toEqual({ stuck: false, polledAt: resumed - 45_000 });
  const kept = fakeRepairs({ runner: { pid: 50, verified: true, stuck: false } });
  expect(await repairRunner(kept.deps)).toMatchObject({ outcome: 'kept', pid: 50 });
  expect(kept.calls).toEqual(['look']);
  // A heartbeat that is never written again is stopped once the stale limit passes after the resume, not before.
  const r = room();
  const prove = (proof: object) => writeFileSync(join(r.agent.dir, RUNNER_ALIVE), JSON.stringify({ pid: process.pid, ...proof }));
  prove({ at: resumed - 40_000, loopAt: resumed - 45_000 });
  expect(runnerTrouble(r.agent, resumed, resumed + 1_000)).toBeUndefined();
  expect(runnerTrouble(r.agent, resumed, resumed + RUNNER_STALE_MS + 1)).toBe('stopped');
  // Refreshed after the resume: still answering.
  prove({ at: resumed + 1_000, loopAt: resumed + 1_000 });
  expect(runnerTrouble(r.agent, resumed, resumed + 20_000)).toBeUndefined();
  // A hung await keeps the 1 s heartbeat (no clock jump, so no grace) and is still replaced.
  expect(runnerStuck({ at: resumed, loopAt: resumed - 90_000 }, resumed)).toBe(true);
  expect(runnerHealth(50, { pid: 50, at: resumed + RUNNER_STUCK_MS, loopAt: resumed - 1_000 }, resumed + RUNNER_STUCK_MS + 1, resumed).stuck).toBe(true);
  const replaced = fakeRepairs({ runner: { pid: 50, verified: true, stuck: true } });
  expect(await repairRunner(replaced.deps)).toMatchObject({ outcome: 'restarted' });
  expect(stalledTransport(Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' }))).toBe(true);
  expect(stalledTransport(new Error('the room service did not answer within 11 s'))).toBe(true);
  expect(stalledTransport(Object.assign(new Error('no'), { status: 426 }))).toBe(false);
  expect(stalledTransport(Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError', status: 500 }))).toBe(false);
  // S2: a synchronous event-loop stall advances both wall and monotonic clocks together and is not a host pause.
  expect(pauseExcess(11_000, 5_000, undefined, 11_000)).toBe(0);
  expect(pauseExcess(25_000, 5_000, undefined, 5_000)).toBe(20_000);
  // S1: repeated pauses (< RUNNER_STUCK_MS apart) never hide a hung loop indefinitely — via pausedBetween or since().
  const periodic = createPauseGrace();
  let t = 20_000_000;
  const hungAt = t;
  const hungProof = { pid: 7, at: t, loopAt: hungAt };
  let stuckViaSince = false, stuckViaSpansAt = 0;
  for (let s = 0; s < 10 * 60; s += 2) {
    const late = (s / 2) % 22 === 21 ? 7_000 : 0;
    t += 2_000 + late;
    periodic.note(2_000 + late, 2_000, t, 2_000);
    hungProof.at = t;
    if (!stuckViaSpansAt && runnerHealth(7, hungProof, t, 0, periodic.pausedBetween).stuck) stuckViaSpansAt = s + 2;
    if (!stuckViaSince && runnerHealth(7, hungProof, t, periodic.since(0, t)).stuck) { stuckViaSince = true; break; }
  }
  expect(stuckViaSpansAt).toBe(62);
  expect(stuckViaSince).toBe(true);
  // N1: a forward jump followed by a backward wall-clock step clears the future floor so stuck checks keep firing.
  const back = createPauseGrace();
  const base = 30_000_000;
  back.note(3_600_000 + 2_000, 2_000, base + 3_600_000, 2_000);
  back.note(-3_600_000, 2_000, base + 2_000, 2_000);
  expect(back.since(0)).toBe(0);
  expect(runnerHealth(7, { pid: 7, at: base + 240_000, loopAt: base - 60_000 }, base + 240_000, back.since(0)).stuck).toBe(true);
  // Even a future `since` passed directly cannot hide a stuck loop.
  expect(runnerHealth(7, { pid: 7, at: base + 240_000, loopAt: base - 60_000 }, base + 240_000, base + 3_600_000).stuck).toBe(true);
});

test('R2-S1 & R2-N3: >60 s sleep is detected even when monotonic advances with wall clock, <60 s stalls are rejected, and runner+checker do not double-exclude one freeze', () => {
  // R2-S1: OS suspend where performance.now() counts sleep (Linux CLOCK_BOOTTIME / macOS CLOCK_MONOTONIC)
  // exceeds the 60 s wall backstop and is treated as a host pause.
  const threeHours = 3 * 3_600_000;
  expect(pauseExcess(threeHours + 2_000, 2_000, PAUSE_GAP_MS, threeHours + 2_000)).toBe(threeHours);
  expect(pauseExcess(PAUSE_WALL_BACKSTOP_MS + 2_001, 2_000, PAUSE_GAP_MS, PAUSE_WALL_BACKSTOP_MS + 2_001)).toBe(PAUSE_WALL_BACKSTOP_MS + 1);
  // Synchronous local stalls up to 60 s where both clocks advance together are still rejected.
  expect(pauseExcess(11_000, 5_000, PAUSE_GAP_MS, 11_000)).toBe(0);
  expect(pauseExcess(55_000, 5_000, PAUSE_GAP_MS, 55_000)).toBe(0);
  expect(pauseExcess(PAUSE_WALL_BACKSTOP_MS + 2_000, 2_000, PAUSE_GAP_MS, PAUSE_WALL_BACKSTOP_MS + 2_000)).toBe(0);
  // Field VM freeze (<60 s wall, slower monotonic) still excludes only the wall-minus-monotonic excess.
  expect(pauseExcess(2_000 + 25_000, 2_000, PAUSE_GAP_MS, 2_000 + 5_000)).toBe(20_000);

  // Checker grace records a 3 h sleep even when mono === wall, keeping a healthy runner whose proof predates wake.
  const sleepGrace = createPauseGrace();
  const wakeNow = 50_000_000;
  expect(sleepGrace.note(threeHours + 2_000, 2_000, wakeNow, threeHours + 2_000)).toBe(threeHours);
  const preWake = { pid: 7, at: wakeNow - threeHours - 1_000, loopAt: wakeNow - threeHours - 2_000 };
  expect(runnerHealth(7, preWake, wakeNow, 0, sleepGrace.pausedBetween).stuck).toBe(false);
  const r = room();
  writeFileSync(join(r.agent.dir, RUNNER_ALIVE), JSON.stringify({ ...preWake, pid: process.pid }));
  expect(runnerTrouble(r.agent, 0, wakeNow, sleepGrace.pausedBetween)).toBeUndefined();

  // R2-N3: Once the runner shifts loopAt and records loopPausedAt, the checker does not subtract the same freeze again.
  const simHung = (pauseMs: number, everyRunningMs: number, monoShare: number) => {
    const grace = createPauseGrace();
    let now = 100_000_000, running = 0, sinceLastPause = 0;
    const proof: { pid: number; at: number; loopAt: number; loopPausedAt?: number } = { pid: 7, at: now, loopAt: now };
    while (running < 10 * 60_000) {
      now += 2_000; running += 2_000; sinceLastPause += 2_000;
      let wallGap = 2_000, monoGap = 2_000;
      if (sinceLastPause >= everyRunningMs) {
        sinceLastPause = 0;
        now += pauseMs; wallGap += pauseMs; monoGap += monoShare * pauseMs;
        // Checker wakes before runner writes its post-wake proof: still excludes the freeze so healthy runners stay safe.
        grace.note(wallGap, 2_000, now, monoGap);
        if (running <= RUNNER_STUCK_MS - 10_000) {
          expect(runnerHealth(7, proof, now, 0, grace.pausedBetween).stuck).toBe(false);
        }
        // Runner wakes, shifts loopAt by its own excess (with monotonic delta), and records loopPausedAt.
        const runnerExcess = pauseExcess(1_000 + pauseMs, 1_000, PAUSE_GAP_MS, 1_000 + monoShare * pauseMs);
        if (runnerExcess > 0) {
          proof.loopAt = Math.min(now, proof.loopAt + runnerExcess);
          proof.loopPausedAt = Math.max(proof.loopPausedAt ?? 0, now);
        }
      } else {
        grace.note(wallGap, 2_000, now, monoGap);
      }
      proof.at = now;
      if (runnerHealth(7, proof, now, 0, grace.pausedBetween).stuck) return running;
    }
    return Infinity;
  };
  // Single 25 s freeze (5 s mono) 30 s into a hang: caught at ~58-62 s of non-paused running time, not ~86 s.
  expect(simHung(25_000, 30_000, 0.2)).toBeLessThanOrEqual(RUNNER_STUCK_MS + 4_000);
  // Repeated 25 s freezes every 20 s of running time: still caught right around RUNNER_STUCK_MS, not ~112 s.
  expect(simHung(25_000, 20_000, 0.2)).toBeLessThanOrEqual(RUNNER_STUCK_MS + 4_000);
  // A future loopPausedAt (e.g. backward wall-clock jump) is ignored and never hides a stuck loop.
  expect(stuckFor({ loopAt: 1_000, loopPausedAt: 9_999_999 }, 100_000, 0)).toBe(99_000);
});

test('R2-N1: timed-out status polls cap exponential backoff at 10 s and reset on the next answer', async () => {
  const pauses: number[] = [];
  let seq = 0;
  const r = room({
    status: () => {
      seq++;
      if (seq <= 6) return new Promise(() => {});
      return undefined; // 7+: answers and resets backoff back to 1 s
    },
  });
  const bridge = runBridge(r.agent, () => {}, {
    deadlines: { poll: 30 },
    pause: async ms => { pauses.push(ms); await Bun.sleep(5); },
  }).catch(error => error);
  try {
    await r.until(() => pauses.length >= 7);
    expect(STALL_POLL_BACKOFF_MAX_MS).toBe(10_000);
    expect(pauses.slice(0, 7)).toEqual([2_000, 4_000, 8_000, 10_000, 10_000, 10_000, 1_000]);
  } finally { r.state.closed = true; }
  expect(String(await bridge)).toContain('closed by its host');
}, 15_000);

test('R2-N2 & R2-S1: runner samplePause ignores <60 s local stalls (wall === mono) and detects >60 s sleep when mono advances with wall', async () => {
  const origDateNow = Date.now;
  const origPerfNow = performance.now.bind(performance);
  let wallOffset = 0, monoOffset = 0, reconnects = 0, created = 0;
  const logs: string[] = [];
  const waitReal = async (done: () => boolean) => {
    for (const by = origDateNow() + 10_000; !done();) {
      if (origDateNow() > by) throw new Error('timed out waiting');
      await Bun.sleep(20);
    }
  };
  Date.now = () => origDateNow() + wallOffset;
  performance.now = () => origPerfNow() + monoOffset;
  const r = room({
    status: () => Promise.resolve({
      roomId, memberId: wren, ownerId: alex, epoch: 'one', members, devices: [],
      relayUrl: 'wss://relay.example/api/relay/v1',
      settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
    }),
  });
  const fakeRelay = new Proxy({} as Record<string | symbol, unknown>, {
    get(target, prop) {
      if (prop === 'reconnect') return () => { reconnects++; };
      if (prop === 'lastHeardAt') return Date.now();
      if (prop === 'statusLive') return false;
      if (prop === 'isConnected') return () => true;
      if (prop === 'pendingPrimaryCount' || prop === 'currentFileInFlightBytes') return 0;
      if (prop === 'then') return undefined;
      return target[prop] ?? (() => undefined);
    },
  });
  (r.agent as unknown as { createRelayClient: () => Promise<unknown> }).createRelayClient = async () => { created++; return fakeRelay; };
  const bridge = runBridge(r.agent, line => logs.push(line), { pause: () => Bun.sleep(15) }).catch(error => error);
  try {
    await waitReal(() => created >= 1 && r.state.polls >= 2);
    // 1. Local 10 s event-loop stall: wall and monotonic advance together (<60 s) -> NOT a host pause, no relay reconnect.
    wallOffset += 10_000;
    monoOffset += 10_000;
    const pollsAfterStall = r.state.polls;
    await waitReal(() => r.state.polls >= pollsAfterStall + 2);
    expect(logs.some(line => line.includes('host clock jumped'))).toBe(false);
    expect(reconnects).toBe(0);

    // 2. Laptop 90 s sleep where monotonic also advances (+90 s, CLOCK_BOOTTIME / macOS CLOCK_MONOTONIC) -> detected!
    wallOffset += 90_000;
    monoOffset += 90_000;
    await waitReal(() => logs.some(line => line.includes('host clock jumped')) && reconnects >= 1);
    expect(logs.filter(line => line.includes('host clock jumped'))).toHaveLength(1);
    expect(reconnects).toBe(1);
  } finally {
    r.state.closed = true;
    Date.now = origDateNow;
    performance.now = origPerfNow;
  }
  expect(String(await bridge)).toContain('closed by its host');
}, 15_000);

test('#473: host clock jump retires stale WebRTC peers immediately and forces a fresh status poll for new TURN credentials', async () => {
  const origDateNow = Date.now;
  const origPerfNow = performance.now.bind(performance);
  let wallOffset = 0, monoOffset = 0, reconnects = 0, statusPolls = 0, relayCreated = 0;
  const logs: string[] = [];
  const waitReal = async (done: () => boolean) => {
    for (const by = origDateNow() + 10_000; !done();) {
      if (origDateNow() > by) throw new Error('timed out waiting');
      await Bun.sleep(20);
    }
  };
  Date.now = () => origDateNow() + wallOffset;
  performance.now = () => origPerfNow() + monoOffset;
  const createdPcs: { closed: boolean; iceServers: { urls: string; username?: string; credential?: string }[] }[] = [];
  let peerDevice: { id: string; publicKey: string } | undefined;
  const r = room({
    status: () => {
      statusPolls++;
      const turnCred = statusPolls === 1 ? 'cred-before-pause' : 'cred-after-pause';
      return Promise.resolve({
        roomId, memberId: wren, ownerId: alex, epoch: 'one', members,
        devices: peerDevice ? [{ id: peerDevice.id, memberId: alex, session: 's1', publicKey: peerDevice.publicKey, online: true }] : [],
        iceServers: [{ urls: 'turn:turn.example:3478', username: 'u', credential: turnCred }],
        relayUrl: 'wss://relay.example/api/relay/v1',
        settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
      });
    },
  });
  // Choose a peer device whose id sorts above the runner's own id so the runner initiates the WebRTC offer.
  peerDevice = await deviceKey(r.agent, true);
  let statusLive = true;
  const fakeRelay = new Proxy({} as Record<string | symbol, unknown>, {
    get(target, prop) {
      if (prop === 'reconnect') return () => { reconnects++; };
      if (prop === 'lastHeardAt') return Date.now();
      // statusLive === true normally suppresses periodic status polling; host pause must bypass it!
      if (prop === 'statusLive') return statusLive;
      // Keep relay data-plane disconnected so the runner establishes a WebRTC peer we can verify is retired on pause.
      if (prop === 'isConnected') return () => false;
      if (prop === 'pendingPrimaryCount' || prop === 'currentFileInFlightBytes') return 0;
      if (prop === 'then') return undefined;
      return target[prop] ?? (() => undefined);
    },
  });
  (r.agent as unknown as { createRelayClient: () => Promise<unknown> }).createRelayClient = async () => { relayCreated++; return fakeRelay; };
  const makeFakePc = (config: { iceServers: { urls: string; username?: string; credential?: string }[] }) => {
    const rec = { closed: false, iceServers: config.iceServers };
    createdPcs.push(rec);
    const noopSub = { subscribe: () => ({ unSubscribe: () => {} }) };
    return {
      connectionState: 'connected',
      iceConnectionState: 'connected',
      signalingState: 'stable',
      localDescription: { type: 'offer', sdp: 'v=0\r\na=candidate:1 1 udp 1 1.2.3.4 9 typ relay\r\n' },
      createDataChannel: () => ({ label: 'meshrooms', readyState: 'open', onOpen: noopSub, onClose: noopSub, onMessage: noopSub, send: () => {}, close: () => {} }),
      createOffer: async () => ({ type: 'offer', sdp: 'v=0\r\n' }),
      createAnswer: async () => ({ type: 'answer', sdp: 'v=0\r\n' }),
      setLocalDescription: async () => {},
      setRemoteDescription: async () => {},
      setConfiguration: () => {},
      onDataChannel: noopSub,
      onIceCandidate: noopSub,
      connectionStateChange: noopSub,
      iceConnectionStateChange: noopSub,
      close: async () => { rec.closed = true; },
    } as unknown as RTCPeerConnection;
  };
  const bridge = runBridge(r.agent, line => logs.push(line), {
    pause: () => Bun.sleep(15),
    gatherMs: 0,
    createPeerConnection: makeFakePc as unknown as Parameters<typeof runBridge>[2] extends { createPeerConnection?: infer F } ? F : never,
  }).catch(error => error);
  try {
    // Wait for initial status poll, relay creation, and WebRTC peer creation with pre-pause TURN credentials.
    await waitReal(() => relayCreated >= 1 && statusPolls >= 1 && createdPcs.length >= 1);
    expect(createdPcs[0].iceServers.some(s => s.credential === 'cred-before-pause')).toBe(true);
    const pollsBeforePause = statusPolls;
    // Simulate a 90 s host freeze/sleep.
    wallOffset += 90_000;
    monoOffset += 90_000;
    await waitReal(() => statusPolls > pollsBeforePause && reconnects >= 1 && createdPcs[0].closed && createdPcs.length >= 2);
    expect(logs.some(line => line.includes('host clock jumped'))).toBe(true);
    expect(logs.some(line => line.includes('retiring 1 stale peer connection'))).toBe(true);
    expect(createdPcs[0].closed).toBe(true);
    expect(createdPcs[createdPcs.length - 1].iceServers.some(s => s.credential === 'cred-after-pause')).toBe(true);
  } finally {
    statusLive = false;
    r.state.closed = true;
    Date.now = origDateNow;
    performance.now = origPerfNow;
  }
  expect(String(await bridge)).toContain('closed by its host');
}, 15_000);

test('a slow lobby that keeps timing out does not cause a relay reconnect storm', async () => {
  let reconnects = 0, created = 0, lastHeardAt = 0, polls = 0;
  const r = room({
    status: () => ++polls >= 2
      ? new Promise(() => {})
      : Promise.resolve({ roomId, memberId: wren, ownerId: alex, epoch: 'one', members, devices: [], relayUrl: 'wss://relay.example/api/relay/v1',
        settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true } }),
  });
  const fake = new Proxy({} as Record<string | symbol, unknown>, {
    get(target, prop) {
      if (prop === 'reconnect') return () => { reconnects++; };
      if (prop === 'lastHeardAt') return lastHeardAt;
      if (prop === 'statusLive') return false;
      if (prop === 'isConnected') return () => true;
      if (prop === 'pendingPrimaryCount' || prop === 'currentFileInFlightBytes') return 0;
      if (prop === 'then') return undefined;
      return target[prop] ?? (() => undefined);
    },
  });
  (r.agent as unknown as { createRelayClient: () => Promise<unknown> }).createRelayClient = async () => { created++; return fake; };
  // First: relay is actively hearing pings -> 0 reconnects despite repeated poll timeouts.
  lastHeardAt = Date.now();
  const bridge = runBridge(r.agent, () => {}, { deadlines: { poll: 80 }, pause: () => Bun.sleep(10) }).catch(error => error);
  try {
    await r.until(() => created >= 1 && r.state.polls >= 5);
    expect(reconnects).toBe(0);
    // Now relay goes quiet -> at most 1 reconnect across repeated timeouts inside the fresh-connection window.
    lastHeardAt = Date.now() - 60_000;
    const pollsBefore = r.state.polls;
    await r.until(() => r.state.polls >= pollsBefore + 4);
    expect(reconnects).toBe(1);
  } finally { r.state.closed = true; }
  await bridge;
}, 15_000);

test('health is read only from the runner\'s own proof; status reports a stuck runner as none, and an outage as its own state', () => {
  const now = 10_000_000;
  expect(runnerHealth(50, { pid: 50, at: now, loopAt: now, polledAt: now - 2_000 }, now)).toEqual({ stuck: false, polledAt: now - 2_000 });
  expect(runnerHealth(50, { pid: 50, at: now, loopAt: now - 90_000 }, now)).toEqual({ stuck: true });
  expect(runnerHealth(50, { pid: 50, at: now, loopAt: now, failingSince: now - 90_000, failure: 'x' }, now)).toEqual({ stuck: false, silence: { since: now - 90_000, failure: 'x' } });
  // Another pid's proof (the runner just started hasn't written its own) says nothing about this one.
  expect(runnerHealth(50, { pid: 49, at: now, loopAt: now - 90_000 }, now)).toEqual({ stuck: false });
  expect(runnerHealth(50, undefined, now)).toEqual({ stuck: false });
  expect(runnerReport(undefined, now)).toEqual({ runner: null });
  expect(runnerReport({ pid: 50, verified: true, stuck: false, polledAt: now - 2_400 }, now)).toEqual({ runner: { pid: 50, syncedAgoSeconds: 2 } });
  expect(runnerReport({ pid: 50, verified: false, stuck: false }, now)).toEqual({ runner: { pid: 50, syncedAgoSeconds: null } });
  expect(runnerReport({ pid: 50, verified: true, stuck: true, polledAt: now - 1_200_000 }, now))
    .toEqual({ runner: null, runnerProblem: { pid: 50, syncedAgoSeconds: 1200, reason: expect.stringContaining('people see this agent offline') } });
  const outage = runnerReport({ pid: 50, verified: true, stuck: false, polledAt: now - 600_000, silence: { since: now - 600_000, failure: 'fetch failed' } }, now) as Record<string, unknown>;
  expect(outage.runner).toEqual({ pid: 50, syncedAgoSeconds: 600 });
  expect(outage.roomService).toMatchObject({ answering: false, since: new Date(now - 600_000).toISOString(), failure: 'fetch failed' });
  expect(roomServiceReport(undefined)).toBeUndefined();
  // listen adds nothing when all is well, and says what is wrong when it isn't.
  const fresh = { pid: 50, at: now, loopAt: now };
  expect(listenNotes(fresh, { outcome: 'kept', pid: 50 }, now)).toEqual({});
  expect(listenNotes({ ...fresh, failingSince: now - 60_000 }, { outcome: 'kept', pid: 50 }, now)).toMatchObject({ roomService: { answering: false } });
  // A proof nothing rewrites any more says nothing about the service now.
  expect(listenNotes({ ...fresh, at: now - 60_000, failingSince: now - 60_000 }, { outcome: 'kept', pid: 50 }, now)).toEqual({});
  for (const outcome of ['unverified', 'not-stopped', 'backoff', 'busy'] as const)
    expect(listenNotes(fresh, { outcome, pid: 50 }, now)).toMatchObject({ runnerProblem: { outcome, hint: expect.any(String) } });
});
