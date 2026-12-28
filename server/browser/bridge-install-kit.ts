/**
 * Shared test harness for bridge-install*.test.ts: fakeRoom stand-in, connect token/secret,
 * and built-bridge runner/repair harness.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BRIDGE_VERSION } from '../agent-install';
import { buildAgent } from '../../scripts/build-agent';
import { deviceId } from '../../src/browser/protocol';
import { testDirectory } from '../test-directory';
import { CURRENT_AGENT_VERSION, MIN_AGENT_VERSION } from './agent-version';
import { fakeRunner, type FakeKind } from './fake-runner';

/**
 * A room service stand-in: /api/lobby/health reports `minimum`; `status` answers for this device, and after the link is
 * redeemed the agent waits for the host (so the runner keeps polling rather than exiting).
 * `health.down` makes the health endpoint fail, as in an outage.
 */
export function fakeRoom(minimum: string, current?: string, health = { down: false }) {
  let redeemed = false;
  return Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(request) {
    if (new URL(request.url).pathname === '/api/lobby/health') {
      if (health.down) return new Response('Service Unavailable', { status: 503 });
      return Response.json({ ok: true, revision: 'test', minAgentVersion: minimum, currentAgentVersion: current });
    }
    const { command, publicKey } = await request.json() as any;
    if (command.action === 'agent-redeem') { redeemed = true; return Response.json({ ok: true }); }
    if (command.action === 'status') return Response.json({ roomId: command.roomId, deviceId: await deviceId(publicKey), title: 'Room', epoch: 'e', hostOnline: true,
      ...(redeemed ? { request: { state: 'pending' } } : {}) });
    return Response.json({ error: 'Not in this test.' }, { status: 400 });
  } });
}

export const token = 'x'.repeat(43), secret = 'K'.repeat(43);

/** Sets up a connected built bridge with stopped runner, fake-runner planter, and guaranteed process cleanup. */
export async function setupBuiltBridgeRepair(prefix: string) {
  const health = { down: false };
  const dir = testDirectory(prefix), server = fakeRoom(MIN_AGENT_VERSION, CURRENT_AGENT_VERSION, health), room = crypto.randomUUID();
  const project = join(dir.path, 'project'), cache = join(dir.path, 'bunx-cache'), bin = join(dir.path, 'bin');
  mkdirSync(project);
  const env = { ...process.env, MESHROOMS_AGENT_HOME: join(dir.path, 'agents'), MESHROOMS_BIN_DIR: bin, MESHROOMS_AGENT_REGISTRY: join(dir.path, 'agent-homes.json'), MESHROOMS_DAEMON_DIR: join(dir.path, 'daemon') };
  const run = async (script: string, args: string[], extra: Record<string, string> = {}) => {
    const child = Bun.spawn([process.execPath, script, ...args], { cwd: project, env: { ...env, ...extra }, stdout: 'pipe', stderr: 'pipe' });
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { out, err };
  };
  const launcher = join(bin, 'meshrooms.js'), roomDir = join(dir.path, 'agents', 'browser-agents', room);
  const runners: number[] = [], fakes: { kill: () => void }[] = [];
  const track = () => { try { const pid = Number(readFileSync(join(roomDir, 'runner.pid'), 'utf8')); if (pid > 1 && !runners.includes(pid)) runners.push(pid); } catch { /* None yet. */ } };
  const bridge = async (args: string[], extra: Record<string, string> = {}) => { try { return await run(launcher, args, extra); } finally { track(); } };
  const plant = async (kind: FakeKind, verb: 'run' | 'watch-run' = 'run') => {
    const fake = await fakeRunner(join(dir.path, 'fake'), room, { kind, verb, ...(verb === 'run' ? { proofFile: join(roomDir, 'runner-alive.json') } : {}) });
    fakes.push(fake);
    if (verb === 'watch-run') writeFileSync(join(roomDir, 'watch.pid'), String(fake.pid));
    else {
      writeFileSync(join(roomDir, 'runner.pid'), String(fake.pid));
      writeFileSync(join(roomDir, 'runner.json'), JSON.stringify({ pid: fake.pid, version: BRIDGE_VERSION, started: fake.started }));
    }
    return fake;
  };
  const runnerPid = () => Number(readFileSync(join(roomDir, 'runner.pid'), 'utf8'));
  const status = async () => JSON.parse((await bridge(['status', '--room', room])).out);
  const cleanup = async () => {
    for (const fake of fakes) fake.kill();
    if (existsSync(launcher) && existsSync(roomDir)) await run(launcher, ['stop', '--room', room]).catch(() => {});
    track();
    for (const pid of runners) try { process.kill(pid); } catch { /* Already gone. */ }
    server.stop(true);
    dir.cleanup();
  };
  try {
    const { file } = await buildAgent(cache);
    await run(file, ['connect', `http://127.0.0.1:${server.port}/agent/${room}#${token}&k=${secret}`]);
    track();
  } catch (err) {
    await cleanup();
    throw err;
  }
  return { health, dir, server, room, roomDir, launcher, bridge, plant, runnerPid, status, cleanup };
}
