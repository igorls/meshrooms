import { afterEach, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BrowserAgent, RUNNER_ALIVE, listenRemembering } from '../browser-agent';
import { daemonStatus, servedListens } from '../agent-cli';
import { writeDaemonRecord } from '../agent-daemon';
import { LIVE_LEASE, readLease } from '../agent-live';
import { EventFeed, LOCAL_API_FILE, LocalAccess, localApiHandler, readLocalApi, startLocalApi, type ServedListens, type ServedListenStart } from '../local-api';
import {
  LISTEN_SERVE_PATH, LISTEN_SERVE_VERSION, RECONNECT_MS, agentHomeFor, clientDeps, controlTokenFor, daemonDirFor, listenThroughDaemon, servedListenArgs, servedListenEnv, type ClientDeps,
} from '../listen-client';
import type { ProcessTable } from '../process-table';
import { fakeRunner } from './fake-runner';

const alex = crypto.randomUUID(), wren = crypto.randomUUID(), deviceId = 'a'.repeat(64);
const roster = { memberId: wren, ownerId: alex, members: [{ id: alex, name: 'Alex', role: 'human' as const }, { id: wren, name: 'Wren', role: 'agent' as const, operatorId: alex }], devices: [] };
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) { try { cleanup(); } catch { /* Best effort. */ } } });
const tempDir = (prefix = 'mr-listen-served-') => { const dir = mkdtempSync(join(tmpdir(), prefix)); cleanups.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const roomId = () => crypto.randomUUID();

/** What the client wrote, and deps that never wait. */
function captured(env: Record<string, string | undefined>, overrides: Partial<ClientDeps> = {}) {
  const out: string[] = [], err: string[] = [];
  const deps: ClientDeps = { ...clientDeps(), env, out: async text => { out.push(text); }, err: async text => { err.push(text); }, sleep: async () => {}, ...overrides };
  return { deps, out, err };
}
/** A served-listens stand-in: what it was asked, and the answer it gives. */
function fakeListens(answer: (input: unknown) => ServedListenStart) {
  const asked: unknown[] = [];
  const listens: ServedListens & { stopping: boolean } = { stopping: false, start(input) { asked.push(input); return answer(input); } };
  return { listens, asked };
}
function api(dir: string, listen?: ServedListens) {
  const started = startLocalApi({ dir, home: join(dir, 'person'), port: 0, log: () => {}, ...(listen ? { listen } : {}) });
  cleanups.push(() => started.stop());
  return started;
}

test('the light client takes only what the daemon runs the same way', () => {
  const room = roomId();
  expect(servedListenArgs(['listen', '--room', room, '--until-addressed'])).toBe(true);
  expect(servedListenArgs(['listen', '--until-addressed', '--room', room, '--session', 's', '--parent', '42', '--no-session-check', '--pickup-minutes', '5', '--max-wait-hours', '2'])).toBe(true);
  // Not until-addressed, no room, a flag the bridge alone knows, a value missing, a stray word, another command.
  for (const args of [['listen', '--room', room], ['listen', '--until-addressed'], ['listen', '--room', room, '--until-addressed', '--peek'],
    ['listen', '--room', room, '--until-addressed', '--wait-seconds', '5'], ['listen', '--until-addressed', '--room'], ['listen', 'extra', '--room', room, '--until-addressed'],
    ['send', '--room', room, '--until-addressed']]) expect(servedListenArgs(args)).toBe(false);
  // The daemon runs it with its own environment: a listen given anything else of the bridge's runs the bridge.
  expect(servedListenEnv({ PATH: '/bin', MESHROOMS_AGENT_HOME: '/a', MESHROOMS_AGENT_REGISTRY: '/r', MESHROOMS_DAEMON_DIR: '/d', MESHROOMS_BIN_DIR: '/b' })).toBe(true);
  for (const name of ['MESHROOMS_WAKE_ROOM', 'MESHROOMS_AGENT_KEY', 'MESHROOMS_ROOM_VFS', 'MESHROOMS_ANYTHING']) expect(servedListenEnv({ [name]: 'x' })).toBe(false);
  expect(servedListenEnv({ MESHROOMS_WAKE_ROOM: undefined })).toBe(true);
  // Where the bridge looks: the same agent home and daemon folder.
  const home = process.platform === 'win32' ? 'C:\\Users\\jane' : '/home/jane';
  expect(agentHomeFor({}, home)).toBe(resolve(home, '.meshrooms', 'agents'));
  expect(daemonDirFor({}, home)).toBe(join(home, '.meshrooms', 'daemon'));
  expect(daemonDirFor({ MESHROOMS_AGENT_REGISTRY: join(home, 'reg', 'homes.json') }, home)).toBe(join(resolve(home, 'reg'), 'daemon'));
  expect(daemonDirFor({ MESHROOMS_DAEMON_DIR: join(home, 'd') }, home)).toBe(resolve(home, 'd'));
});

test('through a proven daemon: its log goes to stderr as it comes, the answer to stdout, and the client exits with its code', async () => {
  const dir = tempDir(), home = tempDir(), room = roomId();
  const { listens, asked } = fakeListens(() => ({ run: async (_signal, log) => { log('meshrooms: waiting'); await Bun.sleep(50); return { exitCode: 3, stdout: '{"state":"closed"}' }; } }));
  api(dir, listens);
  const { deps, out, err } = captured({ MESHROOMS_DAEMON_DIR: dir, MESHROOMS_AGENT_HOME: home });
  const args = ['listen', '--room', room, '--until-addressed'];
  expect(await listenThroughDaemon(args, deps)).toBe(3);
  expect(err).toEqual(['meshrooms: waiting\n']);
  expect(out).toEqual(['{"state":"closed"}\n']);
  expect(asked).toEqual([{ v: LISTEN_SERVE_VERSION, args, agentHome: resolve(home), pid: process.pid }]);
  // A bridge error is what the bridge prints: stderr and exit 1.
  const failing = fakeListens(() => ({ run: async () => ({ exitCode: 1, stderr: 'Error: This agent has not connected to that room.' }) }));
  const other = tempDir();
  api(other, failing.listens);
  const second = captured({ MESHROOMS_DAEMON_DIR: other });
  expect(await listenThroughDaemon(args, second.deps)).toBe(1);
  expect(second.out).toEqual([]);
  expect(second.err).toEqual(['Error: This agent has not connected to that room.\n']);
});

test('the bridge runs whatever the daemon does not serve: no daemon, one that does not prove itself, a refusal, or an older daemon', async () => {
  const room = roomId(), args = ['listen', '--room', room, '--until-addressed'];
  let fetched = 0;
  const counting: typeof fetch = Object.assign((...request: Parameters<typeof fetch>) => { fetched++; return fetch(...request); }, fetch);
  // Arguments or an environment only the bridge handles: nothing is asked at all.
  expect(await listenThroughDaemon(['listen', '--room', room], captured({}, { fetch: counting }).deps)).toBeUndefined();
  expect(await listenThroughDaemon(args, captured({ MESHROOMS_WAKE_ROOM: room }, { fetch: counting }).deps)).toBeUndefined();
  expect(fetched).toBe(0);
  // No daemon (no endpoint file).
  expect(await listenThroughDaemon(args, captured({ MESHROOMS_DAEMON_DIR: tempDir() }).deps)).toBeUndefined();
  // An endpoint file whose secret the program on that port doesn't have: the control token is never sent there.
  const dir = tempDir(), { listens, asked } = fakeListens(() => ({ run: async () => ({ exitCode: 0, stdout: '{}' }) }));
  const real = api(dir, listens), forged = tempDir();
  writeFileSync(join(forged, LOCAL_API_FILE), JSON.stringify({ ...readLocalApi(dir), secret: 'f'.repeat(43) }));
  expect(await listenThroughDaemon(args, captured({ MESHROOMS_DAEMON_DIR: forged }).deps)).toBeUndefined();
  expect(asked).toEqual([]);
  // A daemon that refuses (an agent home it doesn't look after): the bridge runs it.
  const refusing = fakeListens(() => ({ fallback: 'an agent home this daemon does not look after' })), refusingDir = tempDir();
  api(refusingDir, refusing.listens);
  const refused = captured({ MESHROOMS_DAEMON_DIR: refusingDir });
  expect(await listenThroughDaemon(args, refused.deps)).toBeUndefined();
  expect(refusing.asked).toHaveLength(1);
  expect([...refused.out, ...refused.err]).toEqual([]);
  // A daemon that doesn't serve listens (off, or older than this): 404, and the bridge runs it.
  const plainDir = tempDir();
  api(plainDir);
  expect(await listenThroughDaemon(args, captured({ MESHROOMS_DAEMON_DIR: plainDir }).deps)).toBeUndefined();
  expect(real.port).toBeGreaterThan(0);
});

test('the route is the bridge\'s alone: the control token, from a local program, by POST; a stopping daemon says so', async () => {
  const dir = tempDir(), { listens, asked } = fakeListens(() => ({ fallback: 'x' }));
  const started = api(dir, listens), token = controlTokenFor(readLocalApi(dir)!.secret), url = `${started.url}${LISTEN_SERVE_PATH}`;
  const body = JSON.stringify({ v: LISTEN_SERVE_VERSION, args: [], agentHome: '/', pid: 1 });
  // Without the control token (none, or a wrong one): a write not from the Meshrooms page, refused.
  expect((await fetch(url, { method: 'POST', body })).status).toBe(403);
  expect((await fetch(url, { method: 'POST', body, headers: { Authorization: 'Bearer ' + 'x'.repeat(43) } })).status).toBe(403);
  // A browser that got hold of the token: refused for the Origin it sends.
  expect((await fetch(url, { method: 'POST', body, headers: { Authorization: `Bearer ${token}`, Origin: 'https://example.invalid' } })).status).toBe(403);
  expect((await fetch(url, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(405);
  expect(asked).toEqual([]);
  const refused = await fetch(url, { method: 'POST', body, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } });
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({ fallback: 'x' });
  listens.stopping = true;
  expect((await fetch(url, { method: 'POST', body, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } })).status).toBe(503);
  expect(asked).toHaveLength(1);
});

test('a client whose daemon goes away mid-wait asks the next one, and runs the bridge once none has come for RECONNECT_MS', async () => {
  const dir = tempDir(), room = roomId(), args = ['listen', '--room', room, '--until-addressed'];
  // The first daemon's listen ends without an answer, as one does when its daemon stops.
  const first = fakeListens(() => ({ run: async (_signal, log) => { log('meshrooms: attached'); await Bun.sleep(30); return undefined; } }));
  const firstApi = api(dir, first.listens);
  let next: ReturnType<typeof api> | undefined;
  const clock = { now: 1_000 };
  const { deps, out, err } = captured({ MESHROOMS_DAEMON_DIR: dir }, {
    now: () => clock.now,
    // The next daemon comes up while the client waits between asks.
    sleep: async () => {
      clock.now += 1_000;
      if (next) return;
      firstApi.stop();
      const second = fakeListens(() => ({ run: async () => ({ exitCode: 0, stdout: '{"state":"addressed"}' }) }));
      next = api(dir, second.listens);
    },
  });
  expect(await listenThroughDaemon(args, deps)).toBe(0);
  expect(err).toEqual(['meshrooms: attached\n']);
  expect(out).toEqual(['{"state":"addressed"}\n']);
  // None comes: the client gives up after RECONNECT_MS and the bridge runs it, from the saved cursors.
  const lonely = tempDir(), gone = fakeListens(() => ({ run: async () => undefined }));
  const goneApi = api(lonely, gone.listens);
  const late = { now: 0 }, asks: number[] = [];
  const waiting = captured({ MESHROOMS_DAEMON_DIR: lonely }, { now: () => late.now, sleep: async () => { goneApi.stop(); asks.push(late.now); late.now += 10_000; } });
  expect(await listenThroughDaemon(args, waiting.deps)).toBeUndefined();
  expect(late.now).toBeGreaterThanOrEqual(RECONNECT_MS);
  expect(asks.length).toBeGreaterThan(1);
});

/** A room folder as the runner leaves it, for the agent Wren, with a first message already listened past. */
async function room(home: string) {
  const id = roomId(), agent = new BrowserAgent(home, 'http://127.0.0.1:1', id);
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify(roster));
  writeFileSync(join(agent.dir, 'settings.json'), JSON.stringify({ floor: 'humans-first' }));
  writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin: 'http://127.0.0.1:1', roomId: id }));
  const say = (text: string) => {
    const body = { kind: 'message', roomId: id, id: crypto.randomUUID(), deviceId, memberId: alex, text, at: Date.now() };
    writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify([...agent.messages(), { packet: { body, signature: '' }, targets: [], receipts: [] }]));
    return body.id;
  };
  say('Morning, everyone');
  await listenRemembering(agent, 1);
  // A runner the listen finds alive and healthy.
  const runner = await fakeRunner(join(home, 'fake'), id, { proofFile: join(agent.dir, RUNNER_ALIVE) });
  cleanups.push(() => runner.kill());
  writeFileSync(join(agent.dir, 'runner.pid'), String(runner.pid));
  writeFileSync(join(agent.dir, 'runner.json'), JSON.stringify({ pid: runner.pid, version: null, started: runner.started }));
  return { id, agent, say };
}
/** A process standing in for the light client: the listener the lease names. */
function client() {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  cleanups.push(() => child.kill());
  return child.pid!;
}
const until = async (what: () => boolean, ms = 20_000) => { const end = Date.now() + ms; while (!what()) { if (Date.now() > end) throw new Error('timed out'); await Bun.sleep(50); } };

