/**
 * The shapes of the VFS wire packets (key epochs, key wraps, key grants, records, haves, ops), checked before anything else
 * is done with them. Kept apart from `keyring.ts`, `envelope.ts`, and `wire.ts` so `peers.ts` can validate and bound
 * pre-attach `vfs-*` frames synchronously without loading VFS encryption, pacing, or engine code on initial page load.
 */
import { base64ToBytes } from '../relay-crypto';
import type { VfsKeyEpochHeader, VfsKeyGrantPacket as KeyringVfsKeyGrantPacket, VfsKeyWrapChunk, VfsRevocationCutoff } from './keyring';
import type {
  VfsHavePacket,
  VfsKeyEpochPacket,
  VfsKeyGrantPacket,
  VfsKeyWrapPacket,
  VfsOpsPacket,
  VfsRecordObjKind,
  VfsRecordPacket,
} from './wire';
import {
  VFS_ENVELOPE_HEADER_BYTES,
  VFS_ENVELOPE_OVERHEAD_BYTES,
  VFS_ENVELOPE_VERSION,
  VFS_KEY_EPOCH_MAX_REVOCATION_CUTOFFS,
  VFS_KEY_PACKET_MAX_BYTES,
  VFS_KEY_WRAP_MAX_RECIPIENTS_PER_CHUNK,
  VFS_MAX_FRONTIER_MAP,
  VFS_MAX_LAMPORT,
  VFS_MAX_OPS_PER_RESPONSE,
  VFS_MAX_SEQ,
  VFS_OP_MAX_PLAINTEXT_BYTES,
  VFS_PROTOCOL_VERSION,
  VFS_REVOCATION_CUTOFF_MAX_CIDS,
  VFS_WIRE_CHUNK_CHARS,
  isVfsDocLogObjKind,
} from './constants';

export const HEX_64 = /^[a-f0-9]{64}$/;
export const MAX_U32 = 0xffff_ffff;
export const MAX_TIME = 8_640_000_000_000_000;

const LOWER_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HEX_16 = /^[a-f0-9]{16}$/;
const HEAD_KEY_RE = /^(?:[a-f0-9]{64}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}:[a-f0-9]{64})$/;
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const VFS_RECORD_MAX_ENV_B64_CHARS = Math.ceil((VFS_OP_MAX_PLAINTEXT_BYTES + VFS_ENVELOPE_OVERHEAD_BYTES) / 3) * 4;
const VFS_CURSOR_MAX_CHARS = 256;
const VFS_MAX_RETRY_AFTER_MS = 600_000;
const VFS_HAVE_MAX_SEQS_DEVICES = 64;
const VFS_HAVE_MAX_SEQS_PER_DEVICE = 128;
const VFS_HAVE_MAX_SEQ_RANGES_DEVICES = 64;
const VFS_HAVE_MAX_SEQ_RANGES_PER_DEVICE = 64;
const VFS_HAVE_MAX_CONFLICT_IDS = 128;
const VFS_HAVE_MAX_MISSING_EPOCHS = 16;
const utf8Encoder = /* @__PURE__ */ new TextEncoder();

export function isPlainObj(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export const ALLOWED_REVOCATION_CUTOFF_KEYS = /* @__PURE__ */ new Set([
  'seq',
  'lamport',
  'exactCids',
  'contiguousCidDigest',
  'extraCids',
]);

function isStrictSortedCidList(value: unknown, maxLen: number): value is string[] {
  if (!Array.isArray(value) || value.length > maxLen) return false;
  let prev = '';
  for (const cid of value) {
    if (typeof cid !== 'string' || !HEX_64.test(cid)) return false;
    if (prev !== '' && cid <= prev) return false;
    prev = cid;
  }
  return true;
}

export function isValidRevocationCutoffValue(value: unknown): value is VfsRevocationCutoff {
  if (!isPlainObj(value)) return false;
  for (const k of Object.keys(value)) {
    if (!ALLOWED_REVOCATION_CUTOFF_KEYS.has(k)) return false;
  }
  const seq = value.seq;
  const lamport = value.lamport;
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0 || seq > VFS_MAX_SEQ) return false;
  if (typeof lamport !== 'number' || !Number.isSafeInteger(lamport) || lamport < 0 || lamport > VFS_MAX_LAMPORT) return false;

  const hasExact = value.exactCids !== undefined;
  const hasDigest = value.contiguousCidDigest !== undefined;
  const hasExtra = value.extraCids !== undefined;
  if (hasExact && (hasDigest || hasExtra)) return false;

  if (hasExact && !isStrictSortedCidList(value.exactCids, VFS_REVOCATION_CUTOFF_MAX_CIDS)) return false;
  if (hasDigest && (typeof value.contiguousCidDigest !== 'string' || !HEX_64.test(value.contiguousCidDigest))) return false;
  if (hasExtra && !isStrictSortedCidList(value.extraCids, VFS_REVOCATION_CUTOFF_MAX_CIDS)) return false;
  return true;
}

