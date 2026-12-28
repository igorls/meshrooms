/** The watcher and the runner lookup on real processes: a stuck runner replaced, a stale runner.pid, a runner alone in its room. */
import { expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LOCK_TIMING, RUNNER_LOCK, RUNNER_LOCK_WAIT_MS, RUNNER_REPAIR, WATCH_LOCK_WAIT_MS, agentCli, watcherRunnerCheck } from '../agent-cli';
import { RUNNER_ALIVE, runBridge, within } from '../browser-agent';
import { fakeRunner } from './fake-runner';
import { roomId, alex, wren, members, room, inHome, useTempDirs, deviceKey } from './bridge-runner-kit';

useTempDirs();

test('the watcher replaces a stuck runner it can see, through the real lookup, lock and kill, then waits out the backoff', async () => {
  const r = room(), logs: string[] = [], fakes: { kill: () => void }[] = [];
  const plant = async () => {
    const fake = await fakeRunner(join(r.home, 'fake'), roomId, { kind: 'stuck', proofFile: join(r.agent.dir, RUNNER_ALIVE) });
    fakes.push(fake);
    writeFileSync(join(r.agent.dir, 'runner.pid'), String(fake.pid));
    writeFileSync(join(r.agent.dir, 'runner.json'), JSON.stringify({ pid: fake.pid, version: null, started: fake.started }));
    return fake;
  };
  try {
    await inHome(r.home, async () => {
      const starts: number[] = [];
      // Everything is real but the start: no runner is spawned from inside a test.
      const check = watcherRunnerCheck(r.agent, line => logs.push(line), { start: async () => { starts.push(Date.now()); return 4242; } });
      const stuck = await plant();
      expect(await check()).toMatchObject({ outcome: 'restarted', pid: 4242 });
      expect(stuck.alive()).toBe(false);
      expect(starts).toHaveLength(1);
      expect(existsSync(join(r.agent.dir, RUNNER_REPAIR))).toBe(true);
      expect(existsSync(join(r.agent.dir, RUNNER_LOCK))).toBe(false);
      expect(logs.some(line => line.includes('is stuck') && line.includes('replaced it'))).toBe(true);
      // Stuck again within the backoff: left running, said so, nothing started.
      const again = await plant();
      expect(await check()).toMatchObject({ outcome: 'backoff', pid: again.pid });
      expect(again.alive()).toBe(true);
      expect(starts).toHaveLength(1);
      expect(logs.some(line => line.includes('already replaced'))).toBe(true);
    });
  } finally { for (const fake of fakes) fake.kill(); }
}, 90_000);

test('a runner.pid naming a process that is gone, or one that isn\'t this room\'s runner, counts as no runner', async () => {
  const r = room();
  await inHome(r.home, async () => {
    for (const pid of [2_147_483_000, process.pid]) {
      writeFileSync(join(r.agent.dir, 'runner.pid'), String(pid));
      // Even with a fresh proof naming it: a command line that is visible and isn't the runner's decides.
      writeFileSync(join(r.agent.dir, RUNNER_ALIVE), JSON.stringify({ pid, at: Date.now(), startedAt: Date.now(), loopAt: Date.now(), polledAt: Date.now() }));
      const status = await agentCli(['status', '--room', roomId]) as Record<string, unknown>;
      expect(status).toMatchObject({ runner: null, floorLive: false });
      expect(status.runnerProblem).toBeUndefined();
      // And stop never signals it.
      expect(await agentCli(['stop', '--room', roomId])).toEqual({ stopped: false });
    }
    // Production defaults stay at 20 s; shorten only the test wait for the busy lock check below.
    expect(RUNNER_LOCK_WAIT_MS).toBe(20_000);
    expect(WATCH_LOCK_WAIT_MS).toBe(20_000);
    expect(LOCK_TIMING.runnerWaitMs).toBe(20_000);
    const savedWait = LOCK_TIMING.runnerWaitMs;
    LOCK_TIMING.runnerWaitMs = 150;
    try {
      // Another process holds the runner lock: stop waits out the lock limit, then says why it stopped nothing.
      writeFileSync(join(r.agent.dir, RUNNER_LOCK), String(process.pid));
      expect(await agentCli(['stop', '--room', roomId])).toEqual({ stopped: false, reason: 'busy' });
    } finally {
      LOCK_TIMING.runnerWaitMs = savedWait;
    }
  });
}, 90_000);

test('a runner alone in its room counts as synced, so a watcher can start; with another device online it waits for that channel', async () => {
  // Another device present and online: history may come from it, so the runner is not synced until a channel opens. Its
  // id sorts first, so this runner only answers its offers and never makes one, and no real connection is attempted.
  let others: { id: string; publicKey: string; memberId: string; session: string }[] = [];
  const r = room({ status: () => Promise.resolve({ roomId, memberId: wren, ownerId: alex, epoch: 'one', members, devices: others,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true } }) });
  const below = await deviceKey(r.agent, false);
  others = [{ ...below, memberId: alex, session: crypto.randomUUID() }];
  const bridge = runBridge(r.agent, () => {}, { pause: r.pause }).catch(error => error);
  try {
    await r.until(() => r.state.polls >= 5 && typeof r.proof().polledAt === 'number');
    expect(r.proof().syncedAt).toBeUndefined();
    // Everyone else leaves (or the operator closes the browser): nobody can send history, so there is nothing to wait for.
    others = [];
    await r.until(() => typeof r.proof().syncedAt === 'number');
  } finally { r.state.closed = true; }
  expect(String(await bridge)).toContain('closed by its host');
}, 40_000);
