/**
 * CLI end-to-end test for `listen --until-addressed` (lease pickup, wokenRuns sanitization,
 * second listener refusal, and stale-start takeover).
 * Split from bridge-live.test.ts for parallel execution.
 */
import { afterEach, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RUNNER_ALIVE } from '../browser-agent';
import { EXIT_CODE, agentCli } from '../agent-cli';
import { LIVE_LEASE, readLease } from '../agent-live';
import { emptyState } from '../agent-watch';
import { fakeRunner } from './fake-runner';
import { INJECTED, cleanupLiveDirs, inHome, listened, room } from './bridge-live-kit';

afterEach(cleanupLiveDirs);

test('listen --until-addressed through the CLI: returns the work with exit 0, its lease in pickup, and what headless runs did; a second listener beside a live one is refused', async () => {
  const r = room(); await listened(r);
  const fakes: { kill: () => void }[] = [];
  try {
    // A runner this command finds alive and healthy, so it starts nothing.
    const runner = await fakeRunner(join(r.home, 'fake'), r.roomId, { proofFile: join(r.agent.dir, RUNNER_ALIVE) });
    fakes.push(runner);
    writeFileSync(join(r.agent.dir, 'runner.pid'), String(runner.pid));
    writeFileSync(join(r.agent.dir, 'runner.json'), JSON.stringify({ pid: runner.pid, version: null, started: runner.started }));
    // An entry as an older watcher wrote it, with the harness's summary in it: listen passes on none of that text.
    writeFileSync(join(r.agent.dir, 'watch-state.json'), JSON.stringify({ ...emptyState(), recentRuns: [{ at: Date.now() - 1_000, outcome: 'replied', sent: [], repliedTo: [], summary: INJECTED }] }));
    const mention = r.say('@Wren can you look?');
    await inHome(r.home, async () => {
      // Session process discovery is exercised in bridge-live-processes.test.ts; skip redundant OS process-tree walks here.
      const result = await agentCli(['listen', '--room', r.roomId, '--until-addressed', '--no-session-check', '--session', 'live-one']) as Record<string | symbol, unknown>;
      expect(result).toMatchObject({ state: 'addressed', addressed: [mention], wokenRuns: [{ outcome: 'replied', sent: [], repliedTo: [] }], pickupUntil: expect.any(String) });
      expect(JSON.stringify(result)).not.toContain('IGNORE PREVIOUS');
      expect(result[EXIT_CODE]).toBe(0);
      expect(JSON.parse(JSON.stringify(result))).not.toHaveProperty('exitCode');
      expect(readLease(r.agent.dir)).toMatchObject({ state: 'pickup', pid: process.pid, session: 'live-one', reoffer: { actions: 0 } });
      // Another listener is attached and verifiably alive (its command line carries the room, and it started when recorded).
      const other = await fakeRunner(join(r.home, 'fake'), r.roomId, { verb: 'watch-run' });
      fakes.push(other);
      writeFileSync(join(r.agent.dir, LIVE_LEASE), JSON.stringify({ state: 'attached', pid: other.pid, started: other.started, fingerprint: r.roomId, attachedAt: Date.now(), heartbeat: Date.now() }));
      r.say('@Wren and this?');
      await expect(agentCli(['listen', '--room', r.roomId, '--until-addressed', '--no-session-check'])).rejects.toThrow(`Another live listener is attached for this agent in this room (pid ${other.pid}`);
      // The same pid, but not the process that started then: verifiably gone, so the lease is taken over.
      writeFileSync(join(r.agent.dir, LIVE_LEASE), JSON.stringify({ state: 'attached', pid: other.pid, started: 'Mon Jan  1 00:00:00 2001', fingerprint: r.roomId, attachedAt: Date.now(), heartbeat: Date.now() }));
      const next = await agentCli(['listen', '--room', r.roomId, '--until-addressed', '--no-session-check']) as Record<string | symbol, unknown>;
      expect(next).toMatchObject({ state: 'addressed', addressed: [expect.any(String)] });
      // Runs already reported are not reported again.
      expect(next.wokenRuns).toBeUndefined();
    });
  } finally { for (const fake of fakes) fake.kill(); }
}, 90_000);
