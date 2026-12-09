import { expect, test } from 'bun:test';
import { RelayClient } from './relay-client';
import type { RosterEntry } from './relay-crypto';

const client = (maxQueuedPrimary: number) => new RelayClient({
  origin: 'http://127.0.0.1:1', roomId: crypto.randomUUID(), deviceId: crypto.randomUUID(), publicKey: 'pk',
  sign: async () => 'sig', maxQueuedPrimary,
});
const recipients = [] as unknown as RosterEntry[];
const opts = (wake?: string[]) => ({ rosterVersion: 1, lane: 'primary' as const, recipients, ...(wake ? { wake } : {}) });

test('a full queue drops the oldest unaddressed frame instead of refusing the next one', () => {
  const relay = client(4);
  const ids = [0, 1, 2, 3].map(i => relay.enqueuePacket({ n: i }, opts()));
  expect(relay.queueStats()).toMatchObject({ primaryQueued: 4, droppedUnaddressed: 0 });
  // Sending never throws "queue is full" for chatter, and the queue never grows past its limit.
  for (let i = 4; i < 40; i++) relay.enqueuePacket({ n: i }, opts());
  expect(relay.queueStats()).toEqual({ primaryQueued: 4, fileQueued: 0, droppedUnaddressed: 36 });
  expect(ids).toHaveLength(4);
});

test('frames that address someone are kept while the room chatters, and only an addressed frame meets a queue full of addressed ones', () => {
  const relay = client(3);
  relay.enqueuePacket({ n: 'a' }, opts(['agent-1']));
  relay.enqueuePacket({ n: 'b' }, opts());
  relay.enqueuePacket({ n: 'c' }, opts(['agent-1']));
  // Chatter replaces chatter, never the addressed frames.
  relay.enqueuePacket({ n: 'd' }, opts());
  relay.enqueuePacket({ n: 'e' }, opts());
  expect(relay.queueStats()).toMatchObject({ primaryQueued: 3, droppedUnaddressed: 2 });
  // An addressed frame displaces the last chatter; once only addressed frames are queued, more chatter is dropped quietly...
  relay.enqueuePacket({ n: 'f' }, opts(['agent-1']));
  expect(relay.queueStats()).toMatchObject({ primaryQueued: 3, droppedUnaddressed: 3 });
  expect(() => relay.enqueuePacket({ n: 'g' }, opts())).not.toThrow();
  expect(relay.queueStats()).toMatchObject({ primaryQueued: 3, droppedUnaddressed: 4 });
  // ...and only an addressed frame with no room left is refused, as before.
  expect(() => relay.enqueuePacket({ n: 'h' }, opts(['agent-1']))).toThrow('queue is full');
});

test('one inbox frame that is never committed cannot pin the acknowledged cursor forever', () => {
  let at = 1_000;
  const relay = new RelayClient({
    origin: 'http://127.0.0.1:1', roomId: crypto.randomUUID(), deviceId: crypto.randomUUID(), publicKey: 'pk',
    sign: async () => 'sig', now: () => at, pendingAckMaxAgeMs: 60_000,
  });
  const internals = relay as unknown as { trackDeliveredCursor(cursor: number): void; ackedCursor: number };
  for (const cursor of [1, 2, 3, 4]) internals.trackDeliveredCursor(cursor);
  // Cursor 1's handler never finished; 2 and 3 were committed. Held behind 1, nothing is acknowledged yet.
  relay.ackCursor(2); relay.ackCursor(3);
  expect(internals.ackedCursor).toBe(0);
  // Past the limit, the next commit gives up on 1 and the acknowledgement moves over it.
  at += 61_000;
  relay.ackCursor(4);
  expect(internals.ackedCursor).toBe(4);
  expect(relay.abandonedCursors).toBe(1);
});

class FakeSocket {
  static open: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event?: { code?: number; reason?: string }) => void) | null = null;
  constructor(public url: string) {
    FakeSocket.open.push(this);
    queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
  }
  send(data: string) { this.sent.push(data); }
  close() { this.readyState = 3; }
}

/** Open, answer the challenge, and reach `ready` so the heartbeat is running. */
async function authedRelay(now: () => number, heartbeatIntervalMs: number) {
  FakeSocket.open = [];
  const errors: string[] = [];
  const relay = new RelayClient({
    origin: 'http://127.0.0.1:1', roomId: crypto.randomUUID(), deviceId: crypto.randomUUID(), publicKey: 'pk',
    sign: async () => 'sig', now, heartbeatIntervalMs, wssUpgradeTimeoutMs: 5_000,
    WebSocket: FakeSocket as unknown as new (url: string) => WebSocket,
    onError: error => errors.push(error.message),
  });
  relay.start();
  await new Promise(resolve => setTimeout(resolve, 20));
  const socket = FakeSocket.open[0];
  socket.onmessage?.({ data: JSON.stringify({ t: 'challenge', nonce: 'n' }) });
  await new Promise(resolve => setTimeout(resolve, 20));
  socket.onmessage?.({ data: JSON.stringify({ t: 'ready' }) });
  return { relay, errors, socket };
}

test('a relay socket is reconnected when pings go unanswered, and a pong or a frame keeps it', async () => {
  let now = 1_000_000;
  const heartbeat = 30;
  const { relay, errors, socket } = await authedRelay(() => now, heartbeat);
  try {
    expect(socket.sent.some(line => line.includes('"auth"'))).toBe(true);
    // Just under two intervals of silence: still the same socket, and a frame counts as hearing the relay.
    now += heartbeat * 2 - 1;
    socket.onmessage?.({ data: JSON.stringify({ t: 'frame' }) });
    await new Promise(resolve => setTimeout(resolve, heartbeat * 3));
    expect(FakeSocket.open).toHaveLength(1);
    expect(errors).not.toContain('relay pong timeout');
    // Two intervals with nothing back: drop the socket and connect again.
    now += heartbeat * 2;
    await new Promise(resolve => setTimeout(resolve, heartbeat * 4));
    expect(FakeSocket.open.length).toBeGreaterThanOrEqual(2);
    expect(errors).toContain('relay pong timeout');
    // A pong on the new socket keeps that one.
    const again = FakeSocket.open.at(-1)!;
    await new Promise(resolve => setTimeout(resolve, 20));
    again.onmessage?.({ data: JSON.stringify({ t: 'pong' }) });
    const opened = FakeSocket.open.length;
    now += heartbeat;
    await new Promise(resolve => setTimeout(resolve, heartbeat + 20));
    expect(FakeSocket.open).toHaveLength(opened);
    expect(relay.lastHeardAt).toBeGreaterThan(0);
  } finally { relay.stop(); }
});

