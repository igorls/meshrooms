import { executeTestCommand } from './test-client';
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { deviceCodeRequest, newDeviceCodeAsk } from '../../src/browser/device-code';
import { join } from 'node:path';
import {
  base64,
  browserProtocol,
  deviceId as computeDeviceId,
  encode,
  type Command,
  type RoomStatus,
  type SignedCommand,
} from '../../src/browser/protocol';
import {
  decryptRelayEnvelope,
  encryptRelayEnvelope,
  exportRawPublicKey,
  generateEncKeyPair,
  hashRosterBody,
  RELAY_MAX_FRAME_BYTES,
  sealAgentState,
  SEALED_STATE_MAX_BYTES,
  signEncBinding,
  signRoster,
  unsealAgentState,
  type RelayEnvelope,
  type RosterBody,
  type RosterEntry,
  type SignedRoster,
} from '../../src/browser/relay-crypto';
import { signDeviceCapability } from '../../src/browser/roster-crypto';
import { BrowserLobby } from './lobby';
import { browserHandler } from './http';
import { defaultMaxSockets, openFileLimit, serviceWebsocket, SocketBudget, DEFAULT_MAX_SOCKETS } from './sockets';
import {
  INBOX_MAX_FRAMES_PER_SENDER,
  INBOX_TTL_MS,
  RELAY_AUTH_TIMEOUT_MS,
  RELAY_MAX_REFUSALS,
  RELAY_RATE_FRAMES_PER_MIN,
  RelayService,
  type RelaySocketData,
} from './relay';
import {
  CLAUDE_CODE_ANTHROPIC_BETA,
  CLAUDE_CODE_ANTHROPIC_VERSION,
  isBlockedIp,
  parseRetryAfterMs,
  pinnedHttpRequest,
  validateWebhookUrl,
  WAKE_AGENT_HOURLY_CAP,
  WAKE_MAX_RETRY_AFTER_MS,
  WAKE_RETRY_DELAY_MS,
  WAKE_ROOM_HOURLY_CAP,
  WAKE_SENDER_HOURLY_CAP,
  WakeConnector,
  type PinnedTransportRequest,
} from './wake-connector';
import { browserConfig } from './config';
import { testDirectory } from '../test-directory';

type RelayTestDevice = {
  id: string;
  publicKey: string;
  encPublicKey: string;
  encPrivateKey: CryptoKey;
  encVersion: number;
  session: string;
  sign: (value: unknown) => Promise<string>;
  signEnc: (roomId: string, version?: number) => Promise<{ enc: string; encVersion: number; encSig: string }>;
  signed: (action: Command['action'], roomId: string, payload?: Record<string, unknown>) => Promise<SignedCommand>;
  send: (lobby: BrowserLobby, action: Command['action'], roomId: string, payload?: Record<string, unknown>) => Promise<unknown>;
  status: (lobby: BrowserLobby, roomId: string) => Promise<RoomStatus>;
  rosterEntry: (roomId: string, memberId: string, role: 'human' | 'agent', extra?: Partial<RosterEntry>) => Promise<RosterEntry>;
};

async function makeDevice(origin: string, clock: () => number = Date.now): Promise<RelayTestDevice> {
  const signKeys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const publicKey = base64(await crypto.subtle.exportKey('raw', signKeys.publicKey));
  const id = await computeDeviceId(publicKey);
  const encKeys = await generateEncKeyPair(false);
  const encPublicKey = await exportRawPublicKey(encKeys.publicKey);
  const encVersion = 1;
  const session = crypto.randomUUID();
  const sign = async (value: unknown) =>
    base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signKeys.privateKey, encode(value)));
  const signEnc = async (roomId: string, version = encVersion) => ({
    enc: encPublicKey,
    encVersion: version,
    encSig: await signEncBinding(sign, { room: roomId, deviceId: id, enc: encPublicKey, encVersion: version }),
  });
  const signed = async (action: Command['action'], roomId: string, payload: Record<string, unknown> = {}): Promise<SignedCommand> => {
    const command: Command = { protocol: browserProtocol, origin, action, roomId, payload, id: crypto.randomUUID(), at: clock() };
    return { command, publicKey, signature: await sign(command) };
  };
  const send = (lobby: BrowserLobby, action: Command['action'], roomId: string, payload: Record<string, unknown> = {}) =>
    signed(action, roomId, payload).then(cmd => executeTestCommand(lobby, cmd));
  const status = async (lobby: BrowserLobby, roomId: string) => (await send(lobby, 'status', roomId, { session })) as RoomStatus;
  const rosterEntry = async (roomId: string, memberId: string, role: 'human' | 'agent', extra: Partial<RosterEntry> = {}): Promise<RosterEntry> => {
    const encMeta = await signEnc(roomId, extra.encVersion ?? encVersion);
    return {
      id,
      sign: publicKey,
      enc: encMeta.enc,
      encVersion: encMeta.encVersion,
      encSig: encMeta.encSig,
      memberId,
      role,
      ...extra,
    };
  };
  return { id, publicKey, encPublicKey, encPrivateKey: encKeys.privateKey, encVersion, session, sign, signEnc, signed, send, status, rosterEntry };
}

async function setupRoom(lobby: BrowserLobby, origin: string, clock: () => number = Date.now) {
  const room = crypto.randomUUID();
  const host = await makeDevice(origin, clock);
  const guest = await makeDevice(origin, clock);
  const agent = await makeDevice(origin, clock);

  await host.send(lobby, 'create', room, { title: 'Relay QA', name: 'Alex', label: 'Browser', ...(await host.signEnc(room)) });
  await guest.send(lobby, 'request', room, { name: 'Sam', label: 'Laptop', kind: 'person', ...(await guest.signEnc(room)) });
  const reqId = (await host.status(lobby, room)).requests![0].id;
  await host.send(lobby, 'decide', room, { requestId: reqId, admit: true });

  const invite = (await host.send(lobby, 'agent-invite', room, { name: 'Helper' })) as { token: string };
  await agent.send(lobby, 'agent-redeem', room, { token: invite.token, label: 'Cloud Agent', ...(await agent.signEnc(room)) });

  const hostStatus = await host.status(lobby, room);
  const hostMemberId = hostStatus.memberId!;
  const guestMemberId = hostStatus.members!.find(m => m.name === 'Sam')!.id;
  const agentMemberId = hostStatus.members!.find(m => m.name === 'Helper')!.id;

  const hostEntry = await host.rosterEntry(room, hostMemberId, 'human');
  const guestEntry = await guest.rosterEntry(room, guestMemberId, 'human');
  const agentEntry = await agent.rosterEntry(room, agentMemberId, 'agent', { operatorId: hostMemberId });

  const body: RosterBody = {
    v: 1,
    room,
    version: 1,
    prev: '',
    at: clock(),
    host: host.id,
    devices: [hostEntry, guestEntry, agentEntry],
    removed: [],
  };
  const roster = await signRoster(body, host.sign);
  await host.send(lobby, 'roster-publish', room, { roster });

  return { room, host, guest, agent, hostEntry, guestEntry, agentEntry, roster };
}

async function connectWs(url: string) {
  const ws = new WebSocket(url);
  const queue: Record<string, unknown>[] = [];
  const waiters: ((msg: Record<string, unknown>) => void)[] = [];
  let closed = new Promise<{ code: number; reason: string }>(resolve => {
    ws.addEventListener('close', ev => resolve({ code: ev.code, reason: ev.reason }));
  });
  ws.addEventListener('message', ev => {
    const parsed = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString('utf8')) as Record<string, unknown>;
    const waiter = waiters.shift();
    if (waiter) waiter(parsed);
    else queue.push(parsed);
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', () => reject(new Error('ws open failed')), { once: true });
  });
  const next = (timeoutMs = 3000) => new Promise<Record<string, unknown>>((resolve, reject) => {
    if (queue.length > 0) return resolve(queue.shift()!);
    const timer = setTimeout(() => reject(new Error('Timed out waiting for WS message')), timeoutMs);
    waiters.push(msg => { clearTimeout(timer); resolve(msg); });
  });
  const sendJson = (obj: unknown) => ws.send(JSON.stringify(obj));
  return { ws, next, sendJson, closed };
}

test('Lobby & Store persist enc keys, wakeable, host-signed roster, relayUrl, relayEnabled, and WSS CSP', async () => {
  const dir = testDirectory('relay-lobby');
  const dbPath = join(dir.path, 'admission.sqlite');
  const origin = 'http://127.0.0.1:4320';
  let lobby = new BrowserLobby(dbPath, { origin, relayUrl: 'ws://127.0.0.1:4320/api/relay/v1' });
  const relay = new RelayService({ lobby });
  try {
    const { room, host, guest, agent, hostEntry, guestEntry, agentEntry, roster } = await setupRoom(lobby, origin);
    const st = await host.status(lobby, room);
    expect(st.relayUrl).toBe('ws://127.0.0.1:4320/api/relay/v1');
    expect(st.roster).toEqual(roster);
    expect(st.devices!.find(d => d.id === host.id)).toMatchObject({ enc: host.encPublicKey, encVersion: 1 });
    expect(st.devices!.find(d => d.id === guest.id)).toMatchObject({ enc: guest.encPublicKey, encVersion: 1 });
    expect(st.devices!.find(d => d.id === agent.id)).toMatchObject({ enc: agent.encPublicKey, encVersion: 1 });

    // Non-host cannot publish an initial roster for another room.
    const room2 = crypto.randomUUID();
    await host.send(lobby, 'create', room2, { title: 'R2', name: 'Alex', label: 'B', ...(await host.signEnc(room2)) });
    await guest.send(lobby, 'request', room2, { name: 'Sam', label: 'L', kind: 'person', ...(await guest.signEnc(room2)) });
    await host.send(lobby, 'decide', room2, { requestId: (await host.status(lobby, room2)).requests![0].id, admit: true });
    const fakeBody: RosterBody = { v: 1, room: room2, version: 1, prev: '', at: Date.now(), host: guest.id, devices: [await guest.rosterEntry(room2, (await guest.status(lobby, room2)).memberId!, 'human')], removed: [] };
    await expect(guest.send(lobby, 'roster-publish', room2, { roster: await signRoster(fakeBody, guest.sign) })).rejects.toThrow('Only the host');

    // Unadmitted stranger gets 403 immediately before verifyRoster runs (even with malformed roster).
    const stranger = await makeDevice(origin);
    await expect(stranger.send(lobby, 'roster-publish', room, { roster: { bogus: true } })).rejects.toMatchObject({ status: 403 });

    // Rollback roster rejected.
    await expect(host.send(lobby, 'roster-publish', room, { roster })).rejects.toThrow(/rollback/i);

    // Monotonic v2 roster accepted.
    const v2Body: RosterBody = {
      v: 1,
      room,
      version: 2,
      prev: await hashRosterBody(roster.body),
      at: Date.now(),
      host: host.id,
      devices: [hostEntry, guestEntry, { ...agentEntry, wakeable: true }],
      removed: [],
    };
    const v2 = await signRoster(v2Body, host.sign);
    await host.send(lobby, 'roster-publish', room, { roster: v2 });
    expect((await guest.status(lobby, room)).roster).toEqual(v2);

    // Key rotation via `profile` works monotonically and rejects bad sig or version downgrade.
    const rotated = await guest.signEnc(room, 2);
    await guest.send(lobby, 'profile', room, rotated);
    expect((await host.status(lobby, room)).devices!.find(d => d.id === guest.id)?.encVersion).toBe(2);
    await expect(guest.send(lobby, 'profile', room, await guest.signEnc(room, 1))).rejects.toThrow(/backwards/i);
    await expect(guest.send(lobby, 'profile', room, { ...rotated, encVersion: 3, encSig: 'A'.repeat(88) })).rejects.toThrow(/signature/i);

    // Health advertises relayEnabled: true and CSP connect-src explicitly allows ws origin.
    const handler = browserHandler(lobby, origin, '.', { relay });
    const healthRes = await handler(new Request(`${origin}/api/lobby/health`));
    expect(await healthRes.json()).toMatchObject({ ok: true, relayEnabled: true });
    // The whole directive: blob: is there for agent cards (#407), then the socket and the relay.
    expect(/(?:^|; )(connect-src [^;]*)/.exec(healthRes.headers.get('content-security-policy') ?? '')?.[1]).toBe(`connect-src 'self' blob: ws://127.0.0.1:4320`);

    // Roster and enc keys survive restart.
    relay.close();
    lobby.close();
    lobby = new BrowserLobby(dbPath, { origin });
    const afterRestart = await host.status(lobby, room);
    expect(afterRestart.roster).toEqual(v2);
    expect(afterRestart.devices!.find(d => d.id === guest.id)?.encVersion).toBe(2);
  } finally {
    lobby.close();
    dir.cleanup();
  }
});

test("the room service stores and relays a device's own capability statement with its key, refuses another's, and drops it with the key it was made for", async () => {
  const origin = 'http://127.0.0.1:0';
  const lobby = new BrowserLobby(':memory:', { origin, relayUrl: 'ws://127.0.0.1:0/api/relay/v1' });
  const { room, host, guest } = await setupRoom(lobby, origin);
  const capOf = (signer: RelayTestDevice, fields: { room?: string; deviceId?: string; enc?: string; encVersion?: number } = {}) =>
    signDeviceCapability(signer.sign, { room: fields.room ?? room, deviceId: fields.deviceId ?? signer.id, enc: fields.enc ?? signer.encPublicKey, encVersion: fields.encVersion ?? 1, at: 1 });
  const guestRecord = async () => (await host.status(lobby, room)).devices!.find(d => d.id === guest.id)!;
  const cap = await capOf(guest);
  await guest.send(lobby, 'profile', room, { ...await guest.signEnc(room), cap });
  expect((await guestRecord()).cap).toEqual(cap);
  // The same key again without one keeps it.
  await guest.send(lobby, 'profile', room, await guest.signEnc(room));
  expect((await guestRecord()).cap).toEqual(cap);
  // Another device's statement, one for another room or key, an edited one, or one without the key: refused.
  for (const bad of [await capOf(host), await capOf(host, { deviceId: guest.id }), await capOf(guest, { room: crypto.randomUUID() }), await capOf(guest, { encVersion: 2 }), { ...cap, level: cap.level + 1 }]) {
    await expect(guest.send(lobby, 'profile', room, { ...await guest.signEnc(room), cap: bad })).rejects.toThrow(/Invalid device capability/);
  }
  await expect(guest.send(lobby, 'profile', room, { cap })).rejects.toThrow(/Invalid device capability/);
  expect((await guestRecord()).cap).toEqual(cap);
  // A new key without a statement drops the old one (it was made for the old key); with one, it is stored.
  await guest.send(lobby, 'profile', room, await guest.signEnc(room, 2));
  expect((await guestRecord()).cap).toBeUndefined();
  const cap2 = await capOf(guest, { encVersion: 2 });
  await guest.send(lobby, 'profile', room, { ...await guest.signEnc(room, 2), cap: cap2 });
  expect((await guestRecord()).cap).toEqual(cap2);
  // A device that joins with one has it in its record from the start.
  const newcomer = await makeDevice(origin);
  const newcomerCap = await capOf(newcomer);
  await newcomer.send(lobby, 'request', room, { name: 'Kai', label: 'Phone', kind: 'person', ...await newcomer.signEnc(room), cap: newcomerCap });
  const request = (await host.status(lobby, room)).requests!.find(r => r.device.id === newcomer.id)!;
  await host.send(lobby, 'decide', room, { requestId: request.id, admit: true });
  expect((await host.status(lobby, room)).devices!.find(d => d.id === newcomer.id)!.cap).toEqual(newcomerCap);
});

