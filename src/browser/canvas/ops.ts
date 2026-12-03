/**
 * Batched Canvas Op Construction, Canonical Hashing, UUIDv5 Agent ID Derivation,
 * and VFS Envelope (`0x07 CanvasRecord`, `0x08 CanvasSnapshot`) Sealing/Opening (`src/browser/canvas/ops.ts`).
 *
 * Implements `internal/docs/design/canvas/01-model-and-protocol.md` §§3.3, 6.1, 6.3, 7.2.
 * Pure TypeScript + WebCrypto (zero Node-only deps).
 */

import { bytesToBase64, canonicalJson, canonicalize, type SignFn } from '../relay-crypto';
import {
  VFS_LEGACY_OP_MAX_PLAINTEXT_BYTES,
  VfsError,
  VfsObjKind,
} from '../vfs/constants';
import {
  bytesToHex,
  decodeSignedVfsPayload,
  encodeSignedVfsPayload,
  opBindingKey,
  openVfsEnvelope,
  sealVfsEnvelope,
  sha256Bytes,
  sha256Hex,
  signVfsPayload,
  utf8Bytes,
  verifyVfsPayload,
  type VfsSignedPayload,
} from '../vfs/envelope';
import { sha256Hex as sha256HexSync } from '../vfs/fuguemax';
import {
  CANVAS_OP_MAX_PLAINTEXT_BYTES,
  CANVAS_OP_MAX_SUBOPS,
  CANVAS_OP_WIRE_MAX_PLAINTEXT_BYTES,
  CANVAS_PROTOCOL_VERSION,
} from './constants';
import type {
  CanvasCommitBody,
  CanvasOpBody,
  CanvasRecordBody,
  CanvasSharedSnapshotManifest,
  CanvasSubOp,
} from './types';

const LOWER_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HEX_64 = /^[a-f0-9]{64}$/;
const CANVAS_OBJ_BIND_DOMAIN = 'meshrooms-canvas-obj-v1|';
const CANVAS_ID_BIND_DOMAIN = 'meshrooms-canvas-id-v1|';
export const CANVAS_ID_SALT_MAX_CHARS = 96;

function sha256HexToUuidV5(digestHex: string): string {
  const b = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    b[i] = parseInt(digestHex.slice(i * 2, i * 2 + 2), 16);
  }
  b[6] = (b[6]! & 0x0f) | 0x50; // version 5
  b[8] = (b[8]! & 0x3f) | 0x80; // RFC 4122/9562 variant
  const hex = bytesToHex(b);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Derives a cryptographically creator-bound object UUID (`01` §5.5, R2-B1):
 * `UUIDv5(SHA-256("meshrooms-canvas-obj-v1|" || memberId || "|" || salt))`.
 */
export function deriveCreatorBoundObjectId(memberId: string, salt: string): string {
  if (typeof memberId !== 'string' || memberId.length === 0 || memberId.includes('|')) {
    throw new VfsError('VFS_INVALID_KEY', 'Invalid memberId for creator-bound object ID.');
  }
  if (typeof salt !== 'string' || salt.length === 0 || salt.length > CANVAS_ID_SALT_MAX_CHARS) {
    throw new VfsError('VFS_INVALID_KEY', `Invalid object ID salt (1..${CANVAS_ID_SALT_MAX_CHARS} chars).`);
  }
  return sha256HexToUuidV5(sha256HexSync(`${CANVAS_OBJ_BIND_DOMAIN}${memberId}|${salt}`));
}

/**
 * Derives a cryptographically creator-bound canvas UUID (`01` §5.5, R2-B1 / R2-S2):
 * `UUIDv5(SHA-256("meshrooms-canvas-id-v1|" || memberId || "|" || salt))`.
 */
export function deriveCreatorBoundCanvasId(memberId: string, salt: string): string {
  if (typeof memberId !== 'string' || memberId.length === 0 || memberId.includes('|')) {
    throw new VfsError('VFS_INVALID_KEY', 'Invalid memberId for creator-bound canvas ID.');
  }
  if (typeof salt !== 'string' || salt.length === 0 || salt.length > CANVAS_ID_SALT_MAX_CHARS) {
    throw new VfsError('VFS_INVALID_KEY', `Invalid canvas ID salt (1..${CANVAS_ID_SALT_MAX_CHARS} chars).`);
  }
  return sha256HexToUuidV5(sha256HexSync(`${CANVAS_ID_BIND_DOMAIN}${memberId}|${salt}`));
}

