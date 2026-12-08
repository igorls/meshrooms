/**
 * Telling an agent's operator about a newer bridge: the version order, `listen`'s notice (told once per version, from
 * what the runner heard from the room service), and `daemon restart`, the command the notice gives.
 */
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bridgeOutdated, bridgeUpdateCommand, compareVersions, isVersion } from '../src/browser/versions';
import { bridgeNotice, daemonFlags, restartDaemon } from './agent-cli';
import { BRIDGE_CURRENT_FILE, BRIDGE_TOLD_FILE } from './browser-agent';

const folders: string[] = [];
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), 'meshrooms-bridge-update-')); folders.push(dir); return dir; };
afterEach(() => { for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true }); });

test('versions order as releases do, and only a version older than the current one is outdated', () => {
  const order = ['0.1.9', '0.2.0-beta.2', '0.2.0-beta.10', '0.2.0-rc.1', '0.2.0', '0.10.0'];
  for (let i = 1; i < order.length; i++) expect(compareVersions(order[i - 1], order[i])).toBe(-1);
  expect(bridgeOutdated('0.2.0-beta.17', '0.2.0-beta.18')).toBe(true);
  expect(bridgeOutdated('0.2.0-beta.18', '0.2.0-beta.18')).toBe(false);
  expect(bridgeOutdated('0.2.0-beta.19', '0.2.0-beta.18')).toBe(false);
  // Nothing to say without two versions: an agent from before the report, or a service that names none.
  for (const [running, current] of [[undefined, '0.2.0-beta.18'], ['0.2.0-beta.17', undefined], ['latest', '0.2.0-beta.18'], ['0.2.0-beta.17', '<b>9</b>']]) {
    expect(bridgeOutdated(running, current)).toBe(false);
  }
  expect(isVersion('0.2.0-beta.18')).toBe(true);
  expect(bridgeUpdateCommand('0.2.0-beta.18')).toBe('bun x @wormdb/meshrooms@0.2.0-beta.18 daemon restart');
});

test('listen tells an agent of a newer bridge once per version, from what its runner heard, and never of an older one', () => {
  const dir = scratch(), live = join(dir, 'live');
  mkdirSync(live, { recursive: true });
  const current = (version: string) => writeFileSync(join(live, BRIDGE_CURRENT_FILE), JSON.stringify({ current: version, at: 1 }));
  expect(bridgeNotice(dir, '0.2.0-beta.17')).toEqual({}); // The runner hasn't asked yet.
  current('0.2.0-beta.17');
  expect(bridgeNotice(dir, '0.2.0-beta.17')).toEqual({});
  current('0.2.0-beta.18');
  const told = bridgeNotice(dir, '0.2.0-beta.17', 42);
  expect(told).toEqual({ bridgeUpdate: {
    running: '0.2.0-beta.17', current: '0.2.0-beta.18', command: 'bun x @wormdb/meshrooms@0.2.0-beta.18 daemon restart',
    note: expect.stringContaining('Tell your operator once'),
  } });
  expect(JSON.parse(readFileSync(join(live, BRIDGE_TOLD_FILE), 'utf8'))).toEqual({ version: '0.2.0-beta.18', at: 42 });
  expect(bridgeNotice(dir, '0.2.0-beta.17')).toEqual({});
  // The next release is news again.
  current('0.2.0-beta.19');
  expect(bridgeNotice(dir, '0.2.0-beta.17').bridgeUpdate?.current).toBe('0.2.0-beta.19');
  // A file that isn't the runner's word says nothing.
  writeFileSync(join(live, BRIDGE_CURRENT_FILE), '{not json');
  expect(bridgeNotice(dir, '0.2.0-beta.17')).toEqual({});
});