test('WSS challenge-response auth, live E2E delivery, session replacement, and auth timeout', async () => {
  const lobby = new BrowserLobby(':memory:', { origin: 'http://127.0.0.1:0' });
  let origin = '';
  let relay!: RelayService;
  let server!: ReturnType<typeof Bun.serve<RelaySocketData>>;

  // Spin up on ephemeral loopback port first, then construct lobby with exact origin.
  lobby.close();
  server = Bun.serve<RelaySocketData>({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (req, srv) => handler(req, srv.requestIP(req)?.address || '127.0.0.1', (r, d) => srv.upgrade(r, { data: d as RelaySocketData })),
    websocket: {
      open: ws => relay.websocket.open!(ws),
      message: (ws, m) => relay.websocket.message!(ws, m),
      drain: ws => relay.websocket.drain!(ws),
      close: (ws, c, r) => relay.websocket.close!(ws, c, r),
    },
  });
  origin = `http://127.0.0.1:${server.port}`;
  const wsUrl = `ws://127.0.0.1:${server.port}/api/relay/v1`;
  const realLobby = new BrowserLobby(':memory:', { origin });
  relay = new RelayService({ lobby: realLobby, authTimeoutMs: 120, heartbeatMs: 60_000 });
  const handler = browserHandler(realLobby, origin, '.', { relay });

  try {
    const { room, host, guest, guestEntry } = await setupRoom(realLobby, origin);

    // 1. Auth timeout closes unauthenticated socket with 4001.
    const timedOut = await connectWs(wsUrl);
    const chTimeout = await timedOut.next();
    expect(chTimeout.t).toBe('challenge');
    const errTimeout = await timedOut.next();
    expect(errTimeout).toMatchObject({ t: 'error', code: 'auth-timeout' });
    expect((await timedOut.closed).code).toBe(4001);

    // 2. Unadmitted stranger rejected with 4003.
    const stranger = await makeDevice(origin);
    const strangerWs = await connectWs(wsUrl);
    const strangerCh = await strangerWs.next();
    strangerWs.sendJson({ t: 'auth', signed: await stranger.signed('relay-open', room, { nonce: strangerCh.nonce, session: stranger.session }) });
    expect(await strangerWs.next()).toMatchObject({ t: 'error', code: 'forbidden' });
    expect((await strangerWs.closed).code).toBe(4003);

    // 3. Wrong nonce rejected and single-use nonce cannot be retried on same socket.
    const badNonceWs = await connectWs(wsUrl);
    await badNonceWs.next();
    badNonceWs.sendJson({ t: 'auth', signed: await host.signed('relay-open', room, { nonce: '0'.repeat(64), session: host.session }) });
    expect(await badNonceWs.next()).toMatchObject({ t: 'error' });
    expect((await badNonceWs.closed).code).toBe(4001);

    // 4. Authenticated host & guest exchange an E2E encrypted envelope.
    const hostWs = await connectWs(wsUrl);
    const hostCh = await hostWs.next();
    hostWs.sendJson({ t: 'auth', signed: await host.signed('relay-open', room, { nonce: hostCh.nonce, session: host.session, rosterVersion: 1 }) });
    expect(await hostWs.next()).toMatchObject({ t: 'ready', roomId: room, deviceId: host.id, rosterVersion: 1 });

    const guestWs = await connectWs(wsUrl);
    const guestCh = await guestWs.next();
    guestWs.sendJson({ t: 'auth', signed: await guest.signed('relay-open', room, { nonce: guestCh.nonce, session: guest.session, rosterVersion: 1 }) });
    expect(await guestWs.next()).toMatchObject({ t: 'ready', roomId: room, deviceId: guest.id });

    const env = await encryptRelayEnvelope({ kind: 'message', text: 'secret hello over wss' }, {
      room,
      from: host.id,
      sign: host.sign,
      id: crypto.randomUUID(),
      seq: 1,
      rosterVersion: 1,
      lane: 'primary',
      recipients: [guestEntry],
    });
    hostWs.sendJson({ t: 'frame', envelope: env });
    expect(await hostWs.next()).toEqual({ t: 'accepted', id: env.id });

    const delivered = await guestWs.next();
    expect(delivered.t).toBe('frame');
    const decrypted = await decryptRelayEnvelope<{ kind: string; text: string }>(delivered.envelope, {
      room,
      senderSignKey: host.publicKey,
      selfDeviceId: guest.id,
      selfEncPrivateKey: guest.encPrivateKey,
      selfEncVersion: guest.encVersion,
    });
    expect(decrypted.packet).toEqual({ kind: 'message', text: 'secret hello over wss' });

    // 5. Second auth for same (room, device) cleanly replaces old socket (4009).
    const hostWs2 = await connectWs(wsUrl);
    const hostCh2 = await hostWs2.next();
    hostWs2.sendJson({ t: 'auth', signed: await host.signed('relay-open', room, { nonce: hostCh2.nonce, session: crypto.randomUUID() }) });
    expect(await hostWs2.next()).toMatchObject({ t: 'ready', deviceId: host.id });
    expect(await hostWs.next()).toMatchObject({ t: 'error', code: 'session-replaced' });
    expect((await hostWs.closed).code).toBe(4009);

    hostWs2.ws.close();
    guestWs.ws.close();
  } finally {
    relay.close();
    server.stop(true);
    realLobby.close();
  }
});

