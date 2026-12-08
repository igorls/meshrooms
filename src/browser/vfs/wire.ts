/**
 * Room VFS P2P Wire Protocol Types, Runtime Validators, Chunking, Frontier Hashing,
 * and Relay Safety Guards (`docs/flows/room-vfs.md` §6).
 *
 * Pure TypeScript + WebCrypto with zero runtime dependencies (identical in Browser and Bun).
 */

import { base64ToBytes, type RelayLane } from '../relay-crypto';
import {
  VFS_BINARY_MAX_BYTES,
  VFS_ENVELOPE_OVERHEAD_BYTES,
  VFS_KEY_PACKET_MAX_BYTES,
  VFS_MAX_FRONTIER_MAP,
  VFS_MAX_OPS_PER_RESPONSE,
  VFS_MAX_SEQ,
  VFS_OP_MAX_PLAINTEXT_BYTES,
  VFS_PROTOCOL_VERSION,
  VFS_WIRE_CHUNK_CHARS,
  VFS_WIRE_SLICE_BYTES,
  VfsError,
  VfsObjKind,
  isVfsDocLogObjKind,
} from './constants';
import { parseVfsEnvelopeHeader, sha256Hex, utf8Bytes } from './envelope';
import { isValidKeyEpochHeaderShape, isValidKeyGrantPacketShape, isValidKeyWrapChunkShape } from './key-shapes';
import type {
  VfsCreateKeyGrantPacketsOptions,
  VfsKeyEpochHeader,
  VfsKeyGrantPacket as KeyringVfsKeyGrantPacket,
  VfsKeyWrapChunk,
  VfsKeyring,
} from './keyring';

export { VFS_KEY_PACKET_MAX_BYTES } from './constants';

// ---------------------------------------------------------------------------
// Wire Bounds & Constants
// ---------------------------------------------------------------------------

/** Hard UTF-8 JSON byte cap per `vfs-ops` / `vfs-have` packet (`<= 14 KB`, safe under WebRTC 20 KB & Relay 21 KiB). */
export const VFS_OPS_MAX_BYTES = VFS_WIRE_CHUNK_CHARS;
/** Alias matching spec naming for the `vfs-ops` page ceiling (`14,000` UTF-8 bytes). */
export const VFS_OPS_PAGE_MAX_BYTES = VFS_OPS_MAX_BYTES;
/** Hard record count cap per `vfs-ops` page (`<= 64`). */
export const VFS_OPS_MAX_RECORDS = VFS_MAX_OPS_PER_RESPONSE;
/** Hard max entries in `VfsHavePacket.heads`. */
export const VFS_HAVE_MAX_HEADS = VFS_MAX_FRONTIER_MAP;
/** Hard max device keys in `VfsHavePacket.haveSeqs`. */
export const VFS_HAVE_MAX_SEQS_DEVICES = 64;
/** Hard max out-of-order seqs advertised per device in `VfsHavePacket.haveSeqs`. */
export const VFS_HAVE_MAX_SEQS_PER_DEVICE = 128;
/** Hard max device keys in `VfsHavePacket.haveSeqRanges`. */
export const VFS_HAVE_MAX_SEQ_RANGES_DEVICES = 64;
/** Hard max non-overlapping contiguous `[from, to]` ranges advertised per device in `VfsHavePacket.haveSeqRanges`. */
export const VFS_HAVE_MAX_SEQ_RANGES_PER_DEVICE = 64;
/** Hard max equivocation digests in `VfsHavePacket.conflictIds`. */
export const VFS_HAVE_MAX_CONFLICT_IDS = 128;
/**
 * Round 12: at most this many epochs below its latest that a have says it lacks (a key broadcast it missed). Past it the
 * sender lists those most likely to hold back records first and asks for the rest in later rounds, as these arrive.
 */
export const VFS_HAVE_MAX_MISSING_EPOCHS = 16;
/** Hard max CIDs advertised/requested in `VfsBlockWantPacket` / `VfsBlockHavePacket`. */
export const VFS_BLOCK_MAX_CIDS = 128;
/**
 * Hard max base64 length for a single `VfsRecordPacket.env`, derived strictly from
 * `VFS_OP_MAX_PLAINTEXT_BYTES + VFS_ENVELOPE_OVERHEAD_BYTES` (`9,216 + 56 = 9,272 B` ->
 * `12,364` base64 chars) so EVERY accepted record fits inside `VFS_OPS_MAX_BYTES` (`14,000 B`).
 */
export const VFS_RECORD_MAX_ENV_B64_CHARS =
  Math.ceil((VFS_OP_MAX_PLAINTEXT_BYTES + VFS_ENVELOPE_OVERHEAD_BYTES) / 3) * 4;
/** Alias for `VFS_RECORD_MAX_ENV_B64_CHARS`. */
export const VFS_MAX_RECORD_ENV_BASE64_CHARS = VFS_RECORD_MAX_ENV_B64_CHARS;
/** Hard max raw byte length for a single `VfsBlockChunkPacket` slice (`12,000 B`). */
export const VFS_BLOCK_CHUNK_MAX_BYTES = VFS_WIRE_SLICE_BYTES;
/** Hard max total encrypted block size accepted in `VfsBlockChunkPacket` (`10 MiB + 56 B`). */
export const VFS_BLOCK_MAX_TOTAL_BYTES = VFS_BINARY_MAX_BYTES + VFS_ENVELOPE_OVERHEAD_BYTES;
/** Hard max length for opaque pagination cursors. */
export const VFS_CURSOR_MAX_CHARS = 256;
/** Hard max `retryAfterMs` hint accepted on `vfs-ops` (10 minutes). */
export const VFS_MAX_RETRY_AFTER_MS = 600_000;
/** Domain separator for O(1) frontier SHA-256 digests. */
export const VFS_FRONTIER_HASH_DOMAIN = 'meshrooms-vfs-frontier-v1|';

const LOWER_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HEX_64 = /^[a-f0-9]{64}$/;
const HEX_16 = /^[a-f0-9]{16}$/;
const HEAD_KEY_RE = /^(?:[a-f0-9]{64}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}:[a-f0-9]{64})$/;
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MAX_U32 = 0xffff_ffff;

