/** Connections between two runners of one process, in memory (local-peer.ts). */
import { expect, test } from 'bun:test';
import { sdpIceUfrag, answerMatchesOffer } from '../../src/browser/pacer';
import { sdpFingerprints } from '../../src/browser/peer-hello';
import {
  isLocalDescription, isLocalRunner, LOCAL_SDP_MARK, localEndpointCount, localKeyOf, localPeerConnectionFor,
  LocalDataChannel, LocalPeerConnection, registerLocalRunner,
} from './local-peer';

const tick = () => new Promise(resolve => setImmediate(resolve));
const settle = async () => { for (let i = 0; i < 4; i++) await tick(); };

/** An offer from `a`, answered by `b`, applied by `a`: the order the bridge signals in. */
async function connect(a: LocalPeerConnection, b: LocalPeerConnection) {
  await a.setLocalDescription(await a.createOffer());
  await b.setRemoteDescription(a.localDescription!);
  await b.setLocalDescription(await b.createAnswer());
  await a.setRemoteDescription(b.localDescription!);
}

/** Two connected ends, with the primary and files channels made by the offering one, as the bridge makes them. */
async function pair() {
  const a = new LocalPeerConnection(), b = new LocalPeerConnection();
  const heard: LocalDataChannel[] = [];
  b.onDataChannel.subscribe(channel => heard.push(channel));
  const primary = a.createDataChannel('primary'), files = a.createDataChannel('files');
  await connect(a, b);
  await settle();
  return { a, b, primary, files, heard };
}

test('a local description reads as an ordinary one: a ufrag, one sha-256 fingerprint (the endpoint key), the same mid', async () => {
  const a = new LocalPeerConnection(), b = new LocalPeerConnection();
  const offer = await a.createOffer();
  expect(isLocalDescription(offer.sdp)).toBe(true);
  expect(offer.sdp).toContain(`${LOCAL_SDP_MARK}\r\n`);
  expect(localKeyOf(offer.sdp)).toBe(a.key);
  expect(sdpIceUfrag(offer.sdp)).toMatch(/^[\w-]{8}$/);
  // The hello binds the fingerprints as it reads them (peer-hello.ts): one line, the key.
  expect(sdpFingerprints(offer.sdp)).toEqual([`sha-256 ${a.key}`]);
  await a.setLocalDescription(offer);
  await b.setRemoteDescription(offer);
  const answer = await b.createAnswer();
  expect(answerMatchesOffer(offer.sdp, answer.sdp)).toBe(true);
  expect(localKeyOf(answer.sdp)).toBe(b.key);
  expect(a.key).not.toBe(b.key);
  // A werift description is not a local one.
  expect(isLocalDescription('v=0\r\na=fingerprint:sha-256 AA:BB\r\n')).toBe(false);
  expect(localKeyOf(undefined)).toBeUndefined();
  a.close(); b.close();
});

test('the ends link once both descriptions are set on both, and the answering end hears of the channels, which open on both', async () => {
  const a = new LocalPeerConnection(), b = new LocalPeerConnection();
  const states: string[] = [];
  a.connectionStateChange.subscribe(state => states.push(`a:${state}`));
  b.connectionStateChange.subscribe(state => states.push(`b:${state}`));
  const heard: LocalDataChannel[] = [];
  b.onDataChannel.subscribe(channel => heard.push(channel));
  const primary = a.createDataChannel('primary');
  await a.setLocalDescription(await a.createOffer());
  expect(a.signalingState).toBe('have-local-offer');
  expect(a.iceGatheringState).toBe('complete');
  await b.setRemoteDescription(a.localDescription!);
  await b.setLocalDescription(await b.createAnswer());
  // The answering end waits for the offering one.
  expect(b.linked).toBe(false);
  expect(b.connectionState).toBe('connecting');
  await a.setRemoteDescription(b.localDescription!);
  expect([a.linked, b.linked]).toEqual([true, true]);
  expect([a.connectionState, b.connectionState, a.iceConnectionState, b.iceConnectionState]).toEqual(['connected', 'connected', 'connected', 'connected']);
  expect([a.signalingState, b.signalingState]).toEqual(['stable', 'stable']);
  expect(states).toEqual(['b:connecting', 'a:connecting', 'a:connected', 'b:connected']);
  expect(primary.readyState).toBe('connecting');
  await settle();
  expect(heard.map(c => [c.label, c.readyState])).toEqual([['primary', 'open']]);
  expect(primary.readyState).toBe('open');
  // A channel made after linking is announced the same way.
  const late = a.createDataChannel('files');
  await settle();
  expect(heard.map(c => c.label)).toEqual(['primary', 'files']);
  expect(late.readyState).toBe('open');
  a.close();
});

