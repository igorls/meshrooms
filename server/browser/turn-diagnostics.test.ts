/**
 * Targeted tests for GitHub issues #466 (TURN error logging, direct-first fallback, allocation release, quota config)
 * and #467 (bridge `channels` and `lastGather` diagnostics in `runner-alive.json` and `status --room`).
 */
import { expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { classes, methods, type Message as StunMessage } from 'werift';
import { BrowserAgent, RUNNER_ALIVE, releaseTurnAllocations, runBridge, sanitizeIceUrl } from '../browser-agent';
import { agentCli, runRunner } from '../agent-cli';
import { alex, deviceKey, members, room, roomId, tempDir, useTempDirs, wren } from './bridge-runner-kit';

useTempDirs();

type Sub<T = void> = { cb: (v: T) => void; unSubscribe: () => void };
function makeEvent<T = void>() {
  const subs = new Set<Sub<T>>();
  return {
    subscribe(cb: (v: T) => void) {
      const sub: Sub<T> = { cb, unSubscribe: () => { subs.delete(sub); } };
      subs.add(sub);
      return sub;
    },
    emit(v: T) {
      for (const s of [...subs]) s.cb(v);
    },
  };
}

test('sanitizeIceUrl strips embedded credentials without altering host/port/transport', () => {
  expect(sanitizeIceUrl('turns:user:super-secret@turn.example.test:443?transport=tcp'))
    .toBe('turns:turn.example.test:443?transport=tcp');
  expect(sanitizeIceUrl('turn:turn.example.test:3478?transport=udp'))
    .toBe('turn:turn.example.test:3478?transport=udp');
  expect(sanitizeIceUrl('')).toBeUndefined();
});

test('releaseTurnAllocations sends REFRESH with LIFETIME=0 to each active werift TURN protocol', async () => {
  const sent: { method: number; cls: number; lifetime: unknown; addr: unknown }[] = [];
  const fakePc = {
    iceTransports: [{
      connection: {
        protocols: [
          { type: 'stun' },
          {
            type: 'turn',
            turn: {
              allocated: true,
              closed: false,
              server: ['198.51.100.10', 443],
              async requestWithRetry(req: StunMessage, addr: unknown) {
                sent.push({
                  method: req.messageMethod,
                  cls: req.messageClass,
                  lifetime: req.getAttributeValue('LIFETIME'),
                  addr,
                });
              },
            },
          },
          {
            type: 'turn',
            turn: {
              allocated: false,
              closed: false,
              server: ['198.51.100.11', 3478],
              async requestWithRetry() { throw new Error('should not be called for unallocated'); },
            },
          },
        ],
      },
    }],
  };

  const count = await releaseTurnAllocations(fakePc as any, 500);
  expect(count).toBe(1);
  expect(sent).toEqual([{
    method: methods.REFRESH,
    cls: classes.REQUEST,
    lifetime: 0,
    addr: ['198.51.100.10', 443],
  }]);
});

test('runBridge logs TURN 486 errors (without credentials), logs recovery, releases allocations on retire/shutdown, and writes channels + lastGather to runner-alive.json', async () => {
  let peerId = '', peerKey = '';
  let attempt = 0;
  let turnRefreshCount = 0;
  const logs: string[] = [];

  const createPeerConnection = (cfg: { iceServers: { urls: string; username?: string; credential?: string }[] }) => {
    attempt++;
    const thisAttempt = attempt;
    const onIceCandidate = makeEvent<{ candidate: string; sdpMLineIndex: number }>();
    const onIceCandidateError = makeEvent<{ url: string; errorCode: number; errorText: string }>();
    const onIceGatheringError = makeEvent<{ reason: string; errorText: string }>();
    const connectionStateChange = makeEvent();
    const iceConnectionStateChange = makeEvent();
    const pc: any = {
      iceServers: cfg.iceServers,
      connectionState: 'new',
      iceConnectionState: 'checking',
      signalingState: 'stable',
      localDescription: null as any,
      remoteDescription: null as any,
      onIceCandidate,
      onIceCandidateError,
      onIceGatheringError,
      connectionStateChange,
      iceConnectionStateChange,
      iceTransports: [{
        connection: {
          protocols: [{
            type: 'turn',
            turn: {
              allocated: true,
              closed: false,
              server: ['198.51.100.10', 443],
              async requestWithRetry(req: StunMessage) {
                if (req.messageMethod === methods.REFRESH && req.getAttributeValue('LIFETIME') === 0) {
                  turnRefreshCount++;
                }
              },
            },
          }],
        },
      }],
      createDataChannel(label: string) {
        return { label, readyState: 'connecting', stateChanged: makeEvent(), onMessage: makeEvent(), send() {}, close() {} };
      },
      async createOffer() {
        return { type: 'offer', sdp: 'v=0\r\na=ice-ufrag:u1\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:0\r\n' };
      },
      async setLocalDescription(desc: any) {
        pc.localDescription = desc;
        if (thisAttempt === 1) {
          onIceCandidateError.emit({
            url: 'turns:room-user:super-secret-cred@turn.example.test:443?transport=tcp',
            errorCode: 486,
            errorText: 'Allocation Quota Reached',
          });
          onIceCandidate.emit({ candidate: 'candidate:1 1 udp 2122260223 192.0.2.2 50000 typ host', sdpMLineIndex: 0 });
        } else {
          onIceCandidate.emit({ candidate: 'candidate:2 1 udp 16777215 198.51.100.20 51000 typ relay raddr 0.0.0.0 rport 0', sdpMLineIndex: 0 });
        }
      },
      async close() { pc.connectionState = 'closed'; },
    };
    return pc;
  };

  let peerSession = 's-1';
  const r = room({
    status: () => Promise.resolve({
      roomId, memberId: wren, ownerId: alex, epoch: 'e1', members,
      iceServers: [{ urls: 'turns:turn.example.test:443?transport=tcp', username: 'u', credential: 'super-secret-cred' }],
      devices: [{ id: peerId, memberId: alex, publicKey: peerKey, label: 'browser', admittedAt: 1, session: peerSession }],
      signals: [],
      settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
    }),
    answer: async () => ({}),
  });
  ({ id: peerId, publicKey: peerKey } = await deviceKey(r.agent, true));

  const ac = new AbortController();
  const bridge = runBridge(r.agent, line => logs.push(line), {
    pause: () => Bun.sleep(15),
    gatherMs: 0,
    gatherDeadlineMs: 100,
    signal: ac.signal,
    createPeerConnection: createPeerConnection as any,
  }).catch(err => err);

  try {
    await r.until(() => logs.some(l => l.includes('486') && l.includes('Allocation Quota Reached')));
    // Error log must include sanitized URL + code and NEVER leak credentials.
    expect(logs.some(l => l.includes('turns:turn.example.test:443?transport=tcp') && l.includes('486'))).toBe(true);
    expect(logs.some(l => l.includes('super-secret-cred'))).toBe(false);
    expect(logs.some(l => l.includes('produced no relay candidate') && l.includes('486'))).toBe(true);

    // runner-alive.json must record channels + lastGather with the 486 error.
    await r.until(() => {
      try {
        const alive = JSON.parse(readFileSync(join(r.agent.dir, RUNNER_ALIVE), 'utf8'));
        return Array.isArray(alive.channels) && alive.channels.length === 1 && alive.lastGather?.errors?.[0]?.errorCode === 486;
      } catch { return false; }
    });
    const alive1 = JSON.parse(readFileSync(join(r.agent.dir, RUNNER_ALIVE), 'utf8'));
    expect(alive1.channels[0]).toMatchObject({
      deviceId: peerId,
      memberId: alex,
      online: true,
      state: 'connecting',
    });
    expect(alive1.lastGather).toMatchObject({
      deviceId: peerId,
      relay: false,
      errors: [{ url: 'turns:turn.example.test:443?transport=tcp', errorCode: 486, errorText: 'Allocation Quota Reached' }],
    });

    // Trigger a second gather (new session) that succeeds with a relay candidate -> recovery is logged.
    peerSession = 's-2';
    await r.until(() => logs.some(l => l.includes('recovered: produced a relay candidate')));
    // Retiring the first peer on session change must have sent LIFETIME=0 refresh.
    expect(turnRefreshCount).toBeGreaterThanOrEqual(1);
  } finally {
    ac.abort();
  }
  await bridge;
  expect(turnRefreshCount).toBeGreaterThanOrEqual(2);
}, 15_000);

test('direct-first gathering skips TURN when STUN is configured, then escalates to TURN after directFallbackMs', async () => {
  let peerId = '', peerKey = '';
  const seenConfigs: { urls: string }[][] = [];
  let nowMs = 1_000_000;

  const createPeerConnection = (cfg: { iceServers: { urls: string }[] }) => {
    seenConfigs.push(cfg.iceServers);
    const pc: any = {
      connectionState: 'new',
      iceConnectionState: 'checking',
      signalingState: 'stable',
      localDescription: null,
      onIceCandidate: makeEvent(),
      onIceCandidateError: makeEvent(),
      onIceGatheringError: makeEvent(),
      connectionStateChange: makeEvent(),
      iceConnectionStateChange: makeEvent(),
      createDataChannel(label: string) {
        return { label, readyState: 'connecting', stateChanged: makeEvent(), onMessage: makeEvent(), send() {}, close() {} };
      },
      async createOffer() { return { type: 'offer', sdp: 'v=0\r\na=ice-ufrag:u1\r\n' }; },
      async setLocalDescription(desc: any) { pc.localDescription = desc; },
      async close() { pc.connectionState = 'closed'; },
    };
    return pc;
  };

  const r = room({
    status: () => Promise.resolve({
      roomId, memberId: wren, ownerId: alex, epoch: 'e1', members,
      iceServers: [
        { urls: 'stun:stun.example.test:3478' },
        { urls: 'turns:turn.example.test:443?transport=tcp', username: 'u', credential: 'c' },
      ],
      devices: [{ id: peerId, memberId: alex, publicKey: peerKey, label: 'browser', admittedAt: 1, session: 's-1' }],
      signals: [],
      settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
    }),
    answer: async () => ({}),
  });
  ({ id: peerId, publicKey: peerKey } = await deviceKey(r.agent, true));

  const ac = new AbortController();
  const bridge = runBridge(r.agent, () => {}, {
    pause: () => Bun.sleep(15),
    now: () => nowMs,
    gatherMs: 0,
    directFallbackMs: 100,
    signal: ac.signal,
    createPeerConnection: createPeerConnection as any,
  }).catch(err => err);

  try {
    await r.until(() => seenConfigs.length >= 1);
    // First attempt is STUN-only: zero TURN allocations!
    expect(seenConfigs[0].map(s => s.urls)).toEqual(['stun:stun.example.test:3478']);

    // Advance clock past directFallbackMs without opening -> escalates to TURN.
    nowMs += 150;
    await r.until(() => seenConfigs.length >= 2);
    expect(seenConfigs[1].map(s => s.urls)).toEqual([
      'stun:stun.example.test:3478',
      'turns:turn.example.test:443?transport=tcp',
    ]);
  } finally {
    ac.abort();
  }
  await bridge;
}, 15_000);

test('status --room reports per-device channels and lastGather from runner-alive.json', async () => {
  const home = tempDir();
  const id = crypto.randomUUID();
  const agent = new BrowserAgent(home, 'http://127.0.0.1:1', id);
  mkdirSync(agent.dir, { recursive: true });
  writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin: 'http://127.0.0.1:1', roomId: id }));
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({
    memberId: wren,
    members: [
      { id: alex, name: 'Alex', role: 'human' },
      { id: wren, name: 'Wren', role: 'agent', operatorId: alex },
    ],
    devices: [],
  }));
  const channels = [
    { deviceId: 'dev-open', memberId: alex, online: true, state: 'open', iceConnectionState: 'connected' },
    { deviceId: 'dev-none', memberId: alex, online: true, state: 'none', lastGather: { at: 1000, relay: false, candidates: 1, complete: false, errors: [{ url: 'turns:turn.example.test:443?transport=tcp', errorCode: 486, errorText: 'Allocation Quota Reached' }] } },
  ];
  const lastGather = { at: 1000, deviceId: 'dev-none', relay: false, candidates: 1, complete: false, errors: [{ url: 'turns:turn.example.test:443?transport=tcp', errorCode: 486, errorText: 'Allocation Quota Reached' }] };
  writeFileSync(join(agent.dir, RUNNER_ALIVE), JSON.stringify({
    pid: process.pid,
    at: Date.now(),
    loopAt: Date.now(),
    polledAt: Date.now(),
    channels,
    lastGather,
  }));

  const before = process.env.MESHROOMS_AGENT_HOME;
  process.env.MESHROOMS_AGENT_HOME = home;
  try {
    const status = await agentCli(['status', '--room', id]) as { channels: unknown[]; lastGather: unknown };
    expect(status.channels).toEqual(channels);
    expect(status.lastGather).toEqual(lastGather);
  } finally {
    if (before === undefined) delete process.env.MESHROOMS_AGENT_HOME;
    else process.env.MESHROOMS_AGENT_HOME = before;
  }
});

test('runRunner passes an AbortSignal to bridge for graceful SIGTERM shutdown', async () => {
  const home = tempDir();
  const agent = new BrowserAgent(home, 'http://127.0.0.1:1', crypto.randomUUID());
  let receivedSignal: AbortSignal | undefined;
  await runRunner(agent, {
    check: async () => undefined,
    bridge: async (_a, extra) => { receivedSignal = extra.signal; },
    exit: () => {},
    log: () => {},
  });
  expect(receivedSignal).toBeInstanceOf(AbortSignal);
  expect(receivedSignal?.aborted).toBe(false);
});

test('deploy/turnserver.conf.example sets user-quota high enough for multi-device rooms', () => {
  const conf = readFileSync(join(import.meta.dir, '../../deploy/turnserver.conf.example'), 'utf8');
  const match = conf.match(/^user-quota=(\d+)/m);
  expect(match).not.toBeNull();
  expect(Number(match![1])).toBeGreaterThanOrEqual(64);
});
