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
