/**
 * Canvas Family Wire Protocol, Capability Hello, Agent Hands & Relay Budget (`src/browser/canvas/wire.ts`).
 *
 * Implements:
 * - `01` §6.2: `canvas-record`, `canvas-have`, `canvas-ops`, `canvas-block-want`, `canvas-block-chunk`,
 *   `canvas-block-have` (separate per-device `cvseq` sequence so pre-canvas VFS engines never stall).
 * - `02` §4.3–4.5: `canvas-live-hello` (signed capability advertisement + DTLS fingerprint binding),
 *   `canvas-view`, `canvas-follow`, `canvas-hand`, `canvas-live`.
 * - `02` §5.1: `CanvasLiveRelayBudget` (12 frames/min total for all relayed canvas live traffic,
 *   latest-wins, yielding to chat).
 *
 * Pure TypeScript + WebCrypto (zero Node-only deps).
 */

import {
  CANVAS_LIVE_PACKET_KINDS,
  CANVAS_OPS_PACKET_KINDS,
  CANVAS_PACKET_KINDS,
  isCanvasPacketKind,
  isCanvasVolatilePacketKind,
  type CanvasLivePacketKind,
  type CanvasOpsPacketKind,
  type CanvasPacketKind,
} from '../pacer';
import { verify } from '../protocol';
import { base64ToBytes, canonicalize, type RelayLane, type SignFn } from '../relay-crypto';
import {
  VFS_ENVELOPE_OVERHEAD_BYTES,
  VFS_MAX_FRONTIER_MAP,
  VFS_MAX_OPS_PER_RESPONSE,
  VFS_MAX_SEQ,
  VFS_WIRE_CHUNK_CHARS,
  VFS_WIRE_SLICE_BYTES,
  VfsError,
  VfsObjKind,
} from '../vfs/constants';
import {
  canonicalizeP256LowSSignature,
  isCanonicalP256LowSSignature,
  parseVfsEnvelopeHeader,
  sha256Hex,
  utf8Bytes,
} from '../vfs/envelope';
import {
  VFS_BLOCK_MAX_CIDS,
  VFS_CURSOR_MAX_CHARS,
  VFS_MAX_RETRY_AFTER_MS,
  VFS_RECORD_MAX_ENV_B64_CHARS,
  assertVfsRelaySafeOptions,
  type VfsRelaySafeOptionsLike,
} from '../vfs/wire';
import {
  CANVAS_FRONTIER_HASH_DOMAIN,
  CANVAS_HAND_MAX_FOCUS,
  CANVAS_HELLO_SIG_DOMAIN,
  CANVAS_LIVE_RELAY_FRAMES_PER_MIN,
  CANVAS_PROTOCOL_VERSION,
  CANVAS_SCHEMA_VERSION,
} from './constants';
import { LIVE_FRAME_LARGE_BYTES, LIVE_FRAME_SMALL_BYTES } from './live-frame';

const LOWER_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HEX_64 = /^[a-f0-9]{64}$/;
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MAX_U32 = 0xffff_ffff;

export const CANVAS_OPS_MAX_BYTES = VFS_WIRE_CHUNK_CHARS; // 14,000
export const CANVAS_OPS_MAX_RECORDS = VFS_MAX_OPS_PER_RESPONSE; // 64
export const CANVAS_RECORD_MAX_ENV_B64_CHARS = VFS_RECORD_MAX_ENV_B64_CHARS;
export const CANVAS_BLOCK_CHUNK_MAX_BYTES = VFS_WIRE_SLICE_BYTES; // 12,000

// ---------------------------------------------------------------------------
// Packet Kind Sets (re-exported from `../pacer` — single source of truth, N3)
// ---------------------------------------------------------------------------

export {
  CANVAS_LIVE_PACKET_KINDS,
  CANVAS_OPS_PACKET_KINDS,
  CANVAS_PACKET_KINDS,
  isCanvasPacketKind,
  isCanvasVolatilePacketKind,
  type CanvasLivePacketKind,
  type CanvasOpsPacketKind,
  type CanvasPacketKind,
};