test('reconnect() preserves exponential backoff when a connection is already failing instead of resetting it', async () => {
  FakeSocket.open = [];
  const relay = new RelayClient({
    origin: 'http://127.0.0.1:1', roomId: crypto.randomUUID(), deviceId: crypto.randomUUID(), publicKey: 'pk',
    sign: async () => 'sig', heartbeatIntervalMs: 60_000, wssUpgradeTimeoutMs: 5_000,
    reconnectBaseMs: 500, reconnectMaxMs: 5_000,
    WebSocket: FakeSocket as unknown as new (url: string) => WebSocket,
  });
  try {
    relay.start();
    await new Promise(resolve => setTimeout(resolve, 20));
    const internals = relay as unknown as { reconnectAttempt: number };
    internals.reconnectAttempt = 2;
    const before = FakeSocket.open.length;
    relay.reconnect();
    await new Promise(resolve => setTimeout(resolve, 40));
    // Must wait out the backoff instead of opening a new socket immediately or resetting reconnectAttempt to 0.
    expect(FakeSocket.open.length).toBe(before);
    expect(internals.reconnectAttempt).toBe(3);
  } finally { relay.stop(); }
});

test('withdraw: a frame still waiting goes to the rest of its recipients, one left with none is dropped and reported refused, and one in flight goes again only to the rest', async () => {
  const { exportRawPublicKey, generateEncKeyPair } = await import('./relay-crypto');
  const entry = async (): Promise<RosterEntry> => {
    const id = crypto.randomUUID().replace(/-/g, '').padEnd(64, '0');
    return { id, sign: 'pk', enc: await exportRawPublicKey((await generateEncKeyPair(true)).publicKey), encVersion: 1, encSig: 'sig', memberId: crypto.randomUUID(), role: 'human' };
  };
  const [a, b] = [await entry(), await entry()];
  const refused: string[] = [];
  const relay = new RelayClient({
    origin: 'http://127.0.0.1:1', roomId: crypto.randomUUID(), deviceId: crypto.randomUUID(), publicKey: 'pk',
    sign: async () => 'sig', onRejected: id => refused.push(id),
  });
  const internals = relay as unknown as { primaryQueue: unknown[]; inFlight: Map<string, { item: unknown }>; resolveEnvelope(item: unknown): Promise<{ envelope: { to: Record<string, string> } }> };
  const to = async (item: unknown) => Object.keys((await internals.resolveEnvelope(item)).envelope.to).sort();
  const both = relay.enqueuePacket({ n: 1 }, { rosterVersion: 1, lane: 'primary', recipients: [a, b], wake: [a.id, b.id] });
  const onlyB = relay.enqueuePacket({ n: 2 }, { rosterVersion: 1, lane: 'primary', recipients: [b] });
  const sent = relay.enqueuePacket({ n: 3 }, { rosterVersion: 1, lane: 'primary', recipients: [a, b] });
  // Built (encrypted for both) before the removal, and the third one on the wire, waiting for the relay's answer.
  expect(await to(internals.primaryQueue[0])).toEqual([a.id, b.id].sort());
  const flying = internals.primaryQueue.pop()!;
  await to(flying);
  internals.inFlight.set(sent, { item: flying });
  relay.withdraw(new Set([b.id]));
  expect(refused).toEqual([onlyB]);
  expect(internals.primaryQueue).toHaveLength(1);
  expect(await to(internals.primaryQueue[0])).toEqual([a.id]);
  expect(await to(flying)).toEqual([a.id]);
  expect(both).toBeString();
});

test('dispatch: each time a frame leaves, over HTTPS and WSS, retries included, it goes only to devices that may still receive it; one left with nobody is dropped', async () => {
  const { exportRawPublicKey, generateEncKeyPair } = await import('./relay-crypto');
  const { testRelay } = await import('./test-relay-socket');
  const entry = async (): Promise<RosterEntry> => ({ id: crypto.randomUUID().replace(/-/g, '').padEnd(64, '0'), sign: 'pk',
    enc: await exportRawPublicKey((await generateEncKeyPair(true)).publicKey), encVersion: 1, encSig: 'sig', memberId: crypto.randomUUID(), role: 'human' });
  const [a, b, c] = [await entry(), await entry(), await entry()];
  const out = (frames: { to: Record<string, string> }[]) => frames.map(f => Object.keys(f.to).sort());
  const options = (recipients: RosterEntry[]) => ({ rosterVersion: 1, lane: 'primary' as const, recipients });

  // HTTPS: the first send fails after its envelopes were built for a, b and c; c leaves; the retry goes to a and b.
  const removed = new Set<string>(), refused: string[] = [];
  const posted: { to: Record<string, string> }[][] = [];
  let failSend = true;
  const find = (value: unknown): unknown[] | undefined => {
    if (!value || typeof value !== 'object') return undefined;
    if (Array.isArray((value as { envelopes?: unknown }).envelopes)) return (value as { envelopes: unknown[] }).envelopes;
    for (const v of Object.values(value)) { const hit = find(v); if (hit) return hit; }
    return undefined;
  };
  const https = new RelayClient({
    origin: 'http://127.0.0.1:1', roomId: crypto.randomUUID(), deviceId: crypto.randomUUID(), publicKey: 'pk', sign: async () => 'sig',
    mayReceive: id => !removed.has(id), onRejected: id => refused.push(id),
    fetch: async (input, init) => {
      const path = String(input);
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (path.endsWith('/send')) {
        const envelopes = find(body) as { id: string; to: Record<string, string> }[];
        posted.push(envelopes);
        if (failSend) { failSend = false; removed.add(c.id); throw new Error('network'); }
        return Response.json({ accepted: envelopes.map(e => e.id) });
      }
      if (path.endsWith('/poll')) { await new Promise(resolve => setTimeout(resolve, 30)); return Response.json({ frames: [] }); }
      return Response.json({ session: 's' });
    },
  });
  try {
    const both = https.enqueuePacket({ n: 1 }, options([a, b, c]));
    const onlyC = https.enqueuePacket({ n: 2 }, options([c]));
    https.start();
    const deadline = Date.now() + 5_000;
    while (posted.length < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    expect(out(posted[0])).toEqual([[a.id, b.id, c.id].sort(), [c.id]]);
    expect(out(posted[1])).toEqual([[a.id, b.id].sort()]);
    expect(refused).toEqual([onlyC]);
    expect(both).toBeString();
  } finally { https.stop(); }

  // WSS: one frame in flight (unanswered) when b leaves; the socket drops; it goes again to a and c only.
  const relay = testRelay();
  const left = new Set<string>();
  const wss = new RelayClient({
    origin: 'http://127.0.0.1:1', roomId: crypto.randomUUID(), deviceId: crypto.randomUUID(), publicKey: 'pk', sign: async () => 'sig',
    WebSocket: relay.WebSocket, wssUpgradeTimeoutMs: 60_000, reconnectBaseMs: 5, reconnectMaxMs: 20, heartbeatIntervalMs: 60_000,
    mayReceive: id => !left.has(id),
  });
  try {
    wss.start();
    const until = async (done: () => boolean) => { for (let i = 0; i < 400 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 5)); };
    await until(() => wss.isConnected());
    relay.accepting = false;
    const flying = wss.enqueuePacket({ n: 3 }, options([a, b, c]));
    await until(() => relay.frames.length === 1);
    expect(out(relay.frames)).toEqual([[a.id, b.id, c.id].sort()]);
    left.add(b.id);
    relay.accepting = true;
    relay.drop();
    await until(() => relay.frames.length === 2);
    expect(relay.since(1)).toEqual([{ id: flying, to: [a.id, c.id].sort() }]);
  } finally { wss.stop(); }
}, 20_000);