test('a socket that watches its room gets status pushed: at once, on changes, a signal to its recipient, without it once acked, on refresh; it stays online without polling, and drops out once quiet', async () => {
  let relay!: RelayService;
  let handler!: ReturnType<typeof browserHandler>;
  const server = Bun.serve<RelaySocketData>({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (req, srv) => handler(req, srv.requestIP(req)?.address || '127.0.0.1', (r, d) => srv.upgrade(r, { data: d as RelaySocketData })),
    websocket: {
      open: ws => relay.websocket.open!(ws),
      message: (ws, m) => relay.websocket.message!(ws, m),
      drain: ws => relay.websocket.drain!(ws),
      close: (ws, c, r) => relay.websocket.close!(ws, c, r),
    },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  const wsUrl = `ws://127.0.0.1:${server.port}/api/relay/v1`;
  // The room service's and the relay's clock: moved by the test, so presence windows pass in an instant.
  let now = Date.now();
  const clock = () => now;
  const lobby = new BrowserLobby(':memory:', { origin, now: clock });
  relay = new RelayService({ lobby, heartbeatMs: 60_000, statusRefreshMs: 300, now: clock });
  handler = browserHandler(lobby, origin, '.', { relay });
  const open = async (device: RelayTestDevice, room: string) => {
    const socket = await connectWs(wsUrl);
    const challenge = await socket.next();
    socket.sendJson({ t: 'auth', signed: await device.signed('relay-open', room, { nonce: challenge.nonce, session: crypto.randomUUID(), rosterVersion: 1 }) });
    const ready = await socket.next();
    // The service says it pushes status, so a client knows to watch instead of polling.
    expect(ready).toMatchObject({ t: 'ready', status: true });
    /** The next pushed status that passes `test`, skipping others (refreshes, pongs). */
    const status = async (test: (status: RoomStatus) => boolean = () => true, timeoutMs = 3000) => {
      for (const by = Date.now() + timeoutMs; ;) {
        const message = await socket.next(Math.max(1, by - Date.now()));
        if (message.t === 'status' && test(message.status as RoomStatus)) return message.status as RoomStatus;
      }
    };
    return { ...socket, status };
  };
  try {
    const { room, host, guest } = await setupRoom(lobby, origin, clock);
    const hostWs = await open(host, room), guestWs = await open(guest, room);

    // Watching answers at once, as a status poll would, with the device's own session.
    guestWs.sendJson({ t: 'status-watch', session: guest.session, cursor: 0 });
    const first = await guestWs.status();
    expect(first.memberId).toBeTruthy();
    expect(first.devices!.find(d => d.id === guest.id)!.session).toBe(guest.session);
    hostWs.sendJson({ t: 'status-watch', session: host.session, cursor: 0 });
    await hostWs.status();

    // A change in the room reaches the watcher it concerns without a poll.
    await host.send(lobby, 'agent-invite', room, { name: 'Scout' });
    expect((await hostWs.status(s => !!s.agentInvites?.some(i => i.name === 'Scout'))).agentInvites).toBeTruthy();

    // A signal is pushed to its recipient. The guest is online for the host through its pushes alone.
    const offer = { type: 'offer' as const, sdp: 'v=0 offer for the guest' };
    await host.send(lobby, 'signal', room, { to: guest.id, session: host.session, targetSession: guest.session, description: offer });
    const signalled = await guestWs.status(s => (s.signals ?? []).length > 0);
    expect(signalled.signals!.map(s => s.description)).toEqual([offer]);
    const seq = signalled.signals![0].seq;

    // Once acknowledged, pushes leave it out (the refresh brings one without any change).
    guestWs.sendJson({ t: 'status-ack', cursor: seq, epoch: signalled.epoch });
    await guestWs.status(s => !(s.signals ?? []).length, 3000);

    // 45 s of the room's time with no status poll from the guest: it stays online for the host from the pushes alone,
    // while it still talks (a heartbeat ping each time).
    for (let i = 0; i < 3; i++) {
      now += 15_000;
      guestWs.sendJson({ t: 'ping' });
      await guestWs.status();
    }
    const guestSession = async () => (await host.status(lobby, room)).devices!.find(d => d.id === guest.id)!.session;
    expect(await guestSession()).toBe(guest.session);
    // A client silent for over a minute gets no refresh, so it drops out of the room as it would without pushes.
    now += 61_000;
    await Bun.sleep(700);
    expect(await guestSession()).toBeUndefined();

    // A watch that isn't one is refused, and so is a second watch on the same socket.
    guestWs.sendJson({ t: 'status-watch', session: 'not-a-uuid' });
    for (;;) { const m = await guestWs.next(); if (m.t === 'error') { expect(m.code).toBe('invalid-watch'); break; } }
    guestWs.sendJson({ t: 'status-watch', session: crypto.randomUUID(), cursor: 0 });
    for (;;) { const m = await guestWs.next(); if (m.t === 'error') { expect(m.code).toBe('already-watching'); break; } }
    guestWs.sendJson({ t: 'status-unwatch' });
    await Bun.sleep(100);
    const after: Record<string, unknown>[] = [];
    const drain = (async () => { try { for (;;) after.push(await guestWs.next(1000)); } catch { /* quiet */ } })();
    await drain;
    expect(after.filter(m => m.t === 'status').length).toBeLessThanOrEqual(1);

    hostWs.ws.close();
    guestWs.ws.close();
  } finally {
    relay.close();
    server.stop(true);
    lobby.close();
  }
});

test('Relay rejects replay, cross-room, spoofed from, reflection, non-increasing seq, oversize, unadmitted recipient, and rate limits', async () => {
  const origin = 'http://127.0.0.1:4320';
  let now = Date.now();
  const lobby = new BrowserLobby(':memory:', { origin, now: () => now });
  const relay = new RelayService({ lobby, now: () => now });
  try {
    const { room, host, guest, guestEntry } = await setupRoom(lobby, origin, () => now);
    const stranger = await makeDevice(origin, () => now);

    const open = (await relay.handleHttp('/api/relay/v1/open', await host.signed('relay-open', room, { session: host.session }))) as { session: string };

    const env1 = await encryptRelayEnvelope({ n: 1 }, {
      room, from: host.id, id: crypto.randomUUID(), seq: 1, rosterVersion: 1, lane: 'primary', recipients: [guestEntry],
      sign: host.sign,
    });
    // Cross-room
    const crossRoom: RelayEnvelope = { ...env1, id: crypto.randomUUID(), room: crypto.randomUUID() };
    // Sender mismatch
    const spoofedFrom: RelayEnvelope = { ...env1, id: crypto.randomUUID(), from: guest.id };
    // Reflected
    const reflected: RelayEnvelope = { ...env1, id: crypto.randomUUID(), to: { [host.id]: env1.to[guest.id] } };
    // Unadmitted recipient
    const badRecipient: RelayEnvelope = { ...env1, id: crypto.randomUUID(), to: { [stranger.id]: env1.to[guest.id] } };
    // Oversize > 32 KB
    const oversize: RelayEnvelope = { ...env1, id: crypto.randomUUID(), ct: 'A'.repeat(RELAY_MAX_FRAME_BYTES + 100) };

    const res = (await relay.handleHttp('/api/relay/v1/send', await host.signed('relay-send', room, {
      session: open.session,
      envelopes: [crossRoom, spoofedFrom, reflected, badRecipient, oversize, env1],
    }))) as { accepted: string[]; rejected: { id: string; reason: string }[] };

    expect(res.accepted).toEqual([env1.id]);
    expect(res.rejected).toEqual([
      { id: crossRoom.id, reason: 'cross-room' },
      { id: spoofedFrom.id, reason: 'sender-mismatch' },
      { id: reflected.id, reason: 'reflected' },
      { id: badRecipient.id, reason: 'recipient-not-admitted' },
      { id: oversize.id, reason: 'frame-too-large' },
    ]);

    // Same seq rejected (seq-out-of-order)
    const sameSeq = await encryptRelayEnvelope({ n: 2 }, {
      room, from: host.id, id: crypto.randomUUID(), seq: 1, rosterVersion: 1, lane: 'primary', recipients: [guestEntry],
      sign: host.sign,
    });
    // Replay same id with higher seq rejected (duplicate)
    const dupId: RelayEnvelope = { ...env1, seq: 2 };
    const res2 = (await relay.handleHttp('/api/relay/v1/send', await host.signed('relay-send', room, {
      session: open.session,
      envelopes: [sameSeq, dupId, env1],
    }))) as { accepted: string[]; rejected: { id: string; reason: string }[] };
    expect(res2.accepted).toEqual([]);
    expect(res2.rejected).toEqual([
      { id: sameSeq.id, reason: 'seq-out-of-order' },
      { id: dupId.id, reason: 'duplicate' },
      // An exact replay (same id AND same stale seq) is a duplicate, never reported as an ordering problem.
      { id: env1.id, reason: 'duplicate' },
    ]);

    // An envelope without the sender's signature is not a valid envelope at all.
    const { sig: _sig, ...unsignedEnvelope } = { ...env1, id: crypto.randomUUID(), seq: 50 };
    const unsignedRes = (await relay.handleHttp('/api/relay/v1/send', await host.signed('relay-send', room, {
      session: open.session,
      envelopes: [unsignedEnvelope],
    }))) as { accepted: string[]; rejected: { id: string; reason: string }[] };
    expect(unsignedRes.accepted).toEqual([]);
    expect(unsignedRes.rejected).toEqual([{ id: unsignedEnvelope.id, reason: 'invalid-envelope' }]);

    // Rate limit: 120 frames/min (already used 1 -> next 119 succeed, 121st rejected).
    let seq = 2;
    for (let i = 0; i < RELAY_RATE_FRAMES_PER_MIN - 1; i++) {
      const e = await encryptRelayEnvelope({ i }, {
        room, from: host.id, id: crypto.randomUUID(), seq: seq++, rosterVersion: 1, lane: 'primary', recipients: [guestEntry],
        sign: host.sign,
      });
      const r = (await relay.handleHttp('/api/relay/v1/send', await host.signed('relay-send', room, { session: open.session, envelopes: [e] }))) as { accepted: string[] };
      expect(r.accepted).toEqual([e.id]);
    }
    const overLimit = await encryptRelayEnvelope({ over: true }, {
      room, from: host.id, id: crypto.randomUUID(), seq: seq++, rosterVersion: 1, lane: 'primary', recipients: [guestEntry],
      sign: host.sign,
    });
    const overRes = (await relay.handleHttp('/api/relay/v1/send', await host.signed('relay-send', room, { session: open.session, envelopes: [overLimit] }))) as { rejected: { id: string; reason: string }[] };
    expect(overRes.rejected).toEqual([{ id: overLimit.id, reason: 'rate-limit' }]);

    // After 60s window expires, frames succeed again; byte rate limit (2 MB/min) also enforced.
    now += 61_000;
    const byteRelay = new RelayService({ lobby, now: () => now, rateBytesPerMin: 8_000 });
    try {
      const s = crypto.randomUUID();
      await byteRelay.handleHttp('/api/relay/v1/open', await host.signed('relay-open', room, { session: s }));
      const big1 = await encryptRelayEnvelope({ data: 'x'.repeat(2000) }, {
        room, from: host.id, id: crypto.randomUUID(), seq: 1, rosterVersion: 1, lane: 'primary', recipients: [guestEntry],
        sign: host.sign,
      });
      const big2 = await encryptRelayEnvelope({ data: 'y'.repeat(2000) }, {
        room, from: host.id, id: crypto.randomUUID(), seq: 2, rosterVersion: 1, lane: 'primary', recipients: [guestEntry],
        sign: host.sign,
      });
      const br = (await byteRelay.handleHttp('/api/relay/v1/send', await host.signed('relay-send', room, { session: s, envelopes: [big1, big2] }))) as { accepted: string[]; rejected: { id: string; reason: string }[] };
      expect(br.accepted).toEqual([big1.id]);
      expect(br.rejected).toEqual([{ id: big2.id, reason: 'rate-limit' }]);
    } finally {
      byteRelay.close();
    }
  } finally {
    relay.close();
    lobby.close();
  }
});

test('HTTPS fallback open/send/poll/state/wake-register, body limits, long-poll wakeup, and between-poll delivery', async () => {
  const origin = 'http://127.0.0.1:4320';
  const lobby = new BrowserLobby(':memory:', { origin });
  const wakeConnector = new WakeConnector({ allowLoopbackHttp: true });
  const relay = new RelayService({ lobby, wakeConnector });
  const handler = browserHandler(lobby, origin, '.', { relay });

  const post = (path: string, body: unknown) => handler(new Request(`${origin}${path}`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }));

  try {
    const { room, host, guest, agent, guestEntry } = await setupRoom(lobby, origin);

    // Body limits: /send rejects > 64 KB with 413; /state rejects > 300 KB with 413.
    expect((await post('/api/relay/v1/send', ' '.repeat(65 * 1024))).status).toBe(413);
    expect((await post('/api/relay/v1/state', ' '.repeat(301 * 1024))).status).toBe(413);
    // Wrong origin rejected with 403.
    expect((await handler(new Request(`${origin}/api/relay/v1/open`, { method: 'POST', headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' }, body: '{}' }))).status).toBe(403);

    // Open HTTPS sessions for host and non-wakeable guest.
    const hostOpen = await (await post('/api/relay/v1/open', await host.signed('relay-open', room, { session: host.session }))).json() as { session: string; rosterVersion: number };
    expect(hostOpen.rosterVersion).toBe(1);
    const guestOpen = await (await post('/api/relay/v1/open', await guest.signed('relay-open', room, { session: guest.session }))).json() as { session: string };

    // 1. Live long-poll wakes immediately when a frame arrives.
    const pollPromise = post('/api/relay/v1/poll', await guest.signed('relay-poll', room, { session: guestOpen.session, waitSeconds: 5 }));
    await new Promise(r => setTimeout(r, 15));
    const env1 = await encryptRelayEnvelope({ msg: 'live-long-poll' }, {
      room, from: host.id, id: crypto.randomUUID(), seq: 1, rosterVersion: 1, lane: 'primary', recipients: [guestEntry],
      sign: host.sign,
    });
    const sendRes = await (await post('/api/relay/v1/send', await host.signed('relay-send', room, { session: hostOpen.session, envelopes: [env1] }))).json() as { accepted: string[] };
    expect(sendRes.accepted).toEqual([env1.id]);

    const polled = await (await pollPromise).json() as { frames: { cursor: number; envelope: RelayEnvelope }[] };
    expect(polled.frames).toHaveLength(1);
    expect((await decryptRelayEnvelope(polled.frames[0].envelope, { room, senderSignKey: host.publicKey, selfDeviceId: guest.id, selfEncPrivateKey: guest.encPrivateKey, selfEncVersion: 1 })).packet).toEqual({ msg: 'live-long-poll' });

    // 2. Frame sent between two consecutive polls is queued ephemerally (primary before file) with zero loss!
    const fileEnv = await encryptRelayEnvelope({ chunk: 'file-data' }, {
      room, from: host.id, id: crypto.randomUUID(), seq: 2, rosterVersion: 1, lane: 'file', recipients: [guestEntry],
      sign: host.sign,
    });
    const chatEnv = await encryptRelayEnvelope({ chat: 'priority-first' }, {
      room, from: host.id, id: crypto.randomUUID(), seq: 3, rosterVersion: 1, lane: 'primary', recipients: [guestEntry],
      sign: host.sign,
    });
    await post('/api/relay/v1/send', await host.signed('relay-send', room, { session: hostOpen.session, envelopes: [fileEnv, chatEnv] }));
    const betweenPolled = await (await post('/api/relay/v1/poll', await guest.signed('relay-poll', room, { session: guestOpen.session, waitSeconds: 0 }))).json() as { frames: { envelope: RelayEnvelope }[] };
    expect(betweenPolled.frames.map(f => f.envelope.id)).toEqual([chatEnv.id, fileEnv.id]);

    // 3. Sealed state put / get / oversize / delete.
    const emptyState = await (await post('/api/relay/v1/state', await agent.signed('relay-state-get', room, {}))).json() as { state: string | null; updatedAt: number | null };
    expect(emptyState).toEqual({ state: null, updatedAt: null });

    const sealed = await sealAgentState({ cursor: 42, rosterVersion: 1 }, agent.encPrivateKey, { room, deviceId: agent.id });
    const putRes = await (await post('/api/relay/v1/state', await agent.signed('relay-state-put', room, { state: sealed }))).json() as { state: string; updatedAt: number };
    expect(putRes.state).toBe(sealed);
    expect(typeof putRes.updatedAt).toBe('number');

    const getRes = await (await post('/api/relay/v1/state', await agent.signed('relay-state-get', room, {}))).json() as { state: string };
    expect(await unsealAgentState(getRes.state, agent.encPrivateKey, { room, deviceId: agent.id })).toEqual({ cursor: 42, rosterVersion: 1 });

    // Oversized state (> 256 KB) rejected with 413.
    const tooBig = 'A'.repeat(SEALED_STATE_MAX_BYTES + 4);
    expect((await post('/api/relay/v1/state', await agent.signed('relay-state-put', room, { state: tooBig }))).status).toBe(413);

    // Clear state with null.
    expect(await (await post('/api/relay/v1/state', await agent.signed('relay-state-put', room, { state: null }))).json()).toEqual({ state: null, updatedAt: null });

    // 4. Wake register & unregister via HTTPS + 60s SignedCommand replay rejection (409).
    const regCmd = await agent.signed('relay-wake-register', room, { url: 'http://127.0.0.1:9999/wake', key: 'secret-token' });
    const reg = await (await post('/api/relay/v1/wake-register', regCmd)).json() as { inboxId: string; wakeable: boolean };
    expect(reg.wakeable).toBe(true);
    expect(reg.inboxId).toMatch(/^[a-f0-9]{32}$/);
    expect(lobby.isWakeableDevice(room, agent.id)).toBe(true);
    // Replaying the exact same signed command within ±60s is rejected with 409.
    expect((await post('/api/relay/v1/wake-register', regCmd)).status).toBe(409);

    const stateCmd = await agent.signed('relay-state-put', room, { state: sealed });
    expect((await post('/api/relay/v1/state', stateCmd)).status).toBe(200);
    expect((await post('/api/relay/v1/state', stateCmd)).status).toBe(409);

    const unreg = await (await post('/api/relay/v1/wake-register', await agent.signed('relay-wake-register', room, { url: null }))).json() as { inboxId: null; wakeable: boolean };
    expect(unreg).toEqual({ inboxId: null, wakeable: false });
    expect(lobby.isWakeableDevice(room, agent.id)).toBe(false);

    // 5. Per-address rate limit gates /api/relay/v1 and /api/relay/v1/* (429 when exceeded).
    const tightHandler = browserHandler(lobby, origin, '.', { relay, apiLimit: 2 });
    const rlAddr = '198.51.100.77';
    expect((await tightHandler(new Request(`${origin}/api/relay/v1`), rlAddr)).status).toBe(426);
    expect((await tightHandler(new Request(`${origin}/api/relay/v1/open`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: '{}' }), rlAddr)).status).toBe(400);
    const refused = await tightHandler(new Request(`${origin}/api/relay/v1`), rlAddr);
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe('5');
    expect((await tightHandler(new Request(`${origin}/api/relay/v1/state`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: '{}' }), rlAddr)).status).toBe(429);
  } finally {
    relay.close();
    wakeConnector.close();
    lobby.close();
  }
});

test('Bounded ciphertext inbox: non-wakeable gets no inbox, wakeable 500-frame / byte / room eviction, 72h TTL, and agent->offline-human hold', async () => {
  const origin = 'http://127.0.0.1:4320';
  let now = Date.now();
  const lobby = new BrowserLobby(':memory:', { origin, now: () => now });
  const wakeConnector = new WakeConnector({ allowLoopbackHttp: true, now: () => now, fetch: async () => new Response('ok', { status: 200 }) });
  const relay = new RelayService({
    lobby,
    wakeConnector,
    now: () => now,
    rateFramesPerMin: 2000,
    rateBytesPerMin: 64 * 1024 * 1024,
  });

  try {
    const { room, host, guest, agent, hostEntry, guestEntry, agentEntry } = await setupRoom(lobby, origin, () => now);
    const hostSess = crypto.randomUUID();
    await relay.handleHttp('/api/relay/v1/open', await host.signed('relay-open', room, { session: hostSess }));

    // 1. Non-wakeable offline guest with non-wakeable host gets NO inbox even with hold: true.
    const toNonWakeable = await encryptRelayEnvelope({ n: 'dropped' }, {
      room, from: host.id, id: crypto.randomUUID(), seq: 1, rosterVersion: 1, lane: 'primary', recipients: [guestEntry], hold: true,
      sign: host.sign,
    });
    await relay.handleHttp('/api/relay/v1/send', await host.signed('relay-send', room, { session: hostSess, envelopes: [toNonWakeable] }));
    expect(relay.inboxStats(room, guest.id)).toEqual({ count: 0, bytes: 0 });

    // 2. Register agent as wakeable.
    await relay.handleHttp('/api/relay/v1/wake-register', await agent.signed('relay-wake-register', room, { url: 'http://127.0.0.1:9999/wake', key: 'tok' }));

    // 2b. Frame with wake: [agent.id] WITHOUT hold: true must NOT fire a wake for an empty inbox.
    const wakeFires: number[] = [];
    const emptyWakeConn = new WakeConnector({ allowLoopbackHttp: true, now: () => now, fetch: async () => { wakeFires.push(1); return new Response('ok', { status: 200 }); } });
    const emptyWakeRelay = new RelayService({ lobby, wakeConnector: emptyWakeConn, now: () => now });
    try {
      emptyWakeConn.register(room, agent.id, 'http://127.0.0.1:9999/wake', 'tok');
      const noHoldEnv = await encryptRelayEnvelope({ noHold: true }, {
        room, from: host.id, id: crypto.randomUUID(), seq: 1, rosterVersion: 1, lane: 'primary', recipients: [agentEntry], wake: [agent.id],
        sign: host.sign,
      });
      await emptyWakeRelay.handleHttp('/api/relay/v1/send', await host.signed('relay-send', room, { session: crypto.randomUUID(), envelopes: [noHoldEnv] }));
      await new Promise(r => setTimeout(r, 15));
      expect(emptyWakeRelay.inboxStats(room, agent.id).count).toBe(0);
      expect(wakeFires).toHaveLength(0);
    } finally {
      emptyWakeRelay.close();
      emptyWakeConn.close();
    }

    // 3. Wakeable agent sending hold: true to offline non-wakeable host IS held in host's inbox (Section 6.2).
    const agentSess = crypto.randomUUID();
    const fromAgent = await encryptRelayEnvelope({ reply: 'while human offline' }, {
      room, from: agent.id, id: crypto.randomUUID(), seq: 1, rosterVersion: 1, lane: 'primary', recipients: [guestEntry], hold: true,
      sign: agent.sign,
    });
    await relay.handleHttp('/api/relay/v1/send', await agent.signed('relay-send', room, { session: agentSess, envelopes: [fromAgent] }));
    expect(relay.inboxStats(room, guest.id).count).toBe(1);
    const guestDrain = (await relay.handleHttp('/api/relay/v1/poll', await guest.signed('relay-poll', room, { session: guest.session }))) as { frames: { cursor: number; envelope: RelayEnvelope }[]; cursor: number };
    expect(guestDrain.frames).toHaveLength(1);
    expect(guestDrain.frames[0].envelope.id).toBe(fromAgent.id);
    // ackCursor deletes inbox entries <= cursor.
    await relay.handleHttp('/api/relay/v1/poll', await guest.signed('relay-poll', room, { session: guest.session, ackCursor: guestDrain.cursor }));
    expect(relay.inboxStats(room, guest.id).count).toBe(0);

    // 4. 500-frame cap on wakeable agent in an uncontested 1:1 room: sole sender sending 505 frames keeps its newest 500.
    const sentIds: string[] = [];
    for (let i = 0; i < 505; i++) {
      const e = await encryptRelayEnvelope({ idx: i }, {
        room, from: host.id, id: crypto.randomUUID(), seq: 2 + i, rosterVersion: 1, lane: 'primary', recipients: [agentEntry], hold: true,
        sign: host.sign,
      });
      sentIds.push(e.id);
      await relay.handleHttp('/api/relay/v1/send', await host.signed('relay-send', room, { session: hostSess, envelopes: [e] }));
    }
    expect(relay.inboxStats(room, agent.id).count).toBe(500);
    const drained500 = (await relay.handleHttp('/api/relay/v1/poll', await agent.signed('relay-poll', room, { session: agent.session }))) as { frames: { envelope: RelayEnvelope }[]; cursor: number };
    expect(drained500.frames).toHaveLength(500);
    expect(drained500.frames[0].envelope.id).toBe(sentIds[5]);
    expect(drained500.frames[499].envelope.id).toBe(sentIds[504]);
    await relay.handleHttp('/api/relay/v1/poll', await agent.signed('relay-poll', room, { session: agent.session, ackCursor: drained500.cursor }));

    // 5. 72h TTL expiry.
    const ttlEnv = await encryptRelayEnvelope({ ttl: true }, {
      room, from: host.id, id: crypto.randomUUID(), seq: 600, rosterVersion: 1, lane: 'primary', recipients: [agentEntry], hold: true,
      sign: host.sign,
    });
    await relay.handleHttp('/api/relay/v1/send', await host.signed('relay-send', room, { session: hostSess, envelopes: [ttlEnv] }));
    expect(relay.inboxStats(room, agent.id).count).toBe(1);
    now += INBOX_TTL_MS + 1;
    expect(relay.inboxStats(room, agent.id).count).toBe(0);

    // 6. Byte cap eviction (per-device 8 MB and per-room 32 MB verified with exact small caps on a dedicated RelayService).
    const smallRelay = new RelayService({
      lobby,
      wakeConnector,
      now: () => now,
      inboxMaxBytes: 4_500,
      inboxMaxRoomBytes: 6_000,
    });
    try {
      const s2 = crypto.randomUUID();
      const ids: string[] = [];
      for (let i = 1; i <= 4; i++) {
        const e = await encryptRelayEnvelope({ n: i }, {
          room, from: host.id, id: crypto.randomUUID(), seq: i, rosterVersion: 1, lane: 'primary', recipients: [agentEntry], hold: true,
          sign: host.sign,
        });
        ids.push(e.id);
        await smallRelay.handleHttp('/api/relay/v1/send', await host.signed('relay-send', room, { session: s2, envelopes: [e] }));
      }
      // Each ~1.9 KB frame: max 2 fit in 4500 bytes -> oldest 2 evicted, newest 2 kept.
      const polled = (await smallRelay.handleHttp('/api/relay/v1/poll', await agent.signed('relay-poll', room, { session: agent.session }))) as { frames: { envelope: RelayEnvelope }[] };
      expect(polled.frames.map(f => f.envelope.id)).toEqual(ids.slice(-2));
      expect(smallRelay.inboxStats(room, agent.id).bytes).toBeLessThanOrEqual(4_500);
    } finally {
      smallRelay.close();
    }
    void hostEntry;
  } finally {
    relay.close();
    wakeConnector.close();
    lobby.close();
  }
});

test('Wake noise: unaddressed chatter never wakes and is evicted first, addressed frames survive a full inbox, and the wake counts only addressed frames and names the room', async () => {
  const origin = 'http://127.0.0.1:4321';
  const now = Date.now();
  const lobby = new BrowserLobby(':memory:', { origin, now: () => now });
  const hooks: { body: { room: string; count: number } }[] = [];
  const wakeConnector = new WakeConnector({
    allowLoopbackHttp: true, now: () => now,
    fetch: async (_url, init) => { hooks.push({ body: JSON.parse(String(init?.body)) }); return new Response('ok', { status: 200 }); },
  });
  const relay = new RelayService({ lobby, wakeConnector, now: () => now, rateFramesPerMin: 5000, rateBytesPerMin: 64 * 1024 * 1024, inboxMaxFrames: 20 });
  try {
    const { room, host, agent, agentEntry } = await setupRoom(lobby, origin, () => now);
    const hostSess = crypto.randomUUID();
    await relay.handleHttp('/api/relay/v1/open', await host.signed('relay-open', room, { session: hostSess }));
    await relay.handleHttp('/api/relay/v1/wake-register', await agent.signed('relay-wake-register', room, { url: 'http://127.0.0.1:9999/wake', key: 'tok' }));
    let seq = 1;
    const send = async (addressed: boolean) => {
      const e = await encryptRelayEnvelope({ n: seq }, {
        room, from: host.id, id: crypto.randomUUID(), seq: seq++, rosterVersion: 1, lane: 'primary', recipients: [agentEntry], hold: true,
        ...(addressed ? { wake: [agent.id] } : {}), sign: host.sign,
      });
      await relay.handleHttp('/api/relay/v1/send', await host.signed('relay-send', room, { session: hostSess, envelopes: [e] }));
      return e.id;
    };
    // Room chatter that addresses nobody is held for the agent but wakes nothing.
    for (let i = 0; i < 12; i++) await send(false);
    await new Promise(r => setTimeout(r, 15));
    expect(hooks).toHaveLength(0);
    expect(relay.inboxStats(room, agent.id).count).toBe(12);

    // The first addressed frame wakes once; the count is the addressed frames waiting (1), not the inbox size (13).
    const firstAddressed = await send(true);
    await new Promise(r => setTimeout(r, 15));
    expect(hooks).toHaveLength(1);
    expect(hooks[0].body).toMatchObject({ source: 'meshrooms', event: 'room-has-work', room, count: 1 });

    // More addressed frames inside the coalescing window do not wake again.
    const addressed = [firstAddressed, await send(true), await send(true)];
    await new Promise(r => setTimeout(r, 15));
    expect(hooks).toHaveLength(1);

    // A flood of chatter fills the 20-frame inbox many times over: it never crowds the addressed frames out.
    for (let i = 0; i < 60; i++) await send(false);
    expect(relay.inboxStats(room, agent.id).count).toBe(20);
    const polled = (await relay.handleHttp('/api/relay/v1/poll', await agent.signed('relay-poll', room, { session: agent.session }))) as { frames: { envelope: RelayEnvelope }[]; cursor: number };
    const kept = polled.frames.map(f => f.envelope.id);
    for (const id of addressed) expect(kept).toContain(id);
    expect(polled.frames).toHaveLength(20);

    // Acknowledging the read drains the inbox: the next frame starts again from one, not from a stuck full inbox.
    await relay.handleHttp('/api/relay/v1/poll', await agent.signed('relay-poll', room, { session: agent.session, ackCursor: polled.cursor }));
    expect(relay.inboxStats(room, agent.id).count).toBe(0);
  } finally {
    relay.close();
    wakeConnector.close();
    lobby.close();
  }
});

test('WakeConnector: AES-GCM encryption at rest, SSRF guard, content-free body, coalescing, retries, and room/agent/sender hourly caps', async () => {
  const dir = testDirectory('wake-connector');
  const dbPath = join(dir.path, 'wake.sqlite');
  let now = Date.now();
  const sleeps: number[] = [];
  const calls: { url: string; auth: string | null; body: Record<string, unknown> }[] = [];
  let nextStatuses: number[] = [];

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    calls.push({ url, auth: headers.get('authorization'), body: JSON.parse(String(init?.body)) });
    const status = nextStatuses.shift() ?? 200;
    return new Response('ok', { status });
  }) as unknown as typeof globalThis.fetch;

  const connector = new WakeConnector({
    dbPath,
    secret: 'test-server-master-secret',
    now: () => now,
    fetch: mockFetch,
    sleep: async ms => { sleeps.push(ms); },
    lookup: async host => host === 'rebind.example' ? ['169.254.169.254'] : ['93.184.216.34'],
    allowLoopbackHttp: false,
    hostAllowlist: ['hooks.example.com', 'rebind.example'],
  });

  try {
    // 1. SSRF validation & fail-closed default allowlist in production mode.
    expect(() => validateWebhookUrl('https://hooks.example.com/wake')).toThrow(/MESHROOMS_WAKE_ALLOWLIST/);
    expect(() => validateWebhookUrl('http://hooks.example/wake', { hostAllowlist: ['hooks.example'] })).toThrow(/HTTPS/);
    expect(() => validateWebhookUrl('http://127.0.0.1:4320/wake', { hostAllowlist: ['127.0.0.1'] })).toThrow(/HTTPS/);
    expect(() => validateWebhookUrl('https://127.0.0.1/wake', { hostAllowlist: ['127.0.0.1'] })).toThrow(/private|link-local|local/i);
    expect(() => validateWebhookUrl('https://169.254.169.254/latest/meta-data', { hostAllowlist: ['169.254.169.254'] })).toThrow(/private|link-local/i);
    const rfc1918A = [10, 0, 0, 5].join('.');
    const rfc1918C = [192, 168, 1, 1].join('.');
    const mdnsHost = ['foo', 'local'].join('.');
    const corpHost = ['bar', 'internal'].join('.');
    expect(() => validateWebhookUrl(`https://${rfc1918A}/hook`, { hostAllowlist: [rfc1918A] })).toThrow(/private|link-local/i);
    expect(() => validateWebhookUrl(`https://${rfc1918C}/hook`, { hostAllowlist: [rfc1918C] })).toThrow(/private|link-local/i);
    expect(() => validateWebhookUrl('https://[::1]/hook', { hostAllowlist: ['::1'] })).toThrow(/private|link-local/i);
    expect(() => validateWebhookUrl('https://[fe80::1]/hook', { hostAllowlist: ['fe80::1'] })).toThrow(/private|link-local/i);
    expect(() => validateWebhookUrl('https://user:pass@hooks.example/wake', { hostAllowlist: ['hooks.example'] })).toThrow(/credentials/i);
    expect(() => validateWebhookUrl('https://localhost/wake', { hostAllowlist: ['localhost'] })).toThrow(/local/i);
    expect(() => validateWebhookUrl('https://localhost./wake', { hostAllowlist: ['localhost'] })).toThrow(/local/i);
    expect(() => validateWebhookUrl(`https://${mdnsHost}./wake`, { hostAllowlist: [`.${'local'}`] })).toThrow(/local/i);
    expect(() => validateWebhookUrl(`https://${corpHost}./wake`, { hostAllowlist: [`.${'internal'}`] })).toThrow(/local/i);
    expect(() => validateWebhookUrl('https://[fec0::1]/wake', { hostAllowlist: ['fec0::1'] })).toThrow(/private|link-local/i);
    expect(() => validateWebhookUrl('https://[2002:7f00:0001::]/wake', { hostAllowlist: ['2002:7f00:0001::'] })).toThrow(/private|link-local/i);
    expect(isBlockedIp('::ffff:127.0.0.1')).toBe(true);
    expect(isBlockedIp('fec0::1')).toBe(true);
    expect(isBlockedIp('2002:a9fe:a9fe::1')).toBe(true);
    expect(isBlockedIp('93.184.216.34')).toBe(false);

    // 2. Registration stores encrypted ciphertext at rest; raw DB contains zero plaintext URL or key.
    const roomId = crypto.randomUUID();
    const deviceId = 'a'.repeat(64);
    const secretUrl = 'https://hooks.example.com/routine/trigger-secret-path';
    const secretKey = 'super-secret-bearer-token-xyz';
    const { inboxId } = connector.register(roomId, deviceId, secretUrl, secretKey);
    expect(inboxId).toMatch(/^[a-f0-9]{32}$/);

    const inspectDb = new Database(dbPath, { readonly: true });
    try {
      const rawRows = JSON.stringify(inspectDb.query('SELECT * FROM wake_registrations').all());
      expect(rawRows).not.toContain(secretUrl);
      expect(rawRows).not.toContain(secretKey);
      expect(rawRows).not.toContain('trigger-secret-path');
    } finally { inspectDb.close(); }

    // 3. DNS rebinding to metadata IP is blocked before fetch.
    const rebindRoom = crypto.randomUUID();
    const rebindDev = 'b'.repeat(64);
    connector.register(rebindRoom, rebindDev, 'https://rebind.example/wake', 'k');
    expect(await connector.notify(rebindRoom, rebindDev, 'sender1', 1)).toBe('failed');
    expect(calls).toHaveLength(0);

    // 4. Content-free webhook body & coalescing across 5-mention burst.
    const results = await Promise.all([
      connector.notify(roomId, deviceId, 'senderA', 1),
      connector.notify(roomId, deviceId, 'senderA', 2),
      connector.notify(roomId, deviceId, 'senderA', 3),
      connector.notify(roomId, deviceId, 'senderA', 4),
      connector.notify(roomId, deviceId, 'senderA', 5),
    ]);
    expect(results[0]).toBe('dispatched');
    expect(results.slice(1)).toEqual(['coalesced', 'coalesced', 'coalesced', 'coalesced']);
    expect(calls).toHaveLength(1);
    expect(calls[0].auth).toBe(`Bearer ${secretKey}`);
    expect(calls[0].body).toEqual({ source: 'meshrooms', event: 'room-has-work', inbox: inboxId, room: roomId, count: 1 });
    expect(Object.keys(calls[0].body).sort()).toEqual(['count', 'event', 'inbox', 'room', 'source']);
    expect(JSON.stringify(calls[0].body)).not.toContain(deviceId);

    // Sequential follow-up before agent connects is also coalesced; once cleared, next wake fires.
    expect(await connector.notify(roomId, deviceId, 'senderA', 5)).toBe('coalesced');
    connector.clearPending(roomId, deviceId);

    // 5. Retries on 429 and 5xx twice, 5s apart; no retry on 400.
    nextStatuses = [429, 503, 200];
    expect(await connector.notify(roomId, deviceId, 'senderA', 2)).toBe('dispatched');
    expect(sleeps).toEqual([WAKE_RETRY_DELAY_MS, WAKE_RETRY_DELAY_MS]);
    connector.clearPending(roomId, deviceId);

    sleeps.length = 0;
    nextStatuses = [400];
    expect(await connector.notify(roomId, deviceId, 'senderA', 1)).toBe('failed');
    expect(sleeps).toEqual([]);

    // 6. Per-sender cap (10/sender/room/hour) and per-room cap (20/room/hour).
    // senderA already used 3 slots (initial + retry-succeeded + 400-attempt). Finish senderA up to WAKE_SENDER_HOURLY_CAP.
    for (let i = 3; i < WAKE_SENDER_HOURLY_CAP; i++) {
      expect(await connector.notify(roomId, deviceId, 'senderA', 1)).toBe('dispatched');
      connector.clearPending(roomId, deviceId);
    }
    expect(await connector.notify(roomId, deviceId, 'senderA', 1)).toBe('capped');

    // A second sender in the same room can still wake up to WAKE_ROOM_HOURLY_CAP (20 total for the room).
    for (let i = WAKE_SENDER_HOURLY_CAP; i < WAKE_ROOM_HOURLY_CAP; i++) {
      expect(await connector.notify(roomId, deviceId, 'senderB', 1)).toBe('dispatched');
      connector.clearPending(roomId, deviceId);
    }
    // Third sender hits the 20/room/hour cap!
    expect(await connector.notify(roomId, deviceId, 'senderC', 1)).toBe('capped');

    // Per-agent cap (30/agent/hour) verified independently with higher room/sender caps.
    const agentCapConnector = new WakeConnector({
      now: () => now,
      fetch: mockFetch,
      lookup: async () => ['93.184.216.34'],
      hostAllowlist: ['hooks.example.com'],
      roomCapPerHour: 100,
      senderCapPerHour: 100,
    });
    try {
      agentCapConnector.register(roomId, deviceId, secretUrl, secretKey);
      for (let i = 0; i < WAKE_AGENT_HOURLY_CAP; i++) {
        expect(await agentCapConnector.notify(roomId, deviceId, 'senderX', 1)).toBe('dispatched');
        agentCapConnector.clearPending(roomId, deviceId);
      }
      expect(await agentCapConnector.notify(roomId, deviceId, 'senderX', 1)).toBe('capped');
    } finally {
      agentCapConnector.close();
    }
  } finally {
    connector.close();
    dir.cleanup();
  }
});

test('Device removal immediately closes WSS socket, aborts long-poll, deletes inbox/state/wake, and blocks future frames', async () => {
  let relay!: RelayService;
  let wakeConnector!: WakeConnector;
  const server = Bun.serve<RelaySocketData>({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (req, srv) => handler(req, srv.requestIP(req)?.address || '127.0.0.1', (r, d) => srv.upgrade(r, { data: d as RelaySocketData })),
    websocket: {
      open: ws => relay.websocket.open!(ws),
      message: (ws, m) => relay.websocket.message!(ws, m),
      drain: ws => relay.websocket.drain!(ws),
      close: (ws, c, r) => relay.websocket.close!(ws, c, r),
    },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  const wsUrl = `ws://127.0.0.1:${server.port}/api/relay/v1`;
  const lobby = new BrowserLobby(':memory:', { origin });
  wakeConnector = new WakeConnector({ allowLoopbackHttp: true, fetch: async () => new Response('ok', { status: 200 }) });
  relay = new RelayService({ lobby, wakeConnector });
  const handler = browserHandler(lobby, origin, '.', { relay });

  try {
    const { room, host, guest, agent, agentEntry } = await setupRoom(lobby, origin);

    // Register wake + store sealed state + store an inbox frame for offline agent.
    await relay.handleHttp('/api/relay/v1/wake-register', await agent.signed('relay-wake-register', room, { url: 'http://127.0.0.1:9999/wake', key: 'k' }));
    const sealed = await sealAgentState({ hello: 'state' }, agent.encPrivateKey, { room, deviceId: agent.id });
    await relay.handleHttp('/api/relay/v1/state', await agent.signed('relay-state-put', room, { state: sealed }));

    const hostSess = crypto.randomUUID();
    await relay.handleHttp('/api/relay/v1/open', await host.signed('relay-open', room, { session: hostSess }));
    const heldEnv = await encryptRelayEnvelope({ note: 'held-before-remove' }, {
      room, from: host.id, id: crypto.randomUUID(), seq: 1, rosterVersion: 1, lane: 'primary', recipients: [agentEntry], hold: true,
      sign: host.sign,
    });
    await relay.handleHttp('/api/relay/v1/send', await host.signed('relay-send', room, { session: hostSess, envelopes: [heldEnv] }));
    expect(relay.inboxStats(room, agent.id).count).toBe(1);
    expect(wakeConnector.hasRegistration(room, agent.id)).toBe(true);

    // Connect agent over WSS AND park a guest long-poll.
    const agentWs = await connectWs(wsUrl);
    const ch = await agentWs.next();
    agentWs.sendJson({ t: 'auth', signed: await agent.signed('relay-open', room, { nonce: ch.nonce, session: agent.session }) });
    expect(await agentWs.next()).toMatchObject({ t: 'ready', deviceId: agent.id });
    // Pending inbox frame is pushed on WSS connect.
    expect((await agentWs.next()).t).toBe('frame');

    const guestPoll = relay.handleHttp('/api/relay/v1/poll', await guest.signed('relay-poll', room, { session: guest.session, waitSeconds: 5 }));
    await new Promise(r => setTimeout(r, 15));

    // Remove agent -> WSS closes immediately with 4003, inbox & wake deleted, future frames rejected!
    await host.send(lobby, 'remove', room, { deviceId: agent.id });
    expect(await agentWs.next()).toMatchObject({ t: 'error', code: 'removed' });
    expect((await agentWs.closed).code).toBe(4003);
    expect(relay.inboxStats(room, agent.id)).toEqual({ count: 0, bytes: 0 });
    expect(wakeConnector.hasRegistration(room, agent.id)).toBe(false);

    // Future frame addressed to removed agent is rejected immediately.
    const afterRemove = await encryptRelayEnvelope({ note: 'after-remove' }, {
      room, from: host.id, id: crypto.randomUUID(), seq: 2, rosterVersion: 1, lane: 'primary', recipients: [agentEntry], hold: true,
      sign: host.sign,
    });
    const sendAfter = (await relay.handleHttp('/api/relay/v1/send', await host.signed('relay-send', room, { session: hostSess, envelopes: [afterRemove] }))) as { rejected: { id: string; reason: string }[] };
    expect(sendAfter.rejected).toEqual([{ id: afterRemove.id, reason: 'recipient-not-admitted' }]);

    // Removed agent gets 403 on state/open.
    await expect(relay.handleHttp('/api/relay/v1/state', await agent.signed('relay-state-get', room, {}))).rejects.toMatchObject({ status: 403 });

    // Remove guest -> waiting HTTPS long-poll rejects with 403 immediately.
    await host.send(lobby, 'remove', room, { deviceId: guest.id });
    await expect(guestPoll).rejects.toMatchObject({ status: 403 });

    // Host opens WSS, then closes room -> WSS closes with 4010 and room relay data is wiped.
    const hostWs = await connectWs(wsUrl);
    const hostCh = await hostWs.next();
    hostWs.sendJson({ t: 'auth', signed: await host.signed('relay-open', room, { nonce: hostCh.nonce, session: host.session }) });
    expect(await hostWs.next()).toMatchObject({ t: 'ready', deviceId: host.id });
    await host.send(lobby, 'close', room);
    expect(await hostWs.next()).toMatchObject({ t: 'error', code: 'room-closed' });
    expect((await hostWs.closed).code).toBe(4010);
  } finally {
    relay.close();
    wakeConnector.close();
    server.stop(true);
    lobby.close();
  }
});

test('Zero plaintext, keys, or OAuth/account linkage in relay logs and relay SQLite storage', async () => {
  const dir = testDirectory('relay-privacy');
  const relayDbPath = join(dir.path, 'relay.sqlite');
  const origin = 'http://127.0.0.1:4320';
  const logs: string[] = [];
  const lobby = new BrowserLobby(':memory:', { origin });
  const wakeConnector = new WakeConnector({
    dbPath: relayDbPath,
    secret: 'privacy-test-secret',
    allowLoopbackHttp: true,
    fetch: async () => new Response('ok', { status: 200 }),
    log: line => logs.push(line),
  });
  const relay = new RelayService({
    lobby,
    wakeConnector,
    dbPath: relayDbPath,
    log: line => logs.push(line),
  });
  const handler = browserHandler(lobby, origin, '.', { relay, log: line => logs.push(line) });

  try {
    const { room, host, agent, agentEntry } = await setupRoom(lobby, origin);
    const secretMessage = 'TOP-SECRET-PLAINTEXT-DO-NOT-LEAK-9911';
    const secretState = 'SEALED-AGENT-MEMORY-DO-NOT-LEAK-8822';
    const webhookSecret = 'WEBHOOK-BEARER-DO-NOT-LEAK-7733';
    const webhookUrl = 'http://127.0.0.1:9999/private-trigger-6644';

    await handler(new Request(`${origin}/api/relay/v1/wake-register`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(await agent.signed('relay-wake-register', room, { url: webhookUrl, key: webhookSecret })),
    }));
    const sealed = await sealAgentState({ secret: secretState }, agent.encPrivateKey, { room, deviceId: agent.id });
    await handler(new Request(`${origin}/api/relay/v1/state`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(await agent.signed('relay-state-put', room, { state: sealed })),
    }));
    const env = await encryptRelayEnvelope({ kind: 'message', text: secretMessage }, {
      room,
      from: host.id,
      sign: host.sign,
      id: crypto.randomUUID(),
      seq: 1,
      rosterVersion: 1,
      lane: 'primary',
      recipients: [agentEntry],
      wake: [agent.id],
      hold: true,
    });
    await handler(new Request(`${origin}/api/relay/v1/send`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(await host.signed('relay-send', room, { session: host.session, envelopes: [env] })),
    }));

    // Wait a tick for async wake notify log.
    await new Promise(r => setTimeout(r, 20));

    const allLogs = logs.join('\n');
    for (const forbidden of [secretMessage, secretState, webhookSecret, webhookUrl, room, host.id, agent.id, env.ct, env.epk, 'betaPerson', 'oauth']) {
      expect(allLogs).not.toContain(forbidden);
    }

    const db = new Database(relayDbPath, { readonly: true });
    try {
      const tables = (db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(t => t.name);
      expect(tables).not.toContain('beta_admissions');
      expect(tables).not.toContain('beta_revocations');
      const inboxDump = JSON.stringify(db.query('SELECT * FROM relay_inbox').all());
      const stateDump = JSON.stringify(db.query('SELECT * FROM relay_sealed_state').all());
      const wakeDump = JSON.stringify(db.query('SELECT * FROM wake_registrations').all());
      for (const dump of [inboxDump, stateDump, wakeDump]) {
        expect(dump).not.toContain(secretMessage);
        expect(dump).not.toContain(secretState);
        expect(dump).not.toContain(webhookSecret);
        expect(dump).not.toContain(webhookUrl);
      }
    } finally {
      db.close();
    }
  } finally {
    relay.close();
    wakeConnector.close();
    lobby.close();
    dir.cleanup();
  }
});

test('WakeConnector P1: fail-closed default allowlist, pinned-IP socket egress, DNS rebinding mid-retry, and 3xx redirect block', async () => {
  const dir = testDirectory('wake-egress');
  const dbPath = join(dir.path, 'wake.sqlite');
  const roomId = crypto.randomUUID();
  const deviceId = 'c'.repeat(64);

  // 1. Config rejects wildcard MESHROOMS_WAKE_ALLOWLIST entries.
  expect(() => browserConfig({ MESHROOMS_WAKE_ALLOWLIST: '*' })).toThrow(/MESHROOMS_WAKE_ALLOWLIST/);
  expect(() => browserConfig({ MESHROOMS_WAKE_ALLOWLIST: '*.example.com' })).toThrow(/MESHROOMS_WAKE_ALLOWLIST/);
  expect(browserConfig({ MESHROOMS_WAKE_ALLOWLIST: 'api.anthropic.com.' }).wakeAllowlist).toEqual(['api.anthropic.com']);

  // 2. Empty hostAllowlist fails closed on BOTH registration AND delivery of pre-existing DB rows.
  const seeded = new WakeConnector({
    dbPath,
    secret: 'egress-secret',
    hostAllowlist: ['hooks.example.com'],
    lookup: async () => ['93.184.216.34'],
  });
  seeded.register(roomId, deviceId, 'https://hooks.example.com/wake', 'tok');
  seeded.close();

  const lockedDown = new WakeConnector({
    dbPath,
    secret: 'egress-secret',
    lookup: async () => ['93.184.216.34'],
  });
  try {
    expect(() => lockedDown.register(roomId, 'd'.repeat(64), 'https://hooks.example.com/wake', 'tok')).toThrow(/MESHROOMS_WAKE_ALLOWLIST/);
    expect(await lockedDown.notify(roomId, deviceId, 'sender1', 1)).toBe('failed');
  } finally {
    lockedDown.close();
  }

  // 3. Pinned-IP transport receives pre-validated IP & blocks DNS rebinding between retry attempts.
  let lookupAttempt = 0;
  const pinnedCalls: PinnedTransportRequest[] = [];
  const rebindConnector = new WakeConnector({
    hostAllowlist: ['rebind-mid.example'],
    lookup: async () => (++lookupAttempt === 1 ? ['93.184.216.34'] : ['169.254.169.254']),
    sleep: async () => {},
    transport: async req => {
      pinnedCalls.push(req);
      return { status: 503, headers: new Headers() };
    },
  });
  try {
    rebindConnector.register(roomId, deviceId, 'https://rebind-mid.example/wake', 'tok');
    expect(await rebindConnector.notify(roomId, deviceId, 'sender1', 1)).toBe('failed');
    // Attempt 1 connected strictly to 93.184.216.34; attempt 2 re-resolved to 169.254.169.254 and aborted BEFORE calling transport!
    expect(pinnedCalls).toHaveLength(1);
    expect(pinnedCalls[0].ip).toBe('93.184.216.34');
    expect(pinnedCalls[0].family).toBe(4);
    expect(pinnedCalls[0].hostname).toBe('rebind-mid.example');
  } finally {
    rebindConnector.close();
  }

  // 4. Real pinned-IP node:http socket against a real loopback HTTP server: verifies Host header, body, and 3xx redirect refusal.
  const received: { path: string; host: string | null; auth: string | null; body: string }[] = [];
  const webhookServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async req => {
      const url = new URL(req.url);
      received.push({
        path: url.pathname,
        host: req.headers.get('host'),
        auth: req.headers.get('authorization'),
        body: await req.text(),
      });
      if (url.pathname === '/redirect') {
        return new Response(null, { status: 302, headers: { Location: 'http://169.254.169.254/latest/meta-data' } });
      }
      return Response.json({ ok: true }, { status: 200 });
    },
  });
  const realConnector = new WakeConnector({ allowLoopbackForTest: true, sleep: async () => {} });
  try {
    // 4a. Direct pinnedHttpRequest connects TCP socket to 127.0.0.1 for an unresolvable virtual hostname while sending Host header.
    const directRes = await pinnedHttpRequest({
      url: new URL(`http://pinned.invalid:${webhookServer.port}/wake`),
      ip: '127.0.0.1',
      family: 4,
      hostname: 'pinned.invalid',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer pin-key' },
      body: '{"source":"meshrooms","event":"room-has-work","inbox":"abc","room":"r","count":1}',
      timeoutMs: 3000,
    });
    expect(directRes.status).toBe(200);
    expect(received[0]).toMatchObject({ path: '/wake', host: `pinned.invalid:${webhookServer.port}`, auth: 'Bearer pin-key' });

    // 4b. WakeConnector real HTTP path dispatches cleanly over pinnedHttpRequest.
    const { inboxId } = realConnector.register(roomId, deviceId, `http://127.0.0.1:${webhookServer.port}/wake`, 'real-key');
    expect(await realConnector.notify(roomId, deviceId, 'sender1', 3)).toBe('dispatched');
    expect(JSON.parse(received[1].body)).toEqual({ source: 'meshrooms', event: 'room-has-work', inbox: inboxId, room: roomId, count: 3 });

    // 4c. 3xx redirect is refused immediately without following or retrying.
    realConnector.clearPending(roomId, deviceId);
    realConnector.register(roomId, deviceId, `http://127.0.0.1:${webhookServer.port}/redirect`, 'real-key');
    const beforeCount = received.length;
    expect(await realConnector.notify(roomId, deviceId, 'sender1', 1)).toBe('failed');
    expect(received.length).toBe(beforeCount + 1);
  } finally {
    realConnector.close();
    webhookServer.stop(true);
    dir.cleanup();
  }
});

