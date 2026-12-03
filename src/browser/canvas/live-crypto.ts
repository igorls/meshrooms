/**
 * Pure WebCrypto SFrame-Style Live-Lane Crypto & Replay Protection (`src/browser/canvas/live-crypto.ts`).
 *
 * Implements `internal/docs/design/canvas/02-live-lane-and-transport.md` §2:
 * - Zero Node-only dependencies (works identically in Browser workers and Bun).
 * - Per-sender live session keys derived from `RK_e` via HKDF-SHA256:
 *     (K_live [32 B], nonceBase [12 B]) = HKDF-SHA256(
 *       ikm = RK_e,
 *       salt = session (16 B),
 *       info = "meshrooms-canvas-live-v1|" || roomId || "|" || e || "|" || deviceId || "|" || canvasId
 *     )
 *   K_live is imported as a non-extractable AES-256-GCM `CryptoKey`.
 * - Key ID (2 bytes, avoids leaking epoch number in cleartext):
 *     keyId = HMAC-SHA256(RK_e, "meshrooms-canvas-live-keyid-v1|" || roomId || "|" || e)[0..2]
 * - Nonce: `nonceBase XOR (0^8 || ctr_be32)`.
 * - AAD: 12-byte frame header followed by UTF-8 `roomId`.
 * - Zero per-frame ECDSA signatures; authenticity is channel-bound (`expectedSenderDeviceId`)
 *   after a one-time signed `canvas-live-hello` + DTLS fingerprint check (`02` §4.3).
 * - Replay protection:
 *   - Sessions are never reused per `(deviceId, epoch)` (re-announcing a session is rejected).
 *   - Monotonic `ctr` per session: any frame with `ctr <= lastSeenCtr` is dropped.
 *   - 10-second epoch grace window (`CANVAS_LIVE_EPOCH_GRACE_MS`) accepting the previous epoch's
 *     `keyId`, with collision fallback (try current epoch first, then previous).
 */

import { bytesToHex, concatBytes, sha256Bytes, toArrayBufferView, utf8Bytes } from '../vfs/envelope';
import {
  CANVAS_LIVE_EPOCH_GRACE_MS,
  CANVAS_LIVE_HKDF_DOMAIN,
  CANVAS_LIVE_KEYID_DOMAIN,
} from './constants';
import {
  LIVE_FRAME_HEADER_BYTES,
  LIVE_FRAME_VERSION,
  decodeLivePayload,
  encodeLivePayload,
  parseLiveFrameHeader,
  tagBytesToU32,
  type LiveFrameHeader,
  type LivePayload,
} from './live-frame';

export const LIVE_SESSION_BYTES = 16;
export const LIVE_NONCE_BYTES = 12;
export const LIVE_AES_KEY_BYTES = 32;
const MAX_U32 = 0xffff_ffff;

export type DerivedLiveSessionKey = {
  /** Non-extractable AES-256-GCM key. */
  key: CryptoKey;
  /** 12-byte XOR base for per-frame nonces (`nonceBase XOR (0^8 || ctr)`). */
  nonceBase: Uint8Array<ArrayBuffer>;
  /** 2-byte epoch key id (u16 big-endian). */
  keyId: number;
  /** 4-byte session tag (`SHA-256(session)[0..4]`). */
  tag: Uint8Array<ArrayBuffer>;
  /** 4-byte session tag as uint32 big-endian. */
  tagU32: number;
  epoch: number;
  roomId: string;
  canvasId: string;
  deviceId: string;
};

export type DeriveLiveSessionParams = {
  roomId: string;
  epoch: number;
  deviceId: string;
  canvasId: string;
  session: Uint8Array;
  usage: 'encrypt' | 'decrypt';
};

/** Derives the 2-byte opaque `keyId` for `(RK_e, roomId, epoch)` (`02` §2.1). */
export async function deriveLiveKeyId(
  rkBytes: Uint8Array,
  roomId: string,
  epoch: number,
): Promise<number> {
  if (rkBytes.byteLength !== LIVE_AES_KEY_BYTES) {
    throw new Error(`Expected ${LIVE_AES_KEY_BYTES}-byte room key.`);
  }
  const hmacKey = await crypto.subtle.importKey(
    'raw',
    toArrayBufferView(rkBytes),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const info = utf8Bytes(`${CANVAS_LIVE_KEYID_DOMAIN}${roomId}|${epoch}`);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, info));
  return ((mac[0]! << 8) | mac[1]!) >>> 0;
}

