/**
 * Telling an agent's operator about a newer bridge: the version order, `listen`'s notice (told once per version, from
 * what the runner heard from the room service), and `daemon restart`, the command the notice gives.
 */
import { afterEach, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bridgeOutdated, bridgeUpdateCommand, compareVersions, isVersion } from '../src/browser/versions';
import { agentCli, bridgeNotice, daemonFlags, restartDaemon } from './agent-cli';
import { createSupervisor, type RoomRef, type SupervisorDeps } from './agent-daemon';
import { installBridgeBundle, LAUNCHER } from './agent-install';
import {
  BRIDGE_MANIFEST_KIND,
  BRIDGE_MANIFEST_SCHEMA,
  canonicalBridgeManifestBytes,
  createDaemonAutoUpdater,
  createSelfRestartHandler,
  createTarGz,
  writeAutoUpdatePolicy,
  type BridgeUpdateManifest,
  type BridgeUpdateManifestPayload,
} from './bridge-auto-update';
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

test('daemon supervisor defers bridge auto-update while any room has an active wake, then installs and restarts once idle', async () => {
  const root = scratch();
  const homeDir = join(root, 'home');
  const daemonPath = join(homeDir, '.meshrooms', 'daemon');
  const binPath = join(homeDir, '.meshrooms', 'bin');
  const agentHome = join(homeDir, '.meshrooms', 'agents', 'default');
  const roomId = '33333333-3333-4333-8333-333333333333';
  const roomDir = join(agentHome, 'browser-agents', roomId);
  mkdirSync(daemonPath, { recursive: true });
  mkdirSync(binPath, { recursive: true });
  mkdirSync(join(roomDir, 'live'), { recursive: true });

  const initBundle = join(root, 'init.js');
  writeFileSync(initBundle, '#!/usr/bin/env bun\nexport async function main() { return "0.3.0-beta.1"; }\n');
  const installed = installBridgeBundle(initBundle, '0.3.0-beta.1', binPath);
  writeAutoUpdatePolicy(daemonPath, 'beta', { roomDirs: [roomDir] });
  writeFileSync(join(roomDir, 'live', BRIDGE_CURRENT_FILE), JSON.stringify({ current: '0.3.0-beta.2', at: 1 }));

  // Sign a 0.3.0-beta.2 manifest + tarball with a test Minisign Ed25519 keypair.
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const keyId = randomBytes(8);
  const pubRaw = Buffer.concat([Buffer.from('Ed', 'latin1'), keyId, spki.subarray(spki.length - 32)]);
  const pubkeyB64 = Buffer.from(`untrusted comment: minisign public key\n${pubRaw.toString('base64')}\n`, 'utf8').toString('base64');
  const signMinisign = (data: Buffer, version: string) => {
    const prehash = createHash('blake2b512').update(data).digest();
    const sig = cryptoSign(null, prehash, privateKey);
    const sigBlock = Buffer.concat([Buffer.from('ED', 'latin1'), keyId, sig]);
    const comment = `timestamp:1\tfile:manifest.json\tversion:${version}`;
    const globalSig = cryptoSign(null, Buffer.concat([sig, Buffer.from(comment, 'utf8')]), privateKey);
    return Buffer.from(`untrusted comment: test\n${sigBlock.toString('base64')}\ntrusted comment: ${comment}\n${globalSig.toString('base64')}\n`, 'utf8').toString('base64');
  };

  const tarball = createTarGz({
    'package/package.json': JSON.stringify({ name: '@wormdb/meshrooms', version: '0.3.0-beta.2' }),
    'package/bin/meshrooms.js': '#!/usr/bin/env bun\nexport async function main() { return "0.3.0-beta.2"; }\n',
  });
  const manifestUrl = 'https://meshrooms.ai/bridge/latest.json';
  const payload: BridgeUpdateManifestPayload = {
    kind: BRIDGE_MANIFEST_KIND,
    schema: BRIDGE_MANIFEST_SCHEMA,
    version: '0.3.0-beta.2',
    pub_date: '2026-12-28T06:00:00.000Z',
    url: 'https://meshrooms.ai/bridge/releases/0.3.0-beta.2/wormdb-meshrooms-0.3.0-beta.2.tgz',
    sha256: createHash('sha256').update(tarball).digest('hex'),
    sha512: createHash('sha512').update(tarball).digest('hex'),
  };
  const manifest: BridgeUpdateManifest = {
    ...payload,
    signature: signMinisign(canonicalBridgeManifestBytes(payload), '0.3.0-beta.2'),
  };

  let wakeRunning = true;
  let now = 10_000;
  // Model runDaemon's real self-restart loop (no self-deadlocking stopDaemon call inside tick()).
  let stopping = false;
  let returning = false;
  let restarting: string | undefined;
  let restartLauncher: string | undefined;
  const updater = createDaemonAutoUpdater({
    daemonDir: daemonPath,
    binDir: binPath,
    home: homeDir,
    runningVersion: '0.3.0-beta.1',
    scriptPath: installed.installed, // Even if started from versioned bundle, self-restart spawns the updated launcher!
    pubkey: pubkeyB64,
    manifestUrl,
    minCheckIntervalMs: 0,
    now: () => now,
    hasActiveWakes: () => wakeRunning,
    fetcher: (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === manifestUrl) return new Response(JSON.stringify(manifest), { status: 200 });
      if (url === manifest.url) return new Response(new Uint8Array(tarball), { status: 200 });
      return new Response('not found', { status: 404 });
    }) as typeof fetch,
    restart: createSelfRestartHandler({
      detached: true,
      crashRestart: 'keeper',
      onSchedule: req => {
        restartLauncher = req.launcher;
        restarting = req.reason;
        returning = true;
        stopping = true;
      },
    }),
  });

  const roomRef: RoomRef = { home: agentHome, roomId, dir: roomDir };
  let idleHookCalls = 0;
  const deps: SupervisorDeps = {
    now: () => now,
    homes: () => [agentHome],
    rooms: () => [roomRef],
    look: () => ({ stamp: 's1', stopped: false }),
    repairRunner: async () => ({ outcome: 'kept', pid: 100 }),
    stopRunner: async () => true,
    release: async () => ({ runner: 'none', watcher: 'none' }),
    retire: () => {},
    migrateBinding: () => undefined,
    findWatcher: () => undefined,
    startWatcher: async () => undefined,
    stopWatcher: async () => {},
    busy: (_room, what) => (what === 'watcher' && wakeRunning ? 'a wake is running' : undefined),
    stopping: () => stopping,
    rotateLogs: () => {},
    log: () => {},
    heartbeat: () => {},
    onIdleWindow: async ({ rooms }) => {
      idleHookCalls++;
      await updater.checkOnIdle(rooms);
    },
  };
  const supervisor = createSupervisor(deps);

  // Tick 1: wake is running -> supervisor MUST NOT invoke onIdleWindow or schedule self-restart.
  await supervisor.tick();
  expect(idleHookCalls).toBe(0);
  expect(stopping).toBe(false);
  expect(restarting).toBeUndefined();
  expect(readFileSync(join(binPath, LAUNCHER), 'utf8')).toContain('meshrooms-0.3.0-beta.1.js');

  // Tick 2: wake finished -> supervisor invokes onIdleWindow, installs 0.3.0-beta.2, and schedules clean self-restart onto LAUNCHER!
  wakeRunning = false;
  now += 5_000;
  await supervisor.tick();
  expect(idleHookCalls).toBe(1);
  expect(stopping).toBe(true);
  expect(returning).toBe(true);
  expect(restarting).toBe('auto-update: 0.3.0-beta.1 -> 0.3.0-beta.2');
  expect(restartLauncher).toBe(join(binPath, LAUNCHER));
  expect(readFileSync(join(binPath, LAUNCHER), 'utf8')).toContain('meshrooms-0.3.0-beta.2.js');
});