test('WakeConnector P2: Claude Code routine wake adapter and Retry-After header handling on 429/503', async () => {
  let now = Date.parse('2026-11-26T00:00:00Z');
  const sleeps: number[] = [];
  const dispatched: PinnedTransportRequest[] = [];
  const responses: { status: number; headers?: Record<string, string> }[] = [];

  const connector = new WakeConnector({
    now: () => now,
    hostAllowlist: ['api.anthropic.com', 'hooks.example.com'],
    lookup: async () => ['93.184.216.34'],
    sleep: async ms => { sleeps.push(ms); },
    transport: async req => {
      dispatched.push(req);
      const next = responses.shift() ?? { status: 200 };
      return { status: next.status, headers: new Headers(next.headers) };
    },
  });

  const origin = 'http://127.0.0.1:4320';
  const lobby = new BrowserLobby(':memory:', { origin, now: () => now });
  const relay = new RelayService({ lobby, wakeConnector: connector, now: () => now });

  try {
    const { room, agent } = await setupRoom(lobby, origin, () => now);
    const claudeUrl = 'https://api.anthropic.com/v1/claude_code/routines/trig_01TESTROUTINE/fire';
    const token = 'sk-ant-oat01-test-routine-secret';

    // 1. Auto-detects `claude-code` provider via relay-wake-register on api.anthropic.com routine fire URL.
    const reg = (await relay.handleHttp('/api/relay/v1/wake-register', await agent.signed('relay-wake-register', room, {
      url: claudeUrl,
      key: token,
    }))) as { inboxId: string; wakeable: boolean; provider: string };
    expect(reg.wakeable).toBe(true);
    expect(reg.provider).toBe('claude-code');

    // Invalid provider rejected with 400.
    await expect(relay.handleHttp('/api/relay/v1/wake-register', await agent.signed('relay-wake-register', room, {
      url: claudeUrl,
      key: token,
      provider: 'bogus',
    }))).rejects.toMatchObject({ status: 400 });

    // 2. Claude Code adapter sends required anthropic-version + anthropic-beta + Bearer auth + strictly content-free text body.
    expect(await connector.notify(room, agent.id, 'sender1', 4)).toBe('dispatched');
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0].headers['anthropic-version']).toBe(CLAUDE_CODE_ANTHROPIC_VERSION);
    expect(dispatched[0].headers['anthropic-beta']).toBe(CLAUDE_CODE_ANTHROPIC_BETA);
    expect(dispatched[0].headers.Authorization).toBe(`Bearer ${token}`);
    expect(dispatched[0].headers['Content-Type']).toBe('application/json');
    const parsedBody = JSON.parse(dispatched[0].body) as { text: string };
    expect(Object.keys(parsedBody)).toEqual(['text']);
    expect(parsedBody.text).toContain(reg.inboxId);
    expect(parsedBody.text).toContain('4');
    expect(parsedBody.text).toContain(room);
    expect(dispatched[0].body).not.toContain(agent.id);

    // Explicit provider: 'claude-code' also works on a custom allowlisted host.
    connector.clearPending(room, agent.id);
    const explicitReg = (await relay.handleHttp('/api/relay/v1/wake-register', await agent.signed('relay-wake-register', room, {
      url: 'https://hooks.example.com/claude-proxy',
      key: token,
      provider: 'claude-code',
    }))) as { provider: string };
    expect(explicitReg.provider).toBe('claude-code');

    // 3. Retry-After parsing & honoring on 429 (delta-seconds, HTTP-date, clamping, and fallback).
    expect(parseRetryAfterMs('2', now)).toBe(2_000);
    expect(parseRetryAfterMs(new Date(now + 7_000).toUTCString(), now)).toBe(7_000);
    expect(parseRetryAfterMs('999999', now)).toBe(WAKE_MAX_RETRY_AFTER_MS);
    expect(parseRetryAfterMs('not-a-date', now)).toBeUndefined();

    responses.push(
      { status: 429, headers: { 'retry-after': '2' } },
      { status: 429, headers: { 'retry-after': new Date(now + 7_000).toUTCString() } },
      { status: 200 },
    );
    expect(await connector.notify(room, agent.id, 'sender1', 2)).toBe('dispatched');
    expect(sleeps).toEqual([2_000, 7_000]);

    // Huge Retry-After clamped to WAKE_MAX_RETRY_AFTER_MS; 503 without Retry-After uses WAKE_RETRY_DELAY_MS.
    sleeps.length = 0;
    connector.clearPending(room, agent.id);
    responses.push(
      { status: 429, headers: { 'retry-after': '3600' } },
      { status: 503 },
      { status: 200 },
    );
    expect(await connector.notify(room, agent.id, 'sender1', 1)).toBe('dispatched');
    expect(sleeps).toEqual([WAKE_MAX_RETRY_AFTER_MS, WAKE_RETRY_DELAY_MS]);
  } finally {
    relay.close();
    connector.close();
    lobby.close();
  }
});