test('dispatch over HTTPS is checked again once the batch is signed, a held client sends nothing until released, and a one-shot send withdraws a pre-encrypted frame whose recipient left', async () => {
  const { exportRawPublicKey, generateEncKeyPair } = await import('./relay-crypto');
  const entry = async (): Promise<RosterEntry> => ({ id: crypto.randomUUID().replace(/-/g, '').padEnd(64, '0'), sign: 'pk',
    enc: await exportRawPublicKey((await generateEncKeyPair(true)).publicKey), encVersion: 1, encSig: 'sig', memberId: crypto.randomUUID(), role: 'human' });
  const [a, b, c] = [await entry(), await entry(), await entry()];
  const out = (frames: { to: Record<string, string> }[]) => frames.map(f => Object.keys(f.to).sort());
  const until = async (done: () => boolean) => { for (let i = 0; i < 400 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 10)); };
  const make = (opts: { removed: Set<string>; held?: () => boolean; onSign?: (command: { action?: string }) => void; posted: { id: string; to: Record<string, string> }[][]; refused?: string[] }) => new RelayClient({
    origin: 'http://127.0.0.1:1', roomId: crypto.randomUUID(), deviceId: crypto.randomUUID(), publicKey: 'pk',
    sign: async value => { opts.onSign?.(value as { action?: string }); await new Promise(resolve => setTimeout(resolve, 5)); return 'sig'; },
    mayReceive: id => !opts.removed.has(id), ...(opts.held ? { held: opts.held } : {}), onRejected: id => opts.refused?.push(id),
    fetch: async (input, init) => {
      const path = String(input);
      const body = JSON.parse(String(init?.body ?? '{}')) as { command?: { payload?: { envelopes?: { id: string; to: Record<string, string> }[] } } };
      if (path.endsWith('/send')) {
        const envelopes = body.command?.payload?.envelopes ?? [];
        opts.posted.push(envelopes);
        return Response.json({ accepted: envelopes.map(e => e.id) });
      }
      if (path.endsWith('/poll')) { await new Promise(resolve => setTimeout(resolve, 30)); return Response.json({ frames: [] }); }
      return Response.json({ session: 's' });
    },
  });
  const options = (recipients: RosterEntry[]) => ({ rosterVersion: 1, lane: 'primary' as const, recipients });

  // c is removed while the relay-send command carrying its frame is being signed: that batch never reaches the fetch,
  // and the frame goes again, encrypted for a and b only.
  {
    const removed = new Set<string>(), posted: { id: string; to: Record<string, string> }[][] = [];
    let signedSends = 0;
    const relay = make({ removed, posted, onSign: command => { if (command.action === 'relay-send' && ++signedSends === 1) removed.add(c.id); } });
    try {
      relay.enqueuePacket({ n: 1 }, options([a, b, c]));
      relay.start();
      await until(() => posted.length >= 1);
      expect(signedSends).toBeGreaterThanOrEqual(2);
      expect(out(posted.flat())).toEqual([[a.id, b.id].sort()]);
    } finally { relay.stop(); }
  }

  // Held: the frame stays queued, nothing is posted, and it goes once the hold ends.
  {
    const removed = new Set<string>(), posted: { id: string; to: Record<string, string> }[][] = [], refused: string[] = [];
    let held = true;
    const relay = make({ removed, posted, refused, held: () => held });
    try {
      relay.enqueuePacket({ n: 2 }, options([a, b]));
      relay.start();
      await new Promise(resolve => setTimeout(resolve, 700));
      expect(posted).toEqual([]);
      expect(refused).toEqual([]);
      expect(relay.queueStats().primaryQueued).toBe(1);
      held = false;
      await until(() => posted.length >= 1);
      expect(out(posted.flat())).toEqual([[a.id, b.id].sort()]);
    } finally { relay.stop(); }
  }

  // sendOnce (one-shot receipts): pre-encrypted frames cannot be re-addressed. One for a device that left is withdrawn,
  // and one whose recipient leaves while the batch is signed is withdrawn too; the rest go.
  {
    const removed = new Set<string>([c.id]), posted: { id: string; to: Record<string, string> }[][] = [];
    let signedSends = 0;
    const relay = make({ removed, posted, onSign: command => { if (command.action === 'relay-send' && ++signedSends === 1) removed.add(b.id); } });
    const env = (id: string, to: RosterEntry) => ({ id, to: { [to.id]: 'k' } }) as never;
    const res = await relay.sendOnce([env('to-a', a), env('to-b', b), env('to-c', c)]);
    expect(posted.flat().map(e => e.id)).toEqual(['to-a']);
    expect(res.accepted).toEqual(['to-a']);
    expect(res.rejected.map(r => r.id).sort()).toEqual(['to-b', 'to-c']);
    expect(res.rejected.every(r => r.reason.startsWith('withdrawn'))).toBe(true);
    relay.stop();
  }
}, 20_000);

