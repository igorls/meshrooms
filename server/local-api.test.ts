import { companionRoster } from '../src/browser/test-companion-roster';
import { ARTIFACT_FRAME_CSP, ARTIFACT_FRAME_HEADERS } from '../src/browser/artifact-frame';
import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EventFeed, LOCAL_API_FILE, LOCAL_PAGE_FLAG, pageCsp, LocalAccess, MAX_PENDING_TICKETS, MAX_SESSIONS, MAX_WAITERS, MAX_WAITERS_PER_TOKEN, PAGE_CSP, SESSION_IDLE_MS, SESSION_TTL_MS, TICKET_TTL_MS, helloProof, localApiHandler, localControlToken, readLocalApi,
  requestBrowserLink, startLocalApi,
} from './local-api';
import { COMPANION_CODE_FILE, HOST_LINK_FILE, HOST_VOUCHED_FILE, keepHostLink, MAX_PAGE, MAX_PENDING_UPLOAD_BYTES, companionAsk, companionCode, initPerson, messagePage, personAgent, personIdentity, recordPersonRoom, uploadAllowed } from './person';
import { MAX_PENDING_ATTACHMENTS } from '../src/attachments';
import type { AttachmentRef } from '../src/browser/files';
import { HOST_CHANGED_FILE, REANCHOR_FILE, HISTORY_WANTED_FILE, WORKSPACE_SHARE_FILE, PASS_DEADLINES, PERSON_STATUS_FILE, STATUS_HEARTBEAT_WRITE_MS, VFS_CHANGED_FILE, personStatusOf, personStatusSemanticKey, readAgentLinks, readLocalAdmissions, readLocalRemovals, wantedHistory, LOCAL_ADMISSIONS_FILE, ROOM_LINK_KEY_FILE, RUNNER_TRUST_FILE, runnerTrustOf, dropByHandAdmissions, newRoomLinkKey, pageOwnerId, pageTrust, recordLocalAdmission, requestsByLink, roomLinkKey } from './browser-agent';
import { ACTIVITY_RESEND_MS, PACKET_STALE_MS } from '../src/browser/activity';
import type { VfsRpc } from './local-vfs';
import { testDirectory } from './test-directory';
import { MACHINES_FILE, RemoteMachines } from './control-machines';
import { retractedStub } from '../src/browser/retractions';
import { BrowserLobby } from './browser/lobby';
import { browserHandler } from './browser/http';
import { mintInvite } from './browser/invites';
import { CURRENT_AGENT_VERSION } from './browser/agent-version';
import { joinProof, newJoinKey, roomLinkFragment, verifyJoinProof } from '../src/browser/join-proof';
import { DEVICE_CODE, deviceCodeKeys, deviceCodeRequest, newDeviceCodeAsk, verifyDeviceCodeProof } from '../src/browser/device-code';
import { verifyCompanionAttestation } from '../src/browser/companion-attest';
import { newSecret, pairBindKey } from '../src/browser/pairing';
import { DOMAIN_ERROR_CODES, LOCAL_ONLY_CODES, SERVICE_DOMAIN_CODES } from '../src/browser/errors';
import { LOCAL_API_CODES } from './local-api-codes';
import { phoneKeys } from '../src/browser/phone-pairing';
import { deviceId, type JoinRequest, type RoomStatus } from '../src/browser/protocol';
import { TrustedDevices } from '../src/browser/roster-trust';
import { hostArrival } from '../src/browser/roster-check';
import { exportRawPublicKey, generateEncKeyPair, hashRosterBody, signEncBinding, signRoster, type RosterEntry, type SignedRoster } from '../src/browser/relay-crypto';
import { signDelegatedEntry, signDeviceCapability, verifyRoster } from '../src/browser/roster-crypto';
import { nextMemberJoins } from '../src/browser/roster-stamp';

/** The status a runner writes for its page, and what of it the local API decides from (RUNNER_TRUST_FILE). */
const runnerWrote = (dir: string, status: unknown) => {
  writeFileSync(join(dir, PERSON_STATUS_FILE), JSON.stringify(status));
  writeFileSync(join(dir, RUNNER_TRUST_FILE), JSON.stringify(runnerTrustOf(status as RoomStatus)));
};
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const roomId = crypto.randomUUID(), me = crypto.randomUUID(), alex = crypto.randomUUID(), wren = crypto.randomUUID();
const isUs = (pid: number) => pid === process.pid;

/** A person who joined one room, with its runner's files written as a runner would: members, presence, history. */
async function personWithRoom() {
  const dir = testDirectory('local-api');
  cleanups.push(dir.cleanup);
  const home = join(dir.path, 'person'), daemon = join(dir.path, 'daemon');
  await initPerson(home);
  const agent = recordPersonRoom({ roomId, origin: 'http://127.0.0.1:1', kind: 'person', name: 'Robin', joinedAt: 1_000 }, home);
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ memberId: me, ownerId: alex, title: 'Design review', members: [
    { id: alex, name: 'Alex', role: 'human' }, { id: me, name: 'Robin', role: 'human' }, { id: wren, name: 'Wren', role: 'agent', operatorId: alex }],
    devices: [{ id: 'a'.repeat(64), memberId: alex, online: true }, { id: 'b'.repeat(64), memberId: me, online: true }, { id: 'c'.repeat(64), memberId: wren, online: false }] }));
  const message = (memberId: string, text: string, at: number) => ({ packet: { body: { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: 'a'.repeat(64), memberId, text, at }, signature: 'x' }, targets: [], receipts: [] });
  const history = [message(alex, 'Hello Robin', 2_000), message(wren, 'Status: green', 3_000), message(me, 'Thanks', 4_000), message(alex, 'One more', 5_000)];
  writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify(history));
  return { home, daemon, agent, history, message };
}

/** The API on a real loopback port. `as(token)` is what the Meshrooms page sends: its exact Origin and its session token. */
async function served(existing?: Awaited<ReturnType<typeof personWithRoom>>, options: { newHostWaitMs?: number } = {}) {
  const room = existing ?? await personWithRoom(), logs: string[] = [];
  const api = startLocalApi({ dir: room.daemon, home: room.home, port: 0, log: line => logs.push(line), ...options });
  cleanups.push(() => api.stop());
  const base = `http://127.0.0.1:${api.port}`, origin = base;
  const call = (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) => fetch(`${base}${path}`, init);
  const control = () => ({ Authorization: `Bearer ${localControlToken(readLocalApi(room.daemon)!.secret)}` });
  const as = (token: string, extra: Record<string, string> = {}) => ({ Authorization: `Bearer ${token}`, Origin: origin, ...extra });
  const ticket = async () => (await (await call('/api/local/ticket', { method: 'POST', headers: control() })).json() as { ticket: string }).ticket;
  const signIn = async () => {
    const response = await call('/api/local/session', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket: await ticket() }) });
    expect(response.status).toBe(200);
    expect(response.headers.get('set-cookie')).toBeNull();
    return (await response.json() as { token: string }).token;
  };
  return { ...room, api, base, origin, call, control, as, ticket, signIn, logs };
}

test('tickets live 120 s, are spent once and capped while pending; session tokens live 12 h from last use, are revocable and die with the daemon', () => {
  let now = 1_000_000;
  const access = new LocalAccess(undefined, () => now);
  const ticket = access.issueTicket();
  const { token, expiresInSeconds } = access.exchange(ticket);
  expect(token).toMatch(/^[\w-]{43}$/);
  expect(expiresInSeconds).toBe(SESSION_TTL_MS / 1000);
  expect(access.session(token)).toBe(true);
  // Spent: a replay buys nothing.
  expect(() => access.exchange(ticket)).toThrow('already used or has expired');
  // Another daemon start (another secret, other memory) knows nothing of it; a changed token is nothing.
  expect(new LocalAccess(undefined, () => now).session(token)).toBe(false);
  expect(access.session(token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A'))).toBe(false);
  // In use, it lives on; idle past the TTL, it ends.
  now += SESSION_TTL_MS - 1; expect(access.session(token)).toBe(true);
  now += SESSION_TTL_MS - 1; expect(access.session(token)).toBe(true);
  now += SESSION_TTL_MS + 1; expect(access.session(token)).toBe(false);
  // Revoked: ended at once.
  const other = access.exchange(access.issueTicket()).token;
  expect(access.revoke(other)).toBe(true);
  expect(access.session(other)).toBe(false);
  // A ticket expires after its TTL, even never used.
  const late = access.issueTicket();
  now += TICKET_TTL_MS + 1;
  expect(() => access.exchange(late)).toThrow('already used or has expired');
  expect(() => access.exchange('made-up')).toThrow('already used or has expired');
  // At most MAX_PENDING_TICKETS wait at once; expired ones make room again.
  for (let i = 0; i < MAX_PENDING_TICKETS; i++) access.issueTicket();
  expect(() => access.issueTicket()).toThrow('Too many browser links');
  now += TICKET_TTL_MS + 1;
  expect(access.issueTicket()).toMatch(/^[\w-]{43}$/);
  // The control token comes from the secret, so it changes with every start.
  expect(access.isControl(localControlToken(access.secret))).toBe(true);
  expect(access.isControl(localControlToken(new LocalAccess().secret))).toBe(false);
});

test('a healthy runner can have sync paused, and the room list clears the warning on recovery', async () => {
  const { call, control, agent, home } = await served();
  writeFileSync(join(agent.dir, 'runner-alive.json'), JSON.stringify({ pid: process.pid, at: Date.now() }));
  const feed = new EventFeed(home);
  feed.poll();
  const cursor = feed.cursor;
  const summary = async () => (await (await call('/api/local/rooms', { headers: control() })).json() as { rooms: object[] }).rooms[0];
  runnerWrote(agent.dir, { memberId: me, trust: { stale: true } });
  feed.poll();
  expect(await summary()).toMatchObject({ connected: true, syncPaused: true });
  runnerWrote(agent.dir, { memberId: me, trust: {} });
  feed.poll();
  expect(await summary()).not.toHaveProperty('syncPaused');
  expect((await feed.since(cursor, 0)).events.filter(e => e.type === 'status' && e.syncChanged)).toHaveLength(2);
});

test('desktop bridge inventory and changes require native control and fixed, reviewed actions', async () => {
  const { home } = await personWithRoom();
  const access = new LocalAccess(), feed = new EventFeed(home), port = 4999;
  const calls: (string | undefined)[][] = [];
  const handler = localApiHandler({ home, access, feed, port, bridges: async (action, id) => {
    calls.push([action, id]);
    return { bridges: [] };
  } });
  const origin = 'http://127.0.0.1:4999', session = access.exchange(access.issueTicket()).token;
  const control = localControlToken(access.secret), id = 'a'.repeat(64);
  const call = (token: string, path = '', method = 'GET') => handler(new Request(origin + '/api/local/app/bridges' + path,
    { method, headers: { Host: '127.0.0.1:4999', Authorization: 'Bearer ' + token, ...(token === session ? { Origin: origin } : {}) } }));
  expect((await call(session)).status).toBe(403);
  expect((await call(session, '/restart/' + id, 'POST')).status).toBe(403);
  expect((await call(control, '/automatic/' + id, 'POST')).status).toBe(404);
  expect((await call(control, '/restart/123', 'POST')).status).toBe(404);
  expect((await call(control, '/manage/' + id)).status).toBe(404);
  expect((await call(control)).status).toBe(200);
  expect((await call(control, '/manage/' + id, 'POST')).status).toBe(200);
  expect(calls).toEqual([[undefined, undefined], ['manage', id]]);
});

test('the API refuses other hosts, other origins (reads too), missing tokens, control tokens from browsers, and sets no cookie', async () => {
  const { call, origin, as, control, ticket, signIn, api } = await served();
  // DNS rebinding: a request that names another host is refused before anything else.
  expect((await call('/api/local/health', { headers: { Host: 'rebound.example' } })).status).toBe(403);
  expect((await call('/api/local/health', { headers: { Host: `127.0.0.1:${api.port + 1}` } })).status).toBe(403);
  // The page's requests without a token: 401, for every endpoint.
  for (const path of ['/api/local/health', '/api/local/rooms', `/api/local/rooms/${roomId}/messages`, '/api/local/events']) expect((await call(path, { headers: { Origin: origin } })).status).toBe(401);
  // Without an Origin and without a valid token, nothing.
  expect((await call('/api/local/rooms')).status).toBe(401);
  expect((await call('/api/local/rooms', { headers: { Authorization: 'Bearer wrong-but-well-formed-token' } })).status).toBe(401);
  expect((await call('/api/local/rooms', { headers: { Authorization: 'Basic abc' } })).status).toBe(401);
  expect((await call('/api/local/rooms', { headers: control() })).status).toBe(200);
  // The control token from a browser (it sends an Origin, or Fetch Metadata) is refused, and it can't buy tickets that way.
  expect((await call('/api/local/rooms', { headers: { ...control(), Origin: origin } })).status).toBe(403);
  expect((await call('/api/local/rooms', { headers: { ...control(), 'Sec-Fetch-Site': 'same-origin' } })).status).toBe(403);
  expect((await call('/api/local/ticket', { method: 'POST', headers: { Origin: origin } })).status).toBe(401);
  // The ticket exchange: this exact origin, and a real ticket, once.
  const exchange = (headers: Record<string, string>, body: unknown) => call('/api/local/session', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  expect((await exchange({}, { ticket: await ticket() })).status).toBe(403);
  expect((await exchange({ Origin: 'http://evil.example' }, { ticket: await ticket() })).status).toBe(403);
  expect((await exchange({ Origin: `http://127.0.0.1:${api.port + 1}` }, { ticket: await ticket() })).status).toBe(403);
  expect((await exchange({ Origin: origin, 'Sec-Fetch-Site': 'cross-site' }, { ticket: await ticket() })).status).toBe(403);
  expect((await exchange({ Origin: origin }, { ticket: 'not-a-ticket' })).status).toBe(401);
  const good = await ticket();
  expect((await exchange({ Origin: origin }, { ticket: good })).status).toBe(200);
  expect((await exchange({ Origin: origin }, { ticket: good })).status).toBe(401);
  // The page's origin is 127.0.0.1, never localhost (which browsers try on ::1 first, where another program may listen).
  expect((await exchange({ Origin: `http://localhost:${api.port}`, Host: `localhost:${api.port}` }, { ticket: await ticket() })).status).toBe(403);
  expect((await exchange({ Origin: `http://[::1]:${api.port}` }, { ticket: await ticket() })).status).toBe(403);
  // The control token is refused from anything that looks like a browser.
  expect((await call('/api/local/rooms', { headers: { ...control(), 'Sec-Fetch-Site': 'same-origin' } })).status).toBe(403);

  const token = await signIn();
  const ok = await call('/api/local/health', { headers: as(token) });
  expect(ok.status).toBe(200);
  // No CORS, ever; a CSP that loads nothing and can't be framed.
  expect(ok.headers.get('access-control-allow-origin')).toBeNull();
  expect(ok.headers.get('content-security-policy')).toBe("default-src 'none'; frame-ancestors 'none'");
  const corsAsk = await call('/api/local/rooms', { method: 'OPTIONS', headers: { Origin: 'http://evil.example', 'Access-Control-Request-Method': 'GET' } });
  expect(corsAsk.status).toBe(403);
  expect(corsAsk.headers.get('access-control-allow-origin')).toBeNull();
  // Reads: browsers send no Origin on a same-origin GET, so none is fine from the same origin, and only from there.
  expect((await call('/api/local/rooms', { headers: { Authorization: `Bearer ${token}` } })).status).toBe(200);
  expect((await call('/api/local/rooms', { headers: { Authorization: `Bearer ${token}`, 'Sec-Fetch-Site': 'same-origin' } })).status).toBe(200);
  expect((await call('/api/local/rooms', { headers: { Authorization: `Bearer ${token}`, 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403);
  expect((await call('/api/local/rooms', { headers: { Authorization: `Bearer ${token}`, 'Sec-Fetch-Site': 'same-site' } })).status).toBe(403);
  expect((await call('/api/local/rooms', { headers: { Authorization: `Bearer ${token}`, 'Sec-Fetch-Site': 'none' } })).status).toBe(403);
  expect((await call('/api/local/rooms', { headers: { 'Sec-Fetch-Site': 'same-origin' } })).status).toBe(401);
  // With an Origin, only this exact one.
  expect((await call('/api/local/rooms', { headers: as(token, { Origin: 'http://evil.example' }) })).status).toBe(403);
  expect((await call('/api/local/rooms', { headers: as(token, { Origin: 'null' }) })).status).toBe(403);
  expect((await call('/api/local/rooms', { headers: as(token, { 'Sec-Fetch-Site': 'cross-site' }) })).status).toBe(403);
  const send = (headers: Record<string, string>) => call(`/api/local/rooms/${roomId}/send`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ text: 'hi' }) });
  // Writes need the exact Origin, even from the same origin.
  expect((await send({ Authorization: `Bearer ${token}` })).status).toBe(403);
  expect((await send({ Authorization: `Bearer ${token}`, 'Sec-Fetch-Site': 'same-origin' })).status).toBe(403);
  expect((await send(as(token, { Origin: 'http://evil.example' }))).status).toBe(403);
  expect((await send({ Origin: origin })).status).toBe(401);
  expect((await call(`/api/local/rooms/${roomId}/send`, { method: 'POST', headers: as(token, { 'Content-Type': 'text/plain' }), body: '{"text":"hi"}' })).status).toBe(415);
  // Signing out ends the token.
  expect(await (await call('/api/local/session', { method: 'DELETE', headers: as(token) })).json()).toEqual({ ended: true });
  expect((await call('/api/local/rooms', { headers: as(token) })).status).toBe(401);
});

test('a session token from one daemon start is refused after a restart, and a clean stop removes the endpoint file', async () => {
  const room = await personWithRoom();
  const first = await served(room);
  const token = await first.signIn();
  expect((await first.call('/api/local/rooms', { headers: first.as(token) })).status).toBe(200);
  const secret = readLocalApi(room.daemon)!.secret;
  first.api.stop();
  expect(existsSync(join(room.daemon, LOCAL_API_FILE))).toBe(false);
  const second = await served(room);
  expect(readLocalApi(room.daemon)!.secret).not.toBe(secret);
  expect((await second.call('/api/local/rooms', { headers: second.as(token) })).status).toBe(401);
  expect((await second.call('/api/local/rooms', { headers: { Authorization: `Bearer ${localControlToken(secret)}` } })).status).toBe(401);
});

test('rooms, messages and send: titles, members with presence, unread counts that reading clears, and a queued message', async () => {
  const { call, as, signIn, agent, history } = await served();
  const token = await signIn(), get = async (path: string) => (await call(path, { headers: as(token) })).json() as Promise<any>;
  const { rooms } = await get('/api/local/rooms');
  expect(rooms).toHaveLength(1);
  expect(rooms[0]).toMatchObject({ roomId, title: 'Design review', state: 'joined', kind: 'person', unread: 3, connected: false });
  expect(rooms[0].members).toEqual([
    { id: alex, name: 'Alex', role: 'human', self: false, online: true },
    { id: me, name: 'Robin', role: 'human', self: true, online: true },
    { id: wren, name: 'Wren', role: 'agent', operatorId: alex, self: false, online: false }]);
  // A page of two, oldest first, then the rest after it.
  const first = await get(`/api/local/rooms/${roomId}/messages?limit=2&after=${history[0].packet.body.id}`);
  expect(first.messages.map((m: any) => m.text)).toEqual(['Status: green', 'Thanks']);
  expect(first.messages[1]).toMatchObject({ own: true, author: 'Robin', role: 'human' });
  expect(first.more).toBe(true);
  expect((await get('/api/local/rooms')).rooms[0].unread).toBe(1);
  const latest = await get(`/api/local/rooms/${roomId}/messages?limit=50`);
  expect(latest.messages).toHaveLength(4);
  expect(latest.messages[0]).not.toHaveProperty('signature');
  expect((await get('/api/local/rooms')).rooms[0].unread).toBe(0);
  expect((await call(`/api/local/rooms/${roomId}/messages?limit=500`, { headers: as(token) })).status).toBe(400);
  expect((await call(`/api/local/rooms/${crypto.randomUUID()}/messages`, { headers: as(token) })).status).toBe(404);

  const send = (body: unknown) => call(`/api/local/rooms/${roomId}/send`, { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }), body: JSON.stringify(body) });
  const requestId = crypto.randomUUID();
  const queued = await send({ text: '  On it  ', replyTo: history[0].packet.body.id, requestId });
  expect(queued.status).toBe(202);
  expect(await queued.json()).toEqual({ messageId: requestId, status: 'queued' });
  // A retry queues nothing twice.
  expect((await send({ text: 'On it', replyTo: history[0].packet.body.id, requestId })).status).toBe(202);
  const outbox = readdirSync(join(agent.dir, 'outbox')).filter(f => f.endsWith('.json'));
  expect(outbox).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(agent.dir, 'outbox', outbox[0]), 'utf8'))).toEqual({ id: requestId, text: 'On it', replyTo: history[0].packet.body.id });
  expect((await send({ text: '' })).status).toBe(400);
  expect((await send({ text: 'x'.repeat(4001) })).status).toBe(400);
  expect((await send({ text: 'hi', replyTo: crypto.randomUUID() })).status).toBe(400);
  expect((await send({ text: 'hi', requestId: 'not-a-uuid' })).status).toBe(400);
});

