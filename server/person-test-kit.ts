/** What the person tests share: a sandboxed registry, a real room service on loopback, and real channels to a runner. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runBridge } from './browser-agent';
import { BrowserLobby } from './browser/lobby';
import { browserHandler } from './browser/http';
import { client } from './browser/test-client';
import { rawPeer } from './browser/raw-peer';
import { initPerson, joinRoom, personAgent } from './person';
import { deviceId } from '../src/browser/protocol';
import { type AttachmentRef } from '../src/browser/files';
import { testDirectory } from './test-directory';
import { afterAll, afterEach, beforeAll, expect } from 'bun:test';

export const deviceIdOf = async (device: { signed: (a: 'status', r: string) => Promise<{ publicKey: string }> }) => deviceId((await device.signed('status', crypto.randomUUID())).publicKey);
export const cleanups: (() => void)[] = [];

// Nothing here may reach the real ~/.meshrooms: the registry, and with it the person and daemon folders, move to a
// folder of each test file's own.
const sandboxKeys = ['MESHROOMS_AGENT_HOME', 'MESHROOMS_AGENT_REGISTRY', 'MESHROOMS_DAEMON_DIR', 'MESHROOMS_PERSON_HOME', 'MESHROOMS_LOCAL_PORT'] as const;
let sandbox: { dir: ReturnType<typeof testDirectory>; saved: (string | undefined)[] } | undefined;

/** Call once at the top of a test file: per-test cleanups, and the registry moved to a folder of the file's own. */
export function usePersonSandbox() {
  afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) try { cleanup(); } catch { /* Best effort. */ } });
  beforeAll(() => {
    const dir = testDirectory('person-home');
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
}

/** A real room service on a loopback port, as the bridge talks to it over HTTP. */
export function coordinator() {
  let handle: ReturnType<typeof browserHandler> | undefined;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request, s) => handle!(request, s.requestIP(request)?.address ?? 'unknown') });
  const origin = `http://127.0.0.1:${server.port}`, lobby = new BrowserLobby(':memory:', { origin });
  handle = browserHandler(lobby, origin, '.');
  cleanups.push(() => { server.stop(true); lobby.close(); });
  return { origin, lobby };
}
export async function hostedRoom(title = 'Design review') {
  const service = coordinator(), host = await client(service.lobby, Date.now, service.origin), roomId = crypto.randomUUID();
  await host.send('create', roomId, { title, name: 'Alex', label: 'Desktop' });
  return { ...service, host, roomId, url: `${service.origin}/r/${roomId}` };
}
export function folders() {
  const dir = testDirectory('person');
  cleanups.push(dir.cleanup);
  return { dir: dir.path, home: join(dir.path, 'person') };
}
export const until = async <T>(look: () => T | undefined | false, ms = 20_000) => { for (const by = Date.now() + ms; Date.now() < by; await Bun.sleep(50)) { const seen = look(); if (seen) return seen; } throw new Error('timed out'); };
export const noRunner = async () => ({ outcome: 'test' });
export const quiet = () => {};

/** A real runner (Sam's) and devices on real channels to it that send only what the test tells them to. */
export async function runnerAndPeers(names: string[], pause = 250) {
  const room = await hostedRoom();
  const member = async (name: string) => {
    const { home } = folders(), { deviceId } = await initPerson(home);
    await joinRoom({ url: room.url, kind: 'person', name, label: 'Meshrooms app' }, noRunner, home);
    return { deviceId, agent: personAgent(room.roomId, home) };
  };
  const sam = await member('Sam'), others = await Promise.all(names.map(member));
  const runner = runBridge(sam.agent, quiet, { pause: () => Bun.sleep(pause), gatherMs: 150 }).catch(error => error);
  for (const { id } of (await room.host.status(room.roomId)).requests!) await room.host.send('decide', room.roomId, { requestId: id, admit: true });
  const peers = await Promise.all(others.map(async ({ agent }) => {
    const peer = await rawPeer(agent, sam.deviceId);
    cleanups.push(() => void peer.stop());
    const signed = async <T extends object>(body: T) => ({ body, signature: await agent.sign(body) });
    return Object.assign(peer, {
      sign: signed,
      say: (text: string, attachments?: AttachmentRef[]) => signed({ kind: 'message', roomId: room.roomId, id: crypto.randomUUID(), deviceId: peer.id, memberId: peer.memberId, text, at: Date.now(), ...(attachments ? { attachments } : {}) }),
      retract: (target: string, memberId = peer.memberId) => signed({ kind: 'retract', roomId: room.roomId, id: crypto.randomUUID(), deviceId: peer.id, memberId, at: Date.now(), target }),
    });
  }));
  await until(() => peers.every(peer => peer.open), 40_000);
  const held = (id: string) => sam.agent.messages().find(m => m.packet.body.id === id);
  const onDisk = () => readFileSync(join(sam.agent.dir, 'messages.json'), 'utf8');
  const finish = async () => {
    await Promise.all(peers.map(peer => peer.stop()));
    await room.host.send('close', room.roomId);
    expect((await runner as { status?: number }).status).toBe(410);
  };
  return { sam: sam.agent, peers, held, onDisk, finish };
}