test('the daemon serves a room\'s listen in the client\'s name: refuses what it should not run, answers the work, and gives the lease back or keeps it', async () => {
  const home = tempDir(), r = await room(home), pid = client(), logs: string[] = [];
  const listens = servedListens({ homes: () => [home], log: line => logs.push(line) });
  const args = ['listen', '--room', r.id, '--until-addressed', '--no-session-check'];
  // What it never serves: another request version, arguments only the bridge runs, a client that isn't running, a home it doesn't look after.
  expect(listens.start({ v: 2, args, agentHome: home, pid })).toEqual({ fallback: expect.any(String) });
  expect(listens.start({ v: 1, args: ['listen', '--room', r.id, '--peek'], agentHome: home, pid })).toEqual({ fallback: expect.any(String) });
  expect(listens.start({ v: 1, args, agentHome: home, pid: 999_999_999 })).toEqual({ fallback: expect.any(String) });
  expect(listens.start({ v: 1, args, agentHome: tempDir(), pid })).toEqual({ fallback: expect.any(String) });
  expect(listens.start({ v: 1, args, agentHome: 'relative/home', pid })).toEqual({ fallback: expect.any(String) });
  const serve = (signal = new AbortController().signal) => {
    const start = listens.start({ v: 1, args, agentHome: home, pid });
    if (!('run' in start)) throw new Error('fallback' in start ? start.fallback : 'stopping');
    const lines: string[] = [];
    return { lines, done: start.run(signal, line => lines.push(line)) };
  };
  // Work for the agent: answered as the bridge would print it, the lease in the client's name and handed to pickup.
  const mention = r.say('@Wren can you look?');
  const answered = await serve().done;
  expect(answered?.exitCode).toBe(0);
  expect(JSON.parse(answered!.stdout!)).toMatchObject({ state: 'addressed', addressed: [mention], roomId: r.id });
  expect(readLease(r.agent.dir)).toMatchObject({ state: 'pickup', pid });
  // The client goes away while it waits: its listen ends, and the lease is given back.
  const leaving = new AbortController(), left = serve(leaving.signal);
  await until(() => readLease(r.agent.dir)?.state === 'attached');
  leaving.abort();
  expect(await left.done).toBeUndefined();
  expect(readLease(r.agent.dir)?.state === 'attached').toBe(false);
  // The daemon stops: its listens end, but each keeps its lease for its client to take to the next daemon.
  const kept = serve();
  await until(() => readLease(r.agent.dir)?.state === 'attached' && listens.size === 1);
  await listens.stopAll();
  expect(await kept.done).toBeUndefined();
  expect(listens.size).toBe(0);
  expect(readLease(r.agent.dir)).toMatchObject({ state: 'attached', pid });
  expect(logs.some(line => line.includes('lease stays for the next daemon'))).toBe(true);
  expect(listens.stopping).toBe(true);
  // A room that isn't connected: what the bridge prints for it.
  const unknown = servedListens({ homes: () => [home], log: () => {} }).start({ v: 1, args: ['listen', '--room', roomId(), '--until-addressed'], agentHome: home, pid });
  if (!('run' in unknown)) throw new Error('expected a run');
  expect(await unknown.run(new AbortController().signal, () => {})).toEqual({ exitCode: 1, stderr: expect.stringContaining('has not connected to that room') });
}, 90_000);

