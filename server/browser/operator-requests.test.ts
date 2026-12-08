import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { deviceCodeRequest, newDeviceCodeAsk } from '../../src/browser/device-code';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installFakeIndexedDB, fakeStorage } from '../../src/browser/test-indexeddb';
import { BrowserPeers } from '../../src/browser/peers';
import { claimFence } from '../../src/browser/storage';
import {
  buildNextHostRoster,
  BrowserAgent,
  askOperatorBrowser,
  cancelOperatorRequestBrowser,
  relayWakeRegister,
  runBridge,
  waitOperatorRequest,
} from '../browser-agent';
import {
  OPERATOR_REQUEST_MAX_PENDING,
  OPERATOR_REQUEST_MIN_TTL_MS,
  signOperatorRequest,
  signOperatorResponse,
  buildOperatorRequestBody,
} from '../../src/browser/operator-requests';
import type { SignedRoster } from '../../src/browser/relay-crypto';
import type { RoomStatus } from '../../src/browser/protocol';
import { BrowserLobby } from './lobby';
import { browserHandler } from './http';
import { RELAY_STATE_MAX_BODY_BYTES, RelayService, type RelaySocketData } from './relay';
import { WakeConnector } from './wake-connector';
import { agentCli, parseCliArgs, parseCliOperatorOptions } from '../agent-cli';
import { TOOL_SCHEMAS, handleMessage, toolArgv } from '../mcp';

const tempDirs: string[] = [];
const cleanups: (() => void | Promise<void>)[] = [];

function makeTempDir(prefix = 'mr-opreq-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn(); } catch { /* ignore */ }
  }
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