// ---------------------------------------------------------------------------
// Wire Frame Types
// ---------------------------------------------------------------------------

export type VfsRecordObjKind =
  | typeof VfsObjKind.DocOp
  | typeof VfsObjKind.Commit
  | typeof VfsObjKind.TreeOp;

/** Outer replicated record carrying a deterministic binary `VfsEnvelopeV1` (base64 on JSON channels). */
export type VfsRecordPacket = {
  kind: 'vfs-record';
  v: typeof VFS_PROTOCOL_VERSION;
  roomId: string;
  epoch: number;
  objKind: VfsRecordObjKind;
  nodeId: string;
  deviceId: string;
  seq: number;
  opId: string;
  cid: string;
  /** Standard base64 encoding of canonical binary `VfsEnvelopeV1` bytes. */
  env: string;
};

/** Anti-entropy state advertisement (`frontierHash` O(1) fast-path + sparse `heads` + out-of-order `haveSeqs` + pagination `cursor`). */
export type VfsHavePacket = {
  kind: 'vfs-have';
  v: typeof VFS_PROTOCOL_VERSION;
  roomId: string;
  deviceId: string;
  frontierHash: string;
  latestEpoch: number;
  /** Maps `deviceId` or `nodeId:deviceId` -> highest known contiguous `seq` for sparse anti-entropy. */
  heads: Record<string, number>;
  /** Optional bounded per-device list of known out-of-order seqs (`1..VFS_MAX_SEQ`, strictly ascending) above `heads`. */
  haveSeqs?: Record<string, number[]>;
  /** Optional compact per-device list of known out-of-order contiguous `[from, to]` seq ranges (`<= 64` ranges/device) above `heads`. */
  haveSeqRanges?: Record<string, Array<[number, number]>>;
  cursor?: string;
  nodeId?: string;
  conflictIds?: string[];
  /**
   * Round 12: epochs below `latestEpoch` this device does not hold (`<= VFS_HAVE_MAX_MISSING_EPOCHS`, strictly ascending).
   * The answer carries each one's header with the original wrap chunks that hold a wrap for this device, if any.
   */
  missingEpochs?: number[];
};

/** Bounded page of replicated VFS records (`<= 14,000 B` UTF-8 JSON, `<= 64` records/page). */
export type VfsOpsPacket = {
  kind: 'vfs-ops';
  v: typeof VFS_PROTOCOL_VERSION;
  roomId: string;
  deviceId: string;
  records: VfsRecordPacket[];
  more: boolean;
  nextCursor?: string;
  retryAfterMs?: number;
};

/** Wire wrapper for a host-signed `VfsKeyEpochHeader` (`keyring.ts`). */
export type VfsKeyEpochPacket = {
  kind: 'vfs-key-epoch';
  v: typeof VFS_PROTOCOL_VERSION;
  roomId: string;
  header: VfsKeyEpochHeader;
};

/** Wire wrapper for a host-signed `VfsKeyWrapChunk` (`keyring.ts`). */
export type VfsKeyWrapPacket = {
  kind: 'vfs-key-wrap';
  v: typeof VFS_PROTOCOL_VERSION;
  roomId: string;
  chunk: VfsKeyWrapChunk;
};

/** Wire wrapper for an admitted-human signed `VfsKeyGrantPacket` (`keyring.ts`). */
export type VfsKeyGrantPacket = {
  kind: 'vfs-key-grant';
  v: typeof VFS_PROTOCOL_VERSION;
  roomId: string;
  grant: KeyringVfsKeyGrantPacket;
};

export type { KeyringVfsKeyGrantPacket };

/** Cold CAS block pull request (bounded CIDs). */
export type VfsBlockWantPacket = {
  kind: 'vfs-block-want';
  v: typeof VFS_PROTOCOL_VERSION;
  roomId: string;
  deviceId?: string;
  cids: string[];
};

/** Cold CAS encrypted block slice (`<= 12,000 B` raw payload). */
export type VfsBlockChunkPacket = {
  kind: 'vfs-block-chunk';
  v: typeof VFS_PROTOCOL_VERSION;
  roomId: string;
  deviceId?: string;
  cid: string;
  offset: number;
  totalBytes: number;
  /** Standard base64 encoding of slice bytes (`<= 12,000 B` decoded). */
  data: string;
};

/** Cold CAS block availability advertisement (bounded CIDs). */
export type VfsBlockHavePacket = {
  kind: 'vfs-block-have';
  v: typeof VFS_PROTOCOL_VERSION;
  roomId: string;
  deviceId?: string;
  cids: string[];
};

export const VFS_PACKET_KINDS = [
  'vfs-record',
  'vfs-have',
  'vfs-ops',
  'vfs-key-epoch',
  'vfs-key-wrap',
  'vfs-key-grant',
  'vfs-block-want',
  'vfs-block-chunk',
  'vfs-block-have',
] as const;

export type VfsPacketKind = (typeof VFS_PACKET_KINDS)[number];

export type VfsPacket =
  | VfsRecordPacket
  | VfsHavePacket
  | VfsOpsPacket
  | VfsKeyEpochPacket
  | VfsKeyWrapPacket
  | VfsKeyGrantPacket
  | VfsBlockWantPacket
  | VfsBlockChunkPacket
  | VfsBlockHavePacket;

const VFS_PACKET_KIND_SET = new Set<string>(VFS_PACKET_KINDS);

// ---------------------------------------------------------------------------
// Hard Decision 1 & Loop-Safety Relay Send Guard
// ---------------------------------------------------------------------------

/** Canonical safe relay options for EVERY VFS packet (zero server-side hold, zero agent wake). */
export const VFS_RELAY_SEND_OPTS: Readonly<{ hold: false; wake: undefined }> = Object.freeze({
  hold: false,
  wake: undefined,
});

export type VfsRelaySafeOptionsLike = {
  hold?: unknown;
  wake?: unknown;
};

/**
 * Hard Decision 1 & loop-safety guard: explicitly forbids `hold: true` (zero persistent relay
 * storage) or non-empty `wake` (agents never wake on VFS mutations) on ANY VFS relay send.
 */