test('a restart keeps the flags the daemon ran with', () => {
  expect(daemonFlags('C:\\Tools\\bun.exe --no-env-file D:\\agent-tools\\bin\\meshrooms.js daemon run --approvals')).toEqual({ approvals: true });
  expect(daemonFlags('/usr/bin/bun --no-env-file /srv/agent-tools/bin/meshrooms.js daemon run --bin-dir /opt/meshrooms/bin')).toEqual({ approvals: false, binDir: '/opt/meshrooms/bin' });
  expect(daemonFlags('bun meshrooms.js daemon run --approvals --bin-dir "C:\\Program Files\\Meshrooms bin"')).toEqual({ approvals: true, binDir: 'C:\\Program Files\\Meshrooms bin' });
  expect(daemonFlags('bun meshrooms.js daemon run --approvals-later')).toEqual({ approvals: false });
});

// Never a real daemon here: `daemon start` and `restart` act on the user's own daemon whatever MESHROOMS_* says, so a
// test that ran them would restart the machine's. The machine's side is daemonFlags above and the existing stop/start.
function fakeMachine(live?: { pid: number; version: string }, command = '', release = true) {
  const calls: unknown[][] = [];
  return { calls, deps: {
    live: () => live,
    command: (pid: number) => { calls.push(['command', pid]); return command; },
    stop: async () => { calls.push(['stop']); return { stopped: true, pid: live?.pid } as { stopped: boolean } & Record<string, unknown>; },
    start: async (bin: string | undefined, approvals: boolean) => { calls.push(['start', bin, approvals]); return { running: true, started: true, pid: 7 } as Record<string, unknown>; },
    install: (bin: string | undefined) => { calls.push(['install', bin]); return release; },
  } };
}

test("daemon restart with no daemon running starts none: it installs this version for the runners' next command", async () => {
  const machine = fakeMachine();
  expect(await restartDaemon(undefined, machine.deps, '0.2.0-beta.18')).toMatchObject({ running: false, restarted: false, version: '0.2.0-beta.18', note: expect.stringContaining('next command') });
  expect(machine.calls).toEqual([['install', undefined]]);
  // A checkout isn't a release: nothing is installed, and it says so.
  expect(await restartDaemon(undefined, fakeMachine(undefined, '', false).deps, '0.2.0-beta.18')).toMatchObject({ note: expect.stringContaining('nothing was installed') });
});

test('daemon restart installs this version first, then replaces the running daemon with it, with the flags it ran with', async () => {
  const machine = fakeMachine({ pid: 41, version: '0.2.0-beta.17' }, 'bun --no-env-file /srv/agent-tools/bin/meshrooms.js daemon run --approvals --bin-dir /opt/mr');
  expect(await restartDaemon(undefined, machine.deps, '0.2.0-beta.18')).toEqual({ running: true, started: true, pid: 7, restarted: true, previous: '0.2.0-beta.17', version: '0.2.0-beta.18' });
  expect(machine.calls).toEqual([['command', 41], ['install', '/opt/mr'], ['stop'], ['start', '/opt/mr', true]]);
  // A --bin-dir given to restart wins over the one it ran with.
  const given = fakeMachine({ pid: 41, version: '0.2.0-beta.17' }, 'bun meshrooms.js daemon run --bin-dir /opt/mr');
  await restartDaemon('/srv/bin', given.deps);
  expect(given.calls.at(-1)).toEqual(['start', '/srv/bin', false]);
  // One that can't be confirmed and stopped is left running, and nothing new starts beside it.
  const stuck = fakeMachine({ pid: 41, version: '0.2.0-beta.17' });
  stuck.deps.stop = async () => ({ stopped: false, running: true, pid: 41, reason: 'It did not stop within 15 s.' });
  expect(await restartDaemon(undefined, stuck.deps, '0.2.0-beta.18')).toMatchObject({ stopped: false, running: true, restarted: false });
  expect(stuck.calls.some(c => c[0] === 'start')).toBe(false);
  // Another daemon came up between the stop and the start (the app starts one): no claim of a restart.
  const raced = fakeMachine({ pid: 41, version: '0.2.0-beta.17' });
  raced.deps.start = async () => ({ running: true, started: false, pid: 99 });
  expect(await restartDaemon(undefined, raced.deps, '0.2.0-beta.18')).toMatchObject({ restarted: false, started: false, pid: 99, note: expect.stringContaining('newest installed version') });
});
