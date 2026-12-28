/**
 * Built-bridge E2E test: cut-off runner replacement vs room-service outage preservation
 * (split from bridge-install.test.ts for parallel execution).
 */
import { expect, test } from 'bun:test';
import { processRuns } from './fake-runner';
import { setupBuiltBridgeRepair } from './bridge-install-kit';

test('the built bridge replaces a cut-off runner from a command, and never replaces one during a room-service outage', async () => {
  const ctx = await setupBuiltBridgeRepair('bridge-repair-outage');
  try {
    expect(JSON.parse((await ctx.bridge(['stop', '--room', ctx.room])).out)).toEqual({ stopped: true });

    // The runner's polls have failed for ten minutes while its loop comes round, and the room service doesn't answer this
    // machine either: an outage, reported and left alone.
    ctx.health.down = true;
    const silent = await ctx.plant('silent');
    expect((await ctx.bridge(['decisions', '--room', ctx.room])).err).toBe('');
    expect(silent.alive()).toBe(true);
    expect(ctx.runnerPid()).toBe(silent.pid);
    expect(await ctx.status()).toMatchObject({ runner: { pid: silent.pid }, roomService: { answering: false, failure: 'fetch failed' } });

    // The service answers this machine, but the runner's polls still fail: its own networking is broken, so it's replaced.
    ctx.health.down = false;
    const cutOff = await ctx.bridge(['decisions', '--room', ctx.room]);
    expect(cutOff.err).toContain("room service answers but the runner's polls fail since");
    expect(silent.alive()).toBe(false);
    const replaced = ctx.runnerPid();
    expect(replaced).not.toBe(silent.pid);
    expect(processRuns(replaced)).toBe(true);
    expect(JSON.parse((await ctx.bridge(['stop', '--room', ctx.room])).out)).toEqual({ stopped: true });
  } finally {
    await ctx.cleanup();
  }
}, 120_000);
