/** The runner's connections: ICE servers, backoff on 429 and 426, epochs and channels, gathering, lobby retries and unknown channels. */
import { expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BrowserAgent, LOBBY_FRESH_MS, UPGRADE_BACKOFF_MS, newPeerConnection, runBridge, withGatheredCandidates, serviceSilence, within,
} from '../browser-agent';
import { CONNECT_TIMEOUT_MS, FILE_CHANNEL_LABEL, PRIMARY_CHANNEL_LABEL, SYNC_REQUEST, UNHEALTHY_GRACE_MS } from '../../src/browser/pacer';
import { roomId, alex, wren, members, tempDir, room, useTempDirs, deviceKey, pairedPeer, helloAsPeer, sentKinds } from './bridge-runner-kit';
import { answerPeerHello, fakeSdp } from '../../src/browser/test-peer-hello';
import { PROTOCOL_HEADER, PROTOCOL_VERSION } from '../../src/browser/protocol';

useTempDirs();

test('loading the bridge leaves WebRTC unloaded until a peer connection is needed', () => {
  // A fresh process also covers the imports shared by the daemon and quiet watchers.
  const result = Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', '-e', `
    import { fileURLToPath } from 'node:url';
    const rtc = fileURLToPath(import.meta.resolve('werift'));
    await import('./server/agent-cli.ts');
    const loaded = () => Boolean(require.cache[rtc]);
    const before = loaded();
    const { newPeerConnection } = await import('./server/browser-agent.ts');
    const pc = newPeerConnection({ iceServers: [] });
    await pc.close();
    console.log(JSON.stringify([before, loaded()]));
  `], { cwd: join(import.meta.dir, '../..') });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toEqual([false, true]);
});

test("the runner's connections use only the room's ICE servers: werift's default STUN server stays off, through a refresh", async () => {
  const pc = newPeerConnection({ iceServers: [] });
  try {
    expect(pc.config.iceUseDefaultStunServer).toBe(false);
    pc.setConfiguration({ iceServers: [{ urls: 'turn:turn.example:3478', username: '1000:room', credential: 'cred' }] });
    expect(pc.config.iceUseDefaultStunServer).toBe(false);
  } finally { await pc.close(); }
});

test('OPS-11: runBridge applies exponential backoff on HTTP 429 honoring Retry-After and resets on success', async () => {
  const pauses: number[] = [];
  let seq = 0;
  const r = room({
    status: () => {
      seq++;
      if (seq === 1) return Promise.reject(Object.assign(new Error('Too many requests.'), { status: 429 }));
      if (seq === 2) return Promise.reject(Object.assign(new Error('Too many requests.'), { status: 429 }));
      if (seq === 3) return Promise.reject(Object.assign(new Error('Too many requests.'), { status: 429, retryAfterMs: 12_000 }));
      if (seq === 4) return Promise.reject(Object.assign(new Error('Too many requests.'), { status: 429 }));
      if (seq === 5) return Promise.reject(Object.assign(new Error('Too many requests.'), { status: 429 }));
      return undefined; // 6+: succeeds and resets backoff to 1000 ms
    },
  });
  const bridge = runBridge(r.agent, () => {}, {
    pause: async ms => { pauses.push(ms); await Bun.sleep(10); },
  }).catch(error => error);
  try {
    await r.until(() => pauses.length >= 6);
    expect(pauses.slice(0, 6)).toEqual([2_000, 4_000, 12_000, 24_000, 30_000, 1_000]);
  } finally { r.state.closed = true; }
  expect(String(await bridge)).toContain('closed by its host');
}, 20_000);

test('a 410 without the room-closed code is an ordinary failed answer, retried, that leaves no closed mark; only room-closed stops the runner', async () => {
  const { ROOM_CLOSED_FILE, roomClosedAnswer } = await import('../browser-agent');
  const { existsSync } = await import('node:fs');
  const { join } = await import('node:path');
  let seq = 0;
  const r = room({
    status: () => {
      seq++;
      if (seq <= 3) return Promise.reject(Object.assign(new Error('Gone.'), { status: 410, code: 'account-login-expired' }));
      if (seq === 4) return Promise.reject(Object.assign(new Error('Gone.'), { status: 410 }));
      return undefined;
    },
  });
  const bridge = runBridge(r.agent, () => {}, { pause: () => Bun.sleep(10) }).catch(error => error);
  try {
    await r.until(() => r.state.polls >= 3);
    expect(existsSync(join(r.agent.dir, ROOM_CLOSED_FILE))).toBe(false);
  } finally { r.state.closed = true; }
  expect(String(await bridge)).toContain('closed by its host');
  expect(existsSync(join(r.agent.dir, ROOM_CLOSED_FILE))).toBe(true);
  expect(roomClosedAnswer({ status: 410, code: 'room-closed' })).toBe(true);
  expect(roomClosedAnswer({ status: 410 })).toBe(false);
  expect(roomClosedAnswer({ status: 410, code: 'ROOM_CLOSED' })).toBe(false);
  expect(roomClosedAnswer({ status: 403, code: 'room-closed' })).toBe(false);
}, 20_000);

test('OPS-9, SYNC-5, OPS-11, SEC-11: runBridge keeps open peers across epoch changes, opens files channel, refreshes ICE, and recovers zombies/failed signals', async () => {
  // The runner offers only to devices whose ids sort after its own, and its id is random: both peers are drawn to sort
  // after it (device ids are their keys' hashes, so neither can be picked by hand). The open peer is a real device
  // (pairedPeer), since its connection carries anything only once its hello checks out.
  let peerOpen!: Awaited<ReturnType<typeof pairedPeer>>;
  let peerOpenId = '';
  let peerConnId = '', peerConnKey = '';
  let clock = 1_000_000;
  let epoch = 'e1';
  let iceServers: RTCIceServer[] = [{ urls: 'turn:turn.example:3478', username: '1000:room', credential: 'cred-1' }];
  let devices: { id: string; memberId: string; publicKey: string; label: string; admittedAt: number; session?: string }[] = [];
  let failSignalsFor: string | undefined;
  type Sub<T> = { handlers: ((v: T) => void)[]; subscribe(fn: (v: T) => void): void; fire(v: T): void };
  const sub = <T,>(): Sub<T> => ({ handlers: [], subscribe(fn) { this.handlers.push(fn); }, fire(v) { for (const fn of this.handlers) fn(v); } });
  type MockBridgeChannel = {
    label: string; readyState: string; bufferedAmount: number; bufferedAmountLowThreshold: number;
    sent: string[]; send(data: string): void;
    stateChanged: Sub<string>; onMessage: Sub<string>; bufferedAmountLow: Sub<void>;
  };
  type MockBridgePC = {
    iceServers: { urls: string; username?: string; credential?: string }[];
    configUpdates: { urls: string; username?: string; credential?: string }[][];
    connectionState: string; iceConnectionState: string; signalingState: string;
    localDescription: { type: string; sdp: string } | null;
    remoteDescription: { type: string; sdp: string } | null;
    channels: MockBridgeChannel[]; closed: boolean;
    onDataChannel: Sub<MockBridgeChannel>; connectionStateChange: Sub<string>; iceConnectionStateChange: Sub<string>;
    createDataChannel(label: string): MockBridgeChannel;
    createOffer(): Promise<{ type: 'offer'; sdp: string }>;
    createAnswer(): Promise<{ type: 'answer'; sdp: string }>;
    setLocalDescription(d: { type: string; sdp: string }): Promise<void>;
    setRemoteDescription(d: { type: string; sdp: string }): Promise<void>;
    setConfiguration(cfg: { iceServers?: { urls: string; username?: string; credential?: string }[] }): void;
    close(): Promise<void>;
  };
  const pcs: MockBridgePC[] = [];
  let ufrag = 0;
  const createPeerConnection = (cfg: { iceServers: { urls: string; username?: string; credential?: string }[] }) => {
    const pc: MockBridgePC = {
      iceServers: [...cfg.iceServers],
      configUpdates: [],
      connectionState: 'new', iceConnectionState: 'new', signalingState: 'stable',
      localDescription: null, remoteDescription: null, channels: [], closed: false,
      onDataChannel: sub(), connectionStateChange: sub(), iceConnectionStateChange: sub(),
      createDataChannel(label) {
        const ch: MockBridgeChannel = {
          label, readyState: 'connecting', bufferedAmount: 0, bufferedAmountLowThreshold: 0, sent: [],
          send(data) { this.sent.push(data); },
          stateChanged: sub(), onMessage: sub(), bufferedAmountLow: sub(),
        };
        this.channels.push(ch);
        return ch;
      },
      async createOffer() { return { type: 'offer', sdp: fakeSdp(`bo${++ufrag}`, 'AA') }; },
      async createAnswer() { return { type: 'answer', sdp: fakeSdp(`ba${++ufrag}`, 'AA') }; },
      async setLocalDescription(d) { this.localDescription = d; this.signalingState = d.type === 'offer' ? 'have-local-offer' : 'stable'; },
      async setRemoteDescription(d) { this.remoteDescription = d; this.signalingState = d.type === 'offer' ? 'have-remote-offer' : 'stable'; },
      setConfiguration(next) { if (next.iceServers) { this.iceServers = [...next.iceServers]; this.configUpdates.push(this.iceServers); } },
      async close() { this.closed = true; this.connectionState = 'closed'; this.iceConnectionState = 'closed'; this.signalingState = 'closed'; },
    };
    pcs.push(pc);
    return pc as unknown as any;
  };

  let signalCount = 0;
  const r = room({
    status: () => Promise.resolve({
      roomId, memberId: wren, ownerId: alex, epoch, members, devices, iceServers, signals: [],
      settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
    }),
    answer: async action => {
      if (action === 'signal') {
        signalCount++;
        if (failSignalsFor) throw new Error('signal failed');
      }
      return {};
    },
  });
  peerOpen = await pairedPeer(r.agent, true);
  ({ id: peerConnId, publicKey: peerConnKey } = await deviceKey(r.agent, true));
  peerOpenId = peerOpen.id;
  devices = [
    { id: peerOpenId, memberId: alex, publicKey: peerOpen.publicKey, label: 'open', admittedAt: 1, session: 's-open' },
    { id: peerConnId, memberId: alex, publicKey: peerConnKey, label: 'conn', admittedAt: 1, session: 's-conn' },
  ];
  const bridge = runBridge(r.agent, () => {}, {
    pause: () => Bun.sleep(15),
    now: () => clock,
    gatherMs: 0,
    createPeerConnection,
  }).catch(error => error);
  try {
    // Wait until both peers are created with both primary + dedicated 'files' channels.
    await r.until(() => pcs.length >= 2);
    const [pcOpen, pcConn] = pcs;
    expect(pcOpen.channels.map(c => c.label)).toEqual([PRIMARY_CHANNEL_LABEL, FILE_CHANNEL_LABEL]);
    // Open pcOpen's primary and files channels; leave pcConn still connecting.
    const peerSdp = fakeSdp('peeropen', 'BB');
    pcOpen.remoteDescription = { type: 'answer', sdp: peerSdp };
    pcOpen.connectionState = 'connected';
    pcOpen.iceConnectionState = 'connected';
    pcOpen.channels[0].readyState = 'open';
    pcOpen.channels[0].stateChanged.fire('open');
    pcOpen.channels[1].readyState = 'open';
    pcOpen.channels[1].stateChanged.fire('open');
    // Nothing but the hello goes out before the peer's hello checks out.
    expect(pcOpen.channels[1].sent).toEqual([]);
    await helloAsPeer({ until: r.until, primary: pcOpen.channels[0], pc: pcOpen, peer: peerOpen, peerSession: 's-open', peerSdp });
    // File announcement went over the dedicated 'files' channel!
    await r.until(() => sentKinds(pcOpen.channels[1]).includes('files'));

    // OPS-9: coordinator restarts (epoch e1 -> e2) and peerOpen's session is momentarily absent;
    // pcOpen MUST stay open while half-open pcConn IS retired and renegotiated!
    const pollsBeforeEpoch = r.state.polls;
    epoch = 'e2';
    devices = [
      { id: peerOpenId, memberId: alex, publicKey: peerOpen.publicKey, label: 'open', admittedAt: 1, session: undefined },
      { id: peerConnId, memberId: alex, publicKey: peerConnKey, label: 'conn', admittedAt: 1, session: 's-conn' },
    ];
    await r.until(() => r.state.polls >= pollsBeforeEpoch + 2 && pcConn.closed);
    expect(pcOpen.closed).toBe(false);
    expect(pcConn.closed).toBe(true);
    expect(pcs.length).toBeGreaterThanOrEqual(3);

    // OPS-11: refreshed TURN iceServers push into live pcOpen via setConfiguration.
    devices = [{ id: peerOpenId, memberId: alex, publicKey: peerOpen.publicKey, label: 'open', admittedAt: 1, session: 's-open' }];
    iceServers = [{ urls: 'turn:turn.example:3478', username: '4600:room', credential: 'cred-2' }];
    await r.until(() => pcOpen.configUpdates.length >= 1);
    expect(pcOpen.configUpdates.at(-1)![0].credential).toBe('cred-2');

    // SYNC-5: long-lived (>1h) peer drops to disconnected -> gets UNHEALTHY_GRACE_MS grace, then retires past grace!
    clock += 2 * 3_600_000;
    pcOpen.connectionState = 'disconnected';
    pcOpen.iceConnectionState = 'disconnected';
    const pollsAtDrop = r.state.polls;
    await r.until(() => r.state.polls >= pollsAtDrop + 2);
    expect(pcOpen.closed).toBe(false); // Still inside 12 s grace!
    clock += UNHEALTHY_GRACE_MS + 1;
    await r.until(() => pcOpen.closed);
    const pcReplacement = pcs.at(-1)!;
    expect(pcReplacement).not.toBe(pcOpen);
    expect(pcReplacement.iceServers[0].credential).toBe('cred-2');

    // Zombie connected PC with closed DataChannel retires immediately!
    pcReplacement.connectionState = 'connected';
    pcReplacement.iceConnectionState = 'connected';
    pcReplacement.channels[0].readyState = 'closed';
    await r.until(() => pcReplacement.closed);

    // Failed signal retires half-open peer immediately instead of stalling 20 s!
    const pcsBeforeFail = pcs.length;
    failSignalsFor = peerOpenId;
    const prevLatest = pcs.at(-1)!;
    prevLatest.connectionState = 'failed';
    await r.until(() => pcs.length >= pcsBeforeFail + 2 && pcs[pcsBeforeFail].closed);
    expect(signalCount).toBeGreaterThan(2);
  } finally { failSignalsFor = undefined; r.state.closed = true; }
  expect(String(await bridge)).toContain('closed by its host');
}, 30_000);

test('OPS-6: BrowserAgent.command declares the current protocol version and runBridge handles HTTP 426 cleanly', async () => {
  const originalFetch = globalThis.fetch;
  const seenHeaders: Record<string, string>[] = [];
  const home = tempDir();
  const realAgent = new BrowserAgent(home, 'https://meshrooms.example', roomId);
  globalThis.fetch = Object.assign(async (_url: RequestInfo | URL, init?: RequestInit) => {
    seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
    return Response.json({ error: 'Bridge version unsupported.', code: 'upgrade-required' }, { status: 426 });
  }, { preconnect: originalFetch.preconnect });
  try {
    await expect(realAgent.command('status', { session: 's' })).rejects.toMatchObject({
      status: 426,
      code: 'upgrade-required',
      message: 'Bridge version unsupported.',
    });
    expect(seenHeaders[0][PROTOCOL_HEADER]).toBe(String(PROTOCOL_VERSION));
  } finally {
    globalThis.fetch = originalFetch;
  }

  // runBridge logs a clear upgrade hint, records upgradeRequired in runner-alive.json, backs off 60s, and clears on recovery.
  const pauses: number[] = [];
  const logs: string[] = [];
  let seq = 0;
  const r = room({
    status: () => {
      seq++;
      if (seq <= 2) return Promise.reject(Object.assign(new Error('Coordinator requires a newer protocol.'), { status: 426, code: 'upgrade-required' }));
      return undefined; // 3+: recovered
    },
  });
  const bridge = runBridge(r.agent, line => logs.push(line), {
    pause: async ms => { pauses.push(ms); await Bun.sleep(10); },
  }).catch(error => error);
  try {
    await r.until(() => pauses.length >= 1 && r.proof().upgradeRequired === true);
    expect(pauses[0]).toBe(UPGRADE_BACKOFF_MS);
    expect(r.proof()).toMatchObject({ upgradeRequired: true, failureStatus: 426, failure: 'Coordinator requires a newer protocol.' });
    expect(serviceSilence(r.proof())).toMatchObject({ status: 426, upgradeRequired: true, failure: 'Coordinator requires a newer protocol.' });
    expect(logs.some(line => line.includes('426') && line.includes('bun x @wormdb/meshrooms@') && line.includes('Coordinator requires a newer protocol.'))).toBe(true);
    await r.until(() => pauses.length >= 3 && r.proof().upgradeRequired === undefined && typeof r.proof().polledAt === 'number');
    expect(pauses.slice(0, 3)).toEqual([UPGRADE_BACKOFF_MS, UPGRADE_BACKOFF_MS, 1_000]);
  } finally { r.state.closed = true; }
  expect(String(await bridge)).toContain('closed by its host');
}, 20_000);

test('a gathered candidate is added to the end of its media section once, and a malformed one is left out', () => {
  const sdp = 'v=0\r\na=group:BUNDLE 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:0\r\na=candidate:1 1 udp 1 192.0.2.1 5000 typ host\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:1\r\n';
  const relay = 'candidate:2 1 udp 2 203.0.113.9 49200 typ relay raddr 0.0.0.0 rport 0';
  const out = withGatheredCandidates(sdp, [
    { candidate: 'candidate:1 1 udp 1 192.0.2.1 5000 typ host', sdpMLineIndex: 0 }, // already there
    { candidate: relay, sdpMLineIndex: 0 }, { candidate: relay, sdpMLineIndex: 0 },
    { candidate: 'candidate:3 1 udp 3 192.0.2.3 5000 typ host', sdpMLineIndex: 1 },
    { candidate: 'candidate:4 1 udp 4 192.0.2.4 5000 typ host\r\na=injected', sdpMLineIndex: 0 },
    { candidate: 'not a candidate', sdpMLineIndex: 0 },
  ]);
  expect(out.split('\r\n')).toEqual(['v=0', 'a=group:BUNDLE 0', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'a=mid:0',
    'a=candidate:1 1 udp 1 192.0.2.1 5000 typ host', `a=${relay}`, 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'a=mid:1',
    'a=candidate:3 1 udp 3 192.0.2.3 5000 typ host', '']);
  expect(withGatheredCandidates('v=0\r\n', [{ candidate: relay }])).toBe('v=0\r\n');
});

// werift's setLocalDescription resolves only when every STUN/TURN server answered; with UDP dropped a udp TURN URL held it
// past the pass's signal deadline, and every connection the agent started was dropped before its offer went out.
test('an offer whose gathering outlasts the gather deadline goes out with the candidates so far, and its answer is kept while werift still gathers', async () => {
  let peerId = '', peerKey = ''; const relay = 'candidate:2 1 udp 2 203.0.113.9 49200 typ relay raddr 0.0.0.0 rport 0';
  const sub = <T,>() => ({ handlers: [] as ((v: T) => void)[], subscribe(fn: (v: T) => void) { this.handlers.push(fn); return { unSubscribe: () => { this.handlers = this.handlers.filter(h => h !== fn); } }; }, fire(v: T) { for (const fn of this.handlers) fn(v); } });
  const pcs: any[] = [];
  const createPeerConnection = () => {
    const pc: any = {
      connectionState: 'new', iceConnectionState: 'new', signalingState: 'stable', localDescription: null, remoteDescription: null, closed: false,
      onDataChannel: sub(), connectionStateChange: sub(), iceConnectionStateChange: sub(), onIceCandidate: sub<{ candidate: string; sdpMLineIndex: number } | undefined>(),
      createDataChannel: (label: string) => ({ label, readyState: 'connecting', bufferedAmount: 0, bufferedAmountLowThreshold: 0, send() {}, stateChanged: sub(), onMessage: sub(), bufferedAmountLow: sub() }),
      async createOffer() { return { type: 'offer', sdp: 'v=0\r\na=ice-ufrag:slow1\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:0\r\n' }; },
      // As werift does: the description is in place and the host candidate comes at once, but the promise waits for every server.
      setLocalDescription(d: { type: string; sdp: string }) {
        pc.localDescription = d; pc.signalingState = 'have-local-offer';
        pc.onIceCandidate.fire({ candidate: 'candidate:1 1 udp 1 192.0.2.1 5000 typ host', sdpMLineIndex: 0 });
        setTimeout(() => pc.onIceCandidate.fire({ candidate: relay, sdpMLineIndex: 0 }), 5);
        return new Promise<void>(() => {});
      },
      // Queued behind the gathering, as in werift.
      setRemoteDescription(d: { type: string; sdp: string }) { pc.answered = d; return new Promise<void>(() => {}); },
      setConfiguration() {},
      async close() { pc.closed = true; pc.connectionState = 'closed'; },
    };
    pcs.push(pc);
    return pc;
  };
  const signals: { to: string; description: { type: string; sdp: string } }[] = [];
  let answer: unknown[] = [];
  const logs: string[] = [];
  let clock = 1_000_000;
  const r = room({
    status: () => { const out = answer; answer = []; return Promise.resolve({
      roomId, memberId: wren, ownerId: alex, epoch: 'one', members, iceServers: [], signals: out,
      devices: [{ id: peerId, memberId: alex, publicKey: peerKey, label: 'browser', admittedAt: 1, session: 's-1' }],
      settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
    }); },
    answer: async (action, payload) => { if (action === 'signal') signals.push(payload); return {}; },
  });
  ({ id: peerId, publicKey: peerKey } = await deviceKey(r.agent, true));
  const bridge = runBridge(r.agent, line => logs.push(line), {
    pause: () => Bun.sleep(15), now: () => clock, gatherMs: 0, gatherDeadlineMs: 50, deadlines: { signals: 200 }, createPeerConnection: createPeerConnection as any,
  }).catch(error => error);
  try {
    await r.until(() => signals.length >= 1);
    expect(signals).toHaveLength(1);
    expect(signals[0].to).toBe(peerId);
    expect(signals[0].description.type).toBe('offer');
    expect(signals[0].description.sdp).toContain('a=candidate:1 1 udp 1 192.0.2.1 5000 typ host\r\n');
    expect(signals[0].description.sdp).toContain(`a=${relay}\r\n`);
    expect(logs.filter(line => line.includes('still running after'))).toHaveLength(1);
    expect(logs.some(line => line.includes('sending 2 candidate(s) gathered so far'))).toBe(true);
    expect(logs.some(line => line.includes('no relay candidate'))).toBe(false);
    expect(logs.some(line => line.includes('did not finish within'))).toBe(false);
    expect(pcs[0].closed).toBe(false);

    // The browser answers; werift holds that answer until its gathering ends. The connection is kept, not dropped.
    answer = [{ seq: 1, from: peerId, session: 's-1', description: { type: 'answer', sdp: 'v=0\r\na=ice-ufrag:brw1\r\na=mid:0\r\n' } }];
    await r.until(() => logs.some(line => line.includes('still waiting on gathering')));
    const polls = r.state.polls;
    await r.until(() => r.state.polls >= polls + 3);
    expect(pcs[0].answered?.type).toBe('answer');
    expect(pcs[0].closed).toBe(false);
    expect(pcs).toHaveLength(1);
    expect(signals).toHaveLength(1);

    // Kept only until the connect timeout: one that never opens is dropped and tried afresh.
    clock += CONNECT_TIMEOUT_MS + 1;
    await r.until(() => pcs[0].closed && pcs.length >= 2 && pcs[1].localDescription);
    // The same device and session is gathered again on the next pass. One line, not one per pass.
    await Bun.sleep(80);
    expect(logs.filter(line => line.includes('still running after'))).toHaveLength(1);
    expect(logs.some(line => line.includes('no relay candidate'))).toBe(false);
  } finally { r.state.closed = true; }
  expect(String(await bridge)).toContain('closed by its host');
}, 20_000);

test('gathering that never produces a relay candidate warns once, and the still-running line is once per device session', async () => {
  // A real key whose id sorts above the agent's (deviceKey): the lower id makes the offer, and this test needs the agent
  // to make it; a device id must also be its key's hash, so no fixed id stands in for it.
  let peerId = '', peerKey = '';
  const sub = <T,>() => ({ handlers: [] as ((v: T) => void)[], subscribe(fn: (v: T) => void) { this.handlers.push(fn); return { unSubscribe: () => { this.handlers = this.handlers.filter(h => h !== fn); } }; }, fire(v: T) { for (const fn of this.handlers) fn(v); } });
  const pcs: any[] = [];
  const createPeerConnection = () => {
    const pc: any = {
      connectionState: 'new', iceConnectionState: 'new', signalingState: 'stable', localDescription: null, remoteDescription: null, closed: false,
      onDataChannel: sub(), connectionStateChange: sub(), iceConnectionStateChange: sub(), onIceCandidate: sub<{ candidate: string; sdpMLineIndex: number } | undefined>(),
      createDataChannel: (label: string) => ({ label, readyState: 'connecting', bufferedAmount: 0, bufferedAmountLowThreshold: 0, send() {}, stateChanged: sub(), onMessage: sub(), bufferedAmountLow: sub() }),
      async createOffer() { return { type: 'offer', sdp: 'v=0\r\na=ice-ufrag:host1\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:0\r\n' }; },
      setLocalDescription(d: { type: string; sdp: string }) {
        pc.localDescription = d; pc.signalingState = 'have-local-offer';
        pc.onIceCandidate.fire({ candidate: 'candidate:1 1 udp 1 192.0.2.1 5000 typ host', sdpMLineIndex: 0 });
        return new Promise<void>(() => {});
      },
      setRemoteDescription() { return new Promise<void>(() => {}); },
      setConfiguration() {},
      async close() { pc.closed = true; pc.connectionState = 'closed'; },
    };
    pcs.push(pc);
    return pc;
  };
  const logs: string[] = [];
  let clock = 2_000_000;
  const r = room({
    status: () => Promise.resolve({
      roomId, memberId: wren, ownerId: alex, epoch: 'one', members, iceServers: [], signals: [],
      devices: [{ id: peerId, memberId: alex, publicKey: peerKey, label: 'browser', admittedAt: 1, session: 's-host' }],
      settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
    }),
  });
  ({ id: peerId, publicKey: peerKey } = await deviceKey(r.agent, true));
  const bridge = runBridge(r.agent, line => logs.push(line), {
    pause: () => Bun.sleep(15), now: () => clock, gatherMs: 0, gatherDeadlineMs: 40, deadlines: { signals: 150 }, createPeerConnection: createPeerConnection as any,
  }).catch(error => error);
  try {
    await r.until(() => pcs[0]?.localDescription);
    await Bun.sleep(80);
    expect(logs.filter(line => line.includes('still running after'))).toHaveLength(1);
    expect(logs.filter(line => line.includes('produced no relay candidate'))).toHaveLength(1);
    clock += CONNECT_TIMEOUT_MS + 1;
    await r.until(() => pcs.length >= 2 && pcs[1].localDescription);
    await Bun.sleep(80);
    expect(logs.filter(line => line.includes('still running after'))).toHaveLength(1);
    expect(logs.filter(line => line.includes('produced no relay candidate'))).toHaveLength(1);
  } finally { r.state.closed = true; }
  expect(String(await bridge)).toContain('closed by its host');
});

test('a timed-out lobby request is retried on a new connection, and an HTTP answer keeps the pool', async () => {
  const originalFetch = globalThis.fetch;
  const home = tempDir();
  const agent = new BrowserAgent(home, 'https://meshrooms.example', roomId);
  const seen: (boolean | undefined)[] = [];
  let calls = 0;
  globalThis.fetch = Object.assign(async (_url: RequestInfo | URL, init?: RequestInit) => {
    seen.push(init?.keepalive);
    calls++;
    if (calls === 1) throw Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' });
    return Response.json({ ok: true });
  }, { preconnect: originalFetch.preconnect });
  try {
    await expect(agent.command('status', {})).rejects.toThrow(/timed out/i);
    await agent.command('status', {});
    expect(seen[0]).toBeUndefined();
    expect(seen[1]).toBe(false);
    agent.useFreshConnection(Date.now() - LOBBY_FRESH_MS - 5_000);
    await agent.command('status', {});
    // The window from the timeout is still open, so this stays on a fresh connection. A separate agent checks expiry.
  } finally { globalThis.fetch = originalFetch; }
  expect(seen[2]).toBe(false);

  const expired = new BrowserAgent(tempDir(), 'https://meshrooms.example', roomId);
  const again: (boolean | undefined)[] = [];
  globalThis.fetch = Object.assign(async (_url: RequestInfo | URL, init?: RequestInit) => {
    again.push(init?.keepalive);
    return Response.json({ ok: true });
  }, { preconnect: originalFetch.preconnect });
  try {
    expired.useFreshConnection(Date.now() - LOBBY_FRESH_MS - 5_000);
    await expired.command('status', {});
    expired.useFreshConnection();
    await expired.command('status', {});
    expect(again).toEqual([undefined, false]);
  } finally { globalThis.fetch = originalFetch; }

  const rejected = new BrowserAgent(tempDir(), 'https://meshrooms.example', roomId);
  const pooled: (boolean | undefined)[] = [];
  globalThis.fetch = Object.assign(async (_url: RequestInfo | URL, init?: RequestInit) => {
    pooled.push(init?.keepalive);
    return Response.json({ error: 'Bridge version unsupported.', code: 'upgrade-required' }, { status: 426 });
  }, { preconnect: originalFetch.preconnect });
  try {
    await expect(rejected.command('status', {})).rejects.toMatchObject({ status: 426 });
    await expect(rejected.command('status', {})).rejects.toMatchObject({ status: 426 });
    expect(pooled).toEqual([undefined, undefined]);
  } finally { globalThis.fetch = originalFetch; }
});

test('a status poll that never answers asks for a fresh connection, and an HTTP rejection does not', async () => {
  const hung = room({ status: () => new Promise(() => {}) });
  let fresh = 0;
  const orig = hung.agent.useFreshConnection.bind(hung.agent);
  hung.agent.useFreshConnection = (at?: number) => { fresh++; return orig(at); };
  const bridge = runBridge(hung.agent, () => {}, { pause: hung.pause, deadlines: { poll: 200 } }).catch(error => error);
  try {
    await hung.until(() => fresh >= 1 && (hung.proof().failure ?? '').includes('did not answer within'));
  } finally { hung.state.closed = true; }
  expect(String(await bridge)).toContain('closed by its host');

  const denied = room({ status: () => Promise.reject(Object.assign(new Error('nope'), { status: 403 })) });
  let opened = 0;
  const keep = denied.agent.useFreshConnection.bind(denied.agent);
  denied.agent.useFreshConnection = (at?: number) => { opened++; return keep(at); };
  const other = runBridge(denied.agent, () => {}, { pause: denied.pause }).catch(error => error);
  try {
    await denied.until(() => denied.state.polls >= 3);
    expect(opened).toBe(0);
  } finally { denied.state.closed = true; }
  expect(String(await other)).toContain('closed by its host');
});

// A sandbox that denies getifaddrs made os.networkInterfaces throw EPERM, and the runner crashed in multicast-dns as
// soon as a browser's `.local` candidate arrived. With no interfaces it now connects through the room's relay only.
test('where network interfaces cannot be listed, the runner says relay-only, asks werift for relay candidates only, and drops .local candidates', async () => {
  let peerId = '', peerKey = '';
  const sub = <T,>() => ({ handlers: [] as ((v: T) => void)[], subscribe(fn: (v: T) => void) { this.handlers.push(fn); return { unSubscribe: () => { this.handlers = this.handlers.filter(h => h !== fn); } }; }, fire(v: T) { for (const fn of this.handlers) fn(v); } });
  const configs: any[] = [], pcs: any[] = [];
  const createPeerConnection = (config: unknown) => {
    configs.push(config);
    const pc: any = {
      connectionState: 'new', iceConnectionState: 'new', signalingState: 'stable', localDescription: null, remoteDescription: null,
      onDataChannel: sub(), connectionStateChange: sub(), iceConnectionStateChange: sub(), onIceCandidate: sub(),
      createDataChannel: (label: string) => ({ label, readyState: 'connecting', bufferedAmount: 0, bufferedAmountLowThreshold: 0, send() {}, stateChanged: sub(), onMessage: sub(), bufferedAmountLow: sub() }),
      async createOffer() { return { type: 'offer', sdp: 'v=0\r\na=ice-ufrag:relay1\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:0\r\na=candidate:2 1 udp 2 203.0.113.9 49200 typ relay raddr 0.0.0.0 rport 0\r\n' }; },
      async setLocalDescription(d: unknown) { pc.localDescription = d; pc.signalingState = 'have-local-offer'; },
      async setRemoteDescription(d: { type: string; sdp: string }) { pc.remoteDescription = d; pc.signalingState = 'stable'; },
      setConfiguration() {},
      async close() { pc.connectionState = 'closed'; },
    };
    pcs.push(pc);
    return pc;
  };
  const signals: { to: string; description: { type: string; sdp: string } }[] = [];
  let answer: unknown[] = [];
  const logs: string[] = [];
  const r = room({
    status: () => { const out = answer; answer = []; return Promise.resolve({
      roomId, memberId: wren, ownerId: alex, epoch: 'one', members, iceServers: [{ urls: 'turns:turn.example.test:443?transport=tcp', username: 'u', credential: 'c' }], signals: out,
      devices: [{ id: peerId, memberId: alex, publicKey: peerKey, label: 'browser', admittedAt: 1, session: 's-1' }],
      settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
    }); },
    answer: async (action, payload) => { if (action === 'signal') signals.push(payload); return {}; },
  });
  const interfaces = { networkInterfaces: (() => { throw Object.assign(new Error('uv_interface_addresses returned EPERM'), { code: 'EPERM' }); }) as any };
  ({ id: peerId, publicKey: peerKey } = await deviceKey(r.agent, true));
  const bridge = runBridge(r.agent, line => logs.push(line), {
    pause: () => Bun.sleep(15), gatherMs: 0, createPeerConnection: createPeerConnection as any, interfaces,
  }).catch(error => error);
  try {
    await r.until(() => signals.length >= 1);
    expect(logs.filter(line => line.startsWith('interfaces unavailable; relay-only'))).toHaveLength(1);
    expect(configs[0].iceTransportPolicy).toBe('relay');
    expect(configs[0].iceServers).toEqual([{ urls: 'turns:turn.example.test:443?transport=tcp', username: 'u', credential: 'c' }]);
    answer = [{ seq: 1, from: peerId, session: 's-1', description: { type: 'answer', sdp: [
      'v=0', 'a=ice-ufrag:brw1', 'a=mid:0',
      'a=candidate:1 1 udp 2122260223 0b1c2d3e-0000-4000-8000-1234567890ab.local 50000 typ host generation 0',
      'a=candidate:3 1 udp 2 198.51.100.20 51000 typ relay raddr 0.0.0.0 rport 0', ''].join('\r\n') } }];
    await r.until(() => !!pcs[0].remoteDescription);
    expect(pcs[0].remoteDescription.sdp).not.toContain('.local');
    expect(pcs[0].remoteDescription.sdp).toContain('typ relay');
    expect(logs.some(line => line === `relay-only: skipped 1 mDNS candidate(s) from ${peerId.slice(0, 8)}`)).toBe(true);
  } finally { r.state.closed = true; }
  expect(String(await bridge)).toContain('closed by its host');
}, 20_000);

test('Canvas M0a seams: bridge closes unknown in-band channel labels and drops 500 unknown outer kinds before IncomingGate', async () => {
  // The peer (pairedPeer) sorts below the runner, so it offers and the runner takes its channels as they arrive.
  let peer!: Awaited<ReturnType<typeof pairedPeer>>;
  let peerId = '', peerPub = '';
  const signPeer = (value: unknown) => peer.sign(value);
  const peerSdp = fakeSdp('brw1', 'BB');

  const sub = <T,>() => ({
    handlers: [] as ((v: T) => void)[],
    subscribe(fn: (v: T) => void) { this.handlers.push(fn); return { unSubscribe: () => { this.handlers = this.handlers.filter(h => h !== fn); } }; },
    fire(v: T) { for (const fn of this.handlers) fn(v); },
  });
  type Ch = {
    label: string; readyState: string; bufferedAmount: number; bufferedAmountLowThreshold: number; sent: string[]; closed: boolean;
    send(data: string): void; close(): void; stateChanged: ReturnType<typeof sub<string>>; onMessage: ReturnType<typeof sub<string>>; bufferedAmountLow: ReturnType<typeof sub<void>>;
  };
  const mkChannel = (label: string, readyState = 'open'): Ch => ({
    label, readyState, bufferedAmount: 0, bufferedAmountLowThreshold: 0, sent: [], closed: false,
    send(data: string) { this.sent.push(data); },
    close() { this.closed = true; this.readyState = 'closed'; this.stateChanged.fire('closed'); },
    stateChanged: sub<string>(), onMessage: sub<string>(), bufferedAmountLow: sub<void>(),
  });
  const pcs: any[] = [];
  const createPeerConnection = () => {
    const pc: any = {
      connectionState: 'connected', iceConnectionState: 'connected', signalingState: 'stable', localDescription: null, remoteDescription: null, closed: false,
      onDataChannel: sub<Ch>(), connectionStateChange: sub<string>(), iceConnectionStateChange: sub<string>(),
      createDataChannel: (label: string) => mkChannel(label, 'connecting'),
      async createOffer() { return { type: 'offer', sdp: fakeSdp('o1', 'AA') }; },
      async createAnswer() { return { type: 'answer', sdp: fakeSdp('a1', 'AA') }; },
      async setLocalDescription(d: unknown) { pc.localDescription = d; },
      async setRemoteDescription(d: unknown) { pc.remoteDescription = d; },
      setConfiguration() {},
      async close() { pc.closed = true; pc.connectionState = 'closed'; },
    };
    pcs.push(pc);
    return pc;
  };

  let sentSignal = false;
  let agentId = '';
  const r = room({
    status: () => {
      const offer = !sentSignal && agentId > peerId
        ? [{ seq: 1, from: peerId, session: 's-1', description: { type: 'offer', sdp: peerSdp } }]
        : [];
      sentSignal = true;
      return Promise.resolve({
        roomId, memberId: wren, ownerId: alex, epoch: 'one', members, iceServers: [], signals: offer,
        devices: [{ id: peerId, memberId: alex, publicKey: peerPub, label: 'browser', admittedAt: 1, session: 's-1' }],
        settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
      });
    },
  });
  peer = await pairedPeer(r.agent, false);
  peerId = peer.id; peerPub = peer.publicKey;
  agentId = (await r.agent.ensureIdentity()).id;
  const bridge = runBridge(r.agent, () => {}, {
    pause: () => Bun.sleep(15), gatherMs: 0, createPeerConnection: createPeerConnection as any,
  }).catch(error => error);
  try {
    await r.until(() => pcs.length >= 1 && !!pcs[0].localDescription);
    const pc = pcs[0];
    const primary = mkChannel(PRIMARY_CHANNEL_LABEL, 'open');
    const filesCh = mkChannel(FILE_CHANNEL_LABEL, 'open');
    const unknownCh = mkChannel('meshrooms-canvas-live-v1', 'open');
    pc.onDataChannel.fire(primary);
    pc.onDataChannel.fire(filesCh);
    pc.onDataChannel.fire(unknownCh);

    // Unknown channel label MUST be closed and NEVER adopted or written to!
    expect(unknownCh.closed).toBe(true);
    expect(unknownCh.sent).toEqual([]);
    expect(filesCh.closed).toBe(false);
    expect(primary.closed).toBe(false);
    await helloAsPeer({ until: r.until, primary, pc, peer, peerSession: 's-1', peerSdp });

    // 500 unknown outer-kind frames + 1 valid signed message: no sync-request, no dropped chat!
    primary.sent.length = 0;
    for (let i = 0; i < 500; i++) {
      primary.onMessage.fire(JSON.stringify({ kind: 'canvas-live', roomId, seq: i }));
    }
    const msgId = crypto.randomUUID();
    const body = { kind: 'message', roomId, id: msgId, deviceId: peerId, memberId: alex, text: 'hello past 500 unknown packets', at: Date.now() };
    primary.onMessage.fire(JSON.stringify({ body, signature: await signPeer(body) }));

    // The receipt goes out after the message is stored (it is signed first), so the wait is on the receipt itself. Its
    // handling ends in the same turn as the send, so any sync request it led to would be sent by then too.
    const sent = () => primary.sent.map(s => JSON.parse(s));
    await r.until(() => sent().some(p => p.body?.kind === 'receipt' && p.body?.id === msgId));
    expect(r.stored(msgId)).toBe(1);
    expect(sent().filter(p => p.kind === SYNC_REQUEST)).toEqual([]);
  } finally { r.state.closed = true; }
  expect(String(await bridge)).toContain('closed by its host');
}, 20_000);

/**
 * The hello on a new connection (src/browser/peer-hello.ts), on the runner's side. The runner offers to a real peer
 * device (pairedPeer) over a fake connection whose descriptions carry ICE ufrags and DTLS fingerprints; the test plays
 * the peer. A signed message from the peer waits on the files channel from the start, so each case also shows whether
 * anything the connection carried was taken in.
 */
async function helloRig(options: { helloTimeoutMs?: number } = {}) {
  const sub = <T,>() => ({ handlers: [] as ((v: T) => void)[], subscribe(fn: (v: T) => void) { this.handlers.push(fn); }, fire(v: T) { for (const fn of this.handlers) fn(v); } });
  type Ch = { label: string; readyState: string; bufferedAmount: number; bufferedAmountLowThreshold: number; sent: string[]; send(d: string): void; close(): void;
    stateChanged: ReturnType<typeof sub<string>>; onMessage: ReturnType<typeof sub<string>>; bufferedAmountLow: ReturnType<typeof sub<void>> };
  const pcs: any[] = [];
  const createPeerConnection = () => {
    const pc: any = {
      connectionState: 'connected', iceConnectionState: 'connected', signalingState: 'stable', localDescription: null, remoteDescription: null, closed: false, channels: [] as Ch[],
      onDataChannel: sub<Ch>(), connectionStateChange: sub<string>(), iceConnectionStateChange: sub<string>(),
      createDataChannel(label: string) {
        const ch: Ch = { label, readyState: 'connecting', bufferedAmount: 0, bufferedAmountLowThreshold: 0, sent: [],
          send(d) { this.sent.push(d); }, close() { this.readyState = 'closed'; },
          stateChanged: sub<string>(), onMessage: sub<string>(), bufferedAmountLow: sub<void>() };
        pc.channels.push(ch);
        return ch;
      },
      async createOffer() { return { type: 'offer', sdp: fakeSdp('runner1', 'AA') }; },
      async createAnswer() { return { type: 'answer', sdp: fakeSdp('runner1', 'AA') }; },
      async setLocalDescription(d: unknown) { pc.localDescription = d; },
      async setRemoteDescription(d: unknown) { pc.remoteDescription = d; },
      setConfiguration() {},
      async close() { pc.closed = true; pc.connectionState = 'closed'; },
    };
    pcs.push(pc);
    return pc;
  };
  let peer!: Awaited<ReturnType<typeof pairedPeer>>;
  const r = room({
    status: () => Promise.resolve({
      roomId, memberId: wren, ownerId: alex, epoch: 'one', members, iceServers: [], signals: [],
      devices: [{ id: peer.id, memberId: alex, publicKey: peer.publicKey, label: 'browser', admittedAt: 1, session: 's-peer' }],
      settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
    }),
  });
  peer = await pairedPeer(r.agent, true);
  const logs: string[] = [];
  const bridge = runBridge(r.agent, line => logs.push(line), {
    pause: () => Bun.sleep(15), gatherMs: 0, createPeerConnection: createPeerConnection as any, ...options,
  }).catch(error => error);
  await r.until(() => pcs.length >= 1 && !!pcs[0].localDescription);
  const pc = pcs[0], [primary, files] = pc.channels as Ch[];
  const peerSdp = fakeSdp('peer1', 'BB');
  /** The connection opens with `remoteSdp` as the runner's remote description (the peer's, unless rewritten on the way). */
  const open = async (remoteSdp = peerSdp) => {
    pc.remoteDescription = { type: 'answer', sdp: remoteSdp };
    for (const ch of [primary!, files!]) { ch.readyState = 'open'; ch.stateChanged.fire('open'); }
    await r.until(() => sentKinds(primary!).includes('peer-hello'));
  };
  const messageId = crypto.randomUUID();
  const message = async () => {
    const body = { kind: 'message', roomId, id: messageId, deviceId: peer.id, memberId: alex, text: 'sent before the hello', at: Date.now() };
    return JSON.stringify({ body, signature: await peer.sign(body) });
  };
  /** The peer's hello and `peer-ready`, as `sign` signs them over the descriptions given. */
  const answer = (o: { sign?: (v: unknown) => Promise<string>; localSdp?: string; remoteSdp?: string } = {}) => answerPeerHello({
    helloText: primary!.sent[sentKinds(primary!).indexOf('peer-hello')]!, room: roomId, self: { id: peer.id, sign: o.sign ?? peer.sign }, selfSession: 's-peer',
    localSdp: o.localSdp ?? peerSdp, remoteSdp: o.remoteSdp ?? pc.localDescription.sdp, send: text => primary!.onMessage.fire(text),
  });
  const finish = async () => { r.state.closed = true; expect(String(await bridge)).toContain('closed by its host'); };
  /** The connection was dropped for `reason`, with only the runner's hello sent and nothing taken in. */
  const dropped = async (reason: string) => {
    await r.until(() => pc.closed);
    expect(logs.some(line => line.includes(`did not prove it is that device (${reason})`))).toBe(true);
    expect(sentKinds(primary!)).toEqual(['peer-hello']);
    expect(files!.sent).toEqual([]);
    await Bun.sleep(50);
    expect(r.stored(messageId)).toBe(0);
  };
  return { r, pc, primary: primary!, files: files!, peer, peerSdp, open, message, messageId, answer, dropped, finish };
}

test('the runner: a matching hello binds the connection, and what waited on the files channel is taken in after it', async () => {
  const t = await helloRig();
  try {
    await t.open();
    t.files.onMessage.fire(await t.message());
    await Bun.sleep(50);
    // Nothing but the hello went out, and the waiting message was not taken in.
    expect(sentKinds(t.primary)).toEqual(['peer-hello']);
    expect(t.files.sent).toEqual([]);
    expect(t.r.stored(t.messageId)).toBe(0);
    await t.answer();
    await t.r.until(() => sentKinds(t.primary).includes('peer-ready') && t.r.stored(t.messageId) === 1);
    expect(sentKinds(t.primary).slice(0, 2)).toEqual(['peer-hello', 'peer-ready']);
    // The connection now carries the rest: the runner's state and the files announcement follow.
    await t.r.until(() => sentKinds(t.primary).length > 2 && sentKinds(t.files).includes('files'));
    expect(t.pc.closed).toBe(false);
  } finally { await t.finish(); }
}, 30_000);

test('the runner: a fingerprint swapped on either side drops the connection, and nothing but the hello goes over it', async () => {
  // The peer saw a different certificate for the runner than the runner presents.
  const theirs = await helloRig();
  try {
    await theirs.open();
    theirs.files.onMessage.fire(await theirs.message());
    await theirs.answer({ remoteSdp: fakeSdp('runner1', 'CC') });
    await theirs.dropped('fingerprint-mismatch');
  } finally { await theirs.finish(); }
  // The runner holds a different certificate for the peer than the peer presents.
  const ours = await helloRig();
  try {
    await ours.open(fakeSdp('peer1', 'DD'));
    ours.files.onMessage.fire(await ours.message());
    await ours.answer();
    await ours.dropped('fingerprint-mismatch');
  } finally { await ours.finish(); }
}, 40_000);

test('the runner: a hello signed by another key, or replayed from another connection, drops the connection', async () => {
  const wrongKey = await helloRig();
  try {
    const other = await pairedPeer(new BrowserAgent(tempDir(), 'http://127.0.0.1:1', roomId), true);
    await wrongKey.open();
    wrongKey.files.onMessage.fire(await wrongKey.message());
    await wrongKey.answer({ sign: other.sign });
    await wrongKey.dropped('bad-signature');
  } finally { await wrongKey.finish(); }
  // A hello the peer signed for an earlier connection names that connection's ICE ufrags.
  const replay = await helloRig();
  try {
    await replay.open();
    replay.files.onMessage.fire(await replay.message());
    await replay.answer({ remoteSdp: fakeSdp('runner0', 'AA') });
    await replay.dropped('ufrag-mismatch');
  } finally { await replay.finish(); }
}, 40_000);

test('the runner: no hello within the timeout, or any other packet first, drops the connection', async () => {
  const silent = await helloRig({ helloTimeoutMs: 200 });
  try {
    await silent.open();
    silent.files.onMessage.fire(await silent.message());
    await silent.dropped('timeout');
  } finally { await silent.finish(); }
  const early = await helloRig();
  try {
    await early.open();
    early.files.onMessage.fire(await early.message());
    // A signed message on the primary channel before the hello is not taken in: the connection is dropped for it.
    early.primary.onMessage.fire(await early.message());
    await early.dropped('out-of-order');
  } finally { await early.finish(); }
}, 40_000);