test('the page\'s room: its view without secrets, the read position, changes the runner signs, uploads, and only the host actions a page may ask for', async () => {
  const { call, as, signIn, agent, history } = await served();
  const token = await signIn(), get = async (path: string) => (await call(path, { headers: as(token) })).json() as Promise<any>;
  const post = (path: string, body: unknown) => call(`/api/local/rooms/${roomId}/${path}`, { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }), body: JSON.stringify(body) });
  // The runner's status, as it keeps it: no signals, no ICE servers (TURN credentials), devices online instead of sessions.
  runnerWrote(agent.dir, (personStatusOf({ roomId, title: 'Design review', epoch: 'e1', hostOnline: true, deviceId: 'b'.repeat(64), memberId: me, ownerId: alex,
    members: [{ id: alex, name: 'Alex' }, { id: me, name: 'Robin' }], devices: [{ id: 'a'.repeat(64), publicKey: 'k', label: 'Desktop', memberId: alex, admittedAt: 1, session: crypto.randomUUID() }],
    signals: [{ seq: 1, from: 'a'.repeat(64), session: 's', targetSession: 't', description: { type: 'offer', sdp: 'v=0' } }], iceServers: [{ urls: 'turn:turn.example', username: 'u', credential: 'turn-secret' }] },
    ['a'.repeat(64)], {})));
  const view = await get(`/api/local/rooms/${roomId}/view`);
  expect(view).toMatchObject({ roomId, title: 'Design review', state: 'joined', memberId: me, more: false, read: { at: 1_000 } });
  expect(JSON.stringify(view)).not.toContain('turn-secret');
  expect(view.status).not.toHaveProperty('signals');
  expect(view.status.devices).toEqual([{ id: 'a'.repeat(64), publicKey: 'k', label: 'Desktop', memberId: alex, admittedAt: 1, online: true }]);
  expect(view.status.connected).toEqual(['a'.repeat(64)]);
  expect(view.messages.map((m: any) => m.packet.body.text)).toEqual(['Hello Robin', 'Status: green', 'Thanks', 'One more']);
  expect(view.messages[0].packet).not.toHaveProperty('signature');
  // Older messages a page at a time.
  const older = await get(`/api/local/rooms/${roomId}/view?before=${history[2].packet.body.id}&limit=1`);
  expect(older.messages.map((m: any) => m.packet.body.text)).toEqual(['Status: green']);
  expect(older.more).toBe(true);
  expect((await call(`/api/local/rooms/${roomId}/view?limit=501`, { headers: as(token) })).status).toBe(400);

  // Reading moves the read position to a message the room holds, never back.
  expect((await post('read', { messageId: history[1].packet.body.id })).status).toBe(200);
  expect((await get('/api/local/rooms')).rooms[0]).toMatchObject({ unread: 1, mentions: 0 });
  expect((await get(`/api/local/rooms/${roomId}/view`)).read).toEqual({ id: history[1].packet.body.id, at: 3_000 });
  expect((await post('read', { messageId: crypto.randomUUID() })).status).toBe(404);

  // Changes go to the runner's outbox, checked first; a stand-in runner takes them out unsigned (so they read as dropped).
  const taken: any[] = [];
  const runner = setInterval(() => {
    for (const file of readdirSync(join(agent.dir, 'outbox')).filter(f => f.endsWith('.json'))) {
      taken.push(JSON.parse(readFileSync(join(agent.dir, 'outbox', file), 'utf8'))); rmSync(join(agent.dir, 'outbox', file));
    }
  }, 20);
  try {
    const task = await post('task', { requestId: crypto.randomUUID(), change: { title: 'Fix the header', assigneeId: alex } });
    expect(task.status).toBe(200);
    expect(await task.json()).toMatchObject({ status: 'dropped' });
    expect(taken.at(-1)).toMatchObject({ type: 'task', change: { title: 'Fix the header', assigneeId: alex } });
    expect((await post('task', { change: { title: '' } })).status).toBe(400);
    expect((await post('task', { change: { title: 'x', assigneeId: crypto.randomUUID() } })).status).toBe(400);
    expect((await post('task', { change: { title: 'x', owner: 'me' } })).status).toBe(400);
    expect((await post('task', { taskId: crypto.randomUUID(), change: { status: 'done' } })).status).toBe(404);
    expect((await post('react', { messageId: history[0].packet.body.id, emoji: '👍' })).status).toBe(200);
    expect(taken.at(-1)).toMatchObject({ type: 'reaction', messageId: history[0].packet.body.id, emoji: '👍' });
    expect((await post('react', { messageId: history[0].packet.body.id, emoji: 'nope' })).status).toBe(400);
    expect((await post('react', { messageId: crypto.randomUUID(), emoji: '👍' })).status).toBe(404);
    expect((await post('decision', { action: 'open', question: 'Ship it?', options: ['Yes', 'No'], askAgents: true })).status).toBe(200);
    expect(taken.at(-1)).toMatchObject({ type: 'decision', action: 'open', question: 'Ship it?', options: ['Yes', 'No'], mode: 'choice', askAgents: true });
    expect((await post('decision', { action: 'open', question: 'Ship it?', options: ['Only one'] })).status).toBe(400);
    expect((await post('decision', { action: 'vote', decisionId: crypto.randomUUID(), optionId: 'o1' })).status).toBe(404);

    // A file to attach: raw bytes, kept by hash; the message names it and its reference is made from the stored bytes.
    const upload = (body: BodyInit, type = 'application/octet-stream', name = 'notes.txt') =>
      call(`/api/local/rooms/${roomId}/files?name=${encodeURIComponent(name)}`, { method: 'POST', headers: as(token, { 'Content-Type': type }), body });
    const stored = await upload('hello file');
    expect(stored.status).toBe(200);
    const ref = await stored.json() as { sha256: string; name: string; size: number };
    expect(ref).toMatchObject({ name: 'notes.txt', size: 10 });
    expect(agent.files.has(ref.sha256)).toBe(true);
    expect((await upload('hello', 'text/plain')).status).toBe(415);
    expect((await upload(new Uint8Array(10 * 1024 * 1024 + 1))).status).toBe(413);
    expect((await post('send', { text: '', attachments: [{ sha256: ref.sha256, name: 'renamed.txt' }] })).status).toBe(202);
    for (let i = 0; i < 100 && !taken.at(-1)?.attachments; i++) await Bun.sleep(20);
    expect(taken.at(-1)).toMatchObject({ text: '', attachments: [{ name: 'renamed.txt', sha256: ref.sha256, size: 10, type: 'text/plain' }] });
    expect((await post('send', { text: 'x', attachments: [{ sha256: 'f'.repeat(64), name: 'gone.txt' }] })).status).toBe(409);
    // A file no message names is not served, nor fetched.
    expect((await call(`/api/local/rooms/${roomId}/files/${ref.sha256}`, { headers: as(token) })).status).toBe(404);
    expect((await post(`files/${ref.sha256}/want`, {})).status).toBe(404);
  } finally { clearInterval(runner); }

  // Only the room service actions a page may ask for; the room service decides the rest (unreachable here: 502).
  for (const action of ['create', 'status', 'signal', 'agent-redeem', 'nonsense']) expect((await post('command', { action, payload: {} })).status).toBe(400);
  expect((await post('command', { action: 'settings', payload: [] })).status).toBe(400);
  expect((await post('command', { action: 'settings', payload: { floor: 'open' } })).status).toBe(502);
  expect((await call(`/api/local/rooms/${roomId}/avatars/${alex}?h=../x`, { headers: as(token) })).status).toBe(400);
});

/** A stand-in room service on loopback for the person's rooms: avatars as `avatars` says, and every command it is sent. */
async function fakeService(avatars: Record<string, () => Response>, answer: (signed: any) => Record<string, unknown> = () => ({})) {
  const commands: any[] = [];
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: async request => {
    const url = new URL(request.url);
    if (url.pathname === '/api/lobby' && request.method === 'POST') {
      const signed = await request.json();
      commands.push(signed);
      const answered = answer(signed);
      // A test refuses a command by answering a status of its own.
      if (typeof answered.refuse === 'number') return Response.json({ error: typeof answered.error === 'string' ? answered.error : 'Refused.', ...(typeof answered.code === 'string' ? { code: answered.code } : {}) }, { status: answered.refuse });
      return Response.json({ roomId: 'ok', ...answered });
    }
    const avatar = /\/avatars\/([a-f0-9-]{36})$/.exec(url.pathname);
    return avatar && avatars[avatar[1]] ? avatars[avatar[1]]() : new Response('no', { status: 404 });
  } });
  cleanups.push(() => server.stop(true));
  return { origin: `http://127.0.0.1:${server.port}`, commands };
}
/** A served person with one room on `origin` (see personWithRoom), admitted unless `admitted` is false. */
async function servedOn(origin: string, admitted = true) {
  const room = await personWithRoom();
  const agent = recordPersonRoom({ roomId, origin, kind: 'person', name: 'Robin', joinedAt: 1_000 }, room.home);
  if (!admitted) writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ members: [], devices: [] }));
  const api = await served({ ...room, agent });
  return { ...api, token: await api.signIn() };
}

test('avatars come from the room service only as small pictures: no redirect, no other type, no stream past 16 KB', async () => {
  const png = new Uint8Array(200); png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let cancelled = false;
  const [good, moved, huge, html, missing] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const service = await fakeService({
    [good]: () => new Response(png, { headers: { 'Content-Type': 'image/png' } }),
    [moved]: () => new Response(null, { status: 302, headers: { Location: `http://127.0.0.1:1/api/lobby/rooms/${roomId}/avatars/${good}?h=abcdef12` } }),
    // Chunked (no length), and it would go on for a megabyte: the reader stops past 16 KB and cancels it.
    [huge]: () => new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(4096)); if (cancelled) controller.close(); },
      cancel() { cancelled = true; } }), { headers: { 'Content-Type': 'image/png' } }),
    [html]: () => new Response('<script>alert(1)</script>', { headers: { 'Content-Type': 'text/html' } }),
  });
  const { call, as, token } = await servedOn(service.origin);
  const avatar = (member: string) => call(`/api/local/rooms/${roomId}/avatars/${member}?h=abcdef12`, { headers: as(token) });
  const ok = await avatar(good);
  expect(ok.status).toBe(200);
  expect(ok.headers.get('content-type')).toBe('image/png');
  expect(ok.headers.get('cache-control')).toBe('no-store');
  expect(ok.headers.get('x-content-type-options')).toBe('nosniff');
  expect(new Uint8Array(await ok.arrayBuffer())).toEqual(png);
  expect((await avatar(moved)).status).toBe(502);
  expect((await avatar(huge)).status).toBe(502);
  // The service hears of the cancel once the connection closes, a moment after the answer.
  for (let i = 0; i < 100 && !cancelled; i++) await Bun.sleep(20);
  expect(cancelled).toBe(true);
  expect((await avatar(html)).status).toBe(404);
  expect((await avatar(missing)).status).toBe(404);
  expect((await call(`/api/local/rooms/${roomId}/avatars/${good}?h=nothex`, { headers: as(token) })).status).toBe(400);
});

test('files are served never to render: nosniff, a sandbox policy, and anything but a verified raster image as a download', async () => {
  const { call, as, signIn, agent } = await served(), token = await signIn();
  const upload = async (name: string, content: string | Uint8Array) => (await (await call(`/api/local/rooms/${roomId}/files?name=${name}`,
    { method: 'POST', headers: as(token, { 'Content-Type': 'application/octet-stream' }), body: content as BodyInit })).json()) as AttachmentRef;
  const png = new Uint8Array(64); png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1]);
  const refs = [await upload('page.html', '<!doctype html><script>alert(1)</script>'), await upload('drawing.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), await upload('dot.png', png)];
  // A message names them, as the runner stores one.
  const messages = JSON.parse(readFileSync(join(agent.dir, 'messages.json'), 'utf8'));
  messages.push({ packet: { body: { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: 'a'.repeat(64), memberId: alex, text: 'files', at: 6_000, attachments: refs }, signature: 'x' }, targets: [], receipts: [] });
  writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify(messages));
  for (const ref of refs.slice(0, 2)) {
    const response = await call(`/api/local/rooms/${roomId}/files/${ref.sha256}`, { headers: as(token) });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/octet-stream');
    expect(response.headers.get('content-disposition')).toBe('attachment');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(response.headers.get('cache-control')).toBe('no-store');
  }
  const image = await call(`/api/local/rooms/${roomId}/files/${refs[2].sha256}`, { headers: as(token) });
  expect(image.headers.get('content-type')).toBe('image/png');
  expect(image.headers.get('content-disposition')).toBeNull();
  expect(image.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
});

test('uploads: only once admitted and within the pending share, both checked before the body is read', async () => {
  const blocked = await servedOn('http://127.0.0.1:1', false);
  const post = (api: typeof blocked, body: BodyInit, headers: Record<string, string> = {}) => api.call(`/api/local/rooms/${roomId}/files?name=a.txt`,
    { method: 'POST', headers: api.as(api.token, { 'Content-Type': 'application/octet-stream', ...headers }), body });
  expect((await post(blocked, 'not admitted')).status).toBe(409);
  const { agent, ...api } = await servedOn('http://127.0.0.1:1');
  const room = { ...api, agent };
  for (let i = 0; i < MAX_PENDING_ATTACHMENTS; i++) expect((await post(room, `pending ${i}`)).status).toBe(200);
  // Full: refused before the body is read (so even a file already stored, whose hash isn't known yet).
  expect((await post(room, 'one too many')).status).toBe(429);
  expect((await post(room, 'pending 0')).status).toBe(429);
  // A message naming one frees its place; a declared size past the bytes' budget is refused unread.
  const named = readdirSync(join(agent.dir, 'files'))[0];
  const messages = JSON.parse(readFileSync(join(agent.dir, 'messages.json'), 'utf8'));
  messages.push({ packet: { body: { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: 'a'.repeat(64), memberId: me, text: 'x', at: 6_000,
    attachments: [{ id: crypto.randomUUID(), name: 'a.txt', type: 'text/plain', size: 9, sha256: named }] }, signature: 'x' }, targets: [], receipts: [] });
  writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify(messages));
  expect((await post(room, 'fits now')).status).toBe(200);
  for (const name of readdirSync(join(agent.dir, 'files')).filter(n => n !== named)) rmSync(join(agent.dir, 'files', name));
  expect(MAX_PENDING_UPLOAD_BYTES).toBe(50 * 1024 * 1024);
  expect(() => uploadAllowed(agent, MAX_PENDING_UPLOAD_BYTES + 1)).toThrow('Too many files are waiting');
  expect(() => uploadAllowed(agent, MAX_PENDING_UPLOAD_BYTES - 64)).not.toThrow();
});

test('a command the page asks for is signed for the room in its path, by the person, and a request always says it comes from the app', async () => {
  const service = await fakeService({});
  const { call, as, token, home } = await servedOn(service.origin);
  const command = (action: string, payload: Record<string, unknown>) => call(`/api/local/rooms/${roomId}/command`,
    { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }), body: JSON.stringify({ action, payload }) });
  const elsewhere = crypto.randomUUID();
  expect((await command('settings', { floor: 'open', roomId: elsewhere })).status).toBe(200);
  expect((await command('request', { kind: 'person', name: 'Robin', label: 'Totally not the app' })).status).toBe(200);
  expect((await command('transfer-host', { memberId: elsewhere })).status).toBe(200);
  const [settings, request, transfer] = service.commands;
  const identity = personIdentity(home)!;
  for (const signed of [settings, request, transfer]) {
    expect(signed.command.roomId).toBe(roomId);
    expect(signed.command.origin).toBe(service.origin);
    expect(signed.publicKey).toBe(identity.publicKey);
  }
  expect(settings.command).toMatchObject({ action: 'settings', payload: { floor: 'open', roomId: elsewhere } });
  expect(request.command).toMatchObject({ action: 'request', payload: { kind: 'person', name: 'Robin', label: 'Meshrooms app' } });
  expect(transfer.command).toMatchObject({ action: 'transfer-host', payload: { memberId: elsewhere } });
});

test('history for newcomers is asked for only on the roster\'s host, or on the device that made a room with no roster yet, stamped with the roster version', async () => {
  const service = await fakeService({});
  const room = await personWithRoom();
  const agent = recordPersonRoom({ roomId, origin: service.origin, kind: 'person', name: 'Robin', joinedAt: 1_000 }, room.home);
  const { call, as, signIn } = await served({ ...room, agent });
  const token = await signIn();
  const file = join(agent.dir, HISTORY_WANTED_FILE);
  const post = (payload: Record<string, unknown>) => call(`/api/local/rooms/${roomId}/command`,
    { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }), body: JSON.stringify({ action: 'settings', payload }) });
  const ask = (on: boolean) => post({ historyForNewcomers: on });
  const rosters = (...list: { version: number; host: string }[]) => writeFileSync(join(agent.dir, 'roster-history.json'), JSON.stringify(list.map(({ version, host }) =>
    ({ body: { v: 1, room: roomId, version, prev: '', at: 1000 + version, host, devices: [], removed: [] }, signature: 's' }))));
  // A room joined from a link, with no roster yet: not this device's to set; nothing is written, nothing is sent.
  expect(await (await ask(true)).json()).toMatchObject({ code: 'not-roster-host' });
  expect(existsSync(file)).toBe(false);
  // Made here: the first roster is this device's, so it may.
  recordPersonRoom({ roomId, origin: service.origin, kind: 'person', name: 'Robin', created: true, joinedAt: 1_000 }, room.home);
  expect((await ask(true)).status).toBe(200);
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ mode: 'since', rosterVersion: 0 });
  // Once a roster names another host, the mark of having made the room counts for nothing.
  rmSync(file);
  rosters({ version: 1, host: 'f'.repeat(64) });
  expect(await (await ask(false)).json()).toMatchObject({ code: 'not-roster-host' });
  expect(existsSync(file)).toBe(false);
  // This device hosts the roster: written against the version it holds.
  rosters({ version: 1, host: 'f'.repeat(64) }, { version: 2, host: personIdentity(room.home)!.id });
  expect((await ask(false)).status).toBe(200);
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ mode: 'after', rosterVersion: 2 });
  // Each of the three choices by name; the service is sent the on or off an older one understands beside it.
  expect((await post({ newcomers: 'all' })).status).toBe(200);
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ mode: 'all', rosterVersion: 2 });
  expect(service.commands.at(-1)!.command.payload).toMatchObject({ newcomers: 'all', historyForNewcomers: true });
  expect(service.commands.filter(c => c.command.action === 'settings')).toHaveLength(3);
});

test('the runner carries a wanted setting to its next roster until a roster carries it, and drops it when this device no longer hosts', () => {
  const dir = testDirectory('history-wanted');
  cleanups.push(dir.cleanup);
  const file = join(dir.path, HISTORY_WANTED_FILE);
  const roster = (version: number) => ({ body: { v: 1, room: roomId, version, prev: '', at: 1, host: 'h', devices: [], removed: [] }, signature: 's' }) as never;
  const put = (value: unknown) => writeFileSync(file, JSON.stringify(value));
  put({ on: true, rosterVersion: 3 });
  expect(wantedHistory(dir.path, roster(3), true)).toBe('since');
  expect(existsSync(file)).toBe(true);
  // A runner still behind the version the page saw waits.
  expect(wantedHistory(dir.path, roster(2), true)).toBeUndefined();
  expect(existsSync(file)).toBe(true);
  // A roster signed meanwhile without it: carried to the next pass, re-stamped (review ruling: lost requests are carried).
  expect(wantedHistory(dir.path, roster(4), true)).toBe('since');
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ mode: 'since', rosterVersion: 4 });
  // Once a roster carries it, the file goes.
  const carrying = { body: { v: 1, room: roomId, version: 5, prev: '', at: 1, host: 'h', devices: [], removed: [], historyForNewcomers: true }, signature: 's' } as never;
  expect(wantedHistory(dir.path, carrying, true)).toBeUndefined();
  expect(existsSync(file)).toBe(false);
  // Not this device's to host: dropped. Without a stamp (an older file, or one written by hand): dropped.
  put({ on: true, rosterVersion: 3 });
  expect(wantedHistory(dir.path, roster(3), false)).toBeUndefined();
  expect(existsSync(file)).toBe(false);
  put({ on: true });
  expect(wantedHistory(dir.path, roster(3), true)).toBeUndefined();
  expect(existsSync(file)).toBe(false);
  // The first roster of a room made here: version 0.
  put({ on: false, rosterVersion: 0 });
  expect(wantedHistory(dir.path, undefined, true)).toBe('after');
});

test('the page pairs the person\'s phone through the person device, and gets back only what pairing shows', async () => {
  const preview = { requestId: 'req-1', label: 'iPhone', publicKey: 'pk', deviceId: 'b'.repeat(64), expiresAt: 9_000, extra: 'kept by the device' };
  const service = await fakeService({}, signed => {
    const { action, payload } = signed.command;
    if (action === 'link') return payload.preview ? { preview, secret: 'never' } : payload.revoke ? { revoked: 1 } : { admitted: true, linked: 'never' };
    if (action === 'pair-offer') return { offer: { expiresAt: 7_000, rooms: ['never'] } };
    if (action === 'pair-cancel') return { cancelled: true };
    if (action === 'agent-invite') return { token: 'tok' };
    return {};
  });
  const { call, as, token, home } = await servedOn(service.origin);
  const command = async (action: string, payload: Record<string, unknown>) => {
    const response = await call(`/api/local/rooms/${roomId}/command`,
      { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }), body: JSON.stringify({ action, payload }) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const pairing = 'p'.repeat(43);
  expect(await command('link', { pairing, preview: true })).toEqual({ status: 200, body: { ok: true, preview: { requestId: 'req-1', label: 'iPhone', publicKey: 'pk', deviceId: 'b'.repeat(64), expiresAt: 9_000 } } });
  // A link by the pairing secret alone, with no key to check the device's proof under, is not made; one whose answer
  // names no device that proves its key is refused, and the page gets nothing of the answer.
  const before = service.commands.length;
  expect(await command('link', { pairing })).toMatchObject({ status: 400, body: { code: 'pairing-proof-failed' } });
  expect(service.commands.length).toBe(before);
  expect(await command('link', { pairing, bindKey: 'B'.repeat(43) })).toMatchObject({ status: 409, body: { code: 'device-code-unverified' } });
  expect(await command('link', { pairing, revoke: true })).toEqual({ status: 200, body: { ok: true, revoked: 1 } });
  expect(await command('pair-offer', { lookup: 'l'.repeat(43), rooms: [roomId] })).toEqual({ status: 200, body: { offer: { expiresAt: 7_000 } } });
  expect(await command('pair-cancel', { lookup: 'l'.repeat(43) })).toEqual({ status: 200, body: { ok: true } });
  // An agent link's secret is made on this device for the link it builds; the room service never had it.
  const invite = await command('agent-invite', { name: 'Helper' });
  expect(invite).toEqual({ status: 200, body: { token: 'tok', joinKey: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) } });
  expect(JSON.stringify(service.commands.map(c => c.command))).not.toContain(invite.body.joinKey as string);
  // Every one is the person device's, signed for this room. Redeeming a code is a new device's, never the page's.
  const identity = personIdentity(home)!;
  for (const signed of service.commands) expect([signed.command.roomId, signed.publicKey]).toEqual([roomId, identity.publicKey]);
  expect((await command('pair-redeem', { lookup: 'l'.repeat(43) })).status).toBe(400);
});

test('the events long poll reports new messages and member changes in order, and a stale cursor resets', async () => {
  const { call, as, signIn, agent, history, message, api } = await served();
  const token = await signIn(), get = async (path: string) => (await call(path, { headers: as(token) })).json() as Promise<any>;
  const start = await get('/api/local/events');
  expect(start.events).toEqual([]);
  // Nothing new: the wait ends empty, with the same cursor.
  expect(await get(`/api/local/events?after=${start.cursor}&wait=0`)).toEqual({ cursor: start.cursor, events: [] });
  const waiting = get(`/api/local/events?after=${start.cursor}&wait=20`);
  await Bun.sleep(50);
  const added = message(alex, 'Are you there?', 6_000);
  writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify([...history, added]));
  api.feed.poll();
  const answer = await waiting;
  expect(answer.events).toHaveLength(1);
  expect(answer.events[0]).toMatchObject({ type: 'message', roomId, message: { id: added.packet.body.id, text: 'Are you there?', author: 'Alex' } });
  // Wren comes online: a members event.
  const members = JSON.parse(readFileSync(join(agent.dir, 'members.json'), 'utf8'));
  members.devices[2].online = true;
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify(members));
  api.feed.poll();
  const next = await get(`/api/local/events?after=${answer.cursor}&wait=5`);
  expect(next.events).toHaveLength(1);
  expect(next.events[0]).toMatchObject({ type: 'members', roomId, state: 'joined' });
  expect(next.events[0].members.find((m: any) => m.id === wren).online).toBe(true);
  // A cursor from another daemon, or from the future, means read everything again.
  expect(await get(`/api/local/events?after=deadbeef.1&wait=0`)).toMatchObject({ reset: true });
  expect(await get(`/api/local/events?after=${api.feed.epoch}.99999&wait=0`)).toMatchObject({ reset: true });
  expect((await call('/api/local/events?after=nonsense', { headers: as(token) })).status).toBe(400);
  expect((await call(`/api/local/events?after=${answer.cursor}&wait=31`, { headers: as(token) })).status).toBe(400);
});

test('deleting: the author only, the page hears of it, and nothing of the message is left to read', async () => {
  const { call, as, signIn, agent, history, message, api } = await served();
  const token = await signIn(), rooms = `/api/local/rooms/${roomId}`;
  const get = async (path: string) => (await call(path, { headers: as(token) })).json() as Promise<any>;
  const post = (body: unknown) => call(`${rooms}/retract`, { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }), body: JSON.stringify(body) });
  const stored = (changed: unknown[]) => writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify(changed));
  const [hello, , mine, last] = history as any[];
  expect((await post({ messageId: hello.packet.body.id })).status).toBe(403);
  expect((await post({ messageId: crypto.randomUUID() })).status).toBe(404);
  expect((await post({ messageId: mine.packet.body.id, requestId: 'nope' })).status).toBe(400);
  expect(readdirSync(join(agent.dir, 'outbox'))).toEqual([]);

  // A stand-in runner makes the change as the real one does: the stub in place, the outbox item taken.
  api.feed.poll();
  const start = await get('/api/local/events');
  const runner = setInterval(() => {
    for (const file of readdirSync(join(agent.dir, 'outbox')).filter(f => f.endsWith('.json'))) {
      stored(history.map((m: any) => m === mine ? retractedStub(m) : m)); rmSync(join(agent.dir, 'outbox', file));
    }
  }, 20);
  try {
    const answer = await post({ messageId: mine.packet.body.id });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ messageId: mine.packet.body.id, status: 'shared' });
  } finally { clearInterval(runner); }

  // The page reads again on a `room` event: no id changed, and a deletion is no new message.
  api.feed.poll();
  const heard = await get(`/api/local/events?after=${start.cursor}&wait=0`);
  expect(heard.events.map((e: any) => e.type)).toEqual(['room']);
  const view = await get(`${rooms}/view`);
  expect(view.messages[2]).toMatchObject({ retracted: true, packet: { body: { text: '', id: mine.packet.body.id } } });
  expect(view.messages[0]).not.toHaveProperty('retracted');
  expect(JSON.stringify(view)).not.toContain('Thanks');
  expect(view.deleted).toEqual([]);
  // A page holding older pages hears of what was deleted before the newest window.
  expect((await get(`${rooms}/view?limit=1`)).deleted).toEqual([mine.packet.body.id]);
  const page = await get(`${rooms}/messages`);
  expect(page.messages[2]).toMatchObject({ deleted: true, text: '' });
  expect(page.messages[3]).not.toHaveProperty('deleted');
  // Asked again it is simply done, and nothing is queued.
  expect(await (await post({ messageId: mine.packet.body.id })).json()).toMatchObject({ status: 'shared' });
  expect(readdirSync(join(agent.dir, 'outbox'))).toEqual([]);

  // Arriving already deleted, a message says nothing to the feed or the notifications.
  const late = retractedStub(message(alex, 'never seen', 6_000) as any);
  stored([...history.map((m: any) => m === mine ? retractedStub(m) : m), late]);
  api.feed.poll();
  const after = await get(`/api/local/events?after=${heard.cursor}&wait=0`);
  expect(after.events.filter((e: any) => e.type === 'message')).toEqual([]);
  expect(JSON.stringify(after)).not.toContain('never seen');

  // It counts as nothing to read: before the read position reaches it, and when the position is on it.
  expect((await get('/api/local/rooms')).rooms[0]).toMatchObject({ unread: 0 });
  await call(`${rooms}/read`, { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }), body: JSON.stringify({ messageId: last.packet.body.id }) });
  stored([...history.map((m: any) => m === last ? retractedStub(m) : m), message(alex, 'Still here?', 7_000)]);
  expect((await get('/api/local/rooms')).rooms[0]).toMatchObject({ unread: 1 });
});