/** Computes the 4-byte frame session tag `SHA-256(session)[0..4]` (`02` §2.1). */
export async function deriveLiveSessionTag(session: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  if (session.byteLength !== LIVE_SESSION_BYTES) {
    throw new Error(`Live session nonce must be ${LIVE_SESSION_BYTES} bytes.`);
  }
  const digest = await sha256Bytes(session);
  const tag = new Uint8Array(new ArrayBuffer(4));
  tag.set(digest.subarray(0, 4));
  return tag;
}

/**
 * Derives a non-extractable AES-256-GCM `CryptoKey` + 12-byte `nonceBase` from `RK_e` (`02` §2.3).
 * Never exposes `K_live` raw bytes after import (`extractable: false`).
 */
export async function deriveLiveSessionKey(
  rkBytes: Uint8Array,
  params: DeriveLiveSessionParams,
): Promise<DerivedLiveSessionKey> {
  if (rkBytes.byteLength !== LIVE_AES_KEY_BYTES) {
    throw new Error(`Expected ${LIVE_AES_KEY_BYTES}-byte room key.`);
  }
  if (params.session.byteLength !== LIVE_SESSION_BYTES) {
    throw new Error(`Live session nonce must be ${LIVE_SESSION_BYTES} bytes.`);
  }
  const hkdfKey = await crypto.subtle.importKey(
    'raw',
    toArrayBufferView(rkBytes),
    'HKDF',
    false,
    ['deriveBits'],
  );
  const info = utf8Bytes(
    `${CANVAS_LIVE_HKDF_DOMAIN}${params.roomId}|${params.epoch}|${params.deviceId}|${params.canvasId}`,
  );
  const material = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: toArrayBufferView(params.session),
        info,
      },
      hkdfKey,
      (LIVE_AES_KEY_BYTES + LIVE_NONCE_BYTES) * 8,
    ),
  );

  const keyRaw = material.subarray(0, LIVE_AES_KEY_BYTES);
  const nonceBase = new Uint8Array(new ArrayBuffer(LIVE_NONCE_BYTES));
  nonceBase.set(material.subarray(LIVE_AES_KEY_BYTES, LIVE_AES_KEY_BYTES + LIVE_NONCE_BYTES));

  const key = await crypto.subtle.importKey(
    'raw',
    toArrayBufferView(keyRaw),
    { name: 'AES-GCM', length: 256 },
    false, // strictly non-extractable (`01` §6.1, `02` §2.3)
    [params.usage],
  );
  keyRaw.fill(0); // scrub derived key bytes from JS heap

  const [keyId, tag] = await Promise.all([
    deriveLiveKeyId(rkBytes, params.roomId, params.epoch),
    deriveLiveSessionTag(params.session),
  ]);

  return {
    key,
    nonceBase,
    keyId,
    tag,
    tagU32: tagBytesToU32(tag),
    epoch: params.epoch,
    roomId: params.roomId,
    canvasId: params.canvasId,
    deviceId: params.deviceId,
  };
}

/** Computes `nonceBase XOR (0^8 || ctr_be32)` (`02` §2.3). */
export function buildLiveFrameNonce(nonceBase: Uint8Array, ctr: number): Uint8Array<ArrayBuffer> {
  const nonce = new Uint8Array(new ArrayBuffer(LIVE_NONCE_BYTES));
  nonce.set(nonceBase);
  nonce[8] ^= (ctr >>> 24) & 0xff;
  nonce[9] ^= (ctr >>> 16) & 0xff;
  nonce[10] ^= (ctr >>> 8) & 0xff;
  nonce[11] ^= ctr & 0xff;
  return nonce;
}

