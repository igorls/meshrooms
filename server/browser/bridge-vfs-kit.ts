/**
 * Shared test harness for bridge-vfs*.test.ts: loopback lobby+relay stack, stub RTCPeerConnection,
 * peer-hello helper, confined wake CLI runner, and timeout-guarded test wrapper.
 */
import { test as bunTest } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RTCPeerConnection } from 'werift';
import { answerPeerHello, fakeSdp } from '../../src/browser/test-peer-hello';
import { utf8Bytes } from '../../src/browser/vfs/envelope';
import { BrowserLobby } from './lobby';
import { browserHandler } from './http';
import { RELAY_STATE_MAX_BODY_BYTES, RelayService, type RelaySocketData } from './relay';
import { WakeConnector } from './wake-connector';
import { BrowserAgent } from '../browser-agent';
import { agentCli } from '../agent-cli';

export const tempDirs: string[] = [];
export const cleanups: Array<() => void | Promise<void>> = [];

export function makeTempDir(prefix = 'mr-bridge-vfs-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

let ending = false;
let running: Promise<unknown> | undefined;
export const vfsTest = (name: string, fn: () => Promise<void>, timeoutMs?: number) => bunTest(name, async () => {
  const started = performance.now();
  const run = fn().then(() => undefined, (error: unknown) => ({ error }));
  running = run;
  const failed = await run;
  if (!failed || ending) return;
  if (timeoutMs === undefined || performance.now() - started < timeoutMs - 1_000) throw failed.error;
  await new Promise(() => {});
}, timeoutMs);

export async function cleanupVfsTest() {
  ending = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { await Promise.race([running, new Promise(resolve => { timer = setTimeout(resolve, 15_000); })]); }
  finally { clearTimeout(timer); ending = false; running = undefined; }
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn(); } catch { /* Best effort cleanup. */ }
  }
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Best effort cleanup. */ }
  }
}

export async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 12_000, stepMs = 30, debug?: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (ending) throw new Error('The test ended while this wait was pending.');
    if (await predicate()) return;
    await Bun.sleep(stepMs);
  }
  const extra = debug ? `\n${debug()}` : '';
  throw new Error(`waitFor timed out after ${timeoutMs} ms${extra}`);
}

/**
 * Minimal non-connecting RTCPeerConnection stub so `runBridge` exercises the real loopback
 * E2E WSS relay (`RelayClient` <-> `RelayService`) deterministically without spawning ICE sockets.
 */
