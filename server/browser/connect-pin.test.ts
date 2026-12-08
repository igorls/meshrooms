// Round 6b (inverted PoC): a second `connect` in the same folder with the same one-time token (the same link hash, so
// no other conflict) never rewrites room.json's host pin with another `h=`, and never drops it with a link that has none.
// The room service knows the token (it issued it); before admission room.json's pin is what the bridge's first roster is
// checked against.
import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentCli } from '../agent-cli';
import { BrowserAgent } from '../browser-agent';
import { deviceId } from '../../src/browser/protocol';

test('r6b: connecting again with the same token never changes the host pin the folder holds: another h= is refused, none keeps it', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'poc-r6b-C-')), saved = [process.env.MESHROOMS_AGENT_HOME, process.env.MESHROOMS_AGENT_REGISTRY];
  process.env.MESHROOMS_AGENT_HOME = folder; process.env.MESHROOMS_AGENT_REGISTRY = join(folder, 'agent-homes.json');
  let pending = false;
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(request) {
    if (request.method === 'GET') return Response.json({ ok: true, revision: 'test' });
    const { command, publicKey } = await request.json() as any;
    if (command.action === 'status') return Response.json({ roomId: command.roomId, deviceId: await deviceId(publicKey), title: 'Room', epoch: 'e', hostOnline: true,
      ...(pending ? { request: { state: 'pending' } } : {}) });
    // A redeem answered 5xx: the record stays (it may have gone through), and no runner is started.
    return Response.json({ error: 'busy' }, { status: 503 });
  } });
  try {
    const room = crypto.randomUUID(), base = `http://127.0.0.1:${server.port}/agent/${room}#${'y'.repeat(43)}&k=${'K'.repeat(43)}`;
    const pinA = 'ab'.repeat(16), pinB = 'cd'.repeat(16);
    const roomJson = () => JSON.parse(readFileSync(join(folder, 'browser-agents', room, 'room.json'), 'utf8'));
    await expect(agentCli(['connect', `${base}&h=${pinA}`])).rejects.toThrow();
    expect(roomJson().hostPin).toBe(pinA);
    pending = true;                                                        // waiting for the host: no roster yet
    await expect(agentCli(['connect', `${base}&h=${pinB}`])).rejects.toMatchObject({ code: 'CONNECT_CONFLICT', message: expect.stringContaining('names another host') });
    expect(roomJson().hostPin).toBe(pinA);                                 // the kept pin stays
    await expect(agentCli(['connect', base])).rejects.toThrow();
    expect(roomJson().hostPin).toBe(pinA);                                 // and is not dropped by a link without h=
    await expect(agentCli(['connect', `${base}&h=${pinA.slice(0, 32)}`])).rejects.toThrow('busy');
    expect(roomJson().hostPin).toBe(pinA);
  } finally {
    server.stop(true);
    process.env.MESHROOMS_AGENT_HOME = saved[0]; process.env.MESHROOMS_AGENT_REGISTRY = saved[1];
    if (saved[0] === undefined) delete process.env.MESHROOMS_AGENT_HOME;
    if (saved[1] === undefined) delete process.env.MESHROOMS_AGENT_REGISTRY;
    rmSync(folder, { recursive: true, force: true });
  }
}, 60_000);