export function assertVfsRelaySafeOptions(opts?: VfsRelaySafeOptionsLike | null): void {
  if (opts == null) return;
  if (typeof opts !== 'object') {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'Invalid VFS relay options object.');
  }
  if (opts.hold !== undefined && opts.hold !== false) {
    throw new VfsError(
      'VFS_INVALID_ENVELOPE',
      'VFS relay packets must never set hold: true (zero server-side storage invariant).',
    );
  }
  if (opts.wake !== undefined) {
    if (!Array.isArray(opts.wake) || opts.wake.length > 0) {
      throw new VfsError(
        'VFS_INVALID_ENVELOPE',
        'VFS relay packets must never set non-empty wake targets (loop-safety invariant).',
      );
    }
  }
}

/** Returns the Meshrooms relay lane for a VFS packet (`'file'` for cold CAS blocks, `'primary'` otherwise). */
export function vfsPacketRelayLane(packet: Pick<VfsPacket, 'kind'>): RelayLane {
  return packet.kind === 'vfs-block-want'
    || packet.kind === 'vfs-block-chunk'
    || packet.kind === 'vfs-block-have'
    ? 'file'
    : 'primary';
}

// ---------------------------------------------------------------------------
// Low-level Helpers
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isValidRoomId(value: unknown, expectedRoomId?: string): value is string {
  if (typeof value !== 'string' || !LOWER_UUID.test(value)) return false;
  if (expectedRoomId !== undefined && value !== expectedRoomId) return false;
  return true;
}

function isValidOpId(value: unknown): value is string {
  return (
    typeof value === 'string'
    && value.length > 0
    && value.length <= 128
    && !value.includes('\0')
    && !value.includes(':')
  );
}

function isValidCursor(value: unknown): value is string {
  return (
    typeof value === 'string'
    && value.length > 0
    && value.length <= VFS_CURSOR_MAX_CHARS
    && !value.includes('\0')
  );
}

function decodeStrictBase64(value: string, maxChars: number): Uint8Array<ArrayBuffer> | undefined {
  if (value.length === 0) return new Uint8Array(new ArrayBuffer(0));
  if (value.length > maxChars || (value.length % 4) !== 0) return undefined;
  if (!STRICT_BASE64_RE.test(value)) return undefined;
  try {
    return base64ToBytes(value);
  } catch {
    return undefined;
  }
}

function jsonUtf8Bytes(value: unknown): number {
  return utf8Bytes(JSON.stringify(value)).byteLength;
}

// ---------------------------------------------------------------------------
// Runtime Packet Validators
// ---------------------------------------------------------------------------

export function isVfsPacketKind(kind: unknown): kind is VfsPacketKind {
  return typeof kind === 'string' && VFS_PACKET_KIND_SET.has(kind);
}

/** Decodes `packet.env` from a validated `VfsRecordPacket` into raw `VfsEnvelopeV1` bytes. */
export function decodeVfsRecordEnvelope(packet: Pick<VfsRecordPacket, 'env'>): Uint8Array<ArrayBuffer> {
  const bytes = decodeStrictBase64(packet.env, VFS_RECORD_MAX_ENV_B64_CHARS);
  if (!bytes || bytes.byteLength < VFS_ENVELOPE_OVERHEAD_BYTES) {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'Invalid or truncated base64 VfsEnvelopeV1 in vfs-record.');
  }
  return bytes;
}

export function isVfsRecordPacket(value: unknown, roomId?: string): value is VfsRecordPacket {
  if (!isPlainObject(value)) return false;
  if (value.kind !== 'vfs-record' || value.v !== VFS_PROTOCOL_VERSION) return false;
  if (!isValidRoomId(value.roomId, roomId)) return false;
  if (typeof value.epoch !== 'number' || !Number.isInteger(value.epoch) || value.epoch < 1 || value.epoch > MAX_U32) {
    return false;
  }
  if (
    typeof value.objKind !== 'number'
    || !Number.isInteger(value.objKind)
    || !isVfsDocLogObjKind(value.objKind as VfsRecordObjKind)
  ) {
    return false;
  }
  if (typeof value.nodeId !== 'string' || !LOWER_UUID.test(value.nodeId)) return false;
  if (typeof value.deviceId !== 'string' || !HEX_64.test(value.deviceId)) return false;
  if (typeof value.seq !== 'number' || !Number.isSafeInteger(value.seq) || value.seq < 1 || value.seq > VFS_MAX_SEQ) {
    return false;
  }
  if (!isValidOpId(value.opId)) return false;
  if (typeof value.cid !== 'string' || !HEX_64.test(value.cid)) return false;
  if (typeof value.env !== 'string' || value.env.length === 0) return false;

  const envBytes = decodeStrictBase64(value.env, VFS_RECORD_MAX_ENV_B64_CHARS);
  if (
    !envBytes
    || envBytes.byteLength < VFS_ENVELOPE_OVERHEAD_BYTES
    || envBytes.byteLength > VFS_OP_MAX_PLAINTEXT_BYTES + VFS_ENVELOPE_OVERHEAD_BYTES
  ) {
    return false;
  }

  try {
    const header = parseVfsEnvelopeHeader(envBytes);
    if (header.objKind !== value.objKind || header.epoch !== value.epoch) return false;
  } catch {
    return false;
  }

  return true;
}

/**
 * Normalizes a `deviceId -> seq[]` map for `VfsHavePacket.haveSeqs` (strictly ascending,
 * deduplicated positive ints in `1..VFS_MAX_SEQ`, bounded to `VFS_HAVE_MAX_SEQS_DEVICES` devices
 * and `VFS_HAVE_MAX_SEQS_PER_DEVICE` seqs per device). Returns `undefined` when empty.
 */