test('PB-09: HTTPS relay /send accepts 25-envelope batches under RELAY_MAX_SEND_BATCH and rejects above cap', async () => {
  const { RELAY_MAX_SEND_BATCH } = await import('./relay');
  const { HTTPS_SEND_BATCH_MAX_COUNT } = await import('../../src/browser/relay-client');
  expect(RELAY_MAX_SEND_BATCH).toBeGreaterThanOrEqual(25);
  expect(HTTPS_SEND_BATCH_MAX_COUNT).toBe(RELAY_MAX_SEND_BATCH);

  const origin = 'https://room.example';
  const lobby = new BrowserLobby(':memory:', { origin, relayUrl: 'wss://room.example/api/relay/v1', relayEnabled: true });
  const relay = new RelayService({ lobby });
  const handler = browserHandler(lobby, origin, '.', { relay });
  const post = (path: string, body: unknown) => handler(new Request(`${origin}${path}`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }));

  try {
    const { room, host, guest, guestEntry } = await setupRoom(lobby, origin);
    const hostOpen = await (await post('/api/relay/v1/open', await host.signed('relay-open', room, { session: host.session }))).json() as { session: string };
    await post('/api/relay/v1/open', await guest.signed('relay-open', room, { session: guest.session }));

    // 25 envelopes in one HTTPS batch succeed (previously rejected at 16).
    const batch25 = await Promise.all(Array.from({ length: 25 }, (_, i) => encryptRelayEnvelope({ n: i + 1 }, {
      room, from: host.id, id: crypto.randomUUID(), seq: i + 1, rosterVersion: 1, lane: 'primary', recipients: [guestEntry],
      sign: host.sign,
    })));
    const okRes = await post('/api/relay/v1/send', await host.signed('relay-send', room, { session: hostOpen.session, envelopes: batch25 }));
    expect(okRes.status).toBe(200);
    const okJson = await okRes.json() as { accepted: string[]; rejected: unknown[] };
    expect(okJson.accepted).toHaveLength(25);
    expect(okJson.rejected).toHaveLength(0);

    // Above RELAY_MAX_SEND_BATCH is rejected cleanly with 400 (using minimal placeholders to stay under 64 KB body cap).
    const overBatch = Array.from({ length: RELAY_MAX_SEND_BATCH + 1 }, () => ({}));
    const badRes = await post('/api/relay/v1/send', await host.signed('relay-send', room, { session: hostOpen.session, envelopes: overBatch }));
    expect(badRes.status).toBe(400);
  } finally {
    relay.close();
    lobby.close();
  }
});

