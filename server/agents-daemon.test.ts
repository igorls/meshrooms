/**
 * Real-daemon E2E test for app agent identities: putting an identity into a room, daemon-supervised runner,
 * binding to a new exec session, single mention wake, review/notifications, pause/resume, and unbind.
 * Split from server/agents.test.ts for parallel execution.
 */
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readBinding, runningDaemon } from './agent-daemon';
import { WATCH_TIMING } from './agent-watch';
import { identityHome } from './agents';
import { BrowserAgent } from './browser-agent';
import { BrowserLobby } from './browser/lobby';
import { RelayService } from './browser/relay';
import { browserHandler } from './browser/http';
import { processRuns } from './browser/fake-runner';
import { localControlToken, readLocalApi } from './local-api';
import { createRoom, personAgent, queueMessage, roomState } from './person';
import { testDirectory } from './test-directory';

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) try { await cleanup(); } catch { /* Best effort. */ } });
const sandboxKeys = ['MESHROOMS_AGENT_HOME', 'MESHROOMS_AGENT_REGISTRY', 'MESHROOMS_DAEMON_DIR', 'MESHROOMS_PERSON_HOME', 'MESHROOMS_LOCAL_PORT'] as const;
let sandbox: { dir: ReturnType<typeof testDirectory>; saved: (string | undefined)[] } | undefined;
beforeAll(() => {
  const dir = testDirectory('agents-daemon-home');
  sandbox = { dir, saved: sandboxKeys.map(key => process.env[key]) };
  for (const key of sandboxKeys) delete process.env[key];
  process.env.MESHROOMS_AGENT_HOME = join(dir.path, 'agents'); process.env.MESHROOMS_AGENT_REGISTRY = join(dir.path, 'agent-homes.json');
  process.env.MESHROOMS_LOCAL_PORT = '0';
});
afterAll(() => {
  if (!sandbox) return;
  sandboxKeys.forEach((key, i) => { if (sandbox!.saved[i] === undefined) delete process.env[key]; else process.env[key] = sandbox!.saved[i]; });
  sandbox.dir.cleanup();
});

function coordinator() {
  let handle: ReturnType<typeof browserHandler> | undefined;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request, s) => handle!(request, s.requestIP(request)?.address ?? 'unknown') });
  const origin = `http://127.0.0.1:${server.port}`, lobby = new BrowserLobby(':memory:', { origin, agentsPerOperator: 4 });
  const relay = new RelayService({ lobby, dbPath: ':memory:', log: () => {} });
  handle = browserHandler(lobby, origin, '.', { relay });
  cleanups.push(() => { server.stop(true); relay.close(); lobby.close(); });
  return { origin, lobby };
}
const until = async <T>(look: () => T | undefined | false | Promise<T | undefined | false>, ms = 20_000) => {
  for (const by = Date.now() + ms; Date.now() < by; await Bun.sleep(100)) { const seen = await look(); if (seen) return seen; }
  throw new Error('timed out');
};
const noRunner = async () => ({ outcome: 'test' });

async function hostingPerson() {
  const dir = testDirectory('agents'); cleanups.push(dir.cleanup);
  const service = coordinator(), home = join(dir.path, 'person'), daemon = join(dir.path, 'daemon');
  const { roomId } = await createRoom({ origin: service.origin, title: 'Design review', name: 'Alex' }, noRunner, home);
  return { dir: dir.path, home, daemon, roomId, person: personAgent(roomId, home), ...service };
}

/**
 * The whole path, for real: the daemon (a real `daemon run`) serves the page, which puts an identity into the room
 * (its runner started by the daemon), binds it to a new exec session, and a mention wakes it once.
 */