export function normalizeHaveSeqs(
  raw: Readonly<Record<string, readonly number[]>>,
): Record<string, number[]> | undefined {
  const keys = Object.keys(raw).filter(k => HEX_64.test(k)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const out: Record<string, number[]> = {};
  let devCount = 0;
  for (const devId of keys) {
    if (devCount >= VFS_HAVE_MAX_SEQS_DEVICES) break;
    const list = raw[devId];
    if (!Array.isArray(list) || list.length === 0) continue;
    const dedup = new Set<number>();
    for (const s of list) {
      if (typeof s === 'number' && Number.isSafeInteger(s) && s >= 1 && s <= VFS_MAX_SEQ) {
        dedup.add(s);
      }
    }
    if (dedup.size === 0) continue;
    const sorted = [...dedup].sort((a, b) => a - b).slice(0, VFS_HAVE_MAX_SEQS_PER_DEVICE);
    out[devId] = sorted;
    devCount++;
  }
  return devCount > 0 ? out : undefined;
}

/**
 * Normalizes per-device out-of-order seqs or `[from, to]` ranges into compact, minimal,
 * non-overlapping strictly ascending `[from, to]` tuples (merging overlapping & adjacent intervals,
 * bounded to `VFS_HAVE_MAX_SEQ_RANGES_DEVICES` devices and `VFS_HAVE_MAX_SEQ_RANGES_PER_DEVICE`
 * ranges per device). Returns `undefined` when empty.
 */
export function normalizeHaveSeqRanges(
  raw: Readonly<Record<string, readonly (number | readonly [number, number])[]>>,
): Record<string, Array<[number, number]>> | undefined {
  const keys = Object.keys(raw).filter(k => HEX_64.test(k)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const out: Record<string, Array<[number, number]>> = {};
  let devCount = 0;

  for (const devId of keys) {
    if (devCount >= VFS_HAVE_MAX_SEQ_RANGES_DEVICES) break;
    const list = raw[devId];
    if (!Array.isArray(list) || list.length === 0) continue;

    const pairs: Array<[number, number]> = [];
    for (const item of list) {
      if (typeof item === 'number') {
        if (Number.isSafeInteger(item) && item >= 1 && item <= VFS_MAX_SEQ) {
          pairs.push([item, item]);
        }
      } else if (Array.isArray(item) && item.length === 2) {
        const [from, to] = item;
        if (
          typeof from === 'number'
          && typeof to === 'number'
          && Number.isSafeInteger(from)
          && Number.isSafeInteger(to)
          && from >= 1
          && to >= from
          && to <= VFS_MAX_SEQ
        ) {
          pairs.push([from, to]);
        }
      }
    }
    if (pairs.length === 0) continue;

    pairs.sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
    const merged: Array<[number, number]> = [];
    for (const [from, to] of pairs) {
      const prev = merged[merged.length - 1];
      if (prev && from <= prev[1] + 1) {
        if (to > prev[1]) prev[1] = to;
      } else {
        if (merged.length >= VFS_HAVE_MAX_SEQ_RANGES_PER_DEVICE) break;
        merged.push([from, to]);
      }
    }
    if (merged.length > 0) {
      out[devId] = merged;
      devCount++;
    }
  }

  return devCount > 0 ? out : undefined;
}

/** O(log R) membership test for `seq` against a validated ascending non-overlapping `haveSeqRanges` list. */
export function isSeqInHaveRanges(
  seq: number,
  ranges?: ReadonlyArray<readonly [number, number]>,
): boolean {
  if (!ranges || ranges.length === 0) return false;
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const [from, to] = ranges[mid]!;
    if (seq < from) hi = mid - 1;
    else if (seq > to) lo = mid + 1;
    else return true;
  }
  return false;
}

export function isVfsHavePacket(value: unknown, roomId?: string): value is VfsHavePacket {
  if (!isPlainObject(value)) return false;
  if (value.kind !== 'vfs-have' || value.v !== VFS_PROTOCOL_VERSION) return false;
  if (!isValidRoomId(value.roomId, roomId)) return false;
  if (typeof value.deviceId !== 'string' || !HEX_64.test(value.deviceId)) return false;
  if (typeof value.frontierHash !== 'string' || !HEX_64.test(value.frontierHash)) return false;
  if (
    typeof value.latestEpoch !== 'number'
    || !Number.isInteger(value.latestEpoch)
    || value.latestEpoch < 0
    || value.latestEpoch > MAX_U32
  ) {
    return false;
  }
  if (!isPlainObject(value.heads)) return false;
  const headEntries = Object.entries(value.heads);
  if (headEntries.length > VFS_HAVE_MAX_HEADS) return false;
  for (const [k, seq] of headEntries) {
    if (!HEAD_KEY_RE.test(k)) return false;
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0 || seq > VFS_MAX_SEQ) return false;
  }
  if (value.haveSeqs !== undefined) {
    if (!isPlainObject(value.haveSeqs)) return false;
    const seqEntries = Object.entries(value.haveSeqs);
    if (seqEntries.length > VFS_HAVE_MAX_SEQS_DEVICES) return false;
    for (const [devId, seqs] of seqEntries) {
      if (!HEX_64.test(devId)) return false;
      if (!Array.isArray(seqs) || seqs.length === 0 || seqs.length > VFS_HAVE_MAX_SEQS_PER_DEVICE) return false;
      let prev = 0;
      for (const s of seqs) {
        if (typeof s !== 'number' || !Number.isSafeInteger(s) || s < 1 || s > VFS_MAX_SEQ) return false;
        if (s <= prev) return false;
        prev = s;
      }
    }
  }
  if (value.haveSeqRanges !== undefined) {
    if (!isPlainObject(value.haveSeqRanges)) return false;
    const rangeEntries = Object.entries(value.haveSeqRanges);
    if (rangeEntries.length > VFS_HAVE_MAX_SEQ_RANGES_DEVICES) return false;
    for (const [devId, ranges] of rangeEntries) {
      if (!HEX_64.test(devId)) return false;
      if (!Array.isArray(ranges) || ranges.length === 0 || ranges.length > VFS_HAVE_MAX_SEQ_RANGES_PER_DEVICE) {
        return false;
      }
      let prevTo = 0;
      for (const r of ranges) {
        if (!Array.isArray(r) || r.length !== 2) return false;
        const [from, to] = r;
        if (
          typeof from !== 'number'
          || typeof to !== 'number'
          || !Number.isSafeInteger(from)
          || !Number.isSafeInteger(to)
          || from < 1
          || to < from
          || to > VFS_MAX_SEQ
        ) {
          return false;
        }
        if (from <= prevTo) return false;
        prevTo = to;
      }
    }
  }
  if (value.cursor !== undefined && !isValidCursor(value.cursor)) return false;
  if (value.nodeId !== undefined && (typeof value.nodeId !== 'string' || !LOWER_UUID.test(value.nodeId))) {
    return false;
  }
  if (value.conflictIds !== undefined) {
    if (!Array.isArray(value.conflictIds) || value.conflictIds.length > VFS_HAVE_MAX_CONFLICT_IDS) return false;
    for (const digest of value.conflictIds) {
      if (typeof digest !== 'string' || !HEX_16.test(digest)) return false;
    }
  }
  if (value.missingEpochs !== undefined) {
    if (!Array.isArray(value.missingEpochs) || value.missingEpochs.length === 0
      || value.missingEpochs.length > VFS_HAVE_MAX_MISSING_EPOCHS) return false;
    let prevEpoch = 0;
    for (const e of value.missingEpochs) {
      if (typeof e !== 'number' || !Number.isInteger(e) || e <= prevEpoch || e >= value.latestEpoch) return false;
      prevEpoch = e;
    }
  }
  if (jsonUtf8Bytes(value) > VFS_OPS_MAX_BYTES) return false;
  return true;
}