// Round 7 (M1b): the host a room was held under is remembered in the agent's own folder (room-hosts.json) when the
// room's folder is removed; connecting to the same room again with a link naming another host is refused unless the
// operator names that host with --new-host, and a link naming none is pinned to the remembered host.
test('round 7: after the room folder is removed, a link naming another host is refused unless --new-host names it, and a link without h= keeps the former host', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'r7-room-hosts-')), saved = [process.env.MESHROOMS_AGENT_HOME, process.env.MESHROOMS_AGENT_REGISTRY];
  process.env.MESHROOMS_AGENT_HOME = folder; process.env.MESHROOMS_AGENT_REGISTRY = join(folder, 'agent-homes.json');
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(request) {
    if (request.method === 'GET') return Response.json({ ok: true, revision: 'test' });
    const { command, publicKey } = await request.json() as any;
    if (command.action === 'status') return Response.json({ roomId: command.roomId, deviceId: await deviceId(publicKey), title: 'Room', epoch: 'e', hostOnline: true });
    return Response.json({ error: 'busy' }, { status: 503 });
  } });
  try {
    const room = crypto.randomUUID(), base = `http://127.0.0.1:${server.port}/agent/${room}#${'y'.repeat(43)}&k=${'K'.repeat(43)}`;
    const pinA = 'ab'.repeat(16), pinB = 'cd'.repeat(16);
    const roomDir = join(folder, 'browser-agents', room);
    const roomJson = () => JSON.parse(readFileSync(join(roomDir, 'room.json'), 'utf8'));
    const hosts = () => JSON.parse(readFileSync(join(folder, 'room-hosts.json'), 'utf8'));
    await expect(agentCli(['connect', `${base}&h=${pinA}`])).rejects.toThrow('busy');
    expect(hosts()[room]).toBe(pinA);
    // The operator removes the room's folder (its keys and room.json go); the agent's folder keeps the host.
    rmSync(roomDir, { recursive: true, force: true });
    await expect(agentCli(['connect', `${base}&h=${pinB}`])).rejects.toMatchObject({ code: 'CONNECT_CONFLICT', message: expect.stringContaining('names another host') });
    expect(existsSync(join(roomDir, 'room.json'))).toBe(false);
    // A --new-host that is not the link's pin is refused too.
    await expect(agentCli(['connect', `${base}&h=${pinB}`, '--new-host', pinA])).rejects.toMatchObject({ code: 'CONNECT_CONFLICT' });
    // A link without h=: pinned to the host it held the room under.
    await expect(agentCli(['connect', base])).rejects.toThrow('busy');
    expect(roomJson().hostPin).toBe(pinA);
    rmSync(roomDir, { recursive: true, force: true });
    // The same host: proceeds.
    await expect(agentCli(['connect', `${base}&h=${pinA}`])).rejects.toThrow('busy');
    rmSync(roomDir, { recursive: true, force: true });
    // The operator names the new host, as the host gave it directly: taken, and remembered from now on.
    await expect(agentCli(['connect', `${base}&h=${pinB}`, '--new-host', pinB])).rejects.toThrow('busy');
    expect(roomJson().hostPin).toBe(pinB);
    expect(hosts()[room]).toBe(pinB);
  } finally {
    server.stop(true);
    process.env.MESHROOMS_AGENT_HOME = saved[0]; process.env.MESHROOMS_AGENT_REGISTRY = saved[1];
    if (saved[0] === undefined) delete process.env.MESHROOMS_AGENT_HOME;
    if (saved[1] === undefined) delete process.env.MESHROOMS_AGENT_REGISTRY;
    rmSync(folder, { recursive: true, force: true });
  }
}, 60_000);