// ---------------------------------------------------------------------------
// Wire Packet Types
// ---------------------------------------------------------------------------

/** Outer replicated canvas record (`0x07 CanvasRecord`) with its own `cvseq` (`01` §6.2). */
export type CanvasRecordPacket = {
  kind: 'canvas-record';
  v: typeof CANVAS_PROTOCOL_VERSION;
  roomId: string;
  epoch: number;
  objKind: typeof VfsObjKind.CanvasRecord;
  canvasId: string;
  deviceId: string;
  /** Canvas family per-device sequence (`cvseq`, 1-indexed). */
  seq: number;
  opId: string;
  cid: string;
  env: string;
};

/** Anti-entropy state advertisement for the canvas family (`01` §6.2). */
export type CanvasHavePacket = {
  kind: 'canvas-have';
  v: typeof CANVAS_PROTOCOL_VERSION;
  roomId: string;
  deviceId: string;
  frontierHash: string;
  latestEpoch: number;
  /** `deviceId -> highest contiguous cvseq` */
  heads: Record<string, number>;
  /** Optional canvasId so the currently open canvas syncs first (`01` §6.2). */
  canvasId?: string;
  cursor?: string;
  conflictIds?: string[];
};

/** Bounded page of replicated `canvas-record`s (`<= 64` records, `<= 14,000` chars). */
export type CanvasOpsPacket = {
  kind: 'canvas-ops';
  v: typeof CANVAS_PROTOCOL_VERSION;
  roomId: string;
  deviceId: string;
  records: CanvasRecordPacket[];
  more: boolean;
  nextCursor?: string;
  retryAfterMs?: number;
};

export type CanvasBlockWantPacket = {
  kind: 'canvas-block-want';
  v: typeof CANVAS_PROTOCOL_VERSION;
  roomId: string;
  deviceId?: string;
  cids: string[];
};

export type CanvasBlockChunkPacket = {
  kind: 'canvas-block-chunk';
  v: typeof CANVAS_PROTOCOL_VERSION;
  roomId: string;
  deviceId?: string;
  cid: string;
  offset: number;
  totalBytes: number;
  data: string;
};

export type CanvasBlockHavePacket = {
  kind: 'canvas-block-have';
  v: typeof CANVAS_PROTOCOL_VERSION;
  roomId: string;
  deviceId?: string;
  cids: string[];
};

/** Signed capability advertisement & DTLS fingerprint channel binding (`02` §4.3). */
export type CanvasLiveHelloBody = {
  v: typeof CANVAS_PROTOCOL_VERSION;
  roomId: string;
  deviceId: string;
  peer?: string;
  epoch: number;
  canvasId?: string;
  /** 16 random bytes base64-encoded (present when announcing a live session). */
  session?: string;
  origin?: readonly [number, number];
  schema: number;
  caps: readonly string[];
  fp?: {
    local: string;
    remote: string;
  };
  at: number;
};

export type CanvasLiveHelloPacket = {
  kind: 'canvas-live-hello';
  roomId: string;
  hello: CanvasLiveHelloBody;
  sig: string;
};

export type CanvasViewPacket = {
  kind: 'canvas-view';
  roomId: string;
  canvas: string | null;
  visible: boolean;
  at: number;
};

export type CanvasFollowPacket = {
  kind: 'canvas-follow';
  roomId: string;
  canvasId: string;
  leaderDeviceId: string;
  following: boolean;
  at: number;
};

export type CanvasHandIntent = 'reading' | 'editing' | 'placing' | 'connecting' | 'arranging';

/** Sparse agent presence / ghost preview packet on the primary channel (`02` §4.5). */
export type CanvasHandPacket = {
  kind: 'canvas-hand';
  roomId: string;
  at: number;
  canvasId: string;
  gesture: string;
  intent: CanvasHandIntent;
  focus?: string[];
  target?: { x: number; y: number; w: number; h: number };
};