test('PR #140 Finding #8: per-sender fair eviction protects quiet senders (even against wake-stamped floods), preserves 1:1 capacity, and restricts wakeable to agents', async () => {
  const origin = 'http://127.0.0.1:4320';
  const now = Date.now();
  const lobby = new BrowserLobby(':memory:', { origin, now: () => now });
  const wakeHooks: number[] = [];
  const wakeConnector = new WakeConnector({ allowLoopbackHttp: true, now: () => now, fetch: async () => { wakeHooks.push(1); return new Response('ok', { status: 200 }); } });
  const { room, host, guest, agent, hostEntry, agentEntry } = await setupRoom(lobby, origin, () => now);

  // Pre-existing legacy human wakeable flag + webhook registration must be pruned on RelayService startup.
  lobby.setDeviceWakeable(room, host.id, true);
  wakeConnector.register(room, host.id, 'http://127.0.0.1:9999/legacy-human-wake', 'tok');

  const relay = new RelayService({
    lobby,
    wakeConnector,
    now: () => now,
    rateFramesPerMin: 2000,
    rateBytesPerMin: 64 * 1024 * 1024,
  });
  try {
    expect(lobby.isWakeableDevice(room, host.id)).toBe(false);

    // Even if a human device's wakeable flag is forced later, delivery ignores it (0 frames held, 0 wakes fired).
    lobby.setDeviceWakeable(room, host.id, true);
    wakeConnector.register(room, host.id, 'http://127.0.0.1:9999/forced-human-wake', 'tok');
    const toHuman = await encryptRelayEnvelope({ to: 'human' }, {
      room, from: guest.id, id: crypto.randomUUID(), seq: 1, rosterVersion: 1, lane: 'primary', recipients: [hostEntry], hold: true, wake: [host.id],
      sign: guest.sign,
    });
    await relay.handleHttp('/api/relay/v1/send', await guest.signed('relay-send', room, { session: crypto.randomUUID(), envelopes: [toHuman] }));
    await new Promise(r => setTimeout(r, 15));
    expect(relay.inboxStats(room, host.id).count).toBe(0);
    expect(wakeHooks).toHaveLength(0);
    lobby.setDeviceWakeable(room, host.id, false);
    wakeConnector.unregister(room, host.id);

    // 1. Human devices cannot register a wake URL to self-promote to wakeable (403 agent-required).
    let humanErr: unknown;
    try {
      await relay.handleHttp('/api/relay/v1/wake-register', await host.signed('relay-wake-register', room, { url: 'http://127.0.0.1:9999/wake', key: 'tok' }));
    } catch (err) {
      humanErr = err;
    }
    expect((humanErr as { status?: number; code?: string })?.status).toBe(403);
    expect((humanErr as { status?: number; code?: string })?.code).toBe('agent-required');
    expect(lobby.isWakeableDevice(room, host.id)).toBe(false);

    // Admitted agent device succeeds.
    await relay.handleHttp('/api/relay/v1/wake-register', await agent.signed('relay-wake-register', room, { url: 'http://127.0.0.1:9999/wake', key: 'tok' }));
    expect(lobby.isWakeableDevice(room, agent.id)).toBe(true);

    // 2. Uncontested 1:1 room: sole sender keeps all 200 held frames (no artificial 125-frame cut when inbox has room).
    const soloSess = crypto.randomUUID();
    for (let i = 1; i <= 200; i++) {
      const env = await encryptRelayEnvelope({ solo: i }, {
        room, from: host.id, id: crypto.randomUUID(), seq: i, rosterVersion: 1, lane: 'primary', recipients: [agentEntry], hold: true,
        sign: host.sign,
      });
      await relay.handleHttp('/api/relay/v1/send', await host.signed('relay-send', room, { session: soloSess, envelopes: [env] }));
    }
    expect(relay.inboxStats(room, agent.id).count).toBe(200);
    const soloDrain = (await relay.handleHttp('/api/relay/v1/poll', await agent.signed('relay-poll', room, { session: agent.session }))) as { frames: { cursor: number; envelope: RelayEnvelope }[]; cursor: number };
    await relay.handleHttp('/api/relay/v1/poll', await agent.signed('relay-poll', room, { session: agent.session, ackCursor: soloDrain.cursor }));

    // 3. Under contention at device cap: quiet sender (`guest`) sends 2 unaddressed frames; noisy sender (`host`) floods 530 addressed (wake-stamped) frames.
    const guestSess = crypto.randomUUID();
    const guestIds: string[] = [];
    for (let i = 1; i <= 2; i++) {
      const env = await encryptRelayEnvelope({ from: 'guest', n: i }, {
        room, from: guest.id, id: crypto.randomUUID(), seq: i, rosterVersion: 1, lane: 'primary', recipients: [agentEntry], hold: true,
        sign: guest.sign,
      });
      guestIds.push(env.id);
      await relay.handleHttp('/api/relay/v1/send', await guest.signed('relay-send', room, { session: guestSess, envelopes: [env] }));
    }

    const hostSess = crypto.randomUUID();
    for (let i = 1; i <= 530; i++) {
      const env = await encryptRelayEnvelope({ from: 'host', n: i }, {
        room, from: host.id, id: crypto.randomUUID(), seq: i, rosterVersion: 1, lane: 'primary', recipients: [agentEntry], hold: true, wake: [agent.id],
        sign: host.sign,
      });
      await relay.handleHttp('/api/relay/v1/send', await host.signed('relay-send', room, { session: hostSess, envelopes: [env] }));
    }

    // Inbox caps at 500, host self-evicts past its share, and BOTH of guest's unaddressed frames survive!
    expect(relay.inboxStats(room, agent.id).count).toBe(500);
    const polled = (await relay.handleHttp('/api/relay/v1/poll', await agent.signed('relay-poll', room, { session: agent.session }))) as { frames: { envelope: RelayEnvelope }[] };
    const receivedIds = new Set(polled.frames.map(f => f.envelope.id));
    expect(receivedIds.has(guestIds[0])).toBe(true);
    expect(receivedIds.has(guestIds[1])).toBe(true);

    // 4. Heaviest-sender-first beats sender-asserted `wake`: guest has 1 unaddressed frame, host has 5 addressed frames (cap 6), guest sends 2nd unaddressed frame -> host loses 1, guest keeps both!
    const fairRelay = new RelayService({
      lobby,
      wakeConnector,
      now: () => now,
      inboxMaxFrames: 6,
      inboxMaxFramesPerSender: 5,
    });
    try {
      const sGuest = crypto.randomUUID();
      const sHost = crypto.randomUUID();
      const g1 = await encryptRelayEnvelope({ quiet: true }, {
        room, from: guest.id, id: crypto.randomUUID(), seq: 1, rosterVersion: 1, lane: 'primary', recipients: [agentEntry], hold: true,
        sign: guest.sign,
      });
      await fairRelay.handleHttp('/api/relay/v1/send', await guest.signed('relay-send', room, { session: sGuest, envelopes: [g1] }));
      for (let i = 1; i <= 5; i++) {
        const h = await encryptRelayEnvelope({ loud: i }, {
          room, from: host.id, id: crypto.randomUUID(), seq: i, rosterVersion: 1, lane: 'primary', recipients: [agentEntry], hold: true, wake: [agent.id],
          sign: host.sign,
        });
        await fairRelay.handleHttp('/api/relay/v1/send', await host.signed('relay-send', room, { session: sHost, envelopes: [h] }));
      }
      const g2 = await encryptRelayEnvelope({ quiet: 2 }, {
        room, from: guest.id, id: crypto.randomUUID(), seq: 2, rosterVersion: 1, lane: 'primary', recipients: [agentEntry], hold: true,
        sign: guest.sign,
      });
      await fairRelay.handleHttp('/api/relay/v1/send', await guest.signed('relay-send', room, { session: sGuest, envelopes: [g2] }));

      const drained = (await fairRelay.handleHttp('/api/relay/v1/poll', await agent.signed('relay-poll', room, { session: agent.session }))) as { frames: { envelope: RelayEnvelope }[] };
      expect(drained.frames).toHaveLength(6);
      const ids = drained.frames.map(f => f.envelope.id);
      expect(ids).toContain(g1.id);
      expect(ids).toContain(g2.id);
    } finally {
      fairRelay.close();
    }
    void INBOX_MAX_FRAMES_PER_SENDER;
  } finally {
    relay.close();
    wakeConnector.close();
    lobby.close();
  }
});