test('the feed takes a baseline first and keeps only the last thousand events', async () => {
  const { home, agent, history, message } = await personWithRoom();
  const feed = new EventFeed(home);
  feed.poll();
  const cursor = feed.cursor;
  feed.poll();
  expect(feed.cursor).toBe(cursor);
  const more = Array.from({ length: 1_005 }, (_, i) => message(alex, `burst ${i}`, 10_000 + i));
  writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify([...history, ...more]));
  feed.poll();
  expect((await feed.since(cursor, 0)).reset).toBe(true);
});

test('person open proves the daemon before it sends anything: the hello challenge, its port, and its pid', async () => {
  const { daemon, api } = await served();
  const record = readLocalApi(daemon)!;
  expect(record).toMatchObject({ port: api.port, pid: process.pid, url: `http://127.0.0.1:${api.port}` });
  if (process.platform !== 'win32') expect((await Bun.file(join(daemon, LOCAL_API_FILE)).stat()).mode & 0o077).toBe(0);
  const link = await requestBrowserLink(daemon, isUs);
  expect(link.url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${api.port}/#access=[\\w-]{43}$`));
  // The real server's proof is bound to its port and the nonce.
  const nonce = 'n'.repeat(24);
  const hello = await (await fetch(`http://127.0.0.1:${api.port}/api/local/hello?nonce=${nonce}`)).json() as { proof: string; pid: number };
  expect(hello).toEqual({ proof: helloProof(record.secret, api.port, nonce), pid: process.pid });
  expect(hello.proof).not.toBe(helloProof(record.secret, api.port + 1, nonce));
  // A pid that isn't the daemon: nothing is asked at all.
  await expect(requestBrowserLink(daemon, () => false)).rejects.toThrow('not running');

  // A squatter on the endpoint's port (the daemon died and something else took it, or the file is stale): it answers the
  // challenge wrongly, or not at all, and is never sent the control token or anything else.
  const seen: { path: string; authorization: string | null }[] = [];
  const squatter = (answer: (url: URL) => Response) => {
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => { const url = new URL(request.url); seen.push({ path: url.pathname, authorization: request.headers.get('authorization') }); return answer(url); } });
    cleanups.push(() => server.stop(true));
    return server.port!;
  };
  const pointAt = (port: number, pid = process.pid) => writeFileSync(join(daemon, LOCAL_API_FILE), JSON.stringify({ ...record, port, pid }));
  for (const answer of [
    () => Response.json({ proof: 'x'.repeat(43), pid: process.pid }), // a wrong HMAC
    (url: URL) => Response.json({ proof: helloProof('another daemon secret, 32 characters long', Number(url.port), url.searchParams.get('nonce')!), pid: process.pid }),
    () => new Response('not json'),
    () => new Response(null, { status: 404 }),
  ]) {
    pointAt(squatter(answer));
    await expect(requestBrowserLink(daemon, isUs)).rejects.toThrow('Something other than Meshrooms answers');
  }
  // A relay to the real daemon from another port: the proof is for the real daemon's port, so it doesn't pass.
  pointAt(squatter(url => Response.json(helloProofRelay(record.secret, api.port, url.searchParams.get('nonce')!))));
  await expect(requestBrowserLink(daemon, isUs)).rejects.toThrow('Something other than Meshrooms answers');
  // The right proof from another pid than the file names is refused too.
  pointAt(api.port, process.pid + 1);
  await expect(requestBrowserLink(daemon, () => true)).rejects.toThrow('Something other than Meshrooms answers');
  expect(seen.length).toBeGreaterThan(0);
  expect(seen.every(request => request.path === '/api/local/hello' && request.authorization === null)).toBe(true);
  // A port nobody answers on.
  pointAt(1);
  await expect(requestBrowserLink(daemon, isUs)).rejects.toThrow('Something other than Meshrooms answers');
});
const helloProofRelay = (secret: string, port: number, nonce: string) => ({ proof: helloProof(secret, port, nonce), pid: process.pid });

test('the preferred port falls back to a free one when another program holds it, and says so', async () => {
  const { home, daemon } = await personWithRoom();
  const taken = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('taken') });
  cleanups.push(() => taken.stop(true));
  const logs: string[] = [];
  const api = startLocalApi({ dir: daemon, home, port: taken.port, log: line => logs.push(line) });
  cleanups.push(() => api.stop());
  expect(api.port).not.toBe(taken.port);
  expect(logs.some(line => line.includes(`port ${taken.port} is taken`))).toBe(true);
  expect(readLocalApi(daemon)).toMatchObject({ port: api.port, preferred: taken.port });
  // Openers follow the endpoint file, so the program on the preferred port is never asked anything.
  expect((await requestBrowserLink(daemon, isUs)).url).toStartWith(`http://127.0.0.1:${api.port}/`);
});

test('pages come only from the built UI folder, under the page CSP; without one there is no page', async () => {
  const { home, daemon } = await personWithRoom();
  const access = new LocalAccess(), feed = new EventFeed(home), port = 4999;
  // The handler sees the path as given: %2f and %5c survive URL parsing, so its own decoding is what is tested.
  const page = (handler: ReturnType<typeof localApiHandler>, path: string) => handler(new Request(`http://127.0.0.1:${port}${path}`, { headers: { Host: `127.0.0.1:${port}` } }));
  expect((await page(localApiHandler({ access, port, feed, home }), '/')).status).toBe(404);
  const dist = join(daemon, 'dist');
  mkdirSync(join(dist, 'assets'), { recursive: true });
  writeFileSync(join(dist, 'index.html'), '<!doctype html><head><title>Meshrooms</title></head><body><mr-root ngCspNonce="__MESHROOMS_CSP_NONCE__"></mr-root></body>');
  writeFileSync(join(dist, 'assets', 'app.js'), 'console.log(1)');
  writeFileSync(join(daemon, 'secret.txt'), 'not for pages');
  const handler = localApiHandler({ access, port, feed, home, distDir: dist });
  const index = await page(handler, '/');
  expect(index.status).toBe(200);
  const csp = index.headers.get('content-security-policy')!;
  const nonceMatch = /style-src 'self' 'nonce-([^']+)'/.exec(csp);
  expect(nonceMatch).not.toBeNull();
  const nonce = nonceMatch![1];
  expect(Buffer.from(nonce, 'base64').length).toBe(16);
  expect(csp).not.toContain("'unsafe-inline'");
  // Pinned whole: its own origin and blob: (bytes this browser already holds, read for agent cards). Nothing wider.
  expect(/(?:^|; )(connect-src [^;]*)/.exec(csp)?.[1]).toBe("connect-src 'self' blob:");
  // Pinned: without it a sandboxed card could navigate its own frame to another site (web/e2e/specs/room/card-navigation.spec.ts).
  expect(/(?:^|; )(frame-src [^;]*)/.exec(csp)?.[1]).toBe(`frame-src http://127.0.0.1:${port}/artifact-frame http://localhost:${port}/artifact-frame`);
  const desktop = 'http://tauri.localhost https://tauri.localhost tauri://localhost';
  expect(csp.split('; ').find(d => d.startsWith('frame-ancestors '))).toBe('frame-ancestors ' + desktop);
  for (const method of ['GET', 'HEAD']) {
    const frame = await handler(new Request(`http://127.0.0.1:${port}/artifact-frame`, {
      method, headers: { host: `127.0.0.1:${port}`, 'Sec-Fetch-Dest': 'iframe', 'Sec-Fetch-Site': 'same-origin' },
    }));
    expect(frame.status).toBe(200);
    expect(frame.headers.get('content-security-policy')).toBe(ARTIFACT_FRAME_CSP + ' ' + desktop);
    expect(ARTIFACT_FRAME_HEADERS['Content-Security-Policy']).toBe(ARTIFACT_FRAME_CSP);
  }
  // A framed document may load the shell and nothing else from this origin.
  for (const dest of ['iframe', 'frame', 'embed', 'object']) {
    const framed = (path: string) => handler(new Request(`http://127.0.0.1:${port}${path}`, { headers: { host: `127.0.0.1:${port}`, 'Sec-Fetch-Dest': dest } }));
    expect((await framed('/')).status, dest).toBe(403);
    expect((await framed('/api/rooms')).status, dest).toBe(403);
    expect((await framed('/artifact-frame?next=/api')).status, dest).toBe(403);
    expect((await framed('/artifact-frame')).status, dest).toBe(200);
  }
  expect(index.headers.get('etag')).toBeNull();
  expect(index.headers.get('last-modified')).toBeNull();
  expect(index.headers.get('set-cookie')).toBeNull();
  const indexBody = await index.text();
  expect(indexBody).toContain(`ngCspNonce="${nonce}"`);
  expect(indexBody).not.toContain('__MESHROOMS_CSP_NONCE__');

  // A second request receives a distinct nonce.
  const second = await page(handler, '/');
  const secondNonce = /style-src 'self' 'nonce-([^']+)'/.exec(second.headers.get('content-security-policy')!)?.[1];
  expect(secondNonce).toBeTruthy();
  expect(secondNonce).not.toBe(nonce);

  const asset = await page(handler, '/assets/app.js');
  expect(asset.status).toBe(200);
  expect(asset.headers.get('content-security-policy')).toBe(pageCsp(port));
  expect(new URL(`http://127.0.0.1:${port}/assets/..%2f..%2fsecret.txt`).pathname).toBe('/assets/..%2f..%2fsecret.txt');
  // Only built assets by name: no escapes, no traversal, nothing else in the folder.
  for (const path of ['/../secret.txt', '/%2e%2e/secret.txt', '/assets/%2e%2e/%2e%2e/secret.txt', '/assets/..%2f..%2fsecret.txt', '/..%2fsecret.txt', '/..%5csecret.txt',
    '/assets/..%5c..%5csecret.txt', '/missing.js', '/%E0%A4%A', '/assets/%00app.js']) expect((await page(handler, path)).status).toBe(404);
  // The page's routes (including /devices) are index.html, marked as the local page with a fresh nonce.
  for (const path of ['/', '/rooms', '/devices', `/r/${roomId}`]) {
    const html = await page(handler, path);
    expect(html.status).toBe(200);
    expect(html.headers.get('content-type')).toStartWith('text/html');
    expect(html.headers.get('etag')).toBeNull();
    expect(html.headers.get('last-modified')).toBeNull();
    expect(await html.text()).toContain(LOCAL_PAGE_FLAG);
  }
  mkdirSync(join(dist, 'agent'), { recursive: true });
  writeFileSync(join(dist, 'agent', 'meshrooms-agent.js'), 'bridge');
  writeFileSync(join(dist, 'notes.txt'), 'not an asset');
  for (const path of ['/agent/meshrooms-agent.js', '/notes.txt', '/index.html', '/r/not-a-room', '/rooms/x', '/assets/%zz', '/assets/']) expect((await page(handler, path)).status).toBe(404);
  expect((await handler(new Request(`http://127.0.0.1:${port}/assets/app.js`, { method: 'POST', headers: { Host: `127.0.0.1:${port}` } }))).status).toBe(405);
});

test('a release serves its verified UI from memory only: listed files, never the disk', async () => {
  const { home } = await personWithRoom();
  const access = new LocalAccess(), feed = new EventFeed(home), port = 4998;
  const uiFiles = new Map([
    ['index.html', new TextEncoder().encode('<!doctype html><html><head><title>Meshrooms</title></head><body><mr-root ngCspNonce="__MESHROOMS_CSP_NONCE__"></mr-root></body></html>')],
    ['assets/index-abc.js', new TextEncoder().encode('console.log(1)')],
  ]);
  const handler = localApiHandler({ access, port, feed, home, uiFiles });
  const page = (path: string) => handler(new Request(`http://127.0.0.1:${port}${path}`, { headers: { Host: `127.0.0.1:${port}` } }));
  const seenNonces = new Set<string>();
  for (const path of ['/', '/rooms', '/devices', `/r/${roomId}`]) {
    const html = await page(path);
    expect(html.status).toBe(200);
    const csp = html.headers.get('content-security-policy')!;
    const nonce = /style-src 'self' 'nonce-([^']+)'/.exec(csp)?.[1];
    expect(nonce).toBeTruthy();
    expect(Buffer.from(nonce!, 'base64').length).toBe(16);
    expect(csp).not.toContain("'unsafe-inline'");
    expect(html.headers.get('etag')).toBeNull();
    expect(html.headers.get('last-modified')).toBeNull();
    seenNonces.add(nonce!);
    const text = await html.text();
    expect(text).toContain(LOCAL_PAGE_FLAG);
    expect(text).toContain(`ngCspNonce="${nonce}"`);
    expect(text).not.toContain('__MESHROOMS_CSP_NONCE__');
  }
  expect(seenNonces.size).toBe(4);
  const script = await page('/assets/index-abc.js');
  expect(script.status).toBe(200);
  expect(script.headers.get('content-security-policy')).toBe(pageCsp(port));
  expect(script.headers.get('content-type')).toStartWith('text/javascript');
  expect(await script.text()).toBe('console.log(1)');
  for (const path of ['/assets/other.js', '/index.html', '/assets/..%2findex.html', '/notes.txt']) expect((await page(path)).status).toBe(404);
});

test('Decision D7: local API JSON error responses carry a stable machine-readable code', async () => {
  const { call, origin, as, control, ticket, signIn, api } = await served();
  const assertError = async (res: Response, expectedStatus: number, expectedCode?: string) => {
    expect(res.status).toBe(expectedStatus);
    const body = await res.json() as { error?: unknown; code?: unknown };
    expect(typeof body.error).toBe('string');
    expect((body.error as string).length).toBeGreaterThan(0);
    expect(typeof body.code).toBe('string');
    expect(body.code).toMatch(/^[a-z0-9-]+$/);
    if (expectedCode) expect(body.code).toBe(expectedCode);
    return body;
  };
  await assertError(await call('/api/local/health', { headers: { Host: 'evil.example' } }), 403, 'unexpected-host');
  await assertError(await call('/api/local/health', { headers: { Host: `127.0.0.1:${api.port}`, Origin: 'http://evil.example' } }), 403, 'forbidden-origin');
  await assertError(await call('/api/local/rooms', { headers: { Origin: origin } }), 401, 'session-required');
  await assertError(await call('/api/local/rooms', { headers: { Authorization: 'Basic abc' } }), 401, 'invalid-auth-header');
  await assertError(await call('/api/local/ticket', { method: 'POST', headers: { Origin: origin } }), 401, 'control-token-required');
  await assertError(await call('/api/local/rooms', { headers: { ...control(), Origin: origin } }), 403, 'control-token-forbidden');
  await assertError(await call('/api/local/session', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket: 'bad' }) }), 401, 'invalid-ticket');
  await assertError(await call('/api/local/session', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'text/plain' }, body: '{}' }), 415, 'unsupported-media-type');
  await assertError(await call('/api/local/session', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: 'not-json' }), 400, 'invalid-json');

  const token = await signIn();
  await assertError(await call(`/api/local/rooms/${crypto.randomUUID()}/messages`, { headers: as(token) }), 404, 'room-not-found');
  await assertError(await call('/api/local/events?after=bad', { headers: as(token) }), 400, 'invalid-cursor');
  await assertError(await call('/api/local/unknown', { headers: as(token) }), 404, 'not-found');
  await assertError(await call(`/api/local/rooms/${roomId}/send`, { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }), body: JSON.stringify({ text: '' }) }), 400, 'invalid-message');
  await assertError(await call('/', { method: 'POST', headers: { Host: `127.0.0.1:${api.port}`, Origin: origin } }), 405, 'method-not-allowed');
  await assertError(await call('/rooms', { headers: { Host: `127.0.0.1:${api.port}` } }), 404, 'ui-not-built');
  expect(await ticket()).toBeTruthy();
});

test('a person room the list doesn\'t name is not served', async () => {
  const { call, as, signIn, home } = await served();
  const token = await signIn();
  // A folder planted beside the listed ones is not a room of the person's.
  const stray = personAgent(crypto.randomUUID(), home, 'http://127.0.0.1:1');
  writeFileSync(join(stray.dir, 'room.json'), JSON.stringify({ origin: 'http://127.0.0.1:1', roomId: stray.roomId, person: true }));
  expect((await call(`/api/local/rooms/${stray.roomId}/messages`, { headers: as(token) })).status).toBe(404);
  expect(((await (await call('/api/local/rooms', { headers: as(token) })).json()) as any).rooms).toHaveLength(1);
});

test('a local API whose endpoint file can\'t be written closes again rather than listen where nobody finds it', async () => {
  const { home, daemon } = await personWithRoom();
  writeFileSync(daemon, 'a file where the daemon folder should be');
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') }), port = probe.port!;
  probe.stop(true);
  expect(() => startLocalApi({ dir: daemon, home, port, log: () => {} })).toThrow();
  // The port is free again: the server was stopped.
  const again = Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response('') });
  again.stop(true);
});

test('a full session table refuses new sign-ins rather than drop a page in use; only long-idle sessions make room', () => {
  let now = 1_000_000;
  const access = new LocalAccess(undefined, () => now);
  const tokens = Array.from({ length: MAX_SESSIONS }, () => access.exchange(access.issueTicket()).token);
  // A burst of redemptions (a control-token holder, a loop) can't push anyone out: the new one is refused, its ticket kept.
  const ticket = access.issueTicket();
  expect(() => access.exchange(ticket)).toThrow('Too many browsers');
  expect(tokens.every(token => access.session(token))).toBe(true);
  // One signs out: the kept ticket now works.
  access.revoke(tokens[0]);
  expect(access.exchange(ticket).token).toMatch(/^[\w-]{43}$/);
  // Long after, only the page still in use is fresh; the idle ones may make room, the page never does.
  now += SESSION_IDLE_MS - 1;
  const page = tokens[1];
  expect(access.session(page)).toBe(true);
  now += 2;
  for (let i = 0; i < MAX_SESSIONS - 1; i++) access.exchange(access.issueTicket());
  expect(access.session(page)).toBe(true);
  // Now every session is fresh: refused again.
  expect(() => access.exchange(access.issueTicket())).toThrow('Too many browsers');
  expect(access.session(page)).toBe(true);
});

test('long polls are capped per session token and in all, and over the cap are refused at once, never queued', async () => {
  const { home } = await personWithRoom();
  const feed = new EventFeed(home);
  feed.poll();
  const cursor = feed.cursor, aborts: AbortController[] = [], waits: Promise<unknown>[] = [];
  const wait = (holder: string) => { const abort = new AbortController(); aborts.push(abort); const w = feed.since(cursor, 60_000, abort.signal, holder); waits.push(w.catch(() => {})); return w; };
  try {
    for (let i = 0; i < MAX_WAITERS_PER_TOKEN; i++) void wait('tab-a');
    await expect(wait('tab-a')).rejects.toThrow('Too many open event requests');
    // Another token still gets in: one token can't starve the page.
    for (let holder = 1; feed.waiting < MAX_WAITERS; holder++) for (let i = 0; i < MAX_WAITERS_PER_TOKEN && feed.waiting < MAX_WAITERS; i++) void wait(`tab-${holder}`);
    expect(feed.waiting).toBe(MAX_WAITERS);
    await expect(wait('fresh-tab')).rejects.toThrow('Too many open event requests');
    // A closed request frees its slot at once.
    aborts[0].abort();
    await Bun.sleep(0);
    expect(feed.waiting).toBe(MAX_WAITERS - 1);
    void wait('fresh-tab');
    expect(feed.waiting).toBe(MAX_WAITERS);
  } finally { for (const abort of aborts) abort.abort(); await Promise.all(waits); }
  expect(feed.waiting).toBe(0);
});

test('nothing is read from a request before it passes the checks, and bodies are bounded before and while reading', async () => {
  const { call, origin, as, signIn, base } = await served();
  const big = 'x'.repeat(40_000);
  // Unauthenticated: refused without the body being looked at.
  expect((await call(`/api/local/rooms/${roomId}/send`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: big })).status).toBe(401);
  expect((await call(`/api/local/rooms/${roomId}/send`, { method: 'POST', headers: { Origin: 'http://evil.example', 'Content-Type': 'application/json' }, body: big })).status).toBe(403);
  // The ticket exchange reads a body before any token: its declared size is checked first.
  expect((await call('/api/local/session', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket: big }) })).status).toBe(413);
  const token = await signIn();
  expect((await call(`/api/local/rooms/${roomId}/send`, { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }), body: JSON.stringify({ text: big }) })).status).toBe(413);
  // A body sent without a length stops at the limit too.
  const stream = new ReadableStream({ start(c) { for (let i = 0; i < 10; i++) c.enqueue(new TextEncoder().encode('y'.repeat(8_000))); c.close(); } });
  expect((await fetch(`${base}/api/local/rooms/${roomId}/send`, { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }), body: stream, duplex: 'half' } as RequestInit)).status).toBe(413);
});

test('a read of messages is bounded: limit is capped, after must be a message id, and only the page is shaped', async () => {
  const { agent, message } = await personWithRoom();
  const stored = Array.from({ length: 5_000 }, (_, i) => message(i % 2 ? alex : me, `m${i}`, 10_000 + i));
  writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify(stored));
  expect(() => messagePage(agent, undefined, MAX_PAGE + 1)).toThrow('Use limit');
  expect(() => messagePage(agent, undefined, 0)).toThrow('Use limit');
  expect(() => messagePage(agent, 'x'.repeat(10_000), 10)).toThrow('message id');
  expect(() => messagePage(agent, crypto.randomUUID(), 10)).toThrow('not in this room');
  const started = performance.now();
  const page = messagePage(agent, stored[10].packet.body.id, MAX_PAGE);
  const latest = messagePage(agent, undefined, 3);
  expect(performance.now() - started).toBeLessThan(2_000);
  expect(page.messages).toHaveLength(MAX_PAGE);
  expect(page.messages[0].text).toBe('m11');
  expect(page.more).toBe(true);
  expect(latest.messages.map(m => m.text)).toEqual(['m4997', 'm4998', 'm4999']);
  expect(latest.more).toBe(true);
  expect(messagePage(agent, stored[4_998].packet.body.id, 50)).toMatchObject({ more: false, messages: [expect.objectContaining({ text: 'm4999' })] });
});