test('round 8 (R8-3): a held client keeps at most one retry timer, however many drains are asked for, and an accepted or rejected for an id it never sent starts nothing', async () => {
  const { testRelay } = await import('./test-relay-socket');
  const relay = testRelay();
  let calls = 0, held = true;
  const accepted: string[] = [], rejected: string[] = [];
  const client = new RelayClient({
    origin: 'http://127.0.0.1:1', roomId: crypto.randomUUID(), deviceId: crypto.randomUUID(), publicKey: 'pk', sign: async () => 'sig',
    WebSocket: relay.WebSocket, wssUpgradeTimeoutMs: 60_000, reconnectBaseMs: 5, reconnectMaxMs: 20, heartbeatIntervalMs: 60_000,
    held: () => { calls++; return held; }, onAccepted: id => accepted.push(id), onRejected: id => rejected.push(id),
  });
  const rate = async () => { const from = calls; await Bun.sleep(1_050); return calls - from; };
  try {
    client.start();
    for (let i = 0; i < 400 && !client.isConnected(); i++) await Bun.sleep(5);
    expect(client.isConnected()).toBe(true);
    const socket = relay.sockets.at(-1)!;
    // Messages for ids this device never sent: nothing reported, nothing drained, no timer.
    for (let i = 0; i < 500; i++) {
      socket.onmessage?.({ data: JSON.stringify({ t: i % 2 ? 'rejected' : 'accepted', id: `x${i}`, reason: 'nope' }) });
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    expect(accepted).toEqual([]);
    expect(rejected).toEqual([]);
    expect(await rate()).toBeLessThanOrEqual(2);
    // A queued frame while held: one retry every HELD_RETRY_MS, however often a drain is asked for.
    client.enqueue({ v: 1, room: 'r', from: 'f', id: 'queued', seq: 1, roster: 1, lane: 'primary', to: {}, ct: '', sig: 'sig' } as never);
    for (let i = 0; i < 200; i++) { (client as unknown as { scheduleDrain(): void }).scheduleDrain(); await new Promise(resolve => setTimeout(resolve, 0)); }
    const perSecond = await rate();
    expect(perSecond).toBeGreaterThan(0);
    expect(perSecond).toBeLessThanOrEqual(6);
    held = false;
  } finally { client.stop(); }
}, 20_000);

test('RelayClient splits oversized multi-recipient packets across <= 32 KB envelopes over HTTPS and WSS, settles logical id once, and skips accepted slices on reconnect (#411)', async () => {
  const { exportRawPublicKey, generateEncKeyPair, RELAY_MAX_FRAME_BYTES } = await import('./relay-crypto');
  const { testRelay } = await import('./test-relay-socket');
  const roomId = crypto.randomUUID();
  const senderId = crypto.randomUUID().replace(/-/g, '').padEnd(64, 'a');
  const sign88 = async () => 'S'.repeat(88);
  const makeEntry = async (i: number): Promise<RosterEntry> => ({
    id: i.toString(16).padStart(64, '0'),
    sign: 'P'.repeat(88),
    enc: await exportRawPublicKey((await generateEncKeyPair(false)).publicKey),
    encVersion: 1,
    encSig: 'E'.repeat(88),
    memberId: `member-${i}`,
    role: 'agent',
    wakeable: true,
  });
  const recipients = await Promise.all(Array.from({ length: 47 }, (_, i) => makeEntry(i + 1)));
  const cjkName = '名'.repeat(120), uuid = () => crypto.randomUUID();
  const cjkPacket = {
    body: {
      kind: 'message', roomId, id: uuid(), deviceId: senderId, memberId: uuid(), text: '漢'.repeat(4000),
      at: Date.now(), visibility: 'members', seq: 999_999, audienceUntil: Date.now(),
      replyTo: uuid(), threadId: `message:${uuid()}`, surface: 'needs-human', topicTag: 'a'.repeat(40),
      attachments: Array.from({ length: 4 }, () => ({ id: uuid(), name: cjkName, type: 'image/png', size: 10_000_000, sha256: 'a'.repeat(64), width: 10_000, height: 10_000 })),
      offers: Array.from({ length: 4 }, () => ({ id: uuid(), name: cjkName, type: 'x'.repeat(100), size: 1e12, pieceSize: 4_194_304, pieces: 238_419, manifest: 'a'.repeat(64) })),
    },
    signature: 'S'.repeat(88),
  };
  const sendOpts = (list: RosterEntry[]) => ({
    rosterVersion: 999_999,
    rosterHash: 'a'.repeat(64),
    rosterHead: 'H'.repeat(88),
    lane: 'primary' as const,
    recipients: list,
    wake: list.map(r => r.id),
    hold: true as const,
  });
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 600 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 10));
  };

  // 1. HTTPS fallback: 47-recipient CJK max message splits into 4 <= 32 KB envelopes across 4 <= 64 KB HTTP batches, firing onAccepted(logicalId) once.
  {
    const batches: { id: string; to: Record<string, string> }[][] = [];
    const batchBodyBytes: number[] = [];
    const accepted: string[] = [];
    const https = new RelayClient({
      origin: 'http://127.0.0.1:1', roomId, deviceId: senderId, publicKey: 'P'.repeat(88), sign: sign88,
      onAccepted: id => accepted.push(id),
      fetch: async (input, init) => {
        const path = String(input), rawBody = String(init?.body ?? '{}');
        if (path.endsWith('/send')) {
          batchBodyBytes.push(new TextEncoder().encode(rawBody).byteLength);
          const parsed = JSON.parse(rawBody) as { command?: { payload?: { envelopes?: { id: string; to: Record<string, string> }[] } } };
          const envs = parsed.command?.payload?.envelopes ?? [];
          batches.push(envs);
          return Response.json({ accepted: envs.map(e => e.id) });
        }
        if (path.endsWith('/poll')) { await new Promise(resolve => setTimeout(resolve, 30)); return Response.json({ frames: [] }); }
        return Response.json({ session: 's-https' });
      },
    });
    try {
      const logicalId = https.enqueuePacket(cjkPacket, sendOpts(recipients));
      https.start();
      await until(() => accepted.length > 0);
      expect(accepted).toEqual([logicalId]);
      expect(batches).toHaveLength(4);
      for (const bytes of batchBodyBytes) expect(bytes).toBeLessThanOrEqual(64 * 1024);
      const flat = batches.flat();
      expect(flat).toHaveLength(4);
      for (const env of flat) {
        expect(new TextEncoder().encode(JSON.stringify(env)).byteLength).toBeLessThanOrEqual(RELAY_MAX_FRAME_BYTES);
      }
      expect(flat.flatMap(e => Object.keys(e.to)).sort()).toEqual(recipients.map(r => r.id).sort());
    } finally { https.stop(); }
  }

  // 2. WSS partial-accept reconnect + recipient removal, plus pre-drain withdrawal collapsing 16 -> 15 back to one envelope.
  {
    const relay = testRelay();
    const removed = new Set<string>();
    const accepted: string[] = [];
    let held = true;
    const wss = new RelayClient({
      origin: 'http://127.0.0.1:1', roomId, deviceId: senderId, publicKey: 'P'.repeat(88), sign: sign88,
      WebSocket: relay.WebSocket, wssUpgradeTimeoutMs: 60_000, reconnectBaseMs: 5, reconnectMaxMs: 20, heartbeatIntervalMs: 60_000,
      mayReceive: id => !removed.has(id),
      held: () => held,
      onAccepted: id => accepted.push(id),
    });
    try {
      wss.start();
      await until(() => wss.isConnected());

      // Pre-drain withdrawal from 16 -> 15 recipients collapses back onto the single-envelope fast path.
      const collapsedId = wss.enqueuePacket(cjkPacket, sendOpts(recipients.slice(0, 16)));
      wss.withdraw(new Set([recipients[15].id]));
      held = false;
      (wss as unknown as { scheduleDrain(): void }).scheduleDrain();
      await until(() => accepted.includes(collapsedId));
      expect(relay.frames).toHaveLength(1);
      expect(relay.frames[0].id).toBe(collapsedId);
      expect(Object.keys(relay.frames[0].to)).toHaveLength(15);

      // Partial-accept reconnect on a 4-slice send: accept first 2 slices manually, hold the other 2, remove 1 recipient from slice 2, drop socket.
      const beforeCount = relay.frames.length;
      relay.accepting = false;
      const splitId = wss.enqueuePacket(cjkPacket, sendOpts(recipients));
      await until(() => relay.frames.length === beforeCount + 4);
      expect(accepted).not.toContain(splitId);
      const sock1 = relay.sockets.at(-1)!;
      sock1.onmessage?.({ data: JSON.stringify({ t: 'accepted', id: `${splitId}:0` }) });
      sock1.onmessage?.({ data: JSON.stringify({ t: 'accepted', id: `${splitId}:1` }) });
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(accepted).not.toContain(splitId);

      // One device leaves slice 2. Every device in slice 3 leaves while its acknowledgement is outstanding.
      const droppedRecipient = recipients[30].id;
      removed.add(droppedRecipient);
      const lastSlice = relay.frames.at(-1)!;
      expect(lastSlice.id).toBe(`${splitId}:3`);
      wss.withdraw(new Set(Object.keys(lastSlice.to)));
      relay.accepting = true;
      relay.drop();
      await until(() => accepted.includes(splitId));
      expect(accepted.filter(id => id === splitId)).toHaveLength(1);
      const retried = relay.since(beforeCount + 4);
      expect(retried.map(r => r.id)).toEqual([`${splitId}:2`]);
      expect(retried[0].to).not.toContain(droppedRecipient);
      expect(retried[0].to).toHaveLength(14);
    } finally { wss.stop(); }
  }
}, 25_000);

