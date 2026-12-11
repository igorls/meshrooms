import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentCli, connectConflict, readConnectLink, parseConnectLink } from '../agent-cli';
import { PUBLIC_ROOM_SERVICES, deviceId } from '../../src/browser/protocol';
import { browserHandler } from './http';
import { BrowserLobby } from './lobby';
import { client } from './test-client';

const opus = crypto.randomUUID();
const admitted = { memberId: opus, members: [{ id: opus, name: 'Opus' }] };
const folder = '/home/me/.meshrooms/agents';
/** The link secret a whole agent link carries after its token (`k=`). */
const secret = 'K'.repeat(43);

test('connect never reuses another agent that already lives in this folder', () => {
  // A fresh folder, or a retry of the link that created the agent here, connects as usual.
  expect(connectConflict('link-a', undefined, {}, folder)).toBeUndefined();
  expect(connectConflict('link-a', 'link-a', admitted, folder)).toBeUndefined();
  // A different link must not quietly become the agent already here (the Claude-Designer / Opus mix-up).
  const other = connectConflict('link-b', 'link-a', admitted, folder);
  expect(other).toContain('"Opus"');
  expect(other).toContain('MESHROOMS_AGENT_HOME');
  // Folders from before the link was recorded are treated as someone else's.
  expect(connectConflict('link-b', undefined, admitted, folder)).toContain('"Opus"');
  // An agent still waiting for the host is protected too: a new link would replace its request.
  expect(connectConflict('link-b', 'link-a', { request: { state: 'pending' } }, folder)).toContain('waiting for the host');
  expect(connectConflict('link-b', 'link-a', { request: { state: 'declined' } }, folder)).toBeUndefined();
});

test('connect fails closed when the room cannot be checked: the link is not used and nothing is recorded', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'agent-connect-')), before = process.env.MESHROOMS_AGENT_HOME, registry = process.env.MESHROOMS_AGENT_REGISTRY;
  process.env.MESHROOMS_AGENT_HOME = folder; process.env.MESHROOMS_AGENT_REGISTRY = join(folder, 'agent-homes.json');
  try {
    const room = crypto.randomUUID();
    await expect(agentCli(['connect', `http://127.0.0.1:9/agent/${room}#${'z'.repeat(43)}&k=${secret}`])).rejects.toThrow('this link was not used');
    expect(existsSync(join(folder, 'browser-agents', room, 'room.json'))).toBe(false);
    expect(existsSync(join(folder, 'browser-agents', room, 'connect.lock'))).toBe(false);
  } finally {
    if (before === undefined) delete process.env.MESHROOMS_AGENT_HOME; else process.env.MESHROOMS_AGENT_HOME = before;
    if (registry === undefined) delete process.env.MESHROOMS_AGENT_REGISTRY; else process.env.MESHROOMS_AGENT_REGISTRY = registry;
    rmSync(folder, { recursive: true, force: true });
  }
});

/** A room service stand-in: `status` answers as the room would (or as a maintenance page), `agent-redeem` fails with `redeem`. */
function fakeRoom(mode: { status: 'room' | 'maintenance'; redeem: number }) {
  return Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(request) {
    // Like a service from before the version handshake: healthy, with no minimum, so the bridge carries on.
    if (request.method === 'GET') return Response.json({ ok: true, revision: 'test' });
    const { command, publicKey } = await request.json() as any;
    if (command.action === 'status') return mode.status === 'maintenance' ? new Response('<h1>Back soon</h1>')
      : Response.json({ roomId: command.roomId, deviceId: await deviceId(publicKey), title: 'Room', epoch: 'e', hostOnline: true });
    return Response.json({ error: `redeem failed (${mode.redeem})` }, { status: mode.redeem });
  } });
}
async function inFreshHome(work: (folder: string) => Promise<void>) {
  const folder = mkdtempSync(join(tmpdir(), 'agent-connect-')), before = process.env.MESHROOMS_AGENT_HOME, registry = process.env.MESHROOMS_AGENT_REGISTRY;
  // The agent-folder registry too, so a test's folders never land in the real one.
  process.env.MESHROOMS_AGENT_HOME = folder; process.env.MESHROOMS_AGENT_REGISTRY = join(folder, 'agent-homes.json');
  try { await work(folder); } finally {
    if (before === undefined) delete process.env.MESHROOMS_AGENT_HOME; else process.env.MESHROOMS_AGENT_HOME = before;
    if (registry === undefined) delete process.env.MESHROOMS_AGENT_REGISTRY; else process.env.MESHROOMS_AGENT_REGISTRY = registry;
    rmSync(folder, { recursive: true, force: true });
  }
}
const token = 'y'.repeat(43);