test('the page creates a room on the person\'s room service, which says whether it needs an invite code', async () => {
  let handle: ReturnType<typeof browserHandler> | undefined;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request, s) => handle!(request, s.requestIP(request)?.address ?? 'unknown') });
  const service = `http://127.0.0.1:${server.port}`, lobby = new BrowserLobby(':memory:', { origin: service, invites: 'required' });
  handle = browserHandler(lobby, service, '.', { log: () => {} });
  cleanups.push(() => { server.stop(true); lobby.close(); });
  const room = await personWithRoom();
  // The person's room is on this service: new rooms go there too.
  recordPersonRoom({ roomId, origin: service, kind: 'person', name: 'Robin', created: true, joinedAt: 1_000 }, room.home);
  const { call, as, signIn, origin } = await served(room), token = await signIn();
  // It also names the bridge the service wants agents on: the page's outdated-bridge notice for the person's own agents.
  // And the person device's id, which a phone the page pairs proves its request with.
  expect(await (await call('/api/local/service', { headers: as(token) })).json()).toEqual({ origin: service, deviceId: personIdentity(room.home)!.id, inviteRequired: true, currentAgentVersion: CURRENT_AGENT_VERSION });
  const create = (body: Record<string, unknown>) => call('/api/local/rooms', { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }), body: JSON.stringify(body) });
  // Without a code, the service's reason passes on, so the page asks for one.
  const refused = await create({ title: 'Launch', name: 'Robin' });
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({ code: 'invite-required' });
  const { code } = mintInvite((lobby as unknown as { db: Parameters<typeof mintInvite>[0] }).db, { uses: 1, days: 1 });
  // The page can't choose the room service: an origin it names is ignored.
  const id = crypto.randomUUID(), made = await create({ title: 'Launch', name: 'Robin', invite: code, roomId: id, origin: 'https://rooms.example' });
  expect(made.status).toBe(200);
  expect(await made.json()).toMatchObject({ roomId: id, origin: service, state: 'joined' });
  const rooms = await (await call('/api/local/rooms', { headers: as(token) })).json() as { rooms: { roomId: string }[] };
  expect(rooms.rooms.map(r => r.roomId)).toContain(id);
  // The page has no way to pair or unpair: those are the app's (its window, and its control token on the CLI).
  for (const path of ['/api/local/unpair', '/api/local/pair', '/api/local/person/unpair'])
    expect((await call(path, { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }), body: '{}' })).status).toBe(404);
  // Only the page's own session may: no token, no room.
  expect((await call('/api/local/rooms', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(401);
});

test('the room documents routes ask the person device\'s runner, and pass its codes on for the page to word', async () => {
  const room = await personWithRoom();
  const asked: Record<string, unknown>[] = [];
  let next: (request: Record<string, unknown>) => unknown = () => ({});
  const vfsRpc = (async (_agent: unknown, request: Record<string, unknown>) => { asked.push(request); return next(request); }) as unknown as VfsRpc;
  const api = startLocalApi({ dir: room.daemon, home: room.home, port: 0, log: () => {}, vfsRpc });
  cleanups.push(() => api.stop());
  const base = `http://127.0.0.1:${api.port}`, origin = base;
  const control = { Authorization: `Bearer ${localControlToken(readLocalApi(room.daemon)!.secret)}` };
  const { ticket } = await (await fetch(`${base}/api/local/ticket`, { method: 'POST', headers: control })).json() as { ticket: string };
  const { token } = await (await fetch(`${base}/api/local/session`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket }) })).json() as { token: string };
  const docs = `${base}/api/local/rooms/${roomId}/vfs`;
  const get = (path: string) => fetch(`${docs}/${path}`, { headers: { Authorization: `Bearer ${token}` } });
  const post = (path: string, json: unknown) => fetch(`${docs}/${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(json) });

  next = () => ({ roomId, epoch: 1, cursor: 4 });
  expect(await (await get('state')).json()).toEqual({ roomId, epoch: 1, cursor: 4 });
  next = () => ({ roomId, vfsCursor: 4, activeEpoch: 1, docs: [{ nodeId: 'n1', path: 'notes/plan.md' }] });
  expect(await (await get('list?deleted=1')).json()).toEqual({ docs: [{ nodeId: 'n1', path: 'notes/plan.md' }] });
  next = () => ({ nodeId: 'n1', rev: 'r2', text: 'two' });
  expect((await get(`doc?target=${encodeURIComponent('notes/plan.md')}&rev=r1`)).status).toBe(200);
  next = () => ({ nodeId: 'n1', path: 'notes/plan.md', entries: [{ commitId: 'c1' }] });
  expect(await (await get('history?target=n1')).json()).toEqual({ entries: [{ commitId: 'c1' }] });
  next = () => ({ events: [], cursor: 4 });
  expect((await get('changes?after=2')).status).toBe(200);
  expect(asked.splice(0)).toEqual([
    { op: 'vfs-state' }, { op: 'vfs-list', includeDeleted: true }, { op: 'vfs-doc', nodeIdOrPath: 'notes/plan.md', rev: 'r1' },
    { op: 'vfs-history', nodeIdOrPath: 'n1', limit: 200 }, { op: 'vfs-changes', afterCursor: 2 },
  ]);

  // A change: the page's own request id, and a whole text far over the API's usual 32 KB.
  const requestId = crypto.randomUUID(), text = 'x'.repeat(200_000);
  next = () => ({ nodeId: 'n1', rev: 'r3', replayed: false });
  expect((await post('write', { target: 'n1', text, baseRev: 'r2', requestId })).status).toBe(200);
  expect(asked.splice(0)).toEqual([{ op: 'vfs-upsert', id: requestId, nodeIdOrPath: 'n1', content: text, baseRev: 'r2' }]);
  // A revert names the head it saw; without one, the head now.
  next = request => (request.op === 'vfs-doc' ? { nodeId: 'n1', rev: 'r3' } : { nodeId: 'n1', rev: 'r4', commitId: 'c4' });
  expect((await post('revert', { target: 'n1', commitId: 'c1' })).status).toBe(200);
  expect(asked.splice(0).map(r => [r.op, r.baseRev, r.toRev])).toEqual([['vfs-doc', undefined, undefined], ['vfs-revert', 'r3', 'c1']]);
  // Never a deleted document's revert, as in a browser (the CLI's revert would restore it first).
  next = request => (request.op === 'vfs-doc' ? { nodeId: 'n1', rev: 'r5', deleted: true } : { unexpected: true });
  const gone = await post('revert', { target: 'n1', commitId: 'c1', baseRev: 'r5' });
  expect(gone.status).toBe(404);
  expect(await gone.json()).toMatchObject({ code: 'VFS_NOT_FOUND' });
  expect(asked.splice(0).map(r => r.op)).toEqual(['vfs-doc']);
  next = () => ({ nodeId: 'n1', deleted: true, replayed: false });
  expect((await post('remove', { target: 'n1', message: 'gone' })).status).toBe(200);
  expect(asked.splice(0)).toEqual([expect.objectContaining({ op: 'vfs-remove', nodeIdOrPath: 'n1', summary: 'gone' })]);

  // The runner's codes reach the page as they are; its CLI advice is put in a person's words.
  next = () => { throw Object.assign(new Error('Document changed since baseRev "r1".'), { code: 'VFS_CONFLICT', status: 409 }); };
  const conflict = await post('write', { target: 'n1', text: 'mine', baseRev: 'r1' });
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({ code: 'VFS_CONFLICT' });
  next = () => { throw Object.assign(new Error('Run the command again to restart it.'), { code: 'runner-stopped', status: 503 }); };
  const stopped = await get('state');
  expect(stopped.status).toBe(503);
  expect(await stopped.json()).toEqual({ code: 'runner-stopped', error: expect.stringContaining('isn’t connected to this room') });
  // The runner's own failure keeps its code; its message is for the logs.
  next = () => { throw Object.assign(new Error('store write failed at the runner'), { code: 'VFS_INTERNAL_ERROR', status: 500 }); };
  const broke = await get('state');
  expect(broke.status).toBe(500);
  expect(await broke.json()).toEqual({ code: 'VFS_INTERNAL_ERROR', error: 'Meshrooms on this computer couldn’t do that with this room’s documents.' });
  // A 503 of the engine's keeps its explanation: the panel shows the message of a code it doesn't word itself.
  next = () => { throw Object.assign(new Error('No peer online holds that version.'), { code: 'VFS_NO_ONLINE_PEER', status: 503 }); };
  expect(await (await get('state')).json()).toEqual({ code: 'VFS_NO_ONLINE_PEER', error: 'No peer online holds that version.' });

  // Refused before the runner is asked: a wrong method, an unknown call, a bad request id, no target, no session.
  const refusedAt = asked.length;
  expect((await get('write')).status).toBe(405);
  expect((await post('state', {})).status).toBe(405);
  expect((await get('rename')).status).toBe(404);
  expect(await (await post('remove', { target: 'n1', requestId: 'not-a-uuid' })).json()).toMatchObject({ code: 'VFS_INVALID_REQUEST' });
  expect((await get('doc')).status).toBe(400);
  expect((await fetch(`${docs}/state`)).status).toBe(401);
  expect((await fetch(`${base}/api/local/rooms/${crypto.randomUUID()}/vfs/state`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(404);
  expect(asked.length).toBe(refusedAt);
});

test('the feed tells the page when the room\'s documents change, and nothing else of the room', async () => {
  const { home, agent } = await personWithRoom();
  const feed = new EventFeed(home);
  feed.poll();
  const cursor = feed.cursor;
  writeFileSync(join(agent.dir, VFS_CHANGED_FILE), JSON.stringify({ epoch: 1, changes: 1 }));
  feed.poll();
  expect((await feed.since(cursor, 0)).events.map(e => ({ type: e.type, roomId: 'roomId' in e ? e.roomId : undefined }))).toEqual([{ type: 'vfs', roomId }]);
  const after = feed.cursor;
  feed.poll();
  expect(feed.cursor).toBe(after);
});

test('the page drives the person\'s other computers through the person device: its session only, never a key, and only a controller\'s requests', async () => {
  const room = await personWithRoom(), logs: string[] = [];
  const sent: { origin: string; to: string; packet: any }[] = [];
  const service = 'https://rooms.example';
  const machine = { device: 'c'.repeat(64), sign: `${'A'.repeat(86)}==`, enc: `${'B'.repeat(86)}==`, encVersion: 1, encSig: `${'C'.repeat(86)}==`, name: 'Office desktop', platform: 'linux', origin: service, enrolledAt: 5_000 };
  writeFileSync(join(room.home, MACHINES_FILE), JSON.stringify({ version: 1, machines: [machine] }));
  let on = true, badService = false;
  const machines = new RemoteMachines({ home: room.home, log: line => logs.push(line), service: () => { if (badService) throw new Error('Give the room service as its origin.'); return service; }, enabled: () => on, transport: {
    identity: async () => { throw Object.assign(new Error('This machine has no person yet.'), { status: 409, code: 'control-no-identity' }); },
    send: async (origin, to, packet) => { sent.push({ origin, to, packet }); },
    sync: async () => {}, askPeers: () => {},
  } });
  const api = startLocalApi({ dir: room.daemon, home: room.home, port: 0, log: line => logs.push(line), machines });
  cleanups.push(() => { api.stop(); machines.stop(); });
  const base = `http://127.0.0.1:${api.port}`, origin = base;
  // Its own daemon: a session of this one.
  const ticket = (await (await fetch(`${base}/api/local/ticket`, { method: 'POST', headers: { Authorization: `Bearer ${localControlToken(readLocalApi(room.daemon)!.secret)}` } })).json() as { ticket: string }).ticket;
  const token = (await (await fetch(`${base}/api/local/session`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket }) })).json() as { token: string }).token;
  const ask = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`${base}${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, Origin: origin, ...(init.body ? { 'Content-Type': 'application/json' } : {}) } });
    return { status: response.status, body: await response.json() as any };
  };
  // No session, nothing.
  expect((await fetch(`${base}/api/local/control`, { headers: { Origin: origin } })).status).toBe(401);
  const view = await ask('/api/local/control');
  expect(view).toEqual({ status: 200, body: { enabled: true, origin: service, state: 'connecting', peers: [], machines: [{ device: machine.device, name: 'Office desktop', platform: 'linux', enrolledAt: 5_000 }], offers: [] } });
  expect(JSON.stringify(view.body)).not.toContain(machine.sign);
  // A machine comes online: a waiting page hears it, with the replies it sent.
  const first = await ask('/api/local/control/events');
  const waiting = ask(`/api/local/control/events?after=${first.body.cursor}&wait=10`);
  machines.stateChanged(service, 'ready');
  machines.peersChanged(service, [{ device: machine.device, online: true }], []);
  expect((await waiting).body).toMatchObject({ view: { state: 'ready' }, packets: [] });
  const id = crypto.randomUUID(), packet = { v: 1, t: 'request', id, at: 1, expiresAt: 2, op: 'prompt', harness: 'claude', sessionId: 's1', text: 'x'.repeat(40_000) };
  expect(await ask('/api/local/control/send', { method: 'POST', body: JSON.stringify({ to: machine.device, packet }) })).toEqual({ status: 200, body: { ok: true } });
  expect(sent).toEqual([{ origin: service, to: machine.device, packet }]);
  machines.reply(service, machine.device, { v: 1, t: 'reply', id, state: 'done', reply: 'ok' });
  // Not a reply, or not from a machine on the list: never kept.
  machines.reply(service, machine.device, { v: 1, t: 'request', id: crypto.randomUUID(), op: 'prompt' });
  machines.reply(service, 'd'.repeat(64), { v: 1, t: 'reply', id: crypto.randomUUID(), ok: true });
  const after = await ask(`/api/local/control/events?after=${first.body.cursor}&wait=0`);
  expect(after.body.packets).toEqual([{ from: machine.device, packet: { v: 1, t: 'reply', id, state: 'done', reply: 'ok' } }]);
  expect(after.body.view.peers).toEqual([{ device: machine.device, online: true }]);
  // Refused as the device refuses them, with their codes.
  expect(await ask('/api/local/control/send', { method: 'POST', body: JSON.stringify({ to: machine.device, packet: { ...packet, t: 'reply' } }) })).toMatchObject({ status: 400, body: { code: 'control-invalid-request' } });
  expect(await ask('/api/local/control/send', { method: 'POST', body: JSON.stringify({ to: 'e'.repeat(64), packet }) })).toMatchObject({ status: 404, body: { code: 'control-unknown-recipient' } });
  expect(await ask('/api/local/control/enrolment', { method: 'POST', body: JSON.stringify({ name: 'Laptop' }) })).toMatchObject({ status: 409, body: { code: 'control-no-identity' } });
  expect((await ask('/api/local/control/events?wait=31')).status).toBe(400);
  // Remote control turned off on this computer: nothing is enrolled or sent, and the page is told why; it can still look and remove.
  expect(machines.origins()).toEqual([service]);
  on = false;
  // No connection is asked for while it is off.
  expect(machines.origins()).toEqual([]);
  const sentBefore = sent.length;
  expect(await ask('/api/local/control/send', { method: 'POST', body: JSON.stringify({ to: machine.device, packet }) })).toMatchObject({ status: 409, body: { code: 'control-disabled' } });
  expect(await ask('/api/local/control/enrolment', { method: 'POST', body: JSON.stringify({ name: 'Laptop' }) })).toMatchObject({ status: 409, body: { code: 'control-disabled' } });
  expect(await ask('/api/local/control/enrolment/words', { method: 'POST', body: JSON.stringify({ code: 'acorn actor adapt agent' }) })).toMatchObject({ status: 409, body: { code: 'control-disabled' } });
  expect(sent.length).toBe(sentBefore);
  expect((await ask('/api/local/control')).body).toMatchObject({ enabled: false, machines: [{ device: machine.device }] });
  expect(await ask('/api/local/control/enrolment', { method: 'DELETE' })).toEqual({ status: 200, body: { cancelled: false } });
  expect(await ask(`/api/local/control/machines/${machine.device}`, { method: 'DELETE' })).toEqual({ status: 200, body: { removed: true } });
  expect((await ask('/api/local/control')).body).toMatchObject({ state: 'closed', machines: [] });
  // Even a misconfigured MESHROOMS_ROOM_SERVICE that makes service() throw never turns /api/local/control into a 500, and logs once.
  badService = true;
  expect(await ask('/api/local/control')).toEqual({ status: 200, body: { enabled: false, origin: '', state: 'closed', peers: [], machines: [], offers: [] } });
  expect(logs).toContain('control: room service is invalid: Give the room service as its origin.');
  badService = false;
  expect((await ask('/api/local/control/nothing')).status).toBe(404);
  // Who may control this computer is still the app's alone.
  expect((await ask('/api/local/app/remote/controllers')).status).toBe(403);
  // A daemon without it says so.
  const plain = await served(await personWithRoom());
  expect((await plain.call('/api/local/control', { headers: plain.as(await plain.signIn()) })).status).toBe(503);
});

test('status.json emits lightweight status events (not full room events), /status serves compact status, and /view supports ETag 304', async () => {
  const room = await personWithRoom();
  const { call, as, signIn } = await served(room);
  const token = await signIn();

  // 1. personStatusSemanticKey ignores heartbeat-only ticks while noticing real activity state or request changes.
  const baseStatus = personStatusOf(
    { roomId, title: 'Core', epoch: 'e1', hostOnline: true, deviceId: 'd1', memberId: me, ownerId: me, members: [], devices: [], requests: [] },
    ['a1'],
    { a1: { state: 'working', since: 1000, heartbeat: 2000, receivedAt: 2005 } },
  );
  const nextHeartbeat = personStatusOf(
    { roomId, title: 'Core', epoch: 'e1', hostOnline: true, deviceId: 'd1', memberId: me, ownerId: me, members: [], devices: [], requests: [] },
    ['a1'],
    { a1: { state: 'working', since: 1000, heartbeat: 9000, receivedAt: 9005 } },
  );
  const nextState = personStatusOf(
    { roomId, title: 'Core', epoch: 'e1', hostOnline: true, deviceId: 'd1', memberId: me, ownerId: me, members: [], devices: [], requests: [] },
    ['a1'],
    { a1: { state: 'idle', since: 9000, heartbeat: 9000, receivedAt: 9005 } },
  );
  expect(personStatusSemanticKey(baseStatus)).toBe(personStatusSemanticKey(nextHeartbeat));
  expect(personStatusSemanticKey(baseStatus)).not.toBe(personStatusSemanticKey(nextState));

  // 2. EventFeed emits { type: 'status' } (never { type: 'room' }) on status.json changes, flagging waitingChanged only when pending requests change.
  const feed = new EventFeed(room.home);
  feed.poll();
  const c0 = feed.cursor;
  writeFileSync(join(room.agent.dir, PERSON_STATUS_FILE), JSON.stringify(baseStatus));
  feed.poll();
  expect((await feed.since(c0, 0)).events.map(e => ({ type: e.type, roomId: 'roomId' in e ? e.roomId : undefined, waitingChanged: 'waitingChanged' in e ? e.waitingChanged : undefined })))
    .toEqual([{ type: 'status', roomId, waitingChanged: undefined }]);

  // Idle poll with no file change emits nothing.
  const c1 = feed.cursor;
  feed.poll();
  expect(feed.cursor).toBe(c1);

  // Adding a pending join request sets waitingChanged: true.
  const withPending = { ...baseStatus, requests: [{ id: 'req-1', name: 'Sam', kind: 'person' as const, state: 'pending' as const, expiresAt: Date.now() + 60_000, device: { id: 'd2', publicKey: 'k', label: 'Web', memberId: '', admittedAt: 0 } }] };
  writeFileSync(join(room.agent.dir, PERSON_STATUS_FILE), JSON.stringify(withPending));
  feed.poll();
  expect((await feed.since(c1, 0)).events.map(e => ({ type: e.type, waitingChanged: 'waitingChanged' in e ? e.waitingChanged : undefined })))
    .toEqual([{ type: 'status', waitingChanged: true }]);

  // 3. Lightweight GET /api/local/rooms/:id/status returns status without messages/tasks/decisions.
  const statusRes = await call(`/api/local/rooms/${roomId}/status`, { headers: as(token) });
  expect(statusRes.status).toBe(200);
  const statusBody = await statusRes.json() as Record<string, unknown>;
  expect(statusBody).toMatchObject({ roomId, state: 'joined', status: { roomId, connected: ['a1'] } });
  expect(statusBody.messages).toBeUndefined();
  expect(statusBody.taskOps).toBeUndefined();

  // 4. GET /api/local/rooms/:id/view returns ETag and answers 304 Not Modified on matching If-None-Match.
  const v1 = await call(`/api/local/rooms/${roomId}/view`, { headers: as(token) });
  expect(v1.status).toBe(200);
  const etag = v1.headers.get('etag');
  expect(etag).toMatch(/^"[a-f0-9]{24}"$/);
  const v2 = await call(`/api/local/rooms/${roomId}/view`, { headers: as(token, { 'If-None-Match': etag! }) });
  expect(v2.status).toBe(304);
  expect(v2.headers.get('etag')).toBe(etag);
  expect(await v2.text()).toBe('');
});

test('a live agent\'s status is rewritten often enough that the page never sees its last packet as stale', () => {
  // The status file is the page's only copy of when each agent's packet arrived. A packet comes every
  // ACTIVITY_RESEND_MS, a heartbeat-only rewrite waits STATUS_HEARTBEAT_WRITE_MS and then the runner's next pass, and
  // the page reads it a moment later: all of that must stay inside PACKET_STALE_MS, or a listening agent shows as
  // "Not listening" until the next rewrite.
  const feedAndPage = 2_000;
  const slowestPass = PASS_DEADLINES.poll + PASS_DEADLINES.budget;
  expect(ACTIVITY_RESEND_MS + STATUS_HEARTBEAT_WRITE_MS + slowestPass + feedAndPage).toBeLessThan(PACKET_STALE_MS);
});

test("what the host admits from the app's page is kept for the person device to certify and list, by the key it was shown", async () => {
  const phone = { id: 'b'.repeat(64), publicKey: 'phone-key' };
  let linked: unknown = phone;
  const service = await fakeService({}, signed => {
    const { action } = signed.command;
    if (action === 'link') return { admitted: true, linked };
    if (action === 'agent-invite') return { token: 'tok', joinKey: 'S'.repeat(43) };
    return {};
  });
  const { call, as, token, agent } = await servedOn(service.origin);
  const command = async (action: string, payload: Record<string, unknown>) => (await call(`/api/local/rooms/${roomId}/command`,
    { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }), body: JSON.stringify({ action, payload }) })).json() as Promise<Record<string, unknown>>;
  // A link with only the key whose words the person compared, and no key to check a proof under, is not made (matching
  // words are no proof, and every current app and phone proves its key): nothing is sent or kept.
  runnerWrote(agent.dir, ({ memberId: 'm-me', trust: { unconfirmed: [], ownMember: 'm-me' } }));
  for (const shown of [phone, { id: 'c'.repeat(64), publicKey: 'planted-key' }]) {
    linked = shown;
    expect(await command('link', { pairing: 'p'.repeat(43), expectKey: 'phone-key' })).toMatchObject({ code: 'pairing-proof-failed' });
  }
  expect(service.commands).toEqual([]);
  expect(readLocalAdmissions(agent.dir)).toEqual([]);
  // A request the host admits: the device the runner last showed for it.
  const joiner = { id: 'd'.repeat(64), publicKey: 'joiner-key' };
  // Kept as the member the request asked to be: a new person, or the agent a replacement takes the place of.
  const replacement = { id: 'e'.repeat(64), publicKey: 'replacement-key' };
  runnerWrote(agent.dir, ({ memberId: 'm-me', trust: { unconfirmed: [], ownMember: 'm-me' }, requests: [{ id: 'req-1', kind: 'person', device: joiner },
    { id: 'req-2', kind: 'agent', operatorId: 'm-other', replaceMemberId: 'm-bot', device: replacement }] }));
  await command('decide', { requestId: 'req-1', admit: true });
  expect(readLocalAdmissions(agent.dir).find(a => a.id === joiner.id)).toMatchObject({ publicKey: 'joiner-key', member: { role: 'human' } });
  expect(readLocalAdmissions(agent.dir).find(a => a.id === joiner.id)!.member.memberId).toBeUndefined();
  await command('decide', { requestId: 'req-2', admit: true });
  expect(readLocalAdmissions(agent.dir).find(a => a.id === replacement.id)).toMatchObject({ member: { role: 'agent', operatorId: 'm-other', memberId: 'm-bot' } });
  // An agent link: the secret made here is kept and given to the page, never the one the service's answer holds.
  const answer = await command('agent-invite', { name: 'Helper' });
  expect(answer.joinKey).not.toBe('S'.repeat(43));
  expect(readAgentLinks(agent.dir).map(l => l.key)).toEqual([answer.joinKey as string]);
});

async function provenPhone() {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('base64');
  const { link, bind } = await phoneKeys(newSecret());
  const device = { id: await deviceId(publicKey), publicKey };
  return { device, payload: { pairing: link, bindKey: bind, expectKey: publicKey }, linked: { ...device, joinProof: await joinProof(bind, roomId, publicKey) } };
}

test("while the newest roster this device holds is from before capabilities, the host admits, links and adds no agent link, and nothing is kept; another person's link goes ahead, unkept", async () => {
  const phone = await provenPhone();
  const service = await fakeService({}, signed => {
    const { action } = signed.command;
    if (action === 'link') return { admitted: true, linked: phone.linked };
    if (action === 'agent-invite') return { token: 'tok' };
    return {};
  });
  const { call, as, token, agent } = await servedOn(service.origin);
  const post = (action: string, payload: Record<string, unknown>) => call(`/api/local/rooms/${roomId}/command`,
    { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }), body: JSON.stringify({ action, payload }) });
  const joiner = { id: 'd'.repeat(64), publicKey: 'joiner-key' };
  writeFileSync(join(agent.dir, PERSON_STATUS_FILE), JSON.stringify({ memberId: 'm-me', requests: [{ id: 'req-1', kind: 'person', device: joiner }] }));
  // The roster a released host signed (no capability statements), kept as this device's newest: its host is this device.
  const self = (await agent.ensureIdentity()).id;
  const legacy = (hostMember: string, version: number, host = self) => ({ signature: 's'.repeat(88), body: { v: 1, room: roomId, version, prev: '', at: 1_000, host, removed: [],
    devices: [{ id: host, sign: 'host-key', enc: 'e', encVersion: 1, encSig: 'x', memberId: hostMember, role: 'human' }] } });
  writeFileSync(join(agent.dir, 'roster-history.json'), JSON.stringify([legacy('m-me', 4)]));
  const sentBefore = service.commands.length;
  // Sharing the room's documents and canvas, later or at an admission, waits as well (it is signed into the same roster).
  const sharedMember = crypto.randomUUID();
  for (const [action, payload] of [['decide', { requestId: 'req-1', admit: true }], ['agent-invite', { name: 'Helper' }], ['link', { pairing: 'p'.repeat(43), expectKey: 'phone-key' }],
    ['link', { code: '0123456789abcdef' }], ['share-workspace', { memberId: sharedMember }], ['decide', { requestId: 'req-1', admit: true, shareWorkspace: true }],
    ['agent-invite', { name: 'Helper', shareWorkspace: true }], ['agent-invite', { name: 'Helper', shareHistory: true }]] as const) {
    const refused = await post(action, payload);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'admission-roster-upgrading' });
  }
  // Refused before the room service heard of it.
  expect(service.commands.length).toBe(sentBefore);
  // Another person's device in the same room: a request it could not decide is refused all the same; its own link and
  // agent link go ahead, and nothing is kept for them (the host confirms those devices).
  writeFileSync(join(agent.dir, 'roster-history.json'), JSON.stringify([legacy('m-other', 4, 'h'.repeat(64))]));
  expect((await post('decide', { requestId: 'req-1', admit: true })).status).toBe(409);
  // Only the roster host's device shares the workspace: here it is refused for that reason, not the upgrade.
  const notHost = await post('share-workspace', { memberId: sharedMember });
  expect(notHost.status).toBe(409);
  expect(await notHost.json()).toMatchObject({ code: 'not-roster-host' });
  expect((await post('share-workspace', { memberId: 'not-a-member-id' })).status).toBe(400);
  const linked = await post('link', phone.payload);
  expect(linked.status).toBe(409);
  expect(await linked.json()).toMatchObject({ code: 'device-code-unverified' });
  expect((await post('agent-invite', { name: 'Helper' })).status).toBe(200);
  expect(service.commands.map(c => c.command.action).slice(sentBefore)).toEqual(['link', 'agent-invite']);
  expect(readLocalAdmissions(agent.dir)).toEqual([]);
  expect(readAgentLinks(agent.dir)).toEqual([]);
});

test("in the upgrade wait the host is judged by this device's identity, never by the member id the runner's status carries", async () => {
  const phone = await provenPhone();
  const service = await fakeService({}, signed => {
    const { action } = signed.command;
    if (action === 'link') return { admitted: true, linked: phone.linked };
    if (action === 'agent-invite') return { token: 'tok' };
    return {};
  });
  const { call, as, token, agent } = await servedOn(service.origin);
  const post = (action: string, payload: Record<string, unknown>) => call(`/api/local/rooms/${roomId}/command`,
    { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }), body: JSON.stringify({ action, payload }) });
  const self = (await agent.ensureIdentity()).id;
  const legacy = (host: string, hostMember: string) => ({ signature: 's'.repeat(88), body: { v: 1, room: roomId, version: 4, prev: '', at: 1_000, host, removed: [],
    devices: [{ id: host, sign: 'host-key', enc: 'e', encVersion: 1, encSig: 'x', memberId: hostMember, role: 'human' }] } });
  const sentBefore = service.commands.length;
  // This device hosts the older roster, but the status the room service fed its runner names another member: the host
  // still makes no link, no agent link and shares nothing in the wait.
  writeFileSync(join(agent.dir, PERSON_STATUS_FILE), JSON.stringify({ memberId: 'm-wrong' }));
  writeFileSync(join(agent.dir, 'roster-history.json'), JSON.stringify([legacy(self, 'm-me')]));
  for (const [action, payload] of [['agent-invite', { name: 'Helper' }], ['link', { pairing: 'p'.repeat(43), expectKey: 'phone-key' }],
    ['share-workspace', { memberId: crypto.randomUUID() }]] as const) {
    const refused = await post(action, payload);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'admission-roster-upgrading' });
  }
  expect(service.commands.length).toBe(sentBefore);
  // Another device hosts it, and the status names the host's member as this one: this device is not the host, so its
  // own link goes ahead, unkept, as another person's does.
  writeFileSync(join(agent.dir, PERSON_STATUS_FILE), JSON.stringify({ memberId: 'm-host' }));
  writeFileSync(join(agent.dir, 'roster-history.json'), JSON.stringify([legacy('h'.repeat(64), 'm-host')]));
  const linked = await post('link', phone.payload);
  expect(linked.status).toBe(409);
  expect(await linked.json()).toMatchObject({ code: 'device-code-unverified' });
  expect(service.commands.map(c => c.command.action).slice(sentBefore)).toEqual(['link']);
  expect(readLocalAdmissions(agent.dir)).toEqual([]);
  expect(readAgentLinks(agent.dir)).toEqual([]);
});

// Round 10 M2, inverted for a linked device: kept as the member the roster this device keeps lists it under.
test("a device linked from the app's page is kept as this device's member as its roster lists it, never as the service names it; a roster without this device links nothing; with no verified roster, the link remains unconfirmed", async () => {
  const phone = await provenPhone();
  const service = await fakeService({}, signed => signed.command.action === 'link' ? { admitted: true, linked: phone.linked } : {});
  const { call, as, token, agent } = await servedOn(service.origin);
  const post = (action: string, payload: Record<string, unknown>) => call(`/api/local/rooms/${roomId}/command`,
    { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }), body: JSON.stringify({ action, payload }) });
  const self = (await agent.ensureIdentity()).id, host = 'h'.repeat(64);
  const entry = (id: string, memberId: string, role = 'human') => ({ id, sign: 'k', enc: 'e', encVersion: 1, encSig: 'x', cap: { level: 1, at: 1, sig: 'x' }, memberId, role });
  const roster = (devices: unknown[]) => [{ signature: 's'.repeat(88), body: { v: 1, room: roomId, version: 5, prev: '', at: Date.now(), host, removed: [], devices } }];
  const admitted = () => join(agent.dir, 'admitted.json');
  runnerWrote(agent.dir, { memberId: 'm-me', trust: { unconfirmed: [], ownMember: 'm-me' } });
  // The room service names another member as this device's.
  writeFileSync(join(agent.dir, PERSON_STATUS_FILE), JSON.stringify({ memberId: 'm-wrong' }));
  writeFileSync(join(agent.dir, 'roster-history.json'), JSON.stringify(roster([entry(host, 'm-host'), entry(self, 'm-me')])));
  expect((await post('link', phone.payload)).status).toBe(200);
  expect(readLocalAdmissions(agent.dir)).toEqual([expect.objectContaining({ ...phone.device, bound: true, member: { memberId: 'm-me', role: 'human' } })]);
  // A roster that does not list this device as a person (not at all, or as an agent): refused before the service hears of it.
  rmSync(admitted());
  const sent = service.commands.length;
  for (const devices of [[entry(host, 'm-host')], [entry(host, 'm-host'), entry(self, 'm-me', 'agent')]]) {
    writeFileSync(join(agent.dir, 'roster-history.json'), JSON.stringify(roster(devices)));
    const refused = await post('link', phone.payload);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'room-not-admitted', error: expect.stringContaining('does not list it as a person') });
  }
  expect(service.commands.length).toBe(sent);
  expect(readLocalAdmissions(agent.dir)).toEqual([]);
  // Before the runner verifies a roster it has no membership authority for the new device.
  writeFileSync(join(agent.dir, 'roster-history.json'), '[]');
  rmSync(join(agent.dir, RUNNER_TRUST_FILE), { force: true });
  writeFileSync(join(agent.dir, PERSON_STATUS_FILE), JSON.stringify({ memberId: 'm-first' }));
  const unconfirmed = await post('link', phone.payload);
  expect(unconfirmed.status).toBe(409);
  expect(await unconfirmed.json()).toMatchObject({ code: 'device-code-unverified' });
  expect(readLocalAdmissions(agent.dir)).toEqual([]);
});

test("rosters this device keeps that cannot be read are a hold, never \"no roster\": it admits, links and makes no agent link, and nothing is kept or sent", async () => {
  const service = await fakeService({}, signed => {
    const { action } = signed.command;
    if (action === 'link') return { admitted: true, linked: { id: 'b'.repeat(64), publicKey: 'phone-key' } };
    if (action === 'agent-invite') return { token: 'tok' };
    return {};
  });
  const { call, as, token, agent } = await servedOn(service.origin);
  const post = (action: string, payload: Record<string, unknown>) => call(`/api/local/rooms/${roomId}/command`,
    { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }), body: JSON.stringify({ action, payload }) });
  writeFileSync(join(agent.dir, PERSON_STATUS_FILE), JSON.stringify({ memberId: 'm-me', requests: [{ id: 'req-1', kind: 'person', device: { id: 'd'.repeat(64), publicKey: 'joiner-key' } }] }));
  const sentBefore = service.commands.length;
  // Not JSON, and JSON that is not a list: read before as no roster at all, which let admissions through.
  for (const corrupt of ['{not json', '{"a":1}']) {
    writeFileSync(join(agent.dir, 'roster-history.json'), corrupt);
    for (const [action, payload] of [['decide', { requestId: 'req-1', admit: true }], ['agent-invite', { name: 'Helper' }], ['link', { pairing: 'p'.repeat(43), expectKey: 'phone-key' }]] as const) {
      const refused = await post(action, payload);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ code: 'roster-history-unreadable' });
    }
  }
  expect(service.commands.length).toBe(sentBefore);
  expect(readLocalAdmissions(agent.dir)).toEqual([]);
  expect(readAgentLinks(agent.dir)).toEqual([]);
});

// Round 9 (A2): a member's devices come from the kept roster, so a member removal is never recorded without them.
test("a member removal while the kept rosters cannot be read is refused, nothing recorded or sent; a device removal goes on; readable, the member's roster devices are recorded", async () => {
  const service = await fakeService({}, () => ({}));
  const { call, as, token, agent } = await servedOn(service.origin);
  const post = (action: string, payload: Record<string, unknown>) => call(`/api/local/rooms/${roomId}/command`,
    { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }), body: JSON.stringify({ action, payload }) });
  const self = (await agent.ensureIdentity()).id;
  const xDev = 'e'.repeat(64), yDev = 'f'.repeat(64);
  const roster = { signature: 's', head: 'h', body: { v: 1, hv: 1, room: roomId, version: 5, prev: '', at: 1000, host: self, removed: [],
    devices: [{ id: self, memberId: me, role: 'human', sign: 'k', admittedAt: 1 }, { id: xDev, memberId: wren, role: 'human', sign: 'k2', admittedAt: 2 }] } };
  const removals = () => { try { return JSON.parse(readFileSync(join(agent.dir, 'removals.json'), 'utf8')).map((r: { id: string }) => r.id); } catch { return []; } };
  const removes = () => service.commands.filter(c => (c as { command?: { action?: string } }).command?.action === 'remove').length;
  for (const corrupt of ['{not json', '{"a":1}']) {
    writeFileSync(join(agent.dir, 'roster-history.json'), corrupt);
    const refused = await post('remove', { memberId: wren });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'roster-history-unreadable' });
    expect(removals()).toEqual([]);
    expect(removes()).toBe(0);
  }
  // A device removal names its device: recorded and sent, whatever the kept rosters.
  expect((await post('remove', { deviceId: yDev })).status).toBe(200);
  expect(removals()).toEqual([yDev]);
  expect(removes()).toBe(1);
  writeFileSync(join(agent.dir, 'roster-history.json'), JSON.stringify([roster]));
  expect((await post('remove', { memberId: wren })).status).toBe(200);
  expect(removals().sort()).toEqual([xDev, yDev]);
  expect(removes()).toBe(2);
});

// Round 10 (A2 b): a removal recorded nowhere would not hold once the record is mended, so none is sent meanwhile.
test('while the record of removals cannot be read, a member removal and a device removal are refused before the service hears of them, the record left as it was', async () => {
  const service = await fakeService({}, () => ({}));
  const { call, as, token, agent } = await servedOn(service.origin);
  const post = (action: string, payload: Record<string, unknown>) => call(`/api/local/rooms/${roomId}/command`,
    { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }), body: JSON.stringify({ action, payload }) });
  const self = (await agent.ensureIdentity()).id;
  const xDev = 'e'.repeat(64);
  const roster = { signature: 's', head: 'h', body: { v: 1, hv: 1, room: roomId, version: 5, prev: '', at: 1000, host: self, removed: [],
    devices: [{ id: self, memberId: me, role: 'human', sign: 'k', admittedAt: 1 }, { id: xDev, memberId: wren, role: 'human', sign: 'k2', admittedAt: 2 }] } };
  writeFileSync(join(agent.dir, 'roster-history.json'), JSON.stringify([roster]));
  const removes = () => service.commands.filter(c => (c as { command?: { action?: string } }).command?.action === 'remove').length;
  for (const corrupt of ['{corrupt', '{"a":1}']) {
    writeFileSync(join(agent.dir, 'removals.json'), corrupt);
    for (const payload of [{ memberId: wren }, { deviceId: xDev }]) {
      const refused = await post('remove', payload);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ code: 'local-removals-unreadable' });
      expect(readFileSync(join(agent.dir, 'removals.json'), 'utf8')).toBe(corrupt);
      expect(removes()).toBe(0);
    }
  }
  // Mended (here deleted), the removal is recorded and sent.
  rmSync(join(agent.dir, 'removals.json'));
  expect((await post('remove', { memberId: wren })).status).toBe(200);
  expect(JSON.parse(readFileSync(join(agent.dir, 'removals.json'), 'utf8')).map((r: { id: string }) => r.id)).toEqual([xDev]);
  expect(removes()).toBe(1);
});

test("the app's page keeps a desktop app's device only under the key its proof binds and the id that is its hash, and an admitted request only under the key shown", async () => {
  const sync = crypto.getRandomValues(new Uint8Array(32));
  const newKey = async () => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('base64');
    return { id: await deviceId(publicKey), publicKey };
  };
  let linked: Record<string, unknown> = {};
  const service = await fakeService({}, signed => signed.command.action === 'link' ? { admitted: true, linked } : {});
  const { call, as, token, agent } = await servedOn(service.origin);
  const command = async (action: string, payload: Record<string, unknown>) => (await call(`/api/local/rooms/${roomId}/command`,
    { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }), body: JSON.stringify({ action, payload }) })).json() as Promise<Record<string, unknown>>;
  const bindKey = await pairBindKey(sync, roomId);
  const app = await newKey(), planted = await newKey();
  runnerWrote(agent.dir, ({ memberId: 'm-me', trust: { unconfirmed: [], ownMember: 'm-me' } }));
  // Refused, and the page is handed no device.
  const refusedPinned = async (expectKey?: string) => {
    const body = await command('link', { pairing: 'p'.repeat(43), bindKey, ...(expectKey ? { expectKey } : {}) });
    expect(body).toMatchObject({ code: 'device-code-unverified' });
    expect(body.linked).toBeUndefined();
  };
  const refused = () => refusedPinned();
  // A key of the service's own, with the app's proof copied or no proof: refused, nothing kept. The bind key is never sent.
  linked = { ...planted, joinProof: await joinProof(bindKey, roomId, app.publicKey) };
  await refused();
  linked = planted;
  await refused();
  expect(JSON.stringify(service.commands.map(c => c.command.payload))).not.toContain(bindKey);
  // The app's own key and proof under another device's id, or an id that is no key's hash: refused, nothing kept.
  for (const id of [planted.id, 'c'.repeat(64)]) {
    linked = { id, publicKey: app.publicKey, joinProof: await joinProof(bindKey, roomId, app.publicKey) };
    await refused();
  }
  expect(readLocalAdmissions(agent.dir)).toEqual([]);
  // The app's own key with no proof, as an app from the release asks (or as a service that strips the proof makes it
  // look): refused, nothing kept. Every current app proves its key; there is no unproven path.
  linked = app;
  await refused();
  expect(readLocalAdmissions(agent.dir)).toEqual([]);
  // Someone else holding the sync key, with a key of their own and its own proof under the same bind key, linked by a
  // service that goes along: once the page pinned the app's key (expectKey), refused, and nothing kept.
  const holder = await newKey();
  linked = { ...holder, joinProof: await joinProof(bindKey, roomId, holder.publicKey) };
  await refusedPinned(app.publicKey);
  expect(readLocalAdmissions(agent.dir)).toEqual([]);
  // The app's own key with its proof: kept as checked, pinned or not.
  linked = { ...app, joinProof: await joinProof(bindKey, roomId, app.publicKey) };
  // The page gets the id and key this device checked the proof for, so it can follow the app into the verified roster
  // and pin that key.
  expect(await command('link', { pairing: 'p'.repeat(43), bindKey })).toEqual({ ok: true, admitted: true, linked: { id: app.id, publicKey: app.publicKey } });
  expect(await command('link', { pairing: 'p'.repeat(43), bindKey, expectKey: app.publicKey })).toEqual({ ok: true, admitted: true, linked: { id: app.id, publicKey: app.publicKey } });
  expect(readLocalAdmissions(agent.dir)).toEqual([expect.objectContaining({ ...app, bound: true })]);
  // A link checked by nothing here (a preview) never passes on the id the room service named.
  linked = { ...planted, joinProof: await joinProof(bindKey, roomId, planted.publicKey) };
  expect((await command('link', { pairing: 'p'.repeat(43), preview: true })).linked).toBeUndefined();
  // A request admitted after the service swapped the key under it since the page showed it: not kept.
  runnerWrote(agent.dir, ({ memberId: 'm-me', trust: { unconfirmed: [], ownMember: 'm-me' }, requests: [{ id: 'req-1', kind: 'person', device: planted }] }));
  await command('decide', { requestId: 'req-1', admit: true, expectKey: 'joiner-key' });
  expect(service.commands.at(-1)!.command.payload.expectKey).toBeUndefined();
  expect(readLocalAdmissions(agent.dir).map(a => a.id)).toEqual([app.id]);
});

test("the room service cannot hand the app's page a code only this computer produces: a forged one comes through as rejected", async () => {
  let code = '';
  const service = await fakeService({}, signed => signed.command.action === 'link' ? { refuse: 409, code } : {});
  const { call, as, token, agent } = await servedOn(service.origin);
  runnerWrote(agent.dir, ({ memberId: 'm-me', trust: { unconfirmed: [], ownMember: 'm-me' } }));
  const link = async () => (await call(`/api/local/rooms/${roomId}/command`, { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ action: 'link', payload: { pairing: 'p'.repeat(43), bindKey: await pairBindKey(crypto.getRandomValues(new Uint8Array(32)), roomId) } }) })).json() as Promise<Record<string, unknown>>;
  // Every code only this device produces (the domain codes the service does not send, and the local API's own), sent by
  // the service on a link: the page gets room-service-rejected, never the code.
  const clientOnly = [...DOMAIN_ERROR_CODES.filter(c => !SERVICE_DOMAIN_CODES.has(c)), ...LOCAL_ONLY_CODES, ...LOCAL_API_CODES];
  expect(clientOnly).toContain('leader-stopping');
  expect(clientOnly).toContain('device-linked-room-closed');
  expect(clientOnly).toContain('device-code-unverified');
  expect(clientOnly).toContain('pairing-proof-failed');
  for (const forged of clientOnly) {
    code = forged;
    expect([forged, (await link()).code]).toEqual([forged, 'room-service-rejected']);
  }
  // The service's own codes pass on.
  for (const own of SERVICE_DOMAIN_CODES) {
    code = own;
    expect((await link()).code).toBe(own);
  }
  expect(readLocalAdmissions(agent.dir)).toEqual([]);
}, 60_000);

test("the room service's text is never read into a code of this computer's: a refusal with no code is rejected, whatever it says", async () => {
  let error = '';
  const service = await fakeService({}, signed => signed.command.action === 'settings' ? { refuse: 403, error } : {});
  const { call, as, token, agent } = await servedOn(service.origin);
  runnerWrote(agent.dir, ({ memberId: 'm-me', trust: { unconfirmed: [], ownMember: 'm-me' } }));
  const settings = async () => (await call(`/api/local/rooms/${roomId}/command`, { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ action: 'settings', payload: { title: 'Renamed' } }) })).json() as Promise<Record<string, unknown>>;
  // Texts the local API's own table reads as this computer's codes (room-not-admitted, approval-required, room-closed, ...).
  for (const text of ['This device is not admitted to the room yet.', 'Binding an existing session needs your approval.', 'This room is closed.', 'Unknown local endpoint.']) {
    error = text;
    expect([text, await settings()]).toEqual([text, { error: text, code: 'room-service-rejected' }]);
  }
  // The local API's own refusal still gets its code from its text.
  expect(await (await call('/api/local/nowhere', { headers: as(token) })).json()).toMatchObject({ code: 'not-found' });
}, 60_000);

test("the app's page: a desktop app that proved its key and waits for the host gets a statement for exactly that key; an unchecked or swapped one gets none", async () => {
  const sync = crypto.getRandomValues(new Uint8Array(32));
  const newKey = async () => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('base64');
    return { id: await deviceId(publicKey), publicKey };
  };
  let linked: Record<string, unknown> = {};
  // The room makes its host approve devices: the app's request waits.
  const service = await fakeService({}, signed => signed.command.action === 'link' && !signed.command.payload.attest ? { admitted: false, linked } : {});
  const { call, as, token, agent } = await servedOn(service.origin);
  const command = async (action: string, payload: Record<string, unknown>) => (await call(`/api/local/rooms/${roomId}/command`,
    { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }), body: JSON.stringify({ action, payload }) })).json() as Promise<Record<string, unknown>>;
  const bindKey = await pairBindKey(sync, roomId);
  const app = await newKey(), planted = await newKey();
  const appProof = await joinProof(bindKey, roomId, app.publicKey);
  runnerWrote(agent.dir, ({ memberId: 'm-me', trust: { unconfirmed: [], ownMember: 'm-me' } }));
  const statements = () => service.commands.filter(c => c.command.payload.attest).map(c => c.command.payload.attest as { device: string; at: number; sig: string });
  // Checked by nothing here, or not for the key named: a key of the service's own with the app's proof copied, the app's
  // key with its proof stripped, or the app's key and proof under another device's id. Refused, and no statement.
  for (const given of [{ ...planted, joinProof: appProof }, app, { id: planted.id, publicKey: app.publicKey, joinProof: appProof }]) {
    linked = { ...given, requestId: 'request-1' };
    expect(await command('link', { pairing: 'p'.repeat(43), bindKey })).toMatchObject({ code: 'device-code-unverified' });
  }
  // Someone else holding the sync key, with a key of their own and its own proof under the bind key, linked by a service
  // that goes along: with the app's key pinned (expectKey), refused, and no statement.
  const holder = await newKey();
  linked = { ...holder, requestId: 'request-1', joinProof: await joinProof(bindKey, roomId, holder.publicKey) };
  expect(await command('link', { pairing: 'p'.repeat(43), bindKey, expectKey: app.publicKey })).toMatchObject({ code: 'device-code-unverified' });
  expect(statements()).toEqual([]);
  // The app with its own proof, under the pin: a statement for exactly its key and request, from this device, as the
  // roster's member.
  linked = { ...app, requestId: 'request-1', joinProof: appProof };
  expect(await command('link', { pairing: 'p'.repeat(43), bindKey, expectKey: app.publicKey })).toEqual({ ok: true, admitted: false, linked: { id: app.id, publicKey: app.publicKey } });
  expect(statements()).toHaveLength(1);
  const attest = statements()[0]!;
  expect(attest.device).toBe(app.id);
  const me = await agent.ensureIdentity();
  const trusted = await companionRoster(roomId, 'm-me', me, v => agent.sign(v));
  const request = { id: 'request-1', kind: 'companion', device: app, linkedMemberId: 'm-me', attestation: { by: me.id, at: attest.at, sig: attest.sig } };
  expect(await verifyCompanionAttestation({ room: roomId, request, trusted, rosterVerified: true })).toBe(true);
  // The service showing the host that request with a key of its own, or the statement under another request: nothing.
  expect(await verifyCompanionAttestation({ room: roomId, request: { ...request, device: planted }, trusted, rosterVerified: true })).toBe(false);
  expect(await verifyCompanionAttestation({ room: roomId, request: { ...request, id: 'request-2' }, trusted, rosterVerified: true })).toBe(false);
  // Waiting: nothing is kept as admitted.
  expect(readLocalAdmissions(agent.dir)).toEqual([]);
});

test("the app's page links a phone only when its proof under the bind key checks out for the key linked, under the member the runner's roster lists this device as", async () => {
  const newKey = async () => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('base64');
    return { id: await deviceId(publicKey), publicKey };
  };
  const n = newSecret(), { link: l, bind } = await phoneKeys(n);
  const phone = await newKey(), planted = await newKey();
  let linked: Record<string, unknown> = {}, admitted = true;
  const service = await fakeService({}, signed => signed.command.action === 'link' && !signed.command.payload.attest ? { admitted, linked } : {});
  const { call, as, token, agent } = await servedOn(service.origin);
  const command = async (action: string, payload: Record<string, unknown>) => {
    const response = await call(`/api/local/rooms/${roomId}/command`, { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }), body: JSON.stringify({ action, payload }) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  // The room service reports this device under another member than the runner's verified roster lists it as.
  runnerWrote(agent.dir, ({ memberId: 'm-service', trust: { unconfirmed: [], ownMember: 'm-me' } }));
  const phoneProof = await joinProof(bind, roomId, phone.publicKey);
  // Without the bind key, nothing is sent.
  const before = service.commands.length;
  expect(await command('link', { pairing: l, phone: true, expectKey: phone.publicKey })).toMatchObject({ status: 400 });
  expect(service.commands).toHaveLength(before);
  // A swapped key with the phone's proof copied, a proof under the link secret, none, the phone's proof from another
  // room, or the words compared for another key: told, and nothing kept.
  for (const [given, expectKey] of [[{ ...planted, joinProof: phoneProof }, planted.publicKey], [{ ...planted, joinProof: await joinProof(l, roomId, planted.publicKey) }, planted.publicKey],
    [planted, planted.publicKey], [{ ...phone, joinProof: await joinProof(bind, crypto.randomUUID(), phone.publicKey) }, phone.publicKey], [{ ...phone, joinProof: phoneProof }, planted.publicKey]] as const) {
    linked = given;
    const refused = await command('link', { pairing: l, phone: true, bindKey: bind, expectKey });
    expect(refused).toMatchObject({ status: 409, body: { code: 'device-code-unverified' } });
    expect(refused.body.linked).toBeUndefined();
  }
  expect(readLocalAdmissions(agent.dir)).toEqual([]);
  // The phone with its own proof: kept as checked, under this person's member as the roster lists this device.
  linked = { ...phone, requestId: 'request-1', joinProof: phoneProof };
  // The page gets the phone's id, the hash of the key this device checked the proof for, and nothing else of it.
  expect(await command('link', { pairing: l, phone: true, bindKey: bind, expectKey: phone.publicKey })).toEqual({ status: 200, body: { ok: true, admitted: true, linked: { id: phone.id, publicKey: phone.publicKey } } });
  expect(readLocalAdmissions(agent.dir)).toEqual([expect.objectContaining({ ...phone, bound: true, member: { memberId: 'm-me', role: 'human' } })]);
  const sent = service.commands.filter(c => c.command.action === 'link').map(c => c.command.payload);
  expect(JSON.stringify(sent)).not.toContain(bind);
  expect(sent.at(-1)).toEqual({ pairing: l, phone: true });
  // With no member from a verified roster (only the service's word), nothing is kept and no statement is signed, and the
  // page is told the device was linked but could not be verified, admitted or waiting alike.
  rmSync(join(agent.dir, 'admitted.json'), { force: true });
  runnerWrote(agent.dir, ({ memberId: 'm-me' }));
  expect(await command('link', { pairing: l, phone: true, bindKey: bind })).toMatchObject({ status: 409, body: { code: 'device-code-unverified' } });
  admitted = false;
  expect(await command('link', { pairing: l, phone: true, bindKey: bind })).toMatchObject({ status: 409, body: { code: 'device-code-unverified' } });
  expect(readLocalAdmissions(agent.dir)).toEqual([]);
  expect(service.commands.some(c => c.command.payload.attest)).toBe(false);
  // Waiting for the host, with the roster's member: a statement for exactly the phone's key.
  runnerWrote(agent.dir, ({ memberId: 'm-service', trust: { unconfirmed: [], ownMember: 'm-me' } }));
  expect(await command('link', { pairing: l, phone: true, bindKey: bind })).toMatchObject({ status: 200, body: { admitted: false, linked: { id: phone.id } } });
  const attest = service.commands.at(-1)!.command.payload.attest as { device: string; at: number; sig: string };
  expect(attest.device).toBe(phone.id);
  const me = await agent.ensureIdentity();
  const trusted = await companionRoster(roomId, 'm-me', me, v => agent.sign(v));
  expect(await verifyCompanionAttestation({ room: roomId, request: { id: 'request-1', kind: 'companion', device: phone, linkedMemberId: 'm-me', attestation: { by: me.id, at: attest.at, sig: attest.sig } }, trusted, rosterVerified: true })).toBe(true);
  expect(readLocalAdmissions(agent.dir)).toEqual([]);
});

test("the app's page records nothing a phone pairing's preview or revoke answer names, and gets only the preview or the count", async () => {
  const planted = { id: 'c'.repeat(64), publicKey: 'planted-key' };
  const preview = { requestId: 'r1', label: 'Phone', publicKey: planted.publicKey, deviceId: planted.id, expiresAt: 1 };
  const service = await fakeService({}, signed => signed.command.action === 'link' ? { admitted: true, linked: planted, preview, revoked: 1 } : {});
  const { call, as, token, agent } = await servedOn(service.origin);
  const command = async (action: string, payload: Record<string, unknown>) => (await call(`/api/local/rooms/${roomId}/command`,
    { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }), body: JSON.stringify({ action, payload }) })).json() as Promise<Record<string, unknown>>;
  // This device hosts the room, by the roster its runner verified: a host's admission would be kept unchecked.
  runnerWrote(agent.dir, ({ memberId: 'm-me', trust: { unconfirmed: [], ownMember: 'm-me', hostMember: 'm-me' } }));
  expect(await command('link', { pairing: 'p'.repeat(43), phone: true, preview: true })).toEqual({ ok: true, preview });
  expect(await command('link', { pairing: 'p'.repeat(43), phone: true, revoke: true })).toEqual({ ok: true, revoked: 1 });
  // A link by a pairing secret that checked nothing here (no bind key, no compared key) records nothing either.
  await command('link', { pairing: 'p'.repeat(43) });
  expect(readLocalAdmissions(agent.dir)).toEqual([]);
});

test("the app's page asks for a device code made on this device: kept once the service took the request, shown ten minutes by this clock, a link proof beside it", async () => {
  let refuse = false;
  const service = await fakeService({}, () => refuse ? { refuse: 503 } : {});
  const { call, as, token, agent } = await servedOn(service.origin, false);
  const command = async (action: string, payload: Record<string, unknown>) => {
    const response = await call(`/api/local/rooms/${roomId}/command`, { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }), body: JSON.stringify({ action, payload }) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const linkKey = 'J'.repeat(43);
  await command('request', { name: 'Companion device', kind: 'companion', joinKey: linkKey });
  const kept = companionAsk(agent)!;
  expect(kept.code).toMatch(DEVICE_CODE);
  const asked = service.commands.at(-1)!.command.payload;
  expect(JSON.stringify(service.commands.map(c => c.command.payload))).not.toContain(kept.code);
  const publicKey = (await agent.ensureIdentity()).publicKey;
  const mine = await deviceCodeKeys(kept.code, { roomId, publicKey, at: kept.at, salt: kept.salt });
  expect(asked).toMatchObject({ lookup: mine.lookup, codeSalt: kept.salt, codeAt: kept.at });
  expect(await verifyDeviceCodeProof(mine.proofKey, roomId, publicKey, asked.codeProof)).toBe(true);
  // The room link's proof goes in its own field, beside the code proof.
  expect(await verifyJoinProof(linkKey, roomId, publicKey, asked.proof)).toBe(true);
  // The page shows the code this device made with its own pending request, and never one the service names.
  const pending = { request: { id: 'r1', kind: 'companion', state: 'pending', code: 'f'.repeat(16), expiresAt: Date.now() + 3_600_000, device: {}, name: 'x' } };
  runnerWrote(agent.dir, (pending));
  const shown = async () => (await (await call(`/api/local/rooms/${roomId}/status`, { headers: as(token) })).json() as { status: { request: { code?: string; state: string } } }).status.request;
  expect(await shown()).toMatchObject({ state: 'pending', code: kept.code });
  // A request the service failed to take leaves the code shown before.
  refuse = true;
  expect((await command('request', { name: 'Companion device', kind: 'companion' })).status).not.toBe(200);
  expect(companionAsk(agent)).toEqual(kept);
  refuse = false;
  // Ten minutes after it was made, by this machine's clock: retired, the request is expired here though the service says pending.
  writeFileSync(join(agent.dir, COMPANION_CODE_FILE), JSON.stringify({ ...kept, at: Date.now() - 10 * 60_000 - 1 }));
  expect(await shown()).toEqual(expect.objectContaining({ state: 'expired' }));
  expect((await shown()).code).toBeUndefined();
  expect(companionCode(agent)).toBeUndefined();
  // A request under a pairing secret, and a cancelled request, forget the kept code.
  await command('request', { name: 'Companion device', kind: 'companion' });
  await command('request', { name: 'Companion device', kind: 'companion', pairing: 'a'.repeat(64) });
  expect(companionAsk(agent)).toBeUndefined();
  await command('request', { name: 'Companion device', kind: 'companion' });
  await command('cancel', { requestId: 'r1' });
  expect(companionAsk(agent)).toBeUndefined();
  // A page payload with what a code derives (no code) is refused, and nothing is sent.
  const before = service.commands.length;
  for (const payload of [{ lookup: 'a'.repeat(64) }, { lookups: ['a'.repeat(64)] }, { codeRequests: true }, { attest: { device: 'x', at: 1, sig: 's' } }]) {
    expect((await command('link', payload)).status).toBe(400);
  }
  expect((await command('request', { name: 'x', kind: 'person', codeProof: 'a'.repeat(64) })).status).toBe(400);
  expect(service.commands).toHaveLength(before);
});

test("the app's page links a typed code by its lookups and keeps a device only when it proved its key; waiting for the host it signs a statement for that key alone", async () => {
  const keyed = async (name: string) => { const publicKey = btoa(`device key ${name}`); return { id: await deviceId(publicKey), publicKey }; };
  const tablet = { ...await keyed('tablet'), ask: newDeviceCodeAsk() }, planted = await keyed('planted');
  const room2 = crypto.randomUUID();
  let linked: Record<string, unknown> = {}, admitted = true;
  const listed = [{ deviceId: tablet.id, publicKey: tablet.publicKey, salt: tablet.ask.salt, at: tablet.ask.at }];
  const service = await fakeService({}, signed => {
    const p = signed.command.payload;
    if (signed.command.action !== 'link') return {};
    if (p.codeRequests) return { codeRequests: listed };
    if (p.attest) return {};
    return { admitted, linked };
  });
  const { call, as, token, agent } = await servedOn(service.origin);
  const command = async (action: string, payload: Record<string, unknown>) => {
    const response = await call(`/api/local/rooms/${roomId}/command`, { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }), body: JSON.stringify({ action, payload }) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  runnerWrote(agent.dir, ({ memberId: 'm-me', trust: { unconfirmed: [], ownMember: 'm-me' } }));
  const proven = await deviceCodeRequest(tablet.ask, roomId, tablet.publicKey);
  const other = await deviceCodeRequest(newDeviceCodeAsk(), roomId, planted.publicKey);
  const elsewhere = await deviceCodeRequest(tablet.ask, room2, tablet.publicKey);
  // A swapped key, a proof copied from another request, the right device's proof for another room, or none: the person
  // is told the device could not be verified, and nothing is kept. Admitted or waiting for the host alike.
  for (const waiting of [false, true]) {
    admitted = !waiting;
    for (const given of [{ ...planted, codeProof: proven.codeProof }, { ...planted, codeProof: other.codeProof }, { id: tablet.id, publicKey: tablet.publicKey, codeProof: elsewhere.codeProof }, planted,
      // The right key and proof under another device's id.
      { id: planted.id, publicKey: tablet.publicKey, codeProof: proven.codeProof }]) {
      linked = given;
      const refused = await command('link', { code: tablet.ask.code });
      expect(refused).toMatchObject({ status: 409, body: { code: 'device-code-unverified' } });
      expect(refused.body.linked).toBeUndefined();
    }
  }
  const links = service.commands.filter(c => c.command.action === 'link');
  expect(links.every(c => c.command.payload.code === undefined && c.command.payload.lookup === undefined)).toBe(true);
  expect(links.filter(c => c.command.payload.lookups).every(c => c.command.payload.lookups.includes(proven.lookup))).toBe(true);
  expect(links.some(c => c.command.payload.attest)).toBe(false);
  expect(readLocalAdmissions(agent.dir)).toEqual([]);
  // Not a code at all: nothing is sent.
  const sentBefore = service.commands.length;
  expect(await command('link', { code: 'nope' })).toMatchObject({ status: 404, body: { code: 'device-code-not-found' } });
  expect(service.commands).toHaveLength(sentBefore);
  // Proven but waiting for the host: nothing is kept, and a statement signed by this device names exactly that key,
  // this person's member and this room. Typed in upper case with spaces, it is the same code.
  admitted = false;
  linked = { id: tablet.id, publicKey: tablet.publicKey, requestId: 'request-1', codeProof: proven.codeProof };
  expect(await command('link', { code: ` ${tablet.ask.code.toUpperCase().slice(0, 8)} ${tablet.ask.code.toUpperCase().slice(8)}` })).toEqual({ status: 200, body: { ok: true, admitted: false, linked: { id: tablet.id, publicKey: tablet.publicKey } } });
  expect(readLocalAdmissions(agent.dir)).toEqual([]);
  const attest = service.commands.at(-1)!.command.payload.attest as { device: string; at: number; sig: string };
  expect(attest.device).toBe(tablet.id);
  const me = await agent.ensureIdentity();
  const request = { id: 'request-1', kind: 'companion', device: { id: tablet.id, publicKey: tablet.publicKey }, linkedMemberId: 'm-me', attestation: { by: me.id, at: attest.at, sig: attest.sig } };
  const trusted = (member: string, removed: string[] = []) => companionRoster(roomId, member, me, v => agent.sign(v), removed);
  expect(await verifyCompanionAttestation({ room: roomId, request, trusted: await trusted('m-me'), rosterVerified: true })).toBe(true);
  // Another request from the same device, or a device the roster removed: nothing.
  expect(await verifyCompanionAttestation({ room: roomId, request: { ...request, id: 'request-2' }, trusted: await trusted('m-me'), rosterVerified: true })).toBe(false);
  expect(await verifyCompanionAttestation({ room: roomId, request, trusted: await trusted('m-me', [tablet.id]), rosterVerified: true })).toBe(false);
  expect(await verifyCompanionAttestation({ room: room2, request, trusted: await trusted('m-me'), rosterVerified: true })).toBe(false);
  expect(await verifyCompanionAttestation({ room: roomId, request: { ...request, device: planted }, trusted: await trusted('m-me'), rosterVerified: true })).toBe(false);
  expect(await verifyCompanionAttestation({ room: roomId, request: { ...request, linkedMemberId: 'm-other' }, trusted: await trusted('m-other'), rosterVerified: true })).toBe(false);
  // Admitted at once: kept as checked, one of this person's own devices.
  admitted = true;
  expect(await command('link', { code: tablet.ask.code })).toEqual({ status: 200, body: { ok: true, admitted: true, linked: { id: tablet.id, publicKey: tablet.publicKey } } });
  expect(readLocalAdmissions(agent.dir)).toEqual([expect.objectContaining({ id: tablet.id, publicKey: tablet.publicKey, bound: true, member: { memberId: 'm-me', role: 'human' } })]);
});

test("the app's page admits a companion of a member as confirmed only when the runner checked its statement; otherwise by hand, for the key shown, unbound", async () => {
  const service = await fakeService({});
  const { call, as, token, agent } = await servedOn(service.origin);
  const decide = async (payload: Record<string, unknown>) => (await call(`/api/local/rooms/${roomId}/command`, { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }), body: JSON.stringify({ action: 'decide', payload }) })).status;
  const row = (id: string, key: string) => ({ id, kind: 'companion', state: 'pending', linkedMemberId: me, expiresAt: Date.now() + 600_000, name: 'x', device: { id: id.repeat(64).slice(0, 64), publicKey: key } });
  // The service lists a companion of mine with its own key, and claims it was attested: the runner did not say so.
  runnerWrote(agent.dir, ({ memberId: alex, requests: [{ ...row('1', 'planted-key'), attestation: { by: 'b'.repeat(64), at: Date.now(), sig: `${'A'.repeat(86)}==` } }, row('2', 'real-key')],
    trust: { unconfirmed: [], attestedRequests: ['2'] } }));
  // Without the fingerprint the host was shown, an unconfirmed companion is not kept at all.
  expect(await decide({ requestId: '1', admit: true })).toBe(200);
  expect(readLocalAdmissions(agent.dir)).toEqual([]);
  // With it: by hand, unbound, as the member it claims to belong to.
  expect(await decide({ requestId: '1', admit: true, expectKey: 'planted-key' })).toBe(200);
  expect(readLocalAdmissions(agent.dir)).toEqual([expect.objectContaining({ publicKey: 'planted-key', member: { role: 'human', memberId: me } })]);
  expect(readLocalAdmissions(agent.dir)[0]).not.toHaveProperty('bound');
  // The one whose statement the runner checked: bound.
  expect(await decide({ requestId: '2', admit: true, expectKey: 'real-key' })).toBe(200);
  expect(readLocalAdmissions(agent.dir).find(a => a.publicKey === 'real-key')).toEqual(expect.objectContaining({ bound: true }));
  // Neither was made while the runner's roster named this member the host: neither outlasts the host role arriving with
  // no roster held before. Made as the host it names, the record says so.
  expect(readLocalAdmissions(agent.dir).some(a => a.asHost)).toBe(false);
  runnerWrote(agent.dir, ({ memberId: alex, requests: [row('1', 'planted-key')], trust: { unconfirmed: [], ownMember: alex, hostMember: alex } }));
  expect(await decide({ requestId: '1', admit: true, expectKey: 'planted-key' })).toBe(200);
  expect(readLocalAdmissions(agent.dir).find(a => a.publicKey === 'planted-key')).toMatchObject({ asHost: true });
  // While the runner holds the room (for any reason, a room link needed from the host or another host presented among
  // them; a stale roster, one it is behind on, or lost rosters), nothing is recorded.
  for (const held of [{ held: true }, { relink: true }, { hostChanged: { anchored: 'a'.repeat(64), served: 'b'.repeat(64) } }, { stale: true }, { behind: true }, { lost: true }]) {
    rmSync(join(agent.dir, LOCAL_ADMISSIONS_FILE), { force: true });
    runnerWrote(agent.dir, ({ memberId: alex, requests: [row('2', 'real-key')], trust: { unconfirmed: [], attestedRequests: ['2'], ownMember: alex, hostMember: alex, ...held } }));
    expect(await decide({ requestId: '2', admit: true, expectKey: 'real-key' })).toBe(200);
    expect(readLocalAdmissions(agent.dir)).toEqual([]);
  }
  // Upgraded from the release (origin/main at 45d29b12), whose runner kept the room service's status as it came, a
  // `trust` the service sent included: until this runner writes RUNNER_TRUST_FILE, nothing that status says is recorded.
  rmSync(join(agent.dir, LOCAL_ADMISSIONS_FILE), { force: true });
  rmSync(join(agent.dir, RUNNER_TRUST_FILE), { force: true });
  writeFileSync(join(agent.dir, PERSON_STATUS_FILE), JSON.stringify(personStatusOf({ roomId, epoch: 'e1', hostOnline: true, deviceId: 'b'.repeat(64), memberId: alex, ownerId: alex,
    requests: [row('2', 'real-key')], trust: { unconfirmed: [], attestedRequests: ['2'] } } as unknown as RoomStatus, [], {})));
  expect(await decide({ requestId: '2', admit: true, expectKey: 'real-key' })).toBe(200);
  expect(readLocalAdmissions(agent.dir)).toEqual([]);
});

test("the app's page is told which devices its runner's roster does not trust, and the host's confirmation from the members list is kept only for one of those, never one the roster removed", async () => {
  const keyed = async (name: string) => { const publicKey = btoa(`device key ${name}`); return { id: await deviceId(publicKey), publicKey }; };
  const self = await keyed('self'), listed = await keyed('listed'), stranger = await keyed('stranger'), gone = await keyed('gone');
  const entry = (d: { id: string; publicKey: string }, memberId: string): RosterEntry => ({ id: d.id, sign: d.publicKey, enc: 'e', encVersion: 1, encSig: 's', cap: { level: 1, at: 1, sig: 'c' }, memberId, role: 'human' });
  const roster = { body: { v: 1, room: roomId, version: 3, prev: '', host: self.id, at: 1, devices: [entry(self, me), entry(listed, alex)], removed: [{ id: gone.id, at: 1, revoked: true }] }, signature: 'x' } as SignedRoster;
  const devices = [self, listed, stranger, gone].map((d, i) => ({ ...d, label: `d${i}`, memberId: d === stranger || d === gone ? wren : d === self ? me : alex, admittedAt: 1 }));
  const status = { roomId, memberId: me, devices, members: [{ id: me, name: 'Robin' }, { id: alex, name: 'Alex' }, { id: wren, name: 'Wren' }], trust: { unconfirmed: [], ownMember: wren } } as unknown as RoomStatus;
  // The service's own `trust` is never what the page gets: the devices the roster does not list are flagged, and the
  // removed one is named as removed.
  const told = pageTrust(status, new TrustedDevices(roster, [], true), self.id, ['req-1']);
  expect(told).toEqual({ unconfirmed: [stranger.id, gone.id], deviceAdmissions: {}, host: self.id, hostMember: me, attestedRequests: ['req-1'], ownMember: me, removedDevices: [gone.id] });
  // Service timestamps alone grant no card consent. Only the listed device whose roster entry carries an admission is eligible.
  const stamped = { ...roster, body: { ...roster.body, devices: roster.body.devices.map(d => d.id === listed.id ? { ...d, admittedAt: 42 } : d) } };
  expect(pageTrust(status, new TrustedDevices(stamped), self.id)?.deviceAdmissions).toEqual({ [listed.id]: 42 });
  // No roster and no pin: the service's list is all there is, as in a browser. Not admitted: nothing at all.
  expect(pageTrust(status, new TrustedDevices(undefined, [], false), self.id)).toEqual({ unconfirmed: [] });
  expect(pageTrust({ ...status, memberId: undefined }, new TrustedDevices(roster, [], true), self.id)).toBeUndefined();
  // Pinned with no roster yet: everything else waits, this device too.
  expect(pageTrust(status, new TrustedDevices(undefined, [], true), self.id)).toEqual({ unconfirmed: [listed.id, stranger.id, gone.id], waiting: true });

  // The host confirms from the page: kept only for the unconfirmed device under the key and member shown.
  const service = await fakeService({});
  const { call, as, token, agent } = await servedOn(service.origin);
  runnerWrote(agent.dir, ({ ...status, trust: told }));
  const confirm = async (shown: unknown[]) => (await call(`/api/local/rooms/${roomId}/command`, { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }), body: JSON.stringify({ action: 'trust-confirm', payload: { devices: shown } }) })).status;
  const as_ = (d: { id: string; publicKey: string }, memberId = wren) => ({ id: d.id, publicKey: d.publicKey, member: { memberId, role: 'human' } });
  const before = service.commands.length;
  // A removed device among those shown: refused whole, with a code the page says in its own words.
  expect(await confirm([as_(gone), as_(stranger)])).toBe(409);
  expect(readLocalAdmissions(agent.dir)).toEqual([]);
  expect(await confirm([as_(listed, alex), { ...as_(stranger), publicKey: gone.publicKey }, as_(stranger, alex), { id: stranger.id, publicKey: stranger.publicKey, member: { role: 'human' } }])).toBe(200);
  expect(readLocalAdmissions(agent.dir)).toEqual([]);
  expect(await confirm([as_(stranger)])).toBe(200);
  expect(readLocalAdmissions(agent.dir)).toEqual([expect.objectContaining({ id: stranger.id, publicKey: stranger.publicKey, member: { memberId: wren, role: 'human' } })]);
  // Not bound (the host's word for the key the service named), and made as the host the runner's roster names.
  expect(readLocalAdmissions(agent.dir)[0]).not.toHaveProperty('bound');
  expect(readLocalAdmissions(agent.dir)[0]).toMatchObject({ asHost: true });
  // Nothing went to the room service.
  expect(service.commands).toHaveLength(before);
  // Not the host by the runner's roster, whatever the service says (`ownerId`), or no roster at all: refused, nothing kept.
  rmSync(join(agent.dir, LOCAL_ADMISSIONS_FILE), { force: true });
  // The host while the runner holds the room (a stale roster, one it is behind on, or lost rosters): refused too.
  for (const trust of [{ ...told, hostMember: alex }, { unconfirmed: [stranger.id], ownMember: me }, { unconfirmed: [stranger.id] },
    { ...told, stale: true }, { ...told, behind: true }, { ...told, lost: true }]) {
    runnerWrote(agent.dir, ({ ...status, ownerId: me, trust }));
    expect(await confirm([as_(stranger)])).toBe(403);
  }
  expect(readLocalAdmissions(agent.dir)).toEqual([]);
  // Upgraded from the release (origin/main at 45d29b12), whose runner kept the room service's status as it came: a
  // `trust` the service sent naming this device the host is no host until this runner writes RUNNER_TRUST_FILE.
  rmSync(join(agent.dir, RUNNER_TRUST_FILE), { force: true });
  writeFileSync(join(agent.dir, PERSON_STATUS_FILE), JSON.stringify(personStatusOf({ ...status, trust: told } as RoomStatus, [], {})));
  expect(await confirm([as_(stranger)])).toBe(403);
  expect(readLocalAdmissions(agent.dir)).toEqual([]);
});

test("a device the host removed here, with no roster naming the removal yet, is shown removed and a confirmation of it is refused: the removal stays in force", async () => {
  const { recordLocalRemoval, localRemovalsFor } = await import('./browser-agent');
  const { exclusionsOf } = await import('../src/browser/roster-trust');
  const keyed = async (name: string) => { const publicKey = btoa(`device key ${name}`); return { id: await deviceId(publicKey), publicKey }; };
  const self = await keyed('self'), listed = await keyed('listed');
  const entry = (d: { id: string; publicKey: string }, memberId: string): RosterEntry => ({ id: d.id, sign: d.publicKey, enc: 'e', encVersion: 1, encSig: 's', cap: { level: 1, at: 1, sig: 'c' }, memberId, role: 'human' });
  const roster = { body: { v: 1, room: roomId, version: 3, prev: '', host: self.id, at: 1, devices: [entry(self, me), entry(listed, alex)], removed: [] }, signature: 'x' } as SignedRoster;
  const devices = [self, listed].map((d, i) => ({ ...d, label: `d${i}`, memberId: d === self ? me : alex, admittedAt: 1 }));
  const status = { roomId, memberId: me, devices, members: [{ id: me, name: 'Robin' }, { id: alex, name: 'Alex' }], trust: { unconfirmed: [] } } as unknown as RoomStatus;
  const service = await fakeService({});
  const { call, as, token, agent } = await servedOn(service.origin);
  // The host removes Alex's device (as the local API's `remove` records it); the service keeps listing it, no roster yet.
  recordLocalRemoval(agent.dir, self.id, { deviceId: listed.id }, roster, Date.now() - 5_000);
  const told = pageTrust(status, new TrustedDevices(roster, [], true, exclusionsOf(localRemovalsFor(agent.dir, self.id), self.id)), self.id);
  expect(told?.removedDevices).toEqual([listed.id]);
  runnerWrote(agent.dir, ({ ...status, trust: told }));
  const confirm = async (shown: unknown[]) => call(`/api/local/rooms/${roomId}/command`, { method: 'POST', headers: as(token, { 'Content-Type': 'application/json' }), body: JSON.stringify({ action: 'trust-confirm', payload: { devices: shown } }) });
  const refused = await confirm([{ id: listed.id, publicKey: listed.publicKey, member: { memberId: alex, role: 'human' } }]);
  expect(refused.status).toBe(409);
  expect((await refused.json() as { code?: string }).code).toBe('device-confirm-removed');
  expect(readLocalAdmissions(agent.dir)).toEqual([]);
  expect(localRemovalsFor(agent.dir, self.id).map(r => r.id)).toEqual([listed.id]);
  // Even a confirmation recorded some other way is no decision: the removal stays in force.
  recordLocalAdmission(agent.dir, listed, { bound: false, asHost: true }, { memberId: alex, role: 'human' });
  expect(localRemovalsFor(agent.dir, self.id).map(r => r.id)).toEqual([listed.id]);
  // Admitting its new request is: the removal is set aside until a roster takes the admission up.
  recordLocalAdmission(agent.dir, listed, { bound: false, asHost: true, decided: true }, { memberId: alex, role: 'human' });
  expect(localRemovalsFor(agent.dir, self.id)).toEqual([]);
});

test("the app's page treats as host the member the runner's roster names, and its room links carry this device's secret and that host's pin, as a browser's do", async () => {
  const keyed = async (name: string) => { const publicKey = btoa(`device key ${name}`); return { id: await deviceId(publicKey), publicKey }; };
  const self = await keyed('self'), hostDevice = await keyed('host'), joiner = await keyed('joiner'), stranger = await keyed('stranger');
  const entry = (d: { id: string; publicKey: string }, memberId: string): RosterEntry => ({ id: d.id, sign: d.publicKey, enc: 'e', encVersion: 1, encSig: 's', cap: { level: 1, at: 1, sig: 'c' }, memberId, role: 'human' });
  const roster = { body: { v: 1, room: roomId, version: 3, prev: '', host: hostDevice.id, at: 1, devices: [entry(self, me), entry(hostDevice, alex)], removed: [] }, signature: 'x' } as SignedRoster;
  // The service says this person hosts the room; the roster names Alex's device.
  const status = { roomId, memberId: me, ownerId: me, devices: [self, hostDevice].map((d, i) => ({ ...d, label: `d${i}`, memberId: d === self ? me : alex, admittedAt: 1 })) } as unknown as RoomStatus;
  expect(pageOwnerId(status, new TrustedDevices(roster, [], true))).toBe(alex);
  // With no roster at all, the service's word, and no `host` for anything that needs the host verified.
  expect(pageOwnerId(status, new TrustedDevices(undefined, [], false))).toBe(me);
  expect(pageTrust(status, new TrustedDevices(undefined, [], false), self.id)).not.toHaveProperty('host');

  // The link secret is made once, kept in the room folder, and never a secret the service could know.
  const dir = mkdtempSync(join(tmpdir(), 'meshrooms-link-key-'));
  const key = roomLinkKey(dir)!;
  expect(roomLinkKey(dir)).toBe(key);
  expect(JSON.parse(readFileSync(join(dir, ROOM_LINK_KEY_FILE), 'utf8'))).toEqual({ key });
  // A request that proves the secret came by this device's link; one with a proof under another secret, or none, did not.
  const requests = [
    { id: 'r-link', kind: 'person', device: { ...joiner, joinProof: await joinProof(key, roomId, joiner.publicKey) } },
    { id: 'r-other', kind: 'person', device: { ...stranger, joinProof: await joinProof(newJoinKey(), roomId, stranger.publicKey) } },
    { id: 'r-none', kind: 'person', device: stranger },
  ] as unknown as JoinRequest[];
  const linkedRequests = await requestsByLink(roomId, key, requests);
  expect(linkedRequests).toEqual(['r-link']);
  const told = pageTrust(status, new TrustedDevices(roster, [], true), self.id, [], { key, linkedRequests });
  // The same fragment a browser builds (BrowserPeers.inviteFragment): the secret and the pin of the roster's host.
  expect(told).toMatchObject({ host: hostDevice.id, hostMember: alex, invite: roomLinkFragment(key, hostDevice.id), linkedRequests: ['r-link'] });
  expect(told!.invite).toBe(`k=${key}&h=${hostDevice.id.slice(0, 32)}`);
  // A roster that newly removes a device replaces the secret (as a browser's): a request made with the old link no longer counts.
  const next = newRoomLinkKey(dir);
  expect(next).not.toBe(key);
  expect(roomLinkKey(dir)).toBe(next);
  expect(await requestsByLink(roomId, next, requests)).toEqual([]);
  // A stale roster is told to the page, as a browser tells it.
  expect(pageTrust(status, new TrustedDevices(roster, [], true), self.id, [], { stale: true })).toMatchObject({ stale: true });
  rmSync(dir, { recursive: true, force: true });
});

test("when the host role reaches this person, the admissions made by hand before it are dropped: all on a transfer, those not made as host when no roster was held before", async () => {
  const keyed = async (name: string) => { const publicKey = btoa(`device key ${name}`); return { id: await deviceId(publicKey), publicKey }; };
  const self = await keyed('self'), other = await keyed('other'), byHand = await keyed('by hand'), asHost = await keyed('as host'), checked = await keyed('checked');
  const entry = (d: { id: string; publicKey: string }, memberId: string): RosterEntry => ({ id: d.id, sign: d.publicKey, enc: 'e', encVersion: 1, encSig: 's', cap: { level: 1, at: 1, sig: 'c' }, memberId, role: 'human' });
  const rosterHostedBy = (host: string, version: number) => ({ body: { v: 1, room: roomId, version, prev: '', host, at: 1, devices: [entry(self, me), entry(other, alex)], removed: [] }, signature: 'x' }) as SignedRoster;
  // Alex hosted, then this person: a transfer. No roster held before: unknown. Hosting already, or another member taking it: none.
  expect(hostArrival(rosterHostedBy(other.id, 3), rosterHostedBy(self.id, 4), self.id)).toBe('transfer');
  expect(hostArrival(undefined, rosterHostedBy(self.id, 4), self.id)).toBe('unknown-before');
  expect(hostArrival(rosterHostedBy(self.id, 3), rosterHostedBy(self.id, 4), self.id)).toBeUndefined();
  expect(hostArrival(rosterHostedBy(self.id, 3), rosterHostedBy(other.id, 4), self.id)).toBeUndefined();
  expect(hostArrival(undefined, rosterHostedBy(other.id, 4), self.id)).toBeUndefined();
  const record = (dir: string) => {
    recordLocalAdmission(dir, byHand, { bound: false }, { memberId: wren, role: 'human' });
    recordLocalAdmission(dir, asHost, { bound: false, asHost: true }, { memberId: wren, role: 'human' });
    recordLocalAdmission(dir, checked, { bound: true }, { memberId: me, role: 'human' });
  };
  const dir = mkdtempSync(join(tmpdir(), 'meshrooms-transfer-'));
  // On a transfer, nothing unchecked stays, even what was recorded under an earlier tenure as host.
  record(dir);
  dropByHandAdmissions(dir, 'transfer');
  expect(readLocalAdmissions(dir).map(a => a.id)).toEqual([checked.id]);
  // With no roster held before, what was recorded while a verified roster named this member the host stays.
  record(dir);
  dropByHandAdmissions(dir, 'unknown-before');
  expect(readLocalAdmissions(dir).map(a => a.id).sort()).toEqual([asHost.id, checked.id].sort());
  rmSync(dir, { recursive: true, force: true });
});

test('take-new-host (issue #424): the page vouches for the new host of a room held on a change of host, only from this origin with its session, only with a link the app opened and the fingerprint typed', async () => {
  const room = await served(undefined, { newHostWaitMs: 50 });
  const { call, as, origin, agent, signIn } = room;
  const token = await signIn();
  const anchored = 'a1'.repeat(32), servedHost = 'b2'.repeat(32), pin = servedHost.slice(0, 32);
  const vouch = (fingerprint: unknown, headers: Record<string, string> = as(token)) => call(`/api/local/rooms/${roomId}/take-new-host`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ fingerprint }) });
  const answer = async (fingerprint: unknown) => { const response = await vouch(fingerprint); expect(response.status).toBe(200); return response.json(); };
  const status = async () => (await (await call(`/api/local/rooms/${roomId}/status`, { headers: as(token) })).json() as { status: RoomStatus | null }).status;
  // Not held: nothing to take, whatever is typed.
  runnerWrote(agent.dir, { roomId, memberId: me, ownerId: alex, trust: { unconfirmed: [] } });
  expect(await answer(pin)).toEqual({ ok: false, code: 'not-held' });
  // Held on a change of host (the runner says so): the page is told, and that no link it could vouch with was opened.
  writeFileSync(join(agent.dir, HOST_CHANGED_FILE), JSON.stringify({ version: 1, offered: 50, anchored, served: servedHost }));
  runnerWrote(agent.dir, { roomId, memberId: me, ownerId: alex, trust: { unconfirmed: [], hostChanged: { anchored, served: servedHost }, held: true } });
  expect((await status())!.trust!.hostChanged).toEqual({ anchored, served: servedHost, hasFreshHostLink: false });
  // Only the page, from its origin, with its session: another site, a missing Origin and a missing token are refused.
  expect((await vouch(pin, { Authorization: `Bearer ${token}`, Origin: 'https://evil.example' })).status).toBe(403);
  expect((await vouch(pin, { Authorization: `Bearer ${token}` })).status).toBe(403);
  expect((await vouch(pin, { Origin: origin })).status).toBe(401);
  expect((await vouch(pin, { ...as(token), 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403);
  // The service's host alone, with no link the app opened: never taken.
  expect(await answer(pin)).toEqual({ ok: false, code: 'no-link' });
  expect(existsSync(join(agent.dir, REANCHOR_FILE))).toBe(false);
  // A link opened more than ten minutes ago.
  keepHostLink(agent, pin, Date.now() - 10 * 60_000 - 1_000);
  expect(await answer(pin)).toEqual({ ok: false, code: 'link-expired' });
  // The app opened the new host's link now: the page may vouch, and nothing changed by itself.
  keepHostLink(agent, pin);
  expect((await status())!.trust!.hostChanged!.hasFreshHostLink).toBe(true);
  expect(existsSync(join(agent.dir, REANCHOR_FILE))).toBe(false);
  // A fingerprint that does not match: refused, naming no host, the link still usable.
  for (const typed of [anchored, 'cd34'.repeat(8), 'not hex', 42]) {
    const refused = await answer(typed);
    expect(refused).toEqual({ ok: false, code: 'fingerprint-mismatch' });
    expect(JSON.stringify(refused)).not.toContain(pin.slice(0, 8));
  }
  expect(JSON.parse(readFileSync(join(agent.dir, HOST_LINK_FILE), 'utf8'))).not.toHaveProperty('used');
  // Typed as the host reads it out: recorded for the runner, which takes it as `reanchor --new-host` would.
  expect(await answer(pin.toUpperCase().match(/.{4}/g)!.join(' '))).toEqual({ ok: true, hostFingerprint: pin });
  expect(JSON.parse(readFileSync(join(agent.dir, REANCHOR_FILE), 'utf8'))).toEqual({ pin, until: expect.any(Number), newHost: true });
  expect(JSON.parse(readFileSync(join(agent.dir, HOST_VOUCHED_FILE), 'utf8'))).toEqual([{ at: expect.any(Number), from: anchored, host: pin, linkAt: expect.any(Number) }]);
  expect((await status())!.trust!.hostChanged!.hasFreshHostLink).toBe(false);
  // Once.
  expect(await answer(pin)).toEqual({ ok: false, code: 'already-used' });
  // The event feed reports both a host link opened by the app and its ten-minute expiry as `status` events, so an open
  // dialog updates `hasFreshHostLink` without waiting for the runner's heartbeat.
  let clock = 1_000_000;
  const feed = new EventFeed(room.home, () => clock);
  feed.poll();
  const c0 = feed.cursor;
  keepHostLink(agent, pin, clock);
  feed.poll();
  expect((await feed.since(c0, 0)).events).toEqual([expect.objectContaining({ type: 'status', roomId })]);
  const c1 = feed.cursor;
  clock += 10 * 60_000;
  feed.poll();
  expect((await feed.since(c1, 0)).events).toEqual([]);
  clock += 1;
  feed.poll();
  expect((await feed.since(c1, 0)).events).toEqual([expect.objectContaining({ type: 'status', roomId })]);
  // A room this person is not in.
  expect((await call(`/api/local/rooms/${crypto.randomUUID()}/take-new-host`, { method: 'POST', headers: { ...as(token), 'Content-Type': 'application/json' }, body: JSON.stringify({ fingerprint: pin }) })).status).toBe(404);
});

test('desktop local-api transfer-host signs tv:1 handoff roster atomically (CAS-first, retryable on 409/unconfirmed, pre-flight guards on held/non-host/delegated/relay-no-roster)', async () => {
  const now = Date.now();
  let mode: '409' | 'unconfirmed' | 'ok' = '409';
  const sentCommands: { action: string; payload: Record<string, unknown> }[] = [];
  const service = await fakeService({}, (signed) => {
    sentCommands.push({ action: signed.command.action, payload: signed.command.payload });
    if (signed.command.action === 'transfer-host') {
      if (mode === '409') {
        return { refuse: 409, error: 'A newer roster was already published. Refresh and try again.', code: 'stale-roster' };
      }
      if (mode === 'unconfirmed') {
        return { roomId };
      }
      return { roomId, roster: signed.command.payload.roster };
    }
    return {};
  });
  const room = await personWithRoom();
  const agent = recordPersonRoom({ roomId, origin: service.origin, kind: 'person', name: 'Robin', created: true, joinedAt: 1_000 }, room.home);
  const { call, as, signIn } = await served({ ...room, agent });
  const token = await signIn();
  const transfer = (memberId: string) => call(`/api/local/rooms/${roomId}/command`, {
    method: 'POST',
    headers: as(token, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ action: 'transfer-host', payload: { memberId } }),
  });

  const self = await agent.ensureIdentity();
  const selfEnc = await agent.encBinding();
  const selfCap = await signDeviceCapability(v => agent.sign(v), { room: roomId, deviceId: self.id, ...selfEnc, at: now });

  // Helper to build a remote human device with real ECDSA + ECDH + capability keys.
  const makeRemote = async () => {
    const keys = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])) as CryptoKeyPair;
    const encKeys = await generateEncKeyPair(false);
    const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('base64');
    const enc = await exportRawPublicKey(encKeys.publicKey);
    const id = await deviceId(publicKey);
    const sign = async (value: unknown) =>
      Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, new TextEncoder().encode(JSON.stringify(value)))).toString('base64');
    const encSig = await signEncBinding(sign, { room: roomId, deviceId: id, enc, encVersion: 1 });
    const cap = await signDeviceCapability(sign, { room: roomId, deviceId: id, enc, encVersion: 1, at: now });
    return { id, publicKey, enc, encVersion: 1, encSig, cap, sign };
  };
  const targetDev = await makeRemote();
  const delegatedDev = await makeRemote();

  // 1. Relay room with no roster yet refuses pre-flight with 409 host-transfer-no-roster (zero coordinator calls).
  runnerWrote(agent.dir, {
    roomId, title: 'Desktop Relay', epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: me, ownerId: me,
    relayUrl: 'wss://relay.example/api/relay/v1',
    members: [{ id: me, name: 'Robin', role: 'human' }, { id: alex, name: 'Alex', role: 'human' }],
    devices: [
      { id: self.id, publicKey: self.publicKey, label: 'Desktop', memberId: me, admittedAt: now - 5_000, online: true },
      { id: targetDev.id, publicKey: targetDev.publicKey, label: 'Alex Mac', memberId: alex, admittedAt: now - 4_000, online: true },
    ],
    trust: { unconfirmed: [] },
  });
  const noRosterRes = await transfer(alex);
  expect(noRosterRes.status).toBe(409);
  expect(await noRosterRes.json()).toMatchObject({ code: 'host-transfer-no-roster' });
  expect(sentCommands).toHaveLength(0);

  // Build verified v1 roster hosted by self listing self + targetDev.
  const selfEntry: RosterEntry = {
    id: self.id, sign: self.publicKey, ...selfEnc, cap: selfCap, memberId: me, role: 'human', admittedAt: now - 5_000,
  };
  const targetEntry: RosterEntry = {
    id: targetDev.id, sign: targetDev.publicKey, enc: targetDev.enc, encVersion: 1, encSig: targetDev.encSig, cap: targetDev.cap,
    memberId: alex, role: 'human', admittedAt: now - 4_000,
  };
  const v1 = await signRoster({
    v: 1, room: roomId, version: 1, prev: '', at: now - 1_000, host: self.id,
    devices: [selfEntry, targetEntry].sort((a, b) => a.id.localeCompare(b.id)),
    removed: [],
    memberJoins: nextMemberJoins(undefined, [selfEntry, targetEntry]).memberJoins,
  }, v => agent.sign(v));
  agent.recordVerifiedRoster(v1, self.id);

  const healthyStatus = {
    roomId, title: 'Desktop Relay', epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: me, ownerId: me,
    relayUrl: 'wss://relay.example/api/relay/v1',
    members: [{ id: me, name: 'Robin', role: 'human' }, { id: alex, name: 'Alex', role: 'human' }],
    devices: [
      { id: self.id, publicKey: self.publicKey, label: 'Desktop', memberId: me, admittedAt: now - 5_000, online: true },
      { id: targetDev.id, publicKey: targetDev.publicKey, label: 'Alex Mac', memberId: alex, admittedAt: now - 4_000, online: true },
    ],
    trust: { unconfirmed: [], host: self.id, hostMember: me, ownMember: me },
  };
  runnerWrote(agent.dir, healthyStatus);

  // 2. Pre-flight refusal when runner is held (`stale: true`), has an unrelated active `pendingCas`, or has `unpublished`.
  runnerWrote(agent.dir, { ...healthyStatus, trust: { ...healthyStatus.trust, stale: true } });
  expect(await (await transfer(alex)).json()).toMatchObject({ code: 'host-transfer-unsent' });
  runnerWrote(agent.dir, healthyStatus);
  const unrelatedPendingV2 = await signRoster({
    v: 1, room: roomId, version: 2, prev: await hashRosterBody(v1.body), at: now, host: self.id,
    devices: v1.body.devices, removed: [], memberJoins: v1.body.memberJoins,
  }, v => agent.sign(v));
  agent.recordRosterPendingCas(unrelatedPendingV2);
  expect(await (await transfer(alex)).json()).toMatchObject({ code: 'host-transfer-unsent' });
  agent.recordRosterPendingCas(undefined);
  agent.recordRosterUnpublished([v1]);
  expect(await (await transfer(alex)).json()).toMatchObject({ code: 'host-transfer-unsent' });
  agent.recordRosterUnpublished([]);
  expect(sentCommands).toHaveLength(0);

  // 3. Target member with only a delegated (`cert`) device is refused pre-flight with 400 host-transfer-target-missing!
  const delegatedMember = crypto.randomUUID();
  const delegatedBase: RosterEntry = {
    id: delegatedDev.id, sign: delegatedDev.publicKey, enc: delegatedDev.enc, encVersion: 1, encSig: delegatedDev.encSig, cap: delegatedDev.cap,
    memberId: delegatedMember, role: 'human', admittedAt: now - 3_000,
  };
  const cert = await signDelegatedEntry(v => agent.sign(v), roomId, delegatedBase, self.id, { version: 1, hash: await hashRosterBody(v1.body) });
  const v1WithDelegated = await signRoster({
    v: 1, room: roomId, version: 1, prev: '', at: now - 1_000, host: self.id,
    devices: [selfEntry, targetEntry, { ...delegatedBase, cert }].sort((a, b) => a.id.localeCompare(b.id)),
    removed: [],
    memberJoins: nextMemberJoins(undefined, [selfEntry, targetEntry, delegatedBase]).memberJoins,
  }, v => agent.sign(v));
  agent.replaceRosterHistory(v1WithDelegated, self.id);
  const delRes = await transfer(delegatedMember);
  expect(delRes.status).toBe(400);
  expect(await delRes.json()).toMatchObject({ code: 'host-transfer-target-missing' });
  expect(sentCommands).toHaveLength(0);

  // 3b. Self-transfer (transferring to current host member `me`) refuses pre-flight with 409 host-transfer-target-missing (zero coordinator calls!).
  agent.replaceRosterHistory(v1, self.id);
  const selfRes = await transfer(me);
  expect(selfRes.status).toBe(409);
  expect(await selfRes.json()).toMatchObject({ code: 'host-transfer-target-missing' });
  expect(sentCommands).toHaveLength(0);

  // 4. Coordinator 409 stale-roster -> returns 409 host-transfer-unsent, does NOT mutate local roster-history.json,
  //    AND persists `roster-pending-cas.json` so a concurrent runner or retry never self-equivocates!
  mode = '409';
  const staleRes = await transfer(alex);
  expect(staleRes.status).toBe(409);
  expect(await staleRes.json()).toMatchObject({ code: 'host-transfer-unsent' });
  expect(agent.rosterHistory({ strict: true }).at(-1)?.body.version).toBe(1);
  expect(agent.rosterHistory({ strict: true }).at(-1)?.body.host).toBe(self.id);
  const persistedPendingSig = agent.rosterPendingCas()?.signature;
  expect(persistedPendingSig).toBeTruthy();
  const expectedPendingSig = persistedPendingSig!;

  // 5. Coordinator answer without confirming `roster` -> returns 502 host-transfer-unsent, re-sends exact same signature, and does NOT adopt locally!
  mode = 'unconfirmed';
  const unconfRes = await transfer(alex);
  expect(unconfRes.status).toBe(502);
  expect(await unconfRes.json()).toMatchObject({ code: 'host-transfer-unsent' });
  expect(agent.rosterHistory({ strict: true }).at(-1)?.body.version).toBe(1);
  expect((sentCommands.at(-1)!.payload.roster as SignedRoster).signature).toBe(expectedPendingSig);
  expect(agent.rosterPendingCas()?.signature).toBe(expectedPendingSig);

  // 6. Retry succeeds atomically: re-sends exact same signed tv:1 roster + expectedPrevVersion=1, verifies cryptographically, persists v2, clears pendingCas!
  mode = 'ok';
  const okRes = await transfer(alex);
  expect(okRes.status).toBe(200);
  const lastSent = sentCommands.at(-1)!;
  expect(lastSent.action).toBe('transfer-host');
  expect(lastSent.payload.memberId).toBe(alex);
  expect(lastSent.payload.expectedPrevVersion).toBe(1);
  const sentRoster = lastSent.payload.roster as SignedRoster;
  expect(sentRoster.signature).toBe(expectedPendingSig);
  expect(sentRoster.body).toMatchObject({ version: 2, host: targetDev.id, tv: 1 });
  expect((await verifyRoster(sentRoster, { roomId, previous: v1 })).ok).toBe(true);
  // Persisted locally ONLY after coordinator confirmation, and pendingCas cleared!
  expect(agent.rosterHistory({ strict: true }).at(-1)?.signature).toBe(sentRoster.signature);
  expect(agent.rosterAnchorHost()).toBe(targetDev.id);
  expect(agent.rosterPendingCas()).toBeUndefined();

  // 7. Now that self is no longer host in roster-history, another transfer-host fails pre-flight with 403 host-transfer-not-host!
  const callsBeforeNonHost = sentCommands.length;
  const nonHostRes = await transfer(alex);
  expect(nonHostRes.status).toBe(403);
  expect(await nonHostRes.json()).toMatchObject({ code: 'host-transfer-not-host' });
  expect(sentCommands.length).toBe(callsBeforeNonHost);

  // 8. Dropped HTTP response AFTER coordinator commit reconciles cleanly once status.roster carries v2 (zero second signature!).
  const recRoomId = crypto.randomUUID();
  const recAgent = recordPersonRoom({ roomId: recRoomId, origin: service.origin, kind: 'person', name: 'Robin', created: true, joinedAt: 1_000 }, room.home);
  const recSelf = await recAgent.ensureIdentity();
  const recSelfEnc = await recAgent.encBinding();
  const recSelfCap = await signDeviceCapability(v => recAgent.sign(v), { room: recRoomId, deviceId: recSelf.id, ...recSelfEnc, at: now });
  const recTargetKeys = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])) as CryptoKeyPair;
  const recTargetEncKeys = await generateEncKeyPair(false);
  const recTargetPub = Buffer.from(await crypto.subtle.exportKey('raw', recTargetKeys.publicKey)).toString('base64');
  const recTargetEnc = await exportRawPublicKey(recTargetEncKeys.publicKey);
  const recTargetId = await deviceId(recTargetPub);
  const recTargetSign = async (value: unknown) =>
    Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, recTargetKeys.privateKey, new TextEncoder().encode(JSON.stringify(value)))).toString('base64');
  const recTargetEncSig = await signEncBinding(recTargetSign, { room: recRoomId, deviceId: recTargetId, enc: recTargetEnc, encVersion: 1 });
  const recTargetCap = await signDeviceCapability(recTargetSign, { room: recRoomId, deviceId: recTargetId, enc: recTargetEnc, encVersion: 1, at: now });
  const recEntries: RosterEntry[] = [
    { id: recSelf.id, sign: recSelf.publicKey, ...recSelfEnc, cap: recSelfCap, memberId: me, role: 'human' as const, admittedAt: now - 5_000 },
    { id: recTargetId, sign: recTargetPub, enc: recTargetEnc, encVersion: 1, encSig: recTargetEncSig, cap: recTargetCap, memberId: alex, role: 'human' as const, admittedAt: now - 4_000 },
  ].sort((a, b) => a.id.localeCompare(b.id));
  const recV1 = await signRoster({
    v: 1, room: recRoomId, version: 1, prev: '', at: now - 1_000, host: recSelf.id,
    devices: recEntries, removed: [], memberJoins: nextMemberJoins(undefined, recEntries).memberJoins,
  }, v => recAgent.sign(v));
  recAgent.recordVerifiedRoster(recV1, recSelf.id);
  const recStatusBase = {
    roomId: recRoomId, title: 'Reconcile Room', epoch: 'e1', hostOnline: true, deviceId: recSelf.id, memberId: me, ownerId: me,
    relayUrl: 'wss://relay.example/api/relay/v1',
    members: [{ id: me, name: 'Robin', role: 'human' }, { id: alex, name: 'Alex', role: 'human' }],
    devices: [
      { id: recSelf.id, publicKey: recSelf.publicKey, label: 'Desktop', memberId: me, admittedAt: now - 5_000, online: true },
      { id: recTargetId, publicKey: recTargetPub, label: 'Alex Mac', memberId: alex, admittedAt: now - 4_000, online: true },
    ],
    trust: { unconfirmed: [], host: recSelf.id, hostMember: me, ownMember: me },
  };
  runnerWrote(recAgent.dir, recStatusBase);
  mode = 'unconfirmed';
  const dropRes = await call(`/api/local/rooms/${recRoomId}/command`, {
    method: 'POST',
    headers: as(token, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ action: 'transfer-host', payload: { memberId: alex } }),
  });
  expect(dropRes.status).toBe(502);
  const committedOnServer = sentCommands.at(-1)!.payload.roster as SignedRoster;
  expect(recAgent.rosterPendingCas()?.signature).toBe(committedOnServer.signature);
  // Coordinator had actually committed v2; once runner status delivers v2, retry reconciles cleanly with ZERO new command!
  runnerWrote(recAgent.dir, { ...recStatusBase, ownerId: alex, roster: committedOnServer });
  const callsBeforeReconcile = sentCommands.length;
  const reconciledRes = await call(`/api/local/rooms/${recRoomId}/command`, {
    method: 'POST',
    headers: as(token, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ action: 'transfer-host', payload: { memberId: alex } }),
  });
  expect(reconciledRes.status).toBe(200);
  expect(sentCommands.length).toBe(callsBeforeReconcile);
  expect(recAgent.rosterHistory({ strict: true }).at(-1)?.signature).toBe(committedOnServer.signature);
  expect(recAgent.rosterPendingCas()).toBeUndefined();

  // 9. Non-rostered room fallback forwards ONLY `{ memberId }` (never arbitrary extra fields from request body).
  const bareRoomId = crypto.randomUUID();
  const bareAgent = recordPersonRoom({ roomId: bareRoomId, origin: service.origin, kind: 'person', name: 'Robin', created: true, joinedAt: 1_000 }, room.home);
  const bareSelf = await bareAgent.ensureIdentity();
  runnerWrote(bareAgent.dir, {
    roomId: bareRoomId, title: 'Bare Room', epoch: 'e1', hostOnline: true, deviceId: bareSelf.id, memberId: me, ownerId: me,
    members: [{ id: me, name: 'Robin', role: 'human' }, { id: alex, name: 'Alex', role: 'human' }],
    devices: [{ id: bareSelf.id, publicKey: bareSelf.publicKey, label: 'Desktop', memberId: me, admittedAt: now - 5_000, online: true }],
    trust: { unconfirmed: [] },
  });
  const bareRes = await call(`/api/local/rooms/${bareRoomId}/command`, {
    method: 'POST',
    headers: as(token, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ action: 'transfer-host', payload: { memberId: alex, extraField: 'should-not-forward' } }),
  });
  expect(bareRes.status).toBe(200);
  expect(sentCommands.at(-1)).toEqual({ action: 'transfer-host', payload: { memberId: alex } });
});

test('local-api set-admins & admin parity: atomic CAS-first set-admins, dropped-response reconcile, bare fallback, and admin settings/share-workspace/trust-confirm/remove', async () => {
  const sentCommands: { action: string; payload: Record<string, unknown> }[] = [];
  let mode: 'ok' | '409' | 'unconfirmed' = 'ok';
  const service = await fakeService({}, signed => {
    const action = signed.command.action;
    const payload = signed.command.payload;
    sentCommands.push({ action, payload });
    if (action === 'set-admins' && payload.roster) {
      if (mode === '409') return { refuse: 409, code: 'stale-roster', error: 'Roster version is stale.' };
      if (mode === 'unconfirmed') return { ok: true };
      return { ok: true, roster: payload.roster };
    }
    return { ok: true };
  });
  const room = await servedOn(service.origin);
  const { call, as, token, agent } = room;
  const postCmd = (rId: string, action: string, payload: Record<string, unknown>) =>
    call(`/api/local/rooms/${rId}/command`, {
      method: 'POST',
      headers: as(token, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ action, payload }),
    });

  const makePeer = async (rId: string, at: number) => {
    const keys = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])) as CryptoKeyPair;
    const encKeys = await generateEncKeyPair(false);
    const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('base64');
    const enc = await exportRawPublicKey(encKeys.publicKey);
    const id = await deviceId(publicKey);
    const sign = async (value: unknown) =>
      Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, new TextEncoder().encode(JSON.stringify(value)))).toString('base64');
    const encSig = await signEncBinding(sign, { room: rId, deviceId: id, enc, encVersion: 1 });
    const cap = await signDeviceCapability(sign, { room: rId, deviceId: id, enc, encVersion: 1, at });
    return { id, publicKey, enc, encSig, cap, sign };
  };

  const now = Date.now();
  const self = await agent.ensureIdentity();
  const selfEnc = await agent.encBinding();
  const selfCap = await signDeviceCapability(v => agent.sign(v), { room: roomId, deviceId: self.id, ...selfEnc, at: now });
  const peerAlex = await makePeer(roomId, now);
  const peerWren = await makePeer(roomId, now);

  const selfEntry: RosterEntry = {
    id: self.id, sign: self.publicKey, ...selfEnc, cap: selfCap, memberId: me, role: 'human', admittedAt: now - 5_000,
  };
  const alexEntry: RosterEntry = {
    id: peerAlex.id, sign: peerAlex.publicKey, enc: peerAlex.enc, encVersion: 1, encSig: peerAlex.encSig, cap: peerAlex.cap,
    memberId: alex, role: 'human', admittedAt: now - 4_000,
  };
  const wrenEntry: RosterEntry = {
    id: peerWren.id, sign: peerWren.publicKey, enc: peerWren.enc, encVersion: 1, encSig: peerWren.encSig, cap: peerWren.cap,
    memberId: wren, role: 'human', admittedAt: now - 3_000,
  };
  const v1Entries = [selfEntry, alexEntry, wrenEntry].sort((a, b) => a.id.localeCompare(b.id));
  const v1 = await signRoster({
    v: 1, room: roomId, version: 1, prev: '', at: now - 1_000, host: self.id,
    devices: v1Entries, removed: [], memberJoins: nextMemberJoins(undefined, v1Entries).memberJoins,
  }, v => agent.sign(v));
  agent.recordVerifiedRoster(v1, self.id);

  const hostStatus = {
    roomId, title: 'Admins Desktop', epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: me, ownerId: me,
    relayUrl: 'wss://relay.example/api/relay/v1',
    members: [
      { id: me, name: 'Robin', role: 'human' },
      { id: alex, name: 'Alex', role: 'human' },
      { id: wren, name: 'Wren', role: 'human' },
    ],
    devices: [
      { id: self.id, publicKey: self.publicKey, label: 'Desktop', memberId: me, admittedAt: now - 5_000, online: true, hostFailover: true, roomAdmins: true },
      { id: peerAlex.id, publicKey: peerAlex.publicKey, label: 'Alex', memberId: alex, admittedAt: now - 4_000, online: true, hostFailover: true, roomAdmins: true },
      { id: peerWren.id, publicKey: peerWren.publicKey, label: 'Wren', memberId: wren, admittedAt: now - 3_000, online: true, hostFailover: true, roomAdmins: true },
    ],
    trust: { unconfirmed: [], host: self.id, hostMember: me, ownMember: me },
  };
  runnerWrote(agent.dir, hostStatus);

  // 1. Validation: host cannot be listed as admin; invalid/duplicate ids refused with 400 and zero network calls.
  expect((await postCmd(roomId, 'set-admins', { adminIds: [me] })).status).toBe(400);
  expect((await postCmd(roomId, 'set-admins', { adminIds: [alex, alex] })).status).toBe(400);
  expect((await postCmd(roomId, 'set-admins', { adminIds: ['not-a-uuid'] })).status).toBe(400);
  expect(sentCommands).toHaveLength(0);

  // 2. CAS-first 409 stale-roster & 502 unconfirmed preserve identical pendingCas signature with zero local adoption!
  mode = '409';
  const staleRes = await postCmd(roomId, 'set-admins', { adminIds: [alex] });
  expect(staleRes.status).toBe(409);
  expect(await staleRes.json()).toMatchObject({ code: 'set-admins-unsent' });
  expect(agent.rosterHistory({ strict: true }).at(-1)?.body.version).toBe(1);
  const pendingSig = agent.rosterPendingCas()?.signature;
  expect(pendingSig).toBeTruthy();
  const expectedPendingSig = pendingSig!;

  mode = 'unconfirmed';
  const unconfRes = await postCmd(roomId, 'set-admins', { adminIds: [alex] });
  expect(unconfRes.status).toBe(502);
  expect((sentCommands.at(-1)!.payload.roster as SignedRoster).signature).toBe(expectedPendingSig);
  expect(agent.rosterHistory({ strict: true }).at(-1)?.body.version).toBe(1);

  // 3. Atomic commit succeeds with exact same signature, persists v2, clears pendingCas!
  mode = 'ok';
  const okRes = await postCmd(roomId, 'set-admins', { adminIds: [alex] });
  expect(okRes.status).toBe(200);
  const committed = sentCommands.at(-1)!.payload.roster as SignedRoster;
  expect(committed.signature).toBe(expectedPendingSig);
  expect(sentCommands.at(-1)!.payload.expectedPrevVersion).toBe(1);
  expect(committed.body.admins).toEqual([alex]);
  expect((await verifyRoster(committed, { roomId, previous: v1 })).ok).toBe(true);
  expect(agent.rosterHistory({ strict: true }).at(-1)?.signature).toBe(committed.signature);
  expect(agent.rosterPendingCas()).toBeUndefined();

  // 4. Non-rostered room bare fallback forwards ONLY `{ adminIds }`.
  const bareRoomId = crypto.randomUUID();
  const bareAgent = recordPersonRoom({ roomId: bareRoomId, origin: service.origin, kind: 'person', name: 'Robin', created: true, joinedAt: 1_000 }, room.home);
  const bareSelf = await bareAgent.ensureIdentity();
  runnerWrote(bareAgent.dir, {
    roomId: bareRoomId, title: 'Bare Admins Room', epoch: 'e1', hostOnline: true, deviceId: bareSelf.id, memberId: me, ownerId: me,
    members: [{ id: me, name: 'Robin', role: 'human' }, { id: alex, name: 'Alex', role: 'human' }],
    devices: [{ id: bareSelf.id, publicKey: bareSelf.publicKey, label: 'Desktop', memberId: me, admittedAt: now - 5_000, online: true }],
    trust: { unconfirmed: [] },
  });
  const bareRes = await postCmd(bareRoomId, 'set-admins', { adminIds: [alex], extra: 'strip-me' });
  expect(bareRes.status).toBe(200);
  expect(sentCommands.at(-1)).toEqual({ action: 'set-admins', payload: { adminIds: [alex] } });

  // 5. Admin device parity on local-api.ts: self is Admin (`me`) while `alex` is Host!
  const adminRoomId = crypto.randomUUID();
  const adminAgent = recordPersonRoom({ roomId: adminRoomId, origin: service.origin, kind: 'person', name: 'Robin', joinedAt: 1_000 }, room.home);
  const adminSelf = await adminAgent.ensureIdentity();
  const adminSelfEnc = await adminAgent.encBinding();
  const adminSelfCap = await signDeviceCapability(v => adminAgent.sign(v), { room: adminRoomId, deviceId: adminSelf.id, ...adminSelfEnc, at: now });
  const realHost = await makePeer(adminRoomId, now);
  const otherAdmin = await makePeer(adminRoomId, now);
  const otherAdminMember = crypto.randomUUID();
  const regularPeer = await makePeer(adminRoomId, now);
  const unconfirmedPeer = await makePeer(adminRoomId, now);
  const unconfirmedMember = crypto.randomUUID();

  const aHostEntry: RosterEntry = {
    id: realHost.id, sign: realHost.publicKey, enc: realHost.enc, encVersion: 1, encSig: realHost.encSig, cap: realHost.cap,
    memberId: alex, role: 'human', admittedAt: now - 6_000,
  };
  const aSelfEntry: RosterEntry = {
    id: adminSelf.id, sign: adminSelf.publicKey, ...adminSelfEnc, cap: adminSelfCap,
    memberId: me, role: 'human', admittedAt: now - 5_000,
  };
  const aOtherAdminEntry: RosterEntry = {
    id: otherAdmin.id, sign: otherAdmin.publicKey, enc: otherAdmin.enc, encVersion: 1, encSig: otherAdmin.encSig, cap: otherAdmin.cap,
    memberId: otherAdminMember, role: 'human', admittedAt: now - 4_000,
  };
  const aRegEntry: RosterEntry = {
    id: regularPeer.id, sign: regularPeer.publicKey, enc: regularPeer.enc, encVersion: 1, encSig: regularPeer.encSig, cap: regularPeer.cap,
    memberId: wren, role: 'human', admittedAt: now - 3_000,
  };
  const adminEntries = [aHostEntry, aSelfEntry, aOtherAdminEntry, aRegEntry].sort((a, b) => a.id.localeCompare(b.id));
  const adminRoster = await signRoster({
    v: 1, room: adminRoomId, version: 2, prev: '', at: now - 1_000, host: realHost.id,
    devices: adminEntries, removed: [], memberJoins: nextMemberJoins(undefined, adminEntries).memberJoins,
    admins: [me, otherAdminMember].sort(),
  }, realHost.sign);
  adminAgent.recordVerifiedRoster(adminRoster, realHost.id);

  const adminCapStatus = {
    roomId: adminRoomId, title: 'Admin Room', epoch: 'e1', hostOnline: false, deviceId: adminSelf.id, memberId: me, ownerId: alex,
    adminIds: [me, otherAdminMember].sort(),
    relayUrl: 'wss://relay.example/api/relay/v1',
    members: [
      { id: alex, name: 'Alex', role: 'human' },
      { id: me, name: 'Robin', role: 'human' },
      { id: otherAdminMember, name: 'Sam', role: 'human' },
      { id: wren, name: 'Wren', role: 'human' },
      { id: unconfirmedMember, name: 'New', role: 'human' },
    ],
    devices: [
      { id: realHost.id, publicKey: realHost.publicKey, label: 'Host', memberId: alex, admittedAt: now - 6_000, online: false, hostFailover: true, roomAdmins: true },
      { id: adminSelf.id, publicKey: adminSelf.publicKey, label: 'Admin', memberId: me, admittedAt: now - 5_000, online: true, hostFailover: true, roomAdmins: true },
      { id: otherAdmin.id, publicKey: otherAdmin.publicKey, label: 'Sam', memberId: otherAdminMember, admittedAt: now - 4_000, online: false, hostFailover: true, roomAdmins: true },
      { id: regularPeer.id, publicKey: regularPeer.publicKey, label: 'Wren', memberId: wren, admittedAt: now - 3_000, online: true, hostFailover: true, roomAdmins: true },
      { id: unconfirmedPeer.id, publicKey: unconfirmedPeer.publicKey, label: 'New', memberId: unconfirmedMember, admittedAt: now - 1_000, online: true, hostFailover: true, roomAdmins: true },
    ],
    trust: { unconfirmed: [unconfirmedPeer.id], host: realHost.id, hostMember: alex, ownMember: me, isAdmin: true as const, canAdminRoster: true as const },
  };
  runnerWrote(adminAgent.dir, adminCapStatus);

  // Admin cannot call set-admins (403 set-admins-not-host, zero network calls).
  const callsBeforeAdminDenied = sentCommands.length;
  const adminSetDenied = await postCmd(adminRoomId, 'set-admins', { adminIds: [] });
  expect(adminSetDenied.status).toBe(403);
  expect(await adminSetDenied.json()).toMatchObject({ code: 'set-admins-not-host' });
  expect(sentCommands.length).toBe(callsBeforeAdminDenied);

  // Admin CAN toggle newcomers history, share workspace, confirm unconfirmed regular devices, and record removal of regular member (while ignoring removals of Host or other Admin!).
  expect((await postCmd(adminRoomId, 'settings', { newcomers: 'since', historyForNewcomers: true })).status).toBe(200);
  expect(existsSync(join(adminAgent.dir, HISTORY_WANTED_FILE))).toBe(true);
  expect((await postCmd(adminRoomId, 'share-workspace', { memberId: wren })).status).toBe(200);
  expect(existsSync(join(adminAgent.dir, WORKSPACE_SHARE_FILE))).toBe(true);
  expect((await postCmd(adminRoomId, 'trust-confirm', {
    devices: [
      { id: unconfirmedPeer.id, publicKey: unconfirmedPeer.publicKey, member: { memberId: unconfirmedMember, role: 'human' } },
    ],
  })).status).toBe(200);
  expect(readLocalAdmissions(adminAgent.dir).some(a => a.id === unconfirmedPeer.id)).toBe(true);

  // Admin removing Host or other Admin does NOT record local removal of protected devices, whereas removing regular member DOES!
  await postCmd(adminRoomId, 'remove', { memberId: alex });
  await postCmd(adminRoomId, 'remove', { memberId: otherAdminMember });
  expect(readLocalRemovals(adminAgent.dir)).toEqual([]);
  await postCmd(adminRoomId, 'remove', { memberId: wren });
  expect(readLocalRemovals(adminAgent.dir).map(r => r.id)).toEqual([regularPeer.id]);

  // Capability gate on Desktop local-api: when a legacy peer lacks `roomAdmins: true`, admin settings(newcomers)/share-workspace/trust-confirm refuse with 409/403!
  runnerWrote(adminAgent.dir, {
    ...adminCapStatus,
    devices: adminCapStatus.devices.map(d => d.id === regularPeer.id ? { ...d, roomAdmins: undefined } : d),
    trust: { unconfirmed: [unconfirmedPeer.id], host: realHost.id, hostMember: alex, ownMember: me, isAdmin: true as const },
  });
  expect((await postCmd(adminRoomId, 'settings', { newcomers: 'after', historyForNewcomers: false })).status).toBe(409);
  expect((await postCmd(adminRoomId, 'share-workspace', { memberId: wren })).status).toBe(409);
  expect((await postCmd(adminRoomId, 'trust-confirm', {
    devices: [{ id: unconfirmedPeer.id, publicKey: unconfirmedPeer.publicKey, member: { memberId: unconfirmedMember, role: 'human' } }],
  })).status).toBe(403);
});