test('end to end: the light client, the daemon\'s route and a served room listen', async () => {
  const home = tempDir(), dir = tempDir(), r = await room(home);
  const listens = servedListens({ homes: () => [home], log: () => {} });
  api(dir, listens);
  const mention = r.say('@Wren over to you');
  const { deps, out } = captured({ MESHROOMS_DAEMON_DIR: dir, MESHROOMS_AGENT_HOME: home });
  expect(await listenThroughDaemon(['listen', '--room', r.id, '--until-addressed', '--no-session-check'], deps)).toBe(0);
  expect(out).toHaveLength(1);
  expect(JSON.parse(out[0])).toMatchObject({ state: 'addressed', addressed: [mention] });
  // The lease names the client (this process here), as it would name a bridge that ran the listen itself.
  expect(readLease(r.agent.dir)).toMatchObject({ state: 'pickup', pid: process.pid });
  expect(JSON.parse(readFileSync(join(r.agent.dir, LIVE_LEASE), 'utf8')).pid).toBe(process.pid);
  mkdirSync(join(dir, 'unused'), { recursive: true });
}, 90_000);

test('the app\'s polls are answered by the daemon, for the control token only; an older daemon says it doesn\'t know them', async () => {
  const dir = tempDir();
  let account: () => Promise<unknown> = async () => ({ linked: false });
  const app = { status: () => ({ running: true, pid: process.pid }), bindings: () => ({ daemon: null, bindings: [{ roomId: 'r' }] }), account: () => account() };
  const started = startLocalApi({ dir, home: join(dir, 'person'), port: 0, log: () => {}, app });
  cleanups.push(() => started.stop());
  const control = { Authorization: `Bearer ${controlTokenFor(readLocalApi(dir)!.secret)}` };
  const get = (path: string, headers: Record<string, string> = control, method = 'GET') => fetch(`${started.url}${path}`, { method, headers });
  expect(await (await get('/api/local/app/status')).json()).toEqual({ running: true, pid: process.pid });
  expect(await (await get('/api/local/app/bindings')).json()).toEqual({ daemon: null, bindings: [{ roomId: 'r' }] });
  expect(await (await get('/api/local/app/account-status')).json()).toEqual({ linked: false });
  // The account service unreachable: said so, for the app to keep what it showed.
  account = async () => { throw new Error('The account service did not answer.'); };
  const failed = await get('/api/local/app/account-status');
  expect(failed.status).toBe(502);
  expect(await failed.json()).toMatchObject({ error: 'The account service did not answer.' });
  // Not for the page (a session token from a browser) nor without a token; reads only.
  expect((await get('/api/local/app/status', {})).status).toBe(401);
  expect((await get('/api/local/app/status', { ...control, Origin: started.url })).status).toBe(403);
  expect((await get('/api/local/app/status', control, 'POST')).status).toBe(405);
  // A daemon without them (older, or a test's): 404, so the app asks the bridge's CLI as before.
  const other = tempDir(), plain = startLocalApi({ dir: other, home: join(other, 'person'), port: 0, log: () => {} });
  cleanups.push(() => plain.stop());
  const old = await fetch(`${plain.url}/api/local/app/status`, { headers: { Authorization: `Bearer ${controlTokenFor(readLocalApi(other)!.secret)}` } });
  expect(old.status).toBe(404);
});