/** Verifies that `id` was derived from `(memberId, salt)` for a `new` sub-op (`01` §5.5). */
export function verifyCreatorBoundObjectId(id: string, memberId: string, salt: unknown): boolean {
  if (typeof salt !== 'string' || salt.length === 0 || salt.length > CANVAS_ID_SALT_MAX_CHARS) return false;
  if (typeof id !== 'string' || !LOWER_UUID.test(id)) return false;
  if (typeof memberId !== 'string' || memberId.length === 0 || memberId.includes('|')) return false;
  return deriveCreatorBoundObjectId(memberId, salt) === id;
}

/** Verifies that `canvasId` was derived from `(memberId, salt)` for a `canvas` creation sub-op (`01` §5.5). */
export function verifyCreatorBoundCanvasId(canvasId: string, memberId: string, salt: unknown): boolean {
  if (typeof salt !== 'string' || salt.length === 0 || salt.length > CANVAS_ID_SALT_MAX_CHARS) return false;
  if (typeof canvasId !== 'string' || !LOWER_UUID.test(canvasId)) return false;
  if (typeof memberId !== 'string' || memberId.length === 0 || memberId.includes('|')) return false;
  return deriveCreatorBoundCanvasId(memberId, salt) === canvasId;
}

/**
 * Deterministic UUIDv5-style (SHA-256 RFC 9562 v5-compatible) object ID derivation for agent calls (`01` §3.3):
 * When `memberId` is supplied, returns a creator-bound ID matching `deriveCreatorBoundObjectId(memberId, `${requestId}:${index}`)`.
 */
