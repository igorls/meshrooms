/**
 * Built-bridge E2E test: stuck runner replacement, watcher/wake deference, and repair backoff
 * (split from bridge-install.test.ts for parallel execution).
 */
import { expect, test } from 'bun:test';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { processRuns } from './fake-runner';
import { setupBuiltBridgeRepair } from './bridge-install-kit';

test('the built bridge replaces a stuck runner from a command: never while a watcher runs or in a wake, and not twice in the backoff', async () => {
  const ctx = await setupBuiltBridgeRepair('bridge-repair-stuck');
  try {
    expect(JSON.parse((await ctx.bridge(['stop', '--room', ctx.room])).out)).toEqual({ stopped: true });

    // Stuck for ten minutes: status says so. While a watcher runs, the command leaves it to the watcher.
    const stuck = await ctx.plant('stuck');
    expect(await ctx.status()).toMatchObject({ runner: null, runnerProblem: { pid: stuck.pid } });
    const watcher = await ctx.plant('none', 'watch-run');
    expect((await ctx.bridge(['decisions', '--room', ctx.room])).err).toBe('');
    expect(stuck.alive()).toBe(true);
    watcher.kill();

    // In a wake, never.
    const wake = join(ctx.roomDir, 'wake'); mkdirSync(wake, { recursive: true });
    expect((await ctx.bridge(['decisions', '--room', ctx.room], { MESHROOMS_WAKE_ROOM: ctx.room, MESHROOMS_WAKE_DIR: wake })).err).toBe('');
    expect(stuck.alive()).toBe(true);
    expect(ctx.runnerPid()).toBe(stuck.pid);

    // Otherwise the command stops it and starts one fresh runner in its place, and says so.
    const repaired = await ctx.bridge(['decisions', '--room', ctx.room]);
    expect(repaired.err).toContain('is stuck');
    expect(stuck.alive()).toBe(false);
    const fresh = ctx.runnerPid();
    expect(fresh).not.toBe(stuck.pid);
    expect(processRuns(fresh)).toBe(true);
    expect(existsSync(join(ctx.roomDir, 'runner.lock'))).toBe(false);

    // Stuck again within the backoff: left alone, and said so.
    expect(JSON.parse((await ctx.bridge(['stop', '--room', ctx.room])).out)).toEqual({ stopped: true });
    const again = await ctx.plant('stuck');
    const backoff = await ctx.bridge(['decisions', '--room', ctx.room]);
    expect(backoff.err).toContain('already replaced');
    expect(again.alive()).toBe(true);
    expect(ctx.runnerPid()).toBe(again.pid);
  } finally {
    await ctx.cleanup();
  }
}, 120_000);