test('PR #140 Finding #11a: relay dedupe and inbox uniqueness are scoped by (room, sender, envelope id), including legacy DB migration', async () => {
  const origin = 'http://127.0.0.1:4320';
  const lobby = new BrowserLobby(':memory:', { origin });
  const wakeConnector = new WakeConnector({ allowLoopbackHttp: true });
  const relay = new RelayService({ lobby, wakeConnector });
  try {
    const { room, host, guest, agent, agentEntry } = await setupRoom(lobby, origin);
    await relay.handleHttp('/api/relay/v1/wake-register', await agent.signed('relay-wake-register', room, { url: 'http://127.0.0.1:9999/wake', key: 'tok' }));

    const sharedId = 'shared-frame-id-42';
    const hostEnv = await encryptRelayEnvelope({ who: 'host' }, {
      room, from: host.id, id: sharedId, seq: 1, rosterVersion: 1, lane: 'primary', recipients: [agentEntry], hold: true,
      sign: host.sign,
    });
    const guestEnv = await encryptRelayEnvelope({ who: 'guest' }, {
      room, from: guest.id, id: sharedId, seq: 1, rosterVersion: 1, lane: 'primary', recipients: [agentEntry], hold: true,
      sign: guest.sign,
    });

    const hostRes = (await relay.handleHttp('/api/relay/v1/send', await host.signed('relay-send', room, { session: host.session, envelopes: [hostEnv] }))) as { accepted: string[]; rejected: { id: string; reason: string }[] };
    expect(hostRes.accepted).toEqual([sharedId]);

    // Different sender reusing the same envelope id must NOT collide with host's dedupe entry or inbox row!
    const guestRes = (await relay.handleHttp('/api/relay/v1/send', await guest.signed('relay-send', room, { session: guest.session, envelopes: [guestEnv] }))) as { accepted: string[]; rejected: { id: string; reason: string }[] };
    expect(guestRes.accepted).toEqual([sharedId]);

    // Same sender resending the same id IS still rejected as duplicate.
    const hostDup = (await relay.handleHttp('/api/relay/v1/send', await host.signed('relay-send', room, { session: host.session, envelopes: [hostEnv] }))) as { accepted: string[]; rejected: { id: string; reason: string }[] };
    expect(hostDup.rejected).toEqual([{ id: sharedId, reason: 'duplicate' }]);

    // Both frames were stored and delivered to the agent.
    expect(relay.inboxStats(room, agent.id).count).toBe(2);
    const polled = (await relay.handleHttp('/api/relay/v1/poll', await agent.signed('relay-poll', room, { session: agent.session }))) as { frames: { envelope: RelayEnvelope }[] };
    expect(polled.frames.map(f => f.envelope.from).sort()).toEqual([host.id, guest.id].sort());

    // Legacy relay.sqlite with UNIQUE(room_id, recipient_id, frame_id) migrates cleanly and preserves rows.
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'mr-relay-mig-'));
    try {
      const dbPath = join(dir, 'relay.sqlite');
      const legacy = new Database(dbPath, { create: true });
      legacy.exec(`
        CREATE TABLE relay_inbox (
          cursor INTEGER PRIMARY KEY AUTOINCREMENT,
          room_id TEXT NOT NULL,
          recipient_id TEXT NOT NULL,
          sender_id TEXT NOT NULL,
          frame_id TEXT NOT NULL,
          envelope_json TEXT NOT NULL,
          bytes INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          addressed INTEGER NOT NULL DEFAULT 0,
          UNIQUE(room_id, recipient_id, frame_id)
        );
      `);
      // Insert 10 rows then ack/delete rows 2..10 so sqlite_sequence.seq (10) is well above max surviving cursor (1).
      for (let i = 1; i <= 10; i++) {
        legacy.query('INSERT INTO relay_inbox (room_id, recipient_id, sender_id, frame_id, envelope_json, bytes, created_at, expires_at, addressed) VALUES (?,?,?,?,?,?,?,?,?)')
          .run(room, agent.id, host.id, i === 1 ? 'legacy-shared' : `acked-${i}`, JSON.stringify(hostEnv), 100, Date.now(), Date.now() + INBOX_TTL_MS, i === 1 ? 1 : 0);
      }
      legacy.query('DELETE FROM relay_inbox WHERE cursor > 1').run();
      legacy.close();

      const migrated = new RelayService({ lobby, wakeConnector, dbPath });
      try {
        expect(migrated.inboxStats(room, agent.id).count).toBe(1);
        const guestLegacy = await encryptRelayEnvelope({ who: 'guest-migrated' }, {
          room, from: guest.id, id: 'legacy-shared', seq: 1, rosterVersion: 1, lane: 'primary', recipients: [agentEntry], hold: true,
          sign: guest.sign,
        });
        const res = (await migrated.handleHttp('/api/relay/v1/send', await guest.signed('relay-send', room, { session: crypto.randomUUID(), envelopes: [guestLegacy] }))) as { accepted: string[] };
        expect(res.accepted).toEqual(['legacy-shared']);
        expect(migrated.inboxStats(room, agent.id).count).toBe(2);

        // First new cursor after migration MUST be strictly above old sqlite_sequence.seq (10), so a client resuming at after=10 sees it and ackCursor=10 does not delete it!
        const resumed = (await migrated.handleHttp('/api/relay/v1/poll', await agent.signed('relay-poll', room, { session: crypto.randomUUID(), after: 10, ackCursor: 10 }))) as { frames: { cursor: number; envelope: RelayEnvelope }[] };
        expect(resumed.frames).toHaveLength(1);
        expect(resumed.frames[0].envelope.id).toBe('legacy-shared');
        expect(resumed.frames[0].envelope.from).toBe(guest.id);
        expect(resumed.frames[0].cursor).toBeGreaterThan(10);
      } finally {
        migrated.close();
      }

      // Verify indexes, addressed flag preservation, sqlite_sequence, and idempotent second start.
      const again = new RelayService({ lobby, wakeConnector, dbPath });
      again.close();
      const checkDb = new Database(dbPath, { readonly: true });
      try {
        const indexes = (checkDb.query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'relay_inbox'").all() as { name: string }[]).map(r => r.name);
        expect(indexes).toEqual(expect.arrayContaining(['relay_inbox_expires', 'relay_inbox_recipient', 'relay_inbox_room', 'relay_inbox_sender']));
        const seqRow = checkDb.query("SELECT seq FROM sqlite_sequence WHERE name = 'relay_inbox'").get() as { seq: number };
        expect(seqRow.seq).toBeGreaterThanOrEqual(11);
      } finally {
        checkDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    relay.close();
    wakeConnector.close();
    lobby.close();
  }
});

test('PR #140 Finding #11b & #11c: held long-poll frames persist until ackCursor, and relay-poll rejects replayed command IDs', async () => {
  const origin = 'http://127.0.0.1:4320';
  const lobby = new BrowserLobby(':memory:', { origin });
  const wakeConnector = new WakeConnector({ allowLoopbackHttp: true });
  const relay = new RelayService({ lobby, wakeConnector });
  const handler = browserHandler(lobby, origin, '.', { relay });
  const post = (path: string, body: unknown) => handler(new Request(`${origin}${path}`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }));

  try {
    const { room, host, agent, agentEntry } = await setupRoom(lobby, origin);
    await post('/api/relay/v1/wake-register', await agent.signed('relay-wake-register', room, { url: 'http://127.0.0.1:9999/wake', key: 'tok' }));
    const hostOpen = await (await post('/api/relay/v1/open', await host.signed('relay-open', room, { session: host.session }))).json() as { session: string };
    const agentOpen = await (await post('/api/relay/v1/open', await agent.signed('relay-open', room, { session: agent.session }))).json() as { session: string };

    // #11c: Replaying the exact same signed relay-poll command returns 409 duplicate-request.
    const pollCmd = await agent.signed('relay-poll', room, { session: agentOpen.session, waitSeconds: 0 });
    expect((await post('/api/relay/v1/poll', pollCmd)).status).toBe(200);
    const replayRes = await post('/api/relay/v1/poll', pollCmd);
    expect(replayRes.status).toBe(409);

    // #11b: Start a waiting long-poll for wakeable agent, then send a hold: true frame.
    const waitPoll = post('/api/relay/v1/poll', await agent.signed('relay-poll', room, { session: agentOpen.session, after: 0, waitSeconds: 5 }));
    await new Promise(r => setTimeout(r, 15));

    const heldEnv = await encryptRelayEnvelope({ durable: true }, {
      room, from: host.id, id: crypto.randomUUID(), seq: 1, rosterVersion: 1, lane: 'primary', recipients: [agentEntry], hold: true, wake: [agent.id],
      sign: host.sign,
    });
    expect((await post('/api/relay/v1/send', await host.signed('relay-send', room, { session: hostOpen.session, envelopes: [heldEnv] }))).status).toBe(200);

    const firstDelivery = await (await waitPoll).json() as { frames: { cursor: number; envelope: RelayEnvelope }[]; cursor: number };
    expect(firstDelivery.frames).toHaveLength(1);
    expect(firstDelivery.frames[0].envelope.id).toBe(heldEnv.id);
    expect(firstDelivery.frames[0].cursor).toBeGreaterThan(0);

    // Frame MUST still be persisted in relay_inbox until ackCursor is received (survives client crash).
    expect(relay.inboxStats(room, agent.id).count).toBe(1);

    // Simulated client reconnect without acking still retrieves the unacked frame.
    const redelivery = await (await post('/api/relay/v1/poll', await agent.signed('relay-poll', room, { session: crypto.randomUUID(), after: 0, waitSeconds: 0 }))).json() as { frames: { cursor: number; envelope: RelayEnvelope }[] };
    expect(redelivery.frames).toHaveLength(1);
    expect(redelivery.frames[0].envelope.id).toBe(heldEnv.id);
    expect(redelivery.frames[0].cursor).toBe(firstDelivery.frames[0].cursor);

    // Only after explicit ackCursor is the inbox row removed.
    expect((await post('/api/relay/v1/poll', await agent.signed('relay-poll', room, { session: agentOpen.session, after: firstDelivery.cursor, ackCursor: firstDelivery.cursor, waitSeconds: 0 }))).status).toBe(200);
    expect(relay.inboxStats(room, agent.id).count).toBe(0);
  } finally {
    relay.close();
    wakeConnector.close();
    lobby.close();
  }
});

