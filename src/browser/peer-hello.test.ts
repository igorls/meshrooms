import { describe, expect, test } from 'bun:test';
import { DEVICE_CAPABILITY_LEVEL } from './relay-crypto';
import {
  PEER_HELLO_DOMAIN, PEER_HELLO_HELD_MAX, PeerHello, peerHelloKey, sdpFingerprints, signPeerHello, verifyPeerHello,
  type PeerHelloFailure, type PeerHelloView,
} from './peer-hello';
import type { RosterClaim } from './roster-trust';

/** A device key as browsers and bridges hold one: P-256, the id the SHA-256 of the raw public key. */
const device = async () => {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']) as CryptoKeyPair;
  const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('base64');
  const id = Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(publicKey, 'base64'))).toString('hex');
  const sign = async (value: unknown) => Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey,
    new TextEncoder().encode(JSON.stringify(value)))).toString('base64');
  return { id, publicKey, sign };
};
type Device = Awaited<ReturnType<typeof device>>;
const fp = (byte: string) => Array.from({ length: 32 }, () => byte).join(':');
const sdp = (ufrag: string, fingerprint: string) =>
  `v=0\r\na=group:BUNDLE 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=ice-ufrag:${ufrag}\r\na=fingerprint:sha-256 ${fingerprint}\r\na=mid:0\r\n`;
const room = crypto.randomUUID();
const [alice, bob, mallory] = await Promise.all([device(), device(), device()]);
const view = (self: Device, selfSession: string, peer: Device, peerSession: string, localSdp: string | undefined, remoteSdp: string | undefined): PeerHelloView =>
  ({ room, self: self.id, selfSession, peer: peer.id, peerSession, localSdp, remoteSdp });
const aliceSdp = sdp('ua', fp('AA')), bobSdp = sdp('ub', fp('BB'));

/**
 * One end of a connection: its hello, what it sent, what reached the rest of the client, and how it ended. `wire`
 * carries what it sends to the other end (in order, asynchronously, as a data channel does). The descriptions are read
 * from `options` each time, so a test can have one show later, as a stack does.
 */
function end(options: { self: Device; peer: Device; localSdp: string | undefined; remoteSdp: string | undefined; key?: string; sign?: (v: unknown) => Promise<string>; timeoutMs?: number; selfSession?: string; peerSession?: string; roster?: () => RosterClaim; claimed?: (roster: RosterClaim) => void }) {
  const sent: string[] = [], processed: string[] = [];
  const state: { bound: boolean; failed?: PeerHelloFailure } = { bound: false };
  const hello = new PeerHello({
    view: () => view(options.self, options.selfSession ?? 's-self', options.peer, options.peerSession ?? 's-peer', options.localSdp, options.remoteSdp),
    key: () => 'key' in options ? options.key : options.peer.publicKey,
    sign: options.sign ?? options.self.sign,
    bound: () => { state.bound = true; },
    failed: reason => { state.failed = reason; },
    timeoutMs: options.timeoutMs ?? 2_000,
    ...(options.roster ? { roster: options.roster } : {}),
    ...(options.claimed ? { claimed: options.claimed } : {}),
  });
  /** A packet from the other end's primary channel: the hello's until bound, then the client's. */
  const receive = (text: string) => { if (state.bound) processed.push(text); else hello.receive(text); };
  return { hello, sent, processed, state, receive };
}
type End = ReturnType<typeof end>;
/** Opens the primary channel on both ends, wiring each one's sends to the other's receive. */
function connect(a: End, b: End) {
  a.hello.start(text => { a.sent.push(text); queueMicrotask(() => b.receive(text)); });
  b.hello.start(text => { b.sent.push(text); queueMicrotask(() => a.receive(text)); });
}
const settled = async (...ends: End[]) => {
  for (let i = 0; i < 200 && ends.some(e => !e.state.bound && !e.state.failed); i++) await Bun.sleep(5);
};
const settledSent = async (e: End) => { for (let i = 0; i < 200 && !e.sent.length; i++) await Bun.sleep(5); };
const kinds = (e: End) => e.sent.map(t => JSON.parse(t).kind);
const honest = () => {
  const a = end({ self: alice, peer: bob, localSdp: aliceSdp, remoteSdp: bobSdp, selfSession: 'sa', peerSession: 'sb' });
  const b = end({ self: bob, peer: alice, localSdp: bobSdp, remoteSdp: aliceSdp, selfSession: 'sb', peerSession: 'sa' });
  return { a, b };
};

