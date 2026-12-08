// Round 9 (from the review's probe of R8-3): the single held-retry timer re-arms in every case tried, so queued frames
// leave once the hold ends with nothing else waking the drain. Real RelayClient over the test relay.
import { expect, test } from 'bun:test';
import { RelayClient } from './relay-client';
import { testRelay } from './test-relay-socket';

const env = (id: string, lane: 'primary' | 'file') => ({ v: 1, room: 'r', from: 'f', id, seq: 1, roster: 1, lane, to: {}, ct: '', sig: 'sig' }) as never;
async function connected(held: () => boolean) {
  const relay = testRelay();
  const client = new RelayClient({
    origin: 'http://127.0.0.1:1', roomId: crypto.randomUUID(), deviceId: crypto.randomUUID(), publicKey: 'pk', sign: async () => 'sig',
    WebSocket: relay.WebSocket, wssUpgradeTimeoutMs: 60_000, reconnectBaseMs: 5, reconnectMaxMs: 20, heartbeatIntervalMs: 60_000, held,
  });
  client.start();
  for (let i = 0; i < 400 && !client.isConnected(); i++) await Bun.sleep(5);
  expect(client.isConnected()).toBe(true);
  return { relay, client };
}
const sentIds = (relay: ReturnType<typeof testRelay>) => relay.frames.map(f => f.id);
const waitFor = async (done: () => boolean, ms = 3_000) => { for (const by = Date.now() + ms; !done() && Date.now() < by;) await Bun.sleep(10); return done(); };

test('a file-lane frame queued while held, through a drop and reconnect during the hold, leaves when the hold ends', async () => {
  let held = true;
  const { relay, client } = await connected(() => held);
  try {
    client.enqueue(env('file-1', 'file'));
    await Bun.sleep(700);
    relay.drop();
    for (let i = 0; i < 400 && (!client.isConnected() || relay.sockets.length < 2); i++) await Bun.sleep(5);
    await Bun.sleep(700);
    expect(sentIds(relay)).toEqual([]);
    held = false;
    expect(await waitFor(() => sentIds(relay).includes('file-1'))).toBe(true);
  } finally { client.stop(); }
}, 20_000);

test('a frame in flight when the hold starts, put back by a drop during the hold, leaves when the hold ends', async () => {
  let held = false;
  const { relay, client } = await connected(() => held);
  try {
    relay.accepting = false;
    client.enqueue(env('inflight-1', 'primary'));
    expect(await waitFor(() => sentIds(relay).includes('inflight-1'))).toBe(true);
    held = true;
    relay.accepting = true;
    relay.drop();
    for (let i = 0; i < 400 && (!client.isConnected() || relay.sockets.length < 2); i++) await Bun.sleep(5);
    await Bun.sleep(700);
    expect(sentIds(relay).filter(id => id === 'inflight-1').length).toBe(1);
    held = false;
    expect(await waitFor(() => sentIds(relay).filter(id => id === 'inflight-1').length === 2)).toBe(true);
  } finally { client.stop(); }
}, 20_000);

test('the hold ends while the one timer is pending: the timer alone sends it', async () => {
  let held = true;
  const { relay, client } = await connected(() => held);
  try {
    client.enqueue(env('p-1', 'primary'));
    await Bun.sleep(50);
    held = false;
    expect(await waitFor(() => sentIds(relay).includes('p-1'), 1_500)).toBe(true);
  } finally { client.stop(); }
}, 20_000);
