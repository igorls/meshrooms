/**
 * Live-Lane Binary Codec, Per-Sender Crypto, Replay Window, Epoch Rotation &
 * DTLS Fingerprint Binding Hello Tests (`src/browser/canvas/live-codec.test.ts`).
 *
 * All synthetic keys are constructed dynamically at runtime (zero static high-entropy literals).
 */

import { describe, expect, test } from 'bun:test';
import { bytesToBase64, exportRawPublicKey, generateEncKeyPair } from '../relay-crypto';
import { base64, deviceId as deriveDeviceId, encode } from '../protocol';
import { MemoryVfsStore, VfsRoomEngine } from '../vfs/index';

async function generateKeyPair() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const publicKey = base64(await crypto.subtle.exportKey('raw', kp.publicKey));
  const id = await deriveDeviceId(publicKey);
  const signFn = async (v: unknown) =>
    base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, encode(v)));
  return { id, publicKey, privateKey: kp.privateKey, sign: signFn };
}
import {
  CANVAS_LIVE_EPOCH_GRACE_MS,
  CANVAS_PROTOCOL_VERSION,
  CANVAS_SCHEMA_VERSION,
  CanvasLiveRelayBudget,
  LIVE_FRAME_LARGE_BYTES,
  LIVE_FRAME_SMALL_BYTES,
  LiveActivity,
  LiveDragKind,
  LivePointerKind,
  LiveReceiverState,
  LiveSenderSession,
  decodeLivePayload,
  decryptLiveFrame,
  deriveLiveKeyId,
  deriveLiveSessionKey,
  encodeLivePayload,
  encryptLiveFrame,
  parseLiveFrameHeader,
  shortIdToHex,
  signCanvasLiveHello,
  uuidToShortId,
  verifyCanvasLiveHello,
  type LivePayload,
} from './index';

const ROOM_ID = '33333333-3333-4333-8333-333333333333';
const CANVAS_ID = '44444444-4444-4444-8444-444444444444';
const DEV_A = '1'.repeat(64);
const DEV_B = '2'.repeat(64);
const MEMBER_A = '55555555-5555-4555-8555-555555555555';

function makeRuntimeBytes(len: number, seed: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(len));
  for (let i = 0; i < len; i++) {
    out[i] = ((seed * 31 + i * 17 + 7) & 0xff) >>> 0;
  }
  return out;
}