/** Builds the 12-byte live-frame header (`02` §2.1). */
export function encodeLiveFrameHeader(params: {
  bucket: 'small' | 'large';
  keyId: number;
  tag: Uint8Array;
  ctr: number;
}): Uint8Array<ArrayBuffer> {
  const header = new Uint8Array(new ArrayBuffer(LIVE_FRAME_HEADER_BYTES));
  const view = new DataView(header.buffer);
  view.setUint8(0, LIVE_FRAME_VERSION);
  view.setUint8(1, params.bucket === 'large' ? 0x01 : 0x00);
  view.setUint16(2, params.keyId & 0xffff, false);
  header.set(params.tag.subarray(0, 4), 4);
  view.setUint32(8, params.ctr >>> 0, false);
  return header;
}

/** Builds AAD: 12-byte header followed by UTF-8 `roomId` (`02` §2.3). */
export function buildLiveFrameAad(headerBytes: Uint8Array, roomId: string): Uint8Array<ArrayBuffer> {
  return concatBytes(headerBytes, utf8Bytes(roomId));
}

/**
 * Encrypts one live-lane payload using a derived session key and explicit counter.
 * Produces an exact 60-byte (small) or 124-byte (large) binary frame.
 */
export async function encryptLiveFrame(
  sessionKey: DerivedLiveSessionKey,
  ctr: number,
  payload: LivePayload,
  options?: { forFollower?: boolean },
): Promise<Uint8Array<ArrayBuffer>> {
  if (!Number.isInteger(ctr) || ctr < 0 || ctr > MAX_U32) {
    throw new Error(`Invalid live frame counter: ${ctr}`);
  }
  const { bytes: paddedPayload, bucket } = encodeLivePayload(payload, options);
  const header = encodeLiveFrameHeader({
    bucket,
    keyId: sessionKey.keyId,
    tag: sessionKey.tag,
    ctr,
  });
  const nonce = buildLiveFrameNonce(sessionKey.nonceBase, ctr);
  const aad = buildLiveFrameAad(header, sessionKey.roomId);
  const ctAndTag = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: aad },
      sessionKey.key,
      paddedPayload,
    ),
  );
  return concatBytes(header, ctAndTag);
}

/**
 * Decrypts and decodes one 60- or 124-byte live frame with a specific `DerivedLiveSessionKey`.
 * Returns `null` on header mismatch, tampered header/ciphertext/tag, or malformed payload.
 */
export async function decryptLiveFrame(
  sessionKey: DerivedLiveSessionKey,
  frame: Uint8Array,
): Promise<{ header: LiveFrameHeader; payload: LivePayload } | null> {
  const header = parseLiveFrameHeader(frame);
  if (!header) return null;
  if (header.keyId !== sessionKey.keyId || header.tagU32 !== sessionKey.tagU32) return null;
  const headerBytes = frame.subarray(0, LIVE_FRAME_HEADER_BYTES);
  const ctAndTag = frame.subarray(LIVE_FRAME_HEADER_BYTES);
  const nonce = buildLiveFrameNonce(sessionKey.nonceBase, header.ctr);
  const aad = buildLiveFrameAad(headerBytes, sessionKey.roomId);
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: aad },
      sessionKey.key,
      toArrayBufferView(ctAndTag),
    );
  } catch {
    return null;
  }
  const payload = decodeLivePayload(new Uint8Array(plain));
  if (!payload) return null;
  return { header, payload };
}

/**
 * Outbound per-session live-frame sender with strictly monotonic 32-bit counter (`02` §2.4).
 * Never reuses a `(key, ctr)` pair; supports emitting both non-follower and follower variants
 * from the same monotonic counter stream (`02` §2.2).
 */
export class LiveSenderSession {
  readonly session: Uint8Array<ArrayBuffer>;
  readonly origin: readonly [number, number];
  private ctr = 0;

  constructor(
    readonly sessionKey: DerivedLiveSessionKey,
    session: Uint8Array,
    origin: readonly [number, number],
  ) {
    if (session.byteLength !== LIVE_SESSION_BYTES) {
      throw new Error(`Live session nonce must be ${LIVE_SESSION_BYTES} bytes.`);
    }
    this.session = new Uint8Array(new ArrayBuffer(LIVE_SESSION_BYTES));
    this.session.set(session);
    this.origin = [origin[0], origin[1]];
  }