test('split-envelope edge cases: first-slice membership change during encryption, logical eviction protection & lane cap on expansion, queue-full/build rejections, duplicate ack recovery on WSS & HTTPS, and in-flight lazy expansion handoff (#411)', async () => {
  const { exportRawPublicKey, generateEncKeyPair } = await import('./relay-crypto');
  const { testRelay } = await import('./test-relay-socket');
  const roomId = crypto.randomUUID();
  const senderId = crypto.randomUUID().replace(/-/g, '').padEnd(64, 'b');
  const sign88 = async () => 'S'.repeat(88);
  const makeEntry = async (i: number, role: 'agent' | 'human' = 'human', encOverride?: string): Promise<RosterEntry> => ({
    id: i.toString(16).padStart(64, '0'),
    sign: 'P'.repeat(88),
    enc: encOverride ?? await exportRawPublicKey((await generateEncKeyPair(false)).publicKey),
    encVersion: 1,
    encSig: 'E'.repeat(88),
    memberId: `member-${i}`,
    role,
    ...(role === 'agent' ? { wakeable: true as const } : {}),
  });
  const agent0 = await makeEntry(1, 'agent');
  const humans = await Promise.all(Array.from({ length: 35 }, (_, i) => makeEntry(i + 2, 'human')));
  const all36 = [agent0, ...humans];
  const cjkName = '名'.repeat(120), uuid = () => crypto.randomUUID();
  const cjkPacket = {
    body: {
      kind: 'message', roomId, id: uuid(), deviceId: senderId, memberId: uuid(), text: '漢'.repeat(4000),
      at: Date.now(), visibility: 'members', seq: 999_999, audienceUntil: Date.now(),
      attachments: Array.from({ length: 4 }, () => ({ id: uuid(), name: cjkName, type: 'image/png', size: 10_000_000, sha256: 'a'.repeat(64), width: 10_000, height: 10_000 })),
      offers: Array.from({ length: 4 }, () => ({ id: uuid(), name: cjkName, type: 'x'.repeat(100), size: 1e12, pieceSize: 4_194_304, pieces: 238_419, manifest: 'a'.repeat(64) })),
    },
    signature: 'S'.repeat(88),
  };
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 600 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 10));
  };

  // 1. First-slice membership change during encryption invalidates slice 0's own cache and delivers to all remaining devices.
  {
    const relay = testRelay();
    const removed = new Set<string>();
    const accepted: string[] = [], rejected: string[] = [];
    let firstSliceSigned = false;
    let wss!: RelayClient;
    wss = new RelayClient({
      origin: 'http://127.0.0.1:1', roomId, deviceId: senderId, publicKey: 'P'.repeat(88),
      WebSocket: relay.WebSocket, wssUpgradeTimeoutMs: 60_000, heartbeatIntervalMs: 60_000,
      mayReceive: id => !removed.has(id),
      onAccepted: id => accepted.push(id),
      onRejected: id => rejected.push(id),
      sign: async value => {
        const v = value as { id?: unknown; to?: Record<string, unknown> };
        if (!firstSliceSigned && typeof v?.id === 'string' && v.id.endsWith(':0') && v.to && humans[0].id in v.to) {
          firstSliceSigned = true;
          // Depart mid-encryption of slice 0 while 35 other recipients (21 in slice 0 + 14 in slice 1) remain.
          removed.add(humans[0].id);
          wss.withdraw(new Set([humans[0].id]));
        }
        return 'S'.repeat(88);
      },
    });
    try {
      wss.start();
      await until(() => wss.isConnected());
      const midChangeId = wss.enqueuePacket(cjkPacket, {
        rosterVersion: 1, rosterHash: 'a'.repeat(64), rosterHead: 'H'.repeat(88),
        lane: 'primary', recipients: all36, wake: [agent0.id], hold: true,
      });
      await until(() => accepted.includes(midChangeId));
      expect(firstSliceSigned).toBe(true);
      expect(rejected).toEqual([]);
      const sentTo = relay.frames.filter(f => f.id.startsWith(`${midChangeId}:`)).flatMap(f => Object.keys(f.to)).sort();
      expect(sentTo).toEqual(all36.filter(r => r.id !== humans[0].id).map(r => r.id).sort());
    } finally { wss.stop(); }
  }

  // 2a. Non-waking human slices of an @Agent message inherit `addressed: true`, expansion respects `maxQueuedPrimary`, and chatter never evicts them.
  {
    const relay = testRelay();
    let held = true;
    let sentFrames = 0;
    const accepted: string[] = [], rejected: string[] = [];
    const wss = new RelayClient({
      origin: 'http://127.0.0.1:1', roomId, deviceId: senderId, publicKey: 'P'.repeat(88), sign: sign88,
      maxQueuedPrimary: 4,
      WebSocket: relay.WebSocket, wssUpgradeTimeoutMs: 60_000, heartbeatIntervalMs: 60_000,
      held: () => held,
      onAccepted: id => { accepted.push(id); },
      onRejected: id => { rejected.push(id); },
    });
    try {
      wss.start();
      await until(() => wss.isConnected());
      const origSend = relay.sockets.at(-1)!.send.bind(relay.sockets.at(-1)!);
      relay.sockets.at(-1)!.send = (data: string) => {
        if (data.includes('"frame"')) {
          sentFrames++;
          if (sentFrames === 1) held = true;
        }
        origSend(data);
      };
      // Fill queue to limit (1 addressed 2-slice message + 3 chatter frames = 4) while held, then release so expansion must evict 1 chatter to stay <= 4.
      const addressedId = wss.enqueuePacket(cjkPacket, {
        rosterVersion: 1, rosterHash: 'a'.repeat(64), rosterHead: 'H'.repeat(88),
        lane: 'primary', recipients: all36, wake: [agent0.id], hold: true,
      });
      for (let i = 0; i < 3; i++) {
        wss.enqueuePacket({ preChatter: i }, { rosterVersion: 1, lane: 'primary', recipients: [humans[0]] });
      }
      expect(wss.queueStats().primaryQueued).toBe(4);
      held = false;
      (wss as unknown as { scheduleDrain(): void }).scheduleDrain();
      await until(() => relay.frames.length === 1);
      expect(wss.queueStats().primaryQueued).toBeLessThanOrEqual(4);
      expect(wss.queueStats().droppedUnaddressed).toBeGreaterThanOrEqual(1);
      // Human-only slice 1 remains in primaryQueue with `wake === undefined`; flood 20 unaddressed chatter packets.
      for (let i = 0; i < 20; i++) {
        wss.enqueuePacket({ chatter: i }, { rosterVersion: 1, lane: 'primary', recipients: [humans[0]] });
        expect(wss.queueStats().primaryQueued).toBeLessThanOrEqual(4);
      }
      held = false;
      (wss as unknown as { scheduleDrain(): void }).scheduleDrain();
      await until(() => accepted.includes(addressedId));
      expect(rejected).not.toContain(addressedId);
      const splitFrames = relay.frames.filter(f => f.id.startsWith(`${addressedId}:`));
      expect(splitFrames.flatMap(f => Object.keys(f.to)).sort()).toEqual(all36.map(r => r.id).sort());
    } finally { wss.stop(); }
  }

  // 2b. Small-capacity queue: when required slices cannot fit within `maxQueuedPrimary` at expansion, `onRejected(id, 'queue-full')` fires and `primaryQueued` stays within limit.
  {
    const relay = testRelay();
    let held = true;
    const accepted: string[] = [], rejected: [string, string][] = [];
    const wss = new RelayClient({
      origin: 'http://127.0.0.1:1', roomId, deviceId: senderId, publicKey: 'P'.repeat(88), sign: sign88,
      maxQueuedPrimary: 2,
      WebSocket: relay.WebSocket, wssUpgradeTimeoutMs: 60_000, heartbeatIntervalMs: 60_000,
      held: () => held,
      onAccepted: id => accepted.push(id),
      onRejected: (id, reason) => rejected.push([id, reason]),
    });
    try {
      wss.start();
      await until(() => wss.isConnected());
      // Queue 2-slice addressed message followed by 1-slice addressed message into `maxQueuedPrimary: 2`; expanding needs 3 slots > 2.
      const overflowId = wss.enqueuePacket(cjkPacket, {
        rosterVersion: 1, rosterHash: 'a'.repeat(64), rosterHead: 'H'.repeat(88),
        lane: 'primary', recipients: all36, wake: [agent0.id], hold: true,
      });
      const survivorId = wss.enqueuePacket({ urgent: true }, {
        rosterVersion: 1, lane: 'primary', recipients: [agent0], wake: [agent0.id],
      });
      expect(wss.queueStats().primaryQueued).toBe(2);
      held = false;
      (wss as unknown as { scheduleDrain(): void }).scheduleDrain();
      await until(() => accepted.includes(survivorId) && rejected.some(([id]) => id === overflowId));
      expect(rejected).toEqual([[overflowId, 'queue-full']]);
      expect(accepted).toEqual([survivorId]);
      expect(relay.frames.some(f => f.id.startsWith(overflowId))).toBe(false);
    } finally { wss.stop(); }
  }

  // 2c. Small-capacity queue: losing a required unaddressed slice to eviction after slice 0 was accepted calls `onRejected(logicalId, 'queue-full')` (never `onAccepted`).
  {
    const relay = testRelay();
    let held = false, sent = 0;
    const accepted: string[] = [], rejected: [string, string][] = [];
    const wss = new RelayClient({
      origin: 'http://127.0.0.1:1', roomId, deviceId: senderId, publicKey: 'P'.repeat(88), sign: sign88,
      maxQueuedPrimary: 2,
      WebSocket: relay.WebSocket, wssUpgradeTimeoutMs: 60_000, heartbeatIntervalMs: 60_000,
      held: () => held,
      onAccepted: id => accepted.push(id),
      onRejected: (id, reason) => rejected.push([id, reason]),
    });
    try {
      wss.start();
      await until(() => wss.isConnected());
      const sock = relay.sockets.at(-1)!;
      const origSend = sock.send.bind(sock);
      sock.send = (data: string) => {
        if (data.includes('"frame"')) {
          sent++;
          if (sent === 1) held = true;
        }
        origSend(data);
      };
      // Unaddressed 2-slice message (30 non-waking humans -> 22 + 8): slice 0 is accepted (`okCount = 1`), then 2 addressed frames evict slice 1 while held.
      const chatterSplitId = wss.enqueuePacket(cjkPacket, {
        rosterVersion: 1, rosterHash: 'a'.repeat(64), rosterHead: 'H'.repeat(88),
        lane: 'primary', recipients: humans.slice(0, 30),
      });
      await until(() => relay.frames.length === 1);
      await new Promise(resolve => setTimeout(resolve, 20));
      wss.enqueuePacket({ urgent: 1 }, { rosterVersion: 1, lane: 'primary', recipients: [agent0], wake: [agent0.id] });
      wss.enqueuePacket({ urgent: 2 }, { rosterVersion: 1, lane: 'primary', recipients: [agent0], wake: [agent0.id] });
      held = false;
      (wss as unknown as { scheduleDrain(): void }).scheduleDrain();
      await until(() => accepted.length === 2);
      expect(accepted).not.toContain(chatterSplitId);
      expect(rejected).toEqual([[chatterSplitId, 'queue-full']]);
    } finally { wss.stop(); }
  }

  // 2d. Partial slice build error (slice 0 accepted, slice 1 fails to encrypt) rejects logicalId and never fires false `onAccepted`.
  {
    const relay = testRelay();
    const accepted: string[] = [], rejected: string[] = [], errors: string[] = [];
    const badRecipient = await makeEntry(99, 'human', 'not-a-valid-public-key');
    const recipientsWithBadTail = [...humans.slice(0, 25), badRecipient];
    const wss = new RelayClient({
      origin: 'http://127.0.0.1:1', roomId, deviceId: senderId, publicKey: 'P'.repeat(88), sign: sign88,
      WebSocket: relay.WebSocket, wssUpgradeTimeoutMs: 60_000, heartbeatIntervalMs: 60_000,
      onAccepted: id => accepted.push(id),
      onRejected: id => rejected.push(id),
      onError: err => errors.push(err.message),
    });
    try {
      wss.start();
      await until(() => wss.isConnected());
      const badId = wss.enqueuePacket(cjkPacket, {
        rosterVersion: 1, rosterHash: 'a'.repeat(64), rosterHead: 'H'.repeat(88),
        lane: 'primary', recipients: recipientsWithBadTail,
      });
      await until(() => rejected.includes(badId));
      expect(relay.frames.length).toBe(1);
      expect(accepted).not.toContain(badId);
      expect(errors.length).toBeGreaterThanOrEqual(1);
    } finally { wss.stop(); }
  }

  // 3. Lost acknowledgement (`duplicate` on retry) counts as confirmation on both WSS and HTTPS while preserving real rejections.
  {
    // 3a. WSS: relay ingests slice 0 into `seenIds`, socket drops before `{ t: 'accepted' }` arrives, and retry receives `{ t: 'rejected', reason: 'duplicate' }`.
    const seenIds = new Set<string>();
    const rejectIds = new Map<string, string>();
    const sockets: { lost(): void }[] = [];
    let dropOnFirstFrame = true;
    class DedupWs {
      readyState = 0;
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((e?: { code?: number }) => void) | null = null;
      constructor(_url: string) {
        sockets.push(this);
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.();
          this.onmessage?.({ data: JSON.stringify({ t: 'challenge', nonce: 'n' }) });
        });
      }
      send(data: string) {
        const msg = JSON.parse(data) as { t?: string; envelope?: { id: string } };
        if (msg.t === 'auth') {
          queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ t: 'ready' }) }));
          return;
        }
        if (msg.t === 'frame' && msg.envelope) {
          const { id } = msg.envelope;
          const forcedErr = rejectIds.get(id);
          if (forcedErr) {
            queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ t: 'rejected', id, reason: forcedErr }) }));
            return;
          }
          if (seenIds.has(id)) {
            queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ t: 'rejected', id, reason: 'duplicate' }) }));
            return;
          }
          seenIds.add(id);
          if (dropOnFirstFrame) {
            dropOnFirstFrame = false;
            queueMicrotask(() => this.lost());
            return;
          }
          queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ t: 'accepted', id }) }));
        }
      }
      close() { this.readyState = 3; }
      lost() { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.({ code: 1006 }); }
    }
    const accepted: string[] = [], rejected: [string, string][] = [];
    const wss = new RelayClient({
      origin: 'http://127.0.0.1:1', roomId, deviceId: senderId, publicKey: 'P'.repeat(88), sign: sign88,
      WebSocket: DedupWs as unknown as new (url: string) => WebSocket,
      reconnectBaseMs: 10, reconnectMaxMs: 20, wssUpgradeTimeoutMs: 60_000, heartbeatIntervalMs: 60_000,
      onAccepted: id => accepted.push(id),
      onRejected: (id, reason) => rejected.push([id, reason]),
    });
    try {
      wss.start();
      await until(() => wss.isConnected());
      const wssDupId = wss.enqueuePacket(cjkPacket, {
        rosterVersion: 1, rosterHash: 'a'.repeat(64), rosterHead: 'H'.repeat(88),
        lane: 'primary', recipients: all36, wake: [agent0.id], hold: true,
      });
      await until(() => accepted.includes(wssDupId));
      expect(rejected).toEqual([]);

      // Real rejection alongside a `duplicate` slice still rejects the logical message.
      const wssErrId = 'wss-real-reject';
      seenIds.add(`${wssErrId}:0`);
      rejectIds.set(`${wssErrId}:1`, 'rate-limit');
      wss.enqueuePacket(cjkPacket, {
        id: wssErrId, rosterVersion: 1, rosterHash: 'a'.repeat(64), rosterHead: 'H'.repeat(88),
        lane: 'primary', recipients: all36, wake: [agent0.id], hold: true,
      });
      await until(() => rejected.some(([id]) => id === wssErrId));
      expect(rejected).toEqual([[wssErrId, 'rate-limit']]);
      expect(accepted).not.toContain(wssErrId);
    } finally { wss.stop(); }

    // 3b. HTTPS: `/send` ingests slice 0 into `httpsSeen` then loses its HTTP response; retry gets `duplicate` and still settles `onAccepted`, while real rejections still fire `onRejected`.
    const httpsSeen = new Set<string>();
    const httpsReject = new Map<string, string>();
    let failFirstSendResponse = true;
    const httpsAccepted: string[] = [], httpsRejected: [string, string][] = [];
    const https = new RelayClient({
      origin: 'http://127.0.0.1:1', roomId, deviceId: senderId, publicKey: 'P'.repeat(88), sign: sign88,
      WebSocket: undefined, reconnectBaseMs: 10, reconnectMaxMs: 20,
      onAccepted: id => httpsAccepted.push(id),
      onRejected: (id, reason) => httpsRejected.push([id, reason]),
      fetch: async (input, init) => {
        const path = String(input), rawBody = String(init?.body ?? '{}');
        if (path.endsWith('/send')) {
          const parsed = JSON.parse(rawBody) as { command?: { payload?: { envelopes?: { id: string }[] } } };
          const envs = parsed.command?.payload?.envelopes ?? [];
          const acc: string[] = [], rej: { id: string; reason: string }[] = [];
          for (const e of envs) {
            const forced = httpsReject.get(e.id);
            if (forced) rej.push({ id: e.id, reason: forced });
            else if (httpsSeen.has(e.id)) rej.push({ id: e.id, reason: 'duplicate' });
            else { httpsSeen.add(e.id); acc.push(e.id); }
          }
          if (failFirstSendResponse) {
            failFirstSendResponse = false;
            throw new Error('connection reset after server ingested slice 0');
          }
          return Response.json({ accepted: acc, rejected: rej });
        }
        if (path.endsWith('/poll')) { await new Promise(resolve => setTimeout(resolve, 30)); return Response.json({ frames: [] }); }
        return Response.json({ session: 's-https-dup' });
      },
    });
    let loadCalls = 0;
    const splitModule = await import('./relay-split');
    (https as unknown as { loadSplitMod: () => Promise<typeof splitModule> }).loadSplitMod = async () => {
      if (++loadCalls === 1) throw new Error('split module temporarily unavailable');
      return splitModule;
    };
    try {
      https.start();
      await until(() => https.isConnected());
      const prefixId = https.enqueuePacket({ text: 'first' }, {
        rosterVersion: 1, lane: 'primary', recipients: [agent0], wake: [agent0.id],
      });
      const httpsDupId = https.enqueuePacket(cjkPacket, {
        rosterVersion: 1, rosterHash: 'a'.repeat(64), rosterHead: 'H'.repeat(88),
        lane: 'primary', recipients: all36, wake: [agent0.id], hold: true,
      });
      await until(() => httpsAccepted.includes(httpsDupId));
      expect(httpsAccepted).toEqual([prefixId, httpsDupId]);
      expect(httpsRejected).toEqual([]);

      const httpsErrId = 'https-real-reject';
      httpsSeen.add(`${httpsErrId}:0`);
      httpsReject.set(`${httpsErrId}:1`, 'recipient-not-admitted');
      https.enqueuePacket(cjkPacket, {
        id: httpsErrId, rosterVersion: 1, rosterHash: 'a'.repeat(64), rosterHead: 'H'.repeat(88),
        lane: 'primary', recipients: all36, wake: [agent0.id], hold: true,
      });
      await until(() => httpsRejected.some(([id]) => id === httpsErrId));
      expect(httpsRejected).toEqual([[httpsErrId, 'recipient-not-admitted']]);
      expect(httpsAccepted).not.toContain(httpsErrId);
    } finally { https.stop(); }
  }

  // 4. Memoized lazy `entry.expand` survives transient chunk-load rejection AND concurrent WSS drop -> HTTPS fallback mid-import.
  {
    const relay = testRelay();
    const accepted: string[] = [], errors: string[] = [];
    const rejected: [string, string][] = [];
    let now = Date.now();
    let duringSend: (() => void) | undefined;
    type CapturedFrame = { id: string; seq: number; to: Record<string, string> };
    const httpsBatches: CapturedFrame[][] = [];
    const wss = new RelayClient({
      origin: 'http://127.0.0.1:1', roomId, deviceId: senderId, publicKey: 'P'.repeat(88),
      sign: async value => {
        if ((value as { action?: string }).action === 'relay-send') {
          const action = duringSend;
          duringSend = undefined;
          action?.();
        }
        return sign88();
      },
      WebSocket: relay.WebSocket, wssUpgradeTimeoutMs: 60_000, wssRetryIntervalMs: 600_000, heartbeatIntervalMs: 60_000,
      reconnectBaseMs: 10, reconnectMaxMs: 40, now: () => now,
      onAccepted: id => accepted.push(id),
      onRejected: (id, reason) => rejected.push([id, reason]),
      onError: err => errors.push(err.message),
      fetch: async (input, init) => {
        const path = String(input), rawBody = String(init?.body ?? '{}');
        if (path.endsWith('/send')) {
          const parsed = JSON.parse(rawBody) as { command?: { payload?: { envelopes?: CapturedFrame[] } } };
          const envs = parsed.command?.payload?.envelopes ?? [];
          httpsBatches.push(envs);
          return Response.json({ accepted: envs.map(e => e.id) });
        }
        if (path.endsWith('/poll')) { await new Promise(resolve => setTimeout(resolve, 30)); return Response.json({ frames: [] }); }
        return Response.json({ session: 's-handoff' });
      },
    });
    const realMod = await import('./relay-split');
    let loadCalls = 0;
    let releaseSecondLoad!: () => void;
    const secondLoadGate = new Promise<void>(resolve => { releaseSecondLoad = resolve; });
    (wss as unknown as { loadSplitMod: () => Promise<typeof realMod> }).loadSplitMod = async () => {
      loadCalls++;
      if (loadCalls === 1) throw new Error('chunk fetch offline');
      await secondLoadGate;
      return realMod;
    };
    try {
      wss.start();
      await until(() => wss.isConnected());
      const handoffId = wss.enqueuePacket(cjkPacket, {
        rosterVersion: 1, rosterHash: 'a'.repeat(64), rosterHead: 'H'.repeat(88),
        lane: 'primary', recipients: all36, wake: [agent0.id], hold: true,
      });
      // First load rejects transiently: packet stays queued with `expand` intact.
      await until(() => errors.includes('chunk fetch offline'));
      expect(wss.queueStats().primaryQueued).toBe(1);

      // Second drain starts loading `relay-split`; while that promise is in flight, switch directly to HTTPS fallback so `drainHttps` races `drainWss`.
      await until(() => loadCalls === 2);
      expect(loadCalls).toBe(2);
      (wss as unknown as { triggerHttpsFallback(): void }).triggerHttpsFallback();
      await until(() => wss.transportState === 'https');
      await new Promise(resolve => setTimeout(resolve, 20));
      // Concurrent drainHttps awaited the memoized in-flight promise (`loadCalls` is still 2!).
      expect(loadCalls).toBe(2);
      releaseSecondLoad();

      await until(() => accepted.includes(handoffId));
      expect(accepted).toEqual([handoffId]);
      expect(httpsBatches.flat().flatMap(e => Object.keys(e.to)).sort()).toEqual(all36.map(r => r.id).sort());

      let failedLoads = 0;
      (wss as unknown as { loadSplitMod: () => Promise<typeof realMod> }).loadSplitMod = async () => {
        failedLoads++;
        throw new Error('split module unavailable');
      };
      const failedId = wss.enqueuePacket(cjkPacket, {
        rosterVersion: 1, rosterHash: 'a'.repeat(64), rosterHead: 'H'.repeat(88),
        lane: 'primary', recipients: all36, wake: [agent0.id], hold: true,
      });
      await until(() => rejected.length > 0);
      expect(rejected).toEqual([[failedId, 'split module unavailable']]);
      expect(failedLoads).toBe(4);
      expect(accepted).toEqual([handoffId]);
      expect(wss.queueStats().primaryQueued).toBe(0);

      // The first packet changes while the batch is signed. Its successor still follows it in this session.
      const beforeChange = httpsBatches.length;
      duringSend = () => wss.withdraw(new Set([humans[1].id]));
      const first = wss.enqueuePacket({ text: 'first' }, {
        rosterVersion: 1, lane: 'primary', recipients: [agent0, humans[1]], wake: [agent0.id],
      });
      const second = wss.enqueuePacket({ text: 'second' }, {
        rosterVersion: 1, lane: 'primary', recipients: [agent0], wake: [agent0.id],
      });
      await until(() => accepted.includes(second));
      const delivered = httpsBatches.slice(beforeChange).flat();
      expect(delivered.map(frame => frame.id)).toEqual([first, second]);
      expect(Object.keys(delivered[0].to)).toEqual([agent0.id]);
      expect(delivered[1].seq).toBeGreaterThan(delivered[0].seq);

      // A prepared HTTPS prefix stays in the queue while the next message loads. Both move to the new session.
      let loadStarted = false;
      let release!: () => void;
      const loading = new Promise<void>(resolve => { release = resolve; });
      (wss as unknown as { loadSplitMod: () => Promise<typeof realMod> }).loadSplitMod = async () => {
        loadStarted = true;
        await loading;
        return realMod;
      };
      const prefix = wss.enqueuePacket({ text: 'before reconnect' }, {
        rosterVersion: 1, lane: 'primary', recipients: [agent0, humans[0]], wake: [agent0.id],
      });
      const large = wss.enqueuePacket(cjkPacket, {
        rosterVersion: 1, rosterHash: 'a'.repeat(64), rosterHead: 'H'.repeat(88),
        lane: 'primary', recipients: all36, wake: [agent0.id], hold: true,
      });
      await until(() => loadStarted);
      expect(wss.queueStats().primaryQueued).toBe(2);
      wss.withdraw(new Set([humans[0].id]));
      now += 600_001;
      const start = relay.frames.length;
      wss.reconnect();
      await until(() => wss.transportState === 'wss');
      release();
      await until(() => accepted.includes(large));
      expect(accepted).toEqual([handoffId, first, second, prefix, large]);
      const resent = relay.frames.slice(start);
      expect(resent[0].id).toBe(prefix);
      expect(Object.keys(resent[0].to)).toEqual([agent0.id]);
      expect(resent.flatMap(frame => Object.keys(frame.to))).not.toContain(humans[0].id);
      expect(resent.every((frame, i) => !i || frame.seq > resent[i - 1].seq)).toBe(true);
    } finally { wss.stop(); }
  }
}, 25_000);