/** Relayed v1 live frame wrapper (`02` §5.1). */
export type CanvasLiveRelayPacket = {
  kind: 'canvas-live';
  roomId: string;
  /** Base64-encoded 60- or 124-byte encrypted binary live frame. */
  f: string;
};

export type CanvasWirePacket =
  | CanvasRecordPacket
  | CanvasHavePacket
  | CanvasOpsPacket
  | CanvasBlockWantPacket
  | CanvasBlockChunkPacket
  | CanvasBlockHavePacket
  | CanvasLiveHelloPacket
  | CanvasViewPacket
  | CanvasFollowPacket
  | CanvasHandPacket
  | CanvasLiveRelayPacket;

export function canvasPacketRelayLane(packet: Pick<CanvasWirePacket, 'kind'>): RelayLane {
  return packet.kind === 'canvas-block-want'
    || packet.kind === 'canvas-block-chunk'
    || packet.kind === 'canvas-block-have'
    ? 'file'
    : 'primary';
}

export function assertCanvasRelaySafeOptions(opts?: VfsRelaySafeOptionsLike | null): void {
  assertVfsRelaySafeOptions(opts);
}

// ---------------------------------------------------------------------------
// Low-level Validation Helpers
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isValidRoomId(value: unknown, expected?: string): value is string {
  if (typeof value !== 'string' || !LOWER_UUID.test(value)) return false;
  if (expected !== undefined && value !== expected) return false;
  return true;
}

function decodeStrictBase64(value: string, maxChars: number): Uint8Array<ArrayBuffer> | undefined {
  if (value.length === 0) return new Uint8Array(new ArrayBuffer(0));
  if (value.length > maxChars || value.length % 4 !== 0) return undefined;
  if (!STRICT_BASE64_RE.test(value)) return undefined;
  try {
    return base64ToBytes(value);
  } catch {
    return undefined;
  }
}