  get nextCounter(): number {
    return this.ctr;
  }

  /** Encrypts the next live frame and advances the monotonic counter. */
  async seal(payload: LivePayload, options?: { forFollower?: boolean }): Promise<Uint8Array<ArrayBuffer>> {
    if (this.ctr > MAX_U32) {
      throw new Error('Live session counter exhausted; start a new live session.');
    }
    const counter = this.ctr++;
    return encryptLiveFrame(this.sessionKey, counter, payload, options);
  }
}

type RegisteredRemoteSession = {
  deviceId: string;
  canvasId: string;
  epoch: number;
  origin: readonly [number, number];
  sessionKey: DerivedLiveSessionKey;
  /** Highest accepted counter (`-1` before first frame). Strictly increasing (`02` §2.4). */
  lastCtr: number;
  registeredAt: number;
};

export type DecodedRemoteLiveFrame = {
  deviceId: string;
  canvasId: string;
  epoch: number;
  origin: readonly [number, number];
  ctr: number;
  payload: LivePayload;
};

/**
 * Receiver-side live-lane session registry, replay window, and epoch-grace manager (`02` §2.4, §4.3).
 *
 * Security invariants enforced:
 * 1. Channel-bound authenticity: `receive(expectedSenderDeviceId, frame)` ONLY accepts frames
 *    whose `tag` belongs to a session registered for `expectedSenderDeviceId`.
 * 2. Session uniqueness: re-announcing a previously used `session` nonce for `(deviceId, epoch)`
 *    is rejected so a buggy sender cannot trigger AES-GCM nonce reuse.
 * 3. Strictly monotonic counter replay protection: any frame with `ctr <= lastCtr` is dropped.
 * 4. Epoch grace: after `advanceEpoch(newEpoch, nowMs)`, frames from `newEpoch - 1` remain
 *    acceptable for `CANVAS_LIVE_EPOCH_GRACE_MS` (10 s) and are dropped afterwards. If two epochs
 *    collide on the 2-byte `keyId`, the newer epoch is tried first and AEAD tag decides.
 */
const MAX_SESSIONS_PER_DEVICE = 16;
const MAX_SEEN_SESSIONS_PER_DEVICE_EPOCH = 4096;