test('servedListenEnv matches MESHROOMS_* case-insensitively and honours MESHROOMS_SERVED_LISTENS', () => {
  expect(servedListenEnv({ MESHROOMS_SERVED_LISTENS: '1', MESHROOMS_AUTO_DAEMON: '1' })).toBe(true);
  expect(servedListenEnv({ meshrooms_agent_home: '/a', meshrooms_served_listens: 'true' })).toBe(true);
  expect(servedListenEnv({ MESHROOMS_SERVED_LISTENS: '0' })).toBe(false);
  expect(servedListenEnv({ meshrooms_served_listens: 'false' })).toBe(false);
  // Lowercase or mixed-case bridge-only env vars must NEVER slip through on Windows.
  expect(servedListenEnv({ meshrooms_agent_key: 'secret' })).toBe(false);
  expect(servedListenEnv({ Meshrooms_Wake_Room: roomId() })).toBe(false);
  expect(servedListenEnv({ meshrooms_room_vfs: '0' })).toBe(false);
  const home = process.platform === 'win32' ? 'C:\\Users\\jane' : '/home/jane';
  expect(agentHomeFor({ meshrooms_agent_home: join(home, 'custom') }, home)).toBe(resolve(join(home, 'custom')));
  expect(daemonDirFor({ meshrooms_daemon_dir: join(home, 'd2') }, home)).toBe(resolve(join(home, 'd2')));
});