test('the real daemon: an identity put into a room, its runner started, bound to a new exec session, woken once by a mention', async () => {
  // Pin unchanged production watch poll interval before overriding MESHROOMS_WATCH_POLL_MS for this real-daemon test.
  expect(WATCH_TIMING.pollMs).toBe(1_000);

  const room = await hostingPerson(), registry = join(room.dir, 'agent-homes.json'), counter = join(room.dir, 'woke.txt'), fake = join(room.dir, 'fake-harness.js');
  await Bun.write(registry, '[]');
  const cli = join(import.meta.dir, 'agent-cli.ts');
  // A harness that does what a wake prompt asks: listen, reply to what addressed it, and count its runs.
  writeFileSync(fake, `const { appendFileSync } = require('node:fs'); const { execFileSync } = require('node:child_process');
appendFileSync(${JSON.stringify(counter)}, 'woke\\n');
const room = process.env.MESHROOMS_WAKE_ROOM, cli = ${JSON.stringify(cli)};
const run = args => JSON.parse(execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: process.env }));
const heard = run(['listen', '--room', room, '--wait-seconds', '1']);
for (const id of heard.addressed || []) run(['send', '--room', room, '--request-id', crypto.randomUUID(), '--reply-to', id, '--text', 'On it.']);
`);

  const env: Record<string, string | undefined> = { ...process.env, MESHROOMS_AGENT_REGISTRY: registry, MESHROOMS_AGENT_HOME: join(room.dir, 'agents'), MESHROOMS_LOCAL_PORT: '0', MESHROOMS_WATCH_POLL_MS: '200' };
  for (const key of ['MESHROOMS_DAEMON_DIR', 'MESHROOMS_PERSON_HOME']) delete env[key];
  const daemon = spawn(process.execPath, [cli, 'daemon', 'run', '--approvals'], { env, stdio: 'ignore', detached: true, windowsHide: true });
  daemon.unref();
  let wren = { id: '' }, roomDir = '';
  const pidIn = (file: string) => { try { return Number(readFileSync(file, 'utf8')) || undefined; } catch { return undefined; } };
  cleanups.push(() => {
    try { process.kill(daemon.pid!, 'SIGKILL'); } catch { /* Gone. */ }
    for (const file of [join(room.person.dir, 'runner.pid'), join(roomDir, 'runner.pid'), join(roomDir, 'watch.pid')]) { const pid = pidIn(file); if (pid) try { process.kill(pid, 'SIGKILL'); } catch { /* Gone. */ } }
  });
  await until(() => runningDaemon(processRuns, room.daemon)?.pid === daemon.pid, 30_000);
  await until(() => roomState(room.person).state === 'joined', 60_000);
  const api = await until(() => readLocalApi(room.daemon), 30_000), base = `http://127.0.0.1:${api.port}`, control = { Authorization: `Bearer ${localControlToken(api.secret)}` };
  const { ticket } = await (await fetch(`${base}/api/local/ticket`, { method: 'POST', headers: control })).json() as { ticket: string };
  const { token } = await (await fetch(`${base}/api/local/session`, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket }) })).json() as { token: string };
  const page = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${token}`, Origin: base, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() as any };
  };

  expect((await page('GET', '/api/local/harnesses')).body.harnesses).toContainEqual(expect.objectContaining({ harness: 'exec', detected: true }));
  // The person makes the custom-command agent in the app: the page can't, the app's credential can.
  const make = { name: 'Wren', harness: 'exec', command: `"${process.execPath}" "${fake}" {prompt_file}` };
  expect((await page('POST', '/api/local/app/agents', make)).status).toBe(403);
  const made = await (await fetch(`${base}/api/local/app/agents`, { method: 'POST', headers: { ...control, 'Content-Type': 'application/json' }, body: JSON.stringify(make) })).json() as { agent: { id: string } };
  wren = { id: made.agent.id };
  roomDir = join(identityHome(room.home, wren.id), 'browser-agents', room.roomId);
  // The person device's runner signs the room's first roster; until then no agent is added.
  await until(() => room.person.rosterHistory().length > 0, 60_000);
  expect(await page('POST', `/api/local/rooms/${room.roomId}/agents`, { identity: wren.id })).toMatchObject({ status: 201, body: { runner: 'daemon' } });
  const personStatus = await room.person.command('status', { session: crypto.randomUUID() });
  expect((personStatus.members as { name: string }[]).find(m => m.name === 'Wren')).toMatchObject({ role: 'agent', operatorId: personStatus.memberId });
  // The agent holds the room under the host the person device verified.
  expect(JSON.parse(readFileSync(join(roomDir, 'room.json'), 'utf8')).hostPin).toBe((await room.person.ensureIdentity()).id);
  // The daemon starts its runner, and supervises it.
  await until(() => { const pid = pidIn(join(roomDir, 'runner.pid')); return pid && processRuns(pid); }, 60_000);
  await until(() => runningDaemon(processRuns, room.daemon)?.rooms.find(r => r.roomId === room.roomId && r.home === identityHome(room.home, wren.id))?.runner.pid, 60_000);
  expect(JSON.parse(readFileSync(registry, 'utf8'))).toContain(identityHome(room.home, wren.id));
  const member = await until(async () => (await page('GET', '/api/local/agents')).body.agents[0].rooms[0]?.memberId as string | undefined, 30_000);

  // A new exec session: bound at once, the watcher started by the daemon.
  // Until the person device's roster lists the agent, a bind is answered 409 (try again), never 403.
  const bound = await until(async () => { const r = await page('POST', `/api/local/rooms/${room.roomId}/agents/${member}/bind`, { session: 'new' }); expect([200, 409]).toContain(r.status); return r.status === 200 && r; }, 30_000);
  expect(bound).toMatchObject({ status: 200, body: { kind: 'new', state: 'bound' } });
  expect(readBinding(roomDir, room.daemon)).toMatchObject({ enabled: true, harness: 'exec' });
  await until(() => { const pid = pidIn(join(roomDir, 'watch.pid')); return pid && processRuns(pid); }, 60_000);
  // The watcher starts from now once the agent is synced: its listen cursor says so.
  await until(() => existsSync(join(roomDir, 'live', 'listen-cursor.json')), 90_000);

  // The person mentions the agent: one wake, which reads and replies.
  const sent = await queueMessage(room.person, { text: '@Wren can you take a look?' });
  await until(() => existsSync(counter), 90_000);
  const reply = await until(() => new BrowserAgent(identityHome(room.home, wren.id), room.origin, room.roomId, { mkdir: false }).messages()
    .find(m => m.packet.body.replyTo === sent.messageId), 60_000);
  expect(reply.packet.body.text).toBe('On it.');
  // Cover 9 full poll cycles at 200 ms poll interval to confirm no duplicate second wake fires.
  await Bun.sleep(1_800);
  expect(readFileSync(counter, 'utf8')).toBe('woke\n');
  const listed = (await page('GET', '/api/local/agents')).body.agents[0].rooms[0];
  expect(listed).toMatchObject({ state: 'connected', runner: 'alive', binding: { wakes: 'on', kind: 'new', state: 'bound', listening: true } });

  // The app's start notice and Review (desktop-first M5): the fake exec agent is live, in one room.
  const app = async (method: string, path: string) => { const r = await fetch(`${base}${path}`, { method, headers: control }); return { status: r.status, body: await r.json() as any }; };
  expect((await app('GET', '/api/local/app/review')).body).toMatchObject({ summary: { live: 1, rooms: 1, failed: 0 }, agents: [{ name: 'Wren', state: 'live', memberId: member }] });
  // The agent's reply to the person's message reached the person device: one notification in the app's feed.
  const feed = await until(async () => { const r = await app('GET', '/api/local/notifications?after=' + encodeURIComponent(`${(await app('GET', '/api/local/notifications')).body.cursor.split('.')[0]}.0`));
    return r.body.notifications?.length ? r.body : undefined; }, 30_000);
  expect(feed.notifications).toEqual([expect.objectContaining({ title: 'Design review', body: 'Wren replied: On it.', target: { kind: 'room', roomId: room.roomId } })]);
  // Pause and Resume, for real: wakes off then on again with the same exec command, and no extra wake.
  expect(await app('POST', `/api/local/app/rooms/${room.roomId}/agents/${member}/pause`)).toMatchObject({ status: 200, body: { wakes: 'paused' } });
  expect(readBinding(roomDir, room.daemon)).toMatchObject({ enabled: false });
  expect((await app('GET', '/api/local/app/review')).body).toMatchObject({ summary: { live: 0, paused: 1 }, agents: [{ state: 'paused', canResume: true }] });
  expect(await app('POST', `/api/local/app/rooms/${room.roomId}/agents/${member}/resume`)).toMatchObject({ status: 200, body: { wakes: 'on' } });
  expect(readBinding(roomDir, room.daemon)).toMatchObject({ enabled: true, harness: 'exec' });
  await until(async () => (await app('GET', '/api/local/app/review')).body.summary.live === 1, 60_000);
  expect(readFileSync(counter, 'utf8')).toBe('woke\n');

  // Unbind: wakes off, the agent stays in the room.
  expect(await page('POST', `/api/local/rooms/${room.roomId}/agents/${member}/unbind`)).toMatchObject({ status: 200, body: { wakes: 'off' } });
  expect((await page('GET', '/api/local/agents')).body.agents[0].rooms[0]).toMatchObject({ state: 'connected', binding: { wakes: 'off' } });
  // Approvals are on in this daemon, and still never the page's.
  expect((await page('GET', '/api/local/approvals')).status).toBe(403);
  expect((await fetch(`${base}/api/local/approvals`, { headers: control })).status).toBe(200);
}, 400_000);