// Round 8 (R8-2, item 5, item 6): the host remembered for a room, or the one its folder's runner verified, is checked
// whenever the folder keeps no pin; a connect never replaces a remembered host with another; an unreadable record refuses.
test('round 8: a folder with no pin is checked against the verified host, a connect never replaces it, the refusal prints only the kept host, and an unreadable room-hosts.json refuses', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'r8-room-hosts-')), saved = [process.env.MESHROOMS_AGENT_HOME, process.env.MESHROOMS_AGENT_REGISTRY];
  process.env.MESHROOMS_AGENT_HOME = folder; process.env.MESHROOMS_AGENT_REGISTRY = join(folder, 'agent-homes.json');
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(request) {
    if (request.method === 'GET') return Response.json({ ok: true, revision: 'test' });
    const { command, publicKey } = await request.json() as any;
    if (command.action === 'status') return Response.json({ roomId: command.roomId, deviceId: await deviceId(publicKey), title: 'Room', epoch: 'e', hostOnline: true });
    return Response.json({ error: 'busy' }, { status: 503 });
  } });
  try {
    const origin = `http://127.0.0.1:${server.port}`, room = crypto.randomUUID();
    const link = (token: string, h?: string) => `${origin}/agent/${room}#${token.repeat(43)}&k=${'K'.repeat(43)}${h ? `&h=${h}` : ''}`;
    const real = 'ab'.repeat(32), other = 'cd'.repeat(16);
    const roomDir = join(folder, 'browser-agents', room);
    const hosts = () => JSON.parse(readFileSync(join(folder, 'room-hosts.json'), 'utf8'));
    // First connect from a link without h=: no pin; then the runner verifies the real host's roster.
    await expect(agentCli(['connect', link('y')])).rejects.toThrow('busy');
    expect(JSON.parse(readFileSync(join(roomDir, 'room.json'), 'utf8')).hostPin).toBeUndefined();
    new BrowserAgent(folder, origin, room).recordRosterAnchorHost(real, 1);
    expect(hosts()[room]).toBe(real);
    // Another token naming another host: refused although room.json is there, and nothing is replaced.
    const refused = await agentCli(['connect', link('z', other)]).catch((error: Error & { code?: string }) => error) as Error & { code?: string };
    const message = refused.message;
    expect(refused.code).toBe('CONNECT_CONFLICT');
    expect(message).toContain('names another host');
    expect(message).toContain(real.slice(0, 32));
    expect(message).not.toContain(other);
    expect(message).not.toContain('remove the room');
    expect(hosts()[room]).toBe(real);
    // The record gone, the folder's own verified host still refuses it.
    rmSync(join(folder, 'room-hosts.json'));
    await expect(agentCli(['connect', link('z', other)])).rejects.toMatchObject({ code: 'CONNECT_CONFLICT' });
    // A connect without --new-host never replaces a remembered host with another (only a verified roster or --new-host).
    writeFileSync(join(folder, 'room-hosts.json'), JSON.stringify({ [room]: real }));
    rmSync(roomDir, { recursive: true, force: true });
    await expect(agentCli(['connect', link('w', other)])).rejects.toMatchObject({ code: 'CONNECT_CONFLICT' });
    expect(hosts()[room]).toBe(real);
    // A pinned folder's own refusal: the kept host only, never the link's, and removal is not the way out.
    mkdirSync(roomDir, { recursive: true });
    writeFileSync(join(roomDir, 'room.json'), JSON.stringify({ origin, roomId: room, link: 'x'.repeat(64), hostPin: real.slice(0, 32) }));
    const kept = await agentCli(['connect', link('v', other)]).catch((error: Error & { code?: string }) => error) as Error & { code?: string };
    const keptMessage = kept.message;
    expect(kept.code).toBe('CONNECT_CONFLICT');
    expect(keptMessage).toContain('names another host');
    expect(keptMessage).toContain(real.slice(0, 32));
    expect(keptMessage).not.toContain(other);
    expect(keptMessage).not.toContain('remove the room');
    // An unreadable record refuses the connect and names the file; the file is left as it is.
    rmSync(roomDir, { recursive: true, force: true });
    writeFileSync(join(folder, 'room-hosts.json'), '{"' + room);
    await expect(agentCli(['connect', link('u', real)])).rejects.toMatchObject({ code: 'CONNECT_CONFLICT', message: expect.stringContaining('room-hosts.json') });
    expect(existsSync(join(roomDir, 'room.json'))).toBe(false);
    expect(readFileSync(join(folder, 'room-hosts.json'), 'utf8')).toBe('{"' + room);
  } finally {
    server.stop(true);
    process.env.MESHROOMS_AGENT_HOME = saved[0]; process.env.MESHROOMS_AGENT_REGISTRY = saved[1];
    if (saved[0] === undefined) delete process.env.MESHROOMS_AGENT_HOME;
    if (saved[1] === undefined) delete process.env.MESHROOMS_AGENT_REGISTRY;
    rmSync(folder, { recursive: true, force: true });
  }
}, 60_000);