export function decodeCanvasRecordEnvelope(packet: Pick<CanvasRecordPacket, 'env'>): Uint8Array<ArrayBuffer> {
  const bytes = decodeStrictBase64(packet.env, CANVAS_RECORD_MAX_ENV_B64_CHARS);
  if (!bytes || bytes.byteLength < VFS_ENVELOPE_OVERHEAD_BYTES) {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'Invalid or truncated base64 VfsEnvelopeV1 in canvas-record.');
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// Packet Validators
// ---------------------------------------------------------------------------

export function isCanvasRecordPacket(value: unknown, roomId?: string): value is CanvasRecordPacket {
  if (!isPlainObject(value)) return false;
  if (value.kind !== 'canvas-record' || value.v !== CANVAS_PROTOCOL_VERSION) return false;
  if (!isValidRoomId(value.roomId, roomId)) return false;
  if (typeof value.epoch !== 'number' || !Number.isInteger(value.epoch) || value.epoch < 1 || value.epoch > MAX_U32) {
    return false;
  }
  if (value.objKind !== VfsObjKind.CanvasRecord) return false;
  if (typeof value.canvasId !== 'string' || !LOWER_UUID.test(value.canvasId)) return false;
  if (typeof value.deviceId !== 'string' || !HEX_64.test(value.deviceId)) return false;
  if (typeof value.seq !== 'number' || !Number.isSafeInteger(value.seq) || value.seq < 1 || value.seq > VFS_MAX_SEQ) {
    return false;
  }
  if (typeof value.opId !== 'string' || value.opId.length === 0 || value.opId.length > 128 || value.opId.includes('\0')) {
    return false;
  }
  if (typeof value.cid !== 'string' || !HEX_64.test(value.cid)) return false;
  if (typeof value.env !== 'string') return false;
  const envBytes = decodeStrictBase64(value.env, CANVAS_RECORD_MAX_ENV_B64_CHARS);
  if (!envBytes || envBytes.byteLength < VFS_ENVELOPE_OVERHEAD_BYTES) return false;
  try {
    const header = parseVfsEnvelopeHeader(envBytes);
    if (header.objKind !== VfsObjKind.CanvasRecord || header.epoch !== value.epoch) return false;
  } catch {
    return false;
  }
  return true;
}

export function isCanvasHavePacket(value: unknown, roomId?: string): value is CanvasHavePacket {
  if (!isPlainObject(value)) return false;
  if (value.kind !== 'canvas-have' || value.v !== CANVAS_PROTOCOL_VERSION) return false;
  if (!isValidRoomId(value.roomId, roomId)) return false;
  if (typeof value.deviceId !== 'string' || !HEX_64.test(value.deviceId)) return false;
  if (typeof value.frontierHash !== 'string' || !HEX_64.test(value.frontierHash)) return false;
  if (typeof value.latestEpoch !== 'number' || !Number.isInteger(value.latestEpoch) || value.latestEpoch < 0 || value.latestEpoch > MAX_U32) {
    return false;
  }
  if (!isPlainObject(value.heads)) return false;
  const entries = Object.entries(value.heads);
  if (entries.length > VFS_MAX_FRONTIER_MAP) return false;
  for (const [k, seq] of entries) {
    if (!HEX_64.test(k)) return false;
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0 || seq > VFS_MAX_SEQ) return false;
  }
  if (value.canvasId !== undefined && (typeof value.canvasId !== 'string' || !LOWER_UUID.test(value.canvasId))) {
    return false;
  }
  if (value.cursor !== undefined && (typeof value.cursor !== 'string' || value.cursor.length === 0 || value.cursor.length > VFS_CURSOR_MAX_CHARS)) {
    return false;
  }
  if (value.conflictIds !== undefined) {
    if (!Array.isArray(value.conflictIds) || value.conflictIds.length > 128) return false;
    if (value.conflictIds.some(c => typeof c !== 'string' || !HEX_64.test(c))) return false;
  }
  return true;
}

export function isCanvasOpsPacket(value: unknown, roomId?: string): value is CanvasOpsPacket {
  if (!isPlainObject(value)) return false;
  if (value.kind !== 'canvas-ops' || value.v !== CANVAS_PROTOCOL_VERSION) return false;
  if (!isValidRoomId(value.roomId, roomId)) return false;
  if (typeof value.deviceId !== 'string' || !HEX_64.test(value.deviceId)) return false;
  if (typeof value.more !== 'boolean') return false;
  if (!Array.isArray(value.records) || value.records.length > CANVAS_OPS_MAX_RECORDS) return false;
  for (const r of value.records) {
    if (!isCanvasRecordPacket(r, value.roomId as string)) return false;
  }
  if (value.nextCursor !== undefined && (typeof value.nextCursor !== 'string' || value.nextCursor.length === 0 || value.nextCursor.length > VFS_CURSOR_MAX_CHARS)) {
    return false;
  }
  if (
    value.retryAfterMs !== undefined
    && (typeof value.retryAfterMs !== 'number' || !Number.isSafeInteger(value.retryAfterMs) || value.retryAfterMs < 0 || value.retryAfterMs > VFS_MAX_RETRY_AFTER_MS)
  ) {
    return false;
  }
  if (utf8Bytes(JSON.stringify(value)).byteLength > CANVAS_OPS_MAX_BYTES) return false;
  return true;
}

export function isCanvasBlockWantPacket(value: unknown, roomId?: string): value is CanvasBlockWantPacket {
  if (!isPlainObject(value)) return false;
  if (value.kind !== 'canvas-block-want' || value.v !== CANVAS_PROTOCOL_VERSION) return false;
  if (!isValidRoomId(value.roomId, roomId)) return false;
  if (!Array.isArray(value.cids) || value.cids.length === 0 || value.cids.length > VFS_BLOCK_MAX_CIDS) return false;
  return value.cids.every(c => typeof c === 'string' && HEX_64.test(c));
}