describe('peer hello: fingerprints', () => {
  test('every fingerprint line counts, normalised the same way on both ends: hash name lower case, hex upper case, sorted', () => {
    const lower = 'v=0\r\na=fingerprint:SHA-256 ab:cd\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:sha-256  aa:bb \r\n';
    expect(sdpFingerprints(lower)).toEqual(['sha-256 AA:BB', 'sha-256 AB:CD']);
    expect(sdpFingerprints('v=0\na=fingerprint:sha-256 AB:CD\na=fingerprint:sha-256 ab:cd\n')).toEqual(['sha-256 AB:CD']);
    expect(sdpFingerprints('v=0\r\na=ice-ufrag:x\r\n')).toEqual([]);
    expect(sdpFingerprints(undefined)).toEqual([]);
    // An extra fingerprint slipped in beside the real one is a different set, so it cannot pass as the real one.
    expect(sdpFingerprints(aliceSdp + `a=fingerprint:sha-256 ${fp('EE')}\r\n`)).not.toEqual(sdpFingerprints(aliceSdp));
  });
});

describe('peer hello: the handshake', () => {
  test('a matching hello from each end binds the connection, and nothing but the hello and peer-ready goes out first', async () => {
    const { a, b } = honest();
    connect(a, b);
    await settled(a, b);
    expect(a.state).toEqual({ bound: true });
    expect(b.state).toEqual({ bound: true });
    expect(kinds(a)).toEqual(['peer-hello', 'peer-ready']);
    expect(kinds(b)).toEqual(['peer-hello', 'peer-ready']);
    const body = JSON.parse(a.sent[0]!).body;
    expect(body).toEqual({
      d: PEER_HELLO_DOMAIN, room, from: alice.id, fromSession: 'sa', to: bob.id, toSession: 'sb',
      fp: { local: [`sha-256 ${fp('AA')}`], remote: [`sha-256 ${fp('BB')}`] }, ufrag: { local: 'ua', remote: 'ub' }, cap: DEVICE_CAPABILITY_LEVEL,
      roster: { v: 0, h: '', s: '' },
    });
  });

  test('each hello carries the roster its sender holds, under its signature, and the other end learns it once the hello checks out', async () => {
    const claims: Record<string, unknown> = {};
    const hash = 'c'.repeat(64);
    const mk = (self: Device, peer: Device, localSdp: string, remoteSdp: string, selfSession: string, peerSession: string, roster: { v: number; h: string; s: string }) =>
      new PeerHello({
        view: () => view(self, selfSession, peer, peerSession, localSdp, remoteSdp),
        key: () => peer.publicKey, sign: self.sign, bound: () => {}, failed: () => {}, timeoutMs: 2_000,
        roster: () => roster, claimed: claim => { claims[self.id] = claim; },
      });
    const a = mk(alice, bob, aliceSdp, bobSdp, 'sa', 'sb', { v: 3, h: hash, s: 'H'.repeat(86) + '==' });
    const b = mk(bob, alice, bobSdp, aliceSdp, 'sb', 'sa', { v: 0, h: '', s: '' });
    const sentA: string[] = [];
    a.start(text => { sentA.push(text); queueMicrotask(() => b.receive(text)); });
    b.start(text => queueMicrotask(() => a.receive(text)));
    for (let i = 0; i < 200 && Object.keys(claims).length < 2; i++) await Bun.sleep(5);
    expect(claims[bob.id]).toEqual({ v: 3, h: hash, s: 'H'.repeat(86) + '==' });
    expect(claims[alice.id]).toEqual({ v: 0, h: '', s: '' });
    // Changing the claim breaks the signature: the hello does not check out.
    const packet = JSON.parse(sentA[0]!);
    const forged = { ...packet, body: { ...packet.body, roster: { v: 4, h: hash, s: 'H'.repeat(86) + '==' } } };
    const reheaded = { ...packet, body: { ...packet.body, roster: { v: 3, h: hash, s: 'G'.repeat(86) + '==' } } };
    const bView = view(bob, 'sb', alice, 'sa', bobSdp, aliceSdp);
    expect(await verifyPeerHello(packet, bView, alice.publicKey)).toEqual({ ok: true, roster: { v: 3, h: hash, s: 'H'.repeat(86) + '==' } });
    expect(await verifyPeerHello(forged, bView, alice.publicKey)).toEqual({ ok: false, reason: 'bad-signature' });
    expect(await verifyPeerHello(reheaded, bView, alice.publicKey)).toEqual({ ok: false, reason: 'bad-signature' });
    expect(await verifyPeerHello({ ...packet, body: { ...packet.body, roster: { v: 3, h: 'nothex', s: '' } } }, bView, alice.publicKey)).toEqual({ ok: false, reason: 'malformed' });
  });

  test('packets of the other channels wait for the hello, then run in order; once bound they run at once', async () => {
    const { a, b } = honest();
    const ran: number[] = [];
    a.hello.hold(() => ran.push(1));
    a.hello.hold(() => ran.push(2));
    connect(a, b);
    expect(ran).toEqual([]);
    await settled(a, b);
    expect(ran).toEqual([1, 2]);
    a.hello.hold(() => ran.push(3));
    expect(ran).toEqual([1, 2, 3]);
  });

  test('a fingerprint swapped in the room service on either side drops the connection on both, and nothing is held over', async () => {
    // The description a device got names another certificate (Eve's) where the other device's should be; the hellos
    // themselves are passed along untouched, as a party in the middle relaying the channel would.
    for (const swapped of ['alice', 'bob', 'both'] as const) {
      const a = end({ self: alice, peer: bob, localSdp: aliceSdp, remoteSdp: swapped !== 'bob' ? sdp('ub', fp('EE')) : bobSdp, selfSession: 'sa', peerSession: 'sb' });
      const b = end({ self: bob, peer: alice, localSdp: bobSdp, remoteSdp: swapped !== 'alice' ? sdp('ua', fp('EE')) : aliceSdp, selfSession: 'sb', peerSession: 'sa' });
      const ran: string[] = [];
      a.hello.hold(() => ran.push('a')); b.hello.hold(() => ran.push('b'));
      connect(a, b);
      await settled(a, b);
      // Each end's hello names what it saw, so either swap shows at both ends.
      expect(a.state).toEqual({ bound: false, failed: 'fingerprint-mismatch' });
      expect(b.state).toEqual({ bound: false, failed: 'fingerprint-mismatch' });
      for (const e of [a, b]) expect(kinds(e)).toEqual(['peer-hello']);
      expect(a.processed).toEqual([]);
      expect(b.processed).toEqual([]);
      expect(ran).toEqual([]);
    }
  });

  test('a hello signed by another key than the one held for that device fails, and so does a held key that is not that device\'s', async () => {
    // Signed by Mallory, claiming to be Alice: the key Bob holds for Alice does not verify it.
    const a = end({ self: alice, peer: bob, localSdp: aliceSdp, remoteSdp: bobSdp, selfSession: 'sa', peerSession: 'sb', sign: mallory.sign });
    const b = end({ self: bob, peer: alice, localSdp: bobSdp, remoteSdp: aliceSdp, selfSession: 'sb', peerSession: 'sa' });
    connect(a, b);
    await settled(b);
    expect(b.state.failed).toBe('bad-signature');
    expect(b.processed).toEqual([]);
    // The room service lists Mallory's key under Alice's id: the key does not hash to that id, so it is refused.
    const c = end({ self: alice, peer: bob, localSdp: aliceSdp, remoteSdp: bobSdp, selfSession: 'sa', peerSession: 'sb', sign: mallory.sign });
    const d = end({ self: bob, peer: alice, localSdp: bobSdp, remoteSdp: aliceSdp, selfSession: 'sb', peerSession: 'sa', key: mallory.publicKey });
    connect(c, d);
    await settled(d);
    expect(d.state.failed).toBe('key-not-device');
    // No key at all for the device (say, revoked in the roster).
    const e = end({ self: bob, peer: alice, localSdp: bobSdp, remoteSdp: aliceSdp, selfSession: 'sb', peerSession: 'sa', key: undefined });
    const f = end({ self: alice, peer: bob, localSdp: aliceSdp, remoteSdp: bobSdp, selfSession: 'sa', peerSession: 'sb' });
    connect(f, e);
    await settled(e);
    expect(e.state.failed).toBe('no-key');
  });

  test('a hello replayed from another connection fails: other fingerprints, other ufrags, or other sessions', async () => {
    const old = await signPeerHello(view(alice, 'sa', bob, 'sb', aliceSdp, bobSdp), alice.sign);
    const bobView = (local: string, remote: string, selfSession = 'sb', peerSession = 'sa') => view(bob, selfSession, alice, peerSession, local, remote);
    expect(await verifyPeerHello(old, bobView(bobSdp, aliceSdp), alice.publicKey)).toEqual({ ok: true, roster: { v: 0, h: '', s: '' } });
    // A new connection has new certificates...
    expect(await verifyPeerHello(old, bobView(sdp('ub2', fp('B2')), sdp('ua2', fp('A2'))), alice.publicKey)).toEqual({ ok: false, reason: 'fingerprint-mismatch' });
    // ...and even a stack that kept its certificate has new ICE credentials...
    expect(await verifyPeerHello(old, bobView(sdp('ub2', fp('BB')), sdp('ua2', fp('AA'))), alice.publicKey)).toEqual({ ok: false, reason: 'ufrag-mismatch' });
    // ...and each reload of either device is a new session.
    expect(await verifyPeerHello(old, bobView(bobSdp, aliceSdp, 'sb', 'sa2'), alice.publicKey)).toEqual({ ok: false, reason: 'wrong-device' });
    // A hello meant for another device or room is not one for this connection either.
    expect(await verifyPeerHello(old, { ...bobView(bobSdp, aliceSdp), room: crypto.randomUUID() }, alice.publicKey)).toEqual({ ok: false, reason: 'wrong-device' });
    // Fields edited after signing (here the fingerprints, made to match) no longer verify.
    const edited = { ...old!, body: { ...old!.body, fp: { local: [`sha-256 ${fp('A2')}`], remote: [`sha-256 ${fp('B2')}`] } } };
    expect(await verifyPeerHello(edited, bobView(sdp('ub', fp('B2')), sdp('ua', fp('A2'))), alice.publicKey)).toEqual({ ok: false, reason: 'bad-signature' });
  });

  test('no hello within the timeout drops the connection', async () => {
    const a = end({ self: alice, peer: bob, localSdp: aliceSdp, remoteSdp: bobSdp, timeoutMs: 30 });
    a.hello.start(text => a.sent.push(text));
    await Bun.sleep(80);
    expect(a.state).toEqual({ bound: false, failed: 'timeout' });
    expect(kinds(a)).toEqual(['peer-hello']);
    // A hello that checks out but is never answered with peer-ready times out too.
    const { b } = honest();
    const slow = end({ self: alice, peer: bob, localSdp: aliceSdp, remoteSdp: bobSdp, selfSession: 'sa', peerSession: 'sb', timeoutMs: 60 });
    b.hello.start(text => { b.sent.push(text); queueMicrotask(() => slow.receive(text)); });
    slow.hello.start(text => slow.sent.push(text)); // Its hello and peer-ready never reach Bob.
    await Bun.sleep(150);
    expect(slow.state).toEqual({ bound: false, failed: 'timeout' });
    expect(kinds(slow)).toEqual(['peer-hello', 'peer-ready']);
  });

  test('anything but the hello first, or before peer-ready, drops the connection and is never processed', async () => {
    const message = JSON.stringify({ body: { kind: 'message', text: 'hi' }, signature: 'x' });
    // Before the hello.
    const a = end({ self: alice, peer: bob, localSdp: aliceSdp, remoteSdp: bobSdp });
    a.hello.start(text => a.sent.push(text));
    a.receive(message);
    expect(a.state.failed).toBe('out-of-order');
    expect(a.processed).toEqual([]);
    // After a good hello, but before peer-ready.
    const { a: b } = honest();
    b.hello.start(text => b.sent.push(text));
    await settledSent(b);
    const hello = await signPeerHello(view(bob, 'sb', alice, 'sa', bobSdp, aliceSdp), bob.sign);
    b.receive(JSON.stringify(hello));
    b.receive(message);
    await Bun.sleep(20);
    expect(b.state.failed).toBe('out-of-order');
    expect(b.processed).toEqual([]);
    expect(kinds(b)).toEqual(['peer-hello']);
    // peer-ready before any hello.
    const d = end({ self: alice, peer: bob, localSdp: aliceSdp, remoteSdp: bobSdp });
    d.hello.start(() => {});
    d.receive(JSON.stringify({ kind: 'peer-ready' }));
    expect(d.state.failed).toBe('out-of-order');
  });

  test('the other channels may hold only so much before the hello', () => {
    const a = end({ self: alice, peer: bob, localSdp: aliceSdp, remoteSdp: bobSdp });
    for (let i = 0; i <= PEER_HELLO_HELD_MAX; i++) a.hello.hold(() => {});
    expect(a.state.failed).toBe('too-many-held');
  });

  test('a description without a fingerprint never binds', async () => {
    const a = end({ self: alice, peer: bob, localSdp: 'v=0\r\na=ice-ufrag:ua\r\n', remoteSdp: bobSdp, timeoutMs: 60 });
    a.hello.start(text => a.sent.push(text));
    await settled(a);
    expect(a.state.failed).toBe('no-fingerprint');
    expect(a.sent).toEqual([]);
  });
});

