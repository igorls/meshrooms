import { describe, expect, test } from 'bun:test';
import {
  RELAY_MAX_FRAME_BYTES,
  decryptRelayEnvelope,
  encryptRelayEnvelope,
  exportRawPublicKey,
  generateEncKeyPair,
  hashRosterBody,
  signEncBinding,
  signRoster,
  type RosterBody,
  type RosterEntry,
  type RosterTransfer,
  type SignedRoster,
} from './relay-crypto';
import { splitRelayRecipients } from './relay-split';
import { signDeviceCapability, verifyRoster } from './roster-crypto';
import {
  activeRosterTransfers,
  catchUpToRoster,
  extractRosterTransfers,
  proveClaim,
  recentRosterTransfers,
} from './roster-check';
import {
  MAX_CLAIM_TRANSFERS,
  ROSTER_MAX_AHEAD_MS,
  ROSTER_STALE_MS,
  isRosterClaim,
  type RosterClaim,
} from './roster-trust';
import {
  PEER_ROSTER_CHAIN_RATE_MAX,
  PEER_ROSTER_CHAIN_RATE_WINDOW_MS,
  PeerRosterChainClient,
  PeerRosterChainLimiter,
  buildPeerRosterChain,
  isRosterChainSteps,
  isRosterChainWant,
} from './roster-peer-chain';
import {
  catchUpToClaim,
  handlePeerRosterChainSteps,
  handlePeerRosterChainWant,
  noteClaim,
  settleClaims,
} from './roster-gossip';
import { signPeerHello, verifyPeerHello, type PeerHelloView } from './peer-hello';
import { base64, deviceId, encode } from './protocol';

type TestDev = {
  id: string;
  memberId: string;
  signKey: string;
  signPrivate: CryptoKey;
  encKey: string;
  encPrivate: CryptoKey;
  entry: RosterEntry;
  signFn: (value: unknown) => Promise<string>;
};

async function makeDevice(room: string, memberId: string, now: number): Promise<TestDev> {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const signKey = base64(await crypto.subtle.exportKey('raw', keys.publicKey));
  const devId = await deviceId(signKey);
  const encPair = await generateEncKeyPair(true);
  const encKey = await exportRawPublicKey(encPair.publicKey);
  const signFn = async (value: unknown) =>
    base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, encode(value)));
  const encSig = await signEncBinding(signFn, { room, deviceId: devId, enc: encKey, encVersion: 1 });
  const cap = await signDeviceCapability(signFn, { room, deviceId: devId, enc: encKey, encVersion: 1, at: now });
  const entry: RosterEntry = {
    id: devId,
    sign: signKey,
    enc: encKey,
    encVersion: 1,
    encSig,
    memberId,
    role: 'human',
    cap,
  };
  return { id: devId, memberId, signKey, signPrivate: keys.privateKey, encKey, encPrivate: encPair.privateKey, entry, signFn };
}

async function makeRoster(
  room: string,
  version: number,
  host: TestDev,
  signer: TestDev,
  devices: TestDev[],
  at: number,
  previous?: SignedRoster,
  options?: { transfer?: boolean; removed?: RosterBody['removed'] },
): Promise<SignedRoster> {
  const body: RosterBody = {
    v: 1,
    room,
    version,
    prev: previous ? await hashRosterBody(previous.body) : '',
    at,
    host: host.id,
    devices: devices.map(d => d.entry),
    removed: options?.removed ?? [],
  };
  return signRoster(body, signer.signFn, options?.transfer ? { transfer: true } : undefined);
}

async function claimOf(roster: SignedRoster, history: SignedRoster[], now: number): Promise<RosterClaim> {
  const t = await recentRosterTransfers(roster, history, now);
  return {
    v: roster.body.version,
    h: await hashRosterBody(roster.body),
    s: roster.head ?? '',
    ...(t ? { t } : {}),
  };
}