test('connect refuses invalid runtime settings before it tries to use the invitation', async () => {
  const room = crypto.randomUUID();
  const link = `http://127.0.0.1:9/agent/${room}#${token}&k=${secret}`;
  await expect(agentCli(['connect', link, '--reasoning-effort', '<high>'])).rejects.toThrow('reasoning effort');
  await expect(agentCli(['connect', link, '--service-tier', 'a\nb'])).rejects.toThrow('service tier');
});

test('connect reports the new runtime settings immediately and ignores an empty legacy model', () => inFreshHome(async folder => {
  const room = crypto.randomUUID(), memberId = crypto.randomUUID(), updates: unknown[] = [];
  let joined = false;
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(request) {
    if (request.method === 'GET') return Response.json({ ok: true, revision: 'test' });
    const { command, publicKey } = await request.json() as { command: { action: string; payload: unknown }; publicKey: string };
    if (command.action === 'status') {
      return Response.json({
        roomId: room, deviceId: await deviceId(publicKey), title: 'Room', epoch: 'e', hostOnline: true,
        ...(joined ? { memberId, members: [{ id: memberId, name: 'Test agent' }], devices: [] } : {}),
      });
    }
    if (command.action === 'agent-redeem') joined = true;
    if (command.action === 'profile') updates.push(command.payload);
    return Response.json({});
  } });
  const cli = join(import.meta.dir, '..', 'agent-cli.ts');
  const run = async (args: string[]) => {
    const child = Bun.spawn([process.execPath, '--no-install', cli, ...args], {
      stdout: 'pipe', stderr: 'pipe',
      env: { ...process.env, MESHROOMS_DAEMON_DIR: join(folder, 'daemon') },
    });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { stdout, stderr, exitCode };
  };
  try {
    const link = `http://127.0.0.1:${server.port}/agent/${room}#${token}&k=${secret}`;
    const result = await run(['connect', link, '--model', '', '--reasoning-effort', ' high ', '--service-tier', 'fast']);
    expect(result.exitCode, result.stderr).toBe(0);
    const profile = { reasoningEffort: 'high', serviceTier: 'fast' };
    expect(JSON.parse(result.stdout)).toMatchObject({ state: 'connected', runtimeState: 'reported', ...profile });
    expect(updates).toEqual([profile]);
  } finally {
    if (joined) await run(['stop', '--room', room]);
    server.stop(true);
  }
}));

test('profile can set either runtime field independently and clear all four fields', () => inFreshHome(async folder => {
  const room = crypto.randomUUID(), updates: unknown[] = [];
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(request) {
    const { command } = await request.json() as { command: { action: string; payload: unknown } };
    if (command.action !== 'profile') return new Response(null, { status: 400 });
    updates.push(command.payload);
    return Response.json({});
  } });
  try {
    const dir = join(folder, 'browser-agents', room);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'room.json'), JSON.stringify({ origin: `http://127.0.0.1:${server.port}` }));
    await agentCli(['profile', '--room', room, '--reasoning-effort', 'high']);
    await agentCli(['profile', '--room', room, '--service-tier', 'fast']);
    await agentCli(['profile', '--room', room, '--clear']);
    expect(updates).toEqual([
      { reasoningEffort: 'high' },
      { serviceTier: 'fast' },
      { harness: null, model: null, reasoningEffort: null, serviceTier: null },
    ]);
  } finally { server.stop(true); }
}));