test('listenThroughDaemon retries 503 even on a fresh listen, and treats 401/403 during reconnect as gone rather than fallback', async () => {
  const dir = tempDir(), room = roomId(), args = ['listen', '--room', room, '--until-addressed'];
  // 1. Fresh listen hitting a stopping/starting daemon (503) retries instead of falling back immediately.
  const first = fakeListens(() => ({ run: async () => ({ exitCode: 0, stdout: '{"state":"addressed"}' }) }));
  first.listens.stopping = true;
  api(dir, first.listens);
  let sleeps = 0;
  const fresh = captured({ MESHROOMS_DAEMON_DIR: dir }, {
    sleep: async () => { sleeps++; first.listens.stopping = false; },
  });
  expect(await listenThroughDaemon(args, fresh.deps)).toBe(0);
  expect(sleeps).toBe(1);
  expect(fresh.out).toEqual(['{"state":"addressed"}\n']);

  // 2. During reconnect (served === true), a 401/403 from a freshly restarted daemon with a new secret retries
  // (re-reading local-api.json) instead of falling back to the full bridge.
  const dir2 = tempDir();
  const s1 = fakeListens(() => ({ run: async () => undefined }));
  const api1 = api(dir2, s1.listens);
  let api2: ReturnType<typeof api> | undefined;
  let injected403 = false;
  const intercept: typeof fetch = Object.assign(async (...request: Parameters<typeof fetch>) => {
    const url = String(request[0]);
    if (api2 && !injected403 && url.includes(LISTEN_SERVE_PATH)) {
      injected403 = true;
      return new Response(JSON.stringify({ error: 'stale control token' }), { status: 403 });
    }
    return fetch(...request);
  }, fetch);
  const clock = { now: 1_000 };
  const recon = captured({ MESHROOMS_DAEMON_DIR: dir2 }, {
    fetch: intercept,
    now: () => clock.now,
    sleep: async () => {
      clock.now += 1_000;
      if (!api2) {
        api1.stop();
        const s2 = fakeListens(() => ({ run: async () => ({ exitCode: 0, stdout: '{"state":"reconnected"}' }) }));
        api2 = api(dir2, s2.listens);
      }
    },
  });
  expect(await listenThroughDaemon(args, recon.deps)).toBe(0);
  expect(injected403).toBe(true);
  expect(recon.out).toEqual(['{"state":"reconnected"}\n']);
});

