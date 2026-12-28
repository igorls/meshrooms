/**
 * Shared real-daemon person runner test body used by person-daemon-hosted.test.ts and person-daemon-standalone.test.ts
 * (split from person-pairing.test.ts so hosted and standalone daemon runs execute in parallel).
 */
import { expect } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentCli } from './agent-cli';
import { daemonDir, HOSTED_RUNNERS_FILE, runningDaemon } from './agent-daemon';
import { processRuns } from './browser/fake-runner';
import { localControlToken, readLocalApi, requestBrowserLink } from './local-api';
import { initPerson, joinRoom, personAgent, personHome, roomState } from './person';
import { cleanups, folders, hostedRoom, noRunner, until } from './person-test-kit';

export async function runPersonDaemonTest(hosted: boolean) {
  const { dir } = folders(), room = await hostedRoom();
  const registry = join(dir, 'agent-homes.json'), home = join(dir, 'person'), daemon = join(dir, 'daemon');
  await Bun.write(registry, '[]');
  await initPerson(home);
  await joinRoom({ url: room.url, kind: 'person', name: 'Robin', label: 'Meshrooms app' }, noRunner, home);
  const env: Record<string, string | undefined> = { ...process.env, MESHROOMS_AGENT_REGISTRY: registry, MESHROOMS_AGENT_HOME: join(dir, 'agents'), MESHROOMS_LOCAL_PORT: '0' };
  for (const key of ['MESHROOMS_DAEMON_DIR', 'MESHROOMS_PERSON_HOME', 'MESHROOMS_HOSTED_RUNNERS']) delete env[key];
  // Nothing set is the default, hosted; off as `daemon hosting off` says it.
  if (!hosted) { mkdirSync(daemon, { recursive: true }); writeFileSync(join(daemon, HOSTED_RUNNERS_FILE), JSON.stringify({ hosted: false })); }
  expect(personHome(env as Record<string, string>)).toBe(home);
  expect(daemonDir(env as Record<string, string>)).toBe(daemon);
  const cli = join(import.meta.dir, 'agent-cli.ts');
  const child = spawn(process.execPath, [cli, 'daemon', 'run'], { env, stdio: 'ignore', detached: true, windowsHide: true });
  child.unref();
  const agent = personAgent(room.roomId, home);
  cleanups.push(() => {
    try { process.kill(child.pid!, 'SIGKILL'); } catch { /* Gone. */ }
    if (!existsSync(join(agent.dir, 'runner.pid'))) return;
    const runner = Number(readFileSync(join(agent.dir, 'runner.pid'), 'utf8'));
    if (runner) try { process.kill(runner, 'SIGKILL'); } catch { /* Gone. */ }
  });
  await until(() => runningDaemon(processRuns, daemon)?.pid === child.pid, 30_000);
  // The daemon starts the room's runner (person-run), which polls while the request waits.
  // The admission request can already be waiting before the child has booted.
  await until(() => roomState(agent).state === 'waiting' && existsSync(join(agent.dir, 'runner.pid'))
    && existsSync(join(agent.dir, 'runner.log')) && readFileSync(join(agent.dir, 'runner.log'), 'utf8').includes('waiting for admission'), 60_000);
  const runnerPid = Number(readFileSync(join(agent.dir, 'runner.pid'), 'utf8'));
  expect(processRuns(runnerPid)).toBe(true);
  // Hosted, the runner's pid is the daemon's, and runner.json says the daemon hosts it.
  expect(runnerPid === child.pid).toBe(hosted);
  if (hosted) expect(JSON.parse(readFileSync(join(agent.dir, 'runner.json'), 'utf8'))).toMatchObject({ pid: child.pid, host: 'daemon' });
  expect(readFileSync(join(agent.dir, 'runner.log'), 'utf8')).toContain('waiting for admission');
  await room.host.send('decide', room.roomId, { requestId: (await room.host.status(room.roomId)).requests![0].id, admit: true });
  await until(() => roomState(agent).state === 'joined', 30_000);
  const record = runningDaemon(processRuns, daemon)!;
  expect(record.homes).toContain(home);

  // The local API, served by the daemon: a browser link, and the room as the API shows it.
  const api = await until(() => readLocalApi(daemon), 30_000);
  expect(api.pid).toBe(child.pid!);
  const link = await requestBrowserLink(daemon, processRuns);
  expect(link.url).toStartWith(`http://127.0.0.1:${api.port}/#access=`);
  const rooms = await (await fetch(`http://127.0.0.1:${api.port}/api/local/rooms`, { headers: { Authorization: `Bearer ${localControlToken(api.secret)}` } })).json() as { rooms: { roomId: string; state: string; title: string; connected: boolean }[] };
  expect(rooms.rooms).toEqual([expect.objectContaining({ roomId: room.roomId, state: 'joined', title: 'Design review', connected: true })]);
  // The commands the app runs, against this daemon: the daemon's identity, then the challenge, then a link.
  process.env.MESHROOMS_DAEMON_DIR = daemon; process.env.MESHROOMS_PERSON_HOME = home;
  try {
    expect(await agentCli(['person', 'status'])).toMatchObject({ initialized: true, joined: 1, daemon: { pid: child.pid }, localApi: `http://127.0.0.1:${api.port}` });
    expect((await agentCli(['person', 'open']) as { url: string }).url).toStartWith(`http://127.0.0.1:${api.port}/#access=`);
    expect(await agentCli(['person', 'rooms'])).toEqual([expect.objectContaining({ roomId: room.roomId, state: 'joined', runner: runnerPid })]);
    // A join link's room, once admitted, opens at that room; a room not on the person's list doesn't open.
    expect((await agentCli(['person', 'open', '--room', room.roomId]) as { url: string }).url).toStartWith(`http://127.0.0.1:${api.port}/r/${room.roomId}#access=`);
    await expect(agentCli(['person', 'open', '--room', crypto.randomUUID()])).rejects.toThrow('not in that room');
    await expect(agentCli(['person', 'open', '--room', '../x'])).rejects.toThrow('not in that room');
  } finally { delete process.env.MESHROOMS_DAEMON_DIR; delete process.env.MESHROOMS_PERSON_HOME; }
  // person join is the app's, like pair: refused without the running daemon's control token on stdin; with it, a room
  // already joined asks nothing again.
  const joinCli = (input: string) => spawnSync(process.execPath, [cli, 'person', 'join', room.url, '--name', 'Robin'],
    { env: { ...env, MESHROOMS_DAEMON_DIR: daemon, MESHROOMS_PERSON_HOME: home }, input, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  for (const proof of ['', 'not the token', localControlToken('y'.repeat(43))]) {
    const refused = joinCli(`${proof}\n`);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr + refused.stdout).toContain('Join rooms from the Meshrooms app');
  }
  const joinedAgain = joinCli(`${localControlToken(api.secret)}\n`);
  expect(joinedAgain.status).toBe(0);
  expect(JSON.parse(joinedAgain.stdout.trim().split('\n').at(-1)!)).toMatchObject({ roomId: room.roomId, state: 'joined' });

  // Closed by its host: the runner stops by itself and the daemon lets the room go rather than restarting it.
  await room.host.send('close', room.roomId);
  // Hosted, the runner ends in the daemon (runner.json says when), and the daemon runs on; otherwise its process ends.
  if (hosted) {
    await until(() => typeof JSON.parse(readFileSync(join(agent.dir, 'runner.json'), 'utf8')).ended === 'number', 30_000);
    expect(processRuns(child.pid!)).toBe(true);
  } else await until(() => !processRuns(runnerPid), 30_000);
  await until(() => runningDaemon(processRuns, daemon)?.rooms.find(r => r.roomId === room.roomId)?.state === 'closed', 30_000);
  expect(readdirSync(agent.dir)).toContain('retired.json');
}