describe('Live-lane binary frame layout & privacy invariants (02 §2.1–2.2)', () => {
  test('round-trips 60-byte small bucket and 124-byte large bucket with all sections', async () => {
    const rk = makeRuntimeBytes(32, 11);
    const session = makeRuntimeBytes(16, 22);
    const sendKey = await deriveLiveSessionKey(rk, {
      roomId: ROOM_ID,
      epoch: 1,
      deviceId: DEV_A,
      canvasId: CANVAS_ID,
      session,
      usage: 'encrypt',
    });
    const recvKey = await deriveLiveSessionKey(rk, {
      roomId: ROOM_ID,
      epoch: 1,
      deviceId: DEV_A,
      canvasId: CANVAS_ID,
      session,
      usage: 'decrypt',
    });
    // Non-extractable key check (`02` §2.3)
    expect(sendKey.key.extractable).toBe(false);
    expect(recvKey.key.extractable).toBe(false);

    // Small bucket: cursor alone -> 32-byte payload -> 60-byte frame.
    const smallPayload: LivePayload = {
      activity: LiveActivity.Active,
      pointer: LivePointerKind.Mouse,
      followingAllowed: false,
      pointerDown: true,
      t: 12345,
      cursor: { x: 125.5, y: -42.25 },
    };
    const smallFrame = await encryptLiveFrame(sendKey, 0, smallPayload);
    expect(smallFrame.byteLength).toBe(LIVE_FRAME_SMALL_BYTES);
    const smallDecoded = await decryptLiveFrame(recvKey, smallFrame);
    expect(smallDecoded).not.toBeNull();
    expect(smallDecoded!.header.bucket).toBe('small');
    expect(smallDecoded!.payload.cursor!.x).toBeCloseTo(125.5, 3);
    expect(smallDecoded!.payload.cursor!.y).toBeCloseTo(-42.25, 3);
    expect(smallDecoded!.payload.pointerDown).toBe(true);
    expect(smallDecoded!.payload.t).toBe(12345);

    // Large bucket: cursor + viewport (follower) + 8 selected shortIds + drag + editing -> 124-byte frame!
    const ids = Array.from({ length: 8 }, (_, i) =>
      uuidToShortId(`1000000${i}-0000-4000-8000-00000000000${i}`),
    );
    const editingId = uuidToShortId('abcdef01-0000-4000-8000-000000000001');
    const largePayload: LivePayload = {
      activity: LiveActivity.Idle,
      pointer: LivePointerKind.Pen,
      followingAllowed: true,
      pointerDown: false,
      t: 65000,
      cursor: { x: -300.5, y: 888.75 },
      viewport: { cx: 100, cy: 200, zoom: 1.5, w: 1440, h: 900 },
      selection: { kind: 'ids', ids },
      drag: { kind: LiveDragKind.Resize, a: 320, b: 180 },
      editing: editingId,
      heartbeat: true,
    };
    const largeFrame = await encryptLiveFrame(sendKey, 1, largePayload, { forFollower: true });
    expect(largeFrame.byteLength).toBe(LIVE_FRAME_LARGE_BYTES);
    const largeDecoded = await decryptLiveFrame(recvKey, largeFrame);
    expect(largeDecoded).not.toBeNull();
    expect(largeDecoded!.header.bucket).toBe('large');
    expect(largeDecoded!.payload.viewport!.zoom).toBeCloseTo(1.5, 3);
    expect(largeDecoded!.payload.viewport!.w).toBe(1440);
    expect(largeDecoded!.payload.selection?.kind).toBe('ids');
    if (largeDecoded!.payload.selection?.kind === 'ids') {
      expect(largeDecoded!.payload.selection.ids.length).toBe(8);
      expect(shortIdToHex(largeDecoded!.payload.selection.ids[3]!)).toBe('100000030000');
    }
    expect(largeDecoded!.payload.drag?.kind).toBe(LiveDragKind.Resize);
    expect(shortIdToHex(largeDecoded!.payload.editing!)).toBe('abcdef010000');
    expect(largeDecoded!.payload.heartbeat).toBe(true);

    // Selection bounds sentinel (255) round-trip
    const boundsPayload: LivePayload = {
      activity: LiveActivity.Active,
      pointer: LivePointerKind.Touch,
      followingAllowed: false,
      pointerDown: false,
      t: 77,
      selection: { kind: 'bounds', minX: -50, minY: -20, maxX: 400, maxY: 300 },
      bye: true,
    };
    const encodedBounds = encodeLivePayload(boundsPayload);
    const decodedBounds = decodeLivePayload(encodedBounds.bytes)!;
    expect(decodedBounds.selection).toEqual({ kind: 'bounds', minX: -50, minY: -20, maxX: 400, maxY: 300 });
    expect(decodedBounds.bye).toBe(true);
  });

  test('never includes viewport for non-followers or when followingAllowed is false, and decoder rejects spoofed viewport', () => {
    const payloadWithViewport: LivePayload = {
      activity: LiveActivity.Active,
      pointer: LivePointerKind.Mouse,
      followingAllowed: true,
      pointerDown: false,
      t: 1,
      cursor: { x: 1, y: 2 },
      viewport: { cx: 50, cy: 60, zoom: 1.0, w: 1200, h: 800 },
    };
    // Non-follower omits viewport even when followingAllowed=true
    const forOthers = encodeLivePayload(payloadWithViewport, { forFollower: false });
    expect(decodeLivePayload(forOthers.bytes)!.viewport).toBeUndefined();

    // Follower with followingAllowed=false also omits viewport
    const disabled = encodeLivePayload({ ...payloadWithViewport, followingAllowed: false }, { forFollower: true });
    expect(decodeLivePayload(disabled.bytes)!.viewport).toBeUndefined();

    // Manually tamper encoded follower payload to clear followingAllowed bit (state bit 4) while keeping viewport section bit
    const forFollower = encodeLivePayload(payloadWithViewport, { forFollower: true });
    forFollower.bytes[1] = forFollower.bytes[1]! & ~(1 << 4);
    expect(decodeLivePayload(forFollower.bytes)).toBeNull();
  });
});