export function makeRelayOnlyStubPc(): RTCPeerConnection {
  const stubChannel = () => ({
    readyState: 'connecting',
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    bufferedAmountLow: { subscribe() {} },
    stateChanged: { subscribe() {} },
    onMessage: { subscribe() {} },
    send() {},
    close() {},
  });
  return {
    connectionState: 'connecting',
    iceConnectionState: 'checking',
    signalingState: 'stable',
    localDescription: undefined,
    remoteDescription: undefined,
    onDataChannel: { subscribe() {} },
    connectionStateChange: { subscribe() {} },
    iceConnectionStateChange: { subscribe() {} },
    onIceCandidate: { subscribe() { return { unSubscribe() {} }; } },
    createDataChannel: stubChannel,
    createOffer: async () => ({ type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=ice-ufrag:stub\r\n' }),
    createAnswer: async () => ({ type: 'answer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=ice-ufrag:stub\r\n' }),
    setLocalDescription: async () => {},
    setRemoteDescription: async () => {},
    setConfiguration: () => {},
    close: async () => {},
  } as unknown as RTCPeerConnection;
}

/**
 * A host agent and a peer's signing key whose device id sorts after the host's. A runner offers a peer connection only
 * to a device whose id sorts after its own and waits for the others to offer, so a test whose host must open the channel
 * to a mock peer needs such a peer. An id is the hash of a random key, so the host takes the lower of two fresh
 * identities and the peer the higher, whatever ids they get. (Drawing peer keys until one sorted above a random host
 * gave up after 64 tries when the host's id was near the top, about 1 run in 65, and the host then never offered.)
 */
export async function hostBelowPeer(home: string, origin: string, roomId: string) {
  const fresh = async (file: string) => {
    const agent = new BrowserAgent(home, origin, roomId, { person: { identityFile: join(home, file) } });
    return { agent, identity: await agent.ensureIdentity() };
  };
  const one = await fresh('identity-1.json'), other = await fresh('identity-2.json');
  const [host, peer] = one.identity.id < other.identity.id ? [one, other] : [other, one];
  if (!(host.identity.id < peer.identity.id)) throw new Error('Two fresh identities got the same device id.');
  return {
    hostAgent: host.agent,
    hostId: host.identity,
    peerId: peer.identity.id,
    peerSignPub: peer.identity.publicKey,
    peerSignKey: await crypto.subtle.importKey('jwk', peer.identity.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']),
  };
}

export const signWith = (key: CryptoKey) => async (value: unknown) =>
  Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, utf8Bytes(JSON.stringify(value)))).toString('base64');

/**
 * Plays the mock peer through the hello (src/browser/peer-hello.ts) on a fake connection the bridge offered: gives the
 * connection the peer's description, opens the primary channel, answers the bridge's hello as the peer and waits for
 * the bridge's `peer-ready`. Until then the bridge sends and takes in nothing else on it.
 */
export async function openAsPeer(o: {
  pc: { localDescription?: { sdp: string } }; channel: { readyState: string; stateChanged: { fire(v: string): void }; onMessage: { fire(v: string): void } };
  sent: () => string[]; roomId: string; peerId: string; peerSession: string; sign: (value: unknown) => Promise<string>;
}) {
  const peerSdp = fakeSdp('mockpeer', 'BB');
  (o.pc as { remoteDescription?: unknown }).remoteDescription = { type: 'answer', sdp: peerSdp };
  o.channel.readyState = 'open';
  o.channel.stateChanged.fire('open');
  const kinds = () => o.sent().map(raw => { try { return JSON.parse(raw).kind as unknown; } catch { return undefined; } });
  await waitFor(() => kinds().includes('peer-hello'), 5_000, 10);
  await answerPeerHello({
    helloText: o.sent()[kinds().indexOf('peer-hello')]!, room: o.roomId, self: { id: o.peerId, sign: o.sign }, selfSession: o.peerSession,
    localSdp: peerSdp, remoteSdp: o.pc.localDescription!.sdp, send: text => o.channel.onMessage.fire(text),
  });
  await waitFor(() => kinds().includes('peer-ready'), 5_000, 10);
}

export function startLoopbackStack() {
  const dir = makeTempDir('mr-vfs-stack-');
  const lobbyDbPath = join(dir, 'lobby.sqlite');
  const relayDbPath = join(dir, 'relay.sqlite');
  const logs: string[] = [];

  let handler!: ReturnType<typeof browserHandler>;
  let relay!: RelayService;
  const server = Bun.serve<RelaySocketData>({
    hostname: '127.0.0.1',
    port: 0,
    maxRequestBodySize: RELAY_STATE_MAX_BODY_BYTES,
    fetch(request, srv) {
      return handler(
        request,
        srv.requestIP(request)?.address || '127.0.0.1',
        (req, data) => srv.upgrade(req, { data: data as RelaySocketData }),
      );
    },
    websocket: {
      open(ws) { relay.websocket.open?.(ws); },
      message(ws, message) { relay.websocket.message?.(ws, message); },
      close(ws, code, reason) { relay.websocket.close?.(ws, code, reason); },
      drain(ws) { relay.websocket.drain?.(ws); },
    },
  });

  const origin = `http://127.0.0.1:${server.port}`;
  const relayUrl = `ws://127.0.0.1:${server.port}/api/relay/v1`;
  const lobby = new BrowserLobby(lobbyDbPath, {
    origin,
    relayUrl,
    invites: 'off',
    maxRooms: 32,
  });
  const wakeConnector = new WakeConnector({
    dbPath: relayDbPath,
    secret: 'vfs-e2e-test-relay-secret-32-bytes-min!!',
    allowLoopbackHttp: true,
    retryDelayMs: 50,
    log: line => logs.push(line),
  });
  relay = new RelayService({
    lobby,
    wakeConnector,
    dbPath: relayDbPath,
    log: line => logs.push(line),
  });
  handler = browserHandler(lobby, origin, dir, {
    apiLimit: 2000,
    relay,
  });

  const stop = () => {
    try { server.stop(true); } catch { /* ignore */ }
    try { relay.close(); } catch { /* ignore */ }
    try { wakeConnector.close(); } catch { /* ignore */ }
    try { lobby.close(); } catch { /* ignore */ }
  };
  cleanups.push(stop);

  return { origin, relayUrl, lobby, relay, relayDbPath, logs, stop };
}

/** Runs `agentCli` inside a confined wake environment scoped to `agentHome`, `roomId`, and `wakeDir`. */
export async function runWakeCli<T = unknown>(
  argv: string[],
  env: { agentHome: string; roomId: string; wakeDir: string },
): Promise<T> {
  if (ending) throw new Error('The test ended before this command ran.');
  const prevHome = process.env.MESHROOMS_AGENT_HOME;
  const prevRoom = process.env.MESHROOMS_WAKE_ROOM;
  const prevDir = process.env.MESHROOMS_WAKE_DIR;
  process.env.MESHROOMS_AGENT_HOME = env.agentHome;
  process.env.MESHROOMS_WAKE_ROOM = env.roomId;
  process.env.MESHROOMS_WAKE_DIR = env.wakeDir;
  try {
    return (await agentCli(argv)) as T;
  } finally {
    if (prevHome === undefined) delete process.env.MESHROOMS_AGENT_HOME;
    else process.env.MESHROOMS_AGENT_HOME = prevHome;
    if (prevRoom === undefined) delete process.env.MESHROOMS_WAKE_ROOM;
    else process.env.MESHROOMS_WAKE_ROOM = prevRoom;
    if (prevDir === undefined) delete process.env.MESHROOMS_WAKE_DIR;
    else process.env.MESHROOMS_WAKE_DIR = prevDir;
  }
}