/**
 * The primary channel can open before the stack shows the description that completed the connection: a browser that
 * made the offer, under load, has the channel open while its `remoteDescription` is still unset. The hello waits for
 * both descriptions, inside its deadline, and is no easier to pass for it.
 */
describe('peer hello: a channel that opens before a description shows', () => {
  /** Alice made the offer; Bob's answer shows on her end only when the test sets `late.remoteSdp`. */
  const lateOfferer = (timeoutMs?: number) => {
    const late = { self: alice, peer: bob, localSdp: aliceSdp, remoteSdp: undefined as string | undefined, selfSession: 'sa', peerSession: 'sb', timeoutMs };
    const a = end(late);
    const b = end({ self: bob, peer: alice, localSdp: bobSdp, remoteSdp: aliceSdp, selfSession: 'sb', peerSession: 'sa', timeoutMs });
    return { late, a, b };
  };

  test('the answer shows after the channel opened and before the peer\'s hello came: the hello goes out then, and binds', async () => {
    const { late, a, b } = lateOfferer();
    // Bob's channel opens later, so that his hello reaches Alice after her description showed.
    let bobOpen = false;
    a.hello.start(text => { a.sent.push(text); if (bobOpen) queueMicrotask(() => b.receive(text)); });
    await Bun.sleep(60);
    // Nothing is signed over half a connection, and nothing failed.
    expect(a.sent).toEqual([]);
    expect(a.state).toEqual({ bound: false });
    late.remoteSdp = bobSdp;
    await settledSent(a);
    expect(kinds(a)).toEqual(['peer-hello']);
    expect(JSON.parse(a.sent[0]!).body.fp).toEqual({ local: [`sha-256 ${fp('AA')}`], remote: [`sha-256 ${fp('BB')}`] });
    bobOpen = true;
    b.hello.start(text => { b.sent.push(text); queueMicrotask(() => a.receive(text)); });
    b.receive(a.sent[0]!);
    await settled(a, b);
    expect(a.state).toEqual({ bound: true });
    expect(b.state).toEqual({ bound: true });
    expect(kinds(a)).toEqual(['peer-hello', 'peer-ready']);
  });

  test('the peer\'s hello comes before the answer shows: it is checked once it does, against both descriptions, and binds', async () => {
    const { late, a, b } = lateOfferer();
    const ran: number[] = [];
    a.hello.hold(() => ran.push(1));
    connect(a, b);
    await Bun.sleep(60);
    // Bob's hello is in, unchecked: Alice sent nothing, ran nothing, and Bob is not bound either.
    expect(kinds(b)).toEqual(['peer-hello']);
    expect(a.sent).toEqual([]);
    expect(ran).toEqual([]);
    expect(a.state).toEqual({ bound: false });
    expect(b.state).toEqual({ bound: false });
    late.remoteSdp = bobSdp;
    a.hello.described();
    await settled(a, b);
    expect(a.state).toEqual({ bound: true });
    expect(b.state).toEqual({ bound: true });
    expect(kinds(a)).toEqual(['peer-hello', 'peer-ready']);
    expect(kinds(b)).toEqual(['peer-hello', 'peer-ready']);
    expect(ran).toEqual([1]);
  });

  test('a roster adopted while the hello waits for the answer is the one the hello names, not the one held when the channel opened', async () => {
    const before: RosterClaim = { v: 3, h: 'c'.repeat(64), s: 'H'.repeat(86) + '==' };
    const adopted: RosterClaim = { v: 4, h: 'd'.repeat(64), s: 'I'.repeat(86) + '==' };
    let held = before;
    const claims: RosterClaim[] = [];
    const late = { self: alice, peer: bob, localSdp: aliceSdp, remoteSdp: undefined as string | undefined, selfSession: 'sa', peerSession: 'sb', roster: () => held };
    const a = end(late);
    const b = end({ self: bob, peer: alice, localSdp: bobSdp, remoteSdp: aliceSdp, selfSession: 'sb', peerSession: 'sa', claimed: claim => claims.push(claim) });
    connect(a, b);
    await Bun.sleep(30);
    expect(a.sent).toEqual([]);
    // The device adopts a newer roster while its hello still waits for Bob's answer to show.
    held = adopted;
    late.remoteSdp = bobSdp;
    a.hello.described();
    await settled(a, b);
    expect(a.state).toEqual({ bound: true });
    expect(b.state).toEqual({ bound: true });
    expect(JSON.parse(a.sent[0]!).body.roster).toEqual(adopted);
    expect(claims).toEqual([adopted]);
  });

  test('it goes on without being told that the description showed', async () => {
    const { late, a, b } = lateOfferer();
    connect(a, b);
    await Bun.sleep(30);
    late.remoteSdp = bobSdp;
    await settled(a, b);
    expect(a.state).toEqual({ bound: true });
    expect(b.state).toEqual({ bound: true });
  });

  test('the answer that shows names another certificate than the peer\'s: the wait does not let it pass', async () => {
    const { late, a, b } = lateOfferer();
    const ran: string[] = [];
    a.hello.hold(() => ran.push('a'));
    connect(a, b);
    await Bun.sleep(30);
    late.remoteSdp = sdp('ub', fp('EE'));
    a.hello.described();
    await settled(a);
    expect(a.state).toEqual({ bound: false, failed: 'fingerprint-mismatch' });
    // Alice signs her hello and checks Bob's at the same moment: whether hers went out before she failed is a race
    // (under load her check can finish first). If it went out, Bob refuses it for the same reason; if not, Bob never
    // binds and his own deadline drops the connection. Either way nothing passes.
    if (a.sent.length) {
      await settled(b);
      expect(b.state).toEqual({ bound: false, failed: 'fingerprint-mismatch' });
      expect(kinds(a)).toEqual(['peer-hello']);
    } else {
      expect(b.state.bound).toBe(false);
    }
    expect(a.processed).toEqual([]);
    expect(b.processed).toEqual([]);
    expect(ran).toEqual([]);
  });

  test('a hello under another key is refused after the wait as before it', async () => {
    const late = { self: bob, peer: alice, localSdp: bobSdp, remoteSdp: undefined as string | undefined, selfSession: 'sb', peerSession: 'sa' };
    const b = end(late);
    const a = end({ self: alice, peer: bob, localSdp: aliceSdp, remoteSdp: bobSdp, selfSession: 'sa', peerSession: 'sb', sign: mallory.sign });
    connect(a, b);
    await Bun.sleep(30);
    expect(b.state).toEqual({ bound: false });
    late.remoteSdp = aliceSdp;
    await settled(b);
    expect(b.state).toEqual({ bound: false, failed: 'bad-signature' });
    expect(kinds(b)).toEqual(['peer-hello']);
    expect(b.processed).toEqual([]);
  });

  test('a description that never shows drops the connection at the deadline, with nothing sent, checked or run', async () => {
    const { a, b } = lateOfferer(80);
    const ran: number[] = [];
    a.hello.hold(() => ran.push(1));
    connect(a, b);
    await settled(a, b);
    expect(a.state).toEqual({ bound: false, failed: 'no-fingerprint' });
    expect(a.sent).toEqual([]);
    expect(ran).toEqual([]);
    // Bob, who sent his hello and heard nothing, gives up at his own deadline.
    expect(b.state).toEqual({ bound: false, failed: 'timeout' });
    // Showing the description afterwards changes nothing: the handshake is over.
    a.hello.described();
    await Bun.sleep(40);
    expect(a.sent).toEqual([]);
    expect(a.state.bound).toBe(false);
  });

  test('the deadline runs from the channel\'s opening, not from when the description showed; no hello by then still drops it', async () => {
    const { late, a } = lateOfferer(200);
    a.hello.start(text => a.sent.push(text)); // Bob never sends a hello.
    await Bun.sleep(120);
    late.remoteSdp = bobSdp;
    await settledSent(a);
    expect(kinds(a)).toEqual(['peer-hello']);
    expect(a.state).toEqual({ bound: false });
    // 200 ms after the channel opened, which is under 200 ms after the description showed.
    await Bun.sleep(140);
    expect(a.state).toEqual({ bound: false, failed: 'timeout' });
  });

  test('a connection closed while it waits stops waiting, and reports nothing', async () => {
    const { late, a } = lateOfferer();
    a.hello.start(text => a.sent.push(text));
    await Bun.sleep(30);
    a.hello.close();
    late.remoteSdp = bobSdp;
    a.hello.described();
    await Bun.sleep(60);
    expect(a.sent).toEqual([]);
    expect(a.state).toEqual({ bound: false });
  });
});