export async function deriveAgentObjectId(requestId: string, index: number, memberId?: string): Promise<string> {
  const ns = requestId.toLowerCase();
  if (!LOWER_UUID.test(ns)) {
    throw new VfsError('VFS_INVALID_KEY', `Invalid requestId UUID: "${requestId}"`);
  }
  if (!Number.isInteger(index) || index < 0) {
    throw new VfsError('VFS_INVALID_KEY', `Invalid agent object index: ${index}`);
  }
  if (memberId !== undefined) {
    return deriveCreatorBoundObjectId(memberId, `${ns}:${index}`);
  }
  const digest = await sha256Bytes(utf8Bytes(`meshrooms-canvas-objid-v1|${ns}|${index}`));
  const b = new Uint8Array(digest.subarray(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x50; // version 5
  b[8] = (b[8]! & 0x3f) | 0x80; // RFC 4122/9562 variant
  const hex = bytesToHex(b);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Splits a list of `CanvasSubOp`s into wire-safe batches obeying BOTH:
 * - `<= 64` sub-ops per batch (`CANVAS_OP_MAX_SUBOPS`), AND
 * - serialized signed-envelope plaintext `<= maxPlaintextBytes` (default `9 KiB` so every wire
 *   record fits strictly inside a `14,000`-char `canvas-ops` page; hard cap `<= 12 KiB`).
 */
export function splitSubOpsIntoBatches(
  subs: readonly CanvasSubOp[],
  options?: {
    /** Estimated overhead for CanvasOpBody header + signature wrapper (default 768 B). */
    headerOverheadBytes?: number;
    maxSubOps?: number;
    maxPlaintextBytes?: number;
  },
): CanvasSubOp[][] {
  if (subs.length === 0) return [];
  const maxSubOps = Math.min(CANVAS_OP_MAX_SUBOPS, Math.max(1, options?.maxSubOps ?? CANVAS_OP_MAX_SUBOPS));
  const maxBytes = Math.min(
    CANVAS_OP_MAX_PLAINTEXT_BYTES,
    Math.max(1024, options?.maxPlaintextBytes ?? CANVAS_OP_WIRE_MAX_PLAINTEXT_BYTES),
  );
  const overhead = options?.headerOverheadBytes ?? 768;
  const budget = Math.max(512, maxBytes - overhead);

  const batches: CanvasSubOp[][] = [];
  let current: CanvasSubOp[] = [];
  let currentBytes = 2; // "[]"

  for (const sub of subs) {
    const subBytes = utf8Bytes(canonicalJson(sub)).byteLength + 1;
    if (subBytes + overhead > maxBytes) {
      throw new VfsError(
        'VFS_LIMIT_EXCEEDED',
        `Single canvas sub-op (${subBytes} B) exceeds max op plaintext budget (${budget} B).`,
      );
    }
    if (current.length > 0 && (current.length >= maxSubOps || currentBytes + subBytes > budget)) {
      batches.push(current);
      current = [];
      currentBytes = 2;
    }
    current.push(sub);
    currentBytes += subBytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** Validates basic structural invariants of a decoded `CanvasOpBody` or `CanvasCommitBody`. */
export function validateCanvasRecordBody(body: unknown, expectedRoomId?: string): body is CanvasRecordBody {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const b = body as Record<string, unknown>;
  if (b.v !== CANVAS_PROTOCOL_VERSION) return false;
  if (b.kind !== 'canvas-op' && b.kind !== 'canvas-commit') return false;
  if (typeof b.roomId !== 'string' || !LOWER_UUID.test(b.roomId)) return false;
  if (expectedRoomId !== undefined && b.roomId !== expectedRoomId) return false;
  if (typeof b.canvasId !== 'string' || !LOWER_UUID.test(b.canvasId)) return false;
  if (typeof b.opId !== 'string' || b.opId.length === 0 || b.opId.length > 128) return false;
  if (typeof b.deviceId !== 'string' || !HEX_64.test(b.deviceId)) return false;
  if (typeof b.memberId !== 'string' || !LOWER_UUID.test(b.memberId)) return false;
  if (typeof b.epoch !== 'number' || !Number.isInteger(b.epoch) || b.epoch < 1) return false;
  if (typeof b.seq !== 'number' || !Number.isSafeInteger(b.seq) || b.seq < 1) return false;
  if (typeof b.lamport !== 'number' || !Number.isSafeInteger(b.lamport) || b.lamport < 1) return false;
  if (typeof b.at !== 'number' || !Number.isSafeInteger(b.at) || b.at < 0) return false;

  if (b.kind === 'canvas-op') {
    if (!Array.isArray(b.subs) || b.subs.length < 1 || b.subs.length > CANVAS_OP_MAX_SUBOPS) return false;
    if (b.gesture !== undefined && (typeof b.gesture !== 'string' || b.gesture.length === 0 || b.gesture.length > 128)) {
      return false;
    }
    if (b.basis !== undefined) {
      if (!b.basis || typeof b.basis !== 'object' || Array.isArray(b.basis)) return false;
      for (const [k, v] of Object.entries(b.basis as Record<string, unknown>)) {
        if (!LOWER_UUID.test(k) || typeof v !== 'string' || v.length > 64) return false;
      }
    }
    return true;
  }

  // canvas-commit
  if (typeof b.commitId !== 'string' || !LOWER_UUID.test(b.commitId)) return false;
  if (!Array.isArray(b.parentCommits) || b.parentCommits.some(p => typeof p !== 'string' || !LOWER_UUID.test(p))) {
    return false;
  }
  if (!b.frontier || typeof b.frontier !== 'object' || Array.isArray(b.frontier)) return false;
  if (!b.counts || typeof b.counts !== 'object' || Array.isArray(b.counts)) return false;
  const counts = b.counts as Record<string, unknown>;
  if (
    typeof counts.added !== 'number'
    || typeof counts.changed !== 'number'
    || typeof counts.removed !== 'number'
  ) {
    return false;
  }
  return true;
}

export type CanvasEnvelopeSealer = (params: {
  epoch: number;
  objKind: typeof VfsObjKind.CanvasRecord | typeof VfsObjKind.CanvasSnapshot;
  plaintext: Uint8Array;
  bindingKey: string;
}) => Promise<{ bytes: Uint8Array<ArrayBuffer>; cid: string; opHash?: string }>;

export type CanvasEnvelopeOpener = (params: {
  epoch: number;
  objKind: typeof VfsObjKind.CanvasRecord | typeof VfsObjKind.CanvasSnapshot;
  bytes: Uint8Array;
  bindingKey: string;
  expectedCid?: string;
  maxPlaintextBytes?: number;
}) => Promise<{ plaintext: Uint8Array<ArrayBuffer>; cid: string; opHash?: string; epoch: number }>;

/**
 * Signs a canonical `CanvasOpBody` or `CanvasCommitBody` with low-S P-256 ECDSA and seals it into
 * a deterministic `VfsEnvelopeV1` with `objKind = 0x07` (`VfsObjKind.CanvasRecord`, `01` §6.1).
 */
export async function sealCanvasRecord<T extends CanvasRecordBody>(options: {
  body: T;
  roomKey?: Uint8Array;
  sealEnvelope?: CanvasEnvelopeSealer;
  sign: SignFn;
}): Promise<{
  bytes: Uint8Array<ArrayBuffer>;
  envB64: string;
  cid: string;
  opHash: string;
  signed: VfsSignedPayload<T>;
}> {
  if (!validateCanvasRecordBody(options.body)) {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'Invalid CanvasRecordBody structure.');
  }
  const signed = await signVfsPayload(options.body, options.sign);
  const plaintext = encodeSignedVfsPayload(signed);
  const bindingKey = opBindingKey(options.body.deviceId, options.body.seq, options.body.opId);
  const sealed = options.sealEnvelope
    ? await options.sealEnvelope({
        epoch: options.body.epoch,
        objKind: VfsObjKind.CanvasRecord,
        plaintext,
        bindingKey,
      })
    : await sealVfsEnvelope({
        roomId: options.body.roomId,
        epoch: options.body.epoch,
        objKind: VfsObjKind.CanvasRecord,
        key: options.roomKey!,
        plaintext,
        bindingKey,
      });
  return {
    bytes: sealed.bytes,
    envB64: bytesToBase64(sealed.bytes),
    cid: sealed.cid,
    opHash: sealed.opHash!,
    signed,
  };
}

/**
 * Opens, verifies AAD / deterministic `(salt16, iv)` / canonical JSON / low-S ECDSA signature,
 * and checks outer-vs-inner metadata binding for a `0x07 CanvasRecord` envelope (`01` §6.1).
 */
export async function openCanvasRecord(options: {
  bytes: Uint8Array;
  roomId: string;
  expectedCanvasId?: string;
  expectedEpoch?: number;
  expectedDeviceId: string;
  expectedSeq: number;
  expectedOpId: string;
  expectedCid?: string;
  roomKey?: Uint8Array;
  openEnvelope?: CanvasEnvelopeOpener;
  signerPublicKey: string;
  signerMemberId: string;
}): Promise<{
  body: CanvasRecordBody;
  signature: string;
  cid: string;
  opHash: string;
}> {
  const bindingKey = opBindingKey(options.expectedDeviceId, options.expectedSeq, options.expectedOpId);
  const opened = options.openEnvelope
    ? await options.openEnvelope({
        epoch: options.expectedEpoch!,
        objKind: VfsObjKind.CanvasRecord,
        bytes: options.bytes,
        bindingKey,
        expectedCid: options.expectedCid,
        maxPlaintextBytes: VFS_LEGACY_OP_MAX_PLAINTEXT_BYTES,
      })
    : await openVfsEnvelope({
        bytes: options.bytes,
        roomId: options.roomId,
        key: options.roomKey!,
        bindingKey,
        expectedObjKind: VfsObjKind.CanvasRecord,
        expectedEpoch: options.expectedEpoch,
        expectedCid: options.expectedCid,
        maxPlaintextBytes: VFS_LEGACY_OP_MAX_PLAINTEXT_BYTES,
      }).then(res => ({
        plaintext: res.plaintext,
        cid: res.cid,
        opHash: res.opHash,
        epoch: res.header.epoch,
      }));

  const signed = decodeSignedVfsPayload<CanvasRecordBody>(opened.plaintext);
  if (!validateCanvasRecordBody(signed.body, options.roomId)) {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'Decrypted CanvasRecordBody failed validation.');
  }
  if (signed.body.deviceId !== options.expectedDeviceId) {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'Canvas record inner deviceId mismatch.');
  }
  if (signed.body.memberId !== options.signerMemberId) {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'Canvas record inner memberId does not match roster signer.');
  }
  if (signed.body.seq !== options.expectedSeq) {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'Canvas record inner seq mismatch.');
  }
  if (signed.body.opId !== options.expectedOpId) {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'Canvas record inner opId mismatch.');
  }
  if (signed.body.epoch !== opened.epoch) {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'Canvas record inner epoch does not match envelope header.');
  }
  if (options.expectedCanvasId !== undefined && signed.body.canvasId !== options.expectedCanvasId) {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'Canvas record inner canvasId mismatch.');
  }

  const sigOk = await verifyVfsPayload(signed, options.signerPublicKey);
  if (!sigOk) {
    throw new VfsError('VFS_INVALID_SIGNATURE', 'Invalid P-256 signature on CanvasRecord.');
  }

  return {
    body: signed.body,
    signature: signed.signature,
    cid: opened.cid,
    opHash: opened.opHash!,
  };
}