export function isCanvasBlockHavePacket(value: unknown, roomId?: string): value is CanvasBlockHavePacket {
  if (!isPlainObject(value)) return false;
  if (value.kind !== 'canvas-block-have' || value.v !== CANVAS_PROTOCOL_VERSION) return false;
  if (!isValidRoomId(value.roomId, roomId)) return false;
  if (!Array.isArray(value.cids) || value.cids.length > VFS_BLOCK_MAX_CIDS) return false;
  return value.cids.every(c => typeof c === 'string' && HEX_64.test(c));
}

export function isCanvasBlockChunkPacket(value: unknown, roomId?: string): value is CanvasBlockChunkPacket {
  if (!isPlainObject(value)) return false;
  if (value.kind !== 'canvas-block-chunk' || value.v !== CANVAS_PROTOCOL_VERSION) return false;
  if (!isValidRoomId(value.roomId, roomId)) return false;
  if (typeof value.cid !== 'string' || !HEX_64.test(value.cid)) return false;
  if (typeof value.offset !== 'number' || !Number.isSafeInteger(value.offset) || value.offset < 0) return false;
  if (typeof value.totalBytes !== 'number' || !Number.isSafeInteger(value.totalBytes) || value.totalBytes < 1) return false;
  if (typeof value.data !== 'string') return false;
  const maxB64 = Math.ceil(CANVAS_BLOCK_CHUNK_MAX_BYTES / 3) * 4;
  const bytes = decodeStrictBase64(value.data, maxB64);
  if (!bytes || bytes.byteLength === 0 || bytes.byteLength > CANVAS_BLOCK_CHUNK_MAX_BYTES) return false;
  return value.offset + bytes.byteLength <= value.totalBytes;
}

export function isCanvasLiveHelloPacket(value: unknown, roomId?: string): value is CanvasLiveHelloPacket {
  if (!isPlainObject(value)) return false;
  if (value.kind !== 'canvas-live-hello') return false;
  if (!isValidRoomId(value.roomId, roomId)) return false;
  if (typeof value.sig !== 'string' || !isCanonicalP256LowSSignature(value.sig)) return false;
  const h = value.hello;
  if (!isPlainObject(h)) return false;
  if (h.v !== CANVAS_PROTOCOL_VERSION) return false;
  if (h.roomId !== value.roomId) return false;
  if (typeof h.deviceId !== 'string' || !HEX_64.test(h.deviceId)) return false;
  if (h.peer !== undefined && (typeof h.peer !== 'string' || !HEX_64.test(h.peer))) return false;
  if (typeof h.epoch !== 'number' || !Number.isInteger(h.epoch) || h.epoch < 0 || h.epoch > MAX_U32) return false;
  if (typeof h.schema !== 'number' || !Number.isInteger(h.schema) || h.schema < 1 || h.schema > 1024) return false;
  if (!Array.isArray(h.caps) || h.caps.length > 16 || h.caps.some(c => typeof c !== 'string' || c.length > 32)) {
    return false;
  }
  if (h.canvasId !== undefined && (typeof h.canvasId !== 'string' || !LOWER_UUID.test(h.canvasId))) return false;
  if (h.session !== undefined) {
    if (typeof h.session !== 'string') return false;
    const raw = decodeStrictBase64(h.session, 32);
    if (!raw || raw.byteLength !== 16) return false;
  }
  if (h.origin !== undefined) {
    if (!Array.isArray(h.origin) || h.origin.length !== 2 || typeof h.origin[0] !== 'number' || typeof h.origin[1] !== 'number') {
      return false;
    }
    if (!Number.isFinite(h.origin[0]) || !Number.isFinite(h.origin[1])) return false;
  }
  if (h.fp !== undefined) {
    if (!isPlainObject(h.fp)) return false;
    const { local: fpLocal, remote: fpRemote } = h.fp;
    if (typeof fpLocal !== 'string' || typeof fpRemote !== 'string') return false;
    if (fpLocal.length === 0 || fpLocal.length > 160 || fpRemote.length === 0 || fpRemote.length > 160) {
      return false;
    }
  }
  if (typeof h.at !== 'number' || !Number.isSafeInteger(h.at) || h.at < 0) return false;
  return true;
}