async function waitFor(predicate: () => boolean, timeoutMs = 10_000, stepMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(stepMs);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function startStack() {
  const dir = makeTempDir('mr-opreq-stack-');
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
  const lobby = new BrowserLobby(lobbyDbPath, { origin, relayUrl, invites: 'off', maxRooms: 64 });
  const wakeConnector = new WakeConnector({
    dbPath: relayDbPath,
    secret: 'operator-requests-e2e-test-secret-32bytes!',
    allowLoopbackHttp: true,
    retryDelayMs: 50,
    log: l => logs.push(l),
  });
  relay = new RelayService({ lobby, wakeConnector, dbPath: relayDbPath, log: l => logs.push(l) });
  handler = browserHandler(lobby, origin, dir, { apiLimit: 2000, relay });

  const stop = () => {
    try { server.stop(true); } catch { /* ignore */ }
    try { relay.close(); } catch { /* ignore */ }
    try { wakeConnector.close(); } catch { /* ignore */ }
    try { lobby.close(); } catch { /* ignore */ }
  };
  cleanups.push(stop);
  return { origin, relayUrl, lobby, relay, wakeConnector, lobbyDbPath, relayDbPath, logs, stop };
}

/** Creates a `BrowserPeers` instance wired to a `BrowserAgent`'s real keys and `RelayClient`. */
async function createRelayPeers(params: {
  agent: BrowserAgent;
  roomId: string;
  hostPin: string;
  status: RoomStatus;
  now?: () => number;
}) {
  const { agent, roomId, hostPin } = params;
  const id = await agent.ensureIdentity();
  const session = crypto.randomUUID();
  let peers!: BrowserPeers;
  let messages: unknown[] = [];
  const relayClient = await agent.createRelayClient({
    relayUrl: params.status.relayUrl,
    session,
    rosterVersion: () => params.status.roster?.body.version ?? 1,
    onEnvelope: (env, meta) => peers.handleRelayEnvelope(env, meta.cursor),
  });
  const fakeApi = {
    command: (action: string, _room: string, payload: Record<string, unknown> = {}) =>
      agent.command(action as never, payload),
  };
  peers = new BrowserPeers(
    fakeApi as never,
    roomId,
    id.id,
    session,
    m => { messages = m; },
    () => {},
    () => {},
    () => {},
    () => {},
    () => {},
    () => {},
    params.now ?? (() => Date.now()),
    {
      hostPin,
      signFn: v => agent.sign(v),
      publicKey: id.publicKey,
      decryptRelay: (env, opts) => agent.decryptRelay(env, opts),
      createRelayClient: () => relayClient,
    },
  );
  peers.fenced(await claimFence(`owner:${id.id}:${roomId}`));
  await peers.load();
  const deviceStatus: RoomStatus = {
    ...params.status,
    deviceId: id.id,
    memberId: params.status.devices?.find(d => d.id === id.id)?.memberId,
  };
  await peers.update(deviceStatus);
  cleanups.push(() => peers.close());
  return { peers, relayClient, id, messages: () => messages };
}

async function setupThreePartyRoom(stack: ReturnType<typeof startStack>, options: { wakeableAgent?: boolean } = {}) {
  const roomId = crypto.randomUUID();
  const aliceHome = makeTempDir('mr-alice-');
  const bobDesktopHome = makeTempDir('mr-bob-desk-');
  const bobPhoneHome = makeTempDir('mr-bob-phone-');
  const bobAgentHome = makeTempDir('mr-bob-agent-');
  const aliceAgentHome = makeTempDir('mr-alice-agent-');

  const alice = new BrowserAgent(aliceHome, stack.origin, roomId, { person: { identityFile: join(aliceHome, 'id.json') } });
  const bobDesktop = new BrowserAgent(bobDesktopHome, stack.origin, roomId, { person: { identityFile: join(bobDesktopHome, 'id.json') } });
  const bobPhone = new BrowserAgent(bobPhoneHome, stack.origin, roomId, { person: { identityFile: join(bobPhoneHome, 'id.json') } });
  const bobAgent = new BrowserAgent(bobAgentHome, stack.origin, roomId);
  const aliceAgent = new BrowserAgent(aliceAgentHome, stack.origin, roomId);

  const aliceId = await alice.ensureIdentity();
  const bobDesktopId = await bobDesktop.ensureIdentity();
  const bobPhoneId = await bobPhone.ensureIdentity();
  const bobAgentId = await bobAgent.ensureIdentity();
  const aliceAgentId = await aliceAgent.ensureIdentity();

  // 1. Alice creates the room and admits Bob Desktop.
  await alice.command('create', { title: 'Shared Ops Room', name: 'Alice', label: 'Alice Browser', ...(await alice.encBinding()) });
  await alice.command('settings', { guestAgentApproval: false });

  await bobDesktop.command('request', { kind: 'person', name: 'Bob', label: 'Bob Desktop', ...(await bobDesktop.encBinding()) });
  const aliceAfterBobReq = await alice.command('status', { session: crypto.randomUUID() }) as RoomStatus;
  await alice.command('decide', { requestId: aliceAfterBobReq.requests![0]!.id, admit: true });

  // 2. Bob links Bob Phone as a second human device.
  // The phone makes its device code and asks with what it derives (src/browser/device-code.ts); Bob types the code.
  const phoneCode = await deviceCodeRequest(newDeviceCodeAsk(), roomId, bobPhoneId.publicKey);
  await bobPhone.command('request', { kind: 'companion', name: 'Bob', label: 'Bob Phone', ...phoneCode, ...(await bobPhone.encBinding()) });
  await bobDesktop.command('link', { lookups: [phoneCode.lookup] });

  // 3. Bob invites BobBot; Alice invites AliceBot.
  const bobInvite = await bobDesktop.command('agent-invite', { name: 'BobBot' }) as { token: string };
  await bobAgent.command('agent-redeem', { token: bobInvite.token, label: 'BobBot Runner', ...(await bobAgent.encBinding()) });

  const aliceInvite = await alice.command('agent-invite', { name: 'AliceBot' }) as { token: string };
  await aliceAgent.command('agent-redeem', { token: aliceInvite.token, label: 'AliceBot Runner', ...(await aliceAgent.encBinding()) });

  writeFileSync(join(bobAgent.dir, 'room.json'), JSON.stringify({
    origin: stack.origin,
    roomId,
    hostPin: aliceId.id.slice(0, 32),
  }), { mode: 0o600 });

  let wakeServer: ReturnType<typeof Bun.serve> | undefined;
  if (options.wakeableAgent) {
    wakeServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response('ok', { status: 200 }),
    });
    cleanups.push(() => wakeServer?.stop(true));
    const reg = await relayWakeRegister(bobAgent, `http://127.0.0.1:${wakeServer.port}/wake`, 'bob-bot-wake-secret-12345');
    expect(reg.wakeable).toBe(true);
  }

  const publishRoster = async (prev?: SignedRoster): Promise<SignedRoster> => {
    const status = await alice.command('status', { session: crypto.randomUUID() }) as RoomStatus;
    const next = await buildNextHostRoster(status, aliceId.id, prev ?? status.roster, v => alice.sign(v), undefined, undefined, () => true);
    if (!next) return status.roster!;
    await alice.command('roster-publish', { roster: next });
    return next;
  };
  const roster = await publishRoster();
  const latestStatus = await alice.command('status', { session: crypto.randomUUID() }) as RoomStatus;

  return {
    roomId,
    alice, bobDesktop, bobPhone, bobAgent, aliceAgent,
    aliceId, bobDesktopId, bobPhoneId, bobAgentId, aliceAgentId,
    hostPin: aliceId.id.slice(0, 32),
    roster,
    latestStatus,
    publishRoster,
  };
}