function isValidRevocationCutoffsMap(value: unknown): value is Record<string, VfsRevocationCutoff> {
  if (!isPlainObj(value)) return false;
  const entries = Object.entries(value);
  if (entries.length > VFS_KEY_EPOCH_MAX_REVOCATION_CUTOFFS) return false;
  for (const [devId, cutoff] of entries) {
    if (!HEX_64.test(devId)) return false;
    if (!isValidRevocationCutoffValue(cutoff)) return false;
  }
  return true;
}

export function isValidKeyEpochHeaderShape(value: unknown): value is VfsKeyEpochHeader {
  if (!isPlainObj(value) || !isPlainObj(value.body) || typeof value.signature !== 'string' || value.signature.length !== 88) {
    return false;
  }
  const b = value.body;
  if (b.kind !== 'vfs-key-epoch' || b.v !== VFS_PROTOCOL_VERSION) return false;
  if (typeof b.roomId !== 'string' || b.roomId.length === 0 || b.roomId.length > 128) return false;
  if (typeof b.epoch !== 'number' || !Number.isInteger(b.epoch) || b.epoch < 1 || b.epoch > MAX_U32) return false;
  if (typeof b.prevEpochHash !== 'string') return false;
  if (b.epoch === 1 && b.prevEpochHash !== '') return false;
  if (b.epoch > 1 && !HEX_64.test(b.prevEpochHash)) return false;
  if (typeof b.rosterVersion !== 'number' || !Number.isInteger(b.rosterVersion) || b.rosterVersion < 1) return false;
  if (typeof b.hostDeviceId !== 'string' || !HEX_64.test(b.hostDeviceId)) return false;
  if (typeof b.at !== 'number' || !Number.isSafeInteger(b.at) || b.at <= 0 || b.at > MAX_TIME) return false;
  if (typeof b.epk !== 'string' || b.epk.length !== 88) return false;
  if (typeof b.keyCommit !== 'string' || !HEX_64.test(b.keyCommit)) return false;
  if (b.revocationCutoffs !== undefined && !isValidRevocationCutoffsMap(b.revocationCutoffs)) return false;
  if (b.canvasRevocationCutoffs !== undefined && !isValidRevocationCutoffsMap(b.canvasRevocationCutoffs)) return false;
  return true;
}

export function isValidKeyWrapChunkShape(value: unknown): value is VfsKeyWrapChunk {
  if (!isPlainObj(value) || !isPlainObj(value.body) || typeof value.signature !== 'string' || value.signature.length !== 88) {
    return false;
  }
  const b = value.body;
  if (b.kind !== 'vfs-key-wrap' || b.v !== VFS_PROTOCOL_VERSION) return false;
  if (typeof b.roomId !== 'string' || b.roomId.length === 0 || b.roomId.length > 128) return false;
  if (typeof b.epoch !== 'number' || !Number.isInteger(b.epoch) || b.epoch < 1 || b.epoch > MAX_U32) return false;
  if (typeof b.headerHash !== 'string' || !HEX_64.test(b.headerHash)) return false;
  if (typeof b.chunkIndex !== 'number' || !Number.isInteger(b.chunkIndex) || b.chunkIndex < 0) return false;
  if (typeof b.chunkCount !== 'number' || !Number.isInteger(b.chunkCount) || b.chunkCount < 1 || b.chunkIndex >= b.chunkCount) return false;
  if (typeof b.senderDeviceId !== 'string' || !HEX_64.test(b.senderDeviceId)) return false;
  if (!isPlainObj(b.wraps)) return false;
  const entries = Object.entries(b.wraps);
  if (entries.length === 0 || entries.length > VFS_KEY_WRAP_MAX_RECIPIENTS_PER_CHUNK) return false;
  for (const [devId, wrapped] of entries) {
    if (!HEX_64.test(devId) || typeof wrapped !== 'string' || wrapped.length === 0 || wrapped.length > 256) return false;
  }
  return true;
}

export function isValidKeyGrantPacketShape(value: unknown): value is KeyringVfsKeyGrantPacket {
  if (!isPlainObj(value) || !isPlainObj(value.body) || typeof value.signature !== 'string' || value.signature.length !== 88) {
    return false;
  }
  const b = value.body;
  if (b.kind !== 'vfs-key-grant' || b.v !== VFS_PROTOCOL_VERSION) return false;
  if (typeof b.roomId !== 'string' || b.roomId.length === 0 || b.roomId.length > 128) return false;
  if (typeof b.rosterVersion !== 'number' || !Number.isInteger(b.rosterVersion) || b.rosterVersion < 1) return false;
  if (typeof b.granterDeviceId !== 'string' || !HEX_64.test(b.granterDeviceId)) return false;
  if (typeof b.recipientDeviceId !== 'string' || !HEX_64.test(b.recipientDeviceId)) return false;
  if (typeof b.recipientEncVersion !== 'number' || !Number.isInteger(b.recipientEncVersion) || b.recipientEncVersion < 1) return false;
  if (typeof b.epk !== 'string' || b.epk.length !== 88) return false;
  if (typeof b.at !== 'number' || !Number.isSafeInteger(b.at) || b.at <= 0 || b.at > MAX_TIME) return false;
  if (!Array.isArray(b.entries) || b.entries.length === 0 || b.entries.length > 1024) return false;
  for (const entry of b.entries) {
    if (!isPlainObj(entry) || !isValidKeyEpochHeaderShape(entry.header)) return false;
    if (typeof entry.wrappedKey !== 'string' || entry.wrappedKey.length === 0 || entry.wrappedKey.length > 256) return false;
  }
  return true;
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
  return utf8Encoder.encode(JSON.stringify(value)).byteLength;
}