/**
 * Signs and seals a shared snapshot manifest (`0x08 CanvasSnapshot`, random salt & IV under `RK_e`, `01` §6.1, §7.2).
 */
export async function sealCanvasSnapshotManifest(options: {
  manifest: CanvasSharedSnapshotManifest;
  roomKey?: Uint8Array;
  sealEnvelope?: CanvasEnvelopeSealer;
  sign: SignFn;
}): Promise<{
  bytes: Uint8Array<ArrayBuffer>;
  cid: string;
  signed: VfsSignedPayload<CanvasSharedSnapshotManifest>;
}> {
  const signed = await signVfsPayload(canonicalize(options.manifest), options.sign);
  const plaintext = encodeSignedVfsPayload(signed);
  const sealed = options.sealEnvelope
    ? await options.sealEnvelope({
        epoch: options.manifest.epoch,
        objKind: VfsObjKind.CanvasSnapshot,
        plaintext,
        bindingKey: options.manifest.canvasId,
      })
    : await sealVfsEnvelope({
        roomId: options.manifest.roomId,
        epoch: options.manifest.epoch,
        objKind: VfsObjKind.CanvasSnapshot,
        key: options.roomKey!,
        plaintext,
        bindingKey: options.manifest.canvasId,
      });
  return { bytes: sealed.bytes, cid: sealed.cid, signed };
}

