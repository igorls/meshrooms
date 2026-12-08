/**
 * The shapes of the VFS key packets (key epochs, key wraps, key grants), checked before anything else is done with them.
 * Kept apart from the key ring (keyring.ts, which re-exports them) so that the room's packet routing (wire.ts, on the first
 * page load) checks a packet's shape without loading the key ring, which only the document engine uses.
 */
import type { VfsKeyEpochHeader, VfsKeyGrantPacket, VfsKeyWrapChunk, VfsRevocationCutoff } from './keyring';
import {
  VFS_KEY_EPOCH_MAX_REVOCATION_CUTOFFS,
  VFS_KEY_WRAP_MAX_RECIPIENTS_PER_CHUNK,
  VFS_MAX_LAMPORT,
  VFS_MAX_SEQ,
  VFS_PROTOCOL_VERSION,
  VFS_REVOCATION_CUTOFF_MAX_CIDS,
} from './constants';

export const HEX_64 = /^[a-f0-9]{64}$/;
export const MAX_U32 = 0xffff_ffff;
export const MAX_TIME = 8_640_000_000_000_000;

export function isPlainObj(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export const ALLOWED_REVOCATION_CUTOFF_KEYS = new Set([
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

export function isValidKeyGrantPacketShape(value: unknown): value is VfsKeyGrantPacket {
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