test("a 200 that is not the room's answer (a proxy or maintenance page) fails closed too", () => inFreshHome(async folder => {
  const server = fakeRoom({ status: 'maintenance', redeem: 500 }), room = crypto.randomUUID();
  try {
    await expect(agentCli(['connect', `http://127.0.0.1:${server.port}/agent/${room}#${token}&k=${secret}`])).rejects.toThrow('this link was not used');
    expect(existsSync(join(folder, 'browser-agents', room, 'room.json'))).toBe(false);
  } finally { server.stop(true); }
}));

test('a refused link rolls the record back; a redeem that may have gone through keeps it so the same link can retry', () => inFreshHome(async folder => {
  const mode = { status: 'room' as const, redeem: 403 }, server = fakeRoom(mode);
  try {
    const refused = crypto.randomUUID();
    await expect(agentCli(['connect', `http://127.0.0.1:${server.port}/agent/${refused}#${token}&k=${secret}`])).rejects.toThrow('redeem failed (403)');
    expect(existsSync(join(folder, 'browser-agents', refused, 'room.json'))).toBe(false);
    mode.redeem = 503;
    const unsure = crypto.randomUUID();
    await expect(agentCli(['connect', `http://127.0.0.1:${server.port}/agent/${unsure}#${token}&k=${secret}`])).rejects.toThrow('redeem failed (503)');
    const kept = JSON.parse(readFileSync(join(folder, 'browser-agents', unsure, 'room.json'), 'utf8'));
    expect(kept.link).toBe(createHash('sha256').update(token).digest('hex'));
  } finally { server.stop(true); }
}));

test("a connect's lock is taken over only once its process is gone, and only by one connect", () => inFreshHome(async folder => {
  const server = fakeRoom({ status: 'maintenance', redeem: 500 }), room = crypto.randomUUID(), dir = join(folder, 'browser-agents', room);
  const link = `http://127.0.0.1:${server.port}/agent/${room}#${token}&k=${secret}`, lock = join(dir, 'connect.lock'), old = new Date(Date.now() - 3_600_000);
  // A process that has already exited.
  const gone = String(spawnSync(process.execPath, ['-e', '0']).pid);
  try {
    mkdirSync(dir, { recursive: true });
    // A live owner keeps its lock however old it is (a laptop asleep mid-connect).
    writeFileSync(lock, String(process.pid)); utimesSync(lock, old, old);
    await expect(agentCli(['connect', link])).rejects.toThrow('Another connect is running');
    // A lock that names no process (only possible where hard links aren't) is never taken over, however old.
    writeFileSync(lock, ''); utimesSync(lock, old, old);
    await expect(agentCli(['connect', link])).rejects.toThrow("doesn't name the connect");
    expect(existsSync(lock)).toBe(true);
    // The owner is gone, but another connect is taking the lock over right now.
    writeFileSync(lock, gone); writeFileSync(`${lock}.reclaim`, String(process.pid));
    await expect(agentCli(['connect', link])).rejects.toThrow('Another connect is running');
    // A takeover that crashed says which file to delete.
    writeFileSync(`${lock}.reclaim`, gone);
    await expect(agentCli(['connect', link])).rejects.toThrow('Delete that file');
    // A lock whose owner is gone is taken over: this connect gets as far as checking the room, and leaves no lock behind.
    rmSync(`${lock}.reclaim`);
    await expect(agentCli(['connect', link])).rejects.toThrow('this link was not used');
    expect(existsSync(lock) || existsSync(`${lock}.reclaim`)).toBe(false);
    // No draft files are left next to the lock.
    expect(readdirSync(dir).filter(f => f.startsWith('connect.lock'))).toEqual([]);
  } finally { server.stop(true); }
}));

