/**
 * Built-bridge E2E test: connect, self-install, launcher execution after cache deletion,
 * older-runner version replacement, and clean stop (split from bridge-install.test.ts for parallel execution).
 */
import { expect, test } from 'bun:test';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BRIDGE_VERSION, MANIFEST } from '../agent-install';
import { buildAgent } from '../../scripts/build-agent';
import { testDirectory } from '../test-directory';
import { CURRENT_AGENT_VERSION, MIN_AGENT_VERSION } from './agent-version';
import { processRuns } from './fake-runner';
import { fakeRoom, secret, token } from './bridge-install-kit';

test('the built bridge connects without writing into the current folder, and its runner outlives the bunx copy', async () => {
  const dir = testDirectory('bridge-connect'), server = fakeRoom(MIN_AGENT_VERSION, CURRENT_AGENT_VERSION), room = crypto.randomUUID();
  const project = join(dir.path, 'project'), cache = join(dir.path, 'bunx-cache'), bin = join(dir.path, 'bin');
  mkdirSync(project);
  const env = { ...process.env, MESHROOMS_AGENT_HOME: join(dir.path, 'agents'), MESHROOMS_BIN_DIR: bin, MESHROOMS_AGENT_REGISTRY: join(dir.path, 'agent-homes.json'), MESHROOMS_DAEMON_DIR: join(dir.path, 'daemon') };
  const run = async (script: string, args: string[]) => {
    const child = Bun.spawn([process.execPath, script, ...args], { cwd: project, env, stdout: 'pipe', stderr: 'pipe' });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { out, err, code };
  };
  let runner: number | undefined;
  const runners: number[] = [];
  const track = () => { try { const pid = Number(readFileSync(join(dir.path, 'agents', 'browser-agents', room, 'runner.pid'), 'utf8')); if (pid > 1 && !runners.includes(pid)) runners.push(pid); } catch { /* None yet. */ } };
  try {
    const { file } = await buildAgent(cache);
    const connected = await run(file, ['connect', `http://127.0.0.1:${server.port}/agent/${room}#${token}&k=${secret}`, '--harness', 'Test', '--model', 'test-model']);
    expect(connected.err).toBe('');
    const result = JSON.parse(connected.out);
    runner = result.runnerPid;
    runners.push(runner!);
    expect(result).toMatchObject({ state: 'waiting-for-host', roomId: room, bridge: { version: BRIDGE_VERSION, launcher: join(bin, 'meshrooms.js'), runner: 'started' } });
    // Next steps run the installed launcher, which never goes through Bun's package cache; `bun x` comes only with an exact version.
    const next = result.next.join('\n');
    expect(next).toContain(`bun "${join(bin, 'meshrooms.js')}" listen --room ${room}`);
    expect(next).toContain(`bun x @wormdb/meshrooms@${CURRENT_AGENT_VERSION} <command>`);
    expect(next).not.toMatch(/(?:bunx|bun x) @wormdb\/meshrooms(?!@\d)/);
    // Nothing lands in the project; the bridge lives in its own folder.
    expect(readdirSync(project)).toEqual([]);
    // The bundle, the light listen client it carries, and the launcher that tries the client first.
    expect(readdirSync(bin).sort()).toEqual([MANIFEST, `meshrooms-${BRIDGE_VERSION}.js`, `meshrooms-${BRIDGE_VERSION}.listen.js`, 'meshrooms.js']);
    expect(readFileSync(join(bin, 'meshrooms.js'), 'utf8')).toContain(`meshrooms-${BRIDGE_VERSION}.listen.js`);

    // Clearing the bunx cache (or deleting a downloaded bridge) leaves the runner and the installed launcher working.
    rmSync(cache, { recursive: true });
    const launcher = join(bin, 'meshrooms.js');
    const status = await run(launcher, ['status', '--room', room]);
    expect(status.err).toBe('');
    // status names the runner and how long ago the room service answered it (null until its first answer).
    expect(JSON.parse(status.out)).toMatchObject({ roomId: room, runner: { pid: runner } });

    // A runner of another version (here: recorded as older), or one from a downloaded meshrooms-agent.js that recorded
    // no version, is replaced by the installed version on the next command that needs it.
    const alive = processRuns;
    const record = join(dir.path, 'agents', 'browser-agents', room, 'runner.json');
    // With its start time, so a stop can tell it from a process that later gets its pid.
    expect(JSON.parse(readFileSync(record, 'utf8'))).toEqual({ pid: runner, version: BRIDGE_VERSION, started: expect.any(String) });
    for (const older of [() => writeFileSync(record, JSON.stringify({ pid: runner, version: '0.1.0' })), () => rmSync(record)]) {
      older();
      const before = runner!;
      // runner.pid is written by the command itself before it returns: every runner it started is tracked at once.
      const replaced = await run(launcher, ['decisions', '--room', room]);
      track();
      expect(replaced.err).toBe('');
      runner = JSON.parse((await run(launcher, ['status', '--room', room])).out).runner?.pid;
      expect(runner).toBeNumber();
      expect(runner).not.toBe(before);
      expect(alive(before)).toBe(false);
      expect(JSON.parse(readFileSync(record, 'utf8'))).toEqual({ pid: runner, version: BRIDGE_VERSION, started: expect.any(String) });
    }
    // A runner of the installed version is kept.
    expect((await run(launcher, ['decisions', '--room', room])).err).toBe('');
    expect(JSON.parse((await run(launcher, ['status', '--room', room])).out).runner?.pid).toBe(runner);

    expect(JSON.parse((await run(launcher, ['stop', '--room', room])).out)).toEqual({ stopped: true });
    expect(readdirSync(project)).toEqual([]);
  } finally {
    track();
    for (const pid of runners) try { process.kill(pid); } catch { /* Already gone. */ }
    server.stop(true);
    dir.cleanup();
  }
}, 60_000);