export function isVfsOpsPacket(value: unknown, roomId?: string): value is VfsOpsPacket {
  if (!isPlainObject(value)) return false;
  if (value.kind !== 'vfs-ops' || value.v !== VFS_PROTOCOL_VERSION) return false;
  if (!isValidRoomId(value.roomId, roomId)) return false;
  if (typeof value.deviceId !== 'string' || !HEX_64.test(value.deviceId)) return false;
  if (typeof value.more !== 'boolean') return false;
  if (value.nextCursor !== undefined && !isValidCursor(value.nextCursor)) return false;
  if (
    value.retryAfterMs !== undefined
    && (
      typeof value.retryAfterMs !== 'number'
      || !Number.isSafeInteger(value.retryAfterMs)
      || value.retryAfterMs < 0
      || value.retryAfterMs > VFS_MAX_RETRY_AFTER_MS
    )
  ) {
    return false;
  }
  if (!Array.isArray(value.records) || value.records.length > VFS_OPS_MAX_RECORDS) return false;
  if (jsonUtf8Bytes(value) > VFS_OPS_MAX_BYTES) return false;
  for (const rec of value.records) {
    if (!isVfsRecordPacket(rec, value.roomId)) return false;
  }
  return true;
}

export function isVfsKeyEpochPacket(value: unknown, roomId?: string): value is VfsKeyEpochPacket {
  if (!isPlainObject(value)) return false;
  if (value.kind !== 'vfs-key-epoch' || value.v !== VFS_PROTOCOL_VERSION) return false;
  if (!isValidRoomId(value.roomId, roomId)) return false;
  if (!isValidKeyEpochHeaderShape(value.header)) return false;
  if (value.header.body.roomId !== value.roomId) return false;
  if (jsonUtf8Bytes(value) > VFS_KEY_PACKET_MAX_BYTES) return false;
  return true;
}

export function isVfsKeyWrapPacket(value: unknown, roomId?: string): value is VfsKeyWrapPacket {
  if (!isPlainObject(value)) return false;
  if (value.kind !== 'vfs-key-wrap' || value.v !== VFS_PROTOCOL_VERSION) return false;
  if (!isValidRoomId(value.roomId, roomId)) return false;
  if (!isValidKeyWrapChunkShape(value.chunk)) return false;
  if (value.chunk.body.roomId !== value.roomId) return false;
  if (jsonUtf8Bytes(value) > VFS_KEY_PACKET_MAX_BYTES) return false;
  return true;
}

export function isVfsKeyGrantPacket(value: unknown, roomId?: string): value is VfsKeyGrantPacket {
  if (!isPlainObject(value)) return false;
  if (value.kind !== 'vfs-key-grant' || value.v !== VFS_PROTOCOL_VERSION) return false;
  if (!isValidRoomId(value.roomId, roomId)) return false;
  if (!isValidKeyGrantPacketShape(value.grant)) return false;
  if (value.grant.body.roomId !== value.roomId) return false;
  for (const entry of value.grant.body.entries) {
    if (entry.header.body.roomId !== value.roomId) return false;
  }
  if (jsonUtf8Bytes(value) > VFS_KEY_PACKET_MAX_BYTES) return false;
  return true;
}

function isValidCidList(value: unknown, minLen: number, maxLen: number): value is string[] {
  if (!Array.isArray(value) || value.length < minLen || value.length > maxLen) return false;
  for (const cid of value) {
    if (typeof cid !== 'string' || !HEX_64.test(cid)) return false;
  }
  return true;
}

export function isVfsBlockWantPacket(value: unknown, roomId?: string): value is VfsBlockWantPacket {
  if (!isPlainObject(value)) return false;
  if (value.kind !== 'vfs-block-want' || value.v !== VFS_PROTOCOL_VERSION) return false;
  if (!isValidRoomId(value.roomId, roomId)) return false;
  if (value.deviceId !== undefined && (typeof value.deviceId !== 'string' || !HEX_64.test(value.deviceId))) {
    return false;
  }
  if (!isValidCidList(value.cids, 1, VFS_BLOCK_MAX_CIDS)) return false;
  if (jsonUtf8Bytes(value) > VFS_OPS_MAX_BYTES) return false;
  return true;
}

export function isVfsBlockHavePacket(value: unknown, roomId?: string): value is VfsBlockHavePacket {
  if (!isPlainObject(value)) return false;
  if (value.kind !== 'vfs-block-have' || value.v !== VFS_PROTOCOL_VERSION) return false;
  if (!isValidRoomId(value.roomId, roomId)) return false;
  if (value.deviceId !== undefined && (typeof value.deviceId !== 'string' || !HEX_64.test(value.deviceId))) {
    return false;
  }
  if (!isValidCidList(value.cids, 0, VFS_BLOCK_MAX_CIDS)) return false;
  if (jsonUtf8Bytes(value) > VFS_OPS_MAX_BYTES) return false;
  return true;
}