test('real CLI path: daemon auto-update configures policy, daemon status surfaces autoUpdate, and wakes are refused', async () => {
  const root = scratch();
  const isolatedDaemonDir = join(root, 'daemon');
  mkdirSync(isolatedDaemonDir, { recursive: true });
  const prevDaemonDir = process.env.MESHROOMS_DAEMON_DIR;
  const prevWakeRoom = process.env.MESHROOMS_WAKE_ROOM;
  process.env.MESHROOMS_DAEMON_DIR = isolatedDaemonDir;
  delete process.env.MESHROOMS_WAKE_ROOM;

  try {
    const statusBefore = await agentCli(['daemon', 'status']) as { autoUpdate?: { policy: string; lastOutcome: string | null } };
    expect(statusBefore.autoUpdate).toMatchObject({ policy: 'off', lastOutcome: null });

    const inspect = await agentCli(['daemon', 'auto-update']) as { policy: string; configPath: string };
    expect(inspect.policy).toBe('off');
    expect(inspect.configPath).toBe(join(isolatedDaemonDir, 'auto-update.json'));

    const setBeta = await agentCli(['daemon', 'auto-update', 'beta']) as { policy: string; changed?: boolean };
    expect(setBeta).toMatchObject({ policy: 'beta', changed: true });

    const statusAfter = await agentCli(['daemon', 'status']) as { autoUpdate?: { policy: string } };
    expect(statusAfter.autoUpdate?.policy).toBe('beta');

    // Inside a wake, `daemon auto-update` is strictly refused and leaves the policy untouched.
    process.env.MESHROOMS_WAKE_ROOM = '44444444-4444-4444-8444-444444444444';
    await expect(agentCli(['daemon', 'auto-update', 'any'])).rejects.toThrow("isn't available to an agent the room watcher woke");
    delete process.env.MESHROOMS_WAKE_ROOM;

    const statusStillBeta = await agentCli(['daemon', 'status']) as { autoUpdate?: { policy: string } };
    expect(statusStillBeta.autoUpdate?.policy).toBe('beta');

    const setOff = await agentCli(['daemon', 'auto-update', 'off']) as { policy: string; changed?: boolean };
    expect(setOff).toMatchObject({ policy: 'off', changed: true });
  } finally {
    if (prevDaemonDir === undefined) delete process.env.MESHROOMS_DAEMON_DIR;
    else process.env.MESHROOMS_DAEMON_DIR = prevDaemonDir;
    if (prevWakeRoom === undefined) delete process.env.MESHROOMS_WAKE_ROOM;
    else process.env.MESHROOMS_WAKE_ROOM = prevWakeRoom;
  }
});