test('same-PID reconnect in servedListens supersedes the prior request cleanly without LEASE_LOST or dropping the lease', async () => {
  const home = tempDir(), r = await room(home), pid = client(), logs: string[] = [];
  const listens = servedListens({ homes: () => [home], log: line => logs.push(line) });
  const args = ['listen', '--room', r.id, '--until-addressed', '--no-session-check'];
  const startOne = () => {
    const s = listens.start({ v: 1, args, agentHome: home, pid });
    if (!('run' in s)) throw new Error('expected run');
    const ac = new AbortController();
    return { ac, done: s.run(ac.signal, () => {}) };
  };
  const req1 = startOne();
  await until(() => readLease(r.agent.dir)?.state === 'attached');
  const token1 = readLease(r.agent.dir)?.token;
  expect(token1).toBeTruthy();

  // Same PID reconnects before req1's client socket closes: req1 is superseded while keeping the lease, and req2 takes over.
  const req2 = startOne();
  expect(await req1.done).toBeUndefined();
  await until(() => readLease(r.agent.dir)?.state === 'attached' && readLease(r.agent.dir)?.token !== token1);
  expect(logs.some(line => line.includes('superseded by reconnect'))).toBe(true);
  // Work arrives: req2 answers cleanly with exit 0 (no LEASE_LOST).
  const mention = r.say('@Wren after reconnect');
  const answered = await req2.done;
  expect(answered?.exitCode).toBe(0);
  expect(JSON.parse(answered!.stdout!)).toMatchObject({ state: 'addressed', addressed: [mention] });
  expect(readLease(r.agent.dir)).toMatchObject({ state: 'pickup', pid });
}, 90_000);