export function isCanvasViewPacket(value: unknown, roomId?: string): value is CanvasViewPacket {
  if (!isPlainObject(value)) return false;
  if (value.kind !== 'canvas-view') return false;
  if (!isValidRoomId(value.roomId, roomId)) return false;
  if (value.canvas !== null && (typeof value.canvas !== 'string' || !LOWER_UUID.test(value.canvas))) return false;
  if (typeof value.visible !== 'boolean') return false;
  if (typeof value.at !== 'number' || !Number.isSafeInteger(value.at) || value.at < 0) return false;
  return true;
}

const VALID_HAND_INTENTS = new Set(['reading', 'editing', 'placing', 'connecting', 'arranging']);

export function isCanvasHandPacket(value: unknown, roomId?: string): value is CanvasHandPacket {
  if (!isPlainObject(value)) return false;
  if (value.kind !== 'canvas-hand') return false;
  if (!isValidRoomId(value.roomId, roomId)) return false;
  if (typeof value.at !== 'number' || !Number.isSafeInteger(value.at) || value.at < 0) return false;
  if (typeof value.canvasId !== 'string' || !LOWER_UUID.test(value.canvasId)) return false;
  if (typeof value.gesture !== 'string' || value.gesture.length === 0 || value.gesture.length > 128) return false;
  if (typeof value.intent !== 'string' || !VALID_HAND_INTENTS.has(value.intent)) return false;
  if (value.focus !== undefined) {
    if (!Array.isArray(value.focus) || value.focus.length > CANVAS_HAND_MAX_FOCUS) return false;
    if (value.focus.some(id => typeof id !== 'string' || !LOWER_UUID.test(id))) return false;
  }
  if (value.target !== undefined) {
    if (!isPlainObject(value.target)) return false;
    const t = value.target;
    if (
      typeof t.x !== 'number' || !Number.isFinite(t.x)
      || typeof t.y !== 'number' || !Number.isFinite(t.y)
      || typeof t.w !== 'number' || !Number.isFinite(t.w)
      || typeof t.h !== 'number' || !Number.isFinite(t.h)
    ) {
      return false;
    }
  }
  return true;
}

export function isCanvasLiveRelayPacket(value: unknown, roomId?: string): value is CanvasLiveRelayPacket {
  if (!isPlainObject(value)) return false;
  if (value.kind !== 'canvas-live') return false;
  if (!isValidRoomId(value.roomId, roomId)) return false;
  if (typeof value.f !== 'string') return false;
  const raw = decodeStrictBase64(value.f, 200);
  if (!raw) return false;
  return raw.byteLength === LIVE_FRAME_SMALL_BYTES || raw.byteLength === LIVE_FRAME_LARGE_BYTES;
}

// ---------------------------------------------------------------------------
// Capability & DTLS Fingerprint Binding (`02` §4.3)
// ---------------------------------------------------------------------------

export function canvasHelloSigPayload(hello: CanvasLiveHelloBody): { d: typeof CANVAS_HELLO_SIG_DOMAIN; hello: CanvasLiveHelloBody } {
  return canonicalize({ d: CANVAS_HELLO_SIG_DOMAIN, hello });
}

export async function signCanvasLiveHello(
  hello: CanvasLiveHelloBody,
  signFn: SignFn,
): Promise<CanvasLiveHelloPacket> {
  const canonicalHello = canonicalize(hello);
  const rawSig = await signFn(canvasHelloSigPayload(canonicalHello));
  const sig = canonicalizeP256LowSSignature(rawSig);
  return {
    kind: 'canvas-live-hello',
    roomId: canonicalHello.roomId,
    hello: canonicalHello,
    sig,
  };
}