describe('Operator-Only Private Agent Requests — E2E Relay, Zero Leakage, Multi-Device & CLI/MCP', () => {
  test('3-party room: Bob agent asks operator -> Bob desktop & phone decrypt; Alice never sees it; 0 room_audit_log & 0 chat entries; phone responds -> agent & desktop resolve', async () => {
    installFakeIndexedDB();
    fakeStorage.records.clear();
    const stack = startStack();
    const env = await setupThreePartyRoom(stack);

    const alicePeers = await createRelayPeers({ agent: env.alice, roomId: env.roomId, hostPin: env.hostPin, status: env.latestStatus });
    const bobDeskPeers = await createRelayPeers({ agent: env.bobDesktop, roomId: env.roomId, hostPin: env.hostPin, status: env.latestStatus });
    const bobPhonePeers = await createRelayPeers({ agent: env.bobPhone, roomId: env.roomId, hostPin: env.hostPin, status: env.latestStatus });

    // Track all envelopes received by Alice AND all envelopes sent over the relay that target Bob only.
    const aliceDeliveredKinds: string[] = [];
    const origAliceEnv = alicePeers.peers.handleRelayEnvelope.bind(alicePeers.peers);
    alicePeers.peers.handleRelayEnvelope = (async (envelope, cursor) => {
      try {
        const sender = env.roster.body.devices.find(d => d.id === envelope.from);
        if (sender) {
          const dec = await env.alice.decryptRelay<{ kind?: string; body?: { kind?: string } }>(envelope, { senderSignKey: sender.sign });
          aliceDeliveredKinds.push(String(dec.packet?.kind ?? dec.packet?.body?.kind ?? 'unknown'));
        }
      } catch { /* ignore */ }
      return origAliceEnv(envelope, cursor);
    }) as typeof alicePeers.peers.handleRelayEnvelope;

    const bobOnlyEnvelopes: import('../../src/browser/relay-crypto').RelayEnvelope[] = [];
    const relayAny = stack.relay as unknown as {
      processFrame: (roomId: string, deviceId: string, sessionState: unknown, rawEnvelope: unknown) => unknown;
    };
    const origProcessFrame = relayAny.processFrame.bind(stack.relay);
    relayAny.processFrame = (roomId: string, deviceId: string, sessionState: unknown, rawEnvelope: unknown) => {
      if (deviceId === env.bobAgentId.id && rawEnvelope && typeof rawEnvelope === 'object') {
        const envelope = rawEnvelope as import('../../src/browser/relay-crypto').RelayEnvelope;
        const recipients = Object.keys(envelope.to ?? {});
        if (!recipients.includes(env.aliceId.id) && !recipients.includes(env.aliceAgentId.id)) {
          bobOnlyEnvelopes.push(envelope);
        }
      }
      return origProcessFrame(roomId, deviceId, sessionState, rawEnvelope);
    };

    await waitFor(() =>
      alicePeers.relayClient.transportState === 'wss'
      && bobDeskPeers.relayClient.transportState === 'wss'
      && bobPhonePeers.relayClient.transportState === 'wss',
    );

    const bridgeAbort = new AbortController();
    const bridgeRun = runBridge(env.bobAgent, () => {}, {
      signal: bridgeAbort.signal,
      pause: ms => Bun.sleep(Math.min(ms, 25)),
    }).catch(() => undefined);
    cleanups.push(async () => {
      bridgeAbort.abort();
      await bridgeRun;
    });

    // Wait until Bob's agent bridge has verified the roster & connected to relay.
    await waitFor(() => env.bobAgent.members().devices.some(d => d.id === env.bobDesktopId.id) && env.bobAgent.rosterHistory().length > 0);

    // Bob's Agent invokes askOperatorBrowser (blocking until Bob responds).
    const askPromise = askOperatorBrowser(env.bobAgent, {
      draft: {
        title: 'Approve nginx reload on prod-1',
        summary: 'AliceBot requested a route reload.',
        command: 'sudo nginx -t && sudo systemctl reload nginx',
        requestKind: 'approval',
        risk: 'high',
        allowReply: true,
      },
      timeoutSeconds: 15,
      pollMs: 25,
    });
    askPromise.catch(() => {});

    // Both Bob's desktop and Bob's phone receive & decrypt the request.
    await waitFor(() =>
      bobDeskPeers.peers.operatorRequests().pending.length === 1
      && bobPhonePeers.peers.operatorRequests().pending.length === 1,
    );

    const deskReq = bobDeskPeers.peers.operatorRequests().pending[0]!;
    const phoneReq = bobPhonePeers.peers.operatorRequests().pending[0]!;
    expect(deskReq.request.requestId).toBe(phoneReq.request.requestId);
    expect(deskReq.request.risk).toBe('high');
    expect(deskReq.request.command).toBe('sudo nginx -t && sudo systemctl reload nginx');

    // Alice NEVER received any operator-request packet, cannot decrypt Bob-only envelopes, and has 0 chat/requests.
    await Bun.sleep(100);
    expect(aliceDeliveredKinds.some(k => k.startsWith('operator-'))).toBe(false);
    expect(bobOnlyEnvelopes.length).toBeGreaterThanOrEqual(1);
    for (const bobEnv of bobOnlyEnvelopes) {
      expect(Object.keys(bobEnv.to)).not.toContain(env.aliceId.id);
      expect(Object.keys(bobEnv.to)).not.toContain(env.aliceAgentId.id);
      await expect(env.alice.decryptRelay(bobEnv, { senderSignKey: env.bobAgentId.publicKey })).rejects.toThrow();
    }
    expect(alicePeers.peers.operatorRequests().pending).toHaveLength(0);
    expect(alicePeers.peers.operatorRequests().history).toHaveLength(0);
    expect(alicePeers.messages()).toHaveLength(0);
    expect(bobDeskPeers.messages()).toHaveLength(0);
    expect(env.bobAgent.messages()).toHaveLength(0);

    // Verify shared room_audit_log in lobby SQLite has 0 entries for operator requests.
    const lobbyDb = new Database(stack.lobbyDbPath, { readonly: true });
    const auditRows = lobbyDb.query('SELECT action, meta_json FROM room_audit_log WHERE room_id = ?').all(env.roomId) as { action: string; meta_json: string | null }[];
    lobbyDb.close();
    expect(JSON.stringify(auditRows)).not.toContain('operator-request');
    expect(JSON.stringify(auditRows)).not.toContain(deskReq.request.requestId);
    expect(JSON.stringify(alicePeers.peers.auditSnapshot())).not.toContain(deskReq.request.requestId);

    // Bob's phone responds 'approve' with a note -> Agent resolves AND Bob's desktop dismisses!
    const respPacket = await bobPhonePeers.peers.respondOperatorRequest(phoneReq.request.requestId, {
      optionId: 'approve',
      note: 'Approved from phone',
    });
    expect(respPacket.optionId).toBe('approve');

    const agentAnswer = await askPromise;
    expect(agentAnswer).toMatchObject({
      requestId: deskReq.request.requestId,
      status: 'answered',
      optionId: 'approve',
      note: 'Approved from phone',
      responderDeviceId: env.bobPhoneId.id,
    });

    await waitFor(() => bobDeskPeers.peers.operatorRequests().pending.length === 0);
    expect(bobDeskPeers.peers.operatorRequests().history[0]).toMatchObject({
      status: 'answered',
      resolution: {
        status: 'answered',
        optionId: 'approve',
        note: 'Approved from phone',
        responderDeviceId: env.bobPhoneId.id,
      },
    });

    // Private operator-only audit log on Bob's desktop records it locally; clear history leaves pending untouched.
    const deskAudit = bobDeskPeers.peers.operatorAuditLog();
    expect(deskAudit).toHaveLength(1);
    expect(deskAudit[0]).toMatchObject({
      requestId: deskReq.request.requestId,
      roomTitle: 'Shared Ops Room',
      agentName: 'BobBot',
      status: 'answered',
      optionId: 'approve',
      optionLabel: 'Approve',
      note: 'Approved from phone',
    });
    expect(bobDeskPeers.peers.exportOperatorAuditJsonl()).toContain(deskReq.request.requestId);
    await bobDeskPeers.peers.clearOperatorRequestHistory();
    expect(bobDeskPeers.peers.operatorAuditLog()).toHaveLength(0);
  }, 20_000);

  test('offline catch-up: Bob phone offline while desktop answers & expired request dropped -> phone suppresses stale card on reconnect', async () => {
    installFakeIndexedDB();
    fakeStorage.records.clear();
    const stack = startStack();
    const env = await setupThreePartyRoom(stack, { wakeableAgent: true });

    let clock = Date.now();
    const bobDeskPeers = await createRelayPeers({
      agent: env.bobDesktop,
      roomId: env.roomId,
      hostPin: env.hostPin,
      status: env.latestStatus,
      now: () => clock,
    });
    await waitFor(() => bobDeskPeers.relayClient.transportState === 'wss');

    // Start Bob's agent bridge while Bob Phone is completely OFFLINE.
    const bridgeAbort = new AbortController();
    const bridgeRun = runBridge(env.bobAgent, () => {}, {
      signal: bridgeAbort.signal,
      now: () => clock,
      pause: ms => Bun.sleep(Math.min(ms, 25)),
    }).catch(() => undefined);
    cleanups.push(async () => {
      bridgeAbort.abort();
      await bridgeRun;
    });
    await waitFor(() => env.bobAgent.members().devices.some(d => d.id === env.bobDesktopId.id) && env.bobAgent.rosterHistory().length > 0);

    // 1. Agent sends Request A (answered by Desktop while Phone is offline).
    const reqA = await askOperatorBrowser(env.bobAgent, {
      wait: false,
      draft: { title: 'Request A (answered while phone offline)', summary: 'Run migration' },
      now: () => clock,
      pollMs: 25,
    });
    await waitFor(() => bobDeskPeers.peers.operatorRequests().pending.length === 1);
    await bobDeskPeers.peers.respondOperatorRequest(reqA.requestId, { optionId: 'approve' });

    // Wait for agent to receive Request A's answer and mirror the signed response into Phone's inbox.
    await waitFor(() => env.bobAgent.operatorRequestRecord(reqA.requestId, clock)?.status === 'answered');

    // 2. Agent sends Request B with 60s TTL; clock advances past Request B's expiry before Phone wakes up.
    const reqB = await askOperatorBrowser(env.bobAgent, {
      wait: false,
      draft: { title: 'Request B (expires while phone offline)', summary: 'Short TTL', ttlMs: OPERATOR_REQUEST_MIN_TTL_MS },
      now: () => clock,
      pollMs: 25,
    });
    await waitFor(() => bobDeskPeers.peers.operatorRequests().pending.length === 1);

    // Advance clock past Request B's expiry (60s) before Phone connects.
    clock += OPERATOR_REQUEST_MIN_TTL_MS + 1000;

    // 3. Now Bob's Phone wakes up & drains its relay inbox!
    const phoneSurfacedPendingCounts: number[] = [];
    const bobPhonePeers = await createRelayPeers({
      agent: env.bobPhone,
      roomId: env.roomId,
      hostPin: env.hostPin,
      status: env.latestStatus,
      now: () => clock,
    });
    bobPhonePeers.peers.onOperatorRequests(snap => {
      phoneSurfacedPendingCounts.push(snap.pending.length);
    });

    await waitFor(() => bobPhonePeers.peers.operatorRequests().history.some(r => r.request.requestId === reqA.requestId));

    // Request A was suppressed (never surfaced as pending on Phone when catch-up completed, or settled as answered);
    // Request B was expired before Phone received it so it was dropped and NEVER entered pending!
    const phoneSnap = bobPhonePeers.peers.operatorRequests();
    expect(phoneSnap.pending).toHaveLength(0);
    expect(phoneSnap.history.find(r => r.request.requestId === reqB.requestId)).toBeUndefined();
    const recA = phoneSnap.history.find(r => r.request.requestId === reqA.requestId);
    expect(recA?.status).toBe('answered');
  }, 20_000);

  test('spoofing protection: Alice & AliceBot cannot send operator-request to Bob or forge operator-response to BobBot', async () => {
    installFakeIndexedDB();
    fakeStorage.records.clear();
    const stack = startStack();
    const env = await setupThreePartyRoom(stack);

    const bobDeskPeers = await createRelayPeers({ agent: env.bobDesktop, roomId: env.roomId, hostPin: env.hostPin, status: env.latestStatus });
    await waitFor(() => bobDeskPeers.relayClient.transportState === 'wss');

    const aliceMemberId = env.latestStatus.members!.find(m => m.name === 'Alice')!.id;
    const aliceAgentMemberId = env.latestStatus.members!.find(m => m.name === 'AliceBot')!.id;
    const bobMemberId = env.latestStatus.members!.find(m => m.name === 'Bob')!.id;
    const bobDeskEntry = env.roster.body.devices.find(d => d.id === env.bobDesktopId.id)!;

    // 1. Alice (human) & AliceBot (Alice's agent) attempt to send spoofed operator-request claiming operatorId = Bob!
    const aliceRelay = await env.alice.createRelayClient({ relayUrl: stack.relayUrl, rosterVersion: () => env.roster.body.version });
    const aliceAgentRelay = await env.aliceAgent.createRelayClient({ relayUrl: stack.relayUrl, rosterVersion: () => env.roster.body.version });
    cleanups.push(() => { aliceRelay.stop(); aliceAgentRelay.stop(); });
    aliceRelay.start();
    aliceAgentRelay.start();
    await waitFor(() => aliceRelay.transportState === 'wss' && aliceAgentRelay.transportState === 'wss');

    const spoofFromAlice = await signOperatorRequest(buildOperatorRequestBody({
      roomId: env.roomId,
      agentMemberId: aliceMemberId,
      agentDeviceId: env.aliceId.id,
      operatorId: bobMemberId,
      draft: { title: 'Spoof from Alice', summary: 'Not an agent' },
    }), v => env.alice.sign(v), env.aliceId.publicKey);
    aliceRelay.enqueuePacket(spoofFromAlice, {
      rosterVersion: env.roster.body.version,
      lane: 'primary',
      recipients: [bobDeskEntry],
    });

    const spoofFromAliceBot = await signOperatorRequest(buildOperatorRequestBody({
      roomId: env.roomId,
      agentMemberId: aliceAgentMemberId,
      agentDeviceId: env.aliceAgentId.id,
      operatorId: bobMemberId,
      draft: { title: 'Spoof from AliceBot', summary: 'Wrong operator' },
    }), v => env.aliceAgent.sign(v), env.aliceAgentId.publicKey);
    aliceAgentRelay.enqueuePacket(spoofFromAliceBot, {
      rosterVersion: env.roster.body.version,
      lane: 'primary',
      recipients: [bobDeskEntry],
    });

    // 2. Bob's Agent opens a genuine request, then Alice tries to forge an operator-response to Bob's Agent!
    const bridgeAbort = new AbortController();
    const bridgeRun = runBridge(env.bobAgent, () => {}, {
      signal: bridgeAbort.signal,
      pause: ms => Bun.sleep(Math.min(ms, 25)),
    }).catch(() => undefined);
    cleanups.push(async () => {
      bridgeAbort.abort();
      await bridgeRun;
    });
    await waitFor(() => env.bobAgent.members().devices.some(d => d.id === env.bobDesktopId.id) && env.bobAgent.rosterHistory().length > 0);

    const realReq = await askOperatorBrowser(env.bobAgent, {
      wait: false,
      draft: { title: 'Real request from BobBot', summary: 'Check spoofing' },
      pollMs: 25,
    });
    await waitFor(() => bobDeskPeers.peers.operatorRequests().pending.length === 1);
    // Neither of the two spoofed requests from Alice / AliceBot was accepted!
    expect(bobDeskPeers.peers.operatorRequests().pending.map(r => r.request.requestId)).toEqual([realReq.requestId]);

    // Alice tries to forge an operator-response claiming responderDeviceId = Bob Desktop (or Alice)!
    const bobAgentEntry = env.roster.body.devices.find(d => d.id === env.bobAgentId.id)!;
    const forgedResp1 = await signOperatorResponse({
      kind: 'operator-response',
      roomId: env.roomId,
      requestId: realReq.requestId,
      agentDeviceId: env.bobAgentId.id,
      operatorId: bobMemberId,
      responderDeviceId: env.bobDesktopId.id,
      optionId: 'approve',
      at: Date.now(),
    }, v => env.alice.sign(v));
    const forgedResp2 = await signOperatorResponse({
      kind: 'operator-response',
      roomId: env.roomId,
      requestId: realReq.requestId,
      agentDeviceId: env.bobAgentId.id,
      operatorId: bobMemberId,
      responderDeviceId: env.aliceId.id,
      optionId: 'approve',
      at: Date.now(),
    }, v => env.alice.sign(v));
    aliceRelay.enqueuePacket(forgedResp1, { rosterVersion: env.roster.body.version, lane: 'primary', recipients: [bobAgentEntry] });
    aliceRelay.enqueuePacket(forgedResp2, { rosterVersion: env.roster.body.version, lane: 'primary', recipients: [bobAgentEntry] });

    // Bob's Agent itself CANNOT forge an operator-response to Bob's Desktop!
    const bobAgentRelay = await env.bobAgent.createRelayClient({ relayUrl: stack.relayUrl, rosterVersion: () => env.roster.body.version });
    cleanups.push(() => bobAgentRelay.stop());
    bobAgentRelay.start();
    await waitFor(() => bobAgentRelay.transportState === 'wss');
    const forgedFromOwnAgent = await signOperatorResponse({
      kind: 'operator-response',
      roomId: env.roomId,
      requestId: realReq.requestId,
      agentDeviceId: env.bobAgentId.id,
      operatorId: bobMemberId,
      responderDeviceId: env.bobDesktopId.id,
      optionId: 'approve',
      at: Date.now(),
    }, v => env.bobAgent.sign(v));
    bobAgentRelay.enqueuePacket(forgedFromOwnAgent, { rosterVersion: env.roster.body.version, lane: 'primary', recipients: [bobDeskEntry] });

    await Bun.sleep(200);
    // Bob's Agent AND Bob's Desktop MUST still see the request as pending!
    expect(env.bobAgent.operatorRequestRecord(realReq.requestId)?.status).toBe('pending');
    expect(bobDeskPeers.peers.operatorRequests().pending.map(r => r.request.requestId)).toEqual([realReq.requestId]);
  }, 20_000);

  test('enforces OPERATOR_REQUEST_MAX_PENDING = 3 with 429 and frees slot on cancel', async () => {
    installFakeIndexedDB();
    fakeStorage.records.clear();
    const stack = startStack();
    const env = await setupThreePartyRoom(stack);
    const bobDeskPeers = await createRelayPeers({ agent: env.bobDesktop, roomId: env.roomId, hostPin: env.hostPin, status: env.latestStatus });
    await waitFor(() => bobDeskPeers.relayClient.transportState === 'wss');

    const bridgeAbort = new AbortController();
    const bridgeRun = runBridge(env.bobAgent, () => {}, {
      signal: bridgeAbort.signal,
      pause: ms => Bun.sleep(Math.min(ms, 25)),
    }).catch(() => undefined);
    cleanups.push(async () => {
      bridgeAbort.abort();
      await bridgeRun;
    });
    await waitFor(() => env.bobAgent.members().devices.some(d => d.id === env.bobDesktopId.id) && env.bobAgent.rosterHistory().length > 0);

    const ids: string[] = [];
    for (let i = 1; i <= OPERATOR_REQUEST_MAX_PENDING; i++) {
      const res = await askOperatorBrowser(env.bobAgent, {
        wait: false,
        draft: { title: `Pending #${i}`, summary: `Req ${i}` },
        pollMs: 25,
      });
      ids.push(res.requestId);
    }

    let caught: (Error & { status?: number; code?: string }) | undefined;
    try {
      await askOperatorBrowser(env.bobAgent, {
        wait: false,
        draft: { title: 'Pending #4', summary: 'Should 429' },
        pollMs: 25,
      });
    } catch (err) {
      caught = err as Error & { status?: number; code?: string };
    }
    expect(caught?.status).toBe(429);
    expect(caught?.code).toBe('OPERATOR_REQUEST_LIMIT');

    // Cancel #1 -> Bob's desktop dismisses #1 and a 4th request succeeds.
    await waitFor(() => bobDeskPeers.peers.operatorRequests().pending.length === 3);
    const cancelled = await cancelOperatorRequestBrowser(env.bobAgent, { requestId: ids[0]!, reason: 'aborted' });
    expect(cancelled.status).toBe('cancelled');
    await waitFor(() => bobDeskPeers.peers.operatorRequests().pending.length === 2);

    const fourth = await askOperatorBrowser(env.bobAgent, {
      wait: false,
      draft: { title: 'Pending #4 after cancel', summary: 'Allowed now' },
      pollMs: 25,
    });
    expect(fourth.status).toBe('pending');
  }, 20_000);

  test('CLI arg parsing, MCP schema/toolArgv, help output, and agent-join.md naming the commands', async () => {
    const ROOM = '00000000-0000-4000-8000-000000000001';
    const REQ_ID = '00000000-0000-4000-8000-000000000099';

    // Boolean flags --allow-reply and --no-wait are command-aware on ask-operator; --summary takes a value!
    const parsedAsk = parseCliArgs([
      'ask-operator', '--room', ROOM,
      '--title', 'Deploy release',
      '--summary', 'Promote build 42',
      '--command', 'kubectl rollout restart deploy/api',
      '--kind', 'approval',
      '--risk', 'high',
      '--options', 'approve:Approve:primary,deny:Deny:danger',
      '--allow-reply',
      '--ttl', '300',
      '--no-wait',
    ]);
    expect(parsedAsk.command).toBe('ask-operator');
    expect(parsedAsk.values['--title']).toBe('Deploy release');
    expect(parsedAsk.values['--summary']).toBe('Promote build 42');
    expect(parsedAsk.values['--command']).toBe('kubectl rollout restart deploy/api');
    expect(parsedAsk.values['--allow-reply']).toBe('true');
    expect(parsedAsk.values['--no-wait']).toBe('true');
    expect(parsedAsk.values['--ttl']).toBe('300');

    expect(parseCliOperatorOptions('approve:Approve:primary,check:Verify: Step 1:neutral,deny:Deny:danger')).toEqual([
      { id: 'approve', label: 'Approve', tone: 'primary' },
      { id: 'check', label: 'Verify: Step 1', tone: 'neutral' },
      { id: 'deny', label: 'Deny', tone: 'danger' },
    ]);
    expect(() => parseCliOperatorOptions('onlyone:Only')).toThrow();

    // help lists the new CLI commands, and since beta.21 agent-join.md tells a joining agent about them.
    const help = await agentCli(['help']) as { usage: string[] };
    expect(help.usage.some(l => l.startsWith('ask-operator '))).toBe(true);
    expect(help.usage.some(l => l.startsWith('operator-request-wait '))).toBe(true);
    expect(help.usage.some(l => l.startsWith('operator-request-cancel '))).toBe(true);

    const agentJoinMd = readFileSync(join(import.meta.dir, 'agent-join.md'), 'utf8');
    for (const command of ['ask-operator', 'operator-request-wait', 'operator-request-cancel']) expect(agentJoinMd).toContain(command);

    // MCP schemas & toolArgv wiring
    const calls: string[][] = [];
    const listOut: any = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { room: ROOM, call: async a => { calls.push(a); return {}; } });
    const toolNames = listOut.result.tools.map((t: { name: string }) => t.name);
    expect(toolNames).toContain('ask_operator');
    expect(toolNames).toContain('operator_request_wait');
    expect(toolNames).toContain('cancel_operator_request');
    expect(TOOL_SCHEMAS.ask_operator.schema.required).toEqual(['title', 'summary']);

    const argv = toolArgv('ask_operator', {
      request_id: REQ_ID,
      title: 'Confirm rotate',
      summary: 'Rotate key',
      command: 'rotate --now',
      kind: 'confirm',
      risk: 'high',
      options: [{ id: 'confirm', label: 'Confirm, now', tone: 'primary' }, { id: 'abort', label: 'Abort', tone: 'danger' }],
      allow_reply: true,
      ttl_seconds: 120,
      wait: false,
    }, ROOM);
    expect(argv).toContain('ask-operator');
    expect(argv).toContain('--allow-reply');
    expect(argv).toContain('--no-wait');
    expect(argv).toContain('--ttl');
    expect(argv).toContain('120');

    // Stdin "-" smuggling refused on summary & command
    expect(() => toolArgv('ask_operator', { title: 't', summary: '-' }, ROOM)).toThrow(/stdin/);
    expect(() => toolArgv('ask_operator', { title: 't', summary: 's', command: '-' }, ROOM)).toThrow(/stdin/);

    await handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'cancel_operator_request', arguments: { request_id: REQ_ID, reason: 'superseded' } },
    }, { room: ROOM, call: async a => { calls.push(a); return { status: 'cancelled' }; } });
    expect(calls[0]).toEqual(['operator-request-cancel', '--room', ROOM, '--request-id', REQ_ID, '--reason', 'superseded']);
  });
});
