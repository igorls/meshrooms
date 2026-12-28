/** A werift candidate pair's record of request ids stays bounded (werift-request-ids.ts). */
import { expect, test } from 'bun:test';
import { newPeerConnection } from './browser-agent';
import { boundIncomingRequestIds, MAX_REQUEST_IDS_PER_PAIR, rememberedRequestIds, REQUEST_ID_TTL_MS } from './werift-request-ids';

/** As werift 0.29 has it: every id kept for good. */
function weriftLikePair() {
  return class {
    requestTransactionIds = new Set<string>();
    retransmissionsReceived = 0;
    noteIncomingRequest(transactionId: string) {
      if (!this.requestTransactionIds.has(transactionId)) { this.requestTransactionIds.add(transactionId); return false; }
      this.retransmissionsReceived++;
      return true;
    }
  };
}

test('an id is a retransmission while remembered, and forgotten once its sender could no longer retransmit it', () => {
  let clock = 0;
  const Pair = weriftLikePair();
  const before = new Pair();
  before.noteIncomingRequest('from-before');
  expect(boundIncomingRequestIds(Pair, () => clock)).toBe(true);
  expect(boundIncomingRequestIds(Pair, () => clock)).toBe(true);
  const pair = new Pair();
  expect(pair.noteIncomingRequest('a')).toBe(false);
  expect(pair.noteIncomingRequest('a')).toBe(true);
  expect(pair.retransmissionsReceived).toBe(1);
  clock = REQUEST_ID_TTL_MS - 1;
  expect(pair.noteIncomingRequest('b')).toBe(false);
  expect(pair.noteIncomingRequest('a')).toBe(true);
  expect(rememberedRequestIds(pair)).toBe(2);
  // A minute on: 'a' is forgotten as 'c' arrives, and is new again; 'b' is still a retransmission.
  clock = REQUEST_ID_TTL_MS;
  expect(pair.noteIncomingRequest('c')).toBe(false);
  expect(rememberedRequestIds(pair)).toBe(2);
  expect(pair.noteIncomingRequest('b')).toBe(true);
  expect(pair.noteIncomingRequest('a')).toBe(false);
  expect(pair.retransmissionsReceived).toBe(3);
  // werift's own record stays empty, and a pair from before has its old one emptied on its next request.
  expect(pair.requestTransactionIds.size).toBe(0);
  expect(before.requestTransactionIds.size).toBe(1);
  expect(before.noteIncomingRequest('d')).toBe(false);
  expect(before.requestTransactionIds.size).toBe(0);
});

test('a steady stream of checks keeps the record at what arrived in the last minute', () => {
  let clock = 0;
  const Pair = weriftLikePair();
  boundIncomingRequestIds(Pair, () => clock);
  const pair = new Pair();
  // Ten hours of a check every 5 s: werift would hold 7,200 ids.
  for (let i = 0; i < 7_200; i++, clock += 5_000) pair.noteIncomingRequest(`check-${i}`);
  expect(rememberedRequestIds(pair)).toBe(REQUEST_ID_TTL_MS / 5_000);
});

test('a flood of unique STUN transaction ids within the TTL is capped at maxEntries by evicting oldest ids', () => {
  const clock = 1_000;
  const Pair = weriftLikePair();
  expect(MAX_REQUEST_IDS_PER_PAIR).toBeGreaterThanOrEqual(1024);
  expect(boundIncomingRequestIds(Pair, () => clock, 16)).toBe(true);
  const pair = new Pair();
  for (let i = 0; i < 100; i++) expect(pair.noteIncomingRequest(`flood-${i}`)).toBe(false);
  expect(rememberedRequestIds(pair)).toBe(16);
  // Most recent 16 are still detected as retransmissions; oldest were evicted.
  expect(pair.noteIncomingRequest('flood-99')).toBe(true);
  expect(pair.noteIncomingRequest('flood-0')).toBe(false);
  expect(rememberedRequestIds(pair)).toBe(16);
});

test('a class that no longer looks like werift 0.29 is left as it is', () => {
  class Other { noteIncomingRequest(id: string, extra: number) { return id.length > extra; } }
  expect(boundIncomingRequestIds(Other)).toBe(false);
  expect(boundIncomingRequestIds(class {})).toBe(false);
});

test('the connections the bridge makes go through the bounded record', async () => {
  const a = newPeerConnection({ iceServers: [] }), b = newPeerConnection({ iceServers: [] });
  try {
    a.onIceCandidate.subscribe(c => { if (c) b.addIceCandidate(c).catch(() => {}); });
    b.onIceCandidate.subscribe(c => { if (c) a.addIceCandidate(c).catch(() => {}); });
    const channel = a.createDataChannel('primary');
    await a.setLocalDescription(await a.createOffer());
    await b.setRemoteDescription(a.localDescription!);
    await b.setLocalDescription(await b.createAnswer());
    await a.setRemoteDescription(b.localDescription!);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the channel did not open')), 20_000);
      channel.stateChanged.subscribe(state => { if (state === 'open') { clearTimeout(timer); resolve(); } });
    });
    type Pair = { requestTransactionIds: Set<string> };
    const pairs = [a, b].flatMap(pc => pc.iceTransports.flatMap(t => (t.connection as unknown as { checkList: Pair[] }).checkList));
    expect(pairs.length).toBeGreaterThan(0);
    // The checks that opened it were recorded, in the bounded record and not in werift's.
    expect(pairs.reduce((n, pair) => n + rememberedRequestIds(pair), 0)).toBeGreaterThan(0);
    expect(pairs.every(pair => pair.requestTransactionIds.size === 0)).toBe(true);
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
}, 30_000);