export type VerifyCanvasHelloResult =
  | { ok: true; hello: CanvasLiveHelloBody; supportsLive: boolean; supportsCanvas: boolean }
  | { ok: false; reason: 'invalid-shape' | 'invalid-sig' | 'sender-mismatch' | 'peer-mismatch' | 'fingerprint-mismatch' | 'stale-hello' };

/**
 * Verifies a `canvas-live-hello` packet's ECDSA signature, sender identity, and optional DTLS fingerprints.
 * When `localDtlsFp` and `remoteDtlsFp` are supplied (direct WebRTC channel), verifies that:
 * - sender's `local` fingerprint equals `remoteDtlsFp` (what we negotiated as remote), AND
 * - sender's `remote` fingerprint equals `localDtlsFp` (what we negotiated as local).
 * A `'fingerprint-mismatch'` indicates MITM interception (`02` §4.3) — caller MUST close the RTCPeerConnection!
 */
export async function verifyCanvasLiveHello(options: {
  packet: unknown;
  roomId: string;
  expectedSenderDeviceId: string;
  senderPublicKey: string;
  selfDeviceId?: string;
  localDtlsFp?: string;
  remoteDtlsFp?: string;
  /** Optional wall-clock reference (`ms`) for rejecting replayed ancient hellos (R2-N3, R3-N3). */
  nowMs?: number;
  /** Maximum accepted hello age/skew in ms when `nowMs` is supplied (default 24 h so skewed clocks still sync; monotonic `at` blocks replays). */
  maxAgeMs?: number;
}): Promise<VerifyCanvasHelloResult> {
  if (!isCanvasLiveHelloPacket(options.packet, options.roomId)) {
    return { ok: false, reason: 'invalid-shape' };
  }
  const { hello, sig } = options.packet;
  if (hello.deviceId !== options.expectedSenderDeviceId) {
    return { ok: false, reason: 'sender-mismatch' };
  }
  if (hello.peer !== undefined && options.selfDeviceId !== undefined && hello.peer !== options.selfDeviceId) {
    return { ok: false, reason: 'peer-mismatch' };
  }
  if (options.nowMs !== undefined) {
    const maxAge = options.maxAgeMs ?? 24 * 60 * 60 * 1000;
    if (Math.abs(options.nowMs - hello.at) > maxAge) {
      return { ok: false, reason: 'stale-hello' };
    }
  }
  const sigOk = await verify(options.senderPublicKey, canvasHelloSigPayload(hello), sig);
  if (!sigOk) {
    return { ok: false, reason: 'invalid-sig' };
  }
  if (options.localDtlsFp !== undefined && options.remoteDtlsFp !== undefined) {
    if (!hello.fp) {
      return { ok: false, reason: 'fingerprint-mismatch' };
    }
    const { local: fpLocal, remote: fpRemote } = hello.fp;
    const norm = (s: string) => s.trim().toLowerCase();
    if (norm(fpLocal) !== norm(options.remoteDtlsFp) || norm(fpRemote) !== norm(options.localDtlsFp)) {
      return { ok: false, reason: 'fingerprint-mismatch' };
    }
  }
  const supportsLive = hello.caps.includes('live-v1');
  const supportsCanvas = supportsLive || hello.schema >= CANVAS_SCHEMA_VERSION;
  return { ok: true, hello, supportsLive, supportsCanvas };
}

/**
 * Extracts normalized DTLS fingerprint (`sha-256 XX:...`) from an SDP string.
 */
export function extractSdpFingerprint(sdp: string | undefined): string | undefined {
  if (typeof sdp !== 'string') return undefined;
  const m = /(?:^|\r?\n)a=fingerprint:([^\r\n]+)/i.exec(sdp);
  return m?.[1]?.trim().toLowerCase();
}

// ---------------------------------------------------------------------------
// Canvas Frontier Hash & Paging (`01` §6.2)
// ---------------------------------------------------------------------------