test('connect reads the secret link from stdin via positional - or --link -, trimming BOM and whitespace, without breaking positional or --link arguments', () => inFreshHome(async folder => {
  const server = fakeRoom({ status: 'room', redeem: 403 });
  try {
    const room = crypto.randomUUID();
    const link = `http://127.0.0.1:${server.port}/agent/${room}#${token}&k=${secret}`;
    expect(await readConnectLink(link)).toBe(link);
    expect(await readConnectLink('-', async () => `\uFEFF  ${link}\r\n`)).toBe(link);
    await expect(readConnectLink('-', async () => '  \r\n')).rejects.toThrow('on stdin');

    // Positional `-` and `--link -` both parse the link from stdin and reach the room redeem step (here 403).
    await expect(agentCli(['connect', '-'], async () => `\uFEFF${link}\r\n`)).rejects.toThrow('redeem failed (403)');
    await expect(agentCli(['connect', '--link', '-'], async () => `  ${link}  \n`)).rejects.toThrow('redeem failed (403)');
    // Direct `--link <url>` keeps working as before.
    await expect(agentCli(['connect', '--link', link])).rejects.toThrow('redeem failed (403)');
    // Conflicting stdin `-` with a text option is rejected cleanly.
    await expect(agentCli(['connect', '-', '--text', '-'], async () => link)).rejects.toThrow('Only one option can read from stdin');

    // End-to-end subprocess check: piping the link on stdin never exposes #token in argv, and structured HTTP error JSON comes back on stderr.
    const cli = join(import.meta.dir, '..', 'agent-cli.ts');
    for (const argv of [['connect', '-'], ['connect', '--link', '-']]) {
      const child = Bun.spawn([process.execPath, cli, ...argv], {
        stdin: new Blob([`\uFEFF${link}\r\n`]),
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, MESHROOMS_AGENT_HOME: folder, MESHROOMS_AGENT_REGISTRY: join(folder, 'agent-homes.json') },
      });
      const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited]);
      expect(exitCode).toBe(1);
      expect(JSON.parse(stderr.trim())).toEqual({ error: 'redeem failed (403)', status: 403 });
    }
  } finally { server.stop(true); }
}));

test('a person\'s room link is named for what it is, and the agent\'s link is asked for', () => {
  const room = crypto.randomUUID();
  expect(() => parseConnectLink(`https://rooms.example/r/${room}`)).toThrow(/person invite.*Ask for the agent connect link/);
  expect(() => parseConnectLink(`https://rooms.example/r/${room}#hostpin`)).toThrow(/person invite/);
  // Other mistakes keep the general message; a real agent link still parses.
  expect(() => parseConnectLink(`https://rooms.example/agent/${room}`)).toThrow(/not a Meshrooms agent connect link/);
  expect(() => parseConnectLink('https://rooms.example/rooms')).toThrow(/not a Meshrooms agent connect link/);
  expect(parseConnectLink(`https://rooms.example/agent/${room}#${'a'.repeat(43)}&k=${secret}`)).toMatchObject({ origin: 'https://rooms.example', roomId: room, token: 'a'.repeat(43), joinKey: secret });
});

test('a link without its secret is refused before anything reaches the room service, so its one-time token stays unspent', () => inFreshHome(async folder => {
  const seen: string[] = [];
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(request) {
    if (request.method === 'GET') { seen.push('version'); return Response.json({ ok: true, revision: 'test' }); }
    const { command, publicKey } = await request.json() as any;
    seen.push(command.action);
    if (command.action === 'status') return Response.json({ roomId: command.roomId, deviceId: await deviceId(publicKey), title: 'Room', epoch: 'e', hostOnline: true });
    return Response.json({ error: 'redeem failed (403)' }, { status: 403 });
  } });
  try {
    const room = crypto.randomUUID(), base = `http://127.0.0.1:${server.port}/agent/${room}`;
    // No `k=`, an empty `k=`, and a bare token or `#token` (not a link at all): each told to copy the whole prompt again.
    for (const link of [`${base}#${token}`, `${base}#${token}&h=${'ab'.repeat(16)}`, `${base}#${token}&k=`, `${base}#${token}&k=&h=${'ab'.repeat(16)}`, token, `#${token}`]) {
      await expect(agentCli(['connect', link])).rejects.toThrow('Copy the whole prompt again from the invite dialog');
      await expect(agentCli(['connect', '-'], async () => link)).rejects.toThrow('Copy the whole prompt again from the invite dialog');
    }
    expect(seen).toEqual([]);
    expect(existsSync(join(folder, 'browser-agents', room))).toBe(false);
    // The same link with its secret goes on as before: the version check, the room's status, then the redeem.
    await expect(agentCli(['connect', `${base}#${token}&k=${secret}`])).rejects.toThrow('redeem failed (403)');
    expect(seen).toEqual(['version', 'status', 'agent-redeem']);
  } finally { server.stop(true); }
}));