export function isVfsBlockChunkPacket(value: unknown, roomId?: string): value is VfsBlockChunkPacket {
  if (!isPlainObject(value)) return false;
  if (value.kind !== 'vfs-block-chunk' || value.v !== VFS_PROTOCOL_VERSION) return false;
  if (!isValidRoomId(value.roomId, roomId)) return false;
  if (value.deviceId !== undefined && (typeof value.deviceId !== 'string' || !HEX_64.test(value.deviceId))) {
    return false;
  }
  if (typeof value.cid !== 'string' || !HEX_64.test(value.cid)) return false;
  if (
    typeof value.totalBytes !== 'number'
    || !Number.isSafeInteger(value.totalBytes)
    || value.totalBytes < 0
    || value.totalBytes > VFS_BLOCK_MAX_TOTAL_BYTES
  ) {
    return false;
  }
  if (typeof value.offset !== 'number' || !Number.isSafeInteger(value.offset) || value.offset < 0) return false;
  if (typeof value.data !== 'string') return false;

  const maxB64Chars = Math.ceil(VFS_BLOCK_CHUNK_MAX_BYTES / 3) * 4;
  const decoded = decodeStrictBase64(value.data, maxB64Chars);
  if (!decoded || decoded.byteLength > VFS_BLOCK_CHUNK_MAX_BYTES) return false;

  if (value.totalBytes === 0) {
    if (value.offset !== 0 || decoded.byteLength !== 0) return false;
  } else {
    if (decoded.byteLength === 0 || value.offset + decoded.byteLength > value.totalBytes) return false;
  }
  return true;
}

export function isVfsPacket(value: unknown, roomId?: string): value is VfsPacket {
  if (!isPlainObject(value) || typeof value.kind !== 'string') return false;
  switch (value.kind) {
    case 'vfs-record':
      return isVfsRecordPacket(value, roomId);
    case 'vfs-have':
      return isVfsHavePacket(value, roomId);
    case 'vfs-ops':
      return isVfsOpsPacket(value, roomId);
    case 'vfs-key-epoch':
      return isVfsKeyEpochPacket(value, roomId);
    case 'vfs-key-wrap':
      return isVfsKeyWrapPacket(value, roomId);
    case 'vfs-key-grant':
      return isVfsKeyGrantPacket(value, roomId);
    case 'vfs-block-want':
      return isVfsBlockWantPacket(value, roomId);
    case 'vfs-block-chunk':
      return isVfsBlockChunkPacket(value, roomId);
    case 'vfs-block-have':
      return isVfsBlockHavePacket(value, roomId);
    default:
      return false;
  }
}

// ---------------------------------------------------------------------------
// Wire Packet Builders, Chunking & Deterministic Frontier Hash
// ---------------------------------------------------------------------------

export function wrapKeyEpochPacket(header: VfsKeyEpochHeader): VfsKeyEpochPacket {
  if (!isValidKeyEpochHeaderShape(header)) {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'Invalid VfsKeyEpochHeader for wire wrapping.');
  }
  return {
    kind: 'vfs-key-epoch',
    v: VFS_PROTOCOL_VERSION,
    roomId: header.body.roomId,
    header,
  };
}

export function wrapKeyWrapPacket(chunk: VfsKeyWrapChunk): VfsKeyWrapPacket {
  if (!isValidKeyWrapChunkShape(chunk)) {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'Invalid VfsKeyWrapChunk for wire wrapping.');
  }
  return {
    kind: 'vfs-key-wrap',
    v: VFS_PROTOCOL_VERSION,
    roomId: chunk.body.roomId,
    chunk,
  };
}

export function wrapKeyGrantPacket(grant: KeyringVfsKeyGrantPacket): VfsKeyGrantPacket {
  if (!isValidKeyGrantPacketShape(grant)) {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'Invalid VfsKeyGrantPacket for wire wrapping.');
  }
  return {
    kind: 'vfs-key-grant',
    v: VFS_PROTOCOL_VERSION,
    roomId: grant.body.roomId,
    grant,
  };
}

/**
 * Splits a delegated key grant across one or more independently signed `VfsKeyGrantPacket` wire
 * envelopes, each strictly `<= options.maxPacketBytes` (default `VFS_KEY_PACKET_MAX_BYTES = 18,000`).
 */
export async function buildKeyGrantPackets(
  keyring: Pick<VfsKeyring, 'createKeyGrantPackets'>,
  options: VfsCreateKeyGrantPacketsOptions,
): Promise<VfsKeyGrantPacket[]> {
  const grants = await keyring.createKeyGrantPackets(options);
  return grants.map(grant => wrapKeyGrantPacket(grant));
}

export type VfsOpsSkipReason = 'invalid' | 'oversize';

export type BuildSingleVfsOpsPageOptions = {
  /** Max UTF-8 JSON byte budget per `vfs-ops` page (default & max: `VFS_OPS_MAX_BYTES` = 14,000). */
  maxBytes?: number;
  /** Max records per `vfs-ops` page (default & max: `VFS_OPS_MAX_RECORDS` = 64). */
  maxRecords?: number;
  /** Optional cursor derivation for the page's last record when `hasMore` is `true`. */
  cursorOf?: (record: VfsRecordPacket) => string;
  /** Called whenever a malformed or single-record oversized entry is skipped instead of throwing. */
  onSkip?: (record: VfsRecordPacket, byteLength: number, reason: VfsOpsSkipReason) => void;
};

export type BuiltVfsOpsPage = {
  /** Built `VfsOpsPacket` (`undefined` when zero valid/fittable records were produced). */
  packet?: VfsOpsPacket;
  /** Records placed into this page (`[]` when empty). */
  entries: VfsRecordPacket[];
  /** `true` when at least one more valid/fittable record remains in `records` after this page. */
  hasMore: boolean;
  /** Count of invalid or oversized single records skipped while building this page. */
  skippedCount: number;
  /** Exact UTF-8 JSON byte length of `packet` (`0` when empty). */
  byteLength: number;
  /** Derived pagination cursor when `hasMore` is `true` and `cursorOf` was supplied. */
  nextCursor?: string;
};