/** Opens and verifies a signed `0x08 CanvasSnapshot` manifest. */
export async function openCanvasSnapshotManifest(options: {
  bytes: Uint8Array;
  roomId: string;
  canvasId: string;
  epoch?: number;
  roomKey?: Uint8Array;
  openEnvelope?: CanvasEnvelopeOpener;
  signerPublicKey: string;
  signerMemberId: string;
  expectedCid?: string;
}): Promise<{
  manifest: CanvasSharedSnapshotManifest;
  signature: string;
  cid: string;
}> {
  const opened = options.openEnvelope
    ? await options.openEnvelope({
        epoch: options.epoch!,
        objKind: VfsObjKind.CanvasSnapshot,
        bytes: options.bytes,
        bindingKey: options.canvasId,
        expectedCid: options.expectedCid,
      })
    : await openVfsEnvelope({
        bytes: options.bytes,
        roomId: options.roomId,
        key: options.roomKey!,
        bindingKey: options.canvasId,
        expectedObjKind: VfsObjKind.CanvasSnapshot,
        expectedCid: options.expectedCid,
      }).then(res => ({
        plaintext: res.plaintext,
        cid: res.cid,
        epoch: res.header.epoch,
      }));
  const signed = decodeSignedVfsPayload<CanvasSharedSnapshotManifest>(opened.plaintext);
  const m = signed.body;
  if (
    !m
    || m.v !== CANVAS_PROTOCOL_VERSION
    || m.kind !== 'canvas-snapshot'
    || m.roomId !== options.roomId
    || m.canvasId !== options.canvasId
    || m.memberId !== options.signerMemberId
    || m.epoch !== opened.epoch
  ) {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'Invalid CanvasSnapshot manifest metadata.');
  }
  const ok = await verifyVfsPayload(signed, options.signerPublicKey);
  if (!ok) {
    throw new VfsError('VFS_INVALID_SIGNATURE', 'Invalid P-256 signature on CanvasSnapshot manifest.');
  }
  return { manifest: m, signature: signed.signature, cid: opened.cid };
}

/** Computes canonical op hash of a signed payload (helper for unit/fuzz tests). */
export async function computeCanvasOpHash(body: CanvasRecordBody, signature: string): Promise<string> {
  return sha256Hex(encodeSignedVfsPayload({ body: canonicalize(body), signature }));
}