describe('AEAD tamper rejection, replay window, session uniqueness & epoch rotation (02 §2.3–2.4)', () => {
  test('rejects tampering with ANY single byte of header, ciphertext, or GCM tag', async () => {
    const rk = makeRuntimeBytes(32, 33);
    const session = makeRuntimeBytes(16, 44);
    const sendKey = await deriveLiveSessionKey(rk, { roomId: ROOM_ID, epoch: 1, deviceId: DEV_A, canvasId: CANVAS_ID, session, usage: 'encrypt' });
    const recvKey = await deriveLiveSessionKey(rk, { roomId: ROOM_ID, epoch: 1, deviceId: DEV_A, canvasId: CANVAS_ID, session, usage: 'decrypt' });
    const frame = await encryptLiveFrame(sendKey, 5, {
      activity: LiveActivity.Active,
      pointer: LivePointerKind.Mouse,
      followingAllowed: false,
      pointerDown: false,
      t: 100,
      cursor: { x: 10, y: 20 },
    });
    expect(parseLiveFrameHeader(frame)?.ctr).toBe(5);
    expect(await decryptLiveFrame(recvKey, frame)).not.toBeNull();

    for (let i = 0; i < frame.byteLength; i++) {
      const tampered = new Uint8Array(frame);
      tampered[i] ^= 0x01;
      const result = await decryptLiveFrame(recvKey, tampered);
      expect(result).toBeNull();
    }
  });

  test('enforces monotonic counter replay window, channel-bound sender, session uniqueness, and 10s epoch grace', async () => {
    let clock = 10_000;
    const rk1 = makeRuntimeBytes(32, 51);
    const rk2 = makeRuntimeBytes(32, 52);
    const session1 = makeRuntimeBytes(16, 61);
    const session2 = makeRuntimeBytes(16, 62);

    const sendKey1 = await deriveLiveSessionKey(rk1, { roomId: ROOM_ID, epoch: 1, deviceId: DEV_A, canvasId: CANVAS_ID, session: session1, usage: 'encrypt' });
    const recvKey1 = await deriveLiveSessionKey(rk1, { roomId: ROOM_ID, epoch: 1, deviceId: DEV_A, canvasId: CANVAS_ID, session: session1, usage: 'decrypt' });
    const sendKey2 = await deriveLiveSessionKey(rk2, { roomId: ROOM_ID, epoch: 2, deviceId: DEV_A, canvasId: CANVAS_ID, session: session2, usage: 'encrypt' });
    const recvKey2 = await deriveLiveSessionKey(rk2, { roomId: ROOM_ID, epoch: 2, deviceId: DEV_A, canvasId: CANVAS_ID, session: session2, usage: 'decrypt' });

    const keyId1 = await deriveLiveKeyId(rk1, ROOM_ID, 1);
    const keyId2 = await deriveLiveKeyId(rk2, ROOM_ID, 2);
    expect(sendKey1.keyId).toBe(keyId1);
    expect(sendKey2.keyId).toBe(keyId2);

    const sender1 = new LiveSenderSession(sendKey1, session1, [100, 200]);
    const sender2 = new LiveSenderSession(sendKey2, session2, [100, 200]);
    const receiver = new LiveReceiverState(() => clock, CANVAS_LIVE_EPOCH_GRACE_MS);

    expect(receiver.registerSession({ sessionKey: recvKey1, session: session1, origin: [100, 200] })).toBe(true);
    // Repeated session nonce for same (deviceId, epoch) MUST be rejected (`02` §2.4)!
    expect(receiver.registerSession({ sessionKey: recvKey1, session: session1, origin: [100, 200] })).toBe(false);

    const payload: LivePayload = {
      activity: LiveActivity.Active, pointer: LivePointerKind.Mouse,
      followingAllowed: false, pointerDown: false, t: 1, cursor: { x: 1, y: 2 },
    };
    const f0 = await sender1.seal(payload);
    const f1 = await sender1.seal({ ...payload, cursor: { x: 3, y: 4 } });
    const f2 = await sender1.seal({ ...payload, cursor: { x: 5, y: 6 } });

    // Channel-bound authenticity: DEV_A's frame MUST NOT be accepted on DEV_B's channel!
    expect(await receiver.receive(DEV_B, f0)).toBeNull();

    // Receive f1 (ctr=1) -> succeeds; late f0 (ctr=0) and replay f1 (ctr=1) MUST be dropped!
    const dec1 = await receiver.receive(DEV_A, f1);
    expect(dec1?.ctr).toBe(1);
    expect(await receiver.receive(DEV_A, f0)).toBeNull();
    expect(await receiver.receive(DEV_A, f1)).toBeNull();

    // Rotate to epoch 2: opens 10 s grace window for epoch 1!
    expect(receiver.registerSession({ sessionKey: recvKey2, session: session2, origin: [100, 200] })).toBe(true);

    // Within 10 s grace, epoch 1 frame f2 (ctr=2) is still accepted!
    clock += 5_000;
    const dec2 = await receiver.receive(DEV_A, f2);
    expect(dec2?.epoch).toBe(1);
    expect(dec2?.ctr).toBe(2);

    // Past 10 s grace, epoch 1 frame f3 is rejected while epoch 2 frame succeeds!
    clock += 6_000;
    const f3 = await sender1.seal({ ...payload, cursor: { x: 7, y: 8 } });
    expect(await receiver.receive(DEV_A, f3)).toBeNull();

    const e2f0 = await sender2.seal({ ...payload, cursor: { x: 9, y: 10 } });
    const decE2 = await receiver.receive(DEV_A, e2f0);
    expect(decE2?.epoch).toBe(2);
    expect(decE2?.payload.cursor!.x).toBeCloseTo(9, 3);
  });

  test('VfsRoomEngine.deriveCanvasLiveKey returns non-extractable key compatible with live-crypto', async () => {
    const store = new MemoryVfsStore();
    const roomStore = await store.openRoom(ROOM_ID);
    const signKp = await generateKeyPair();
    const encKp = await generateEncKeyPair(false);
    const encPub = await exportRawPublicKey(encKp.publicKey);
    const sealKey = makeRuntimeBytes(32, 77);
    const engine = await VfsRoomEngine.open({
      roomId: ROOM_ID,
      store: roomStore,
      selfMemberId: MEMBER_A,
      selfDeviceId: signKp.id,
      selfRole: 'human',
      selfEncPrivateKey: encKp.privateKey,
      selfEncVersion: 1,
      sign: signKp.sign,
      deviceSealKey: sealKey,
      isHost: true,
    });
    // Bootstrap Epoch 1 via a minimal host-signed roster
    const { signEncBinding, signRoster } = await import('../relay-crypto');
    const encSig = await signEncBinding(signKp.sign, { room: ROOM_ID, deviceId: signKp.id, enc: encPub, encVersion: 1 });
    const roster = await signRoster(
      {
        v: 1, room: ROOM_ID, version: 1, prev: '', host: signKp.id, at: Date.now(),
        devices: [{ id: signKp.id, memberId: MEMBER_A, role: 'human', sign: signKp.publicKey, enc: encPub, encVersion: 1, encSig }],
        removed: [],
      },
      signKp.sign,
    );
    await engine.bootstrapEpoch1(roster);
    expect(engine.activeEpoch).toBe(1);

    const session = makeRuntimeBytes(16, 88);
    const encSessionKey = await engine.deriveCanvasLiveKey({
      canvasId: CANVAS_ID,
      epoch: 1,
      deviceId: signKp.id,
      session,
      usage: 'encrypt',
    });
    const decSessionKey = await engine.deriveCanvasLiveKey({
      canvasId: CANVAS_ID,
      epoch: 1,
      deviceId: signKp.id,
      session,
      usage: 'decrypt',
    });
    expect(encSessionKey.key.extractable).toBe(false);
    expect(decSessionKey.key.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('raw', encSessionKey.key)).rejects.toThrow();

    const frame = await encryptLiveFrame(encSessionKey, 0, {
      activity: LiveActivity.Active, pointer: LivePointerKind.Mouse,
      followingAllowed: false, pointerDown: false, t: 42, cursor: { x: 12, y: 34 },
    });
    const opened = await decryptLiveFrame(decSessionKey, frame);
    expect(opened?.payload.cursor?.x).toBeCloseTo(12, 3);
    await engine.close();
  });

  test('canvas-live-hello verifies signature and rejects DTLS fingerprint mismatch', async () => {
    const kpA = await generateKeyPair();
    const kpB = await generateKeyPair();
    const session = makeRuntimeBytes(16, 91);

    const hello = await signCanvasLiveHello({
      v: CANVAS_PROTOCOL_VERSION,
      roomId: ROOM_ID,
      deviceId: kpA.id,
      peer: kpB.id,
      epoch: 1,
      canvasId: CANVAS_ID,
      session: bytesToBase64(session),
      origin: [100, -50],
      schema: CANVAS_SCHEMA_VERSION,
      caps: ['live-v1'],
      fp: { local: 'sha-256 AA:BB:CC', remote: 'sha-256 DD:EE:FF' },
      at: 1_700_000_000_000,
    }, kpA.sign);

    // Matching fingerprints (from B's perspective: B's local is DD:EE:FF, B's remote is AA:BB:CC)
    const okRes = await verifyCanvasLiveHello({
      packet: hello,
      roomId: ROOM_ID,
      expectedSenderDeviceId: kpA.id,
      senderPublicKey: kpA.publicKey,
      selfDeviceId: kpB.id,
      localDtlsFp: 'sha-256 DD:EE:FF',
      remoteDtlsFp: 'sha-256 AA:BB:CC',
    });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.supportsCanvas).toBe(true);
      expect(okRes.supportsLive).toBe(true);
    }

    // Mismatched DTLS fingerprint (MITM interception) MUST fail with `'fingerprint-mismatch'`!
    const mitmRes = await verifyCanvasLiveHello({
      packet: hello,
      roomId: ROOM_ID,
      expectedSenderDeviceId: kpA.id,
      senderPublicKey: kpA.publicKey,
      selfDeviceId: kpB.id,
      localDtlsFp: 'sha-256 DD:EE:FF',
      remoteDtlsFp: 'sha-256 99:99:99',
    });
    expect(mitmRes.ok).toBe(false);
    if (!mitmRes.ok) expect(mitmRes.reason).toBe('fingerprint-mismatch');
  });

  test('CanvasLiveRelayBudget enforces 12 frames/min cap and yields when chat is queued', () => {
    let nowMs = 1_000;
    const budget = new CanvasLiveRelayBudget(() => nowMs, 12, 3);
    expect(budget.take(true)).toBe(false); // Yields to queued chat
    expect(budget.take(false)).toBe(true);
    expect(budget.take(false)).toBe(true);
    expect(budget.take(false)).toBe(true);
    expect(budget.take(false)).toBe(false); // Burst exhausted
    nowMs += 5_000; // 12/min = 1 token per 5 s
    expect(budget.take(false)).toBe(true);
    expect(budget.take(false)).toBe(false);
  });

  test('LiveReceiverState bounds active sessions per device via FIFO eviction (N5)', async () => {
    const rk = crypto.getRandomValues(new Uint8Array(32));
    const rx = new LiveReceiverState(() => 0);
    for (let i = 0; i < 128; i++) {
      const s = crypto.getRandomValues(new Uint8Array(16));
      const key = await deriveLiveSessionKey(rk, {
        roomId: ROOM_ID,
        epoch: 1,
        deviceId: DEV_A,
        canvasId: CANVAS_ID,
        session: s,
        usage: 'decrypt',
      });
      expect(rx.registerSession({ sessionKey: key, session: s, origin: [0, 0] })).toBe(true);
    }
    const internals = rx as unknown as { sessionsByDeviceTag: Map<string, unknown[]> };
    const retained = [...internals.sessionsByDeviceTag.values()].reduce((n, l) => n + l.length, 0);
    expect(retained).toBeLessThanOrEqual(16);
  });
});