test('shutdown TOCTOU: stopping while request body is read returns 503, and abort during startedOf skips listenUntilAddressed', async () => {
  // 1. localApiHandler re-checks listen.stopping after awaiting body(request).
  const access = new LocalAccess('s'.repeat(43)), control = controlTokenFor(access.secret);
  const { listens: fake, asked } = fakeListens(() => ({ run: async () => ({ exitCode: 0 }) }));
  const handler = localApiHandler({ access, port: 1234, feed: new EventFeed(), home: tempDir(), listen: fake });
  let releaseBody!: () => void;
  const bodyPaused = new Promise<void>(r => { releaseBody = r; });
  const slowStream = new ReadableStream<Uint8Array>({
    async start(controller) {
      await bodyPaused;
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ v: 1, args: [], agentHome: '/', pid: process.pid })));
      controller.close();
    },
  });
  const req = new Request(`http://127.0.0.1:1234${LISTEN_SERVE_PATH}`, {
    method: 'POST',
    headers: { Host: '127.0.0.1:1234', Authorization: `Bearer ${control}`, 'Content-Type': 'application/json' },
    body: slowStream,
  });
  const pending = handler(req);
  await Bun.sleep(20);
  // Daemon enters shutdown while the request body is still streaming.
  fake.stopping = true;
  releaseBody();
  const res = await pending;
  expect(res.status).toBe(503);
  expect(asked).toEqual([]);

  // 2. servedListens checks ended.signal.aborted after awaiting slow startedOf(pid) and never attaches a lease.
  const home = tempDir(), r = await room(home), pid = client();
  let finishStarted!: (value: string | undefined) => void;
  const listens = servedListens({
    homes: () => [home],
    log: () => {},
    startedOf: () => new Promise(resolve => { finishStarted = resolve; }),
  });
  const s = listens.start({ v: 1, args: ['listen', '--room', r.id, '--until-addressed', '--no-session-check'], agentHome: home, pid });
  if (!('run' in s)) throw new Error('expected run');
  const ac = new AbortController();
  const runningListen = s.run(ac.signal, () => {});
  await until(() => finishStarted !== undefined);
  ac.abort();
  finishStarted('start-1');
  expect(await runningListen).toBeUndefined();
  expect(readLease(r.agent.dir)).toBeUndefined();
}, 90_000);

test('daemonStatus(dir, false, false) skips startAtLogin and includes watchers + listens; servedListens uses cached table row before refreshing', async () => {
  const dir = tempDir();
  writeDaemonRecord(dir, {
    pid: process.pid, startedAt: Date.now() - 2_000, at: Date.now(), version: 'test',
    registry: join(dir, 'agent-homes.json'), homes: [], rooms: [],
    runners: 'hosted', watchers: 'hosted', listens: true,
  });
  const st = daemonStatus(dir, false, false);
  expect(st).toMatchObject({ running: true, pid: process.pid, runners: 'hosted', watchers: 'hosted', listens: 'served' });
  expect('startAtLogin' in st).toBe(false);

  // When ProcessTable already has a row for the client pid, servedListens uses it without calling table.fresh().
  const home = tempDir(), r = await room(home), pid = client();
  let freshCalls = 0;
  const fakeTable = {
    current: () => true,
    fresh: async () => { freshCalls++; },
    row: (p: number) => p === pid ? { pid, ppid: 0, name: 'bun', command: 'bun', started: 'cached-start' } : undefined,
    commandLine: () => '',
    processInfo: () => undefined,
    startedRows: () => [],
  } as unknown as ProcessTable;
  const listens = servedListens({ homes: () => [home], table: fakeTable, log: () => {} });
  const mention = r.say('@Wren cached row');
  const start = listens.start({ v: 1, args: ['listen', '--room', r.id, '--until-addressed', '--no-session-check'], agentHome: home, pid });
  if (!('run' in start)) throw new Error('expected run');
  const answered = await start.run(new AbortController().signal, () => {});
  expect(answered?.exitCode).toBe(0);
  expect(JSON.parse(answered!.stdout!)).toMatchObject({ state: 'addressed', addressed: [mention] });
  expect(freshCalls).toBe(0);
  expect(readLease(r.agent.dir)).toMatchObject({ pid, started: 'cached-start' });
}, 90_000);