describe('issue #412: transfer statements in roster claims', () => {
  const room = 'room-transfer-412';
  const T0 = 1_750_000_000_000;

  test('signRoster({ transfer: true }) signs tv=1 + transfer statement and verifyRoster validates strictly', async () => {
    const a = await makeDevice(room, 'alice', T0);
    const b = await makeDevice(room, 'bob', T0);

    const v1 = await makeRoster(room, 1, a, a, [a, b], T0);
    expect(v1.body.tv).toBeUndefined();
    expect(v1.transfer).toBeUndefined();
    expect((await verifyRoster(v1, { roomId: room })).ok).toBe(true);

    // Valid transfer v1 (host A) -> v2 (host B), signed by A with transfer statement.
    const v2 = await makeRoster(room, 2, b, a, [a, b], T0 + 1000, v1, { transfer: true });
    expect(v2.body.tv).toBe(1);
    expect(typeof v2.transfer).toBe('string');
    expect(v2.transfer!.length).toBe(88);
    expect((await verifyRoster(v2, { roomId: room, previous: v1 })).ok).toBe(true);

    // Stripping `transfer` while `tv === 1` is rejected.
    const stripped = { body: v2.body, signature: v2.signature, head: v2.head };
    expect((await verifyRoster(stripped, { roomId: room, previous: v1 })).ok).toBe(false);

    // Tampering `transfer` signature is rejected.
    const tampered = { ...v2, transfer: 'A'.repeat(88) };
    expect((await verifyRoster(tampered, { roomId: room, previous: v1 })).ok).toBe(false);

    // Attaching `transfer` to a non-transfer roster is rejected.
    const nonTransferWithFlag = await makeRoster(room, 2, a, a, [a, b], T0 + 1000, v1, { transfer: true });
    expect((await verifyRoster(nonTransferWithFlag, { roomId: room, previous: v1 })).ok).toBe(false);
  });

  test('proveClaim follows single, double, and round-trip transfers and blocks former-host forgery', async () => {
    const a = await makeDevice(room, 'alice', T0);
    const b = await makeDevice(room, 'bob', T0);
    const c = await makeDevice(room, 'carol', T0);
    const d = await makeDevice(room, 'dave', T0);

    const v1 = await makeRoster(room, 1, a, a, [a, b, c, d], T0);
    const v2 = await makeRoster(room, 2, b, a, [a, b, c, d], T0 + 1000, v1, { transfer: true }); // A -> B
    const v3 = await makeRoster(room, 3, b, b, [a, b, c], T0 + 2000, v2, {
      removed: [{ id: d.id, at: T0 + 2000, revoked: true, memberId: 'dave', person: true }],
    }); // B removes D

    const claimV3 = await claimOf(v3, [v1, v2, v3], T0 + 3000);
    expect(claimV3.t?.length).toBe(1);
    expect(claimV3.t![0]!.v).toBe(2);

    // Device anchored at v1 (host A) proves v3 (signed by B) via transfer statement T2.
    expect(await proveClaim(room, v1, claimV3, new Map())).toBe(true);
    // Without transfer statements, v1 cannot prove v3.
    expect(await proveClaim(room, v1, { v: claimV3.v, h: claimV3.h, s: claimV3.s }, new Map())).toBe(false);

    // Double transfer: B -> C at v4, C signs v5.
    const v4 = await makeRoster(room, 4, c, b, [a, b, c], T0 + 4000, v3, { transfer: true }); // B -> C
    const v5 = await makeRoster(room, 5, c, c, [a, b, c], T0 + 5000, v4);
    const claimV4 = await claimOf(v4, [v1, v2, v3, v4], T0 + 5000);
    const claimV5 = await claimOf(v5, [v1, v2, v3, v4, v5], T0 + 6000);
    expect(claimV5.t?.length).toBe(2);

    // Claim for v4 itself (signed by B!) proves from v1 (host A) using T2 only (T4.v === claim.v is not applied).
    expect(await proveClaim(room, v1, claimV4, new Map())).toBe(true);
    // Claim for v5 (signed by C) proves from v1 (A) across [T2, T4], and from v2 (B) across [T4].
    expect(await proveClaim(room, v1, claimV5, new Map())).toBe(true);
    expect(await proveClaim(room, v2, claimV5, new Map())).toBe(true);

    // Round-trip transfer (issue #412 comment): A -> B (v2), B -> A (v3_rt), A signs v4_rt.
    const v3rt = await makeRoster(room, 3, a, b, [a, b, c, d], T0 + 3000, v2, { transfer: true }); // B -> A
    const v4rt = await makeRoster(room, 4, a, a, [a, b, c], T0 + 4000, v3rt, {
      removed: [{ id: d.id, at: T0 + 4000, revoked: true, memberId: 'dave', person: true }],
    });
    const claimRt = await claimOf(v4rt, [v1, v2, v3rt, v4rt], T0 + 5000);
    expect(await proveClaim(room, v1, claimRt, new Map())).toBe(true);
    // After adopting intermediate v2 (host B), the SAME claim still proves via T3 (B -> A)!
    expect(await proveClaim(room, v2, claimRt, new Map())).toBe(true);

    // Security: former host A CANNOT mint a claim holding a device at v2 (host B) past the transfer.
    const forgedV3ByOldHost = await makeRoster(room, 3, a, a, [a, b, c, d], T0 + 3000, v2);
    const forgedClaimNoT: RosterClaim = { v: 3, h: await hashRosterBody(forgedV3ByOldHost.body), s: forgedV3ByOldHost.head! };
    const forgedClaimWithT2: RosterClaim = { ...forgedClaimNoT, t: claimV3.t };
    expect(await proveClaim(room, v2, forgedClaimNoT, new Map())).toBe(false);
    expect(await proveClaim(room, v2, forgedClaimWithT2, new Map())).toBe(false);

    // Tampered transfer statement fails.
    const badTransfer: RosterTransfer = { ...claimV3.t![0]!, h: 'f'.repeat(64) };
    expect(await proveClaim(room, v1, { ...claimV3, t: [badTransfer] }, new Map())).toBe(false);
  });

  test('staleness window omits transfer statements past ROSTER_STALE_MS and adds zero bytes without transfers', async () => {
    const a = await makeDevice(room, 'alice', T0);
    const b = await makeDevice(room, 'bob', T0);
    const v1 = await makeRoster(room, 1, a, a, [a, b], T0);
    const v2 = await makeRoster(room, 2, b, a, [a, b], T0 + 1000, v1, { transfer: true });
    const v3 = await makeRoster(room, 3, b, b, [a, b], T0 + 2000, v2);

    // No transfer in history -> undefined.
    expect(await recentRosterTransfers(v1, [v1], T0 + 1000)).toBeUndefined();

    // Within window -> included.
    const extracted = await extractRosterTransfers(v3, [v1, v2, v3]);
    expect(activeRosterTransfers(extracted, T0 + 1000 + ROSTER_STALE_MS)).toHaveLength(1);
    // Past window -> omitted.
    expect(activeRosterTransfers(extracted, T0 + 1000 + ROSTER_STALE_MS + 1)).toBeUndefined();

    // Relay envelope without transfers has no `rt` field; with transfers it round-trips and verifies.
    const envPlain = await encryptRelayEnvelope({ kind: 'ping' }, {
      room, from: b.id, id: 'env-1', seq: 1, rosterVersion: 1,
      rosterHash: await hashRosterBody(v1.body), rosterHead: v1.head,
      lane: 'primary', recipients: [a.entry], sign: b.signFn,
    });
    expect('rt' in envPlain).toBe(false);

    const rt = activeRosterTransfers(extracted, T0 + 5000)!;
    const envWithRt = await encryptRelayEnvelope({ kind: 'ping' }, {
      room, from: b.id, id: 'env-2', seq: 2, rosterVersion: 3,
      rosterHash: await hashRosterBody(v3.body), rosterHead: v3.head, rosterTransfers: rt,
      lane: 'primary', recipients: [a.entry], sign: b.signFn,
    });
    expect(envWithRt.rt).toEqual(rt);
    const dec = await decryptRelayEnvelope(envWithRt, {
      room, selfDeviceId: a.id, selfEncPrivateKey: a.encPrivate, selfEncVersion: 1, senderSignKey: b.signKey,
    });
    expect(dec.packet).toEqual({ kind: 'ping' });

    // Tampering `rt` breaks envelope signature verification.
    const badEnv = { ...envWithRt, rt: [{ ...rt[0]!, h: '0'.repeat(64) }] };
    await expect(decryptRelayEnvelope(badEnv, {
      room, selfDeviceId: a.id, selfEncPrivateKey: a.encPrivate, selfEncVersion: 1, senderSignKey: b.signKey,
    })).rejects.toThrow();

    // PeerHello round-trips `roster.t` and omits it when absent.
    const sdpA = 'v=0\r\na=ice-ufrag:aaaa\r\na=fingerprint:sha-256 AA:BB\r\n';
    const sdpB = 'v=0\r\na=ice-ufrag:bbbb\r\na=fingerprint:sha-256 CC:DD\r\n';
    const claimWithT = await claimOf(v3, [v1, v2, v3], T0 + 5000);
    const viewSend: PeerHelloView = { room, self: b.id, selfSession: 'sb', peer: a.id, peerSession: 'sa', localSdp: sdpB, remoteSdp: sdpA, roster: claimWithT };
    const viewRecv: PeerHelloView = { room, self: a.id, selfSession: 'sa', peer: b.id, peerSession: 'sb', localSdp: sdpA, remoteSdp: sdpB };
    const hello = await signPeerHello(viewSend, b.signFn);
    expect(hello).toBeDefined();
    const checked = await verifyPeerHello(hello, viewRecv, b.signKey);
    expect(checked.ok).toBe(true);
    if (checked.ok) expect(checked.roster.t).toEqual(rt);

    // Tampering `roster.t` in hello fails signature check.
    const badHello = { ...hello!, body: { ...hello!.body, roster: { ...hello!.body.roster, t: [{ ...rt[0]!, h: '1'.repeat(64) }] } } };
    expect((await verifyPeerHello(badHello, viewRecv, b.signKey)).ok).toBe(false);
  });

  test('splitRelayRecipients accounts for rt bytes and encryptRelayEnvelope stays within 32 KB', async () => {
    const a = await makeDevice(room, 'alice', T0);
    const b = await makeDevice(room, 'bob', T0);
    const v1 = await makeRoster(room, 1, a, a, [a, b], T0);
    const v2 = await makeRoster(room, 2, b, a, [a, b], T0 + 1000, v1, { transfer: true });
    const v3 = await makeRoster(room, 3, b, b, [a, b], T0 + 2000, v2);
    const rt = (await recentRosterTransfers(v3, [v1, v2, v3], T0 + 5000))!;
    const v3Hash = await hashRosterBody(v3.body);

    // 25 recipients with max-bucket plaintext: splitting keeps every slice under RELAY_MAX_FRAME_BYTES.
    const extras: RosterEntry[] = [];
    for (let i = 0; i < 25; i++) extras.push((await makeDevice(room, `m${i}`, T0)).entry);
    const bigPayload = { kind: 'message', text: 'x'.repeat(18_000) };
    const slices = splitRelayRecipients(bigPayload, {
      room, from: b.id, id: 'big-1', seq: 1, rosterVersion: 3, rosterHash: v3Hash, rosterHead: v3.head, rosterTransfers: rt,
      lane: 'primary', recipients: extras,
    });
    expect(slices.length).toBeGreaterThan(1);
    for (const slice of slices) {
      const env = await encryptRelayEnvelope(bigPayload, {
        room, from: b.id, id: 'big-1', seq: 1, rosterVersion: 3, rosterHash: v3Hash, rosterHead: v3.head, rosterTransfers: rt,
        lane: 'primary', recipients: slice, sign: b.signFn,
      });
      expect(new TextEncoder().encode(JSON.stringify(env)).byteLength).toBeLessThanOrEqual(RELAY_MAX_FRAME_BYTES);
    }

    // isRosterClaim enforces MAX_CLAIM_TRANSFERS and strictly increasing versions <= v.
    const tooMany = Array.from({ length: MAX_CLAIM_TRANSFERS + 1 }, (_, i) => ({ ...rt[0]!, v: i + 2 }));
    expect(isRosterClaim({ v: 20, h: v3Hash, s: v3.head!, t: tooMany })).toBe(false);
    expect(isRosterClaim({ v: 2, h: v3Hash, s: v3.head!, t: [{ ...rt[0]!, v: 3 }] })).toBe(false);
  });
});

