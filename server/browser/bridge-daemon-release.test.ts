/**
 * Real-process releaseRoom test for a room whose folder was deleted
 * (split from server/browser/bridge-daemon.test.ts for parallel execution).
 */
import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isRunnerCommand, releaseRoom } from '../agent-cli';
import type { RoomRef } from '../agent-daemon';
import { processInfo } from '../agent-watch';

test('a room whose folder was deleted has its runner stopped by the pid the daemon knew, only while that is the room’s runner', async () => {
  // Stand-ins for runners: bun running a script named like the bridge, with a runner's arguments. Never a daemon.
  const dir = mkdtempSync(join(tmpdir(), 'mr-release-'));
  const script = join(dir, 'meshrooms.js');
  writeFileSync(script, 'setInterval(() => {}, 1000);\n');
  const roomId = crypto.randomUUID(), other = crypto.randomUUID();
  // Detached, as real runners start (startBridgeProcess): killTree stops a process group's leader elsewhere than on Windows.
  const start = (room: string) => spawn(process.execPath, [script, 'run', '--room', room], { stdio: 'ignore', windowsHide: true, detached: true });
  const runner = start(roomId), decoy = start(other), kept = start(roomId);
  const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };
  const seen = (pid: number, room: string) => isRunnerCommand(processInfo(pid)?.command ?? '', room);
  try {
    let visible = false;
    for (const by = Date.now() + 30_000; Date.now() < by && !(visible = seen(runner.pid!, roomId) && seen(decoy.pid!, other) && seen(kept.pid!, roomId));) await Bun.sleep(200);
    expect(visible).toBe(true); // Otherwise the checks below would pass or fail for the wrong reason.
    const ref: RoomRef = { home: join(dir, 'agents'), roomId, dir: join(dir, 'agents', 'browser-agents', roomId) };
    // Another room's runner under a pid the daemon thought was this room's: left running.
    expect(await releaseRoom(ref, { runnerPid: decoy.pid! })).toEqual({ runner: 'unconfirmed', watcher: 'none' });
    expect(gone(decoy.pid!)).toBe(false);
    // The room's own runner: stopped, though its folder (pid file, lock) is gone.
    expect(await releaseRoom(ref, { runnerPid: runner.pid! })).toEqual({ runner: 'stopped', watcher: 'none' });
    for (const by = Date.now() + 5_000; Date.now() < by && !gone(runner.pid!);) await Bun.sleep(50);
    expect(gone(runner.pid!)).toBe(true);
    // A pid that is gone already: nothing to do.
    expect(await releaseRoom(ref, { runnerPid: runner.pid! })).toEqual({ runner: 'none', watcher: 'none' });
    expect(existsSync(ref.dir)).toBe(false);
    // With the folder there, the runner its pid file names, under the runner lock, and only if it is the one the daemon
    // knew: one a command started there while the room was missing is left running.
    mkdirSync(ref.dir, { recursive: true });
    writeFileSync(join(ref.dir, 'runner.pid'), String(kept.pid));
    expect(await releaseRoom(ref, { runnerPid: 999_999 })).toEqual({ runner: 'unconfirmed', watcher: 'none' });
    expect(gone(kept.pid!)).toBe(false);
    // A watcher it can't prove (here the decoy's pid, no watch state) is left as it is, and the runner is stopped regardless.
    expect(await releaseRoom(ref, { runnerPid: kept.pid!, watcher: { pid: decoy.pid! } })).toEqual({ runner: 'stopped', watcher: 'unconfirmed' });
    for (const by = Date.now() + 5_000; Date.now() < by && !gone(kept.pid!);) await Bun.sleep(50);
    expect(gone(kept.pid!)).toBe(true);
    expect(gone(decoy.pid!)).toBe(false);
  } finally {
    for (const child of [runner, decoy, kept]) try { child.kill(); } catch { /* Gone. */ }
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
}, 60_000);