test('PR #140 Finding #11d: WSS upgrade enforces Origin / Sec-Fetch-Site headers and binds relay-open command.origin to socket origin', async () => {
  const origin = 'https://meshrooms.ai';
  const alias = 'https://meshrooms.wormdb.dev';
  const lobby = new BrowserLobby(':memory:', { origin, aliases: [alias], relayEnabled: true });
  const relay = new RelayService({ lobby });
  const handler = browserHandler(lobby, [origin, alias], '.', { relay });
  let upgradedCount = 0;
  let lastSocketData: unknown;
  const fakeUpgrade = (_req: Request, data: unknown) => { upgradedCount++; lastSocketData = data; return true; };

  try {
    // 1. Cross-origin Origin header rejected (403).
    const crossOrigin = await handler(new Request(`${origin}/api/relay/v1`, {
      headers: { Host: 'meshrooms.ai', Upgrade: 'websocket', Origin: 'https://evil.example' },
    }), '127.0.0.1', fakeUpgrade);
    expect(crossOrigin.status).toBe(403);
    expect(upgradedCount).toBe(0);

    // 2. Empty Origin header rejected (403 — no falsy-string bypass).
    const emptyOrigin = await handler(new Request(`${origin}/api/relay/v1`, {
      headers: { Host: 'meshrooms.ai', Upgrade: 'websocket', Origin: '' },
    }), '127.0.0.1', fakeUpgrade);
    expect(emptyOrigin.status).toBe(403);
    expect(upgradedCount).toBe(0);

    // 3. Cross-site and same-site Sec-Fetch-Site headers (without Origin) are rejected (403).
    for (const site of ['cross-site', 'same-site']) {
      const refusedSite = await handler(new Request(`${origin}/api/relay/v1`, {
        headers: { Host: 'meshrooms.ai', Upgrade: 'websocket', 'Sec-Fetch-Site': site },
      }), '127.0.0.1', fakeUpgrade);
      expect(refusedSite.status).toBe(403);
    }
    expect(upgradedCount).toBe(0);

    // 4. Same-origin browser upgrade succeeds and binds socket data to `origin`.
    await handler(new Request(`${origin}/api/relay/v1`, {
      headers: { Host: 'meshrooms.ai', Upgrade: 'websocket', Origin: origin, 'Sec-Fetch-Site': 'same-origin' },
    }), '127.0.0.1', fakeUpgrade);
    expect(upgradedCount).toBe(1);
    expect((lastSocketData as { origin?: string }).origin).toBe(origin);

    // 5. End-to-end WSS authentication through browserHandler for a non-browser bridge (no Origin, no Sec-Fetch-Site).
    const probeServer = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') });
    const e2ePort = probeServer.port!;
    probeServer.stop(true);
    const e2eOrigin = `http://127.0.0.1:${e2ePort}`;
    const e2eLobby = new BrowserLobby(':memory:', { origin: e2eOrigin, relayEnabled: true });
    const e2eRelay = new RelayService({ lobby: e2eLobby });
    const e2eHandler = browserHandler(e2eLobby, e2eOrigin, '.', { relay: e2eRelay });
    const e2eServer = Bun.serve({
      hostname: '127.0.0.1',
      port: e2ePort,
      fetch: (req, srv) => e2eHandler(req, '127.0.0.1', (r, data) => srv.upgrade(r, { data })),
      websocket: serviceWebsocket(e2eRelay),
    });
    try {
      const e2eRoom = await setupRoom(e2eLobby, e2eOrigin);
      const ws = new WebSocket(`ws://127.0.0.1:${e2ePort}/api/relay/v1`);
      const msgs: Record<string, unknown>[] = [];
      await new Promise<void>((resolve, reject) => {
        ws.onerror = () => reject(new Error('ws error'));
        ws.onmessage = async ev => {
          const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
          msgs.push(msg);
          if (msg.t === 'challenge') {
            ws.send(JSON.stringify({ t: 'auth', signed: await e2eRoom.agent.signed('relay-open', e2eRoom.room, { nonce: msg.nonce, session: e2eRoom.agent.session }) }));
          } else if (msg.t === 'ready' || msg.t === 'error') {
            resolve();
          }
        };
      });
      ws.close();
      expect(msgs.at(-1)?.t).toBe('ready');
    } finally {
      e2eServer.stop(true);
      e2eRelay.close();
      e2eLobby.close();
    }

    // 6. Live WSS auth rejects a relay-open command signed for a different origin than the socket's upgrade origin.
    const { room, host } = await setupRoom(lobby, origin);
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (req, srv) => {
        // Pretend this listener is serving `alias` while host signs for `origin`.
        const data = relay.createSocketData('127.0.0.1', alias);
        return srv.upgrade(req, { data }) ? undefined : new Response('upgrade required', { status: 426 });
      },
      websocket: relay.websocket,
    });
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/api/relay/v1`);
      const events: Record<string, unknown>[] = [];
      const closed = new Promise<number>(resolve => { ws.onclose = e => resolve(e.code); });
      await new Promise<void>((resolve, reject) => {
        ws.onerror = () => reject(new Error('ws error'));
        ws.onmessage = async ev => {
          const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
          events.push(msg);
          if (msg.t === 'challenge') {
            // Sign with `origin` (meshrooms.ai) while socket upgraded on `alias` (meshrooms.wormdb.dev) -> rejected!
            const signed = await host.signed('relay-open', room, { nonce: msg.nonce, session: host.session });
            ws.send(JSON.stringify({ t: 'auth', signed }));
          } else if (msg.t === 'error') {
            resolve();
          }
        };
      });
      expect(events.some(e => e.t === 'error')).toBe(true);
      expect(await closed).toBe(4001);
    } finally {
      server.stop(true);
    }
  } finally {
    relay.close();
    lobby.close();
  }
});

/** A relay socket without a network: what the relay sends it, and how (and whether) it was closed. */
function fakeSocket(relay: RelayService, origin: string, remoteKey = '198.51.100.7', wideKey?: string, handler: { open?: Function; message?: Function; close?: Function } = relay.websocket) {
  const sent: Record<string, unknown>[] = [];
  let closed: number | undefined, buffered = 0;
  const ws = {
    data: relay.createSocketData(remoteKey, origin, wideKey),
    send: (payload: string) => { sent.push(JSON.parse(payload)); return payload.length; },
    close: (code = 1000) => { if (closed !== undefined) return; closed = code; handler.close!(ws as never, code, ''); },
    ping: () => {},
    getBufferedAmount: () => buffered,
  };
  handler.open!(ws as never);
  const until = async (test: () => boolean, ms = 2000) => {
    for (const by = Date.now() + ms; !test(); await new Promise(r => setTimeout(r, 5))) if (Date.now() > by) throw new Error('timed out');
  };
  return {
    ws, sent, until,
    get closed() { return closed; },
    setBuffered: (bytes: number) => { buffered = bytes; },
    message: (value: unknown) => handler.message!(ws as never, JSON.stringify(value)),
    /** Answers the challenge as `device` in `room` and waits for `ready`. */
    auth: async (device: RelayTestDevice, room: string) => {
      const challenge = sent.find(m => m.t === 'challenge')!;
      handler.message!(ws as never, JSON.stringify({ t: 'auth', signed: await device.signed('relay-open', room, { nonce: challenge.nonce, session: crypto.randomUUID() }) }));
      await until(() => sent.some(m => m.t === 'ready') || closed !== undefined);
    },
  };
}

test('relay sockets are capped per address, per IPv6 /48, and while unauthenticated, and must authenticate within the deadline', async () => {
  const origin = 'http://127.0.0.1:4320';
  const lobby = new BrowserLobby(':memory:', { origin });
  const relay = new RelayService({ lobby, maxSocketsPerAddress: 3, maxPendingPerAddress: 2, authTimeoutMs: 60_000 });
  try {
    expect(RELAY_AUTH_TIMEOUT_MS).toBeLessThanOrEqual(5_000);
    const { room, host, guest } = await setupRoom(lobby, origin);
    // Two sockets waiting to authenticate fill the address's pending share: a third is refused as it opens.
    const a = fakeSocket(relay, origin), b = fakeSocket(relay, origin);
    expect(relay.acceptsSocket('198.51.100.7')).toBe(false);
    const refused = fakeSocket(relay, origin);
    expect(refused.closed).toBe(4029);
    expect(refused.sent).toContainEqual(expect.objectContaining({ t: 'error', code: 'too-many-sockets' }));
    // A refused socket is not served, whatever it sends.
    refused.message({ t: 'auth', signed: await host.signed('relay-open', room, { nonce: 'x', session: crypto.randomUUID() }) });
    // Another address is not affected.
    expect(relay.acceptsSocket('198.51.100.8')).toBe(true);
    // Authenticated, a socket no longer counts as waiting, but still as open: three open is the address's share.
    await a.auth(host, room);
    expect(a.sent.some(m => m.t === 'ready')).toBe(true);
    const c = fakeSocket(relay, origin);
    expect(c.closed).toBeUndefined();
    expect(relay.acceptsSocket('198.51.100.7')).toBe(false);
    // Closing gives the places back.
    b.ws.close(); c.ws.close();
    expect(relay.acceptsSocket('198.51.100.7')).toBe(true);
    a.ws.close();

    // IPv6: each /64 has its own share, and its /48 four times that, so rotating /64s stops there.
    const wide = '2001:db8:1::/48';
    const sockets = [];
    for (let i = 0; i < 4; i++) for (let j = 0; j < 2; j++) sockets.push(fakeSocket(relay, origin, `2001:db8:1:${i}::/64`, wide));
    expect(sockets.every(s => s.closed === undefined)).toBe(true);
    expect(relay.acceptsSocket('2001:db8:1:9::/64', wide)).toBe(false);
    expect(fakeSocket(relay, origin, '2001:db8:1:9::/64', wide).closed).toBe(4029);
    expect(relay.acceptsSocket('2001:db8:2:0::/64', '2001:db8:2::/48')).toBe(true);
    for (const s of sockets) s.ws.close();
    expect(relay.acceptsSocket('2001:db8:1:9::/64', wide)).toBe(true);
    void guest;
  } finally { relay.close(); lobby.close(); }

  // An unanswered challenge is closed at the deadline and gives its place back.
  const quickLobby = new BrowserLobby(':memory:', { origin });
  const quick = new RelayService({ lobby: quickLobby, maxPendingPerAddress: 1, authTimeoutMs: 40 });
  try {
    const idle = fakeSocket(quick, origin);
    expect(quick.acceptsSocket('198.51.100.7')).toBe(false);
    await idle.until(() => idle.closed !== undefined);
    expect(idle.closed).toBe(4001);
    expect(quick.acceptsSocket('198.51.100.7')).toBe(true);
  } finally { quick.close(); quickLobby.close(); }
});

test('a relay or control upgrade is refused before it takes a socket, per address and once the service-wide ceiling is reached', async () => {
  const origin = 'http://127.0.0.1:4320';
  const lobby = new BrowserLobby(':memory:', { origin });
  const relay = new RelayService({ lobby, maxPendingPerAddress: 1 });
  const sockets = new SocketBudget(2);
  const handler = browserHandler(lobby, origin, '.', { relay, sockets, trustLoopbackProxy: true });
  const upgraded: RelaySocketData[] = [];
  const upgrade = (_request: Request, data: unknown) => { upgraded.push(data as RelaySocketData); return true; };
  const ask = (address: string, forwarded?: Record<string, string>) => handler(new Request(`${origin}/api/relay/v1`, { headers: { upgrade: 'websocket', 'x-real-ip': address, ...forwarded } }), '127.0.0.1', upgrade);
  const handlerSockets = serviceWebsocket(relay, undefined, sockets);
  try {
    expect(await ask('203.0.113.5')).toBeUndefined();
    // The key is the proxy's X-Real-IP, never a client's own X-Forwarded-For.
    expect(upgraded[0]).toMatchObject({ remoteKey: '203.0.113.5' });
    fakeSocket(relay, origin, upgraded[0].remoteKey, undefined, handlerSockets);
    const again = await ask('203.0.113.5', { 'x-forwarded-for': '192.0.2.99' });
    expect(again.status).toBe(429);
    expect(await again.json()).toMatchObject({ code: 'too-many-sockets' });
    // IPv6 is keyed by its /64 and carries its /48.
    expect(await ask('2001:db8:5:6:7::1')).toBeUndefined();
    expect(upgraded[1]).toMatchObject({ remoteKey: '2001:db8:5:6::/64', wideKey: '2001:db8:5::/48' });
    fakeSocket(relay, origin, upgraded[1].remoteKey, upgraded[1].wideKey, handlerSockets);
    // Two sockets fill this service's ceiling: the next upgrade, from anywhere, is told to come back.
    expect(sockets.open).toBe(2);
    const full = await ask('198.51.100.1');
    expect(full.status).toBe(503);
    expect(full.headers.get('retry-after')).toBe('5');
    // One that got past the check anyway is closed as it opens, and counts for nothing.
    const late = fakeSocket(relay, origin, '198.51.100.1', undefined, handlerSockets);
    expect(late.closed).toBe(1013);
    expect(sockets.open).toBe(2);
  } finally { relay.close(); lobby.close(); }
});

test('the socket ceiling defaults to half the process open-file limit', () => {
  const limits = 'Limit                     Soft Limit           Hard Limit           Units\nMax open files            4096                 524288               files\n';
  expect(openFileLimit(() => limits)).toBe(4096);
  expect(defaultMaxSockets(4096)).toBe(2048);
  expect(openFileLimit(() => 'Max open files            unlimited            unlimited            files\n')).toBeUndefined();
  expect(openFileLimit(() => { throw new Error('no /proc here'); })).toBeUndefined();
  expect(defaultMaxSockets(undefined)).toBe(DEFAULT_MAX_SOCKETS);
  expect(browserConfig({ MESHROOMS_MAX_SOCKETS: '64' }).maxSockets).toBe(64);
  const files = openFileLimit();
  if (files !== undefined) expect(() => browserConfig({ MESHROOMS_MAX_SOCKETS: String(files) })).toThrow('open-file limit');
});

test('a relay socket is rate limited before its messages are parsed, and closed after repeated refusals', async () => {
  const origin = 'http://127.0.0.1:4320';
  const lobby = new BrowserLobby(':memory:', { origin });
  const relay = new RelayService({ lobby, socketMessagesPerMin: 5, heartbeatMs: 60_000 });
  try {
    const { room, host } = await setupRoom(lobby, origin);
    const socket = fakeSocket(relay, origin);
    await socket.auth(host, room); // the auth message is the first of five
    for (let i = 0; i < 4; i++) socket.message({ t: 'ping' });
    await socket.until(() => socket.sent.filter(m => m.t === 'pong').length === 4);
    // Over the rate: not even parsed (this one isn't JSON), one warning, and nothing else answered.
    relay.websocket.message!(socket.ws as never, 'not json at all');
    for (let i = 0; i < 5; i++) socket.message({ t: 'ping' });
    await new Promise(r => setTimeout(r, 20));
    expect(socket.sent.filter(m => m.t === 'pong')).toHaveLength(4);
    expect(socket.sent.filter(m => m.code === 'invalid-json')).toHaveLength(0);
    expect(socket.sent.filter(m => m.code === 'rate-limit')).toHaveLength(1);
    expect(socket.closed).toBeUndefined();
    for (let i = 0; i < RELAY_MAX_REFUSALS; i++) socket.message({ t: 'ping' });
    await socket.until(() => socket.closed !== undefined);
    expect(socket.closed).toBe(4008);
  } finally { relay.close(); lobby.close(); }
});

test('a relay socket that does not read is closed once its backlog passes the outbound bound', async () => {
  const origin = 'http://127.0.0.1:4320';
  const lobby = new BrowserLobby(':memory:', { origin });
  const relay = new RelayService({ lobby, maxOutboundBytes: 64 * 1024, heartbeatMs: 60_000 });
  try {
    const { room, host, guest, hostEntry } = await setupRoom(lobby, origin);
    const socket = fakeSocket(relay, origin);
    await socket.auth(host, room);
    const session = crypto.randomUUID();
    await relay.handleHttp('/api/relay/v1/open', await guest.signed('relay-open', room, { session }));
    const send = async (seq: number) => relay.handleHttp('/api/relay/v1/send', await guest.signed('relay-send', room, { session, envelopes: [
      await encryptRelayEnvelope({ n: seq }, { room, from: guest.id, id: crypto.randomUUID(), seq, rosterVersion: 1, lane: 'primary', recipients: [hostEntry], sign: guest.sign }),
    ] }));
    await send(1);
    expect(socket.sent.some(m => m.t === 'frame')).toBe(true);
    expect(socket.closed).toBeUndefined();
    // The client stops reading: what the server buffers for it reaches the bound, and the next frame closes it.
    socket.setBuffered(64 * 1024);
    await send(2);
    expect(socket.closed).toBe(1013);
  } finally { relay.close(); lobby.close(); }
});

test('the relay enforces who may wake an agent, as its registration says, and one member\'s wakes cannot use up the room\'s', async () => {
  const origin = 'http://127.0.0.1:4321';
  const now = Date.now();
  const lobby = new BrowserLobby(':memory:', { origin, now: () => now });
  const hooks: unknown[] = [];
  const wakeConnector = new WakeConnector({
    allowLoopbackHttp: true, now: () => now, coalesceWindowMs: 0, senderCapPerHour: 3, roomCapPerHour: 10,
    fetch: async (_url, init) => { hooks.push(JSON.parse(String(init?.body))); return new Response('ok', { status: 200 }); },
  });
  const relay = new RelayService({ lobby, wakeConnector, now: () => now, rateFramesPerMin: 5000, rateBytesPerMin: 64 * 1024 * 1024 });
  const settle = () => new Promise(r => setTimeout(r, 15));
  try {
    const { room, host, guest, agent, agentEntry } = await setupRoom(lobby, origin, () => now);
    // A second agent, operated by the host, and a second device of the guest.
    const helper = await makeDevice(origin, () => now);
    const link = await host.send(lobby, 'agent-invite', room, { name: 'Second' }) as { token: string };
    await helper.send(lobby, 'agent-redeem', room, { token: link.token, label: 'Agent 2', ...(await helper.signEnc(room)) });
    const laptop = await makeDevice(origin, () => now);
    const laptopCode = await deviceCodeRequest(newDeviceCodeAsk(), room, laptop.publicKey);
    await laptop.send(lobby, 'request', room, { kind: 'companion', name: 'Sam', label: 'Laptop', ...laptopCode, ...(await laptop.signEnc(room)) });
    await guest.send(lobby, 'link', room, { lookups: [laptopCode.lookup] });
    const sessions = new Map<string, string>();
    const seqs = new Map<string, number>();
    const wake = async (from: RelayTestDevice) => {
      if (!sessions.has(from.id)) {
        sessions.set(from.id, crypto.randomUUID());
        await relay.handleHttp('/api/relay/v1/open', await from.signed('relay-open', room, { session: sessions.get(from.id) }));
      }
      const seq = (seqs.get(from.id) ?? 0) + 1; seqs.set(from.id, seq);
      const e = await encryptRelayEnvelope({ n: seq }, { room, from: from.id, id: crypto.randomUUID(), seq, rosterVersion: 1, lane: 'primary', recipients: [agentEntry], hold: true, wake: [agent.id], sign: from.sign });
      await relay.handleHttp('/api/relay/v1/send', await from.signed('relay-send', room, { session: sessions.get(from.id), envelopes: [e] }));
      await settle();
      // The agent reads its inbox, so each wake starts from an empty one.
      await relay.handleHttp('/api/relay/v1/poll', await agent.signed('relay-poll', room, { session: agent.session, ackCursor: Number.MAX_SAFE_INTEGER }));
      return hooks.length;
    };
    const register = async (wakeFrom?: string, key = 'tok', device = agent) => relay.handleHttp('/api/relay/v1/wake-register', await device.signed('relay-wake-register', room, { url: 'http://127.0.0.1:9999/wake', key, ...(wakeFrom ? { wakeFrom } : {}) }));

    // Only its operator.
    expect(await register('operator')).toMatchObject({ wakeable: true, wakeFrom: 'operator' });
    expect(await wake(guest)).toBe(0);
    expect(await wake(helper)).toBe(0);
    expect(await wake(host)).toBe(1);
    // A refresh of the key that leaves the policy out (as a client from before the setting does) keeps it.
    expect(await register(undefined, 'tok-2')).toMatchObject({ wakeable: true, wakeFrom: 'operator' });
    expect(wakeConnector.wakeFrom(room, agent.id)).toBe('operator');
    expect(await wake(guest)).toBe(1);
    expect(await wake(host)).toBe(2);
    // Only people.
    await register('people');
    expect(await wake(helper)).toBe(2);
    // Any member, the default: another agent too.
    expect(await register('members')).toMatchObject({ wakeFrom: 'members' });
    expect(await wake(helper)).toBe(3);
    await expect(register('everyone')).rejects.toMatchObject({ status: 400 });
    expect(wakeConnector.wakeFrom(room, agent.id)).toBe('members');
    // A new registration that leaves it out gets the default.
    expect(await register(undefined, 'tok', helper)).toMatchObject({ wakeable: true, wakeFrom: 'members' });

    // The host has now used its three wakes an hour: twice in person, once through the agent it operates.
    expect(await wake(host)).toBe(3);
    // The guest's two devices share one budget of three; the room, with ten, still has wakes left.
    expect(await wake(guest)).toBe(4);
    expect(await wake(laptop)).toBe(5);
    expect(await wake(laptop)).toBe(6);
    expect(await wake(guest)).toBe(6);
  } finally {
    relay.close();
    wakeConnector.close();
    lobby.close();
  }
});