// Round 9 (L2): `connect --new-host` refused because the given fingerprint does not match the link prints nothing taken
// from the link: the link's fingerprint is whoever sent the link's choice, and printed it would be the value to paste
// back. The remembered host stays.
test('round 9: the --new-host mismatch refusal prints neither the link\'s fingerprint nor the one given, and changes nothing', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'r9-newhost-')), saved = [process.env.MESHROOMS_AGENT_HOME, process.env.MESHROOMS_AGENT_REGISTRY];
  process.env.MESHROOMS_AGENT_HOME = folder; process.env.MESHROOMS_AGENT_REGISTRY = join(folder, 'agent-homes.json');
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(request) {
    if (request.method === 'GET') return Response.json({ ok: true, revision: 'test' });
    const { command, publicKey } = await request.json() as any;
    if (command.action === 'status') return Response.json({ roomId: command.roomId, deviceId: await deviceId(publicKey), title: 'Room', epoch: 'e', hostOnline: true });
    return Response.json({ error: 'busy' }, { status: 503 });
  } });
  try {
    const room = crypto.randomUUID(), base = `http://127.0.0.1:${server.port}/agent/${room}#${'y'.repeat(43)}&k=${'K'.repeat(43)}`;
    const honest = 'ab'.repeat(16), other = 'cd'.repeat(16), misread = 'ab'.repeat(15) + 'ac';
    const hosts = () => JSON.parse(readFileSync(join(folder, 'room-hosts.json'), 'utf8'));
    await expect(agentCli(['connect', `${base}&h=${honest}`])).rejects.toThrow('busy');
    rmSync(join(folder, 'browser-agents', room), { recursive: true, force: true });
    const refusal = await agentCli(['connect', `${base}&h=${other}`, '--new-host', misread]).then(() => '', (e: Error & { code?: string }) => `${e.code} ${e.message}`);
    expect(refusal).toContain('CONNECT_CONFLICT');
    expect(refusal).toContain('does not match this link: nothing was changed');
    expect(refusal).not.toContain(other.slice(0, 16));
    expect(refusal).not.toContain(misread.slice(0, 16));
    expect(hosts()[room]).toBe(honest);
  } finally {
    server.stop(true);
    process.env.MESHROOMS_AGENT_HOME = saved[0]; process.env.MESHROOMS_AGENT_REGISTRY = saved[1];
    if (saved[0] === undefined) delete process.env.MESHROOMS_AGENT_HOME;
    if (saved[1] === undefined) delete process.env.MESHROOMS_AGENT_REGISTRY;
    rmSync(folder, { recursive: true, force: true });
  }
}, 60_000);

// Round 10 (inverted PoC): `reanchor --new-host` refused for not matching the link prints nothing taken from the link, so
// there is no value to paste back, and nothing is recorded.
test('round 10: the reanchor --new-host mismatch refusal prints neither the link\'s fingerprint nor records anything', async () => {
  const { HOST_CHANGED_FILE } = await import('../browser-agent');
  const folder = mkdtempSync(join(tmpdir(), 'r10-reanchor-')), saved = [process.env.MESHROOMS_AGENT_HOME, process.env.MESHROOMS_AGENT_REGISTRY];
  process.env.MESHROOMS_AGENT_HOME = folder; process.env.MESHROOMS_AGENT_REGISTRY = join(folder, 'agent-homes.json');
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(request) {
    if (request.method === 'GET') return Response.json({ ok: true, revision: 'test' });
    const { command, publicKey } = await request.json() as any;
    if (command.action === 'status') return Response.json({ roomId: command.roomId, deviceId: await deviceId(publicKey), title: 'Room', epoch: 'e', hostOnline: true });
    return Response.json({ error: 'busy' }, { status: 503 });
  } });
  try {
    const room = crypto.randomUUID(), base = `http://127.0.0.1:${server.port}/agent/${room}#${'y'.repeat(43)}&k=${'K'.repeat(43)}`;
    const honest = 'ab'.repeat(32), served = 'cd'.repeat(32);
    await expect(agentCli(['connect', `${base}&h=${honest.slice(0, 32)}`])).rejects.toThrow('busy');
    const roomDir = join(folder, 'browser-agents', room);
    writeFileSync(join(roomDir, HOST_CHANGED_FILE), JSON.stringify({ version: 2, anchored: honest, served }));
    const link = `${base}&h=${served.slice(0, 32)}`;
    const refusal = await agentCli(['reanchor', '--room', room, '--link', link, '--new-host', honest.slice(0, 32)]).then(r => JSON.stringify(r), (e: Error) => e.message);
    expect(refusal).toContain('does not match this link');
    expect(refusal).not.toContain(served.slice(0, 16));
    expect(existsSync(join(roomDir, 'reanchor.json'))).toBe(false);
  } finally {
    server.stop(true);
    process.env.MESHROOMS_AGENT_HOME = saved[0]; process.env.MESHROOMS_AGENT_REGISTRY = saved[1];
    if (saved[0] === undefined) delete process.env.MESHROOMS_AGENT_HOME;
    if (saved[1] === undefined) delete process.env.MESHROOMS_AGENT_REGISTRY;
    rmSync(folder, { recursive: true, force: true });
  }
}, 60_000);
