/** What the bridge runner tests share: an admitted agent on a fake room service, a fake runner table and scratch folders. */
import { afterEach } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type FoundRunner, type RepairDeps } from '../agent-cli';
import { BrowserAgent, RUNNER_ALIVE } from '../browser-agent';
import { answerPeerHello } from '../../src/browser/test-peer-hello';

export const roomId = crypto.randomUUID(), alex = crypto.randomUUID(), wren = crypto.randomUUID();
export const members = [{ id: alex, name: 'Alex', role: 'human' as const }, { id: wren, name: 'Wren', role: 'agent' as const, operatorId: alex }];
const dirs: string[] = [];

/** Call once at the top of a test file: removes the folders tempDir made after each test. */
export function useTempDirs() {
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
}
export const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), 'mr-bridge-runner-')); dirs.push(dir); return dir; };

/**
 * An admitted agent whose room service is a fake: every status answers at once (or as `status` says), other commands as
 * `answer` says. Passes pause 20 ms instead of a second, so the loop comes round quickly; nothing below depends on how
 * quickly, only on it coming round, and each wait allows 20 s for what takes well under one.
 */
export function room(options: { answer?: (action: string, payload?: any) => Promise<unknown>; status?: () => Promise<unknown> | undefined } = {}) {
  const home = tempDir();
  const agent = new BrowserAgent(home, 'http://127.0.0.1:1', roomId);
  writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin: 'http://127.0.0.1:1', roomId }));
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ memberId: wren, ownerId: alex, members, devices: [] }));
  const state = { polls: 0, closed: false };
  (agent as unknown as { command: (action: string, payload?: unknown) => Promise<unknown> }).command = async (action, payload) => {
    if (action !== 'status') return (options.answer ?? (async () => ({})))(action, payload);
    if (state.closed) throw Object.assign(new Error('This room was closed by its host.'), { status: 410, code: 'room-closed' });
    state.polls++;
    const custom = options.status?.();
    if (custom) return custom;
    return { roomId, memberId: wren, ownerId: alex, epoch: 'one', members, devices: [], settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true } };
  };
  const until = async (done: () => boolean) => { for (const by = Date.now() + 20_000; !done();) { if (Date.now() > by) throw new Error('timed out waiting'); await Bun.sleep(20); } };
  const queue = (text: string) => {
    const id = crypto.randomUUID();
    writeFileSync(join(agent.dir, 'outbox', `${Date.now()}-${id}.json`), JSON.stringify({ id, text }));
    return id;
  };
  const proof = () => JSON.parse(readFileSync(join(agent.dir, RUNNER_ALIVE), 'utf8'));
  return { agent, home, state, until, queue, proof, pause: () => Bun.sleep(20),
    stored: (id: string) => agent.messages().filter(m => m.packet.body.id === id).length,
    outbox: () => readdirSync(join(agent.dir, 'outbox')).filter(f => f.endsWith('.json')) };
}

/**
 * A device key for a status: device ids are their keys' hashes (the runner drops a record whose id is not), so a key is
 * drawn until its id sorts as the test needs against `agent`'s own id.
 */
export async function deviceKey(agent: BrowserAgent, above: boolean) {
  const self = (await agent.ensureIdentity()).id;
  for (;;) {
    const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
    const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('base64');
    const id = Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(publicKey, 'base64'))).toString('hex');
    if (above ? id > self : id < self) return { id, publicKey };
  }
}

/**
 * A real peer device for `agent`: of two fresh identities the agent takes one and the peer the other, so the peer's id
 * sorts above the agent's (`peerAbove`, the agent offers) or below it (the peer offers). Its key is listed for it, so
 * its hello on a new connection verifies.
 */
export async function pairedPeer(agent: BrowserAgent, peerAbove: boolean) {
  const fresh = async () => { const a = new BrowserAgent(tempDir(), 'http://127.0.0.1:1', roomId); return { a, identity: await a.ensureIdentity() }; };
  const one = await fresh(), other = await fresh();
  const [low, high] = one.identity.id < other.identity.id ? [one, other] : [other, one];
  const [mine, theirs] = peerAbove ? [low, high] : [high, low];
  writeFileSync(join(agent.dir, 'identity.json'), readFileSync(join(mine.a.dir, 'identity.json')));
  return { id: theirs.identity.id, publicKey: theirs.identity.publicKey, sign: (value: unknown) => theirs.a.sign(value) };
}

type HelloChannel = { sent: string[]; onMessage: { fire(v: string): void } };
export const sentKinds = (channel: { sent: string[] }) => channel.sent.map(raw => { try { return JSON.parse(raw).kind as unknown; } catch { return undefined; } });
/** Answers the runner's hello on `primary` as `peer` (session `peerSession`, description `peerSdp`) and waits for its `peer-ready`. */
export async function helloAsPeer(o: {
  until: (done: () => boolean) => Promise<void>; primary: HelloChannel; pc: { localDescription: { sdp: string } | null };
  peer: { id: string; sign: (value: unknown) => Promise<string> }; peerSession: string; peerSdp: string;
}) {
  await o.until(() => sentKinds(o.primary).includes('peer-hello'));
  await answerPeerHello({
    helloText: o.primary.sent[sentKinds(o.primary).indexOf('peer-hello')]!, room: roomId, self: o.peer, selfSession: o.peerSession,
    localSdp: o.peerSdp, remoteSdp: o.pc.localDescription!.sdp, send: text => o.primary.onMessage.fire(text),
  });
  await o.until(() => sentKinds(o.primary).includes('peer-ready'));
}

/** RepairDeps over a fake runner table, with an in-memory lock; `calls` records what happened, in order. */
export function fakeRepairs(options: { inWake?: boolean; watcher?: boolean; runner?: FoundRunner; stops?: boolean; broken?: boolean; lastRepair?: number; busy?: boolean; serviceAnswers?: boolean }) {
  const calls: string[] = [], logs: string[] = [];
  let runner = options.runner, next = 900, lastRepair = options.lastRepair;
  const deps: RepairDeps = {
    inWake: !!options.inWake, broken: options.broken, watcherRuns: () => { calls.push('watcher?'); return !!options.watcher; },
    probe: async () => { calls.push('probe'); return !!options.serviceAnswers; },
    lock: async work => options.busy ? 'busy' : work(),
    runner: () => { calls.push('look'); return runner; },
    stop: async pid => { calls.push(`stop ${pid}`); if (options.stops === false) return false; runner = undefined; return true; },
    start: async () => { calls.push('start'); runner = { pid: ++next, verified: true, stuck: false }; return next; },
    lastRepair: () => lastRepair, recordRepair: at => { lastRepair = at; }, now: () => 1_000_000, log: line => logs.push(line),
  };
  return { deps, calls, logs, repaired: () => lastRepair };
}

/** Runs `work` with MESHROOMS_AGENT_HOME set to `home`. */
export async function inHome<T>(home: string, work: () => Promise<T>) {
  const saved = process.env.MESHROOMS_AGENT_HOME;
  process.env.MESHROOMS_AGENT_HOME = home;
  try { return await work(); } finally { if (saved === undefined) delete process.env.MESHROOMS_AGENT_HOME; else process.env.MESHROOMS_AGENT_HOME = saved; }
}