test('messages arrive in order on a later turn, text as text and bytes as a copy, and pacing hears when the buffer drains', async () => {
  const { primary, files, heard } = await pair();
  const [theirPrimary, theirFiles] = heard;
  const got: unknown[] = [];
  theirPrimary.onMessage.subscribe(data => got.push(data));
  const bytes = new Uint8Array([1, 2, 3]);
  primary.bufferedAmountLowThreshold = 4;
  let lows = 0;
  primary.bufferedAmountLow.subscribe(() => lows++);
  primary.send('one'); primary.send('two'); primary.send(bytes);
  // Nothing is delivered inside send: the bridge never hears its own send come back synchronously.
  expect(got).toEqual([]);
  expect(primary.bufferedAmount).toBe(3 + 3 + 3);
  bytes[0] = 9;
  await settle();
  expect(got.slice(0, 2)).toEqual(['one', 'two']);
  expect(Buffer.isBuffer(got[2])).toBe(true);
  expect([...(got[2] as Buffer)]).toEqual([1, 2, 3]);
  expect(primary.bufferedAmount).toBe(0);
  expect(lows).toBe(1);
  // Each channel delivers to its own other end only.
  const fileGot: unknown[] = [];
  theirFiles.onMessage.subscribe(data => fileGot.push(data));
  files.send('chunk');
  theirPrimary.send('back');
  await settle();
  expect(fileGot).toEqual(['chunk']);
  expect(got).toHaveLength(3);
});

test('closing one end closes the other: its channels close and the bridge sees the connection closed', async () => {
  const { a, b, primary, heard } = await pair();
  const closedOn: string[] = [];
  heard[0].stateChanged.subscribe(state => closedOn.push(`b:${state}`));
  primary.stateChanged.subscribe(state => closedOn.push(`a:${state}`));
  b.close();
  expect([a.connectionState, b.connectionState]).toEqual(['closed', 'closed']);
  expect([primary.readyState, heard[0].readyState]).toEqual(['closed', 'closed']);
  expect(closedOn.sort()).toEqual(['a:closed', 'b:closed']);
  expect(() => primary.send('late')).toThrow(/closed/);
  await expect(a.createOffer()).rejects.toThrow(/closed/);
  // A channel closed alone closes its other end only.
  const again = await pair();
  again.primary.close();
  expect([again.primary.readyState, again.heard[0].readyState, again.files.readyState]).toEqual(['closed', 'closed', 'open']);
  again.a.close();
});

test('a description rewritten on the way links nothing: an end named by an answer made for another connection fails', async () => {
  // a offers to b; the answer b made for c is handed to a instead. b's end names c, not a: a must not link to it.
  const a = new LocalPeerConnection(), b = new LocalPeerConnection(), c = new LocalPeerConnection();
  await c.setLocalDescription(await c.createOffer());
  await b.setRemoteDescription(c.localDescription!);
  await b.setLocalDescription(await b.createAnswer());
  await a.setLocalDescription(await a.createOffer());
  await a.setRemoteDescription(b.localDescription!);
  expect(a.linked).toBe(false);
  expect(a.connectionState).toBe('failed');
  // c and b still link to each other as made.
  await c.setRemoteDescription(b.localDescription!);
  expect([b.linked, c.linked]).toEqual([true, true]);
  // An end already linked takes no second one, even when named.
  const d = new LocalPeerConnection();
  await d.setLocalDescription(await d.createOffer());
  const forged = { type: 'answer' as const, sdp: c.localDescription!.sdp.replace(c.key, b.key) };
  expect(localKeyOf(forged.sdp)).toBe(b.key);
  await d.setRemoteDescription(forged);
  expect(d.connectionState).toBe('failed');
  expect(b.linked).toBe(true);
  b.close(); d.close();
});