describe('peer hello: which key', () => {
  const roster = (devices: { id: string; sign: string }[], removed: { id: string; revoked?: true }[] = []) =>
    ({ body: { devices, removed } }) as never;
  test('with a verified roster only its entries count, never the device list; without one, the listed key', () => {
    const listed = [{ id: alice.id, publicKey: mallory.publicKey }, { id: bob.id, publicKey: bob.publicKey }];
    expect(peerHelloKey(alice.id, roster([{ id: alice.id, sign: alice.publicKey }]), listed)).toBe(alice.publicKey);
    expect(peerHelloKey(bob.id, roster([], [{ id: bob.id, revoked: true }]), listed)).toBeUndefined();
    // A device the roster does not list (a ghost the service added, or one waiting for the host) gets no key.
    expect(peerHelloKey(bob.id, roster([], [{ id: bob.id }]), listed)).toBeUndefined();
    expect(peerHelloKey(bob.id, roster([{ id: alice.id, sign: alice.publicKey }]), listed)).toBeUndefined();
    expect(peerHelloKey(bob.id, undefined, listed)).toBe(bob.publicKey);
    expect(peerHelloKey(mallory.id, undefined, listed)).toBeUndefined();
  });
  test('once anchored the trusted devices decide: a certified device\'s key, nothing for the rest, even with no roster yet', () => {
    const listed = [{ id: bob.id, publicKey: bob.publicKey }];
    const trusted = (anchored: boolean, entries: { id: string; sign: string }[]) => ({ anchored, get: (id: unknown) => entries.find(e => e.id === id) });
    expect(peerHelloKey(bob.id, roster([]), listed, trusted(true, [{ id: bob.id, sign: bob.publicKey }]))).toBe(bob.publicKey);
    expect(peerHelloKey(bob.id, roster([]), listed, trusted(true, []))).toBeUndefined();
    // A host pin and no roster yet: the device list does not count.
    expect(peerHelloKey(bob.id, undefined, listed, trusted(true, []))).toBeUndefined();
    expect(peerHelloKey(bob.id, undefined, listed, trusted(false, []))).toBe(bob.publicKey);
  });
});