export type ChunkVfsOpsOptions = {
  /** Max UTF-8 JSON byte budget per `vfs-ops` page (default & max: `VFS_OPS_MAX_BYTES` = 14,000). */
  maxBytes?: number;
  /** Max records per `vfs-ops` page (default & max: `VFS_OPS_MAX_RECORDS` = 64). */
  maxRecords?: number;
  /** Set `true` when additional unsent records remain beyond `records`. */
  hasMore?: boolean;
  /** Explicit cursor attached to the final page when `hasMore` is `true`. */
  nextCursor?: string;
  /** Optional cursor derivation for each page's last record when `more` is `true`. */
  cursorOf?: (record: VfsRecordPacket) => string;
  /** Called whenever a malformed or oversized single record is safely skipped instead of throwing. */
  onSkip?: (record: VfsRecordPacket, byteLength: number, reason: VfsOpsSkipReason) => void;
};

function safeRecordByteLength(record: unknown): number {
  try {
    const s = JSON.stringify(record);
    return s === undefined ? 0 : utf8Bytes(s).byteLength;
  } catch {
    return 0;
  }
}

function cursorOverheadBytes(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  return 14 + utf8Bytes(JSON.stringify(cursor)).byteLength; // `,"nextCursor":` (14 B) + JSON string
}

function validatePageBuilderArgs(
  roomId: string,
  deviceId: string,
  maxBytes: number,
  maxRecords: number,
  caller: string,
): void {
  if (!isValidRoomId(roomId)) {
    throw new VfsError('VFS_INVALID_KEY', `Invalid roomId for ${caller}.`);
  }
  if (typeof deviceId !== 'string' || !HEX_64.test(deviceId)) {
    throw new VfsError('VFS_INVALID_KEY', `Invalid deviceId for ${caller}.`);
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > VFS_OPS_MAX_BYTES) {
    throw new VfsError('VFS_LIMIT_EXCEEDED', `maxBytes must be in 1..${VFS_OPS_MAX_BYTES}.`);
  }
  if (!Number.isSafeInteger(maxRecords) || maxRecords <= 0 || maxRecords > VFS_OPS_MAX_RECORDS) {
    throw new VfsError('VFS_LIMIT_EXCEEDED', `maxRecords must be in 1..${VFS_OPS_MAX_RECORDS}.`);
  }
}

/**
 * Lazily consumes ONLY enough records from `records` to pack a single bounded `VfsOpsPacket` page
 * (`<= maxBytes` UTF-8 JSON bytes and `<= maxRecords` records) in O(page) work using exact
 * incremental UTF-8 byte accounting, peeking at most 1 valid record past the page to set `hasMore`.
 * Never throws on malformed or oversized single records — skips them and invokes `opts.onSkip`.
 */
export function buildSingleVfsOpsPage(
  roomId: string,
  deviceId: string,
  records: Iterable<VfsRecordPacket>,
  opts?: BuildSingleVfsOpsPageOptions,
): BuiltVfsOpsPage {
  const maxBytes = opts?.maxBytes ?? VFS_OPS_MAX_BYTES;
  const maxRecords = opts?.maxRecords ?? VFS_OPS_MAX_RECORDS;
  validatePageBuilderArgs(roomId, deviceId, maxBytes, maxRecords, 'buildSingleVfsOpsPage');

  const baseTrue = jsonUtf8Bytes({
    kind: 'vfs-ops',
    v: VFS_PROTOCOL_VERSION,
    roomId,
    deviceId,
    records: [],
    more: true,
  });
  const baseFalse = jsonUtf8Bytes({
    kind: 'vfs-ops',
    v: VFS_PROTOCOL_VERSION,
    roomId,
    deviceId,
    records: [],
    more: false,
  });

  const entries: VfsRecordPacket[] = [];
  let recordsBytes = 0;
  let hasMore = false;
  let skippedCount = 0;
  let lastCursor: string | undefined;

  for (const rec of records) {
    if (!isVfsRecordPacket(rec, roomId)) {
      skippedCount++;
      opts?.onSkip?.(rec, safeRecordByteLength(rec), 'invalid');
      continue;
    }

    const recBytes = jsonUtf8Bytes(rec);
    const cursorForRec = opts?.cursorOf ? opts.cursorOf(rec) : undefined;
    if (cursorForRec !== undefined && !isValidCursor(cursorForRec)) {
      throw new VfsError('VFS_INVALID_KEY', 'cursorOf returned an invalid VFS pagination cursor.');
    }
    const recCursorDelta = cursorOverheadBytes(cursorForRec);
    // Reserve worst-case frame overhead (`more: false` vs `more: true` + `nextCursor`) so finalizing never exceeds `maxBytes`.
    const worstSingleBase = Math.max(baseFalse, baseTrue + recCursorDelta);
    const singleBytes = worstSingleBase + recBytes;
    if (singleBytes > maxBytes) {
      skippedCount++;
      opts?.onSkip?.(rec, singleBytes, 'oversize');
      continue;
    }

    // If page is already full by record count, finding 1 more valid fittable record proves `hasMore = true`!
    if (entries.length >= maxRecords) {
      hasMore = true;
      break;
    }

    const nextRecordsBytes = entries.length === 0 ? recBytes : recordsBytes + 1 + recBytes;
    const tentativeTotal = worstSingleBase + nextRecordsBytes;
    if (tentativeTotal <= maxBytes) {
      entries.push(rec);
      recordsBytes = nextRecordsBytes;
      lastCursor = cursorForRec;
      continue;
    }

    // Current page already holds >= 1 record and `rec` is valid & fittable in the next page -> stop immediately!
    hasMore = true;
    break;
  }

  if (entries.length === 0) {
    return {
      entries: [],
      hasMore: false,
      skippedCount,
      byteLength: 0,
    };
  }

  const nextCursor = hasMore ? lastCursor : undefined;
  const packet: VfsOpsPacket = {
    kind: 'vfs-ops',
    v: VFS_PROTOCOL_VERSION,
    roomId,
    deviceId,
    records: entries,
    more: hasMore,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
  };
  const byteLength = (hasMore ? baseTrue : baseFalse) + cursorOverheadBytes(nextCursor) + recordsBytes;

  return {
    packet,
    entries,
    hasMore,
    skippedCount,
    byteLength,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
  };
}