export class LiveReceiverState {
  private currentEpoch = 0;
  private previousEpoch = 0;
  private previousEpochUntilMs = 0;
  /** Tracks recently announced session hex per `deviceId:epoch` (bounded ring) to reject session reuse. */
  private seenSessions = new Map<string, Set<string>>();
  /** Active sessions keyed by `deviceId:tagU32` -> list (typically 1; >1 only on tag collision). */
  private sessionsByDeviceTag = new Map<string, RegisteredRemoteSession[]>();
  /** FIFO insertion order per device for bounded eviction (N5). */
  private sessionOrderByDevice = new Map<string, Array<{ bucketKey: string; entry: RegisteredRemoteSession }>>();

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly graceMs: number = CANVAS_LIVE_EPOCH_GRACE_MS,
    private readonly maxSessionsPerDevice: number = MAX_SESSIONS_PER_DEVICE,
  ) {}

  /** Updates the active epoch and opens the 10-second grace window for the previous epoch. */
  advanceEpoch(epoch: number): void {
    if (epoch <= this.currentEpoch) return;
    if (this.currentEpoch > 0) {
      this.previousEpoch = this.currentEpoch;
      this.previousEpochUntilMs = this.now() + this.graceMs;
    }
    this.currentEpoch = epoch;
  }

  /**
   * Registers a verified remote live session announced via `canvas-live-hello`.
   * Returns `false` if this `(deviceId, epoch)` already announced the exact same `session` bytes.
   */
  registerSession(params: {
    sessionKey: DerivedLiveSessionKey;
    session: Uint8Array;
    origin: readonly [number, number];
  }): boolean {
    const { sessionKey, session, origin } = params;
    if (session.byteLength !== LIVE_SESSION_BYTES) return false;
    const seenKey = `${sessionKey.deviceId}:${sessionKey.epoch}`;
    let seen = this.seenSessions.get(seenKey);
    if (!seen) {
      seen = new Set();
      this.seenSessions.set(seenKey, seen);
    }
    const sessionHex = bytesToHex(session);
    if (seen.has(sessionHex)) {
      return false; // Reject repeated session nonce (`02` §2.4).
    }
    seen.add(sessionHex);
    while (seen.size > MAX_SEEN_SESSIONS_PER_DEVICE_EPOCH) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
      else break;
    }

    if (sessionKey.epoch > this.currentEpoch) {
      this.advanceEpoch(sessionKey.epoch);
    }

    const bucketKey = `${sessionKey.deviceId}:${sessionKey.tagU32}`;
    let list = this.sessionsByDeviceTag.get(bucketKey);
    if (!list) {
      list = [];
      this.sessionsByDeviceTag.set(bucketKey, list);
    }
    const entry: RegisteredRemoteSession = {
      deviceId: sessionKey.deviceId,
      canvasId: sessionKey.canvasId,
      epoch: sessionKey.epoch,
      origin: [origin[0], origin[1]],
      sessionKey,
      lastCtr: -1,
      registeredAt: this.now(),
    };
    list.push(entry);
    // Sort newest epoch first so keyId/tag collisions always try the current epoch first (`02` §2.1).
    list.sort((a, b) => b.epoch - a.epoch);

    let order = this.sessionOrderByDevice.get(sessionKey.deviceId);
    if (!order) {
      order = [];
      this.sessionOrderByDevice.set(sessionKey.deviceId, order);
    }
    order.push({ bucketKey, entry });
    while (order.length > this.maxSessionsPerDevice) {
      const evicted = order.shift();
      if (!evicted) break;
      const bList = this.sessionsByDeviceTag.get(evicted.bucketKey);
      if (bList) {
        const idx = bList.indexOf(evicted.entry);
        if (idx >= 0) bList.splice(idx, 1);
        if (bList.length === 0) this.sessionsByDeviceTag.delete(evicted.bucketKey);
      }
    }
    return true;
  }

  /** Removes all live sessions for a departed/revoked device. */
  removeDevice(deviceId: string): void {
    const prefix = `${deviceId}:`;
    for (const k of [...this.sessionsByDeviceTag.keys()]) {
      if (k.startsWith(prefix)) this.sessionsByDeviceTag.delete(k);
    }
    this.sessionOrderByDevice.delete(deviceId);
  }

  /**
   * Decrypts and authenticates a binary live frame received from `expectedSenderDeviceId`.
   * Enforces channel-bound provenance, epoch grace window, AEAD integrity, and strictly
   * increasing counter replay protection.
   */
  async receive(
    expectedSenderDeviceId: string,
    frame: Uint8Array,
  ): Promise<DecodedRemoteLiveFrame | null> {
    const header = parseLiveFrameHeader(frame);
    if (!header) return null;
    const bucketKey = `${expectedSenderDeviceId}:${header.tagU32}`;
    const candidates = this.sessionsByDeviceTag.get(bucketKey);
    if (!candidates || candidates.length === 0) return null;

    const at = this.now();
    for (const candidate of candidates) {
      if (candidate.sessionKey.keyId !== header.keyId) continue;
      // Enforce epoch grace window (`02` §2.4).
      if (this.currentEpoch > 0 && candidate.epoch < this.currentEpoch) {
        if (candidate.epoch !== this.previousEpoch || at > this.previousEpochUntilMs) {
          continue;
        }
      }
      // Enforce strictly monotonic counter BEFORE AEAD or after? Check before to short-circuit replays cleanly.
      if (header.ctr <= candidate.lastCtr) {
        continue;
      }
      const decrypted = await decryptLiveFrame(candidate.sessionKey, frame);
      if (!decrypted) continue;
      candidate.lastCtr = header.ctr;
      return {
        deviceId: candidate.deviceId,
        canvasId: candidate.canvasId,
        epoch: candidate.epoch,
        origin: candidate.origin,
        ctr: header.ctr,
        payload: decrypted.payload,
      };
    }
    return null;
  }
}