export function isVfsRecordPacket(value: unknown, roomId?: string): value is VfsRecordPacket {
  if (!isPlainObj(value)) return false;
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
  // Validate 40-byte VfsEnvelopeV1 header (`MVFS\x01`, matching objKind, flags=0, reserved=0, matching big-endian epoch).
  if (
    envBytes[0] !== 0x4d
    || envBytes[1] !== 0x56
    || envBytes[2] !== 0x46
    || envBytes[3] !== 0x53
    || envBytes[4] !== VFS_ENVELOPE_VERSION
    || envBytes[5] !== value.objKind
    || envBytes[6] !== 0x00
    || envBytes[7] !== 0x00
  ) {
    return false;
  }
  const envEpoch = new DataView(envBytes.buffer, envBytes.byteOffset, VFS_ENVELOPE_HEADER_BYTES).getUint32(8, false);
  return envEpoch === value.epoch;
}

export function isVfsHavePacket(value: unknown, roomId?: string): value is VfsHavePacket {
  if (!isPlainObj(value)) return false;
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
  if (!isPlainObj(value.heads)) return false;
  const headEntries = Object.entries(value.heads);
  if (headEntries.length > VFS_MAX_FRONTIER_MAP) return false;
  for (const [k, seq] of headEntries) {
    if (!HEAD_KEY_RE.test(k)) return false;
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0 || seq > VFS_MAX_SEQ) return false;
  }
  if (value.haveSeqs !== undefined) {
    if (!isPlainObj(value.haveSeqs)) return false;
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
    if (!isPlainObj(value.haveSeqRanges)) return false;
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
    if (
      !Array.isArray(value.missingEpochs)
      || value.missingEpochs.length === 0
      || value.missingEpochs.length > VFS_HAVE_MAX_MISSING_EPOCHS
    ) {
      return false;
    }
    let prevEpoch = 0;
    for (const e of value.missingEpochs) {
      if (typeof e !== 'number' || !Number.isInteger(e) || e <= prevEpoch || e >= value.latestEpoch) return false;
      prevEpoch = e;
    }
  }
  if (jsonUtf8Bytes(value) > VFS_WIRE_CHUNK_CHARS) return false;
  return true;
}

export function isVfsOpsPacket(value: unknown, roomId?: string): value is VfsOpsPacket {
  if (!isPlainObj(value)) return false;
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
  if (!Array.isArray(value.records) || value.records.length > VFS_MAX_OPS_PER_RESPONSE) return false;
  if (jsonUtf8Bytes(value) > VFS_WIRE_CHUNK_CHARS) return false;
  for (const rec of value.records) {
    if (!isVfsRecordPacket(rec, value.roomId)) return false;
  }
  return true;
}

export function isVfsKeyEpochPacket(value: unknown, roomId?: string): value is VfsKeyEpochPacket {
  if (!isPlainObj(value)) return false;
  if (value.kind !== 'vfs-key-epoch' || value.v !== VFS_PROTOCOL_VERSION) return false;
  if (!isValidRoomId(value.roomId, roomId)) return false;
  if (!isValidKeyEpochHeaderShape(value.header)) return false;
  if (value.header.body.roomId !== value.roomId) return false;
  if (jsonUtf8Bytes(value) > VFS_KEY_PACKET_MAX_BYTES) return false;
  return true;
}

export function isVfsKeyWrapPacket(value: unknown, roomId?: string): value is VfsKeyWrapPacket {
  if (!isPlainObj(value)) return false;
  if (value.kind !== 'vfs-key-wrap' || value.v !== VFS_PROTOCOL_VERSION) return false;
  if (!isValidRoomId(value.roomId, roomId)) return false;
  if (!isValidKeyWrapChunkShape(value.chunk)) return false;
  if (value.chunk.body.roomId !== value.roomId) return false;
  if (jsonUtf8Bytes(value) > VFS_KEY_PACKET_MAX_BYTES) return false;
  return true;
}

export function isVfsKeyGrantPacket(value: unknown, roomId?: string): value is VfsKeyGrantPacket {
  if (!isPlainObj(value)) return false;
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
