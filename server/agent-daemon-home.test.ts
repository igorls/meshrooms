/**
 * One daemon per machine looks after every agent folder: a second agent's folder (a new MESHROOMS_AGENT_HOME) is added
 * to the registry the running daemon reads, never given a daemon of its own and never left unsupervised.
 */
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAgent } from '../scripts/build-agent';
import { deviceId } from '../src/browser/protocol';
import { autoDaemonEnabled } from './agent-cli';
import { adoptAgentHome, daemonSupervises, readDaemonRecord, runningDaemon, writeDaemonRecord } from './agent-daemon';
import { knownAgentHomes } from './agent-watch';
import { CURRENT_AGENT_VERSION, MIN_AGENT_VERSION } from './browser/agent-version';
import { processRuns } from './browser/fake-runner';
import { requestDaemonStop } from './daemon-lifecycle';

const folders: string[] = [];
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), 'meshrooms-adopt-')); folders.push(dir); return dir; };
afterEach(() => { for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const alive = () => true;
const connected = (home: string) => mkdirSync(join(home, 'browser-agents'), { recursive: true });
const runningDaemonAt = (dir: string, registry: string, homes: string[]) =>
  writeDaemonRecord(dir, { pid: 4242, startedAt: Date.now() - 1000, at: Date.now(), version: 'test', registry, homes, rooms: [] });

test('a running daemon takes a new agent folder on through its registry, without a restart or a second daemon', () => {
  const root = scratch(), dir = join(root, 'daemon'), registry = join(root, 'agent-homes.json');
  const first = join(root, 'agents-first'), second = join(root, 'agents-second');
  runningDaemonAt(dir, registry, [first]);
  connected(first); connected(second);
  expect(daemonSupervises(second, alive, dir)).toBe(false);
  expect(adoptAgentHome(second, alive, dir)).toEqual({ supervised: true, registered: true });
  expect(knownAgentHomes(registry)).toEqual([second]);
  expect(daemonSupervises(second, alive, dir)).toBe(true);
  // A folder the daemon already looks after is left alone, and asking again changes nothing.
  expect(adoptAgentHome(first, alive, dir)).toEqual({ supervised: true, registered: false });
  expect(adoptAgentHome(second, alive, dir)).toEqual({ supervised: true, registered: false });
  expect(knownAgentHomes(registry)).toEqual([second]);
});

test('with no running daemon, or a registry that cannot be written, the folder is reported unsupervised', () => {
  const root = scratch(), dir = join(root, 'daemon'), home = join(root, 'agents-x');
  connected(home);
  expect(adoptAgentHome(home, alive, dir)).toEqual({ supervised: false, registered: false });
  runningDaemonAt(dir, join(root, 'agent-homes.json'), []);
  expect(adoptAgentHome(home, () => false, dir)).toEqual({ supervised: false, registered: false });
  // A registry path that is not a JSON file is never written.
  runningDaemonAt(dir, join(root, 'not-a-registry'), []);
  expect(adoptAgentHome(home, alive, dir)).toEqual({ supervised: false, registered: false });
});

test('the tray app\'s own daemon start, with no agent folder connected, registers nothing and warns of nothing', () => {
  // The tray runs `daemon start --approvals` with no MESHROOMS_* variables: its agent folder is the default one, which
  // holds nothing until an agent connects. The daemon and its registry are the same ones the CLI uses.
  const root = scratch(), dir = join(root, 'daemon'), registry = join(root, 'agent-homes.json'), empty = join(root, 'agents');
  runningDaemonAt(dir, registry, []);
  expect(adoptAgentHome(empty, alive, dir)).toEqual({ supervised: false, registered: false, nothingToSupervise: true });
  expect(knownAgentHomes(registry)).toEqual([]);
});

test('a folder adopted from the command line is in the registry the tray\'s daemon reads, so it shows in daemon status', () => {
  const root = scratch(), dir = join(root, 'daemon'), registry = join(root, 'agent-homes.json'), home = join(root, 'agents-grok');
  runningDaemonAt(dir, registry, []);
  connected(home);
  adoptAgentHome(home, alive, dir);
  // `daemon status` (what the tray polls) and the supervisor both read this one file.
  expect(knownAgentHomes(registry)).toEqual([home]);
});

test('autoDaemonEnabled turns on for built npm-bridge invocations on the user daemon dir, across custom MESHROOMS_AGENT_HOME, and stays off in isolated sandboxes or wakes', () => {
  const userHome = scratch(), trustedBin = join(userHome, 'my-bin'), outsideBin = scratch();
  mkdirSync(trustedBin, { recursive: true });
  const bundle = join(userHome, '.meshrooms', 'bin', 'meshrooms-0.3.0.js');
  // Default home and custom MESHROOMS_AGENT_HOME both share the single machine daemon.
  expect(autoDaemonEnabled({}, bundle, userHome)).toBe(true);
  expect(autoDaemonEnabled({ MESHROOMS_AGENT_HOME: join(userHome, '.meshrooms', 'agents-b') }, bundle, userHome)).toBe(true);
  expect(autoDaemonEnabled({ MESHROOMS_BIN_DIR: trustedBin }, bundle, userHome)).toBe(true);
  // Explicit off switch, wake mode, source mode, isolated registry/daemon dir, or untrusted bin dir stay off.
  expect(autoDaemonEnabled({ MESHROOMS_AUTO_DAEMON: '0' }, bundle, userHome)).toBe(false);
  expect(autoDaemonEnabled({ MESHROOMS_WAKE_ROOM: crypto.randomUUID() }, bundle, userHome)).toBe(false);
  expect(autoDaemonEnabled({}, undefined, userHome)).toBe(false);
  expect(autoDaemonEnabled({ MESHROOMS_AUTO_DAEMON: '1' }, undefined, userHome)).toBe(true);
  expect(autoDaemonEnabled({ MESHROOMS_AGENT_REGISTRY: join(userHome, 'custom', 'agent-homes.json') }, bundle, userHome)).toBe(false);
  expect(autoDaemonEnabled({ MESHROOMS_DAEMON_DIR: join(userHome, 'custom-daemon') }, bundle, userHome)).toBe(false);
  expect(autoDaemonEnabled({ MESHROOMS_BIN_DIR: outsideBin }, bundle, userHome)).toBe(false);
});

test('concurrent recordAgentHome calls across processes preserve every custom MESHROOMS_AGENT_HOME without clobbering', async () => {
  const root = scratch(), registry = join(root, 'agent-homes.json');
  const watchMod = join(import.meta.dir, 'agent-watch.ts').replaceAll('\\', '/');
  const names = Array.from({ length: 6 }, (_, i) => join(root, `agents-${i}`));
  const children = names.map(dir => Bun.spawn([
    process.execPath, '-e',
    `import { recordAgentHome } from '${watchMod}'; recordAgentHome(${JSON.stringify(dir)}, ${JSON.stringify(registry)});`,
  ], { stderr: 'pipe' }));
  for (const child of children) {
    const code = await child.exited;
    const err = await new Response(child.stderr).text();
    expect(err).toBe('');
    expect(code).toBe(0);
  }
  const recorded = knownAgentHomes(registry).map(p => process.platform === 'win32' ? p.toLowerCase() : p).sort();
  expect(recorded).toEqual(names.map(p => process.platform === 'win32' ? p.toLowerCase() : p).sort());
}, 30_000);

test('unified npm bridge: two agents with different MESHROOMS_AGENT_HOME connecting concurrently without desktop app share ONE hosted daemon', async () => {
  const root = scratch(), userHome = join(root, 'home'), cache = join(root, 'bunx-cache');
  mkdirSync(userHome, { recursive: true });
  const daemonPath = join(userHome, '.meshrooms', 'daemon');
  const homeA = join(userHome, '.meshrooms', 'agents-a'), homeB = join(userHome, '.meshrooms', 'agents-b');
  const roomA = crypto.randomUUID(), roomB = crypto.randomUUID();
  const redeemed = new Set<string>();
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      if (new URL(request.url).pathname === '/api/lobby/health') {
        return Response.json({ ok: true, revision: 'test', minAgentVersion: MIN_AGENT_VERSION, currentAgentVersion: CURRENT_AGENT_VERSION });
      }
      const { command, publicKey } = await request.json() as any;
      if (command.action === 'agent-redeem') { redeemed.add(command.roomId); return Response.json({ ok: true }); }
      if (command.action === 'status') {
        return Response.json({
          roomId: command.roomId, deviceId: await deviceId(publicKey), title: 'Room', epoch: 'e', hostOnline: true,
          ...(redeemed.has(command.roomId) ? { request: { state: 'pending' } } : {}),
        });
      }
      return Response.json({ error: 'Not in this test.' }, { status: 400 });
    },
  });
  const baseEnv: Record<string, string | undefined> = { ...process.env, HOME: userHome, USERPROFILE: userHome };
  for (const key of Object.keys(baseEnv)) {
    if (/^MESHROOMS_/i.test(key)) delete baseEnv[key];
  }
  const run = async (script: string, args: string[], agentHome: string) => {
    const child = Bun.spawn([process.execPath, script, ...args], {
      cwd: root,
      env: { ...baseEnv, MESHROOMS_AGENT_HOME: agentHome },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { out, err, code };
  };
  const token = 'x'.repeat(43), secret = 'K'.repeat(43);
  const pidsToClean: number[] = [];
  try {
    const { file } = await buildAgent(cache);
    // Connect Agent A and Agent B concurrently without any desktop app or prior `daemon start`.
    const [resA, resB] = await Promise.all([
      run(file, ['connect', `http://127.0.0.1:${server.port}/agent/${roomA}#${token}&k=${secret}`, '--harness', 'Test', '--model', 'a'], homeA),
      run(file, ['connect', `http://127.0.0.1:${server.port}/agent/${roomB}#${token}&k=${secret}`, '--harness', 'Test', '--model', 'b'], homeB),
    ]);
    expect(resA.err).toBe('');
    expect(resB.err).toBe('');
    expect(resA.code).toBe(0);
    expect(resB.code).toBe(0);
    const outA = JSON.parse(resA.out), outB = JSON.parse(resB.out);
    const live = runningDaemon(processRuns, daemonPath);
    expect(live).toBeDefined();
    pidsToClean.push(live!.pid);
    if (live?.keeper) pidsToClean.push(live.keeper);
    // Exactly ONE unified machine daemon hosts both rooms with hosted runners, hosted watchers, local peers, and served listens enabled.
    expect(live).toMatchObject({ runners: 'hosted', localPeers: true, watchers: 'hosted', listens: true });
    expect(outA).toMatchObject({ roomId: roomA, runnerPid: live!.pid });
    expect(outB).toMatchObject({ roomId: roomB, runnerPid: live!.pid });
    // Either the daemon already hosted the runner before repairRunner ran ('kept') or repairRunner deferred to it ('daemon').
    expect(['daemon', 'kept']).toContain(outA.bridge.runner);
    expect(['daemon', 'kept']).toContain(outB.bridge.runner);
    // Both rooms' runner.json name the single daemon as host, never separate runner processes.
    expect(JSON.parse(readFileSync(join(homeA, 'browser-agents', roomA, 'runner.json'), 'utf8'))).toMatchObject({ pid: live!.pid, host: 'daemon' });
    expect(JSON.parse(readFileSync(join(homeB, 'browser-agents', roomB, 'runner.json'), 'utf8'))).toMatchObject({ pid: live!.pid, host: 'daemon' });
    // `daemon status` reports both rooms supervised under that single daemon PID, including `watchers: 'hosted'` and `listens: 'served'`.
    const launcher = join(userHome, '.meshrooms', 'bin', 'meshrooms.js');
    const status = await run(launcher, ['daemon', 'status'], homeA);
    expect(status.code).toBe(0);
    const parsedStatus = JSON.parse(status.out);
    expect(parsedStatus).toMatchObject({ running: true, pid: live!.pid, runners: 'hosted', watchers: 'hosted', listens: 'served' });
    const supervisedRooms = (parsedStatus.rooms as { roomId: string }[]).map(r => r.roomId).sort();
    expect(supervisedRooms).toEqual([roomA, roomB].sort());
    // Seed room B with admitted members and a mention: `listen --until-addressed` via the launcher is served immediately
    // through the single daemon for custom MESHROOMS_AGENT_HOME B without spawning a separate bridge listener.
    const dirB = join(homeB, 'browser-agents', roomB);
    const alex = crypto.randomUUID(), wren = crypto.randomUUID(), dev = 'a'.repeat(64);
    writeFileSync(join(dirB, 'members.json'), JSON.stringify({
      memberId: wren, ownerId: alex,
      members: [{ id: alex, name: 'Alex', role: 'human' }, { id: wren, name: 'Wren', role: 'agent', operatorId: alex }],
      devices: [],
    }));
    const msgId = crypto.randomUUID();
    writeFileSync(join(dirB, 'messages.json'), JSON.stringify([{
      packet: { body: { kind: 'message', roomId: roomB, id: msgId, deviceId: dev, memberId: alex, text: '@Wren hello from unified bridge', at: Date.now() }, signature: '' },
      targets: [], receipts: [],
    }]));
    const listenedB = await run(launcher, ['listen', '--room', roomB, '--until-addressed', '--no-session-check'], homeB);
    expect(listenedB.code).toBe(0);
    expect(JSON.parse(listenedB.out)).toMatchObject({ roomId: roomB, addressed: [msgId] });
    // The daemon log confirms it served the listen directly for custom home B.
    expect(readFileSync(join(daemonPath, 'daemon.log'), 'utf8')).toContain(`listen: serving ${roomB}`);
    // Stop cleanly through the launcher.
    const stopped = await run(launcher, ['daemon', 'stop'], homeA);
    expect(stopped.code).toBe(0);
    expect(JSON.parse(stopped.out)).toMatchObject({ stopped: true, pid: live!.pid });
  } finally {
    const rec = readDaemonRecord(daemonPath);
    if (rec?.pid) {
      try { requestDaemonStop(daemonPath, rec.pid); } catch { /* Best effort. */ }
      pidsToClean.push(rec.pid);
    }
    if (rec?.keeper) pidsToClean.push(rec.keeper);
    for (const pid of new Set(pidsToClean)) {
      if (processRuns(pid)) try { process.kill(pid, 'SIGKILL'); } catch { /* Already gone. */ }
    }
    server.stop(true);
  }
}, 120_000);