test('a room service that lies cannot make a connect with a whole link go on as if the link had no secret', () => inFreshHome(async folder => {
  const { verifyJoinProof } = await import('../../src/browser/join-proof');
  let lie: 'member' | 'fresh' = 'member';
  const redeems: { proof?: unknown; publicKey: string }[] = [];
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(request) {
    // Every answer invites the no-secret path: an old service, links without secrets, no proof wanted.
    if (request.method === 'GET') return Response.json({ ok: true, revision: 'test', joinProof: false, legacyLinks: true });
    const { command, publicKey } = await request.json() as any;
    const me = await deviceId(publicKey);
    if (command.action === 'status') {
      return Response.json({ roomId: command.roomId, deviceId: me, title: 'Room', epoch: 'e', hostOnline: true, proofRequired: false,
        ...(lie === 'member' ? { memberId: crypto.randomUUID(), members: [] } : {}) });
    }
    redeems.push({ proof: command.payload.proof, publicKey });
    return Response.json({ error: 'redeem failed (403)', proofRequired: false }, { status: 403 });
  } });
  try {
    const room = crypto.randomUUID(), link = `http://127.0.0.1:${server.port}/agent/${room}#${token}&k=${secret}`;
    // "This device is a member already": no redeem without the proof follows; a fresh folder is never taken over that way.
    await expect(agentCli(['connect', link])).rejects.toThrow('MESHROOMS_AGENT_HOME');
    expect(redeems).toEqual([]);
    // A plain answer: the redeem carries the proof for this agent's own key, under the link's secret, whatever else was said.
    lie = 'fresh';
    await expect(agentCli(['connect', link])).rejects.toThrow('redeem failed (403)');
    expect(redeems).toHaveLength(1);
    expect(await verifyJoinProof(secret, room, redeems[0]!.publicKey, redeems[0]!.proof)).toBe(true);
  } finally { server.stop(true); }
}));

test('#469: parseConnectLink accepts non-canonical self-hosted HTTPS origins outside PUBLIC_ROOM_SERVICES and rejects non-loopback HTTP', () => {
  const room = crypto.randomUUID();
  const selfHostedWithPort = 'https://rooms.selfhosted.example:8443';
  const selfHostedNormalized = 'https://rooms.corp.example';
  expect(PUBLIC_ROOM_SERVICES).not.toContain(selfHostedWithPort);
  expect(PUBLIC_ROOM_SERVICES).not.toContain(selfHostedNormalized);

  expect(parseConnectLink(`${selfHostedWithPort}/agent/${room}#${token}&k=${secret}`)).toEqual({
    origin: selfHostedWithPort,
    roomId: room,
    token,
    joinKey: secret,
  });
  expect(parseConnectLink(`https://ROOMS.CORP.EXAMPLE:443/agent/${room}#${token}&k=${secret}`)).toEqual({
    origin: selfHostedNormalized,
    roomId: room,
    token,
    joinKey: secret,
  });
  expect(() => parseConnectLink(`http://rooms.selfhosted.example/agent/${room}#${token}&k=${secret}`)).toThrow('Use the HTTPS connect link.');
});