describe('issue #423: peer-channel roster chain fetch', () => {
  const room = 'room-peer-chain-423';
  const T0 = 1_750_000_000_000;

  test('buildPeerRosterChain compacts refreshes, respects bounds, and stops on gaps', async () => {
    const a = await makeDevice(room, 'alice', T0);
    const b = await makeDevice(room, 'bob', T0);
    const v1 = await makeRoster(room, 1, a, a, [a, b], T0);
    const v2 = await makeRoster(room, 2, a, a, [a, b], T0 + 1000, v1); // pure refresh
    const v3 = await makeRoster(room, 3, b, a, [a, b], T0 + 2000, v2, { transfer: true }); // handoff (whole)
    const v4 = await makeRoster(room, 4, b, b, [a, b], T0 + 3000, v3); // pure refresh of v3? No, v3 has tv=1 so v4 is whole
    const v5 = await makeRoster(room, 5, b, b, [a, b], T0 + 4000, v4); // pure refresh of v4

    const full = await buildPeerRosterChain([v1, v2, v3, v4, v5], room, 1);
    expect(full.complete).toBe(true);
    expect(full.steps).toHaveLength(4);
    expect('refresh' in full.steps[0]!).toBe(true); // v2 compacted
    expect('roster' in full.steps[1]!).toBe(true);  // v3 handoff whole
    expect('roster' in full.steps[2]!).toBe(true);  // v4 after tv=1 whole
    expect('refresh' in full.steps[3]!).toBe(true); // v5 compacted

    // Verify catchUpToRoster accepts the compacted peer chain identically to the room service's copy.
    const caught = await catchUpToRoster({
      roomId: room,
      anchor: v1,
      anchorHost: a.id,
      target: { v: 5, h: await hashRosterBody(v5.body) },
      now: T0 + 5000,
      fetch: async since => buildPeerRosterChain([v1, v2, v3, v4, v5], room, since, { maxSteps: 2 }),
    });
    expect(caught.reached?.body.version).toBe(5);
    expect(caught.host).toBe(b.id);
    expect(caught.handoffs?.map(r => r.body.version)).toEqual([2, 3]);

    // Missing `since + 1` (gap) returns empty steps.
    const gap = await buildPeerRosterChain([v1, v3, v4], room, 1);
    expect(gap.steps).toEqual([]);
    expect(gap.complete).toBe(true);
  });

  test('PeerRosterChainLimiter enforces per-peer rate window and PeerRosterChainClient matches/times out', async () => {
    let clock = T0;
    const limiter = new PeerRosterChainLimiter(() => clock);
    for (let i = 0; i < PEER_ROSTER_CHAIN_RATE_MAX; i++) expect(limiter.take('peer-1')).toBe(true);
    expect(limiter.take('peer-1')).toBe(false);
    expect(limiter.take('peer-2')).toBe(true);
    clock += PEER_ROSTER_CHAIN_RATE_WINDOW_MS + 1;
    expect(limiter.take('peer-1')).toBe(true);

    const client = new PeerRosterChainClient(room);
    let sent = '';
    const pending = client.request('peer-1', 1, text => { sent = text; }, 500);
    expect(client.hasPending('peer-1')).toBe(true);
    const req = JSON.parse(sent);
    expect(isRosterChainWant(req, room)).toBe(true);
    // Wrong peer or wrong since is ignored.
    expect(client.receive('peer-2', { kind: 'roster-chain-steps', roomId: room, id: req.id, since: 1, steps: [], complete: true })).toBe(false);
    expect(client.receive('peer-1', { kind: 'roster-chain-steps', roomId: room, id: req.id, since: 2, steps: [], complete: true })).toBe(false);
    const answerPacket = { kind: 'roster-chain-steps', roomId: room, id: req.id, since: 1, steps: [], complete: true };
    expect(isRosterChainSteps(answerPacket, room)).toBe(true);
    expect(client.receive('peer-1', answerPacket)).toBe(true);
    expect(await pending).toEqual({ steps: [], complete: true });
    expect(client.hasPending('peer-1')).toBe(false);

    // Timeout rejects cleanly.
    await expect(client.request('peer-1', 1, () => {}, 20)).rejects.toThrow('in time');
  });

  test('end-to-end #412 + #423: device anchored before transfer catches up from claiming peer when service withholds chain', async () => {
    const a = await makeDevice(room, 'alice', T0);
    const b = await makeDevice(room, 'bob', T0);
    const c = await makeDevice(room, 'carol', T0);

    const v1 = await makeRoster(room, 1, a, a, [a, b, c], T0);
    const v2 = await makeRoster(room, 2, b, a, [a, b, c], T0 + 1000, v1, { transfer: true }); // A -> B
    const v3 = await makeRoster(room, 3, b, b, [a, b], T0 + 2000, v2, {
      removed: [{ id: c.id, at: T0 + 2000, revoked: true, memberId: 'carol', person: true }],
    }); // B removes C

    const hashes = new WeakMap<SignedRoster, string>();
    const hashOf = async (r: SignedRoster) => {
      let h = hashes.get(r);
      if (!h) { h = await hashRosterBody(r.body); hashes.set(r, h); }
      return h;
    };

    // Minimal harnesses for Device A (anchored at v1, room service withholds v2..v3) and Peer B (at v3).
    let bHeld = false;
    const makeFakePeer = (self: TestDev, anchor: SignedRoster, history: SignedRoster[], heldFn: () => boolean) => {
      const peerObj: Record<string, any> = {
        roomId: room,
        deviceId: self.id,
        stopped: false,
        fence: true,
        rosterAnchor: anchor,
        verifiedRoster: anchor,
        highestRosterVersion: anchor.body.version,
        pinnedHost: anchor.body.host,
        rosterHistoryCache: [...history],
        unpublished: [] as SignedRoster[],
        rosterTransfersCache: [] as unknown[],
        rosterEntryChecks: new Map(),
        claimProofs: new Map(),
        unprovenTries: new Map(),
        heardClaims: new Map(),
        vouches: [],
        localRemovals: [],
        vfsKnownRevokedIds: new Set<string>(),
        vfsInitialRosterObserved: true,
        peers: new Map<string, any>(),
        trust: { has: (id: string) => peerObj.verifiedRoster.body.devices.some((d: RosterEntry) => d.id === id) },
        now: () => T0 + 3000,
        rosterHashOf: hashOf,
        rosterHeld: () => heldFn() || !!peerObj.rosterBehind || !!peerObj.rosterFork || !!peerObj.rosterAhead,
        holdChanged: () => {},
        trustNotice: () => {},
        put: async () => {},
        saveVouches: async () => {},
        syncHistoryViaRelay: () => {},
        syncVfsViaRelay: () => {},
        refreshTrust: async () => {},
        notify: () => {},
        flush: () => {},
        drainBufferedVfsFrames: () => {},
        // Room service withholds v2 and v3!
        api: { command: async () => ({ steps: [], complete: true }) },
      };
      return peerObj;
    };

    const devA = makeFakePeer(a, v1, [v1], () => false);
    const devB = makeFakePeer(b, v3, [v1, v2, v3], () => bHeld);

    // Wire a direct pair of mock DataChannels between A and B.
    const chAtoB: any = {
      readyState: 'open',
      send(text: string) {
        const pkt = JSON.parse(text);
        if (pkt.kind === 'roster-chain-want') void handlePeerRosterChainWant(devB as never, a.id, pkt, chBtoA);
      },
    };
    const chBtoA: any = {
      readyState: 'open',
      send(text: string) {
        const pkt = JSON.parse(text);
        if (pkt.kind === 'roster-chain-steps') handlePeerRosterChainSteps(devA as never, b.id, pkt);
      },
    };
    devA.peers.set(b.id, { bound: true, channel: chAtoB, rawSend: chAtoB.send.bind(chAtoB) });
    devB.peers.set(a.id, { bound: true, channel: chBtoA, rawSend: chBtoA.send.bind(chBtoA) });

    const claimV3 = await claimOf(v3, [v1, v2, v3], T0 + 3000);

    // 1) If Peer B is itself held, Peer B refuses to serve `roster-chain-want`, so Device A stays held at v1.
    bHeld = true;
    await noteClaim(devA as never, b.id, claimV3);
    // Let the service attempt run and peer timeout? Instead, test handlePeerRosterChainWant directly when held:
    let sentWhileHeld = false;
    await handlePeerRosterChainWant(
      devB as never,
      a.id,
      { kind: 'roster-chain-want', roomId: room, id: 'req-held', since: 1 },
      { readyState: 'open', send: () => { sentWhileHeld = true; } } as unknown as RTCDataChannel,
    );
    expect(sentWhileHeld).toBe(false);

    // 2) Now Peer B is NOT held: reset A's catchUp state and trigger catchUpToClaim.
    bHeld = false;
    devA.rosterAnchor = v1;
    devA.verifiedRoster = v1;
    devA.pinnedHost = a.id;
    devA.rosterBehind = { claim: claimV3, from: b.id, at: 0 };
    await catchUpToClaim(devA as never);

    // Device A verified v2 (transfer A->B) and v3 (removal of C) from Peer B, adopted v3, and lifted the hold!
    expect(devA.rosterAnchor.body.version).toBe(3);
    expect(devA.pinnedHost).toBe(b.id);
    expect(devA.rosterBehind).toBeUndefined();
    expect(devA.rosterAnchor.body.removed.some((r: { id: string }) => r.id === c.id)).toBe(true);
    expect(devA.rosterTransfersCache).toHaveLength(1);
  });

  test('tampered or future-dated steps from claiming peer are rejected and device stays held', async () => {
    const a = await makeDevice(room, 'alice', T0);
    const b = await makeDevice(room, 'bob', T0);
    const v1 = await makeRoster(room, 1, a, a, [a, b], T0);
    const v2Future = await makeRoster(room, 2, a, a, [a, b], T0 + ROSTER_MAX_AHEAD_MS + 60_000, v1);

    // Peer sends a future-dated roster step: catchUpToRoster must reject it.
    const futureCaught = await catchUpToRoster({
      roomId: room,
      anchor: v1,
      anchorHost: a.id,
      target: { v: 2, h: await hashRosterBody(v2Future.body) },
      now: T0,
      fetch: async () => ({ steps: [{ roster: v2Future }], complete: true }),
    });
    expect(futureCaught.reached).toBeUndefined();
    expect(futureCaught.reason).toContain('ahead');

    // Peer sends a tampered step (wrong signature): rejected.
    const v2Good = await makeRoster(room, 2, a, a, [a, b], T0 + 1000, v1);
    const v2Tampered = { ...v2Good, signature: 'A'.repeat(88) };
    const tamperedCaught = await catchUpToRoster({
      roomId: room,
      anchor: v1,
      anchorHost: a.id,
      target: { v: 2, h: await hashRosterBody(v2Good.body) },
      now: T0 + 2000,
      fetch: async () => ({ steps: [{ roster: v2Tampered }], complete: true }),
    });
    expect(tamperedCaught.reached).toBeUndefined();
  });

  test('settleClaims keeps hold across intermediate transfer back (A -> B -> A) and drops former-host claim', async () => {
    const a = await makeDevice(room, 'alice', T0);
    const b = await makeDevice(room, 'bob', T0);
    const c = await makeDevice(room, 'carol', T0);
    const v1 = await makeRoster(room, 1, a, a, [a, b, c], T0);
    const v2 = await makeRoster(room, 2, b, a, [a, b, c], T0 + 1000, v1, { transfer: true }); // A -> B
    const v3 = await makeRoster(room, 3, a, b, [a, b, c], T0 + 2000, v2, { transfer: true }); // B -> A
    const v4 = await makeRoster(room, 4, a, a, [a, b], T0 + 3000, v3, {
      removed: [{ id: c.id, at: T0 + 3000, revoked: true, memberId: 'carol', person: true }],
    });

    const claimV4 = await claimOf(v4, [v1, v2, v3, v4], T0 + 4000);
    const p: Record<string, any> = {
      roomId: room,
      stopped: false,
      rosterAnchor: v2,
      verifiedRoster: v2,
      rosterBehind: { claim: claimV4, from: b.id, at: 0 },
      rosterFork: undefined,
      claimProofs: new Map(),
      heardClaims: new Map(),
      rosterHashOf: (r: SignedRoster) => hashRosterBody(r.body),
      trustNotice: () => {},
    };

    // Adopting intermediate v2 (host B): claimV4 carries [T2, T3], so settleClaims follows T3 (B -> A) and KEEPS the hold!
    await settleClaims(p as never, v2);
    expect(p.rosterBehind?.claim.v).toBe(4);

    // By contrast, if former host A forged a claim v4 WITHOUT transfer back from B, adopting v2 (host B) RELEASES the hold!
    const forgedByOldHost: RosterClaim = { v: 4, h: claimV4.h, s: claimV4.s };
    p.rosterBehind = { claim: forgedByOldHost, from: b.id, at: 0 };
    await settleClaims(p as never, v2);
    expect(p.rosterBehind).toBeUndefined();
  });
});