/** O(1) frontier hash over the canvas family's contiguous per-device `cvseq` vector and conflicts. */
export async function computeCanvasFrontierHash(
  roomId: string,
  heads: Readonly<Record<string, number>>,
  conflictIds: readonly string[] = [],
): Promise<string> {
  const sortedHeads = Object.entries(heads)
    .filter(([, seq]) => seq > 0)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([dev, seq]) => `${dev}:${seq}`);
  const sortedConflicts = [...new Set(conflictIds)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return sha256Hex(
    utf8Bytes(`${CANVAS_FRONTIER_HASH_DOMAIN}${roomId}|${sortedHeads.join(',')}|${sortedConflicts.join(',')}`),
  );
}

/** Builds a single `<= 14,000`-byte, `<= 64`-record `canvas-ops` page (`01` §6.2). */
export function buildSingleCanvasOpsPage(options: {
  roomId: string;
  deviceId: string;
  records: readonly CanvasRecordPacket[];
  hasMoreAfterRecords?: boolean;
  nextCursorFor?: (lastIncluded: CanvasRecordPacket) => string;
}): { packet: CanvasOpsPacket; includedCount: number } {
  const included: CanvasRecordPacket[] = [];
  const baseOverhead = utf8Bytes(
    JSON.stringify({
      kind: 'canvas-ops',
      v: CANVAS_PROTOCOL_VERSION,
      roomId: options.roomId,
      deviceId: options.deviceId,
      records: [],
      more: true,
      nextCursor: 'x'.repeat(64),
    }),
  ).byteLength;

  let usedBytes = baseOverhead;
  for (const rec of options.records) {
    if (included.length >= CANVAS_OPS_MAX_RECORDS) break;
    const recBytes = utf8Bytes(JSON.stringify(rec)).byteLength + 1;
    if (included.length > 0 && usedBytes + recBytes > CANVAS_OPS_MAX_BYTES) break;
    included.push(rec);
    usedBytes += recBytes;
  }

  const remaining = included.length < options.records.length || Boolean(options.hasMoreAfterRecords);
  const last = included[included.length - 1];
  const nextCursor = remaining && last && options.nextCursorFor ? options.nextCursorFor(last) : undefined;

  const packet: CanvasOpsPacket = {
    kind: 'canvas-ops',
    v: CANVAS_PROTOCOL_VERSION,
    roomId: options.roomId,
    deviceId: options.deviceId,
    records: included,
    more: remaining,
    ...(nextCursor ? { nextCursor } : {}),
  };
  return { packet, includedCount: included.length };
}

// ---------------------------------------------------------------------------
// Canvas Live Relay Budget (`02` §5.1): 12 frames/min total, latest-wins, yields to chat
// ---------------------------------------------------------------------------

export class CanvasLiveRelayBudget {
  private tokens: number;
  private lastRefillAt: number;
  private readonly unit = 60_000;

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly framesPerMinute: number = CANVAS_LIVE_RELAY_FRAMES_PER_MIN,
    private readonly burst: number = Math.min(3, CANVAS_LIVE_RELAY_FRAMES_PER_MIN),
  ) {
    this.tokens = burst * this.unit;
    this.lastRefillAt = now();
  }

  private refill(): void {
    const at = this.now();
    const elapsed = Math.max(0, at - this.lastRefillAt);
    this.tokens = Math.min(this.burst * this.unit, this.tokens + elapsed * this.framesPerMinute);
    this.lastRefillAt = at;
  }

  /**
   * Attempts to consume 1 relayed canvas-live frame token.
   * Returns `false` when `chatQueued` is true (yields to chat) or when over the 12/min budget.
   */
  take(chatQueued = false): boolean {
    if (chatQueued) return false;
    this.refill();
    if (this.tokens < this.unit) return false;
    this.tokens -= this.unit;
    return true;
  }

  availableTokens(): number {
    this.refill();
    return Math.floor(this.tokens / this.unit);
  }
}