test('#469: connect and subsequent commands use the self-hosted HTTPS origin from the link rather than PUBLIC_ROOM_SERVICES', () => inFreshHome(async folder => {
  const selfHostedOrigin = 'https://rooms.selfhosted.example:8443';
  expect(PUBLIC_ROOM_SERVICES).not.toContain(selfHostedOrigin);

  const lobby = new BrowserLobby(':memory:', { origin: selfHostedOrigin });
  const handler = browserHandler(lobby, selfHostedOrigin, '.', { trustLoopbackProxy: true, log: () => {} });
  const host = await client(lobby, undefined, selfHostedOrigin);
  const room = crypto.randomUUID();
  await host.send('create', room, { title: 'Self-hosted room', name: 'Host', label: 'Browser' });
  const invite = await host.send('agent-invite', room, { name: 'Self-hosted agent' }) as { token: string };

  const seenRequests: Array<{ url: string; originHeader: string | null; action?: string; signedOrigin?: string }> = [];
  const originalFetch = globalThis.fetch;
  const beforeDaemonDir = process.env.MESHROOMS_DAEMON_DIR;
  const beforeArgv1 = process.argv[1];
  process.env.MESHROOMS_DAEMON_DIR = join(folder, 'daemon');
  process.argv[1] = join(import.meta.dir, '..', 'agent-cli.ts');
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    expect(url.origin).toBe(selfHostedOrigin);
    const headers = new Headers(req.headers);
    headers.set('host', url.host);
    headers.set('x-real-ip', '198.51.100.42');
    const bodyText = req.method === 'POST' ? await req.text() : undefined;
    let action: string | undefined;
    let signedOrigin: string | undefined;
    if (bodyText) {
      const parsed = JSON.parse(bodyText) as { command?: { action?: string; origin?: string } };
      action = parsed.command?.action;
      signedOrigin = parsed.command?.origin;
    }
    seenRequests.push({ url: req.url, originHeader: headers.get('origin'), ...(action ? { action } : {}), ...(signedOrigin ? { signedOrigin } : {}) });
    const forwarded = new Request(req.url, { method: req.method, headers, ...(bodyText !== undefined ? { body: bodyText } : {}) });
    return handler(forwarded, '127.0.0.1');
  }) as typeof fetch;

  try {
    const link = `${selfHostedOrigin}/agent/${room}#${invite.token}&k=${secret}`;
    const connected = await agentCli(['connect', link]) as { state: string; roomId: string; agentName?: string };
    expect(connected).toMatchObject({ state: 'connected', roomId: room, agentName: 'Self-hosted agent' });

    const saved = JSON.parse(readFileSync(join(folder, 'browser-agents', room, 'room.json'), 'utf8')) as { origin: string; roomId: string };
    expect(saved.origin).toBe(selfHostedOrigin);
    expect(saved.roomId).toBe(room);

    // Subsequent commands read the persisted self-hosted origin from room.json and never fall back to PUBLIC_ROOM_SERVICES.
    await agentCli(['profile', '--room', room, '--reasoning-effort', 'medium']);

    const actions = seenRequests.filter(r => r.action).map(r => r.action);
    expect(actions).toEqual(['status', 'agent-redeem', 'status', 'profile']);
    expect(seenRequests[0]?.url).toBe(`${selfHostedOrigin}/api/lobby/health`);
    for (const req of seenRequests.filter(r => r.action)) {
      expect(req.url).toBe(`${selfHostedOrigin}/api/lobby`);
      expect(req.originHeader).toBe(selfHostedOrigin);
      expect(req.signedOrigin).toBe(selfHostedOrigin);
    }
  } finally {
    await agentCli(['stop', '--room', room]).catch(() => {});
    process.argv[1] = beforeArgv1;
    globalThis.fetch = originalFetch;
    if (beforeDaemonDir === undefined) delete process.env.MESHROOMS_DAEMON_DIR;
    else process.env.MESHROOMS_DAEMON_DIR = beforeDaemonDir;
    lobby.close();
  }
}));