test('an offer whose endpoint is gone fails at once; a werift description is refused; descriptions out of order are refused', async () => {
  const a = new LocalPeerConnection(), b = new LocalPeerConnection();
  await a.setLocalDescription(await a.createOffer());
  const offer = a.localDescription!;
  a.close();
  await b.setRemoteDescription(offer);
  await b.setLocalDescription(await b.createAnswer());
  expect(b.connectionState).toBe('failed');
  const c = new LocalPeerConnection();
  await expect(c.setRemoteDescription({ type: 'offer', sdp: 'v=0\r\na=ice-ufrag:abcd\r\n' })).rejects.toThrow(/not a local description/);
  await expect(c.createAnswer()).rejects.toThrow(/no offer/);
  const other = new LocalPeerConnection();
  await expect(c.setLocalDescription(await other.createOffer())).rejects.toThrow(/not this connection/);
  c.close(); other.close();
});

test('endpoints leave the process table when their connection closes or fails', async () => {
  const before = localEndpointCount();
  const { a, b } = await pair();
  expect(localEndpointCount()).toBe(before + 2);
  a.close();
  expect(localEndpointCount()).toBe(before);
  const lone = new LocalPeerConnection();
  await lone.setLocalDescription(await lone.createOffer());
  const gone = new LocalPeerConnection();
  await gone.setRemoteDescription({ type: 'answer', sdp: '' } as never).catch(() => {});
  expect(localEndpointCount()).toBe(before + 2);
  lone.close(); gone.close();
  expect(localEndpointCount()).toBe(before);
  expect(b.connectionState).toBe('closed');
});

test('a runner counts as local for its room, device and session while it runs; the offer and answer sides choose by that and by the offer', () => {
  const room = crypto.randomUUID(), device = 'd'.repeat(64), session = crypto.randomUUID();
  let running = true;
  const unregister = registerLocalRunner(room, device, session, () => running);
  expect(isLocalRunner(room, device, session)).toBe(true);
  expect(isLocalRunner(room, device, crypto.randomUUID())).toBe(false);
  expect(isLocalRunner(room, device, undefined)).toBe(false);
  expect(isLocalRunner(crypto.randomUUID(), device, session)).toBe(false);
  // Offering side: local only to a runner of this process under the listed session.
  const offered = localPeerConnectionFor({ room, device, session });
  expect(offered).toBeInstanceOf(LocalPeerConnection);
  expect(localPeerConnectionFor({ room, device, session: crypto.randomUUID() })).toBeUndefined();
  // Answering side: by the offer alone.
  expect(localPeerConnectionFor({ room, device: 'e'.repeat(64), session: 'x', remoteSdp: `v=0\r\n${LOCAL_SDP_MARK}\r\n` })).toBeInstanceOf(LocalPeerConnection);
  expect(localPeerConnectionFor({ room, device, session, remoteSdp: 'v=0\r\na=ice-ufrag:abcd\r\n' })).toBeUndefined();
  running = false;
  expect(isLocalRunner(room, device, session)).toBe(false);
  running = true;
  // A later registration of the same device (a new session) is not taken back by the earlier one's unregister.
  const next = crypto.randomUUID(), unregisterNext = registerLocalRunner(room, device, next);
  unregister();
  expect(isLocalRunner(room, device, next)).toBe(true);
  unregisterNext();
  expect(isLocalRunner(room, device, next)).toBe(false);
  offered?.close();
});

test('a listener that throws is reported and the other listeners still hear the event', async () => {
  const { primary, heard } = await pair();
  const got: unknown[] = [];
  const errors: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.join(' ')); };
  try {
    heard[0].onMessage.subscribe(() => { throw new Error('boom'); });
    heard[0].onMessage.subscribe(data => got.push(data));
    primary.send('hi');
    await settle();
  } finally { console.error = original; }
  expect(got).toEqual(['hi']);
  expect(String(errors[0])).toContain('boom');
  primary.close();
});