/**
 * Splits `records` into bounded `VfsOpsPacket` pages in O(N) time using exact incremental UTF-8
 * byte accounting, strictly honoring BOTH `<= maxBytes` (default/max `14,000` UTF-8 JSON bytes)
 * and `<= maxRecords` (default/max `64` records/page).
 *
 * Never throws on an invalid or single-record oversized entry: skips it safely and calls `opts.onSkip`.
 */
export function chunkVfsOpsPages(
  roomId: string,
  deviceId: string,
  records: Iterable<VfsRecordPacket>,
  opts?: ChunkVfsOpsOptions,
): VfsOpsPacket[] {
  const maxBytes = opts?.maxBytes ?? VFS_OPS_MAX_BYTES;
  const maxRecords = opts?.maxRecords ?? VFS_OPS_MAX_RECORDS;
  validatePageBuilderArgs(roomId, deviceId, maxBytes, maxRecords, 'chunkVfsOpsPages');
  if (opts?.nextCursor !== undefined && !isValidCursor(opts.nextCursor)) {
    throw new VfsError('VFS_INVALID_KEY', 'Invalid nextCursor for chunkVfsOpsPages.');
  }

  const baseTrue = jsonUtf8Bytes({
    kind: 'vfs-ops',
    v: VFS_PROTOCOL_VERSION,
    roomId,
    deviceId,
    records: [],
    more: true,
  });
  const baseFalse = jsonUtf8Bytes({
    kind: 'vfs-ops',
    v: VFS_PROTOCOL_VERSION,
    roomId,
    deviceId,
    records: [],
    more: false,
  });
  const explicitTailCursorDelta = cursorOverheadBytes(opts?.nextCursor);

  type MeasuredRec = {
    rec: VfsRecordPacket;
    bytes: number;
    cursor?: string;
    cursorDelta: number;
  };

  // Pass 1: validate and measure each record ONCE in O(record size), skipping invalid/oversize records safely.
  const validRecs: MeasuredRec[] = [];
  for (const rec of records) {
    if (!isVfsRecordPacket(rec, roomId)) {
      opts?.onSkip?.(rec, safeRecordByteLength(rec), 'invalid');
      continue;
    }
    const bytes = jsonUtf8Bytes(rec);
    const cursor = opts?.cursorOf ? opts.cursorOf(rec) : undefined;
    if (cursor !== undefined && !isValidCursor(cursor)) {
      throw new VfsError('VFS_INVALID_KEY', 'cursorOf returned an invalid VFS pagination cursor.');
    }
    const cursorDelta = cursorOverheadBytes(cursor);
    const worstBase = Math.max(
      baseFalse,
      baseTrue + cursorDelta,
      (opts?.hasMore ? baseTrue : baseFalse) + explicitTailCursorDelta,
    );
    const singleBytes = worstBase + bytes;
    if (singleBytes > maxBytes) {
      opts?.onSkip?.(rec, singleBytes, 'oversize');
      continue;
    }
    validRecs.push({ rec, bytes, cursor, cursorDelta });
  }

  if (validRecs.length === 0) return [];

  // Pass 2: pack into pages in O(N) using exact incremental record byte totals (zero full-page re-stringify).
  const rawBatches: MeasuredRec[][] = [];
  let current: MeasuredRec[] = [];
  let currentRecBytes = 0;

  for (let i = 0; i < validRecs.length; i++) {
    const item = validRecs[i]!;
    const isLast = i === validRecs.length - 1;
    const tentativeMore = !isLast || Boolean(opts?.hasMore);
    const tentativeCursor = isLast
      ? (opts?.nextCursor ?? (opts?.hasMore ? item.cursor : undefined))
      : item.cursor;
    const tentativeBase = (tentativeMore ? baseTrue : baseFalse) + cursorOverheadBytes(tentativeCursor);
    const tentativeRecBytes = current.length === 0 ? item.bytes : currentRecBytes + 1 + item.bytes;

    if (current.length + 1 <= maxRecords && tentativeBase + tentativeRecBytes <= maxBytes) {
      current.push(item);
      currentRecBytes = tentativeRecBytes;
      continue;
    }

    if (current.length > 0) {
      rawBatches.push(current);
    }
    current = [item];
    currentRecBytes = item.bytes;
  }

  if (current.length > 0) {
    rawBatches.push(current);
  }

  return rawBatches.map((batch, idx) => {
    const isFinal = idx === rawBatches.length - 1;
    const more = !isFinal || Boolean(opts?.hasMore);
    const last = batch[batch.length - 1]!;
    const nextCursor = isFinal
      ? (opts?.nextCursor ?? (opts?.hasMore ? last.cursor : undefined))
      : last.cursor;
    return {
      kind: 'vfs-ops',
      v: VFS_PROTOCOL_VERSION,
      roomId,
      deviceId,
      records: batch.map(item => item.rec),
      more,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
    };
  });
}

/**
 * Computes an O(1) order- and duplicate-invariant SHA-256 hex digest over a room's set of
 * replicated record CIDs (`SHA-256("meshrooms-vfs-frontier-v1|" || sortedUniqueCids.join("\n"))`).
 */
export async function computeVfsFrontierHash(cids: Iterable<string>): Promise<string> {
  const unique = new Set<string>();
  for (const cid of cids) {
    if (typeof cid !== 'string' || !HEX_64.test(cid)) {
      throw new VfsError('VFS_INVALID_ENVELOPE', 'computeVfsFrontierHash requires 64-char lowercase hex CIDs.');
    }
    unique.add(cid);
  }
  const sorted = [...unique].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return sha256Hex(utf8Bytes(`${VFS_FRONTIER_HASH_DOMAIN}${sorted.join('\n')}`));
}
