/**
 * Unified Persistent Room VFS Engine (`VfsRoomEngine`) (`docs/flows/room-vfs.md`).
 *
 * Runtime-agnostic across `MemoryVfsStore`, `IndexedDbVfsStore`, `WormDbFfiVfsStore`,
 * and `BunFileVfsStore` — pure TypeScript + WebCrypto with zero Node/Bun-only imports.
 *
 * Responsibilities:
 * - Room Key-Epoch Ring (`VfsKeyring`) persistence (`vfsEpochKey`), host-only Epoch-1 bootstrap
 *   and forward rotation, buffered key-epoch/wrap assembly, and offline-host human key grants.
 * - Encrypted replicated document CRUD (`createDoc`, `writeDoc`, `patchDoc`, `revertDoc`,
 *   `deleteDoc`, `restoreDoc`, `readDoc`, `listDocs`, `history`, `diff`) over FugueMax CRDT,
 *   deterministic `VfsTreeOpBody` folding with `conflictPath` collision convergence, Decision 4
 *   soft-delete permissions, `requestId` idempotency, and `writeBeforePublish` crash ordering.
 * - P2P anti-entropy (`buildHave`, `handleHave`, `acceptRecord`, `acceptOps`) with O(1)
 *   `frontierHash`, bounded `<= 14 KB` / `<= 64` op pages, P-256 signature & revoked-device
 *   verification, periodic device-sealed `snap:*` checkpoints, and passive `VfsChangeEvent` feed.
 */

import { base64, encode, verify } from '../protocol';
import { canDeviceAdminRoster } from '../roster-trust';
import {
  base64ToBytes,
  bytesToBase64,
  canonicalJson,
  canonicalize,
  type RosterEntry,
  type SignFn,
  type SignedRoster,
} from '../relay-crypto';
import {
  VFS_DOC_HARD_LIMIT_BYTES,
  VFS_DOC_SOFT_LIMIT_BYTES,
  VFS_KEY_PACKET_MAX_BYTES,
  VFS_KEY_WRAP_SIG_DOMAIN,
  VFS_LEGACY_OP_MAX_PLAINTEXT_BYTES,
  VFS_MAX_DOCS_MVP,
  VFS_MAX_DOCS_PER_MEMBER,
  VFS_MAX_LAMPORT,
  VFS_MAX_LAMPORT_JUMP,
  VFS_MAX_PENDING_OPS_GLOBAL,
  VFS_MAX_PENDING_OPS_PER_MEMBER,
  VFS_MAX_RECEIPTS_PER_ACTOR,
  VFS_MAX_SEQ,
  VFS_MAX_SEQ_JUMP,
  VFS_OP_COMPACTION_CEILING,
  VFS_PENDING_OP_TTL_MS,
  VFS_PROTOCOL_VERSION,
  VFS_REVOCATION_CUTOFF_MAX_CIDS,
  VFS_ROOT_DIR_ID,
  VFS_SNAP_EVERY_BYTES,
  VFS_SNAP_EVERY_OPS,
  VfsError,
  VfsObjKind,
  vfsCommitKey,
  vfsEpochKey,
  vfsMetaKey,
  vfsNodeHeadKey,
  vfsObjKey,
  vfsOpKey,
  vfsReqKey,
  vfsRoomPrefix,
  vfsSnapKey,
  vfsSnapPrefix,
} from './constants';
import {
  deriveVfsDeviceSealKey,
  openSignedVfsOp,
  openVfsEnvelope,
  sealSignedVfsOp,
  sealVfsEnvelope,
  sha256Hex,
  utf8Bytes,
  type VfsSignedOpHeaderFields,
} from './envelope';
import {
  FugueMaxDoc,
  computeDocOpHash,
  computeFrontierRev,
  validateTextScalars,
  type FugueApplyOptions,
  type FugueCheckpoint,
  type FugueExpiredPendingOp,
  type FugueLocalOpMeta,
  type VfsAuthorStamp,
  type VfsDocOpBody,
} from './fuguemax';
import {
  VfsKeyring,
  type VfsTurnMarks,
  computeRevocationPrefixCidDigest,
  coveringRevocationCutoff,
  inferCurrentHostFromVersion,
  isRecordAllowedByRevocationCutoff,
  isValidKeyEpochHeaderShape,
  judgeByRevocationCutoffs,
  isValidKeyGrantPacketShape,
  isValidKeyWrapChunkShape,
  hashEpochHeaderBody,
  openEpochEntryFromStorage,
  resolvePriorHostPublicKey,
  sealEpochRecordForStorage,
  verifyKeyEpochHeader,
  type VfsEpochRecord,
  type VfsKeyEpochHeader,
  type VfsKeyGrantPacket as KeyringVfsKeyGrantPacket,
  type VfsKeyWrapChunk,
  type VfsKeyringSyncState,
  type VfsRevocationCutoff,
  type VfsRevocationCutoffRecord,
  type VfsTrustedPriorHosts,
} from './keyring';
import {
  VfsEditCoalescer,
  type VfsFlushReason,
  type VfsTransportMode,
} from './pacing';
import {
  VfsConflictError,
  detectConcurrentEditsDuringRevert,
  type ConcurrentEditDuringRevert,
  type VfsEditHunk,
} from './patch-errors';
import {
  conflictPath,
  foldVfsPath,
  normalizeVfsPath,
  utf8ByteLength,
} from './path';
import {
  validateVfsRoomId,
  writeBeforePublish,
  type VfsRoomStore,
} from './store';
import {
  VFS_HAVE_MAX_CONFLICT_IDS,
  VFS_HAVE_MAX_HEADS,
  VFS_HAVE_MAX_MISSING_EPOCHS,
  VFS_OPS_MAX_BYTES,
  VFS_OPS_MAX_RECORDS,
  VFS_RECORD_MAX_ENV_B64_CHARS,
  buildKeyGrantPackets,
  buildSingleVfsOpsPage,
  computeVfsFrontierHash,
  decodeVfsRecordEnvelope,
  isSeqInHaveRanges,
  isVfsHavePacket,
  isVfsKeyEpochPacket,
  isVfsKeyGrantPacket,
  isVfsKeyWrapPacket,
  isVfsOpsPacket,
  isVfsRecordPacket,
  normalizeHaveSeqRanges,
  normalizeHaveSeqs,
  wrapKeyEpochPacket,
  wrapKeyGrantPacket,
  wrapKeyWrapPacket,
  type VfsHavePacket,
  type VfsKeyEpochPacket,
  type VfsKeyGrantPacket,
  type VfsKeyWrapPacket,
  type VfsOpsPacket,
  type VfsOpsSkipReason,
  type VfsRecordObjKind,
  type VfsRecordPacket,
} from './wire';

const LOWER_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HEX_64 = /^[a-f0-9]{64}$/;
const MAX_PENDING_KEY_HEADERS = 32;
const MAX_PENDING_WRAP_CHUNKS_PER_HEADER = 64;
const MAX_CHANGE_FEED_EVENTS = 256;
/** Max newly revoked devices packed into a single rotated epoch header (R2-B5). */
const VFS_ROTATION_CUTOFF_BATCH_MAX = 64;
/**
 * Headroom below `VFS_KEY_PACKET_MAX_BYTES` when sizing a rotated epoch header. A newcomer's key grant
 * carries the whole header plus the grant's own envelope, wrapped key and signature (about 640 B for
 * one epoch), and a single epoch can't be split across grants, so the header must leave room for that.
 */
const VFS_ROTATION_PACKET_HEADROOM_BYTES = 1_536;
const PLACEHOLDER_SIG_88 = 'A'.repeat(88);
const PLACEHOLDER_EPK_88 = 'B'.repeat(88);
const PLACEHOLDER_HEX_64 = '0'.repeat(64);
/** Max total `haveSeqs` integers emitted alongside `haveSeqRanges` for small-hole backward compatibility. */
const MAX_COMPAT_HAVE_SEQS_TOTAL = 256;

function vfsKeyringMetaKey(roomId: string): string {
  return `${vfsRoomPrefix(roomId)}keyring`;
}
/**
 * Max JSON-encoded UTF-8 byte budget per insert op so every signed op stays strictly under
 * `VFS_OP_MAX_PLAINTEXT_BYTES` (9 KiB) with generous headroom for headers/parents/signature (B2).
 */
const MAX_DOC_OP_INSERT_JSON_BYTES = 6 * 1024;
/** Max delete run tuples per chunked delete op in `writeDoc` (stays well under 9 KiB plaintext cap). */
const MAX_DOC_OP_DELETE_RUNS = 48;
/** Max visible code points deleted per chunked delete op in `writeDoc` (stays well under 9 KiB & 65,536 run cap). */
const MAX_DOC_OP_DELETE_CODEPOINTS = 16_384;
const VFS_NODE_ID_DOMAIN = 'meshrooms-vfs-node-v1|';
const textDecoder = new TextDecoder('utf-8', { fatal: true });

/**
 * Derives a creator-bound RFC 4122 lowercase UUID `nodeId` from `(roomId, memberId, createOpId)`.
 * Cryptographically prevents any other member from crafting a valid `create` TreeOp targeting an
 * existing document's `nodeId`, even in a race before the legitimate creator's op arrives (B3).
 */
export async function deriveCreatorBoundNodeId(
  roomId: string,
  memberId: string,
  createOpId: string,
): Promise<string> {
  const digest = await sha256Hex(utf8Bytes(`${VFS_NODE_ID_DOMAIN}${roomId}|${memberId}|${createOpId}`));
  const p1 = digest.slice(0, 8);
  const p2 = digest.slice(8, 12);
  const p3 = `5${digest.slice(13, 16)}`;
  const variant = ((Number.parseInt(digest.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0');
  const p4 = `${variant}${digest.slice(18, 20)}`;
  const p5 = digest.slice(20, 32);
  return `${p1}-${p2}-${p3}-${p4}-${p5}`;
}

/** Splits validated text into chunks whose JSON-escaped UTF-8 length fits under `MAX_DOC_OP_INSERT_JSON_BYTES`. */
function splitTextForSignedOps(text: string): string[] {
  const cps = validateTextScalars(text);
  if (cps.length === 0) return [];
  if (utf8ByteLength(JSON.stringify(text)) <= MAX_DOC_OP_INSERT_JSON_BYTES) {
    return [text];
  }
  const chunks: string[] = [];
  let buf = '';
  let bufJsonBytes = 2; // surrounding quotes
  for (let i = 0; i < cps.length; i++) {
    const ch = cps[i]!;
    const chJsonBytes = utf8ByteLength(JSON.stringify(ch)) - 2;
    if (buf.length > 0 && bufJsonBytes + chJsonBytes > MAX_DOC_OP_INSERT_JSON_BYTES) {
      chunks.push(buf);
      buf = ch;
      bufJsonBytes = 2 + chJsonBytes;
    } else {
      buf += ch;
      bufJsonBytes += chJsonBytes;
    }
  }
  if (buf.length > 0) chunks.push(buf);
  return chunks;
}

// ---------------------------------------------------------------------------
// Error & Public Types
// ---------------------------------------------------------------------------

/** Permission rejection error (e.g. Decision 4 soft-delete/restore authorization). */
export class VfsUnauthorizedError extends Error {
  override readonly name = 'VfsUnauthorizedError';
  readonly code = 'VFS_UNAUTHORIZED' as const;
  readonly status = 403 as const;
  readonly details?: Record<string, unknown>;

  constructor(message: string, details?: Record<string, unknown>) {
    super(message);
    this.details = details;
  }
}

export type VfsActorRole = 'human' | 'agent';

export type VfsSignerInfo = {
  deviceId: string;
  memberId: string;
  signPublicKey: string;
  role: VfsActorRole;
  /** When `true`, the device has been revoked and its records must be rejected. */
  revoked?: boolean;
  /**
   * Round 10: whether the verified roster lists the device now (omitted: `!revoked`). A record no held cutoff covers is
   * accepted only from a listed device.
   */
  listed?: boolean;
  /**
   * Round 10: the roster's removal of this device carries `cut` (the host signs a cutoff for it in its key turn). A
   * record of a device removed this way that no held cutoff covers is pending: not taken, not refused for good.
   */
  cut?: boolean;
};

export type VfsSignerLookup = (
  deviceId: string,
) => VfsSignerInfo | undefined | Promise<VfsSignerInfo | undefined>;

export type VfsKeyAcceptContext = {
  roster: SignedRoster;
  trustedPriorHosts?: VfsTrustedPriorHosts;
  currentHostFromVersion?: number;
  trustedPriorAdmins?: VfsTrustedPriorHosts;
  currentAdminFromVersion?: Readonly<Record<string, number>>;
};

export type VfsTreeAction =
  | { t: 'create'; nodeKind: 'doc'; parentId: string; path: string; mime?: string }
  | { t: 'delete' }
  | { t: 'restore'; path?: string }
  | { t: 'rename'; path: string };

export type VfsTreeOpBody = VfsAuthorStamp & {
  kind: 'vfs-tree-op';
  nodeId: string;
  parents: string[];
  action: VfsTreeAction;
};

export type VfsCommitBody = VfsAuthorStamp & {
  kind: 'vfs-commit';
  commitId: string;
  scope: 'doc' | 'tree';
  nodeId: string;
  parentCommits: string[];
  docFrontier: string[];
  docRev: string;
  path?: string;
  contentSha256?: string;
  message?: string;
  revertsCommit?: string;
  revertOpHash?: string;
};

export type VfsDocSummary = {
  nodeId: string;
  /** Conflict-resolved display path (`notes (conflict-a1b2c3d4).md` on concurrent same-path creation). */
  path: string;
  /** Original un-suffixed NFC path stored in the tree op. */
  rawPath: string;
  hasConflict: boolean;
  rev: string;
  bytes: number;
  overSoftLimit: boolean;
  deleted: boolean;
  createdBy: string;
  updatedBy: string;
  updatedAt: number;
};

export type VfsReadDocResult = {
  nodeId: string;
  path: string;
  rawPath: string;
  rev: string;
  text: string;
  bytes: number;
  overSoftLimit: boolean;
  deleted: boolean;
  createdBy: string;
  updatedBy: string;
  updatedAt: number;
};

export type VfsWriteResult = {
  nodeId: string;
  path: string;
  rev: string;
  commitId: string;
  bytes: number;
  overSoftLimit: boolean;
  replayed: boolean;
  outbound: VfsRecordPacket[];
};

export type VfsPatchResult = VfsWriteResult & {
  baseRev: string;
  rebased: boolean;
};

export type VfsRevertResult = VfsWriteResult & {
  targetCommitId: string;
  noChanges: boolean;
  concurrentEditsDuringRevert: ConcurrentEditDuringRevert[];
};

export type VfsDeleteResult = {
  nodeId: string;
  path: string;
  deleted: boolean;
  commitId: string;
  replayed: boolean;
  outbound: VfsRecordPacket[];
};

export type VfsHistoryEntry = {
  commitId: string;
  scope: 'doc' | 'tree';
  nodeId: string;
  rev: string;
  docFrontier: string[];
  authorMemberId: string;
  authorDeviceId: string;
  at: number;
  lamport: number;
  message?: string;
  path?: string;
  revertsCommit?: string;
  concurrentEditsDuringRevert?: ConcurrentEditDuringRevert[];
};

export type VfsDiffLine = {
  type: 'context' | 'add' | 'del';
  text: string;
};

export type VfsDiffHunk = {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: VfsDiffLine[];
};

export type VfsDiffResult = {
  nodeId: string;
  path: string;
  fromRev: string;
  toRev: string;
  identical: boolean;
  addedLines: number;
  removedLines: number;
  hunks: VfsDiffHunk[];
  unified: string;
};

export type VfsChangeEventKind =
  | 'doc-created'
  | 'doc-updated'
  | 'doc-reverted'
  | 'doc-deleted'
  | 'doc-restored'
  | 'epoch-updated';

export type VfsChangeEvent = {
  cursor: number;
  kind: VfsChangeEventKind;
  roomId: string;
  nodeId?: string;
  path?: string;
  rev?: string;
  commitId?: string;
  epoch?: number;
  authorMemberId?: string;
  authorDeviceId?: string;
  at: number;
  source: 'self' | 'remote';
};

export type VfsAcceptRecordResult = {
  accepted: boolean;
  duplicate: boolean;
  buffered: boolean;
  /** True when the record was held in-memory awaiting an unreceived `create` TreeOp (R2-B4). */
  deferred?: boolean;
  /** Number of previously deferred orphan records drained and applied by this `create` TreeOp (R2-B4). */
  drainedOrphans?: number;
  cid: string;
  objKind: VfsRecordObjKind;
  nodeId: string;
  equivocationDetected?: boolean;
};

export type VfsRevisionAttribution = {
  /** Exact current document revision (`doc.frontierRev()`). */
  rev: string;
  /** Baseline revision passed in `sinceRev`, if any. */
  sinceRev?: string;
  /**
   * True iff `sinceRev` (when provided) resolved to an ancestor frontier of `rev` and every
   * applied op in `causalCone(rev) \ causalCone(sinceRev)` was present in the local op log.
   * Callers MUST fail closed when `complete === false`.
   */
  complete: boolean;
  /**
   * Deduplicated signed `memberId`s of every op contributing to `rev` since `sinceRev`
   * (ordered newest-applied first, never sorted by writer-chosen `at` or `lamport`).
   */
  authorMemberIds: string[];
  /** True iff a signed `doc` commit record exists covering `rev`. */
  hasCommitForRev: boolean;
  /** Informational timestamp (`updatedAt`) for UI display only — never used for approval. */
  latestAt?: number;
};

export type VfsAcceptOpsResult = {
  applied: number;
  duplicates: number;
  buffered: number;
  /** Number of records from this page still awaiting an unreceived `create` TreeOp (R2-B4). */
  deferred: number;
  rejected: Array<{ cid: string; code: string; message: string }>;
};

export type VfsHandleHaveResult = {
  keyPackets: Array<VfsKeyEpochPacket | VfsKeyWrapPacket>;
  opsPages: VfsOpsPacket[];
  /** Number of indexed records scanned while answering this `vfs-have` probe (R2-M3). */
  scannedRecords: number;
  /** Count of malformed or oversized single records skipped while building the page (B2). */
  skippedCount?: number;
};

/** Live interactive editor mutation queued through `VfsEditCoalescer` (M3). */
export type VfsLiveEdit =
  | { op: 'insert'; index: number; text: string }
  | { op: 'delete'; index: number; length: number }
  | { op: 'replace'; index: number; length: number; text: string }
  | { op: 'set'; content: string };

export type VfsEngineCoalesceOptions = {
  transport?: VfsTransportMode;
  webrtcIntervalMs?: number;
  relayIntervalMs?: number;
  maxBatchWindowMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Invoked whenever a coalesced live-edit batch flushes into a persisted `VfsWriteResult`. */
  onLiveFlush?: (result: VfsWriteResult, reason: VfsFlushReason) => void;
  /** Invoked with outbound packets produced by a coalesced live-edit flush for P2P broadcast (R2-M10). */
  onCoalescedOutbound?: (packets: VfsRecordPacket[], result: VfsWriteResult, reason: VfsFlushReason) => void;
};

export type VfsRoomEngineOptions = {
  roomId: string;
  store: VfsRoomStore;
  selfMemberId: string;
  selfDeviceId: string;
  selfSignPublicKey?: string;
  selfRole?: VfsActorRole;
  /** Device ECDH private key (used to unwrap epoch keys & derive `deviceSealKey` if omitted). */
  selfEncPrivateKey?: CryptoKey;
  /** Alias for `selfEncPrivateKey` (accepts a `CryptoKey` or `CryptoKeyPair`). */
  selfEncKey?: CryptoKey | CryptoKeyPair;
  selfEncVersion?: number;
  /** Optional ECDSA P-256 private signing key (used to construct `sign` when `sign` is omitted). */
  selfSignKey?: CryptoKey | CryptoKeyPair;
  /** Device P-256 signing callback (`SignFn`). */
  sign?: SignFn;
  /** Optional 32-byte at-rest device sealing key (derived from `selfEncPrivateKey` when omitted). */
  deviceSealKey?: Uint8Array;
  isHost?: boolean;
  pinnedHost?: string;
  now?: () => number;
  /** Hard compaction op-log ceiling per doc (defaults to `VFS_OP_COMPACTION_CEILING` = 20,000; N3). */
  maxAppliedOpsPerDoc?: number;
  /**
   * Optional explicit per-member Hot KV cap fraction `(0, 1]`. When omitted, uses the fairer
   * dynamic multi-member formula `Math.min(0.4, 1 / Math.max(2, activeMemberCount))` (R2-M10).
   */
  hotKvPerMemberFraction?: number;
  /** Optional observability hook invoked whenever `handleHave` skips an unservable record (B2). */
  onSkipRecord?: (record: VfsRecordPacket, byteLength: number, reason: VfsOpsSkipReason) => void;
  /** Optional live-edit coalescing configuration (`VfsEditCoalescer`, M3). */
  coalesce?: VfsEngineCoalesceOptions;
};

// ---------------------------------------------------------------------------
// Persisted Device-Sealed Schemas (Epoch 0, VfsObjKind.DeviceLocal / Snap)
// ---------------------------------------------------------------------------

type PersistedEpochBundle = {
  header: VfsKeyEpochHeader;
  wrapChunks: VfsKeyWrapChunk[];
};

/** Tiny per-record atomic clock/root payload persisted at `vfsMetaKey` (R2-M5). */
type PersistedEngineMeta = {
  v: 1;
  deviceSeq: number;
  lamport: number;
  pinnedHost?: string;
  /** Legacy fields read-only during hydration for backward compatibility (migrated to `vfsKeyringMetaKey`). */
  epochBundles?: PersistedEpochBundle[];
  keyringSyncState?: VfsKeyringSyncState;
};

/** Separate keyring metadata written ONLY on epoch/rotation/grant changes (R2-M5). */
type PersistedKeyringMeta = {
  v: 1;
  epochBundles: PersistedEpochBundle[];
  keyringSyncState: VfsKeyringSyncState;
};

type PersistedOpIndexEntry = {
  v: 1;
  epoch: number;
  objKind: VfsRecordObjKind;
  nodeId: string;
  deviceId: string;
  seq: number;
  opId: string;
  cid: string;
  receivedAt: number;
  signerRole: VfsActorRole;
  signerMemberId: string;
  /** Inner Lamport clock persisted for exact R2-B3 cutoff computation and reconciliation. */
  lamport?: number;
  /** True when `objKind === TreeOp` and `action.t === 'create'` (orders creates first in sync cursors; R2-B4). */
  isCreateTreeOp?: boolean;
};

type PersistedNodeHead = {
  v: 1;
  nodeId: string;
  rawPath: string;
  deleted: boolean;
  createdBy: string;
  updatedBy: string;
  updatedAt: number;
  currentRev: string;
  latestCommitId?: string;
};

type PersistedReceipt = {
  v: 1;
  requestId: string;
  actorId: string;
  at: number;
  kind: 'create' | 'write' | 'patch' | 'revert' | 'delete' | 'restore';
  /** Canonical SHA-256 fingerprint of `(op, target, args)` rejecting conflicting requestId reuse (F2). */
  fingerprint?: string;
  result: Record<string, unknown>;
};

// ---------------------------------------------------------------------------
// Internal In-Memory State Structures
// ---------------------------------------------------------------------------

type StoredTreeOp = {
  op: VfsTreeOpBody;
  opHash: string;
  signerRole: VfsActorRole;
};

type DocRecord = {
  nodeId: string;
  created: boolean;
  rawPath: string;
  deleted: boolean;
  createdBy: string;
  /** Verified role of the document creator (`'human'` outranks `'agent'` on live path collision; R2-M1). */
  createdByRole: VfsActorRole;
  createdByDeviceId: string;
  createdLamport: number;
  createdDeviceId: string;
  createdSeq: number;
  updatedBy: string;
  updatedAt: number;
  doc: FugueMaxDoc;
  treeOps: Map<string, StoredTreeOp>;
  commits: Map<string, VfsCommitBody>;
  latestCommitId?: string;
  deltaOpsSinceSnap: number;
  deltaBytesSinceSnap: number;
};

type IndexedRecord = PersistedOpIndexEntry & {
  opKvKey: string;
  /** Approximate Hot KV footprint (`obj:<cid>` + `op:*` bytes) for per-member accounting (H3). */
  kvBytes?: number;
};

type PendingOrphanEntry = {
  record: VfsRecordPacket;
  signerMemberId: string;
  insertedAt: number;
  catchUpMode?: boolean;
};

// ---------------------------------------------------------------------------
// Pure Helper Functions
// ---------------------------------------------------------------------------

function makeSignFnFromKey(keyOrPair: CryptoKey | CryptoKeyPair): SignFn {
  const priv = 'privateKey' in keyOrPair ? keyOrPair.privateKey : keyOrPair;
  return async (value: unknown) =>
    base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, priv, encode(value)));
}

function resolveEncPrivateKey(opts: VfsRoomEngineOptions): CryptoKey {
  if (opts.selfEncPrivateKey) return opts.selfEncPrivateKey;
  if (opts.selfEncKey) {
    return 'privateKey' in opts.selfEncKey ? opts.selfEncKey.privateKey : opts.selfEncKey;
  }
  throw new VfsError('VFS_INVALID_ENVELOPE', 'VfsRoomEngine requires selfEncPrivateKey or selfEncKey.');
}

function resolveSignFn(opts: VfsRoomEngineOptions): SignFn {
  if (opts.sign) return opts.sign;
  if (opts.selfSignKey) return makeSignFnFromKey(opts.selfSignKey);
  throw new VfsError('VFS_INVALID_ENVELOPE', 'VfsRoomEngine requires sign or selfSignKey.');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function compareTreeOpOrder(a: StoredTreeOp, b: StoredTreeOp): number {
  if (a.op.lamport !== b.op.lamport) return a.op.lamport - b.op.lamport;
  if (a.op.deviceId !== b.op.deviceId) return a.op.deviceId < b.op.deviceId ? -1 : 1;
  if (a.op.seq !== b.op.seq) return a.op.seq - b.op.seq;
  return a.opHash < b.opHash ? -1 : a.opHash > b.opHash ? 1 : 0;
}

function compareCreateOrder(a: DocRecord, b: DocRecord): number {
  // R2-M1: Human-created documents take precedence over agent-created documents on path collision
  // so an agent cannot squat a human's path using a self-chosen lamport 1.
  const roleRankA = a.createdByRole === 'human' ? 0 : 1;
  const roleRankB = b.createdByRole === 'human' ? 0 : 1;
  if (roleRankA !== roleRankB) return roleRankA - roleRankB;
  if (a.createdLamport !== b.createdLamport) return a.createdLamport - b.createdLamport;
  if (a.createdDeviceId !== b.createdDeviceId) return a.createdDeviceId < b.createdDeviceId ? -1 : 1;
  if (a.createdSeq !== b.createdSeq) return a.createdSeq - b.createdSeq;
  return a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0;
}

function encodeSyncCursor(
  rec: Pick<IndexedRecord, 'objKind' | 'seq' | 'deviceId' | 'cid' | 'isCreateTreeOp'>,
): string {
  // Order `create` TreeOps (0) ahead of non-create TreeOps (1), DocOps (2), and Commits (3) (R2-B4).
  const rank = rec.objKind === VfsObjKind.TreeOp
    ? (rec.isCreateTreeOp === false ? 1 : 0)
    : rec.objKind === VfsObjKind.DocOp
      ? 2
      : 3;
  const seqHex = rec.seq.toString(16).padStart(12, '0');
  return `${rank}:${seqHex}:${rec.deviceId}:${rec.cid.slice(0, 16)}`;
}

function compareSyncOrder(a: IndexedRecord, b: IndexedRecord): number {
  const ca = encodeSyncCursor(a);
  const cb = encodeSyncCursor(b);
  return ca < cb ? -1 : ca > cb ? 1 : 0;
}

function validateTreeOpBodyShape(body: unknown, roomId: string, nodeId: string): VfsTreeOpBody {
  if (!isPlainObject(body)) {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'VfsTreeOpBody must be an object.');
  }
  if (body.v !== VFS_PROTOCOL_VERSION || body.kind !== 'vfs-tree-op') {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'Invalid VfsTreeOpBody version or kind.');
  }
  if (body.roomId !== roomId || body.nodeId !== nodeId) {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'VfsTreeOpBody roomId/nodeId mismatch.');
  }
  if (typeof body.memberId !== 'string' || !LOWER_UUID.test(body.memberId)) {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'VfsTreeOpBody invalid memberId.');
  }
  if (typeof body.lamport !== 'number' || !Number.isSafeInteger(body.lamport) || body.lamport < 1) {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'VfsTreeOpBody invalid lamport.');
  }
  if (typeof body.at !== 'number' || !Number.isSafeInteger(body.at) || body.at <= 0) {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'VfsTreeOpBody invalid timestamp.');
  }
  if (!Array.isArray(body.parents) || body.parents.length > 16) {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'VfsTreeOpBody invalid parents.');
  }
  if (!isPlainObject(body.action) || typeof body.action.t !== 'string') {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'VfsTreeOpBody missing action.');
  }
  const act = body.action;
  switch (act.t) {
    case 'create':
      if (act.nodeKind !== 'doc' || typeof act.parentId !== 'string' || typeof act.path !== 'string') {
        throw new VfsError('VFS_INVALID_ENVELOPE', 'Invalid VfsTreeOpBody create action.');
      }
      normalizeVfsPath(act.path);
      break;
    case 'delete':
      break;
    case 'restore':
      if (act.path !== undefined) {
        if (typeof act.path !== 'string') {
          throw new VfsError('VFS_INVALID_ENVELOPE', 'Invalid VfsTreeOpBody restore path.');
        }
        normalizeVfsPath(act.path);
      }
      break;
    case 'rename':
      if (typeof act.path !== 'string') {
        throw new VfsError('VFS_INVALID_ENVELOPE', 'Invalid VfsTreeOpBody rename path.');
      }
      normalizeVfsPath(act.path);
      break;
    default:
      throw new VfsError('VFS_INVALID_ENVELOPE', `Unsupported VfsTreeOpBody action "${act.t}".`);
  }
  return body as unknown as VfsTreeOpBody;
}

function validateCommitBodyShape(body: unknown, roomId: string, nodeId: string): VfsCommitBody {
  if (!isPlainObject(body)) {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'VfsCommitBody must be an object.');
  }
  if (body.v !== VFS_PROTOCOL_VERSION || body.kind !== 'vfs-commit') {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'Invalid VfsCommitBody version or kind.');
  }
  if (body.roomId !== roomId || body.nodeId !== nodeId) {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'VfsCommitBody roomId/nodeId mismatch.');
  }
  if (typeof body.commitId !== 'string' || !LOWER_UUID.test(body.commitId)) {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'VfsCommitBody invalid commitId.');
  }
  if (body.scope !== 'doc' && body.scope !== 'tree') {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'VfsCommitBody invalid scope.');
  }
  if (!Array.isArray(body.parentCommits) || !Array.isArray(body.docFrontier)) {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'VfsCommitBody missing parentCommits or docFrontier.');
  }
  if (typeof body.docRev !== 'string' || body.docRev.length === 0) {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'VfsCommitBody missing docRev.');
  }
  if (typeof body.lamport !== 'number' || !Number.isSafeInteger(body.lamport) || body.lamport < 1) {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'VfsCommitBody invalid lamport.');
  }
  if (typeof body.at !== 'number' || !Number.isSafeInteger(body.at) || body.at <= 0) {
    throw new VfsError('VFS_INVALID_ENVELOPE', 'VfsCommitBody invalid timestamp.');
  }
  return body as unknown as VfsCommitBody;
}

// ---------------------------------------------------------------------------
// Line-Level Unified Diff Engine
// ---------------------------------------------------------------------------

function splitLinesForDiff(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function computeLineDiffOps(
  a: readonly string[],
  b: readonly string[],
): Array<{ type: 'context' | 'add' | 'del'; text: string }> {
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;

  let suffix = 0;
  while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) {
    suffix++;
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);

  const ops: Array<{ type: 'context' | 'add' | 'del'; text: string }> = [];
  for (let i = 0; i < prefix; i++) ops.push({ type: 'context', text: a[i]! });

  const n = midA.length;
  const m = midB.length;
  if (n === 0 && m === 0) {
    // identical middle
  } else if (n === 0) {
    for (const line of midB) ops.push({ type: 'add', text: line });
  } else if (m === 0) {
    for (const line of midA) ops.push({ type: 'del', text: line });
  } else if (n * m <= 250_000) {
    // Exact LCS DP for typical documents
    const dp = new Int32Array((n + 1) * (m + 1));
    const stride = m + 1;
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        if (midA[i] === midB[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)]! + 1;
        } else {
          const down = dp[(i + 1) * stride + j]!;
          const right = dp[i * stride + (j + 1)]!;
          dp[i * stride + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        ops.push({ type: 'context', text: midA[i]! });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
        ops.push({ type: 'del', text: midA[i]! });
        i++;
      } else {
        ops.push({ type: 'add', text: midB[j]! });
        j++;
      }
    }
    while (i < n) ops.push({ type: 'del', text: midA[i++]! });
    while (j < m) ops.push({ type: 'add', text: midB[j++]! });
  } else {
    // Bounded O(N+M) fallback for very large files
    for (const line of midA) ops.push({ type: 'del', text: line });
    for (const line of midB) ops.push({ type: 'add', text: line });
  }

  for (let i = a.length - suffix; i < a.length; i++) {
    ops.push({ type: 'context', text: a[i]! });
  }
  return ops;
}

/** The unified diff of two texts, as `diff` returns it (exported for the web app's test double of the room's documents). */
export function buildUnifiedDiff(
  path: string,
  fromText: string,
  toText: string,
  contextLines = 3,
): { hunks: VfsDiffHunk[]; unified: string; addedLines: number; removedLines: number; identical: boolean } {
  if (fromText === toText) {
    return { hunks: [], unified: '', addedLines: 0, removedLines: 0, identical: true };
  }
  const aLines = splitLinesForDiff(fromText);
  const bLines = splitLinesForDiff(toText);
  const raw = computeLineDiffOps(aLines, bLines);

  let addedLines = 0;
  let removedLines = 0;
  const annotated: Array<{ type: 'context' | 'add' | 'del'; text: string; oldLine: number; newLine: number }> = [];
  let oldLn = 1;
  let newLn = 1;
  for (const op of raw) {
    if (op.type === 'context') {
      annotated.push({ ...op, oldLine: oldLn++, newLine: newLn++ });
    } else if (op.type === 'del') {
      removedLines++;
      annotated.push({ ...op, oldLine: oldLn++, newLine: newLn });
    } else {
      addedLines++;
      annotated.push({ ...op, oldLine: oldLn, newLine: newLn++ });
    }
  }

  // Group changes into hunks with `contextLines` surrounding context.
  const changeIndices: number[] = [];
  for (let i = 0; i < annotated.length; i++) {
    if (annotated[i]!.type !== 'context') changeIndices.push(i);
  }
  const hunks: VfsDiffHunk[] = [];
  let idx = 0;
  while (idx < changeIndices.length) {
    const startChange = changeIndices[idx]!;
    let endChange = startChange;
    while (idx + 1 < changeIndices.length && changeIndices[idx + 1]! - endChange <= contextLines * 2 + 1) {
      idx++;
      endChange = changeIndices[idx]!;
    }
    const hunkStart = Math.max(0, startChange - contextLines);
    const hunkEnd = Math.min(annotated.length - 1, endChange + contextLines);
    const slice = annotated.slice(hunkStart, hunkEnd + 1);
    const first = slice[0]!;
    let oldCount = 0;
    let newCount = 0;
    const lines: VfsDiffLine[] = [];
    for (const item of slice) {
      if (item.type !== 'add') oldCount++;
      if (item.type !== 'del') newCount++;
      lines.push({ type: item.type, text: item.text });
    }
    hunks.push({
      oldStart: oldCount === 0 ? Math.max(0, first.oldLine - 1) : first.oldLine,
      oldLines: oldCount,
      newStart: newCount === 0 ? Math.max(0, first.newLine - 1) : first.newLine,
      newLines: newCount,
      lines,
    });
    idx++;
  }

  const out: string[] = [`--- a/${path}`, `+++ b/${path}`];
  for (const h of hunks) {
    out.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`);
    for (const l of h.lines) {
      const prefix = l.type === 'add' ? '+' : l.type === 'del' ? '-' : ' ';
      out.push(`${prefix}${l.text}`);
    }
  }
  return { hunks, unified: out.join('\n'), addedLines, removedLines, identical: false };
}

// ---------------------------------------------------------------------------
// VfsRoomEngine
// ---------------------------------------------------------------------------

/**
 * `waiting-for-roster`: this device holds the room's host-signed roster, which neither lists it nor has a certificate
 * for it, so no member serves it documents or keys until the host's device (or a device that may vouch for it) is online.
 */
export type VfsEpochState = 'ready' | 'waiting-for-host' | 'waiting-for-key-grant' | 'waiting-for-roster';

export class VfsRoomEngine {
  readonly roomId: string;
  readonly store: VfsRoomStore;
  readonly selfMemberId: string;
  readonly selfDeviceId: string;
  readonly selfSignPublicKey?: string;
  readonly selfRole: VfsActorRole;
  readonly isHost: boolean;
  readonly keyring: VfsKeyring;

  private readonly deviceSealKey: Uint8Array;
  /** Exposes the derived device-local seal key for sibling room engines (Canvas) without duplicating key derivation. */
  getDeviceSealKey(): Uint8Array {
    return this.deviceSealKey;
  }
  private readonly signFn: SignFn;
  private readonly nowFn: () => number;
  private readonly maxAppliedOpsPerDoc: number;
  private readonly explicitHotKvPerMemberFraction?: number;
  private readonly onSkipRecord?: (record: VfsRecordPacket, byteLength: number, reason: VfsOpsSkipReason) => void;
  private readonly onLiveFlush?: (result: VfsWriteResult, reason: VfsFlushReason) => void;
  private readonly onCoalescedOutbound?: (
    packets: VfsRecordPacket[],
    result: VfsWriteResult,
    reason: VfsFlushReason,
  ) => void;
  private readonly editCoalescer: VfsEditCoalescer<VfsLiveEdit>;

  private writeQueue: Promise<unknown> = Promise.resolve();
  private deviceSeq = 0;
  private lamport = 0;
  private maxSeqByDevice = new Map<string, number>();
  private maxLamportByDevice = new Map<string, number>();

  private docs = new Map<string, DocRecord>();
  private recordsByCid = new Map<string, IndexedRecord>();
  /** Multi-CID index by `(nodeId, deviceId, seq, opId)` so equivocation never overwrites siblings (R2-M7). */
  private cidByRecordTuple = new Map<string, Set<string>>();
  private cidByDocOpHash = new Map<string, string>();
  private docOpHashByCid = new Map<string, string>();
  private cidPrefix16ToSeqKeys = new Map<string, Set<string>>();
  private deviceSeqCids = new Map<string, Set<string>>();
  private deviceSeqNumbers = new Map<string, Set<number>>();
  private conflictedDeviceSeqs = new Set<string>();
  private conflictIds = new Set<string>();
  private hotKvBytesByMember = new Map<string, number>();
  private hotKvBytesByCid = new Map<string, number>();
  private totalHotKvRecordBytes = 0;
  /** Incrementally maintained sync-sorted record list (avoids O(N log N) re-sort on every change; R2-M3). */
  private sortedRecords: IndexedRecord[] = [];
  /** Monotonic generation counter preventing stale async `getFrontierHash()` cache overwrites (R2-M2). */
  private frontierGeneration = 0;
  private cachedFrontierHash: string | null = null;
  private attributionCache = new WeakMap<
    DocRecord,
    { rev: string; commitCount: number; entries: Map<string, VfsRevisionAttribution> }
  >();
  private lastFlushedLiveResults: VfsWriteResult[] = [];

  /** Bounded in-memory buffer for out-of-order ops arriving before their `create` TreeOp (zero orphan KV; R2-B4). */
  private pendingOrphanByNode = new Map<string, Map<string, PendingOrphanEntry>>();
  private pendingOrphanByCid = new Map<string, { nodeId: string; memberId: string }>();
  private pendingOrphanCountByMember = new Map<string, number>();

  private epochBundles = new Map<number, PersistedEpochBundle>();
  private pendingKeyHeaders = new Map<string, VfsKeyEpochHeader>();
  private pendingWrapChunks = new Map<string, VfsKeyWrapChunk[]>();
  private highestObservedEpochValue = 0;
  private awaitingRoster = false;

  /** Highest epoch observed from verified epoch headers or authorized peers (`>= keyring.activeEpoch`). */
  get highestObservedEpoch(): number {
    return Math.max(this.keyring.activeEpoch, this.highestObservedEpochValue);
  }

  /**
   * Diagnostic epoch readiness state for `vfs-list` and UI/bridge callers:
   * - `'ready'`: `keyring.activeEpoch >= 1`
   * - `'waiting-for-key-grant'`: `activeEpoch === 0`, but an authorized peer/header advertised `epoch >= 1`
   * - `'waiting-for-host'`: `activeEpoch === 0` and no room epoch has been observed yet
   * - `'waiting-for-roster'`: `activeEpoch === 0` and the room's verified roster does not include this device yet
   */
  get epochState(): VfsEpochState {
    if (this.keyring.activeEpoch >= 1) return 'ready';
    if (this.awaitingRoster) return 'waiting-for-roster';
    return this.highestObservedEpochValue >= 1 ? 'waiting-for-key-grant' : 'waiting-for-host';
  }

  /** Whether the room's verified roster leaves this device out (no member serves it until it is listed or certified). */
  noteRosterStanding(awaiting: boolean): void {
    if (this.awaitingRoster === awaiting) return;
    this.awaitingRoster = awaiting;
    // Documents and the Canvas show the waiting state from this: tell them it changed.
    if (this.keyring.activeEpoch === 0) {
      this.emitChange({ kind: 'epoch-updated', epoch: 0, authorDeviceId: this.selfDeviceId, at: this.nowFn(), source: 'self' });
    }
  }

  /** Records an authorized observation of an existing room epoch (e.g. verified header, peer `vfs-have`, or `VFS_EPOCH_UNKNOWN`). */
  noteObservedEpoch(epoch: number): void {
    if (typeof epoch === 'number' && Number.isSafeInteger(epoch) && epoch > this.highestObservedEpochValue) {
      this.highestObservedEpochValue = epoch;
    }
  }

  private receipts = new Map<string, PersistedReceipt>();
  private receiptKeysByActor = new Map<string, string[]>();

  private changeCursor = 0;
  private changeEvents: VfsChangeEvent[] = [];
  private changeListeners = new Set<(event: VfsChangeEvent) => void>();

  /** Optional canvas-family revocation cutoff hooks registered by `CanvasRoomEngine` (R3-B1). */
  private canvasCutoffProvider?: (revokedDeviceIds: readonly string[]) => Promise<Record<string, VfsRevocationCutoff>>;
  private canvasCutoffReconciler?: (deviceIds: readonly string[]) => Promise<void>;

  private constructor(params: {
    roomId: string;
    store: VfsRoomStore;
    selfMemberId: string;
    selfDeviceId: string;
    selfSignPublicKey?: string;
    selfRole: VfsActorRole;
    isHost: boolean;
    keyring: VfsKeyring;
    deviceSealKey: Uint8Array;
    signFn: SignFn;
    nowFn: () => number;
    maxAppliedOpsPerDoc: number;
    explicitHotKvPerMemberFraction?: number;
    onSkipRecord?: (record: VfsRecordPacket, byteLength: number, reason: VfsOpsSkipReason) => void;
    coalesce?: VfsEngineCoalesceOptions;
  }) {
    this.roomId = params.roomId;
    this.store = params.store;
    this.selfMemberId = params.selfMemberId;
    this.selfDeviceId = params.selfDeviceId;
    this.selfSignPublicKey = params.selfSignPublicKey;
    this.selfRole = params.selfRole;
    this.isHost = params.isHost;
    this.keyring = params.keyring;
    this.deviceSealKey = params.deviceSealKey;
    this.signFn = params.signFn;
    this.nowFn = params.nowFn;
    this.maxAppliedOpsPerDoc = params.maxAppliedOpsPerDoc;
    this.explicitHotKvPerMemberFraction = params.explicitHotKvPerMemberFraction;
    this.onSkipRecord = params.onSkipRecord;
    this.onLiveFlush = params.coalesce?.onLiveFlush;
    this.onCoalescedOutbound = params.coalesce?.onCoalescedOutbound;
    this.editCoalescer = new VfsEditCoalescer<VfsLiveEdit>({
      transport: params.coalesce?.transport,
      webrtcIntervalMs: params.coalesce?.webrtcIntervalMs,
      relayIntervalMs: params.coalesce?.relayIntervalMs,
      maxBatchWindowMs: params.coalesce?.maxBatchWindowMs,
      now: params.nowFn,
      setTimer: params.coalesce?.setTimer,
      clearTimer: params.coalesce?.clearTimer,
      onFlush: async (nodeId, edits, reason) => {
        if (reason === 'debounce' || reason === 'max-window') {
          await this.serializeWrite(() => this.flushCoalescedEditsUnlocked(nodeId, edits, reason));
        } else {
          await this.flushCoalescedEditsUnlocked(nodeId, edits, reason);
        }
      },
    });
  }

  /** Serializes mutating engine operations (including timer-driven coalescer flushes & pending pruning; R2-M2/M10). */
  private serializeWrite<T>(work: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(work, work);
    this.writeQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  /**
   * Opens and hydrates a persistent `VfsRoomEngine` from `options.store`.
   * Reconstructs the `VfsKeyring`, `FugueMaxDoc` instances (from latest `snap:*` + tail `op:*`),
   * tree metadata, commit history, idempotency receipts, and O(1) `frontierHash` index.
   */
  static async open(options: VfsRoomEngineOptions): Promise<VfsRoomEngine> {
    const roomId = validateVfsRoomId(options.roomId);
    if (options.store.roomId !== roomId) {
      throw new VfsError('VFS_INVALID_KEY', 'VfsRoomStore roomId does not match engine roomId.');
    }
    if (!LOWER_UUID.test(options.selfMemberId)) {
      throw new VfsError('VFS_INVALID_KEY', 'Invalid selfMemberId: expected lowercase UUID.');
    }
    if (!HEX_64.test(options.selfDeviceId)) {
      throw new VfsError('VFS_INVALID_KEY', 'Invalid selfDeviceId: expected 64 lowercase hex chars.');
    }
    const maxAppliedOpsPerDoc = options.maxAppliedOpsPerDoc ?? VFS_OP_COMPACTION_CEILING;
    if (!Number.isSafeInteger(maxAppliedOpsPerDoc) || maxAppliedOpsPerDoc < 1) {
      throw new VfsError('VFS_LIMIT_EXCEEDED', 'maxAppliedOpsPerDoc must be a positive integer.');
    }
    const explicitHotKvPerMemberFraction = options.hotKvPerMemberFraction;
    if (
      explicitHotKvPerMemberFraction !== undefined
      && (
        typeof explicitHotKvPerMemberFraction !== 'number'
        || !Number.isFinite(explicitHotKvPerMemberFraction)
        || explicitHotKvPerMemberFraction <= 0
        || explicitHotKvPerMemberFraction > 1
      )
    ) {
      throw new VfsError('VFS_INVALID_KEY', 'hotKvPerMemberFraction must be in (0, 1].');
    }

    const encPriv = resolveEncPrivateKey(options);
    const signFn = resolveSignFn(options);
    const nowFn = options.now ?? (() => Date.now());
    const deviceSealKey = options.deviceSealKey
      ? new Uint8Array(options.deviceSealKey)
      : await deriveVfsDeviceSealKey(encPriv, { roomId, deviceId: options.selfDeviceId });

    // Pre-read persisted room metadata so TOFU `pinnedHost` survives close + reopen.
    let persistedPinnedHost: string | undefined;
    const metaKey = vfsMetaKey(roomId);
    const rawMeta = await options.store.kvGet(metaKey);
    if (rawMeta) {
      const openedMeta = await openVfsEnvelope({
        bytes: rawMeta,
        roomId,
        key: deviceSealKey,
        bindingKey: metaKey,
        expectedObjKind: VfsObjKind.DeviceLocal,
        expectedEpoch: 0,
      });
      const parsedMeta = JSON.parse(textDecoder.decode(openedMeta.plaintext)) as Partial<PersistedEngineMeta>;
      if (parsedMeta && parsedMeta.v === 1 && typeof parsedMeta.pinnedHost === 'string') {
        persistedPinnedHost = parsedMeta.pinnedHost;
      }
    }

    const keyring = new VfsKeyring({
      roomId,
      selfDeviceId: options.selfDeviceId,
      selfEncPrivateKey: encPriv,
      selfEncVersion: options.selfEncVersion ?? 1,
      sign: signFn,
      pinnedHost: options.pinnedHost ?? persistedPinnedHost,
      now: nowFn,
    });

    const engine = new VfsRoomEngine({
      roomId,
      store: options.store,
      selfMemberId: options.selfMemberId,
      selfDeviceId: options.selfDeviceId,
      selfSignPublicKey: options.selfSignPublicKey,
      selfRole: options.selfRole ?? 'human',
      isHost: options.isHost ?? false,
      keyring,
      deviceSealKey,
      signFn,
      nowFn,
      maxAppliedOpsPerDoc,
      explicitHotKvPerMemberFraction,
      onSkipRecord: options.onSkipRecord,
      coalesce: options.coalesce,
    });

    await engine.hydrateFromStore();
    return engine;
  }

  // -------------------------------------------------------------------------
  // Hydration from Persistent VfsRoomStore
  // -------------------------------------------------------------------------

  private async sealDeviceLocal(kvKey: string, payload: unknown): Promise<Uint8Array<ArrayBuffer>> {
    const sealed = await sealVfsEnvelope({
      roomId: this.roomId,
      epoch: 0,
      objKind: VfsObjKind.DeviceLocal,
      key: this.deviceSealKey,
      plaintext: utf8Bytes(canonicalJson(payload)),
      bindingKey: kvKey,
    });
    return sealed.bytes;
  }

  private async openDeviceLocal<T>(kvKey: string, bytes: Uint8Array): Promise<T> {
    const opened = await openVfsEnvelope({
      bytes,
      roomId: this.roomId,
      key: this.deviceSealKey,
      bindingKey: kvKey,
      expectedObjKind: VfsObjKind.DeviceLocal,
      expectedEpoch: 0,
    });
    try {
      return JSON.parse(textDecoder.decode(opened.plaintext)) as T;
    } catch (cause) {
      throw new VfsError('VFS_INVALID_ENVELOPE', `Corrupted device-sealed JSON at ${kvKey}.`, { cause });
    }
  }

  private async hydrateFromStore(): Promise<void> {
    const roomPrefix = vfsRoomPrefix(this.roomId);

    // 1. Hydrate room key epochs (`epoch:*`).
    const epochEntries = await this.store.kvScanPrefix(`${roomPrefix}epoch:`);
    const epochRecords: VfsEpochRecord[] = [];
    for (const entry of epochEntries) {
      const hexPart = entry.key.slice(`${roomPrefix}epoch:`.length);
      const epoch = Number.parseInt(hexPart, 16);
      if (!Number.isInteger(epoch) || epoch < 1) continue;
      const { record: rec, wrapChunks } = await openEpochEntryFromStorage(this.roomId, epoch, entry.value, this.deviceSealKey);
      epochRecords.push(rec);
      // The epoch entry can survive a shutdown before the separate keyring metadata is written.
      if (wrapChunks) this.epochBundles.set(epoch, { header: rec.header, wrapChunks });
    }
    // A stored bundle is only taken for the header of the key this device holds at that epoch.
    const bundleMatchesHeldKey = async (bundle: PersistedEpochBundle): Promise<boolean> => {
      const held = this.keyring.getRecord(bundle.header.body.epoch)?.headerHash;
      if (held === undefined) return true;
      return (await hashEpochHeaderBody(bundle.header.body)) === held;
    };
    if (epochRecords.length > 0) {
      await this.keyring.hydrate(epochRecords);
      // Defense-in-depth: any revoked device already carrying a host-signed cutoff was rotated (H4).
      const cutoffIds = Object.keys(this.keyring.getAllRevocationCutoffs());
      if (cutoffIds.length > 0) {
        this.keyring.markRevokedRotated(cutoffIds);
      }
    }

    // 2. Hydrate tiny room clock metadata (`meta`) + legacy fallback, then dedicated keyring meta (`keyring`; R2-M5).
    const metaKey = vfsMetaKey(this.roomId);
    const metaBytes = await this.store.kvGet(metaKey);
    if (metaBytes) {
      const meta = await this.openDeviceLocal<PersistedEngineMeta>(metaKey, metaBytes);
      if (meta && meta.v === 1) {
        if (Number.isSafeInteger(meta.deviceSeq) && meta.deviceSeq > this.deviceSeq) {
          this.deviceSeq = meta.deviceSeq;
          this.recordDeviceClock(this.selfDeviceId, this.deviceSeq, 0);
        }
        if (Number.isSafeInteger(meta.lamport) && meta.lamport > this.lamport) {
          this.lamport = Math.min(VFS_MAX_LAMPORT, meta.lamport);
        }
        if (Array.isArray(meta.epochBundles)) {
          for (const bundle of meta.epochBundles) {
            if (isValidKeyEpochHeaderShape(bundle.header) && Array.isArray(bundle.wrapChunks) && await bundleMatchesHeldKey(bundle)) {
              this.epochBundles.set(bundle.header.body.epoch, bundle);
            }
          }
        }
        if (meta.keyringSyncState !== undefined) {
          this.keyring.importSyncState(meta.keyringSyncState);
        }
      }
    }

    const keyringMetaKey = vfsKeyringMetaKey(this.roomId);
    const keyringMetaBytes = await this.store.kvGet(keyringMetaKey);
    if (keyringMetaBytes) {
      const kmeta = await this.openDeviceLocal<PersistedKeyringMeta>(keyringMetaKey, keyringMetaBytes);
      if (kmeta && kmeta.v === 1) {
        if (Array.isArray(kmeta.epochBundles)) {
          for (const bundle of kmeta.epochBundles) {
            if (isValidKeyEpochHeaderShape(bundle.header) && Array.isArray(bundle.wrapChunks) && await bundleMatchesHeldKey(bundle)) {
              this.epochBundles.set(bundle.header.body.epoch, bundle);
            }
          }
        }
        if (kmeta.keyringSyncState !== undefined) {
          this.keyring.importSyncState(kmeta.keyringSyncState);
        }
      }
    }

    // 3. Hydrate requestId idempotency receipts (`req:*`).
    const reqEntries = await this.store.kvScanPrefix(`${roomPrefix}req:`);
    for (const entry of reqEntries) {
      const receipt = await this.openDeviceLocal<PersistedReceipt>(entry.key, entry.value);
      if (receipt && receipt.v === 1) {
        this.receipts.set(entry.key, receipt);
        const list = this.receiptKeysByActor.get(receipt.actorId) ?? [];
        list.push(entry.key);
        this.receiptKeysByActor.set(receipt.actorId, list);
      }
    }

    // 4. Hydrate indexed replicated records (`op:*`) and cached checkpoints (`snap:*`).
    const opEntries = await this.store.kvScanPrefix(`${roomPrefix}op:`);
    const indexed: IndexedRecord[] = [];
    const nodeIds = new Set<string>();
    for (const entry of opEntries) {
      const meta = await this.openDeviceLocal<PersistedOpIndexEntry>(entry.key, entry.value);
      if (!meta || meta.v !== 1) continue;
      const rec: IndexedRecord = { ...meta, opKvKey: entry.key, kvBytes: entry.value.byteLength };
      indexed.push(rec);
      nodeIds.add(rec.nodeId);
      this.recordDeviceClock(rec.deviceId, rec.seq, rec.lamport ?? 0);
      this.trackIndexedRecord(rec, true);
    }

    // 5. Restore latest `snap:*` checkpoint per node (if any) before replaying tail ops.
    for (const nodeId of nodeIds) {
      const snapEntries = await this.store.kvScanPrefix(vfsSnapPrefix(this.roomId, nodeId), {
        direction: 'last',
        limit: 1,
      });
      if (snapEntries.length > 0) {
        const latestSnap = snapEntries[snapEntries.length - 1]!;
        const opened = await openVfsEnvelope({
          bytes: latestSnap.value,
          roomId: this.roomId,
          key: this.deviceSealKey,
          bindingKey: latestSnap.key,
          expectedObjKind: VfsObjKind.Snap,
          expectedEpoch: 0,
        });
        const checkpoint = JSON.parse(textDecoder.decode(opened.plaintext)) as FugueCheckpoint;
        const docRec = this.ensureDocRecord(nodeId);
        docRec.doc = FugueMaxDoc.fromCheckpoint(checkpoint, {
          roomId: this.roomId,
          nodeId,
          maxAppliedOps: this.maxAppliedOpsPerDoc,
          autoCompact: true,
          now: this.nowFn,
        });
        if (checkpoint.maxLamport && checkpoint.maxLamport > this.lamport) {
          this.lamport = Math.min(VFS_MAX_LAMPORT, checkpoint.maxLamport);
        }
        if (checkpoint.maxSeqByDevice) {
          for (const [devId, maxSeq] of Object.entries(checkpoint.maxSeqByDevice)) {
            this.recordDeviceClock(devId, maxSeq, 0);
          }
        }
      }
    }

    // 6. Replay all stored records in deterministic order: TreeOps -> DocOps -> Commits.
    // Tolerates legacy 9–12 KiB persisted local records via `VFS_LEGACY_OP_MAX_PLAINTEXT_BYTES` (R2-M8).
    indexed.sort(compareSyncOrder);
    for (const rec of indexed) {
      const envBytes = await this.store.kvGet(vfsObjKey(this.roomId, rec.cid));
      if (!envBytes) continue;
      this.addHotKvBytesForCid(rec.cid, rec.signerMemberId, envBytes.byteLength);
      const roomKey = this.keyring.getKey(rec.epoch);
      if (!roomKey) continue;

      const opened = await openVfsEnvelope({
        bytes: envBytes,
        roomId: this.roomId,
        key: roomKey,
        bindingKey: `${rec.deviceId}:${rec.seq}:${rec.opId}`,
        expectedObjKind: rec.objKind,
        expectedEpoch: rec.epoch,
        expectedCid: rec.cid,
        maxPlaintextBytes: VFS_LEGACY_OP_MAX_PLAINTEXT_BYTES,
      });
      const signed = JSON.parse(textDecoder.decode(opened.plaintext)) as { body: Record<string, unknown> };
      const body = signed.body;
      const bodyLamport = typeof body.lamport === 'number' && Number.isSafeInteger(body.lamport)
        ? Math.min(VFS_MAX_LAMPORT, Math.max(0, body.lamport))
        : 0;
      rec.lamport = bodyLamport;
      if (bodyLamport > this.lamport) {
        this.lamport = bodyLamport;
      }
      this.recordDeviceClock(rec.deviceId, rec.seq, bodyLamport);
      if (rec.deviceId === this.selfDeviceId && rec.seq > this.deviceSeq) {
        this.deviceSeq = rec.seq;
      }

      if (rec.objKind === VfsObjKind.TreeOp) {
        const treeBody = validateTreeOpBodyShape(body, this.roomId, rec.nodeId);
        rec.isCreateTreeOp = treeBody.action.t === 'create';
        const docRec = this.ensureDocRecord(rec.nodeId);
        docRec.treeOps.set(opened.opHash!, {
          op: treeBody,
          opHash: opened.opHash!,
          signerRole: rec.signerRole,
        });
        this.foldTreeOps(docRec);
      } else if (rec.objKind === VfsObjKind.DocOp) {
        const docBody = body as unknown as VfsDocOpBody;
        const docRec = this.ensureDocRecord(rec.nodeId);
        const docOpHash = computeDocOpHash(docBody);
        this.cidByDocOpHash.set(docOpHash, rec.cid);
        this.docOpHashByCid.set(rec.cid, docOpHash);
        if (!docRec.doc.getAppliedOp(docOpHash)) {
          docRec.doc.applyOp(
            docBody,
            docOpHash,
            this.makeFugueApplyOpts(docBody.deviceId, {
              catchUpMode: true,
              maxOpPlaintextBytes: VFS_LEGACY_OP_MAX_PLAINTEXT_BYTES,
            }),
          );
        }
        if (docBody.at >= docRec.updatedAt) {
          docRec.updatedAt = docBody.at;
          docRec.updatedBy = docBody.memberId;
        }
      } else if (rec.objKind === VfsObjKind.Commit) {
        const commitBody = validateCommitBodyShape(body, this.roomId, rec.nodeId);
        const docRec = this.ensureDocRecord(rec.nodeId);
        docRec.commits.set(commitBody.commitId, commitBody);
        if (commitBody.at >= docRec.updatedAt) {
          docRec.updatedAt = commitBody.at;
          docRec.updatedBy = commitBody.memberId;
          docRec.latestCommitId = commitBody.commitId;
        }
      }
    }

    // Build initial incrementally maintained `sortedRecords` after backfilling `isCreateTreeOp`.
    this.sortedRecords = [...this.recordsByCid.values()].sort(compareSyncOrder);

    for (const docRec of this.docs.values()) {
      this.recomputeDocUpdatedMeta(docRec);
    }

    // Defense-in-depth R2-B3 reconciliation on reopen against all persisted host-signed cutoffs (round 10: each held
    // record by the cutoff that covers its epoch, so a device listed again keeps what it wrote since).
    const cutoffDeviceIds = Object.keys(this.keyring.getAllRevocationCutoffs());
    if (cutoffDeviceIds.length > 0) {
      await this.reconcileRevocationCutoffs(cutoffDeviceIds);
    }
  }

  private recordDeviceClock(deviceId: string, seq: number, lamport: number): void {
    if (Number.isSafeInteger(seq) && seq > (this.maxSeqByDevice.get(deviceId) ?? 0)) {
      this.maxSeqByDevice.set(deviceId, seq);
    }
    if (Number.isSafeInteger(lamport) && lamport > (this.maxLamportByDevice.get(deviceId) ?? 0)) {
      this.maxLamportByDevice.set(deviceId, lamport);
    }
  }

  private recomputeDeviceClockFromRecords(deviceId: string): void {
    let maxSeq = deviceId === this.selfDeviceId ? this.deviceSeq : 0;
    let maxLamport = 0;
    for (const rec of this.recordsByCid.values()) {
      if (rec.deviceId !== deviceId) continue;
      if (rec.seq > maxSeq) maxSeq = rec.seq;
      if ((rec.lamport ?? 0) > maxLamport) maxLamport = rec.lamport ?? 0;
    }
    if (maxSeq > 0) this.maxSeqByDevice.set(deviceId, maxSeq);
    else this.maxSeqByDevice.delete(deviceId);
    if (maxLamport > 0) this.maxLamportByDevice.set(deviceId, maxLamport);
    else this.maxLamportByDevice.delete(deviceId);
  }

  private makeFugueApplyOpts(
    deviceId: string,
    opts?: { nowMs?: number; catchUpMode?: boolean; maxOpPlaintextBytes?: number },
  ): FugueApplyOptions {
    const roomSeq = Math.max(
      this.maxSeqByDevice.get(deviceId) ?? 0,
      deviceId === this.selfDeviceId ? this.deviceSeq : 0,
    );
    return {
      nowMs: opts?.nowMs ?? this.nowFn(),
      roomLamport: this.lamport,
      roomSeq,
      ...(opts?.catchUpMode ? { catchUpMode: true } : {}),
      ...(opts?.maxOpPlaintextBytes !== undefined ? { maxOpPlaintextBytes: opts.maxOpPlaintextBytes } : {}),
    };
  }

  private addHotKvBytesForCid(cid: string, memberId: string, extraBytes: number): void {
    if (extraBytes <= 0) return;
    this.hotKvBytesByCid.set(cid, (this.hotKvBytesByCid.get(cid) ?? 0) + extraBytes);
    this.hotKvBytesByMember.set(memberId, (this.hotKvBytesByMember.get(memberId) ?? 0) + extraBytes);
    this.totalHotKvRecordBytes += extraBytes;
  }

  private observedActiveMemberCount(extraMemberId?: string): number {
    const members = new Set<string>();
    members.add(this.selfMemberId);
    if (extraMemberId) members.add(extraMemberId);
    for (const m of this.hotKvBytesByMember.keys()) members.add(m);
    for (const d of this.docs.values()) {
      if (d.createdBy) members.add(d.createdBy);
    }
    return members.size;
  }

  /**
   * Computes the fairer per-member Hot KV share fraction (R2-M10):
   * `Math.min(0.4, 1 / Math.max(2, activeMemberCount))` by default so 2 accounts cannot fill 100%
   * of Hot KV, while respecting an explicit `hotKvPerMemberFraction` override when provided.
   */
  private effectiveHotKvPerMemberFraction(memberId: string): number {
    if (this.explicitHotKvPerMemberFraction !== undefined) {
      return this.explicitHotKvPerMemberFraction;
    }
    const activeMemberCount = this.observedActiveMemberCount(memberId);
    return Math.min(0.4, 1 / Math.max(2, activeMemberCount));
  }

  /** Enforces fair per-member and room-wide Hot KV accounting BEFORE persisting records (H3 / R2-M10). */
  private assertHotKvBudget(memberId: string, addedBytes: number): void {
    if (addedBytes <= 0) return;
    const roomCap = this.store.quotas.hotKvMaxBytes;
    const fraction = this.effectiveHotKvPerMemberFraction(memberId);
    const memberCap = Math.floor(roomCap * fraction);
    const currentMember = this.hotKvBytesByMember.get(memberId) ?? 0;
    if (currentMember + addedBytes > memberCap) {
      throw new VfsError(
        'VFS_STORAGE_QUOTA',
        `Member "${memberId}" Hot KV usage (${currentMember + addedBytes} bytes) exceeds per-member cap (${memberCap} bytes).`,
        {
          status: 507,
          details: { memberId, memberBytes: currentMember, addedBytes, memberCap, roomCap },
        },
      );
    }
    if (this.totalHotKvRecordBytes + addedBytes > roomCap) {
      throw new VfsError(
        'VFS_STORAGE_QUOTA',
        `Room Hot KV usage (${this.totalHotKvRecordBytes + addedBytes} bytes) exceeds room cap (${roomCap} bytes).`,
        {
          status: 507,
          details: { totalHotKvBytes: this.totalHotKvRecordBytes, addedBytes, roomCap },
        },
      );
    }
  }

  /** Returns current Hot KV bytes attributed to `memberId` (or room total when omitted; H3). */
  hotKvBytesFor(memberId?: string): number {
    if (memberId !== undefined) return this.hotKvBytesByMember.get(memberId) ?? 0;
    return this.totalHotKvRecordBytes;
  }

  private ensureDocRecord(nodeId: string): DocRecord {
    let rec = this.docs.get(nodeId);
    if (!rec) {
      rec = {
        nodeId,
        created: false,
        rawPath: '',
        deleted: false,
        createdBy: '',
        createdByRole: 'agent',
        createdByDeviceId: '',
        createdLamport: Number.MAX_SAFE_INTEGER,
        createdDeviceId: '',
        createdSeq: Number.MAX_SAFE_INTEGER,
        updatedBy: '',
        updatedAt: 0,
        doc: new FugueMaxDoc({
          roomId: this.roomId,
          nodeId,
          maxAppliedOps: this.maxAppliedOpsPerDoc,
          autoCompact: true,
          now: this.nowFn,
        }),
        treeOps: new Map(),
        commits: new Map(),
        deltaOpsSinceSnap: 0,
        deltaBytesSinceSnap: 0,
      };
      this.docs.set(nodeId, rec);
    }
    return rec;
  }

  private static recordTupleKey(nodeId: string, deviceId: string, seq: number, opId: string): string {
    return `${nodeId}:${deviceId}:${seq}:${opId}`;
  }

  private insertSortedRecord(rec: IndexedRecord): void {
    const arr = this.sortedRecords;
    const n = arr.length;
    if (n === 0 || compareSyncOrder(arr[n - 1]!, rec) < 0) {
      arr.push(rec);
      return;
    }
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const cmp = compareSyncOrder(arr[mid]!, rec);
      if (cmp < 0) {
        lo = mid + 1;
      } else if (cmp > 0) {
        hi = mid;
      } else {
        if (arr[mid]!.cid === rec.cid) {
          arr[mid] = rec;
          return;
        }
        lo = mid + 1;
      }
    }
    arr.splice(lo, 0, rec);
  }

  private removeSortedRecord(rec: IndexedRecord): void {
    const arr = this.sortedRecords;
    const targetCursor = encodeSyncCursor(rec);
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (encodeSyncCursor(arr[mid]!) < targetCursor) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    for (let i = lo; i < arr.length && encodeSyncCursor(arr[i]!) === targetCursor; i++) {
      if (arr[i]!.cid === rec.cid) {
        arr.splice(i, 1);
        return;
      }
    }
    // Fallback linear scan if cursor fields were mutated in place.
    const idx = arr.findIndex(r => r.cid === rec.cid);
    if (idx >= 0) arr.splice(idx, 1);
  }

  private trackIndexedRecord(rec: IndexedRecord, deferSort = false): void {
    const existing = this.recordsByCid.get(rec.cid);
    if (existing && !deferSort) {
      this.removeSortedRecord(existing);
    }
    this.recordsByCid.set(rec.cid, rec);
    const tupleKey = VfsRoomEngine.recordTupleKey(rec.nodeId, rec.deviceId, rec.seq, rec.opId);
    let tupleCids = this.cidByRecordTuple.get(tupleKey);
    if (!tupleCids) {
      tupleCids = new Set();
      this.cidByRecordTuple.set(tupleKey, tupleCids);
    }
    tupleCids.add(rec.cid);

    this.frontierGeneration += 1;
    this.cachedFrontierHash = null;
    if (!deferSort) {
      this.insertSortedRecord(rec);
    }

    if (rec.kvBytes && rec.kvBytes > 0) {
      this.addHotKvBytesForCid(rec.cid, rec.signerMemberId, rec.kvBytes);
    }

    const seqKey = `${rec.deviceId}:${rec.seq}`;
    const cid16 = rec.cid.slice(0, 16);
    let prefixSeqKeys = this.cidPrefix16ToSeqKeys.get(cid16);
    if (!prefixSeqKeys) {
      prefixSeqKeys = new Set();
      this.cidPrefix16ToSeqKeys.set(cid16, prefixSeqKeys);
    }
    prefixSeqKeys.add(seqKey);

    let cidsAtSeq = this.deviceSeqCids.get(seqKey);
    if (!cidsAtSeq) {
      cidsAtSeq = new Set();
      this.deviceSeqCids.set(seqKey, cidsAtSeq);
    }
    cidsAtSeq.add(rec.cid);
    if (cidsAtSeq.size > 1) {
      this.conflictedDeviceSeqs.add(seqKey);
      for (const c of cidsAtSeq) {
        if (this.conflictIds.size < VFS_HAVE_MAX_CONFLICT_IDS) {
          this.conflictIds.add(c.slice(0, 16));
        }
      }
    }

    let seqs = this.deviceSeqNumbers.get(rec.deviceId);
    if (!seqs) {
      seqs = new Set();
      this.deviceSeqNumbers.set(rec.deviceId, seqs);
    }
    seqs.add(rec.seq);
  }

  private untrackIndexedRecord(cid: string): IndexedRecord | undefined {
    const rec = this.recordsByCid.get(cid);
    if (!rec) return undefined;
    this.recordsByCid.delete(cid);
    this.removeSortedRecord(rec);

    const tupleKey = VfsRoomEngine.recordTupleKey(rec.nodeId, rec.deviceId, rec.seq, rec.opId);
    const tupleCids = this.cidByRecordTuple.get(tupleKey);
    if (tupleCids) {
      tupleCids.delete(cid);
      if (tupleCids.size === 0) this.cidByRecordTuple.delete(tupleKey);
    }

    const trackedDocOpHash = this.docOpHashByCid.get(cid);
    if (trackedDocOpHash !== undefined) {
      this.docOpHashByCid.delete(cid);
      if (this.cidByDocOpHash.get(trackedDocOpHash) === cid) {
        this.cidByDocOpHash.delete(trackedDocOpHash);
      }
    }
    this.frontierGeneration += 1;
    this.cachedFrontierHash = null;

    const trackedBytes = this.hotKvBytesByCid.get(cid) ?? 0;
    if (trackedBytes > 0) {
      this.hotKvBytesByCid.delete(cid);
      this.totalHotKvRecordBytes = Math.max(0, this.totalHotKvRecordBytes - trackedBytes);
      const prevMember = this.hotKvBytesByMember.get(rec.signerMemberId) ?? 0;
      const nextMember = prevMember - trackedBytes;
      if (nextMember <= 0) this.hotKvBytesByMember.delete(rec.signerMemberId);
      else this.hotKvBytesByMember.set(rec.signerMemberId, nextMember);
    }

    const seqKey = `${rec.deviceId}:${rec.seq}`;
    const cid16 = cid.slice(0, 16);
    const prefixSet = this.cidPrefix16ToSeqKeys.get(cid16);
    if (prefixSet) {
      prefixSet.delete(seqKey);
      if (prefixSet.size === 0) this.cidPrefix16ToSeqKeys.delete(cid16);
    }

    const cidsAtSeq = this.deviceSeqCids.get(seqKey);
    if (cidsAtSeq) {
      cidsAtSeq.delete(cid);
      if (cidsAtSeq.size === 0) {
        this.deviceSeqCids.delete(seqKey);
        const seqs = this.deviceSeqNumbers.get(rec.deviceId);
        if (seqs) {
          seqs.delete(rec.seq);
          if (seqs.size === 0) this.deviceSeqNumbers.delete(rec.deviceId);
        }
      }
      if (cidsAtSeq.size <= 1 && this.conflictedDeviceSeqs.delete(seqKey)) {
        this.rebuildConflictIds();
      }
    }
    return rec;
  }

  private rebuildConflictIds(): void {
    this.conflictIds.clear();
    for (const seqKey of this.conflictedDeviceSeqs) {
      const cids = this.deviceSeqCids.get(seqKey);
      if (!cids) continue;
      for (const c of cids) {
        if (this.conflictIds.size >= VFS_HAVE_MAX_CONFLICT_IDS) return;
        this.conflictIds.add(c.slice(0, 16));
      }
    }
  }

  /** Computes total room-wide pending op count across both doc causal queues and orphan pre-create queues. */
  private countRoomPendingOps(memberId?: string): number {
    let total = memberId === undefined
      ? this.pendingOrphanByCid.size
      : (this.pendingOrphanCountByMember.get(memberId) ?? 0);
    for (const d of this.docs.values()) {
      total += memberId === undefined ? d.doc.pendingCount() : d.doc.pendingCountForMember(memberId);
    }
    return total;
  }

  private assertPendingOpCap(memberId: string): void {
    const memberPending = this.countRoomPendingOps(memberId);
    if (memberPending >= VFS_MAX_PENDING_OPS_PER_MEMBER) {
      throw new VfsError(
        'VFS_LIMIT_EXCEEDED',
        `Member "${memberId}" reached room-wide pending op cap (${VFS_MAX_PENDING_OPS_PER_MEMBER}).`,
      );
    }
    const globalPending = this.countRoomPendingOps();
    if (globalPending >= VFS_MAX_PENDING_OPS_GLOBAL) {
      throw new VfsError(
        'VFS_LIMIT_EXCEEDED',
        `Room reached global pending op cap (${VFS_MAX_PENDING_OPS_GLOBAL}).`,
      );
    }
  }

  private deletePendingOrphanByCid(cid: string): void {
    const loc = this.pendingOrphanByCid.get(cid);
    if (!loc) return;
    this.pendingOrphanByCid.delete(cid);
    const bucket = this.pendingOrphanByNode.get(loc.nodeId);
    if (bucket) {
      bucket.delete(cid);
      if (bucket.size === 0) this.pendingOrphanByNode.delete(loc.nodeId);
    }
    const prev = this.pendingOrphanCountByMember.get(loc.memberId) ?? 0;
    if (prev <= 1) this.pendingOrphanCountByMember.delete(loc.memberId);
    else this.pendingOrphanCountByMember.set(loc.memberId, prev - 1);
  }

  private pruneExpiredOrphans(nowMs: number): string[] {
    if (this.pendingOrphanByCid.size === 0) return [];
    const expiredCids: string[] = [];
    const expiredOpIds: string[] = [];
    for (const bucket of this.pendingOrphanByNode.values()) {
      for (const entry of bucket.values()) {
        if (nowMs - entry.insertedAt >= VFS_PENDING_OP_TTL_MS) {
          expiredCids.push(entry.record.cid);
          expiredOpIds.push(entry.record.opId);
        }
      }
    }
    for (const cid of expiredCids) {
      this.deletePendingOrphanByCid(cid);
    }
    return expiredOpIds;
  }

  /** Buffers an out-of-order record whose `create` TreeOp has not arrived yet (zero orphan KV writes; R2-B4). */
  private bufferPendingOrphan(
    record: VfsRecordPacket,
    signerMemberId: string,
    nowMs: number,
    catchUpMode?: boolean,
  ): { duplicate: boolean } {
    if (this.pendingOrphanByCid.has(record.cid)) {
      return { duplicate: true };
    }
    this.assertPendingOpCap(signerMemberId);
    let bucket = this.pendingOrphanByNode.get(record.nodeId);
    if (!bucket) {
      bucket = new Map();
      this.pendingOrphanByNode.set(record.nodeId, bucket);
    }
    bucket.set(record.cid, {
      record,
      signerMemberId,
      insertedAt: nowMs,
      ...(catchUpMode ? { catchUpMode: true } : {}),
    });
    this.pendingOrphanByCid.set(record.cid, { nodeId: record.nodeId, memberId: signerMemberId });
    this.pendingOrphanCountByMember.set(
      signerMemberId,
      (this.pendingOrphanCountByMember.get(signerMemberId) ?? 0) + 1,
    );
    return { duplicate: false };
  }

  /**
   * Purges expired, rejected, or equivocation-rebuild-dropped DocOps from `recordsByCid`,
   * `frontierHash`, `deviceSeqNumbers`, Hot KV accounting, and persistent `op:*` / `obj:*` entries
   * (N2 / R2-H3 / R2-M7). Resolves by exact `docOpHash` first so equivocating sibling variants at
   * the same `(nodeId, deviceId, seq, opId)` are NEVER deleted by mistake.
   */
  private async purgeDocOpsByMetadata(
    nodeId: string,
    items: ReadonlyArray<{
      opHash?: string;
      opId?: string;
      deviceId?: string;
      seq?: number;
    }>,
  ): Promise<string[]> {
    const purgedOpIds: string[] = [];
    const seenCids = new Set<string>();
    for (const item of items) {
      if (item.opId) purgedOpIds.push(item.opId);
      let cid = item.opHash ? this.cidByDocOpHash.get(item.opHash) : undefined;
      if (!cid && item.deviceId && item.seq !== undefined && item.opId) {
        const tupleKey = VfsRoomEngine.recordTupleKey(nodeId, item.deviceId, item.seq, item.opId);
        const tupleCids = this.cidByRecordTuple.get(tupleKey);
        // Only fall back to tuple key when unambiguous (size === 1) to prevent deleting a live equivocation sibling (R2-M7).
        if (tupleCids && tupleCids.size === 1) {
          cid = tupleCids.values().next().value;
        }
      }
      if (!cid || seenCids.has(cid)) continue;
      seenCids.add(cid);
      const removed = this.untrackIndexedRecord(cid);
      if (!removed) continue;
      await this.store.kvDelete(removed.opKvKey).catch(() => {});
      await this.store.kvDelete(vfsObjKey(this.roomId, cid)).catch(() => {});
    }
    return purgedOpIds;
  }

  private async pruneExpiredPendingUnlocked(nowMs = this.nowFn()): Promise<string[]> {
    const allPurged = this.pruneExpiredOrphans(nowMs);
    for (const [nodeId, docRec] of this.docs) {
      const expired = docRec.doc.pruneExpiredPendingDetails(nowMs);
      if (expired.length === 0) continue;
      const purged = await this.purgeDocOpsByMetadata(nodeId, expired);
      for (const id of purged) allPurged.push(id);
    }
    return allPurged;
  }

  /**
   * Evicts expired buffered causal & orphan ops across all room documents and purges their persisted
   * records/CIDs so anti-entropy re-fetches and applies them once missing parents arrive (N2 / R2-M2).
   */
  async pruneExpiredPending(nowMs = this.nowFn()): Promise<string[]> {
    return this.serializeWrite(() => this.pruneExpiredPendingUnlocked(nowMs));
  }

  /** Rebuilds one document cleanly from surviving stored records (used after R2-B3 revocation reconciliation). */
  private async rebuildDocFromStore(
    nodeId: string,
    purgedDocOpHashes: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    // Delete any cached snapshots for this node so purged ops cannot survive inside a snapshot.
    const oldSnaps = await this.store.kvScanPrefix(vfsSnapPrefix(this.roomId, nodeId));
    for (const snap of oldSnaps) {
      await this.store.kvDelete(snap.key).catch(() => {});
    }

    const remaining = this.sortedRecords.filter(r => r.nodeId === nodeId);
    this.docs.delete(nodeId);
    if (remaining.length === 0) {
      await this.store.kvDelete(vfsNodeHeadKey(this.roomId, nodeId)).catch(() => {});
      return;
    }

    const docRec = this.ensureDocRecord(nodeId);
    const loadedDocOps = new Map<string, { rec: IndexedRecord; body: VfsDocOpBody }>();

    for (const rec of remaining) {
      const envBytes = await this.store.kvGet(vfsObjKey(this.roomId, rec.cid));
      if (!envBytes) continue;
      const roomKey = this.keyring.getKey(rec.epoch);
      if (!roomKey) continue;
      const opened = await openVfsEnvelope({
        bytes: envBytes,
        roomId: this.roomId,
        key: roomKey,
        bindingKey: `${rec.deviceId}:${rec.seq}:${rec.opId}`,
        expectedObjKind: rec.objKind,
        expectedEpoch: rec.epoch,
        expectedCid: rec.cid,
        maxPlaintextBytes: VFS_LEGACY_OP_MAX_PLAINTEXT_BYTES,
      });
      const signed = JSON.parse(textDecoder.decode(opened.plaintext)) as { body: Record<string, unknown> };
      const body = signed.body;

      if (rec.objKind === VfsObjKind.TreeOp) {
        const treeBody = validateTreeOpBodyShape(body, this.roomId, rec.nodeId);
        docRec.treeOps.set(opened.opHash!, {
          op: treeBody,
          opHash: opened.opHash!,
          signerRole: rec.signerRole,
        });
        this.foldTreeOps(docRec);
      } else if (rec.objKind === VfsObjKind.DocOp) {
        const docBody = body as unknown as VfsDocOpBody;
        const docOpHash = computeDocOpHash(docBody);
        loadedDocOps.set(docOpHash, { rec, body: docBody });
        this.cidByDocOpHash.set(docOpHash, rec.cid);
        this.docOpHashByCid.set(rec.cid, docOpHash);
        try {
          const applied = docRec.doc.applyOp(
            docBody,
            docOpHash,
            this.makeFugueApplyOpts(docBody.deviceId, {
              catchUpMode: true,
              maxOpPlaintextBytes: VFS_LEGACY_OP_MAX_PLAINTEXT_BYTES,
            }),
          );
          if (applied.rebuildDroppedOps.length > 0) {
            await this.purgeDocOpsByMetadata(nodeId, applied.rebuildDroppedOps);
          }
          if (applied.rejectedPending.length > 0) {
            await this.purgeDocOpsByMetadata(nodeId, applied.rejectedPending);
          }
        } catch {
          await this.purgeDocOpsByMetadata(nodeId, [
            { opHash: docOpHash, opId: rec.opId, deviceId: rec.deviceId, seq: rec.seq },
          ]);
        }
      } else if (rec.objKind === VfsObjKind.Commit) {
        const commitBody = validateCommitBodyShape(body, this.roomId, rec.nodeId);
        docRec.commits.set(commitBody.commitId, commitBody);
      }
    }

    // If the document's `create` TreeOp itself was purged, drop all remaining orphan records for `nodeId`.
    if (!docRec.created) {
      const leftover = this.sortedRecords.filter(r => r.nodeId === nodeId);
      for (const rec of leftover) {
        this.untrackIndexedRecord(rec.cid);
        await this.store.kvDelete(rec.opKvKey).catch(() => {});
        await this.store.kvDelete(vfsObjKey(this.roomId, rec.cid)).catch(() => {});
      }
      this.docs.delete(nodeId);
      await this.store.kvDelete(vfsNodeHeadKey(this.roomId, nodeId)).catch(() => {});
      return;
    }

    // Transitively purge any DocOps that depended directly or indirectly on a purged revocation op.
    if (purgedDocOpHashes.size > 0 && loadedDocOps.size > 0) {
      const invalidHashes = new Set<string>(purgedDocOpHashes);
      let changed = true;
      while (changed) {
        changed = false;
        for (const [opHash, entry] of loadedDocOps) {
          if (invalidHashes.has(opHash)) continue;
          if (entry.body.parents.some(p => invalidHashes.has(p))) {
            invalidHashes.add(opHash);
            changed = true;
          }
        }
      }
      const dependentDrops: Array<{ opHash: string; opId: string; deviceId: string; seq: number }> = [];
      for (const opHash of invalidHashes) {
        if (purgedDocOpHashes.has(opHash)) continue;
        const entry = loadedDocOps.get(opHash);
        if (entry) {
          dependentDrops.push({
            opHash,
            opId: entry.rec.opId,
            deviceId: entry.rec.deviceId,
            seq: entry.rec.seq,
          });
        }
      }
      if (dependentDrops.length > 0) {
        await this.purgeDocOpsByMetadata(nodeId, dependentDrops);
        // Re-run rebuild cleanly without those dependent ops.
        await this.rebuildDocFromStore(nodeId);
        return;
      }
    }

    this.recomputeDocUpdatedMeta(docRec);
    const nodeHeadKey = vfsNodeHeadKey(this.roomId, nodeId);
    const nodeHeadBytes = await this.sealDeviceLocal(nodeHeadKey, this.buildNodeHeadPayload(docRec));
    await this.store.kvPut(nodeHeadKey, nodeHeadBytes);
  }

  /**
   * Reconciles already-held records and buffered orphans against host-signed `revocationCutoffs`
   * so existing replicas that received uncertified extra ops converge identically with newcomers (R2-B3).
   * Round 10: every record of `deviceIds` is judged by the held cutoff with the smallest epoch above its own (the removal
   * that ended the period it was signed in); a record no held cutoff covers is left as it is.
   */
  private async reconcileRevocationCutoffs(deviceIds: Iterable<string>): Promise<void> {
    const affectedNodeIds = new Set<string>();
    const affectedDevices = new Set<string>();
    const purgedDocOpHashesByNode = new Map<string, Set<string>>();

    for (const devId of new Set(deviceIds)) {
      const held = this.keyring.revocationCutoffsOf(devId);
      if (held.length === 0) continue;
      // Purge disallowed buffered orphans for this device.
      const orphanCidsToDrop: string[] = [];
      for (const bucket of this.pendingOrphanByNode.values()) {
        for (const entry of bucket.values()) {
          if (entry.record.deviceId !== devId) continue;
          const cutoff = coveringRevocationCutoff(held, entry.record.epoch);
          if (
            cutoff
            && !isRecordAllowedByRevocationCutoff(cutoff, {
              epoch: entry.record.epoch,
              seq: entry.record.seq,
              lamport: 0,
              cid: entry.record.cid,
            })
          ) {
            orphanCidsToDrop.push(entry.record.cid);
          }
        }
      }
      for (const cid of orphanCidsToDrop) {
        this.deletePendingOrphanByCid(cid);
      }

      // Purge any already-persisted records from `devId` rejected by the host-signed cutoff.
      const heldForDev = [...this.recordsByCid.values()].filter(r => r.deviceId === devId);
      for (const rec of heldForDev) {
        const cutoff = coveringRevocationCutoff(held, rec.epoch);
        const allowed = !cutoff || isRecordAllowedByRevocationCutoff(cutoff, {
          epoch: rec.epoch,
          seq: rec.seq,
          lamport: rec.lamport ?? 0,
          cid: rec.cid,
        });
        if (!allowed) {
          const docOpHash = this.docOpHashByCid.get(rec.cid);
          if (docOpHash) {
            let set = purgedDocOpHashesByNode.get(rec.nodeId);
            if (!set) {
              set = new Set();
              purgedDocOpHashesByNode.set(rec.nodeId, set);
            }
            set.add(docOpHash);
          }
          this.untrackIndexedRecord(rec.cid);
          await this.store.kvDelete(rec.opKvKey).catch(() => {});
          await this.store.kvDelete(vfsObjKey(this.roomId, rec.cid)).catch(() => {});
          affectedNodeIds.add(rec.nodeId);
          affectedDevices.add(devId);
        }
      }
    }

    for (const devId of affectedDevices) {
      this.recomputeDeviceClockFromRecords(devId);
    }
    for (const nodeId of affectedNodeIds) {
      await this.rebuildDocFromStore(nodeId, purgedDocOpHashesByNode.get(nodeId));
    }
  }

  /** Recomputes `docRec.updatedAt`, `updatedBy`, and `latestCommitId` deterministically from surviving ops (N8). */
  private recomputeDocUpdatedMeta(docRec: DocRecord): void {
    let bestAt = 0;
    let bestLamport = 0;
    let bestTie = '';
    let bestBy = docRec.createdBy;
    let bestCommitId: string | undefined;
    let bestCommitAt = -1;
    let bestCommitLamport = -1;
    let bestCommitTie = '';

    const consider = (at: number, lamport: number, tie: string, memberId: string) => {
      if (
        at > bestAt
        || (at === bestAt && lamport > bestLamport)
        || (at === bestAt && lamport === bestLamport && tie > bestTie)
      ) {
        bestAt = at;
        bestLamport = lamport;
        bestTie = tie;
        bestBy = memberId;
      }
    };

    for (const item of docRec.treeOps.values()) {
      consider(item.op.at, item.op.lamport, item.opHash, item.op.memberId);
    }
    for (const rec of docRec.doc.getAppliedOps()) {
      consider(rec.op.at, rec.op.lamport, rec.opHash, rec.op.memberId);
    }
    for (const commit of docRec.commits.values()) {
      consider(commit.at, commit.lamport, commit.commitId, commit.memberId);
      if (
        commit.lamport > bestCommitLamport
        || (commit.lamport === bestCommitLamport && commit.at > bestCommitAt)
        || (commit.lamport === bestCommitLamport && commit.at === bestCommitAt && commit.commitId > bestCommitTie)
      ) {
        bestCommitLamport = commit.lamport;
        bestCommitAt = commit.at;
        bestCommitTie = commit.commitId;
        bestCommitId = commit.commitId;
      }
    }

    if (bestAt > 0) {
      docRec.updatedAt = bestAt;
      docRec.updatedBy = bestBy;
    }
    if (bestCommitId !== undefined) {
      docRec.latestCommitId = bestCommitId;
    }
  }

  private foldTreeOps(docRec: DocRecord): void {
    // B3 defense-in-depth: resolve `create` immutably BEFORE non-create ops, preferring human
    // creators strictly over agents if conflicting legacy creates ever existed on disk.
    const creates: StoredTreeOp[] = [];
    const rest: StoredTreeOp[] = [];
    for (const item of docRec.treeOps.values()) {
      if (item.op.action.t === 'create') creates.push(item);
      else rest.push(item);
    }
    creates.sort((a, b) => {
      const roleRankA = a.signerRole === 'human' ? 0 : 1;
      const roleRankB = b.signerRole === 'human' ? 0 : 1;
      if (roleRankA !== roleRankB) return roleRankA - roleRankB;
      return compareTreeOpOrder(a, b);
    });
    rest.sort(compareTreeOpOrder);

    let created = false;
    let rawPath = '';
    let deleted = false;
    let createdBy = '';
    let createdByRole: VfsActorRole = 'agent';
    let createdByDeviceId = '';
    let createdLamport = Number.MAX_SAFE_INTEGER;
    let createdDeviceId = '';
    let createdSeq = Number.MAX_SAFE_INTEGER;
    let updatedBy = docRec.updatedBy;
    let updatedAt = docRec.updatedAt;

    const canonicalCreate = creates[0];
    if (canonicalCreate && canonicalCreate.op.action.t === 'create') {
      const { op } = canonicalCreate;
      const createAct = op.action;
      if (createAct.t === 'create') {
        created = true;
        rawPath = normalizeVfsPath(createAct.path);
        deleted = false;
        createdBy = op.memberId;
        createdByRole = canonicalCreate.signerRole === 'human' ? 'human' : 'agent';
        createdByDeviceId = op.deviceId;
        createdLamport = op.lamport;
        createdDeviceId = op.deviceId;
        createdSeq = op.seq;
        if (op.at >= updatedAt) {
          updatedAt = op.at;
          updatedBy = op.memberId;
        }
      }
    }

    for (const item of rest) {
      const { op, signerRole } = item;
      const act = op.action;
      if (!created) continue;
      if (act.t === 'delete') {
        // Decision 4: humans can soft-delete any doc; agents can only soft-delete docs they created.
        if (signerRole !== 'human' && op.memberId !== createdBy) continue;
        deleted = true;
        if (op.at >= updatedAt) {
          updatedAt = op.at;
          updatedBy = op.memberId;
        }
      } else if (act.t === 'restore') {
        // Decision 4: humans-only restore.
        if (signerRole !== 'human') continue;
        deleted = false;
        if (act.path !== undefined) {
          rawPath = normalizeVfsPath(act.path);
        }
        if (op.at >= updatedAt) {
          updatedAt = op.at;
          updatedBy = op.memberId;
        }
      } else if (act.t === 'rename') {
        rawPath = normalizeVfsPath(act.path);
        if (op.at >= updatedAt) {
          updatedAt = op.at;
          updatedBy = op.memberId;
        }
      }
    }

    docRec.created = created;
    docRec.rawPath = rawPath;
    docRec.deleted = deleted;
    docRec.createdBy = createdBy;
    docRec.createdByRole = createdByRole;
    docRec.createdByDeviceId = createdByDeviceId;
    docRec.createdLamport = createdLamport;
    docRec.createdDeviceId = createdDeviceId;
    docRec.createdSeq = createdSeq;
    docRec.updatedBy = updatedBy;
    docRec.updatedAt = updatedAt;
  }

  /** Computes the causal DAG frontier of `docRec.treeOps` (only unreferenced tips, capped to <= 16). */
  private treeOpFrontier(docRec: DocRecord): string[] {
    const referenced = new Set<string>();
    for (const item of docRec.treeOps.values()) {
      for (const parent of item.op.parents) {
        referenced.add(parent);
      }
    }
    const tips = [...docRec.treeOps.keys()].filter(hash => !referenced.has(hash)).sort();
    return tips.slice(0, 16);
  }

  /** Computes deterministic conflict-resolved display paths across all live docs. */
  private computeDisplayPaths(): Map<string, { displayPath: string; hasConflict: boolean }> {
    const groups = new Map<string, DocRecord[]>();
    for (const rec of this.docs.values()) {
      if (!rec.created || rec.deleted) continue;
      const folded = foldVfsPath(rec.rawPath);
      const bucket = groups.get(folded) ?? [];
      bucket.push(rec);
      groups.set(folded, bucket);
    }

    const out = new Map<string, { displayPath: string; hasConflict: boolean }>();
    for (const bucket of groups.values()) {
      bucket.sort(compareCreateOrder);
      const first = bucket[0]!;
      out.set(first.nodeId, { displayPath: first.rawPath, hasConflict: false });
      for (let i = 1; i < bucket.length; i++) {
        const loser = bucket[i]!;
        out.set(loser.nodeId, {
          displayPath: conflictPath(loser.rawPath, loser.nodeId),
          hasConflict: true,
        });
      }
    }
    return out;
  }

  private displayPathFor(docRec: DocRecord, displayMap?: Map<string, { displayPath: string; hasConflict: boolean }>): {
    displayPath: string;
    hasConflict: boolean;
  } {
    if (docRec.deleted) {
      return { displayPath: docRec.rawPath, hasConflict: false };
    }
    const map = displayMap ?? this.computeDisplayPaths();
    return map.get(docRec.nodeId) ?? { displayPath: docRec.rawPath, hasConflict: false };
  }

  private resolveDoc(nodeIdOrPath: string, includeDeleted = false): DocRecord {
    if (typeof nodeIdOrPath !== 'string' || nodeIdOrPath.length === 0) {
      throw new VfsError('VFS_NOT_FOUND', 'Document identifier or path is required.');
    }

    // 1. Direct lookup by UUID `nodeId`.
    const direct = this.docs.get(nodeIdOrPath.toLowerCase());
    if (direct && direct.created) {
      if (!includeDeleted && direct.deleted) {
        throw new VfsError('VFS_NOT_FOUND', `Document "${nodeIdOrPath}" is soft-deleted.`);
      }
      return direct;
    }

    // 2. Lookup by resolved display path or raw path (case-folded).
    let normalized: string;
    try {
      normalized = normalizeVfsPath(nodeIdOrPath);
    } catch {
      throw new VfsError('VFS_NOT_FOUND', `Document "${nodeIdOrPath}" not found.`);
    }
    const targetFolded = foldVfsPath(normalized);
    const displayMap = this.computeDisplayPaths();

    // Prefer exact match against conflict-resolved displayPath on live docs first.
    for (const rec of this.docs.values()) {
      if (!rec.created || rec.deleted) continue;
      const resolved = displayMap.get(rec.nodeId)?.displayPath ?? rec.rawPath;
      if (foldVfsPath(resolved) === targetFolded) {
        return rec;
      }
    }

    // Fall back to soft-deleted docs when `includeDeleted` is requested (e.g. `restoreDoc`, `readDoc`).
    if (includeDeleted) {
      const deletedMatches = [...this.docs.values()]
        .filter(r => r.created && r.deleted && foldVfsPath(r.rawPath) === targetFolded)
        .sort((a, b) => b.updatedAt - a.updatedAt);
      if (deletedMatches.length > 0) {
        return deletedMatches[0]!;
      }
    }

    throw new VfsError('VFS_NOT_FOUND', `Document "${nodeIdOrPath}" not found.`);
  }

  private nextSeq(): number {
    this.deviceSeq += 1;
    if (this.deviceSeq > VFS_MAX_SEQ) {
      throw new VfsError('VFS_LIMIT_EXCEEDED', `Device sequence number exceeded ${VFS_MAX_SEQ}.`);
    }
    return this.deviceSeq;
  }

  private nextLamport(): number {
    this.lamport = Math.min(VFS_MAX_LAMPORT, this.lamport + 1);
    return this.lamport;
  }

  /** Tiny per-record clock & host-pin root persisted at `vfsMetaKey` (R2-M5). */
  private buildMetaSnapshot(): PersistedEngineMeta {
    return {
      v: 1,
      deviceSeq: this.deviceSeq,
      lamport: this.lamport,
      ...(this.keyring.hostPin ? { pinnedHost: this.keyring.hostPin } : {}),
    };
  }

  /** Heavy keyring bundles & sync bookkeeping persisted separately on epoch/grant changes only (R2-M5). */
  private buildKeyringMetaSnapshot(): PersistedKeyringMeta {
    return {
      v: 1,
      epochBundles: [...this.epochBundles.values()].sort((a, b) => a.header.body.epoch - b.header.body.epoch),
      keyringSyncState: this.keyring.exportSyncState(),
    };
  }

  private async persistKeyringMeta(): Promise<void> {
    const key = vfsKeyringMetaKey(this.roomId);
    const bytes = await this.sealDeviceLocal(key, this.buildKeyringMetaSnapshot());
    await this.store.kvPut(key, bytes);
  }

  /** Persists updated keyring sync state (`rotatedRevokedIds`, `grantedDevices`) durably (H4 / R2-M5). */
  async persistKeyringSyncState(): Promise<void> {
    await this.serializeWrite(() => this.persistKeyringMeta());
  }

  private buildNodeHeadPayload(docRec: DocRecord): PersistedNodeHead {
    return {
      v: 1,
      nodeId: docRec.nodeId,
      rawPath: docRec.rawPath,
      deleted: docRec.deleted,
      createdBy: docRec.createdBy,
      updatedBy: docRec.updatedBy,
      updatedAt: docRec.updatedAt,
      currentRev: docRec.doc.frontierRev(),
      ...(docRec.latestCommitId ? { latestCommitId: docRec.latestCommitId } : {}),
    };
  }

  private async writeSealedDocSnapshot(docRec: DocRecord, includeOpLog: boolean): Promise<string> {
    const checkpoint = docRec.doc.exportCheckpoint({ includeOpLog });
    const plaintext = utf8Bytes(canonicalJson(checkpoint));
    const snapDigest = await sha256Hex(plaintext);
    const snapKey = vfsSnapKey(this.roomId, docRec.nodeId, this.nowFn(), snapDigest);
    const sealed = await sealVfsEnvelope({
      roomId: this.roomId,
      epoch: 0,
      objKind: VfsObjKind.Snap,
      key: this.deviceSealKey,
      plaintext,
      bindingKey: snapKey,
    });
    await this.store.kvPut(snapKey, sealed.bytes);
    docRec.deltaOpsSinceSnap = 0;
    docRec.deltaBytesSinceSnap = 0;

    // Prune older snapshots for this node (keep at most 2 latest snapshots).
    const allSnaps = await this.store.kvScanPrefix(vfsSnapPrefix(this.roomId, docRec.nodeId));
    if (allSnaps.length > 2) {
      const obsolete = allSnaps.slice(0, allSnaps.length - 2);
      for (const old of obsolete) {
        if (old.key === snapKey) continue;
        await this.store.kvDelete(old.key).catch(() => {});
      }
    }
    return snapKey;
  }

  /**
   * Hard compaction persistence (N3 / R2-B2): seals a compact `includeOpLog: false` snapshot
   * covering the compacted CRDT tree + `knownOpHashes` (and prunes old `snap:*` snapshots beyond 2).
   *
   * IMPORTANT (R2-B2): Compaction drops ONLY the in-memory op log (`doc.compact()`). It MUST NOT
   * delete `op:*`, `obj:*`, or `commit:*` KV records because wire anti-entropy ships signed ops
   * (never snapshots) — preserving full history for late joiners, keeping `frontierHash` identical
   * across replicas compacting at different times, and never deleting records referenced by pending ops.
   */
  private async persistCompactedCheckpoint(docRec: DocRecord): Promise<void> {
    await this.writeSealedDocSnapshot(docRec, false);
  }

  private async maybeWriteDocCheckpoint(
    docRec: DocRecord,
    deltaBytes: number,
    compacted = false,
  ): Promise<void> {
    if (compacted) {
      await this.persistCompactedCheckpoint(docRec);
      return;
    }
    docRec.deltaOpsSinceSnap += 1;
    docRec.deltaBytesSinceSnap += deltaBytes;
    if (docRec.deltaOpsSinceSnap < VFS_SNAP_EVERY_OPS && docRec.deltaBytesSinceSnap < VFS_SNAP_EVERY_BYTES) {
      return;
    }
    // R2-H1: Preserve `hasCheckpointBase` across restarts by omitting tail-only opLog once compacted.
    await this.writeSealedDocSnapshot(docRec, !docRec.doc.hasCheckpointBase());
  }

  private emitChange(event: Omit<VfsChangeEvent, 'cursor' | 'roomId'>): VfsChangeEvent {
    const full: VfsChangeEvent = {
      cursor: ++this.changeCursor,
      roomId: this.roomId,
      ...event,
    };
    this.changeEvents.push(full);
    if (this.changeEvents.length > MAX_CHANGE_FEED_EVENTS) {
      this.changeEvents.splice(0, this.changeEvents.length - MAX_CHANGE_FEED_EVENTS);
    }
    for (const listener of this.changeListeners) {
      try {
        listener(full);
      } catch {
        // Passive listeners must never break engine mutations.
      }
    }
    return full;
  }

  /** Subscribes to passive VFS change events (returns an unsubscribe function). */
  onChange(listener: (event: VfsChangeEvent) => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  /** Returns passive change events strictly newer than `afterCursor` (non-waking `listen` feed). */
  recentChanges(afterCursor = 0): { events: VfsChangeEvent[]; cursor: number } {
    const events = this.changeEvents.filter(e => e.cursor > afterCursor);
    return { events, cursor: this.changeCursor };
  }

  // -------------------------------------------------------------------------
  // Live-Edit Coalescing API (`VfsEditCoalescer`, M3 / R2-M10)
  // -------------------------------------------------------------------------

  /** Updates the live-edit coalescer transport mode (`'webrtc'` 300ms vs `'relay'` 1000ms; M3). */
  setTransportMode(mode: VfsTransportMode): void {
    this.editCoalescer.setTransport(mode);
  }

  getTransportMode(): VfsTransportMode {
    return this.editCoalescer.transport;
  }

  pendingLiveEditCount(nodeId?: string): number {
    return this.editCoalescer.pendingCount(nodeId);
  }

  /**
   * Queues an interactive live edit on `nodeIdOrPath` through `VfsEditCoalescer` so rapid keystrokes
   * coalesce into bounded ops (`300 ms` WebRTC / `1,000 ms` Relay, `<= 2,000 ms` max batch window).
   */
  enqueueLiveEdit(nodeIdOrPath: string, edit: VfsLiveEdit): string {
    const docRec = this.resolveDoc(nodeIdOrPath, false);
    this.editCoalescer.enqueue(docRec.nodeId, edit);
    return docRec.nodeId;
  }

  /** Flushes queued coalesced live edits for one doc (or all docs when omitted) and returns written results. */
  async flushLiveEdits(nodeIdOrPath?: string, reason: VfsFlushReason = 'manual'): Promise<VfsWriteResult[]> {
    return this.serializeWrite(async () => {
      this.lastFlushedLiveResults = [];
      if (nodeIdOrPath !== undefined) {
        const targetId = this.docs.has(nodeIdOrPath.toLowerCase())
          ? nodeIdOrPath.toLowerCase()
          : this.resolveDoc(nodeIdOrPath, true).nodeId;
        await this.editCoalescer.flush(targetId, reason);
      } else {
        await this.editCoalescer.flushAll(reason);
      }
      const out = this.lastFlushedLiveResults;
      this.lastFlushedLiveResults = [];
      return out;
    });
  }

  private async flushCoalescedEditsUnlocked(
    nodeId: string,
    edits: readonly VfsLiveEdit[],
    reason: VfsFlushReason,
  ): Promise<void> {
    if (edits.length === 0 || !this.keyring.isInitialized()) return;
    const docRec = this.docs.get(nodeId);
    if (!docRec || !docRec.created || docRec.deleted) return;

    let cps = validateTextScalars(docRec.doc.getText());
    for (const edit of edits) {
      if (edit.op === 'set') {
        cps = validateTextScalars(edit.content);
      } else if (edit.op === 'insert') {
        const pos = Math.max(0, Math.min(cps.length, edit.index));
        const ins = validateTextScalars(edit.text);
        cps = [...cps.slice(0, pos), ...ins, ...cps.slice(pos)];
      } else if (edit.op === 'delete') {
        const pos = Math.max(0, Math.min(cps.length, edit.index));
        const delLen = Math.max(0, Math.min(cps.length - pos, edit.length));
        cps = [...cps.slice(0, pos), ...cps.slice(pos + delLen)];
      } else if (edit.op === 'replace') {
        const pos = Math.max(0, Math.min(cps.length, edit.index));
        const delLen = Math.max(0, Math.min(cps.length - pos, edit.length));
        const ins = validateTextScalars(edit.text);
        cps = [...cps.slice(0, pos), ...ins, ...cps.slice(pos + delLen)];
      }
    }
    const nextText = cps.join('');
    if (nextText === docRec.doc.getText()) return;

    const written = await this.writeDocInternal(
      {
        nodeIdOrPath: nodeId,
        content: nextText,
        requestId: crypto.randomUUID().toLowerCase(),
      },
      true,
    );
    this.lastFlushedLiveResults.push(written);
    try {
      this.onLiveFlush?.(written, reason);
    } catch {
      // Passive callback must never break coalescer flush.
    }
    if (written.outbound.length > 0 && this.onCoalescedOutbound) {
      try {
        this.onCoalescedOutbound(written.outbound, written, reason);
      } catch {
        // Outbound listener must never break coalescer flush.
      }
    }
  }

  private normalizeTargetForFingerprint(target: string): string {
    const trimmed = target.trim();
    if (LOWER_UUID.test(trimmed.toLowerCase())) return trimmed.toLowerCase();
    try {
      return foldVfsPath(normalizeVfsPath(trimmed));
    } catch {
      return trimmed.toLowerCase();
    }
  }

  private async computeRequestFingerprint(
    kind: PersistedReceipt['kind'],
    payload: Record<string, unknown>,
    explicit?: string,
  ): Promise<string> {
    if (explicit !== undefined) return explicit;
    return sha256Hex(utf8Bytes(canonicalJson({ kind, ...payload })));
  }

  private async checkIdempotentReceipt<T>(
    actorId: string,
    requestId: string,
    kind: PersistedReceipt['kind'],
    fingerprint: string,
  ): Promise<T | undefined> {
    const reqKey = vfsReqKey(this.roomId, actorId, requestId);
    const existing = this.receipts.get(reqKey);
    if (!existing) return undefined;
    const mismatch = existing.fingerprint !== undefined
      ? existing.fingerprint !== fingerprint
      : existing.kind !== kind;
    if (mismatch) {
      throw new VfsError(
        'VFS_REQUEST_ID_CONFLICT',
        `Request ID "${requestId}" was already used for a different VFS operation (${existing.kind}) or target.`,
        {
          status: 409,
          details: { requestId, previousKind: existing.kind, requestedKind: kind },
        },
      );
    }
    return {
      ...(existing.result as T),
      replayed: true,
      outbound: [],
    };
  }

  private async prepareReceiptKv(
    actorId: string,
    requestId: string,
    kind: PersistedReceipt['kind'],
    fingerprint: string,
    result: Record<string, unknown>,
  ): Promise<{ key: string; value: Uint8Array<ArrayBuffer>; receipt: PersistedReceipt }> {
    const key = vfsReqKey(this.roomId, actorId, requestId);
    const stripped = { ...result };
    delete stripped.outbound;
    delete stripped.replayed;
    const receipt: PersistedReceipt = {
      v: 1,
      requestId,
      actorId,
      at: this.nowFn(),
      kind,
      fingerprint,
      result: stripped,
    };
    const value = await this.sealDeviceLocal(key, receipt);
    return { key, value, receipt };
  }

  private async recordReceiptInMemoryAndPrune(key: string, receipt: PersistedReceipt): Promise<void> {
    this.receipts.set(key, receipt);
    const list = this.receiptKeysByActor.get(receipt.actorId) ?? [];
    list.push(key);
    while (list.length > VFS_MAX_RECEIPTS_PER_ACTOR) {
      const oldest = list.shift()!;
      this.receipts.delete(oldest);
      try {
        await this.store.kvDelete(oldest);
      } catch {
        // Best-effort pruning of expired idempotency receipts.
      }
    }
    this.receiptKeysByActor.set(receipt.actorId, list);
  }

  // -------------------------------------------------------------------------
  // Key Management API (Bootstrap, Rotate, Broadcast Accept, Delegated Grants)
  // -------------------------------------------------------------------------

  /**
   * Computes exact CID-committed host-observed revocation cutoffs for `revokedDeviceIds` (R2-B3):
   * - `seq`: largest contiguous head `k` with every `1..k` held by the host (`0` if seq 1 missing).
   * - `lamport`: max lamport among host-held ops for the device (`0` if none held).
   * - `<= 128` total held ops: `exactCids` (sorted exact 64-hex allowlist — blocks ALL unused seq holes!).
   * - `> 128` total held ops: `contiguousCidDigest` over `1..seq` + sorted `extraCids` (`<= 128`) for `seq > seq`.
   */
  async computeRevocationCutoffs(
    revokedDeviceIds: Iterable<string>,
  ): Promise<Record<string, VfsRevocationCutoff>> {
    const out: Record<string, VfsRevocationCutoff> = {};
    for (const devId of revokedDeviceIds) {
      if (typeof devId !== 'string' || !HEX_64.test(devId)) continue;
      const heldForDev: IndexedRecord[] = [];
      for (const rec of this.recordsByCid.values()) {
        if (rec.deviceId === devId) heldForDev.push(rec);
      }
      const seqs = this.deviceSeqNumbers.get(devId);
      let contiguousSeq = 0;
      if (seqs) {
        while (seqs.has(contiguousSeq + 1)) {
          contiguousSeq++;
        }
      }
      let maxLamport = 0;
      for (const rec of heldForDev) {
        if ((rec.lamport ?? 0) > maxLamport) maxLamport = rec.lamport ?? 0;
      }
      if (maxLamport === 0 && heldForDev.length > 0) {
        maxLamport = this.maxLamportByDevice.get(devId) ?? 0;
      }

      if (heldForDev.length <= VFS_REVOCATION_CUTOFF_MAX_CIDS) {
        const exactCids = heldForDev
          .map(r => r.cid)
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        out[devId] = {
          seq: contiguousSeq,
          lamport: maxLamport,
          exactCids,
        };
      } else {
        const prefixCids: string[] = [];
        const extraRecs: IndexedRecord[] = [];
        for (const rec of heldForDev) {
          if (rec.seq <= contiguousSeq) {
            prefixCids.push(rec.cid);
          } else {
            extraRecs.push(rec);
          }
        }
        extraRecs.sort((a, b) => (a.seq !== b.seq ? a.seq - b.seq : a.cid < b.cid ? -1 : a.cid > b.cid ? 1 : 0));
        if (extraRecs.length > VFS_REVOCATION_CUTOFF_MAX_CIDS) {
          // Round 10 (E5): past a seq gap the cutoff names at most 128 records; the rest are refused on every holder.
          console.warn(
            `Meshrooms VFS: cutoff for ${devId.slice(0, 8)} names ${VFS_REVOCATION_CUTOFF_MAX_CIDS} of ${extraRecs.length} records past seq ${contiguousSeq}; the rest are refused.`,
          );
        }
        const extraCids = extraRecs
          .slice(0, VFS_REVOCATION_CUTOFF_MAX_CIDS)
          .map(r => r.cid)
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        const contiguousCidDigest = await computeRevocationPrefixCidDigest(prefixCids);
        out[devId] = {
          seq: contiguousSeq,
          lamport: maxLamport,
          contiguousCidDigest,
          ...(extraCids.length > 0 ? { extraCids } : {}),
        };
      }
    }
    return out;
  }

  /** Estimates wire size of a `vfs-key-epoch` packet carrying VFS and optional canvas revocation cutoffs (R2-B5, R3-B1). */
  private estimateKeyEpochWireBytes(
    epoch: number,
    rosterVersion: number,
    revocationCutoffs?: Readonly<Record<string, VfsRevocationCutoff>>,
    canvasRevocationCutoffs?: Readonly<Record<string, VfsRevocationCutoff>>,
  ): number {
    const body = {
      kind: 'vfs-key-epoch',
      v: VFS_PROTOCOL_VERSION,
      roomId: this.roomId,
      epoch,
      prevEpochHash: PLACEHOLDER_HEX_64,
      rosterVersion,
      hostDeviceId: this.selfDeviceId,
      at: this.nowFn(),
      epk: PLACEHOLDER_EPK_88,
      keyCommit: PLACEHOLDER_HEX_64,
      ...(revocationCutoffs && Object.keys(revocationCutoffs).length > 0 ? { revocationCutoffs } : {}),
      ...(canvasRevocationCutoffs && Object.keys(canvasRevocationCutoffs).length > 0 ? { canvasRevocationCutoffs } : {}),
    };
    return utf8Bytes(
      JSON.stringify({
        kind: 'vfs-key-epoch',
        v: VFS_PROTOCOL_VERSION,
        roomId: this.roomId,
        header: { body, signature: PLACEHOLDER_SIG_88 },
      }),
    ).byteLength;
  }

  /** Partitions newly revoked VFS + optional canvas cutoffs into bounded batches (`<= 64` entries & `<= 18 KB` each; R2-B5, R3-B1). */
  private partitionRevocationCutoffBatches(
    cutoffs: Readonly<Record<string, VfsRevocationCutoff>>,
    canvasCutoffs: Readonly<Record<string, VfsRevocationCutoff>>,
    startEpoch: number,
    rosterVersion: number,
  ): Array<{
    revocationCutoffs?: Record<string, VfsRevocationCutoff>;
    canvasRevocationCutoffs?: Record<string, VfsRevocationCutoff>;
  }> {
    const devIds = [...new Set([...Object.keys(cutoffs), ...Object.keys(canvasCutoffs)])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (devIds.length === 0) return [];
    const maxBytes = VFS_KEY_PACKET_MAX_BYTES - VFS_ROTATION_PACKET_HEADROOM_BYTES;
    const batches: Array<{
      revocationCutoffs?: Record<string, VfsRevocationCutoff>;
      canvasRevocationCutoffs?: Record<string, VfsRevocationCutoff>;
    }> = [];
    let currentVfs: Record<string, VfsRevocationCutoff> = {};
    let currentCanvas: Record<string, VfsRevocationCutoff> = {};
    let currentCount = 0;

    const flush = () => {
      if (currentCount === 0) return;
      batches.push({
        ...(Object.keys(currentVfs).length > 0 ? { revocationCutoffs: currentVfs } : {}),
        ...(Object.keys(currentCanvas).length > 0 ? { canvasRevocationCutoffs: currentCanvas } : {}),
      });
      currentVfs = {};
      currentCanvas = {};
      currentCount = 0;
    };

    for (const devId of devIds) {
      const vfsC = cutoffs[devId];
      const cvC = canvasCutoffs[devId];
      const tentativeVfs = vfsC ? { ...currentVfs, [devId]: vfsC } : currentVfs;
      const tentativeCanvas = cvC ? { ...currentCanvas, [devId]: cvC } : currentCanvas;
      const nextCount = currentCount + 1;
      const estimated = this.estimateKeyEpochWireBytes(
        startEpoch + batches.length,
        rosterVersion,
        tentativeVfs,
        tentativeCanvas,
      );
      if (nextCount <= VFS_ROTATION_CUTOFF_BATCH_MAX && estimated <= maxBytes) {
        currentVfs = tentativeVfs;
        currentCanvas = tentativeCanvas;
        currentCount = nextCount;
        continue;
      }
      flush();
      // If a single device's VFS + canvas exact-CID cutoffs together exceed maxBytes, emit VFS and canvas in sequential epochs.
      const singleCombined = this.estimateKeyEpochWireBytes(
        startEpoch + batches.length,
        rosterVersion,
        vfsC ? { [devId]: vfsC } : undefined,
        cvC ? { [devId]: cvC } : undefined,
      );
      if (vfsC && cvC && singleCombined > maxBytes) {
        batches.push({ revocationCutoffs: { [devId]: vfsC } });
        batches.push({ canvasRevocationCutoffs: { [devId]: cvC } });
      } else {
        if (vfsC) currentVfs = { [devId]: vfsC };
        if (cvC) currentCanvas = { [devId]: cvC };
        currentCount = 1;
      }
    }
    flush();
    return batches;
  }

  /** Host-only Epoch-1 bootstrap: persists epoch 1 sealed under `deviceSealKey` and returns wire packets. */
  async bootstrapEpoch1(roster: SignedRoster): Promise<{
    epoch: number;
    record: VfsEpochRecord;
    packets: Array<VfsKeyEpochPacket | VfsKeyWrapPacket>;
  }> {
    return this.serializeWrite(async () => {
      // Round 12: minted staged and published only once written, as a key turn is (rotateEpoch).
      const minted = await this.keyring.bootstrapEpoch1(roster, { staged: true });
      const sealed = await sealEpochRecordForStorage(this.roomId, minted.record, this.deviceSealKey, minted.wrapChunks);
      const marksBefore = this.keyring.captureTurnMarks();
      const publish = () => {
        this.keyring.commitMinted([minted.record], roster.body.host);
        this.epochBundles.set(minted.record.epoch, { header: minted.header, wrapChunks: minted.wrapChunks });
      };
      let marksAfter: VfsTurnMarks;
      let keyringSnapshot: PersistedKeyringMeta;
      let metaSnapshot: PersistedEngineMeta;
      publish();
      try {
        const preRevoked = roster.body.removed.filter(r => r.revoked).map(r => r.id);
        if (preRevoked.length > 0) this.keyring.markRevokedRotated(preRevoked);
        this.keyring.markRemovalsTurned(roster.body.removed);
        for (const dev of roster.body.devices) {
          this.keyring.markDeviceGranted(dev.id, minted.record.epoch, dev.encVersion);
        }
        marksAfter = this.keyring.captureTurnMarks();
        keyringSnapshot = this.buildKeyringMetaSnapshot();
        metaSnapshot = this.buildMetaSnapshot();
      } finally {
        this.keyring.restoreTurnMarks(marksBefore);
        this.epochBundles.delete(minted.record.epoch);
      }
      const keyringKey = vfsKeyringMetaKey(this.roomId);
      const keyringBytes = await this.sealDeviceLocal(keyringKey, keyringSnapshot);
      const metaKey = vfsMetaKey(this.roomId);
      const metaBytes = await this.sealDeviceLocal(metaKey, metaSnapshot);
      await writeBeforePublish(this.store, {
        kvEntries: [
          { key: sealed.kvKey, value: sealed.bytes },
          { key: keyringKey, value: keyringBytes },
        ],
        publishKey: metaKey,
        publishValue: metaBytes,
      });
      const highestMeanwhile = this.keyring.highestSeenRosterVersion;
      publish();
      this.keyring.restoreTurnMarks(marksAfter);
      this.keyring.noteRosterVersion(highestMeanwhile);

      const packets: Array<VfsKeyEpochPacket | VfsKeyWrapPacket> = [
        wrapKeyEpochPacket(minted.header),
        ...minted.wrapChunks.map(wrapKeyWrapPacket),
      ];
      this.emitChange({
        kind: 'epoch-updated',
        epoch: minted.record.epoch,
        authorMemberId: this.selfMemberId,
        authorDeviceId: this.selfDeviceId,
        at: minted.record.createdAt,
        source: 'self',
      });
      return { epoch: minted.record.epoch, record: minted.record, packets };
    });
  }

  /**
   * Host-only forward epoch rotation (`RK_e -> RK_{e+1}`):
   * - R2-B5: Includes ONLY newly revoked devices (`!hasRotatedRevoked && !getRevocationCutoff`),
   *   batching cleanly across sequential epochs when `> 64` newly revoked devices or when exact CID
   *   cutoffs would exceed `VFS_KEY_PACKET_MAX_BYTES` (18,000 B).
   * - R2-B3: Signs exact CID-committed `revocationCutoffs` and reconciles local records against them.
   * - R2-M5: Persists `epochBundles` & `keyringSyncState` in `vfsKeyringMetaKey`.
   * - `retiredIds`: departed devices that are not revoked but must not get the new key either (a "Replace agent"
   *   handoff): they are remembered as rotated in a set of their own.
   * - Round 10: a cutoff is signed for every removal marked `cut` that no turn of this keyring left out (the entry's id
   *   and `at`), revoked or not, also when the device holds cutoffs from earlier removals; and, as before, for a revoked
   *   device that never had one. A removal from before `cut` (an upgrade) gets no new one.
   */
  async rotateEpoch(
    roster: SignedRoster,
    opts?: {
      revocationCutoffs?: Readonly<Record<string, VfsRevocationCutoff>>;
      canvasRevocationCutoffs?: Readonly<Record<string, VfsRevocationCutoff>>;
      retiredIds?: readonly string[];
    },
  ): Promise<{
    epoch: number;
    record: VfsEpochRecord;
    packets: Array<VfsKeyEpochPacket | VfsKeyWrapPacket>;
  }> {
    return this.serializeWrite(async () => {
      const newlyRevokedIds = [...new Set(roster.body.removed
        .filter(
          r => (r.cut === true && !this.keyring.hasTurnedForRemoval(r.id, r.at))
            || (r.revoked && !this.keyring.hasRotatedRevoked(r.id) && !this.keyring.getRevocationCutoff(r.id)),
        )
        .map(r => r.id))];
      const autoCutoffs = await this.computeRevocationCutoffs(newlyRevokedIds);
      const autoCanvasCutoffs = this.canvasCutoffProvider && newlyRevokedIds.length > 0
        ? await this.canvasCutoffProvider(newlyRevokedIds)
        : {};
      const mergedCutoffs: Record<string, VfsRevocationCutoff> = {
        ...autoCutoffs,
        ...(opts?.revocationCutoffs ?? {}),
      };
      const mergedCanvasCutoffs: Record<string, VfsRevocationCutoff> = {
        ...autoCanvasCutoffs,
        ...(opts?.canvasRevocationCutoffs ?? {}),
      };

      const startEpoch = this.keyring.activeEpoch + 1;
      const batches = this.partitionRevocationCutoffBatches(
        mergedCutoffs,
        mergedCanvasCutoffs,
        startEpoch,
        roster.body.version,
      );
      const rotationSteps: Array<{
        revocationCutoffs?: Record<string, VfsRevocationCutoff>;
        canvasRevocationCutoffs?: Record<string, VfsRevocationCutoff>;
      } | undefined> = batches.length > 0 ? batches : [undefined];

      const packets: Array<VfsKeyEpochPacket | VfsKeyWrapPacket> = [];
      const newCutoffsForReconcile: Record<string, VfsRevocationCutoffRecord> = {};
      const newCanvasCutoffsForReconcile: Record<string, VfsRevocationCutoffRecord> = {};
      // Round 12: the turn is minted staged. Nothing of it is in the keyring or `epochBundles` while any await of this
      // turn is pending (`handleHave`, grants, the key probe and canvas sealing read them outside `serializeWrite`), and
      // it is published only after its write succeeded. A failed write, or a process that ends before it, leaves no
      // epoch anyone could have been handed, so the next turn may mint the same number without splitting the room.
      const minted: Array<Awaited<ReturnType<VfsKeyring['rotateEpoch']>>> = [];
      let after = this.keyring.requireActiveEpoch();
      for (const batch of rotationSteps) {
        const m = await this.keyring.rotateEpoch(roster, {
          ...(batch?.revocationCutoffs ? { revocationCutoffs: batch.revocationCutoffs } : {}),
          ...(batch?.canvasRevocationCutoffs ? { canvasRevocationCutoffs: batch.canvasRevocationCutoffs } : {}),
          stagedAfter: after,
        });
        minted.push(m);
        after = m.record;
        packets.push(wrapKeyEpochPacket(m.header), ...m.wrapChunks.map(wrapKeyWrapPacket));
        for (const [devId, cutoff] of Object.entries(m.header.body.revocationCutoffs ?? {})) {
          if (!newCutoffsForReconcile[devId]) newCutoffsForReconcile[devId] = { ...cutoff, epoch: m.record.epoch };
        }
        for (const [devId, cutoff] of Object.entries(m.header.body.canvasRevocationCutoffs ?? {})) {
          if (!newCanvasCutoffsForReconcile[devId]) newCanvasCutoffsForReconcile[devId] = { ...cutoff, epoch: m.record.epoch };
        }
      }
      const finalMinted = minted[minted.length - 1]!;
      const publish = () => {
        this.keyring.commitMinted(minted.map(m => m.record), roster.body.host);
        for (const m of minted) this.epochBundles.set(m.record.epoch, { header: m.header, wrapChunks: m.wrapChunks });
      };

      // One synchronous step: the state after the turn, its snapshots, then the state before it again.
      const marksBefore = this.keyring.captureTurnMarks();
      let marksAfter: VfsTurnMarks;
      let keyringSnapshot: PersistedKeyringMeta;
      let metaSnapshot: PersistedEngineMeta;
      const toSeal: Array<{ rec: VfsEpochRecord; wrapChunks?: readonly VfsKeyWrapChunk[] }> = [];
      publish();
      try {
        // The marks go into the keyring state this turn writes (revoked, retired and per-removal marks alike).
        const allMarkedRevoked = [
          // A retirement signs a cutoff too (round 10), but is remembered as retired, not revoked.
          ...newlyRevokedIds.filter(id => roster.body.removed.some(r => r.id === id && r.revoked)),
          ...Object.keys(opts?.revocationCutoffs ?? {}),
          ...Object.keys(opts?.canvasRevocationCutoffs ?? {}),
        ];
        if (allMarkedRevoked.length > 0) this.keyring.markRevokedRotated(allMarkedRevoked);
        // Retired, not revoked: remembered apart, so a revocation of the same device later still rotates and signs a cutoff.
        this.keyring.markRetiredRotated((opts?.retiredIds ?? []).filter(id => roster.body.removed.some(r => r.id === id && !r.revoked)));
        // Round 9: the new epoch is wrapped only for the devices this roster lists, so it left out every removal it lists.
        this.keyring.markRemovalsTurned(roster.body.removed);
        for (const dev of roster.body.devices) {
          this.keyring.markDeviceGranted(dev.id, finalMinted.record.epoch, dev.encVersion);
        }
        marksAfter = this.keyring.captureTurnMarks();
        keyringSnapshot = this.buildKeyringMetaSnapshot();
        metaSnapshot = this.buildMetaSnapshot();
        for (let e = minted[0]!.record.epoch - 1; e <= finalMinted.record.epoch; e++) {
          const rec = this.keyring.getRecord(e);
          if (rec) toSeal.push({ rec: { ...rec }, wrapChunks: this.epochBundles.get(e)?.wrapChunks });
        }
      } finally {
        this.keyring.restoreTurnMarks(marksBefore);
        for (const m of minted) this.epochBundles.delete(m.record.epoch);
      }

      const kvEntries: Array<{ key: string; value: Uint8Array }> = [];
      for (const { rec, wrapChunks } of toSeal) {
        const sealed = await sealEpochRecordForStorage(this.roomId, rec, this.deviceSealKey, wrapChunks);
        kvEntries.push({ key: sealed.kvKey, value: sealed.bytes });
      }
      const keyringKey = vfsKeyringMetaKey(this.roomId);
      kvEntries.push({ key: keyringKey, value: await this.sealDeviceLocal(keyringKey, keyringSnapshot) });
      const metaKey = vfsMetaKey(this.roomId);
      const metaBytes = await this.sealDeviceLocal(metaKey, metaSnapshot);
      await writeBeforePublish(this.store, { kvEntries, publishKey: metaKey, publishValue: metaBytes });

      // Written: publish, synchronously. A roster version a grant noted meanwhile is kept (the higher one wins).
      const highestMeanwhile = this.keyring.highestSeenRosterVersion;
      publish();
      this.keyring.restoreTurnMarks(marksAfter);
      this.keyring.noteRosterVersion(highestMeanwhile);

      if (Object.keys(newCutoffsForReconcile).length > 0) {
        await this.reconcileRevocationCutoffs(Object.keys(newCutoffsForReconcile));
      }
      if (Object.keys(newCanvasCutoffsForReconcile).length > 0 && this.canvasCutoffReconciler) {
        await this.canvasCutoffReconciler(Object.keys(newCanvasCutoffsForReconcile));
      }

      this.emitChange({
        kind: 'epoch-updated',
        epoch: finalMinted.record.epoch,
        authorMemberId: this.selfMemberId,
        authorDeviceId: this.selfDeviceId,
        at: finalMinted.record.createdAt,
        source: 'self',
      });
      return { epoch: finalMinted.record.epoch, record: finalMinted.record, packets };
    });
  }

  private cutoffDevicesForInstalledEpochs(
    minInstalledEpoch: number,
    direct: Iterable<string>,
    field: 'revocationCutoffs' | 'canvasRevocationCutoffs',
  ): string[] {
    const ids = new Set<string>(direct);
    for (const epoch of this.keyring.listEpochs()) {
      if (epoch <= minInstalledEpoch) continue;
      const cutoffs = this.keyring.getRecord(epoch)?.header.body[field];
      if (!cutoffs) continue;
      for (const devId of Object.keys(cutoffs)) ids.add(devId);
    }
    return [...ids];
  }

  private async tryInstallBufferedEpoch(
    headerHash: string,
    ctx: VfsKeyAcceptContext,
  ): Promise<VfsEpochRecord | null> {
    const header = this.pendingKeyHeaders.get(headerHash);
    if (!header) return null;
    const chunks = this.pendingWrapChunks.get(headerHash) ?? [];
    const hasSelfWrap = chunks.some(c => Object.prototype.hasOwnProperty.call(c.body.wraps, this.selfDeviceId));
    if (!hasSelfWrap) return null;

    const record = await this.keyring.acceptEpochBroadcast({
      header,
      wrapChunks: chunks,
      roster: ctx.roster,
      trustedPriorHosts: ctx.trustedPriorHosts,
      currentHostFromVersion: ctx.currentHostFromVersion,
      trustedPriorAdmins: ctx.trustedPriorAdmins,
      currentAdminFromVersion: ctx.currentAdminFromVersion,
    });

    this.pendingKeyHeaders.delete(headerHash);
    this.pendingWrapChunks.delete(headerHash);
    this.epochBundles.set(record.epoch, { header, wrapChunks: [...chunks] });
    const headerCutoffs = header.body.revocationCutoffs;
    const headerCanvasCutoffs = header.body.canvasRevocationCutoffs;
    if (headerCutoffs) {
      this.keyring.markRevokedRotated(Object.keys(headerCutoffs));
    }
    if (headerCanvasCutoffs) {
      this.keyring.markRevokedRotated(Object.keys(headerCanvasCutoffs));
    }

    const sealed = await sealEpochRecordForStorage(this.roomId, record, this.deviceSealKey, chunks);
    const keyringKey = vfsKeyringMetaKey(this.roomId);
    const keyringBytes = await this.sealDeviceLocal(keyringKey, this.buildKeyringMetaSnapshot());
    const metaKey = vfsMetaKey(this.roomId);
    const metaBytes = await this.sealDeviceLocal(metaKey, this.buildMetaSnapshot());
    await writeBeforePublish(this.store, {
      kvEntries: [
        { key: sealed.kvKey, value: sealed.bytes },
        { key: keyringKey, value: keyringBytes },
      ],
      publishKey: metaKey,
      publishValue: metaBytes,
    });

    // R2-B3 replica reconciliation: purge any already-held ops excluded by the host-signed cutoff,
    // and unblock/re-judge any device whose higher-epoch cutoff waited on this backfilled epoch!
    const vfsCutoffIds = this.cutoffDevicesForInstalledEpochs(
      record.epoch,
      headerCutoffs ? Object.keys(headerCutoffs) : [],
      'revocationCutoffs',
    );
    if (vfsCutoffIds.length > 0) {
      await this.reconcileRevocationCutoffs(vfsCutoffIds);
    }
    const canvasCutoffIds = this.cutoffDevicesForInstalledEpochs(
      record.epoch,
      headerCanvasCutoffs ? Object.keys(headerCanvasCutoffs) : [],
      'canvasRevocationCutoffs',
    );
    if (canvasCutoffIds.length > 0 && this.canvasCutoffReconciler) {
      await this.canvasCutoffReconciler(canvasCutoffIds);
    }

    this.emitChange({
      kind: 'epoch-updated',
      epoch: record.epoch,
      authorDeviceId: header.body.hostDeviceId,
      at: record.createdAt,
      source: 'remote',
    });
    return record;
  }

  /** Verifies and buffers an inbound `vfs-key-epoch` packet, installing immediately if wraps are ready. */
  async acceptKeyEpoch(
    pkt: VfsKeyEpochPacket | VfsKeyEpochHeader,
    ctx: VfsKeyAcceptContext,
  ): Promise<{ accepted: boolean; installed: VfsEpochRecord | null }> {
    return this.serializeWrite(async () => {
      let header: VfsKeyEpochHeader;
      if (isVfsKeyEpochPacket(pkt, this.roomId)) {
        header = pkt.header;
      } else if (isValidKeyEpochHeaderShape(pkt) && pkt.body.roomId === this.roomId) {
        header = pkt;
      } else {
        throw new VfsError('VFS_INVALID_ENVELOPE', 'Invalid vfs-key-epoch packet.');
      }

      const historical = header.body.epoch >= 1 && header.body.epoch < this.keyring.activeEpoch;
      const { headerHash, priorHost } = await verifyKeyEpochHeader(header, {
        roomId: this.roomId,
        roster: ctx.roster,
        pinnedHost: this.keyring.hostPin,
        trustedPriorHosts: ctx.trustedPriorHosts,
        currentHostFromVersion: ctx.currentHostFromVersion,
        trustedPriorAdmins: ctx.trustedPriorAdmins,
        currentAdminFromVersion: ctx.currentAdminFromVersion,
        allowPriorHost: historical && (!!ctx.trustedPriorHosts || !!ctx.trustedPriorAdmins),
      });

      // Idempotent if we already hold this exact epoch header.
      const existing = this.keyring.getRecord(header.body.epoch);
      if (existing) {
        if (existing.headerHash === headerHash && existing.header.body.keyCommit === header.body.keyCommit) {
          this.noteObservedEpoch(header.body.epoch);
          return { accepted: true, installed: existing };
        }
        throw new VfsError('VFS_EPOCH_ROLLBACK', `Conflicting header for already-held epoch ${header.body.epoch}.`);
      }

      this.keyring.validateEpochHeaderPlacement({
        header,
        headerHash,
        priorHost,
        currentHostFromVersion: ctx.currentHostFromVersion,
        trustedPriorHosts: ctx.trustedPriorHosts,
      });

      this.noteObservedEpoch(header.body.epoch);

      if (this.pendingKeyHeaders.size >= MAX_PENDING_KEY_HEADERS && !this.pendingKeyHeaders.has(headerHash)) {
        const oldest = this.pendingKeyHeaders.keys().next().value;
        if (oldest !== undefined) {
          this.pendingKeyHeaders.delete(oldest);
          this.pendingWrapChunks.delete(oldest);
        }
      }
      this.pendingKeyHeaders.set(headerHash, header);
      const installed = await this.tryInstallBufferedEpoch(headerHash, ctx);
      return { accepted: true, installed };
    });
  }

  /** Verifies host signature on an inbound `vfs-key-wrap` packet and installs the epoch once its header is present. */
  async acceptKeyWrap(
    pkt: VfsKeyWrapPacket | VfsKeyWrapChunk,
    ctx: VfsKeyAcceptContext,
  ): Promise<{ accepted: boolean; installed: VfsEpochRecord | null }> {
    return this.serializeWrite(async () => {
      let chunk: VfsKeyWrapChunk;
      if (isVfsKeyWrapPacket(pkt, this.roomId)) {
        chunk = pkt.chunk;
      } else if (isValidKeyWrapChunkShape(pkt) && pkt.body.roomId === this.roomId) {
        chunk = pkt;
      } else {
        throw new VfsError('VFS_INVALID_ENVELOPE', 'Invalid vfs-key-wrap packet.');
      }

      // Verify sender is the verified host (or a verified prior host on an anchored backfill) and authenticate
      // the chunk signature BEFORE caching it in `epochBundles` or `pendingWrapChunks` (prevents wrap-cache poisoning).
      const senderDeviceId = chunk.body.senderDeviceId;
      const { headerHash, epoch } = chunk.body;
      const existing = this.keyring.getRecord(epoch);
      const historical = epoch >= 1 && epoch < this.keyring.activeEpoch;
      const activeAdmin = epoch >= 2 ? canDeviceAdminRoster(ctx.roster.body, senderDeviceId) : undefined;
      if (historical && !existing) {
        const next = this.keyring.getRecord(epoch + 1);
        if (next && next.header.body.prevEpochHash !== headerHash) {
          throw new VfsError(
            'VFS_EPOCH_ROLLBACK',
            `Backfilled key wrap for epoch ${epoch} does not match held epoch ${epoch + 1} prevEpochHash.`,
          );
        }
        if (!next) {
          let nearestLowerRosterVersion = 1;
          for (const heldEp of this.keyring.listEpochs()) {
            if (heldEp < epoch) nearestLowerRosterVersion = this.keyring.getRecord(heldEp)?.rosterVersion ?? 1;
          }
          const currentHostFrom = inferCurrentHostFromVersion(ctx.currentHostFromVersion, ctx.trustedPriorHosts);
          const currentAdminFrom = ctx.currentAdminFromVersion?.[senderDeviceId] ?? 1;
          const activeHostCovers = senderDeviceId === ctx.roster.body.host && currentHostFrom <= nearestLowerRosterVersion;
          const activeAdminCovers = !!activeAdmin && currentAdminFrom <= nearestLowerRosterVersion;
          if (!activeHostCovers && !activeAdminCovers) {
            throw new VfsError(
              'VFS_EPOCH_UNAUTHORIZED',
              `Backfilled key wrap for epoch ${epoch} across a host handoff requires held successor epoch ${epoch + 1}.`,
              { status: 403 },
            );
          }
        }
      }
      let senderSignPub: string | undefined;
      if (senderDeviceId === ctx.roster.body.host) {
        senderSignPub = ctx.roster.body.devices.find(d => d.id === senderDeviceId)?.sign
          ?? (historical
            ? resolvePriorHostPublicKey(
                senderDeviceId,
                existing?.rosterVersion,
                ctx.roster.body.version,
                ctx.trustedPriorHosts,
              )
            : undefined);
      } else if (activeAdmin) {
        senderSignPub = activeAdmin.sign;
      } else {
        if (!historical) {
          throw new VfsError('VFS_EPOCH_UNAUTHORIZED', 'VfsKeyWrapChunk sender is not the verified room host.', {
            status: 403,
          });
        }
        senderSignPub = resolvePriorHostPublicKey(
          senderDeviceId,
          existing?.rosterVersion,
          ctx.roster.body.version,
          ctx.trustedPriorHosts,
        ) ?? (epoch >= 2
          ? resolvePriorHostPublicKey(
              senderDeviceId,
              existing?.rosterVersion,
              ctx.roster.body.version,
              ctx.trustedPriorAdmins,
            )
          : undefined);
      }
      if (!senderSignPub) {
        throw new VfsError('VFS_EPOCH_UNAUTHORIZED', 'VfsKeyWrapChunk sender is not the verified room host.', {
          status: 403,
        });
      }
      const sigOk = await verify(
        senderSignPub,
        canonicalize({ d: VFS_KEY_WRAP_SIG_DOMAIN, body: chunk.body }),
        chunk.signature,
      );
      if (!sigOk) {
        throw new VfsError('VFS_INVALID_SIGNATURE', 'Invalid host signature on VfsKeyWrapChunk.');
      }

      this.noteObservedEpoch(epoch);
      if (existing && existing.headerHash === headerHash) {
        // Cache additional verified wrap chunks so this peer can serve them if needed, and return idempotently.
        const bundle = this.epochBundles.get(epoch);
        if (bundle && !bundle.wrapChunks.some(c => c.body.chunkIndex === chunk.body.chunkIndex)) {
          bundle.wrapChunks.push(chunk);
          await this.persistKeyringMeta();
        }
        return { accepted: true, installed: existing };
      }

      if (this.pendingWrapChunks.size >= MAX_PENDING_KEY_HEADERS && !this.pendingWrapChunks.has(headerHash)) {
        const oldest = this.pendingWrapChunks.keys().next().value;
        if (oldest !== undefined) this.pendingWrapChunks.delete(oldest);
      }
      const list = this.pendingWrapChunks.get(headerHash) ?? [];
      if (
        list.length < MAX_PENDING_WRAP_CHUNKS_PER_HEADER
        && !list.some(c => c.body.chunkIndex === chunk.body.chunkIndex)
      ) {
        list.push(chunk);
        this.pendingWrapChunks.set(headerHash, list);
      }

      const installed = await this.tryInstallBufferedEpoch(headerHash, ctx);
      return { accepted: true, installed };
    });
  }

  /** Creates a delegated `vfs-key-grant` wire packet (admitted human only, works while host is offline). */
  async createKeyGrant(
    target: RosterEntry,
    roster: SignedRoster,
    epochs?: readonly number[],
    opts?: { deferMarkGranted?: boolean },
  ): Promise<VfsKeyGrantPacket> {
    return this.serializeWrite(async () => {
      const grant = await this.keyring.createKeyGrant({
        recipient: target,
        roster,
        epochs,
      });
      if (!opts?.deferMarkGranted) {
        const maxGranted = epochs && epochs.length > 0 ? Math.max(...epochs) : this.keyring.activeEpoch;
        this.keyring.markDeviceGranted(target.id, maxGranted, target.encVersion);
        await this.persistKeyringMeta();
      }
      return wrapKeyGrantPacket(grant);
    });
  }

  /**
   * Creates one or more bounded `vfs-key-grant` wire packets (`<= 18,000 B` each) so rooms with
   * 20+ historical epochs never exceed wire packet limits. Pass `deferMarkGranted: true` and call
   * `confirmKeyGrantSent(...)` AFTER transport send succeeds so lost grants are retried (R2-M6).
   */
  async createKeyGrantPackets(
    target: RosterEntry,
    roster: SignedRoster,
    opts?: { epochs?: readonly number[]; maxPacketBytes?: number; deferMarkGranted?: boolean },
  ): Promise<VfsKeyGrantPacket[]> {
    return this.serializeWrite(async () => {
      const packets = await buildKeyGrantPackets(this.keyring, {
        recipient: target,
        roster,
        epochs: opts?.epochs,
        maxPacketBytes: opts?.maxPacketBytes,
      });
      if (!opts?.deferMarkGranted) {
        const maxGranted = opts?.epochs && opts.epochs.length > 0
          ? Math.max(...opts.epochs)
          : this.keyring.activeEpoch;
        this.keyring.markDeviceGranted(target.id, maxGranted, target.encVersion);
        await this.persistKeyringMeta();
      }
      return packets;
    });
  }

  /** Marks `deviceId` (at `encVersion`) as granted through `epoch` and persists durably AFTER send (R2-M6; idempotent no-op when already recorded). */
  async confirmKeyGrantSent(
    deviceId: string,
    encVersion: number,
    epoch = this.keyring.activeEpoch,
  ): Promise<void> {
    if (epoch < 1) return;
    await this.serializeWrite(async () => {
      if (!this.keyring.needsKeyGrant(deviceId, encVersion, epoch)) return;
      this.keyring.markDeviceGranted(deviceId, epoch, encVersion);
      await this.persistKeyringMeta();
    });
  }

  /** Verifies and installs a delegated `vfs-key-grant` packet (verifies host `keyCommit` on every epoch). */
  async acceptKeyGrant(
    pkt: VfsKeyGrantPacket | KeyringVfsKeyGrantPacket,
    ctx: VfsKeyAcceptContext,
  ): Promise<VfsEpochRecord[]> {
    return this.serializeWrite(async () => {
      let grant: KeyringVfsKeyGrantPacket;
      if (isVfsKeyGrantPacket(pkt, this.roomId)) {
        grant = pkt.grant;
      } else if (isValidKeyGrantPacketShape(pkt) && pkt.body.roomId === this.roomId) {
        grant = pkt;
      } else {
        throw new VfsError('VFS_INVALID_ENVELOPE', 'Invalid vfs-key-grant packet.');
      }

      const installed = await this.keyring.acceptKeyGrant({
        grant,
        roster: ctx.roster,
        trustedPriorHosts: ctx.trustedPriorHosts,
        currentHostFromVersion: ctx.currentHostFromVersion,
        trustedPriorAdmins: ctx.trustedPriorAdmins,
        currentAdminFromVersion: ctx.currentAdminFromVersion,
      });

      const kvEntries: Array<{ key: string; value: Uint8Array }> = [];
      const cutoffsToReconcile = new Set<string>();
      const canvasCutoffsToReconcile = new Set<string>();
      let minInstalledEpoch = Number.POSITIVE_INFINITY;
      for (const rec of installed) {
        if (rec.epoch < minInstalledEpoch) minInstalledEpoch = rec.epoch;
        const sealed = await sealEpochRecordForStorage(this.roomId, rec, this.deviceSealKey);
        kvEntries.push({ key: sealed.kvKey, value: sealed.bytes });
        const headerCutoffs = rec.header.body.revocationCutoffs;
        if (headerCutoffs) {
          this.keyring.markRevokedRotated(Object.keys(headerCutoffs));
          for (const devId of Object.keys(headerCutoffs)) cutoffsToReconcile.add(devId);
        }
        const headerCanvasCutoffs = rec.header.body.canvasRevocationCutoffs;
        if (headerCanvasCutoffs) {
          this.keyring.markRevokedRotated(Object.keys(headerCanvasCutoffs));
          for (const devId of Object.keys(headerCanvasCutoffs)) canvasCutoffsToReconcile.add(devId);
        }
      }
      const keyringKey = vfsKeyringMetaKey(this.roomId);
      const keyringBytes = await this.sealDeviceLocal(keyringKey, this.buildKeyringMetaSnapshot());
      kvEntries.push({ key: keyringKey, value: keyringBytes });
      const metaKey = vfsMetaKey(this.roomId);
      const metaBytes = await this.sealDeviceLocal(metaKey, this.buildMetaSnapshot());
      await writeBeforePublish(this.store, {
        kvEntries,
        publishKey: metaKey,
        publishValue: metaBytes,
      });

      const vfsCutoffIds = Number.isFinite(minInstalledEpoch)
        ? this.cutoffDevicesForInstalledEpochs(minInstalledEpoch, cutoffsToReconcile, 'revocationCutoffs')
        : [...cutoffsToReconcile];
      if (vfsCutoffIds.length > 0) {
        await this.reconcileRevocationCutoffs(vfsCutoffIds);
      }
      const canvasCutoffIds = Number.isFinite(minInstalledEpoch)
        ? this.cutoffDevicesForInstalledEpochs(minInstalledEpoch, canvasCutoffsToReconcile, 'canvasRevocationCutoffs')
        : [...canvasCutoffsToReconcile];
      if (canvasCutoffIds.length > 0 && this.canvasCutoffReconciler) {
        await this.canvasCutoffReconciler(canvasCutoffIds);
      }

      if (installed.length > 0) {
        const latest = installed[installed.length - 1]!;
        this.emitChange({
          kind: 'epoch-updated',
          epoch: latest.epoch,
          authorDeviceId: grant.body.granterDeviceId,
          at: grant.body.at,
          source: 'remote',
        });
      }
      return installed;
    });
  }

  // -------------------------------------------------------------------------
  // Record Sealing & Persistence Helper
  // -------------------------------------------------------------------------

  private async sealRecord<T extends VfsAuthorStamp & VfsSignedOpHeaderFields & { nodeId: string }>(
    body: T,
    objKind: VfsRecordObjKind,
    roomKey: Uint8Array,
    signerRole: VfsActorRole,
    isCreateTreeOp?: boolean,
  ): Promise<{
    packet: VfsRecordPacket;
    envelopeBytes: Uint8Array<ArrayBuffer>;
    indexEntry: IndexedRecord;
    indexKvValue: Uint8Array<ArrayBuffer>;
    opHash: string;
  }> {
    const sealed = await sealSignedVfsOp({
      body,
      objKind,
      roomKey,
      sign: this.signFn,
    });
    const opKvKey = vfsOpKey(this.roomId, body.nodeId, body.deviceId, body.seq, sealed.opHash);
    const indexPayload: PersistedOpIndexEntry = {
      v: 1,
      epoch: body.epoch,
      objKind,
      nodeId: body.nodeId,
      deviceId: body.deviceId,
      seq: body.seq,
      opId: body.opId,
      cid: sealed.cid,
      receivedAt: this.nowFn(),
      signerRole,
      signerMemberId: body.memberId,
      lamport: body.lamport,
      ...(objKind === VfsObjKind.TreeOp && isCreateTreeOp !== undefined ? { isCreateTreeOp } : {}),
    };
    const indexKvValue = await this.sealDeviceLocal(opKvKey, indexPayload);
    const packet: VfsRecordPacket = {
      kind: 'vfs-record',
      v: VFS_PROTOCOL_VERSION,
      roomId: this.roomId,
      epoch: body.epoch,
      objKind,
      nodeId: body.nodeId,
      deviceId: body.deviceId,
      seq: body.seq,
      opId: body.opId,
      cid: sealed.cid,
      env: bytesToBase64(sealed.envelope.bytes),
    };
    return {
      packet,
      envelopeBytes: sealed.envelope.bytes,
      indexEntry: {
        ...indexPayload,
        opKvKey,
        kvBytes: sealed.envelope.bytes.byteLength + indexKvValue.byteLength,
      },
      indexKvValue,
      opHash: sealed.opHash,
    };
  }

  // -------------------------------------------------------------------------
  // Document Read, List, History & Diff API
  // -------------------------------------------------------------------------

  listDocs(opts?: { includeDeleted?: boolean }): VfsDocSummary[] {
    const includeDeleted = opts?.includeDeleted ?? false;
    const displayMap = this.computeDisplayPaths();
    const results: VfsDocSummary[] = [];

    for (const rec of this.docs.values()) {
      if (!rec.created) continue;
      if (!includeDeleted && rec.deleted) continue;
      const { displayPath, hasConflict } = this.displayPathFor(rec, displayMap);
      const bytes = rec.doc.utf8ByteLength();
      results.push({
        nodeId: rec.nodeId,
        path: displayPath,
        rawPath: rec.rawPath,
        hasConflict,
        rev: rec.doc.frontierRev(),
        bytes,
        overSoftLimit: bytes > VFS_DOC_SOFT_LIMIT_BYTES,
        deleted: rec.deleted,
        createdBy: rec.createdBy,
        updatedBy: rec.updatedBy,
        updatedAt: rec.updatedAt,
      });
    }

    results.sort((a, b) => {
      if (a.path !== b.path) return a.path < b.path ? -1 : 1;
      return a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0;
    });
    return results;
  }

  private resolveTargetFrontier(docRec: DocRecord, rev: string): { frontier: string[]; label: string } {
    if (rev === 'head') {
      return { frontier: docRec.doc.frontier(), label: docRec.doc.frontierRev() };
    }
    if (rev === '' || rev === 'empty') {
      return { frontier: [], label: computeFrontierRev([]) };
    }
    const commit = docRec.commits.get(rev.toLowerCase());
    if (commit) {
      return { frontier: [...commit.docFrontier], label: commit.commitId };
    }
    const resolved = docRec.doc.resolveFrontier(rev);
    if (resolved) {
      return { frontier: resolved, label: rev };
    }
    // Check if any commit matches the `f:<16-hex>` digest even if frontierMap rolled over.
    for (const c of docRec.commits.values()) {
      if (c.docRev === rev) {
        return { frontier: [...c.docFrontier], label: rev };
      }
    }
    throw new VfsError('VFS_NOT_FOUND', `Revision "${rev}" not found on document ${docRec.nodeId}.`);
  }

  readDoc(nodeIdOrPath: string, opts?: { rev?: string }): VfsReadDocResult {
    const docRec = this.resolveDoc(nodeIdOrPath, true);
    const { displayPath } = this.displayPathFor(docRec);

    let text: string;
    let rev: string;
    if (opts?.rev !== undefined) {
      const target = this.resolveTargetFrontier(docRec, opts.rev);
      const materialized = docRec.doc.materializeAt(target.frontier);
      text = materialized.text;
      rev = materialized.rev;
    } else {
      text = docRec.doc.getText();
      rev = docRec.doc.frontierRev();
    }

    const bytes = utf8ByteLength(text);
    return {
      nodeId: docRec.nodeId,
      path: displayPath,
      rawPath: docRec.rawPath,
      rev,
      text,
      bytes,
      overSoftLimit: bytes > VFS_DOC_SOFT_LIMIT_BYTES,
      deleted: docRec.deleted,
      createdBy: docRec.createdBy,
      updatedBy: docRec.updatedBy,
      updatedAt: docRec.updatedAt,
    };
  }

  history(nodeIdOrPath: string, opts?: { limit?: number }): VfsHistoryEntry[] {
    const docRec = this.resolveDoc(nodeIdOrPath, true);
    const commits = [...docRec.commits.values()].sort((a, b) => {
      if (a.lamport !== b.lamport) return b.lamport - a.lamport;
      if (a.at !== b.at) return b.at - a.at;
      return a.commitId < b.commitId ? -1 : a.commitId > b.commitId ? 1 : 0;
    });

    const slice = opts?.limit !== undefined && opts.limit > 0 ? commits.slice(0, opts.limit) : commits;
    return slice.map(c => {
      const warnings = c.revertsCommit !== undefined
        ? detectConcurrentEditsDuringRevert(docRec.doc, c.revertOpHash)
        : [];
      return {
        commitId: c.commitId,
        scope: c.scope,
        nodeId: c.nodeId,
        rev: c.docRev,
        docFrontier: [...c.docFrontier],
        authorMemberId: c.memberId,
        authorDeviceId: c.deviceId,
        at: c.at,
        lamport: c.lamport,
        ...(c.message !== undefined ? { message: c.message } : {}),
        ...(c.path !== undefined ? { path: c.path } : {}),
        ...(c.revertsCommit !== undefined ? { revertsCommit: c.revertsCommit } : {}),
        ...(warnings.length > 0 ? { concurrentEditsDuringRevert: warnings } : {}),
      };
    });
  }

  /**
   * Attributes signed op signers (`op.memberId`) contributing to the document's current
   * revision (`doc.frontierRev()`), optionally bounded strictly to ops causally after
   * `opts.sinceRev`. Walks the applied op DAG rather than unchecked commit metadata or
   * writer-chosen Lamport/wall clocks, failing closed (`complete: false`) if `sinceRev`
   * cannot be cryptographically resolved as an ancestor or if intervening ops were
   * compacted away. Results are cached read-only per `(rev, commitCount, sinceRev)`.
   */
  attributeRevision(nodeIdOrPath: string, opts?: { sinceRev?: string }): VfsRevisionAttribution {
    const docRec = this.resolveDoc(nodeIdOrPath, true);
    const currentFrontier = docRec.doc.frontier();
    const currentRev = docRec.doc.frontierRev();
    const commitCount = docRec.commits.size;
    const cacheKey = opts?.sinceRev ?? '';

    let docCache = this.attributionCache.get(docRec);
    if (docCache && docCache.rev === currentRev && docCache.commitCount === commitCount) {
      const hit = docCache.entries.get(cacheKey);
      if (hit) return { ...hit, authorMemberIds: [...hit.authorMemberIds] };
    } else {
      docCache = { rev: currentRev, commitCount, entries: new Map() };
      this.attributionCache.set(docRec, docCache);
    }

    const remember = (result: VfsRevisionAttribution): VfsRevisionAttribution => {
      if (docCache.entries.size >= 8) {
        const oldestKey = docCache.entries.keys().next().value;
        if (oldestKey !== undefined) docCache.entries.delete(oldestKey);
      }
      docCache.entries.set(cacheKey, result);
      return { ...result, authorMemberIds: [...result.authorMemberIds] };
    };

    const hasCommitForRev = [...docRec.commits.values()].some(
      c => c.scope === 'doc' && c.docRev === currentRev && computeFrontierRev(c.docFrontier) === currentRev,
    );

    const applied = docRec.doc.getAppliedOps();
    const appliedByHash = new Map(applied.map(rec => [rec.opHash, rec]));

    const resolveLocalReceivedAt = (opHash: string | undefined): number | undefined => {
      if (!opHash) return undefined;
      const cid = this.cidByDocOpHash.get(opHash);
      if (!cid) return undefined;
      const idx = this.recordsByCid.get(cid);
      return idx && idx.receivedAt > 0 ? idx.receivedAt : undefined;
    };

    // Derive informational `latestAt` strictly from this replica's local `receivedAt` of the
    // newest locally applied op (never writer-supplied `at` clocks).
    let newestOverallOpHash: string | undefined;
    let newestOverallOrder = -1;
    for (const rec of applied) {
      if (rec.order > newestOverallOrder) {
        newestOverallOrder = rec.order;
        newestOverallOpHash = rec.opHash;
      }
    }
    const latestAt = resolveLocalReceivedAt(newestOverallOpHash);

    if (opts?.sinceRev !== undefined && opts.sinceRev === currentRev) {
      return remember({
        rev: currentRev,
        sinceRev: opts.sinceRev,
        complete: true,
        authorMemberIds: [],
        hasCommitForRev,
        ...(latestAt !== undefined ? { latestAt } : {}),
      });
    }

    const collectAuthors = (hashes: Iterable<string>): { authorMemberIds: string[]; complete: boolean } => {
      let complete = true;
      const found: Array<{ memberId: string; order: number }> = [];
      for (const h of hashes) {
        const rec = appliedByHash.get(h);
        if (!rec) {
          complete = false;
          continue;
        }
        found.push({ memberId: rec.op.memberId, order: rec.order });
      }
      found.sort((a, b) => b.order - a.order);
      const seen = new Set<string>();
      const authorMemberIds: string[] = [];
      for (const item of found) {
        if (!item.memberId || seen.has(item.memberId)) continue;
        seen.add(item.memberId);
        authorMemberIds.push(item.memberId);
      }
      return { authorMemberIds, complete };
    };

    const currentCone = docRec.doc.causalCone(currentFrontier);

    if (opts?.sinceRev === undefined) {
      if (currentFrontier.length === 0) {
        return remember({
          rev: currentRev,
          complete: true,
          authorMemberIds: docRec.createdBy ? [docRec.createdBy] : [],
          hasCommitForRev,
          ...(latestAt !== undefined ? { latestAt } : {}),
        });
      }
      const { authorMemberIds, complete } = collectAuthors(currentCone);
      return remember({
        rev: currentRev,
        complete,
        authorMemberIds,
        hasCommitForRev,
        ...(latestAt !== undefined ? { latestAt } : {}),
      });
    }

    // Resolve `sinceRev` strictly from the trusted local frontier map, or from a commit whose
    // `docFrontier` cryptographically hashes to `sinceRev` AND whose hashes are all locally applied.
    // Never trust unchecked writer-supplied `(docRev, docFrontier)` pairs.
    let sinceFrontier: string[] | null = null;
    if (opts.sinceRev === '' || opts.sinceRev === 'empty') {
      sinceFrontier = [];
    } else {
      const localResolved = docRec.doc.resolveFrontier(opts.sinceRev);
      if (localResolved !== null) {
        sinceFrontier = localResolved;
      } else {
        for (const c of docRec.commits.values()) {
          if (
            c.scope === 'doc' &&
            c.docRev === opts.sinceRev &&
            computeFrontierRev(c.docFrontier) === opts.sinceRev &&
            c.docFrontier.every(h => appliedByHash.has(h))
          ) {
            sinceFrontier = [...c.docFrontier];
            break;
          }
        }
      }
    }

    if (sinceFrontier === null) {
      const { authorMemberIds } = collectAuthors(currentCone);
      return remember({
        rev: currentRev,
        sinceRev: opts.sinceRev,
        complete: false,
        authorMemberIds,
        hasCommitForRev,
        ...(latestAt !== undefined ? { latestAt } : {}),
      });
    }

    const sinceIsAncestor = sinceFrontier.every(h => currentCone.has(h));
    if (!sinceIsAncestor) {
      const { authorMemberIds } = collectAuthors(currentCone);
      return remember({
        rev: currentRev,
        sinceRev: opts.sinceRev,
        complete: false,
        authorMemberIds,
        hasCommitForRev,
        ...(latestAt !== undefined ? { latestAt } : {}),
      });
    }

    let sinceCone: Set<string>;
    try {
      sinceCone = docRec.doc.causalCone(sinceFrontier);
    } catch {
      const { authorMemberIds } = collectAuthors(currentCone);
      return remember({
        rev: currentRev,
        sinceRev: opts.sinceRev,
        complete: false,
        authorMemberIds,
        hasCommitForRev,
        ...(latestAt !== undefined ? { latestAt } : {}),
      });
    }

    const deltaHashes: string[] = [];
    for (const h of currentCone) {
      if (!sinceCone.has(h)) deltaHashes.push(h);
    }
    const { authorMemberIds, complete } = collectAuthors(deltaHashes);
    return remember({
      rev: currentRev,
      sinceRev: opts.sinceRev,
      complete,
      authorMemberIds,
      hasCommitForRev,
      ...(latestAt !== undefined ? { latestAt } : {}),
    });
  }

  diff(nodeIdOrPath: string, fromRev: string, toRev = 'head'): VfsDiffResult {
    const docRec = this.resolveDoc(nodeIdOrPath, true);
    const { displayPath } = this.displayPathFor(docRec);
    const fromTarget = this.resolveTargetFrontier(docRec, fromRev);
    const toTarget = this.resolveTargetFrontier(docRec, toRev);

    const fromState = docRec.doc.materializeAt(fromTarget.frontier);
    const toState = docRec.doc.materializeAt(toTarget.frontier);
    const built = buildUnifiedDiff(displayPath, fromState.text, toState.text);
    return {
      nodeId: docRec.nodeId,
      path: displayPath,
      fromRev: fromState.rev,
      toRev: toState.rev,
      ...built,
    };
  }

  // -------------------------------------------------------------------------
  // Document Mutation API (Create, Write, Patch, Revert, Delete, Restore)
  // -------------------------------------------------------------------------

  async createDoc(params: {
    path: string;
    content: string;
    requestId: string;
    requestFingerprint?: string;
    message?: string;
    actorMemberId?: string;
    actorRole?: VfsActorRole;
  }): Promise<VfsWriteResult> {
    return this.serializeWrite(() => this.createDocUnlocked(params));
  }

  private async createDocUnlocked(params: {
    path: string;
    content: string;
    requestId: string;
    requestFingerprint?: string;
    message?: string;
    actorMemberId?: string;
    actorRole?: VfsActorRole;
  }): Promise<VfsWriteResult> {
    const activeEpoch = this.keyring.requireActiveEpoch();
    const actorMemberId = params.actorMemberId ?? this.selfMemberId;
    const actorRole = params.actorRole ?? this.selfRole;
    const contentSha256 = await sha256Hex(utf8Bytes(params.content));
    const fingerprint = await this.computeRequestFingerprint(
      'create',
      {
        target: this.normalizeTargetForFingerprint(params.path),
        contentSha256,
      },
      params.requestFingerprint,
    );
    const replayed = await this.checkIdempotentReceipt<VfsWriteResult>(
      actorMemberId,
      params.requestId,
      'create',
      fingerprint,
    );
    if (replayed) return replayed;

    const normalizedPath = normalizeVfsPath(params.path);
    validateTextScalars(params.content);
    const contentBytes = utf8ByteLength(params.content);
    if (contentBytes > VFS_DOC_HARD_LIMIT_BYTES) {
      throw new VfsError(
        'VFS_LIMIT_EXCEEDED',
        `Document content (${contentBytes} bytes) exceeds hard ceiling (${VFS_DOC_HARD_LIMIT_BYTES} bytes).`,
      );
    }

    // Enforce MVP live document caps and local duplicate-path check.
    const folded = foldVfsPath(normalizedPath);
    let liveTotal = 0;
    let liveByActor = 0;
    const displayMap = this.computeDisplayPaths();
    for (const existing of this.docs.values()) {
      if (!existing.created || existing.deleted) continue;
      liveTotal++;
      if (existing.createdBy === actorMemberId) liveByActor++;
      const shown = displayMap.get(existing.nodeId)?.displayPath ?? existing.rawPath;
      if (foldVfsPath(shown) === folded || foldVfsPath(existing.rawPath) === folded) {
        throw new VfsError('VFS_ALREADY_EXISTS', `Document already exists at "${normalizedPath}".`);
      }
    }
    if (liveTotal >= VFS_MAX_DOCS_MVP) {
      throw new VfsError('VFS_LIMIT_EXCEEDED', `Room reached maximum live document cap (${VFS_MAX_DOCS_MVP}).`);
    }
    if (liveByActor >= VFS_MAX_DOCS_PER_MEMBER) {
      throw new VfsError(
        'VFS_LIMIT_EXCEEDED',
        `Member reached maximum live document cap (${VFS_MAX_DOCS_PER_MEMBER}).`,
      );
    }

    // B3: Cryptographically bind `nodeId` to `(roomId, actorMemberId, treeOpId)`.
    const treeOpId = crypto.randomUUID().toLowerCase();
    const nodeId = await deriveCreatorBoundNodeId(this.roomId, actorMemberId, treeOpId);
    const now = this.nowFn();
    await this.pruneExpiredPendingUnlocked(now);
    const prevSeq = this.deviceSeq;
    const prevLamport = this.lamport;

    try {
      const treeSeq = this.nextSeq();
      const treeLamport = this.nextLamport();
      const treeBody: VfsTreeOpBody = canonicalize({
        v: 1,
        kind: 'vfs-tree-op',
        roomId: this.roomId,
        nodeId,
        opId: treeOpId,
        deviceId: this.selfDeviceId,
        memberId: actorMemberId,
        epoch: activeEpoch.epoch,
        seq: treeSeq,
        lamport: treeLamport,
        at: now,
        visibility: 'room',
        parents: [],
        action: {
          t: 'create',
          nodeKind: 'doc',
          parentId: VFS_ROOT_DIR_ID,
          path: normalizedPath,
          mime: 'text/plain',
        },
      });
      const sealedTree = await this.sealRecord(treeBody, VfsObjKind.TreeOp, activeEpoch.key, actorRole, true);

      const scratchDoc = new FugueMaxDoc({
        roomId: this.roomId,
        nodeId,
        maxAppliedOps: this.maxAppliedOpsPerDoc,
        autoCompact: true,
        now: this.nowFn,
      });
      const sealedDocs: Array<{
        sealed: Awaited<ReturnType<VfsRoomEngine['sealRecord']>>;
        docOpHash: string;
      }> = [];
      const insertChunks = splitTextForSignedOps(params.content);
      let insertCursor = 0;

      for (const chunk of insertChunks) {
        const docSeq = this.nextSeq();
        const docLamport = this.nextLamport();
        const createdOp = scratchDoc.localInsert(
          insertCursor,
          chunk,
          {
            roomId: this.roomId,
            nodeId,
            opId: crypto.randomUUID().toLowerCase(),
            deviceId: this.selfDeviceId,
            memberId: actorMemberId,
            epoch: activeEpoch.epoch,
            seq: docSeq,
            lamport: docLamport,
            at: now,
            visibility: 'room',
          },
          this.makeFugueApplyOpts(this.selfDeviceId, { nowMs: now }),
        );
        insertCursor += validateTextScalars(chunk).length;
        sealedDocs.push({
          sealed: await this.sealRecord(createdOp.op, VfsObjKind.DocOp, activeEpoch.key, actorRole),
          docOpHash: createdOp.opHash,
        });
      }

      const commitId = crypto.randomUUID().toLowerCase();
      const commitSeq = this.nextSeq();
      const commitLamport = this.nextLamport();
      const commitBody: VfsCommitBody = canonicalize({
        v: 1,
        kind: 'vfs-commit',
        roomId: this.roomId,
        nodeId,
        opId: crypto.randomUUID().toLowerCase(),
        deviceId: this.selfDeviceId,
        memberId: actorMemberId,
        epoch: activeEpoch.epoch,
        seq: commitSeq,
        lamport: commitLamport,
        at: now,
        visibility: 'room',
        commitId,
        scope: 'doc',
        parentCommits: [],
        docFrontier: scratchDoc.frontier(),
        docRev: scratchDoc.frontierRev(),
        path: normalizedPath,
        contentSha256,
        ...(params.message !== undefined ? { message: params.message } : {}),
      });
      const sealedCommit = await this.sealRecord(commitBody, VfsObjKind.Commit, activeEpoch.key, actorRole);

      const addedRecordKvBytes =
        (sealedTree.indexEntry.kvBytes ?? 0)
        + sealedDocs.reduce((sum, sd) => sum + (sd.sealed.indexEntry.kvBytes ?? 0), 0)
        + (sealedCommit.indexEntry.kvBytes ?? 0);
      this.assertHotKvBudget(actorMemberId, addedRecordKvBytes);

      const rev = scratchDoc.frontierRev();
      const result: VfsWriteResult = {
        nodeId,
        path: normalizedPath,
        rev,
        commitId,
        bytes: contentBytes,
        overSoftLimit: contentBytes > VFS_DOC_SOFT_LIMIT_BYTES,
        replayed: false,
        outbound: [
          sealedTree.packet,
          ...sealedDocs.map(s => s.sealed.packet),
          sealedCommit.packet,
        ],
      };

      const receiptPrepared = await this.prepareReceiptKv(
        actorMemberId,
        params.requestId,
        'create',
        fingerprint,
        result,
      );
      const commitIdxKey = vfsCommitKey(this.roomId, now, commitId);
      const commitIdxBytes = await this.sealDeviceLocal(commitIdxKey, {
        nodeId,
        commitId,
        cid: sealedCommit.packet.cid,
      });

      const nodeHeadKey = vfsNodeHeadKey(this.roomId, nodeId);
      const nodeHeadBytes = await this.sealDeviceLocal(nodeHeadKey, {
        v: 1,
        nodeId,
        rawPath: normalizedPath,
        deleted: false,
        createdBy: actorMemberId,
        updatedBy: actorMemberId,
        updatedAt: now,
        currentRev: rev,
        latestCommitId: commitId,
      } satisfies PersistedNodeHead);

      const metaKey = vfsMetaKey(this.roomId);
      const metaBytes = await this.sealDeviceLocal(metaKey, this.buildMetaSnapshot());

      const kvEntries: Array<{ key: string; value: Uint8Array; ifAbsent?: boolean }> = [
        { key: vfsObjKey(this.roomId, sealedTree.packet.cid), value: sealedTree.envelopeBytes, ifAbsent: true },
        { key: sealedTree.indexEntry.opKvKey, value: sealedTree.indexKvValue, ifAbsent: true },
        ...sealedDocs.flatMap(sd => [
          { key: vfsObjKey(this.roomId, sd.sealed.packet.cid), value: sd.sealed.envelopeBytes, ifAbsent: true },
          { key: sd.sealed.indexEntry.opKvKey, value: sd.sealed.indexKvValue, ifAbsent: true },
        ]),
        { key: vfsObjKey(this.roomId, sealedCommit.packet.cid), value: sealedCommit.envelopeBytes, ifAbsent: true },
        { key: sealedCommit.indexEntry.opKvKey, value: sealedCommit.indexKvValue, ifAbsent: true },
        { key: commitIdxKey, value: commitIdxBytes },
        { key: receiptPrepared.key, value: receiptPrepared.value },
        { key: nodeHeadKey, value: nodeHeadBytes },
      ];

      await writeBeforePublish(this.store, {
        kvEntries,
        publishKey: metaKey,
        publishValue: metaBytes,
      });

      // Commit to in-memory state only after durable storage succeeded.
      this.recordDeviceClock(this.selfDeviceId, commitSeq, commitLamport);
      const docRec = this.ensureDocRecord(nodeId);
      docRec.doc = scratchDoc;
      docRec.treeOps.set(sealedTree.opHash, { op: treeBody, opHash: sealedTree.opHash, signerRole: actorRole });
      this.foldTreeOps(docRec);
      docRec.commits.set(commitId, commitBody);
      docRec.latestCommitId = commitId;
      docRec.updatedBy = actorMemberId;
      docRec.updatedAt = now;

      this.trackIndexedRecord(sealedTree.indexEntry);
      for (const sd of sealedDocs) {
        this.cidByDocOpHash.set(sd.docOpHash, sd.sealed.packet.cid);
        this.docOpHashByCid.set(sd.sealed.packet.cid, sd.docOpHash);
        this.trackIndexedRecord(sd.sealed.indexEntry);
        await this.maybeWriteDocCheckpoint(docRec, sd.sealed.envelopeBytes.byteLength);
      }
      this.trackIndexedRecord(sealedCommit.indexEntry);
      await this.recordReceiptInMemoryAndPrune(receiptPrepared.key, receiptPrepared.receipt);

      const { displayPath } = this.displayPathFor(docRec);
      result.path = displayPath;
      this.emitChange({
        kind: 'doc-created',
        nodeId,
        path: displayPath,
        rev,
        commitId,
        authorMemberId: actorMemberId,
        authorDeviceId: this.selfDeviceId,
        at: now,
        source: 'self',
      });
      return result;
    } catch (err) {
      this.deviceSeq = prevSeq;
      this.lamport = prevLamport;
      throw err;
    }
  }

  async writeDoc(params: {
    nodeIdOrPath: string;
    content: string;
    baseRev?: string;
    requestId: string;
    requestFingerprint?: string;
    message?: string;
    actorMemberId?: string;
    actorRole?: VfsActorRole;
  }): Promise<VfsWriteResult> {
    return this.serializeWrite(() => this.writeDocInternal(params, false));
  }

  /**
   * Atomically creates or updates a document inside `serializeWrite`:
   * - `createOnly: true` always creates via `createDocUnlocked` (`VFS_ALREADY_EXISTS` on active collision).
   * - Otherwise resolves an active (non-deleted) doc by case-insensitive `nodeId` or folded display path:
   *   updates it via `writeDocInternal` (enforcing `baseRev` -> `VFS_CONFLICT`), or creates a new doc
   *   when no active doc exists (unless `baseRev` was supplied or a deleted `nodeId` was named -> `VFS_NOT_FOUND`).
   */
  async upsertDoc(params: {
    nodeIdOrPath: string;
    content: string;
    createOnly?: boolean;
    baseRev?: string;
    requestId: string;
    requestFingerprint?: string;
    message?: string;
    actorMemberId?: string;
    actorRole?: VfsActorRole;
  }): Promise<VfsWriteResult> {
    return this.serializeWrite(() => {
      if (params.createOnly === true) {
        return this.createDocUnlocked({
          path: params.nodeIdOrPath,
          content: params.content,
          requestId: params.requestId,
          requestFingerprint: params.requestFingerprint,
          message: params.message,
          actorMemberId: params.actorMemberId,
          actorRole: params.actorRole,
        });
      }
      const direct = this.docs.get(params.nodeIdOrPath.toLowerCase());
      if (direct && direct.created) {
        if (direct.deleted) {
          throw new VfsError('VFS_NOT_FOUND', `Document "${params.nodeIdOrPath}" is soft-deleted.`);
        }
        return this.writeDocInternal({ ...params, nodeIdOrPath: direct.nodeId }, false);
      }
      let normalized: string | undefined;
      try {
        normalized = normalizeVfsPath(params.nodeIdOrPath);
      } catch {
        normalized = undefined;
      }
      if (normalized !== undefined) {
        const targetFolded = foldVfsPath(normalized);
        const displayMap = this.computeDisplayPaths();
        for (const rec of this.docs.values()) {
          if (!rec.created || rec.deleted) continue;
          const resolved = displayMap.get(rec.nodeId)?.displayPath ?? rec.rawPath;
          if (foldVfsPath(resolved) === targetFolded) {
            return this.writeDocInternal({ ...params, nodeIdOrPath: rec.nodeId }, false);
          }
        }
      }
      if (params.baseRev !== undefined) {
        throw new VfsError('VFS_NOT_FOUND', `Document "${params.nodeIdOrPath}" not found.`);
      }
      return this.createDocUnlocked({
        path: params.nodeIdOrPath,
        content: params.content,
        requestId: params.requestId,
        requestFingerprint: params.requestFingerprint,
        message: params.message,
        actorMemberId: params.actorMemberId,
        actorRole: params.actorRole,
      });
    });
  }

  private async writeDocInternal(
    params: {
      nodeIdOrPath: string;
      content: string;
      baseRev?: string;
      requestId: string;
      requestFingerprint?: string;
      message?: string;
      actorMemberId?: string;
      actorRole?: VfsActorRole;
    },
    fromCoalescer: boolean,
  ): Promise<VfsWriteResult> {
    const activeEpoch = this.keyring.requireActiveEpoch();
    const actorMemberId = params.actorMemberId ?? this.selfMemberId;
    const actorRole = params.actorRole ?? this.selfRole;
    const contentSha256 = await sha256Hex(utf8Bytes(params.content));
    const fingerprint = await this.computeRequestFingerprint(
      'write',
      {
        target: this.normalizeTargetForFingerprint(params.nodeIdOrPath),
        baseRev: params.baseRev ?? null,
        contentSha256,
      },
      params.requestFingerprint,
    );
    const replayed = await this.checkIdempotentReceipt<VfsWriteResult>(
      actorMemberId,
      params.requestId,
      'write',
      fingerprint,
    );
    if (replayed) return replayed;

    const docRec = this.resolveDoc(params.nodeIdOrPath, false);
    if (!fromCoalescer && this.editCoalescer.hasPending(docRec.nodeId)) {
      await this.editCoalescer.flushCommit(docRec.nodeId);
    }

    const headRev = docRec.doc.frontierRev();
    if (params.baseRev !== undefined && params.baseRev !== headRev) {
      // Also allow matching the latest commit's ID if caller passed commitId as baseRev.
      const commitMatch = docRec.commits.get(params.baseRev.toLowerCase());
      if (!commitMatch || commitMatch.docRev !== headRev) {
        throw new VfsConflictError(params.baseRev, headRev, [
          {
            hunkIndex: -1,
            reason: 'boundary-changed',
            message: `Document changed since baseRev "${params.baseRev}" (current head "${headRev}").`,
          },
        ]);
      }
    }

    validateTextScalars(params.content);
    const contentBytes = utf8ByteLength(params.content);
    if (contentBytes > VFS_DOC_HARD_LIMIT_BYTES) {
      throw new VfsError(
        'VFS_LIMIT_EXCEEDED',
        `Document content (${contentBytes} bytes) exceeds hard ceiling (${VFS_DOC_HARD_LIMIT_BYTES} bytes).`,
      );
    }

    const now = this.nowFn();
    await this.pruneExpiredPendingUnlocked(now);
    const prevSeq = this.deviceSeq;
    const prevLamport = this.lamport;

    try {
      const scratchDoc = docRec.doc.clone();
      const curLen = scratchDoc.visibleElements().length;
      const insertChunks = splitTextForSignedOps(params.content);
      const appliedLocalOps: Array<{ op: VfsDocOpBody; opHash: string }> = [];
      const sealedDocs: Array<{
        sealed: Awaited<ReturnType<VfsRoomEngine['sealRecord']>>;
        docOpHash: string;
      }> = [];

      const makeOpMeta = () => ({
        roomId: this.roomId,
        nodeId: docRec.nodeId,
        opId: crypto.randomUUID().toLowerCase(),
        deviceId: this.selfDeviceId,
        memberId: actorMemberId,
        epoch: activeEpoch.epoch,
        seq: this.nextSeq(),
        lamport: this.nextLamport(),
        at: now,
        visibility: 'room' as const,
      });

      const canSingleReplace =
        curLen <= MAX_DOC_OP_DELETE_CODEPOINTS
        && insertChunks.length <= 1
        && (curLen === 0 || (() => {
          const delSub = scratchDoc.planDeleteAt(0, curLen);
          return delSub.t === 'del' && delSub.runs.length <= MAX_DOC_OP_DELETE_RUNS;
        })());

      if (canSingleReplace && (curLen > 0 || insertChunks.length === 1)) {
        const meta = makeOpMeta();
        const replaced = scratchDoc.localReplace(
          0,
          curLen,
          params.content,
          meta,
          this.makeFugueApplyOpts(this.selfDeviceId, { nowMs: now }),
        );
        appliedLocalOps.push(replaced);
        sealedDocs.push({
          sealed: await this.sealRecord(replaced.op, VfsObjKind.DocOp, activeEpoch.key, actorRole),
          docOpHash: replaced.opHash,
        });
      } else {
        // Chunk deletions first so each signed op stays strictly below 9 KiB (even on heavily fragmented docs).
        let remaining = curLen;
        while (remaining > 0) {
          let step = Math.min(remaining, MAX_DOC_OP_DELETE_CODEPOINTS);
          while (step > 1) {
            const candidate = scratchDoc.planDeleteAt(0, step);
            if (candidate.t === 'del' && candidate.runs.length <= MAX_DOC_OP_DELETE_RUNS) break;
            step = Math.max(1, Math.floor(step / 2));
          }
          const meta = makeOpMeta();
          const delOp = scratchDoc.localDelete(
            0,
            step,
            meta,
            this.makeFugueApplyOpts(this.selfDeviceId, { nowMs: now }),
          );
          appliedLocalOps.push(delOp);
          sealedDocs.push({
            sealed: await this.sealRecord(delOp.op, VfsObjKind.DocOp, activeEpoch.key, actorRole),
            docOpHash: delOp.opHash,
          });
          remaining -= step;
        }
        let insertCursor = 0;
        for (const chunk of insertChunks) {
          const meta = makeOpMeta();
          const insOp = scratchDoc.localInsert(
            insertCursor,
            chunk,
            meta,
            this.makeFugueApplyOpts(this.selfDeviceId, { nowMs: now }),
          );
          insertCursor += validateTextScalars(chunk).length;
          appliedLocalOps.push(insOp);
          sealedDocs.push({
            sealed: await this.sealRecord(insOp.op, VfsObjKind.DocOp, activeEpoch.key, actorRole),
            docOpHash: insOp.opHash,
          });
        }
      }

      const commitId = crypto.randomUUID().toLowerCase();
      const commitSeq = this.nextSeq();
      const commitLamport = this.nextLamport();
      const { displayPath } = this.displayPathFor(docRec);
      const commitBody: VfsCommitBody = canonicalize({
        v: 1,
        kind: 'vfs-commit',
        roomId: this.roomId,
        nodeId: docRec.nodeId,
        opId: crypto.randomUUID().toLowerCase(),
        deviceId: this.selfDeviceId,
        memberId: actorMemberId,
        epoch: activeEpoch.epoch,
        seq: commitSeq,
        lamport: commitLamport,
        at: now,
        visibility: 'room',
        commitId,
        scope: 'doc',
        parentCommits: docRec.latestCommitId ? [docRec.latestCommitId] : [],
        docFrontier: scratchDoc.frontier(),
        docRev: scratchDoc.frontierRev(),
        path: displayPath,
        contentSha256,
        ...(params.message !== undefined ? { message: params.message } : {}),
      });
      const sealedCommit = await this.sealRecord(commitBody, VfsObjKind.Commit, activeEpoch.key, actorRole);

      const addedRecordKvBytes =
        sealedDocs.reduce((sum, sd) => sum + (sd.sealed.indexEntry.kvBytes ?? 0), 0)
        + (sealedCommit.indexEntry.kvBytes ?? 0);
      this.assertHotKvBudget(actorMemberId, addedRecordKvBytes);

      const rev = scratchDoc.frontierRev();
      const result: VfsWriteResult = {
        nodeId: docRec.nodeId,
        path: displayPath,
        rev,
        commitId,
        bytes: contentBytes,
        overSoftLimit: contentBytes > VFS_DOC_SOFT_LIMIT_BYTES,
        replayed: false,
        outbound: [...sealedDocs.map(sd => sd.sealed.packet), sealedCommit.packet],
      };

      const receiptPrepared = await this.prepareReceiptKv(
        actorMemberId,
        params.requestId,
        'write',
        fingerprint,
        result,
      );
      const commitIdxKey = vfsCommitKey(this.roomId, now, commitId);
      const commitIdxBytes = await this.sealDeviceLocal(commitIdxKey, {
        nodeId: docRec.nodeId,
        commitId,
        cid: sealedCommit.packet.cid,
      });

      const nodeHeadKey = vfsNodeHeadKey(this.roomId, docRec.nodeId);
      const nodeHeadBytes = await this.sealDeviceLocal(nodeHeadKey, {
        ...this.buildNodeHeadPayload(docRec),
        updatedBy: actorMemberId,
        updatedAt: now,
        currentRev: rev,
        latestCommitId: commitId,
      });
      const metaKey = vfsMetaKey(this.roomId);
      const metaBytes = await this.sealDeviceLocal(metaKey, this.buildMetaSnapshot());

      await writeBeforePublish(this.store, {
        kvEntries: [
          ...sealedDocs.flatMap(sd => [
            { key: vfsObjKey(this.roomId, sd.sealed.packet.cid), value: sd.sealed.envelopeBytes, ifAbsent: true },
            { key: sd.sealed.indexEntry.opKvKey, value: sd.sealed.indexKvValue, ifAbsent: true },
          ]),
          { key: vfsObjKey(this.roomId, sealedCommit.packet.cid), value: sealedCommit.envelopeBytes, ifAbsent: true },
          { key: sealedCommit.indexEntry.opKvKey, value: sealedCommit.indexKvValue, ifAbsent: true },
          { key: commitIdxKey, value: commitIdxBytes },
          { key: receiptPrepared.key, value: receiptPrepared.value },
          { key: nodeHeadKey, value: nodeHeadBytes },
        ],
        publishKey: metaKey,
        publishValue: metaBytes,
      });

      this.recordDeviceClock(this.selfDeviceId, commitSeq, commitLamport);
      const liveApplyOpts = this.makeFugueApplyOpts(this.selfDeviceId, { nowMs: now });
      let anyCompacted = false;
      for (const item of appliedLocalOps) {
        const appliedRes = docRec.doc.applyOp(item.op, item.opHash, liveApplyOpts);
        if (appliedRes.compacted) anyCompacted = true;
      }
      docRec.commits.set(commitId, commitBody);
      docRec.latestCommitId = commitId;
      docRec.updatedBy = actorMemberId;
      docRec.updatedAt = now;

      let totalDeltaBytes = 0;
      for (const sd of sealedDocs) {
        this.cidByDocOpHash.set(sd.docOpHash, sd.sealed.packet.cid);
        this.docOpHashByCid.set(sd.sealed.packet.cid, sd.docOpHash);
        this.trackIndexedRecord(sd.sealed.indexEntry);
        totalDeltaBytes += sd.sealed.envelopeBytes.byteLength;
      }
      this.trackIndexedRecord(sealedCommit.indexEntry);
      if (anyCompacted) {
        await this.maybeWriteDocCheckpoint(docRec, totalDeltaBytes, true);
      } else {
        for (const sd of sealedDocs) {
          await this.maybeWriteDocCheckpoint(docRec, sd.sealed.envelopeBytes.byteLength, false);
        }
      }
      await this.recordReceiptInMemoryAndPrune(receiptPrepared.key, receiptPrepared.receipt);

      this.emitChange({
        kind: 'doc-updated',
        nodeId: docRec.nodeId,
        path: displayPath,
        rev,
        commitId,
        authorMemberId: actorMemberId,
        authorDeviceId: this.selfDeviceId,
        at: now,
        source: 'self',
      });
      return result;
    } catch (err) {
      this.deviceSeq = prevSeq;
      this.lamport = prevLamport;
      throw err;
    }
  }

  async patchDoc(params: {
    nodeIdOrPath: string;
    baseRev: string;
    hunks: readonly VfsEditHunk[];
    requestId: string;
    requestFingerprint?: string;
    message?: string;
    actorMemberId?: string;
    actorRole?: VfsActorRole;
  }): Promise<VfsPatchResult> {
    return this.serializeWrite(() => this.patchDocUnlocked(params));
  }

  private async patchDocUnlocked(params: {
    nodeIdOrPath: string;
    baseRev: string;
    hunks: readonly VfsEditHunk[];
    requestId: string;
    requestFingerprint?: string;
    message?: string;
    actorMemberId?: string;
    actorRole?: VfsActorRole;
  }): Promise<VfsPatchResult> {
    const activeEpoch = this.keyring.requireActiveEpoch();
    const actorMemberId = params.actorMemberId ?? this.selfMemberId;
    const actorRole = params.actorRole ?? this.selfRole;
    const fingerprint = await this.computeRequestFingerprint(
      'patch',
      {
        target: this.normalizeTargetForFingerprint(params.nodeIdOrPath),
        baseRev: params.baseRev,
        hunks: params.hunks,
      },
      params.requestFingerprint,
    );
    const replayed = await this.checkIdempotentReceipt<VfsPatchResult>(
      actorMemberId,
      params.requestId,
      'patch',
      fingerprint,
    );
    if (replayed) return replayed;

    const docRec = this.resolveDoc(params.nodeIdOrPath, true);
    if (this.editCoalescer.hasPending(docRec.nodeId)) {
      await this.editCoalescer.flushCommit(docRec.nodeId);
    }
    if (docRec.deleted) {
      throw new VfsConflictError(params.baseRev, docRec.doc.frontierRev(), [
        {
          hunkIndex: -1,
          reason: 'doc-deleted',
          message: `Document "${docRec.rawPath}" has been soft-deleted.`,
        },
      ]);
    }

    const baseCommit = docRec.commits.get(params.baseRev.toLowerCase());
    const now = this.nowFn();
    await this.pruneExpiredPendingUnlocked(now);
    const prevSeq = this.deviceSeq;
    const prevLamport = this.lamport;

    try {
      const docSeq = this.nextSeq();
      const docLamport = this.nextLamport();
      const meta: FugueLocalOpMeta = {
        roomId: this.roomId,
        nodeId: docRec.nodeId,
        opId: crypto.randomUUID().toLowerCase(),
        deviceId: this.selfDeviceId,
        memberId: actorMemberId,
        epoch: activeEpoch.epoch,
        seq: docSeq,
        lamport: docLamport,
        at: now,
        visibility: 'room',
      };

      const applyOpts = this.makeFugueApplyOpts(this.selfDeviceId, { nowMs: now });
      // R2-M8: Chunk large (9–12+ KiB) patches into sequential parent-chained ops strictly <= 9,216 B.
      // Memoize per `chunkIndex` so tentative size probes inside `buildPatchOps` never skip seqs!
      const chunkMetaCache = new Map<
        number,
        { opId: string; seq: number; lamport: number; at: number }
      >();
      const { buildPatchOps } = await import('./patch');
      const built = buildPatchOps(docRec.doc, {
        baseRev: params.baseRev,
        ...(baseCommit ? { baseFrontier: baseCommit.docFrontier } : {}),
        hunks: params.hunks,
        meta,
        applyOpts,
        apply: false,
        nextChunkMeta: (chunkIndex: number) => {
          let cached = chunkMetaCache.get(chunkIndex);
          if (!cached) {
            cached = {
              opId: crypto.randomUUID().toLowerCase(),
              seq: this.nextSeq(),
              lamport: this.nextLamport(),
              at: now,
            };
            chunkMetaCache.set(chunkIndex, cached);
          }
          return cached;
        },
      });

      const scratchDoc = docRec.doc.clone();
      const sealedDocs: Array<{
        sealed: Awaited<ReturnType<VfsRoomEngine['sealRecord']>>;
        docOpHash: string;
        op: VfsDocOpBody;
      }> = [];
      for (let i = 0; i < built.ops.length; i++) {
        const chunkOp = built.ops[i]!;
        const chunkHash = built.opHashes[i]!;
        scratchDoc.applyOp(chunkOp, chunkHash, {
          ...applyOpts,
          roomLamport: Math.max(applyOpts.roomLamport ?? 0, chunkOp.lamport),
          roomSeq: Math.max(applyOpts.roomSeq ?? 0, chunkOp.seq),
        });
        sealedDocs.push({
          sealed: await this.sealRecord(chunkOp, VfsObjKind.DocOp, activeEpoch.key, actorRole),
          docOpHash: chunkHash,
          op: chunkOp,
        });
      }
      const nextBytes = scratchDoc.utf8ByteLength();

      const commitId = crypto.randomUUID().toLowerCase();
      const commitSeq = this.nextSeq();
      const commitLamport = this.nextLamport();
      const contentSha256 = await sha256Hex(utf8Bytes(built.nextText));
      const { displayPath } = this.displayPathFor(docRec);
      const commitBody: VfsCommitBody = canonicalize({
        v: 1,
        kind: 'vfs-commit',
        roomId: this.roomId,
        nodeId: docRec.nodeId,
        opId: crypto.randomUUID().toLowerCase(),
        deviceId: this.selfDeviceId,
        memberId: actorMemberId,
        epoch: activeEpoch.epoch,
        seq: commitSeq,
        lamport: commitLamport,
        at: now,
        visibility: 'room',
        commitId,
        scope: 'doc',
        parentCommits: docRec.latestCommitId ? [docRec.latestCommitId] : [],
        docFrontier: scratchDoc.frontier(),
        docRev: built.nextRev,
        path: displayPath,
        contentSha256,
        ...(params.message !== undefined ? { message: params.message } : {}),
      });
      const sealedCommit = await this.sealRecord(commitBody, VfsObjKind.Commit, activeEpoch.key, actorRole);

      const addedKvBytes =
        sealedDocs.reduce((sum, sd) => sum + (sd.sealed.indexEntry.kvBytes ?? 0), 0)
        + (sealedCommit.indexEntry.kvBytes ?? 0);
      this.assertHotKvBudget(actorMemberId, addedKvBytes);

      const result: VfsPatchResult = {
        nodeId: docRec.nodeId,
        path: displayPath,
        baseRev: params.baseRev,
        rev: built.nextRev,
        commitId,
        rebased: built.rebased,
        bytes: nextBytes,
        overSoftLimit: nextBytes > VFS_DOC_SOFT_LIMIT_BYTES,
        replayed: false,
        outbound: [...sealedDocs.map(sd => sd.sealed.packet), sealedCommit.packet],
      };

      const receiptPrepared = await this.prepareReceiptKv(
        actorMemberId,
        params.requestId,
        'patch',
        fingerprint,
        result,
      );
      const commitIdxKey = vfsCommitKey(this.roomId, now, commitId);
      const commitIdxBytes = await this.sealDeviceLocal(commitIdxKey, {
        nodeId: docRec.nodeId,
        commitId,
        cid: sealedCommit.packet.cid,
      });
      const nodeHeadKey = vfsNodeHeadKey(this.roomId, docRec.nodeId);
      const nodeHeadBytes = await this.sealDeviceLocal(nodeHeadKey, {
        ...this.buildNodeHeadPayload(docRec),
        updatedBy: actorMemberId,
        updatedAt: now,
        currentRev: built.nextRev,
        latestCommitId: commitId,
      });
      const metaKey = vfsMetaKey(this.roomId);
      const metaBytes = await this.sealDeviceLocal(metaKey, this.buildMetaSnapshot());

      await writeBeforePublish(this.store, {
        kvEntries: [
          ...sealedDocs.flatMap(sd => [
            { key: vfsObjKey(this.roomId, sd.sealed.packet.cid), value: sd.sealed.envelopeBytes, ifAbsent: true },
            { key: sd.sealed.indexEntry.opKvKey, value: sd.sealed.indexKvValue, ifAbsent: true },
          ]),
          { key: vfsObjKey(this.roomId, sealedCommit.packet.cid), value: sealedCommit.envelopeBytes, ifAbsent: true },
          { key: sealedCommit.indexEntry.opKvKey, value: sealedCommit.indexKvValue, ifAbsent: true },
          { key: commitIdxKey, value: commitIdxBytes },
          { key: receiptPrepared.key, value: receiptPrepared.value },
          { key: nodeHeadKey, value: nodeHeadBytes },
        ],
        publishKey: metaKey,
        publishValue: metaBytes,
      });

      this.recordDeviceClock(this.selfDeviceId, commitSeq, commitLamport);
      let anyCompacted = false;
      let totalDeltaBytes = 0;
      for (const sd of sealedDocs) {
        const appliedRes = docRec.doc.applyOp(sd.op, sd.docOpHash, {
          ...applyOpts,
          roomLamport: Math.max(applyOpts.roomLamport ?? 0, sd.op.lamport),
          roomSeq: Math.max(applyOpts.roomSeq ?? 0, sd.op.seq),
        });
        if (appliedRes.compacted) anyCompacted = true;
        this.cidByDocOpHash.set(sd.docOpHash, sd.sealed.packet.cid);
        this.docOpHashByCid.set(sd.sealed.packet.cid, sd.docOpHash);
        this.trackIndexedRecord(sd.sealed.indexEntry);
        totalDeltaBytes += sd.sealed.envelopeBytes.byteLength;
      }
      docRec.commits.set(commitId, commitBody);
      docRec.latestCommitId = commitId;
      docRec.updatedBy = actorMemberId;
      docRec.updatedAt = now;

      this.trackIndexedRecord(sealedCommit.indexEntry);
      if (anyCompacted) {
        await this.maybeWriteDocCheckpoint(docRec, totalDeltaBytes, true);
      } else {
        for (const sd of sealedDocs) {
          await this.maybeWriteDocCheckpoint(docRec, sd.sealed.envelopeBytes.byteLength, false);
        }
      }
      await this.recordReceiptInMemoryAndPrune(receiptPrepared.key, receiptPrepared.receipt);

      this.emitChange({
        kind: 'doc-updated',
        nodeId: docRec.nodeId,
        path: displayPath,
        rev: built.nextRev,
        commitId,
        authorMemberId: actorMemberId,
        authorDeviceId: this.selfDeviceId,
        at: now,
        source: 'self',
      });
      return result;
    } catch (err) {
      this.deviceSeq = prevSeq;
      this.lamport = prevLamport;
      throw err;
    }
  }

  async revertDoc(params: {
    nodeIdOrPath: string;
    targetCommitId: string;
    baseRev?: string;
    requestId: string;
    requestFingerprint?: string;
    message?: string;
    actorMemberId?: string;
    actorRole?: VfsActorRole;
  }): Promise<VfsRevertResult> {
    return this.serializeWrite(() => this.revertDocUnlocked(params));
  }

  private async revertDocUnlocked(params: {
    nodeIdOrPath: string;
    targetCommitId: string;
    baseRev?: string;
    requestId: string;
    requestFingerprint?: string;
    message?: string;
    actorMemberId?: string;
    actorRole?: VfsActorRole;
  }): Promise<VfsRevertResult> {
    const activeEpoch = this.keyring.requireActiveEpoch();
    const actorMemberId = params.actorMemberId ?? this.selfMemberId;
    const actorRole = params.actorRole ?? this.selfRole;
    const fingerprint = await this.computeRequestFingerprint(
      'revert',
      {
        target: this.normalizeTargetForFingerprint(params.nodeIdOrPath),
        targetCommitId: params.targetCommitId.toLowerCase(),
        baseRev: params.baseRev ?? null,
      },
      params.requestFingerprint,
    );
    const replayed = await this.checkIdempotentReceipt<VfsRevertResult>(
      actorMemberId,
      params.requestId,
      'revert',
      fingerprint,
    );
    if (replayed) return replayed;

    const docRec = this.resolveDoc(params.nodeIdOrPath, false);
    if (this.editCoalescer.hasPending(docRec.nodeId)) {
      await this.editCoalescer.flushRevert(docRec.nodeId);
    }
    const headRev = docRec.doc.frontierRev();
    if (params.baseRev !== undefined && params.baseRev !== headRev) {
      throw new VfsConflictError(params.baseRev, headRev, [
        {
          hunkIndex: -1,
          reason: 'boundary-changed',
          message: `Document changed since baseRev "${params.baseRev}" (current head "${headRev}").`,
        },
      ]);
    }

    const target = this.resolveTargetFrontier(docRec, params.targetCommitId);
    const now = this.nowFn();
    await this.pruneExpiredPendingUnlocked(now);
    const prevSeq = this.deviceSeq;
    const prevLamport = this.lamport;

    try {
      const docSeq = this.nextSeq();
      const docLamport = this.nextLamport();
      const applyOpts = this.makeFugueApplyOpts(this.selfDeviceId, { nowMs: now });
      const { buildRevertOp } = await import('./patch');
      const built = buildRevertOp(docRec.doc, {
        targetFrontier: target.frontier,
        revertsCommit: target.label,
        meta: {
          roomId: this.roomId,
          nodeId: docRec.nodeId,
          opId: crypto.randomUUID().toLowerCase(),
          deviceId: this.selfDeviceId,
          memberId: actorMemberId,
          epoch: activeEpoch.epoch,
          seq: docSeq,
          lamport: docLamport,
          at: now,
          visibility: 'room',
        },
        applyOpts,
        apply: false,
      });

      const scratchDoc = docRec.doc.clone();
      scratchDoc.applyOp(built.op, built.opHash, applyOpts);
      const nextBytes = scratchDoc.utf8ByteLength();
      const sealedDoc = await this.sealRecord(built.op, VfsObjKind.DocOp, activeEpoch.key, actorRole);

      const commitId = crypto.randomUUID().toLowerCase();
      const commitSeq = this.nextSeq();
      const commitLamport = this.nextLamport();
      const contentSha256 = await sha256Hex(utf8Bytes(built.nextText));
      const { displayPath } = this.displayPathFor(docRec);
      const commitBody: VfsCommitBody = canonicalize({
        v: 1,
        kind: 'vfs-commit',
        roomId: this.roomId,
        nodeId: docRec.nodeId,
        opId: crypto.randomUUID().toLowerCase(),
        deviceId: this.selfDeviceId,
        memberId: actorMemberId,
        epoch: activeEpoch.epoch,
        seq: commitSeq,
        lamport: commitLamport,
        at: now,
        visibility: 'room',
        commitId,
        scope: 'doc',
        parentCommits: docRec.latestCommitId ? [docRec.latestCommitId] : [],
        docFrontier: scratchDoc.frontier(),
        docRev: built.nextRev,
        path: displayPath,
        contentSha256,
        revertsCommit: target.label,
        revertOpHash: built.opHash,
        ...(params.message !== undefined ? { message: params.message } : {}),
      });
      const sealedCommit = await this.sealRecord(commitBody, VfsObjKind.Commit, activeEpoch.key, actorRole);
      const concurrentWarnings = detectConcurrentEditsDuringRevert(scratchDoc, built.opHash);

      this.assertHotKvBudget(
        actorMemberId,
        (sealedDoc.indexEntry.kvBytes ?? 0) + (sealedCommit.indexEntry.kvBytes ?? 0),
      );

      const result: VfsRevertResult = {
        nodeId: docRec.nodeId,
        path: displayPath,
        rev: built.nextRev,
        commitId,
        targetCommitId: target.label,
        noChanges: built.noChanges,
        bytes: nextBytes,
        overSoftLimit: nextBytes > VFS_DOC_SOFT_LIMIT_BYTES,
        concurrentEditsDuringRevert: concurrentWarnings,
        replayed: false,
        outbound: [sealedDoc.packet, sealedCommit.packet],
      };

      const receiptPrepared = await this.prepareReceiptKv(
        actorMemberId,
        params.requestId,
        'revert',
        fingerprint,
        result,
      );
      const commitIdxKey = vfsCommitKey(this.roomId, now, commitId);
      const commitIdxBytes = await this.sealDeviceLocal(commitIdxKey, {
        nodeId: docRec.nodeId,
        commitId,
        cid: sealedCommit.packet.cid,
      });
      const nodeHeadKey = vfsNodeHeadKey(this.roomId, docRec.nodeId);
      const nodeHeadBytes = await this.sealDeviceLocal(nodeHeadKey, {
        ...this.buildNodeHeadPayload(docRec),
        updatedBy: actorMemberId,
        updatedAt: now,
        currentRev: built.nextRev,
        latestCommitId: commitId,
      });
      const metaKey = vfsMetaKey(this.roomId);
      const metaBytes = await this.sealDeviceLocal(metaKey, this.buildMetaSnapshot());

      await writeBeforePublish(this.store, {
        kvEntries: [
          { key: vfsObjKey(this.roomId, sealedDoc.packet.cid), value: sealedDoc.envelopeBytes, ifAbsent: true },
          { key: sealedDoc.indexEntry.opKvKey, value: sealedDoc.indexKvValue, ifAbsent: true },
          { key: vfsObjKey(this.roomId, sealedCommit.packet.cid), value: sealedCommit.envelopeBytes, ifAbsent: true },
          { key: sealedCommit.indexEntry.opKvKey, value: sealedCommit.indexKvValue, ifAbsent: true },
          { key: commitIdxKey, value: commitIdxBytes },
          { key: receiptPrepared.key, value: receiptPrepared.value },
          { key: nodeHeadKey, value: nodeHeadBytes },
        ],
        publishKey: metaKey,
        publishValue: metaBytes,
      });

      this.recordDeviceClock(this.selfDeviceId, commitSeq, commitLamport);
      const appliedRes = docRec.doc.applyOp(built.op, built.opHash, applyOpts);
      docRec.commits.set(commitId, commitBody);
      docRec.latestCommitId = commitId;
      docRec.updatedBy = actorMemberId;
      docRec.updatedAt = now;

      this.cidByDocOpHash.set(built.opHash, sealedDoc.packet.cid);
      this.docOpHashByCid.set(sealedDoc.packet.cid, built.opHash);
      this.trackIndexedRecord(sealedDoc.indexEntry);
      this.trackIndexedRecord(sealedCommit.indexEntry);
      await this.maybeWriteDocCheckpoint(docRec, sealedDoc.envelopeBytes.byteLength, appliedRes.compacted);
      await this.recordReceiptInMemoryAndPrune(receiptPrepared.key, receiptPrepared.receipt);

      this.emitChange({
        kind: 'doc-reverted',
        nodeId: docRec.nodeId,
        path: displayPath,
        rev: built.nextRev,
        commitId,
        authorMemberId: actorMemberId,
        authorDeviceId: this.selfDeviceId,
        at: now,
        source: 'self',
      });
      return result;
    } catch (err) {
      this.deviceSeq = prevSeq;
      this.lamport = prevLamport;
      throw err;
    }
  }

  /**
   * Soft-deletes a document. Enforces Decision 4:
   * - Humans may soft-delete any document.
   * - Agents may ONLY soft-delete documents they created (`doc.createdBy === actorMemberId`).
   */
  async deleteDoc(params: {
    nodeIdOrPath: string;
    requestId: string;
    requestFingerprint?: string;
    actorRole?: VfsActorRole;
    actorMemberId?: string;
    message?: string;
  }): Promise<VfsDeleteResult> {
    return this.serializeWrite(() => this.deleteDocUnlocked(params));
  }

  private async deleteDocUnlocked(params: {
    nodeIdOrPath: string;
    requestId: string;
    requestFingerprint?: string;
    actorRole?: VfsActorRole;
    actorMemberId?: string;
    message?: string;
  }): Promise<VfsDeleteResult> {
    const activeEpoch = this.keyring.requireActiveEpoch();
    const actorRole = params.actorRole ?? this.selfRole;
    const actorMemberId = params.actorMemberId ?? this.selfMemberId;
    const fingerprint = await this.computeRequestFingerprint(
      'delete',
      { target: this.normalizeTargetForFingerprint(params.nodeIdOrPath) },
      params.requestFingerprint,
    );
    const replayed = await this.checkIdempotentReceipt<VfsDeleteResult>(
      actorMemberId,
      params.requestId,
      'delete',
      fingerprint,
    );
    if (replayed) return replayed;

    const docRec = this.resolveDoc(params.nodeIdOrPath, false);
    if (this.editCoalescer.hasPending(docRec.nodeId)) {
      await this.editCoalescer.flushCommit(docRec.nodeId);
    }
    if (actorRole !== 'human' && docRec.createdBy !== actorMemberId) {
      throw new VfsUnauthorizedError(
        'Agents may only soft-delete documents they created; ask a human room member to delete shared documents.',
        { nodeId: docRec.nodeId, createdBy: docRec.createdBy, actorMemberId, actorRole },
      );
    }

    const { displayPath } = this.displayPathFor(docRec);
    const now = this.nowFn();
    await this.pruneExpiredPendingUnlocked(now);
    const prevSeq = this.deviceSeq;
    const prevLamport = this.lamport;

    try {
      const treeSeq = this.nextSeq();
      const treeLamport = this.nextLamport();
      const treeBody: VfsTreeOpBody = canonicalize({
        v: 1,
        kind: 'vfs-tree-op',
        roomId: this.roomId,
        nodeId: docRec.nodeId,
        opId: crypto.randomUUID().toLowerCase(),
        deviceId: this.selfDeviceId,
        memberId: actorMemberId,
        epoch: activeEpoch.epoch,
        seq: treeSeq,
        lamport: treeLamport,
        at: now,
        visibility: 'room',
        parents: this.treeOpFrontier(docRec),
        action: { t: 'delete' },
      });
      const sealedTree = await this.sealRecord(treeBody, VfsObjKind.TreeOp, activeEpoch.key, actorRole, false);

      const commitId = crypto.randomUUID().toLowerCase();
      const commitSeq = this.nextSeq();
      const commitLamport = this.nextLamport();
      const commitBody: VfsCommitBody = canonicalize({
        v: 1,
        kind: 'vfs-commit',
        roomId: this.roomId,
        nodeId: docRec.nodeId,
        opId: crypto.randomUUID().toLowerCase(),
        deviceId: this.selfDeviceId,
        memberId: actorMemberId,
        epoch: activeEpoch.epoch,
        seq: commitSeq,
        lamport: commitLamport,
        at: now,
        visibility: 'room',
        commitId,
        scope: 'tree',
        parentCommits: docRec.latestCommitId ? [docRec.latestCommitId] : [],
        docFrontier: docRec.doc.frontier(),
        docRev: docRec.doc.frontierRev(),
        path: displayPath,
        message: params.message ?? `Soft-deleted ${displayPath}`,
      });
      const sealedCommit = await this.sealRecord(commitBody, VfsObjKind.Commit, activeEpoch.key, actorRole);

      this.assertHotKvBudget(
        actorMemberId,
        (sealedTree.indexEntry.kvBytes ?? 0) + (sealedCommit.indexEntry.kvBytes ?? 0),
      );

      const result: VfsDeleteResult = {
        nodeId: docRec.nodeId,
        path: displayPath,
        deleted: true,
        commitId,
        replayed: false,
        outbound: [sealedTree.packet, sealedCommit.packet],
      };

      const receiptPrepared = await this.prepareReceiptKv(
        actorMemberId,
        params.requestId,
        'delete',
        fingerprint,
        result,
      );
      const commitIdxKey = vfsCommitKey(this.roomId, now, commitId);
      const commitIdxBytes = await this.sealDeviceLocal(commitIdxKey, {
        nodeId: docRec.nodeId,
        commitId,
        cid: sealedCommit.packet.cid,
      });
      const nodeHeadKey = vfsNodeHeadKey(this.roomId, docRec.nodeId);
      const nodeHeadBytes = await this.sealDeviceLocal(nodeHeadKey, {
        ...this.buildNodeHeadPayload(docRec),
        deleted: true,
        updatedBy: actorMemberId,
        updatedAt: now,
        latestCommitId: commitId,
      });
      const metaKey = vfsMetaKey(this.roomId);
      const metaBytes = await this.sealDeviceLocal(metaKey, this.buildMetaSnapshot());

      await writeBeforePublish(this.store, {
        kvEntries: [
          { key: vfsObjKey(this.roomId, sealedTree.packet.cid), value: sealedTree.envelopeBytes, ifAbsent: true },
          { key: sealedTree.indexEntry.opKvKey, value: sealedTree.indexKvValue, ifAbsent: true },
          { key: vfsObjKey(this.roomId, sealedCommit.packet.cid), value: sealedCommit.envelopeBytes, ifAbsent: true },
          { key: sealedCommit.indexEntry.opKvKey, value: sealedCommit.indexKvValue, ifAbsent: true },
          { key: commitIdxKey, value: commitIdxBytes },
          { key: receiptPrepared.key, value: receiptPrepared.value },
          { key: nodeHeadKey, value: nodeHeadBytes },
        ],
        publishKey: metaKey,
        publishValue: metaBytes,
      });

      this.recordDeviceClock(this.selfDeviceId, commitSeq, commitLamport);
      docRec.treeOps.set(sealedTree.opHash, { op: treeBody, opHash: sealedTree.opHash, signerRole: actorRole });
      this.foldTreeOps(docRec);
      docRec.commits.set(commitId, commitBody);
      docRec.latestCommitId = commitId;
      docRec.updatedBy = actorMemberId;
      docRec.updatedAt = now;

      this.trackIndexedRecord(sealedTree.indexEntry);
      this.trackIndexedRecord(sealedCommit.indexEntry);
      await this.recordReceiptInMemoryAndPrune(receiptPrepared.key, receiptPrepared.receipt);

      this.emitChange({
        kind: 'doc-deleted',
        nodeId: docRec.nodeId,
        path: displayPath,
        rev: docRec.doc.frontierRev(),
        commitId,
        authorMemberId: actorMemberId,
        authorDeviceId: this.selfDeviceId,
        at: now,
        source: 'self',
      });
      return result;
    } catch (err) {
      this.deviceSeq = prevSeq;
      this.lamport = prevLamport;
      throw err;
    }
  }

  /** Restores a soft-deleted document (Decision 4: humans only). */
  async restoreDoc(params: {
    nodeIdOrPath: string;
    requestId: string;
    requestFingerprint?: string;
    actorRole?: VfsActorRole;
    actorMemberId?: string;
    path?: string;
    message?: string;
  }): Promise<VfsDeleteResult> {
    return this.serializeWrite(() => this.restoreDocUnlocked(params));
  }

  private async restoreDocUnlocked(params: {
    nodeIdOrPath: string;
    requestId: string;
    requestFingerprint?: string;
    actorRole?: VfsActorRole;
    actorMemberId?: string;
    path?: string;
    message?: string;
  }): Promise<VfsDeleteResult> {
    const activeEpoch = this.keyring.requireActiveEpoch();
    const actorRole = params.actorRole ?? this.selfRole;
    const actorMemberId = params.actorMemberId ?? this.selfMemberId;
    if (actorRole !== 'human') {
      throw new VfsUnauthorizedError('Only human room members may restore soft-deleted documents.', {
        actorMemberId,
        actorRole,
      });
    }

    const fingerprint = await this.computeRequestFingerprint(
      'restore',
      {
        target: this.normalizeTargetForFingerprint(params.nodeIdOrPath),
        path: params.path !== undefined ? this.normalizeTargetForFingerprint(params.path) : null,
      },
      params.requestFingerprint,
    );
    const replayed = await this.checkIdempotentReceipt<VfsDeleteResult>(
      actorMemberId,
      params.requestId,
      'restore',
      fingerprint,
    );
    if (replayed) return replayed;

    const docRec = this.resolveDoc(params.nodeIdOrPath, true);
    const restoredPath = params.path !== undefined ? normalizeVfsPath(params.path) : undefined;
    const now = this.nowFn();
    await this.pruneExpiredPendingUnlocked(now);
    const prevSeq = this.deviceSeq;
    const prevLamport = this.lamport;

    try {
      const treeSeq = this.nextSeq();
      const treeLamport = this.nextLamport();
      const treeBody: VfsTreeOpBody = canonicalize({
        v: 1,
        kind: 'vfs-tree-op',
        roomId: this.roomId,
        nodeId: docRec.nodeId,
        opId: crypto.randomUUID().toLowerCase(),
        deviceId: this.selfDeviceId,
        memberId: actorMemberId,
        epoch: activeEpoch.epoch,
        seq: treeSeq,
        lamport: treeLamport,
        at: now,
        visibility: 'room',
        parents: this.treeOpFrontier(docRec),
        action: { t: 'restore', ...(restoredPath !== undefined ? { path: restoredPath } : {}) },
      });
      const sealedTree = await this.sealRecord(treeBody, VfsObjKind.TreeOp, activeEpoch.key, actorRole, false);

      const commitId = crypto.randomUUID().toLowerCase();
      const commitSeq = this.nextSeq();
      const commitLamport = this.nextLamport();
      const targetPath = restoredPath ?? docRec.rawPath;
      const commitBody: VfsCommitBody = canonicalize({
        v: 1,
        kind: 'vfs-commit',
        roomId: this.roomId,
        nodeId: docRec.nodeId,
        opId: crypto.randomUUID().toLowerCase(),
        deviceId: this.selfDeviceId,
        memberId: actorMemberId,
        epoch: activeEpoch.epoch,
        seq: commitSeq,
        lamport: commitLamport,
        at: now,
        visibility: 'room',
        commitId,
        scope: 'tree',
        parentCommits: docRec.latestCommitId ? [docRec.latestCommitId] : [],
        docFrontier: docRec.doc.frontier(),
        docRev: docRec.doc.frontierRev(),
        path: targetPath,
        message: params.message ?? `Restored ${targetPath}`,
      });
      const sealedCommit = await this.sealRecord(commitBody, VfsObjKind.Commit, activeEpoch.key, actorRole);

      this.assertHotKvBudget(
        actorMemberId,
        (sealedTree.indexEntry.kvBytes ?? 0) + (sealedCommit.indexEntry.kvBytes ?? 0),
      );

      const result: VfsDeleteResult = {
        nodeId: docRec.nodeId,
        path: targetPath,
        deleted: false,
        commitId,
        replayed: false,
        outbound: [sealedTree.packet, sealedCommit.packet],
      };

      const receiptPrepared = await this.prepareReceiptKv(
        actorMemberId,
        params.requestId,
        'restore',
        fingerprint,
        result,
      );
      const commitIdxKey = vfsCommitKey(this.roomId, now, commitId);
      const commitIdxBytes = await this.sealDeviceLocal(commitIdxKey, {
        nodeId: docRec.nodeId,
        commitId,
        cid: sealedCommit.packet.cid,
      });
      const nodeHeadKey = vfsNodeHeadKey(this.roomId, docRec.nodeId);
      const nodeHeadBytes = await this.sealDeviceLocal(nodeHeadKey, {
        ...this.buildNodeHeadPayload(docRec),
        rawPath: targetPath,
        deleted: false,
        updatedBy: actorMemberId,
        updatedAt: now,
        latestCommitId: commitId,
      });
      const metaKey = vfsMetaKey(this.roomId);
      const metaBytes = await this.sealDeviceLocal(metaKey, this.buildMetaSnapshot());

      await writeBeforePublish(this.store, {
        kvEntries: [
          { key: vfsObjKey(this.roomId, sealedTree.packet.cid), value: sealedTree.envelopeBytes, ifAbsent: true },
          { key: sealedTree.indexEntry.opKvKey, value: sealedTree.indexKvValue, ifAbsent: true },
          { key: vfsObjKey(this.roomId, sealedCommit.packet.cid), value: sealedCommit.envelopeBytes, ifAbsent: true },
          { key: sealedCommit.indexEntry.opKvKey, value: sealedCommit.indexKvValue, ifAbsent: true },
          { key: commitIdxKey, value: commitIdxBytes },
          { key: receiptPrepared.key, value: receiptPrepared.value },
          { key: nodeHeadKey, value: nodeHeadBytes },
        ],
        publishKey: metaKey,
        publishValue: metaBytes,
      });

      this.recordDeviceClock(this.selfDeviceId, commitSeq, commitLamport);
      docRec.treeOps.set(sealedTree.opHash, { op: treeBody, opHash: sealedTree.opHash, signerRole: actorRole });
      this.foldTreeOps(docRec);
      docRec.commits.set(commitId, commitBody);
      docRec.latestCommitId = commitId;
      docRec.updatedBy = actorMemberId;
      docRec.updatedAt = now;

      this.trackIndexedRecord(sealedTree.indexEntry);
      this.trackIndexedRecord(sealedCommit.indexEntry);
      await this.recordReceiptInMemoryAndPrune(receiptPrepared.key, receiptPrepared.receipt);

      const { displayPath } = this.displayPathFor(docRec);
      result.path = displayPath;
      this.emitChange({
        kind: 'doc-restored',
        nodeId: docRec.nodeId,
        path: displayPath,
        rev: docRec.doc.frontierRev(),
        commitId,
        authorMemberId: actorMemberId,
        authorDeviceId: this.selfDeviceId,
        at: now,
        source: 'self',
      });
      return result;
    } catch (err) {
      this.deviceSeq = prevSeq;
      this.lamport = prevLamport;
      throw err;
    }
  }

  // -------------------------------------------------------------------------
  // P2P Anti-Entropy Sync API (`buildHave`, `handleHave`, `acceptRecord`, `acceptOps`)
  // -------------------------------------------------------------------------

  private getSortedRecords(): readonly IndexedRecord[] {
    return this.sortedRecords;
  }

  /** Binary-searches the first index in `sorted` whose `encodeSyncCursor(rec) > cursor`. */
  private firstRecordIndexAfterCursor(sorted: readonly IndexedRecord[], cursor?: string): number {
    if (cursor === undefined) return 0;
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (encodeSyncCursor(sorted[mid]!) <= cursor) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }

  /**
   * Returns the room's O(1) deterministic SHA-256 digest over all replicated record CIDs.
   * Pure read-only (never prunes outside serialized operations) and guarded by `frontierGeneration`
   * so concurrent mutations during `await` never overwrite a newer invalidation (R2-M2).
   */
  async getFrontierHash(): Promise<string> {
    if (this.cachedFrontierHash !== null) {
      return this.cachedFrontierHash;
    }
    const gen = this.frontierGeneration;
    const cids = [...this.recordsByCid.keys()];
    const hash = await computeVfsFrontierHash(cids);
    if (this.frontierGeneration === gen) {
      this.cachedFrontierHash = hash;
    }
    return hash;
  }

  private computeContiguousHeads(): Record<string, number> {
    const deviceIds = [...this.deviceSeqNumbers.keys()].sort().slice(0, VFS_HAVE_MAX_HEADS);
    const heads: Record<string, number> = {};
    for (const devId of deviceIds) {
      const seqs = this.deviceSeqNumbers.get(devId)!;
      let contiguous = 0;
      while (seqs.has(contiguous + 1) && !this.conflictedDeviceSeqs.has(`${devId}:${contiguous + 1}`)) {
        contiguous++;
      }
      heads[devId] = contiguous;
    }
    return heads;
  }

  /** Collects out-of-order seqs held strictly above each device's contiguous head (`haveSeqRanges` + small-hole `haveSeqs`; M2 / R2-M10). */
  private computeAboveHeadSeqs(heads: Readonly<Record<string, number>>): {
    haveSeqRanges?: Record<string, Array<[number, number]>>;
    haveSeqs?: Record<string, number[]>;
  } {
    const raw: Record<string, number[]> = {};
    let totalAbove = 0;
    for (const [devId, seqs] of this.deviceSeqNumbers) {
      const contiguous = heads[devId] ?? 0;
      const above: number[] = [];
      for (const s of seqs) {
        if (s > contiguous && !this.conflictedDeviceSeqs.has(`${devId}:${s}`)) {
          above.push(s);
        }
      }
      if (above.length > 0) {
        raw[devId] = above;
        totalAbove += above.length;
      }
    }
    const haveSeqRanges = normalizeHaveSeqRanges(raw);
    const haveSeqs = totalAbove > 0 && totalAbove <= MAX_COMPAT_HAVE_SEQS_TOTAL
      ? normalizeHaveSeqs(raw)
      : undefined;
    return {
      ...(haveSeqRanges ? { haveSeqRanges } : {}),
      ...(haveSeqs ? { haveSeqs } : {}),
    };
  }

  async buildHave(opts?: { cursor?: string; nodeId?: string; peerId?: string }): Promise<VfsHavePacket> {
    const frontierHash = await this.getFrontierHash();
    const heads = this.computeContiguousHeads();
    const { haveSeqRanges, haveSeqs } = this.computeAboveHeadSeqs(heads);
    const conflicts = [...this.conflictIds].sort();
    const missingEpochs = this.keyring.missingEpochs(VFS_HAVE_MAX_MISSING_EPOCHS, opts?.peerId);
    return {
      kind: 'vfs-have',
      v: VFS_PROTOCOL_VERSION,
      roomId: this.roomId,
      deviceId: this.selfDeviceId,
      frontierHash,
      latestEpoch: this.keyring.activeEpoch,
      heads,
      ...(haveSeqs ? { haveSeqs } : {}),
      ...(haveSeqRanges ? { haveSeqRanges } : {}),
      ...(opts?.cursor !== undefined ? { cursor: opts.cursor } : {}),
      ...(opts?.nodeId !== undefined ? { nodeId: opts.nodeId } : {}),
      ...(conflicts.length > 0 ? { conflictIds: conflicts } : {}),
      ...(missingEpochs.length > 0 ? { missingEpochs } : {}),
    };
  }

  /**
   * Returns `true` iff the peer's advertised seq coverage (`heads` + `haveSeqs` + `haveSeqRanges`)
   * matches our local held seqs identically — used to trigger H5 split-brain equivocation fallback
   * ONLY on equal heads with differing `frontierHash`, never when we simply have a seq hole (R2-M3).
   */
  private peerCoverageMatchesLocal(
    have: VfsHavePacket,
    remoteHaveSeqs: ReadonlyMap<string, ReadonlySet<number>>,
  ): boolean {
    const ourHeads = this.computeContiguousHeads();

    for (const [devId, localHead] of Object.entries(ourHeads)) {
      const remoteHead = have.heads[devId] ?? 0;
      if (remoteHead !== localHead) return false;
    }
    for (const [key, remoteHead] of Object.entries(have.heads)) {
      if (!HEX_64.test(key) || remoteHead === 0) continue;
      if ((ourHeads[key] ?? 0) !== remoteHead) return false;
    }

    for (const [devId, seqs] of this.deviceSeqNumbers) {
      const localHead = ourHeads[devId] ?? 0;
      const rSet = remoteHaveSeqs.get(devId);
      const rRanges = have.haveSeqRanges?.[devId];
      for (const s of seqs) {
        if (s <= localHead) continue;
        if (!rSet?.has(s) && !isSeqInHaveRanges(s, rRanges)) return false;
      }
    }

    for (const [devId, rSet] of remoteHaveSeqs) {
      const localSeqs = this.deviceSeqNumbers.get(devId);
      for (const s of rSet) {
        if (!localSeqs?.has(s)) return false;
      }
    }
    if (have.haveSeqRanges) {
      for (const [devId, ranges] of Object.entries(have.haveSeqRanges)) {
        const localSeqs = this.deviceSeqNumbers.get(devId);
        if (!localSeqs) return false;
        for (const [from, to] of ranges) {
          const expectedCount = to - from + 1;
          if (!localSeqs.has(from) || !localSeqs.has(to)) return false;
          if (expectedCount > 2) {
            let countInRange = 0;
            for (const s of localSeqs) {
              if (s >= from && s <= to) countInRange++;
            }
            if (countInRange !== expectedCount) return false;
          }
        }
      }
    }

    return true;
  }

  /**
   * Answers an inbound `vfs-have` probe in strictly O(page) disk reads and base64 encodings (B1):
   * - Seeks directly to `have.cursor` in O(log N) over the incrementally maintained `sortedRecords`.
   * - Skips seqs already advertised in `have.heads`, `have.haveSeqs`, or `have.haveSeqRanges` (R2-M10),
   *   while ALWAYS including conflicting variants referenced by `have.conflictIds`, local
   *   `conflictedDeviceSeqs`, or exact equal-head split-brain equivocation (R2-M3).
   * - Reads `store.kvGet(obj:<cid>)` lazily ONE record at a time and stops as soon as 1 bounded
   *   `<= 14,000 B` / `<= 64` record page + 1 valid peek record is filled, never throwing on an
   *   unservable or oversized single record (B2 skip-and-log), and reports `scannedRecords` (R2-M3).
   */
  async handleHave(
    have: VfsHavePacket,
    opts?: { onSkip?: (record: VfsRecordPacket, byteLength: number, reason: VfsOpsSkipReason) => void },
  ): Promise<VfsHandleHaveResult> {
    if (!isVfsHavePacket(have, this.roomId)) {
      throw new VfsError('VFS_INVALID_ENVELOPE', 'Invalid vfs-have packet.');
    }

    // 1. Collect any missing key epoch bundles (`epoch > have.latestEpoch`).
    const keyPackets: Array<VfsKeyEpochPacket | VfsKeyWrapPacket> = [];
    for (const epoch of this.keyring.listEpochs()) {
      if (epoch <= have.latestEpoch) continue;
      const bundle = this.epochBundles.get(epoch);
      if (!bundle) continue;
      keyPackets.push(wrapKeyEpochPacket(bundle.header));
      for (const chunk of bundle.wrapChunks) {
        keyPackets.push(wrapKeyWrapPacket(chunk));
      }
    }
    // Round 12: epochs below its latest the peer says it lacks, served newest-first so consecutive missed headers
    // chain backwards from the authenticated successor epoch the peer already holds. Only what the host already wrapped
    // for that device goes back: the epoch's signed header with the original chunks holding its wrap, nothing for an
    // epoch it was never wrapped for. Callers answer only a device the verified roster lists now, whose id the transport bound to the have.
    for (const epoch of [...(have.missingEpochs ?? [])].reverse()) {
      const bundle = this.epochBundles.get(epoch);
      if (!bundle) continue;
      const own = bundle.wrapChunks.filter(c => Object.prototype.hasOwnProperty.call(c.body.wraps, have.deviceId));
      if (own.length === 0) continue;
      keyPackets.push(wrapKeyEpochPacket(bundle.header), ...own.map(wrapKeyWrapPacket));
    }

    // 2. O(1) fast-path: identical frontierHash means zero missing ops.
    const selfFrontier = await this.getFrontierHash();
    if (have.frontierHash === selfFrontier) {
      return { keyPackets, opsPages: [], scannedRecords: 0 };
    }

    // 3. Build M2/R2-M10 `haveSeqs` + `haveSeqRanges` lookup & H5 `conflictIds` sets.
    const remoteHaveSeqs = new Map<string, Set<number>>();
    if (have.haveSeqs) {
      for (const [devId, seqList] of Object.entries(have.haveSeqs)) {
        remoteHaveSeqs.set(devId, new Set(seqList));
      }
    }
    const peerConflictIds = new Set(have.conflictIds ?? []);
    const peerConflictedSeqKeys = new Set<string>();
    for (const cid16 of peerConflictIds) {
      const seqKeys = this.cidPrefix16ToSeqKeys.get(cid16);
      if (seqKeys) {
        for (const sk of seqKeys) peerConflictedSeqKeys.add(sk);
      }
    }

    // Snapshot array reference so concurrent writes cannot invalidate loop indexing mid-await.
    const sorted = [...this.getSortedRecords()];
    const startIdx = this.firstRecordIndexAfterCursor(sorted, have.cursor);

    const recordMatchesFilter = (rec: IndexedRecord, fallbackSplitBrain: boolean): boolean => {
      if (have.nodeId !== undefined && rec.nodeId !== have.nodeId) return false;
      const seqKey = `${rec.deviceId}:${rec.seq}`;
      const cid16 = rec.cid.slice(0, 16);
      const localConflicted = this.conflictedDeviceSeqs.has(seqKey);
      const peerConflicted = peerConflictedSeqKeys.has(seqKey);

      if (fallbackSplitBrain) {
        // In split-brain equivocation fallback, skip only CIDs the peer explicitly listed as already held.
        return !peerConflictIds.has(cid16);
      }
      if (localConflicted || peerConflicted) {
        return !peerConflictIds.has(cid16);
      }
      const remoteSeq = have.heads[rec.deviceId] ?? have.heads[`${rec.nodeId}:${rec.deviceId}`] ?? 0;
      if (rec.seq <= remoteSeq) return false;
      if (remoteHaveSeqs.get(rec.deviceId)?.has(rec.seq)) return false;
      if (isSeqInHaveRanges(rec.seq, have.haveSeqRanges?.[rec.deviceId])) return false;
      return true;
    };

    const reportSkip = (pkt: VfsRecordPacket, byteLen: number, reason: VfsOpsSkipReason) => {
      opts?.onSkip?.(pkt, byteLen, reason);
      this.onSkipRecord?.(pkt, byteLen, reason);
      if (!opts?.onSkip && !this.onSkipRecord) {
        console.warn(
          `Meshrooms VFS: skipped ${reason} record ${pkt.cid.slice(0, 12)} (${byteLen} B) during handleHave`,
        );
      }
    };

    const baseTrueBytes = utf8Bytes(JSON.stringify({
      kind: 'vfs-ops',
      v: VFS_PROTOCOL_VERSION,
      roomId: this.roomId,
      deviceId: this.selfDeviceId,
      records: [],
      more: true,
    })).byteLength;
    const baseFalseBytes = utf8Bytes(JSON.stringify({
      kind: 'vfs-ops',
      v: VFS_PROTOCOL_VERSION,
      roomId: this.roomId,
      deviceId: this.selfDeviceId,
      records: [],
      more: false,
    })).byteLength;

    let scannedRecords = 0;

    // Lazily read ONLY enough `store.kvGet` entries to fill 1 bounded page + 1 valid peek record (B1 + B2).
    const streamSinglePage = async (fallbackSplitBrain: boolean) => {
      const pageCandidates: VfsRecordPacket[] = [];
      let packedCount = 0;
      let packedRecBytes = 0;
      let preSkippedCount = 0;

      for (let i = startIdx; i < sorted.length; i++) {
        scannedRecords++;
        const rec = sorted[i]!;
        if (!recordMatchesFilter(rec, fallbackSplitBrain)) continue;

        const envBytes = await this.store.kvGet(vfsObjKey(this.roomId, rec.cid));
        if (!envBytes) continue;

        const envB64 = bytesToBase64(envBytes);
        const pkt: VfsRecordPacket = {
          kind: 'vfs-record',
          v: VFS_PROTOCOL_VERSION,
          roomId: this.roomId,
          epoch: rec.epoch,
          objKind: rec.objKind,
          nodeId: rec.nodeId,
          deviceId: rec.deviceId,
          seq: rec.seq,
          opId: rec.opId,
          cid: rec.cid,
          env: envB64,
        };

        // Pre-validate & measure incrementally so we NEVER read past page 1 + 1 valid peek record!
        const recJsonBytes = utf8Bytes(JSON.stringify(pkt)).byteLength;
        const cursorStr = encodeSyncCursor(rec);
        const cursorOverhead = 14 + utf8Bytes(JSON.stringify(cursorStr)).byteLength;
        const worstBase = Math.max(baseFalseBytes, baseTrueBytes + cursorOverhead);

        if (envB64.length > VFS_RECORD_MAX_ENV_B64_CHARS || worstBase + recJsonBytes > VFS_OPS_MAX_BYTES) {
          preSkippedCount++;
          reportSkip(pkt, worstBase + recJsonBytes, 'oversize');
          continue;
        }
        if (!isVfsRecordPacket(pkt, this.roomId)) {
          preSkippedCount++;
          reportSkip(pkt, recJsonBytes, 'invalid');
          continue;
        }

        pageCandidates.push(pkt);

        if (packedCount >= VFS_OPS_MAX_RECORDS) {
          // We now have `VFS_OPS_MAX_RECORDS` records + 1 valid fittable peek record -> stop I/O immediately!
          break;
        }
        const nextRecBytes = packedCount === 0 ? recJsonBytes : packedRecBytes + 1 + recJsonBytes;
        if (worstBase + nextRecBytes <= VFS_OPS_MAX_BYTES) {
          packedCount++;
          packedRecBytes = nextRecBytes;
        } else {
          // Page is full and this record is the 1 valid peek record proving `hasMore: true` -> stop I/O!
          break;
        }
      }

      const built = buildSingleVfsOpsPage(this.roomId, this.selfDeviceId, pageCandidates, {
        cursorOf: r => encodeSyncCursor(this.recordsByCid.get(r.cid) ?? r),
        onSkip: reportSkip,
      });
      return { built, skippedCount: preSkippedCount + built.skippedCount };
    };

    let { built, skippedCount } = await streamSinglePage(false);

    // R2-M3 tightened H5 split-brain equivocation fallback: trigger ONLY when `conflictIds` is
    // non-empty OR peer's seq coverage matches our local seqs identically with differing `frontierHash`
    // (NEVER when we merely have a seq hole while the peer is complete!).
    if (!built.packet && this.recordsByCid.size > 0) {
      if (peerConflictIds.size > 0 || this.peerCoverageMatchesLocal(have, remoteHaveSeqs)) {
        const fb = await streamSinglePage(true);
        built = fb.built;
        skippedCount += fb.skippedCount;
      }
    }

    return {
      keyPackets,
      opsPages: built.packet ? [built.packet] : [],
      scannedRecords,
      ...(skippedCount > 0 ? { skippedCount } : {}),
    };
  }

  /**
   * Verifies, decrypts, persists (`writeBeforePublish`), and applies one inbound `VfsRecordPacket`.
   * Enforces:
   * - R2-B3 host-signed CID-committed revocation cutoffs (`isRecordAllowedByRevocationCutoff`),
   * - R2-B1 strict lamport & seq jump bounds in BOTH live and catch-up modes + clamped adoption,
   * - B3 duplicate-create rejection & creator-bound `nodeId` verification,
   * - R2-B4 bounded in-memory orphan buffering for out-of-order ops arriving before `create` (0 orphan KV),
   * - N4 zero-clone `FugueMaxDoc.validateOp(...)`, N6 pre-persist pending caps, H3/R2-M10 Hot KV budget,
   * - N2 + R2-H3 expired/rejected/rebuild-dropped op purge, N3/R2-B2/R2-H1 compaction, and N8 convergence.
   */
  async acceptRecord(
    record: VfsRecordPacket,
    signerLookup: VfsSignerLookup,
    opts?: { catchUpMode?: boolean },
  ): Promise<VfsAcceptRecordResult> {
    return this.serializeWrite(() => this.acceptRecordUnlocked(record, signerLookup, opts));
  }

  private async acceptRecordUnlocked(
    record: VfsRecordPacket,
    signerLookup: VfsSignerLookup,
    opts?: { catchUpMode?: boolean },
  ): Promise<VfsAcceptRecordResult> {
    if (!isVfsRecordPacket(record, this.roomId)) {
      throw new VfsError('VFS_INVALID_ENVELOPE', 'Malformed vfs-record packet.');
    }

    const now = this.nowFn();
    // N2 / R2-M2: Purge expired pending causal & orphan ops under the serialized write lock BEFORE dedupe!
    await this.pruneExpiredPendingUnlocked(now);

    // Fast idempotent check on already-persisted CID.
    if (this.recordsByCid.has(record.cid)) {
      return {
        accepted: false,
        duplicate: true,
        buffered: false,
        cid: record.cid,
        objKind: record.objKind,
        nodeId: record.nodeId,
      };
    }

    // 1. Verify signer exists and enforce R2-B3 host-signed CID-committed revocation cutoffs.
    const signer = await signerLookup(record.deviceId);
    if (!signer) {
      throw new VfsError('VFS_INVALID_SIGNATURE', `Unknown VFS record signer device ${record.deviceId}.`);
    }
    // Round 10: judged by the held cutoff that covers the record's epoch, whatever the device is now; a record none
    // covers is taken from a listed device, pending for one removed with a cutoff this device has not received.
    const judged = judgeByRevocationCutoffs(
      this.keyring.revocationCutoffsOf(record.deviceId),
      { epoch: record.epoch, seq: record.seq, lamport: 0, cid: record.cid },
      signer,
    );
    const revocationCutoff: VfsRevocationCutoffRecord | undefined = judged.cutoff;
    if (judged.verdict === 'pending') {
      // Not stored and not remembered: the next sync offers it again, and it is judged then (round 10, E4).
      throw new VfsError(
        'VFS_CUTOFF_PENDING',
        `VFS record from removed device ${record.deviceId} waits for the cutoff of its removal.`,
      );
    }
    if (judged.verdict !== 'accept' || (revocationCutoff && !signer.signPublicKey)) {
      throw new VfsError(
        'VFS_EPOCH_UNAUTHORIZED',
        `Rejected VFS record from revoked device ${record.deviceId}.`,
        { status: 403 },
      );
    }

    // 2. Resolve room epoch key.
    const roomKey = this.keyring.getKey(record.epoch);
    if (!roomKey) {
      throw new VfsError('VFS_EPOCH_UNKNOWN', `No room key held for VFS epoch ${record.epoch}.`);
    }

    // 3. Decrypt, verify unified AAD + deterministic anti-malleability + outer nodeId/kind binding + P-256 signature.
    const envBytes = decodeVfsRecordEnvelope(record);
    const opened = await openSignedVfsOp<VfsSignedOpHeaderFields & VfsAuthorStamp & { nodeId?: string }>({
      bytes: envBytes,
      roomId: this.roomId,
      epoch: record.epoch,
      objKind: record.objKind,
      nodeId: record.nodeId,
      deviceId: record.deviceId,
      seq: record.seq,
      opId: record.opId,
      roomKey,
      expectedCid: record.cid,
      resolvePublicKey: () => signer.signPublicKey,
    });

    const body = opened.body;
    // Defeat inner-attribution spoofing (compromised device cannot claim another memberId or nodeId).
    if (body.memberId !== signer.memberId) {
      throw new VfsError('VFS_INVALID_SIGNATURE', 'Decrypted VFS record memberId does not match authenticated signer.');
    }
    if (body.nodeId !== record.nodeId) {
      throw new VfsError('VFS_INVALID_ENVELOPE', 'Decrypted VFS record nodeId does not match outer vfs-record.');
    }

    // R2-B3: Enforce full revocation cutoff with authentic decrypted `body.lamport` (+ prefix digest check for >128 ops).
    if (revocationCutoff) {
      if (
        !isRecordAllowedByRevocationCutoff(revocationCutoff, {
          epoch: record.epoch,
          seq: record.seq,
          lamport: body.lamport,
          cid: record.cid,
        })
      ) {
        throw new VfsError(
          'VFS_EPOCH_UNAUTHORIZED',
          `Rejected post-cutoff VFS record from revoked device ${record.deviceId}.`,
          { status: 403 },
        );
      }
      if (
        revocationCutoff.contiguousCidDigest !== undefined
        && revocationCutoff.seq > 0
        && record.seq <= revocationCutoff.seq
      ) {
        const prefixSeqs = new Set<number>([record.seq]);
        const prefixCids: string[] = [record.cid];
        for (const held of this.recordsByCid.values()) {
          if (held.deviceId === record.deviceId && held.seq >= 1 && held.seq <= revocationCutoff.seq) {
            prefixSeqs.add(held.seq);
            prefixCids.push(held.cid);
          }
        }
        if (prefixSeqs.size === revocationCutoff.seq) {
          const digest = await computeRevocationPrefixCidDigest(prefixCids);
          if (digest !== revocationCutoff.contiguousCidDigest) {
            throw new VfsError(
              'VFS_EPOCH_UNAUTHORIZED',
              `Rejected VFS record from revoked device ${record.deviceId}: prefix CID digest mismatch.`,
              { status: 403 },
            );
          }
        }
      }
    }

    // R2-B1: Enforce strict Lamport & seq jump bounds in BOTH live and catch-up modes so a single
    // `lamport = 1e9` record in a `vfs-ops` page can NEVER poison or freeze room clocks!
    const seqBaseline = Math.max(
      this.maxSeqByDevice.get(record.deviceId) ?? 0,
      record.deviceId === this.selfDeviceId ? this.deviceSeq : 0,
    );
    if (record.seq > Math.min(VFS_MAX_SEQ, seqBaseline + VFS_MAX_SEQ_JUMP)) {
      throw new VfsError('VFS_INVALID_ENVELOPE', 'VFS record sequence number jump out of bounds.');
    }
    const maxAllowedLamport = Math.min(
      VFS_MAX_LAMPORT,
      Math.max(this.lamport, 1) + VFS_MAX_LAMPORT_JUMP,
    );
    if (
      typeof body.lamport !== 'number'
      || !Number.isSafeInteger(body.lamport)
      || body.lamport < 1
      || body.lamport > maxAllowedLamport
    ) {
      throw new VfsError('VFS_INVALID_ENVELOPE', 'VFS record lamport clock out of bounds.');
    }

    let buffered = false;
    let equivocationDetected = false;
    let changeKind: VfsChangeEventKind | undefined;
    let commitId: string | undefined;

    // H3: NEVER call `ensureDocRecord` before full semantic & permission validation!
    const existingDoc = this.docs.get(record.nodeId);

    // 4. Validate payload semantics, B3 creator binding, R2-B4 orphan buffering, N4 zero-clone doc op, and N6 caps BEFORE persisting!
    let validatedTree: VfsTreeOpBody | null = null;
    let validatedDocOp: { op: VfsDocOpBody; docOpHash: string } | null = null;
    let validatedCommit: VfsCommitBody | null = null;
    const applyOpts = this.makeFugueApplyOpts(record.deviceId, {
      nowMs: now,
      catchUpMode: opts?.catchUpMode,
    });

    if (record.objKind === VfsObjKind.TreeOp) {
      validatedTree = validateTreeOpBodyShape(body, this.roomId, record.nodeId);
      if (validatedTree.action.t === 'create') {
        // B3 Layer 1: Reject any second `create` for a nodeId that already has a create op!
        const alreadyHasCreate = existingDoc !== undefined && (
          existingDoc.created
          || [...existingDoc.treeOps.values()].some(t => t.op.action.t === 'create')
        );
        if (alreadyHasCreate) {
          throw new VfsUnauthorizedError(
            `Rejected duplicate create TreeOp for existing document nodeId "${record.nodeId}".`,
            {
              nodeId: record.nodeId,
              existingCreator: existingDoc!.createdBy,
              attemptedCreator: signer.memberId,
            },
          );
        }
        // B3 Layer 2: Verify creator-bound `nodeId` so no attacker can race a spoofed create even
        // before the legitimate creator's op arrives on a third peer!
        const expectedNodeId = await deriveCreatorBoundNodeId(this.roomId, signer.memberId, validatedTree.opId);
        if (validatedTree.nodeId !== expectedNodeId) {
          throw new VfsUnauthorizedError(
            `Create TreeOp nodeId "${validatedTree.nodeId}" is not bound to creator "${signer.memberId}" and opId.`,
            { nodeId: validatedTree.nodeId, expectedNodeId, signerMemberId: signer.memberId },
          );
        }

        // Enforce live room & per-member document caps on inbound creates for brand-new nodes.
        let liveTotal = 0;
        let liveByAuthor = 0;
        for (const d of this.docs.values()) {
          if (!d.created || d.deleted) continue;
          liveTotal++;
          if (d.createdBy === signer.memberId) liveByAuthor++;
        }
        if (liveTotal >= VFS_MAX_DOCS_MVP) {
          throw new VfsError('VFS_LIMIT_EXCEEDED', `Inbound create exceeds room doc cap (${VFS_MAX_DOCS_MVP}).`);
        }
        if (liveByAuthor >= VFS_MAX_DOCS_PER_MEMBER) {
          throw new VfsError(
            'VFS_LIMIT_EXCEEDED',
            `Inbound create exceeds per-member doc cap (${VFS_MAX_DOCS_PER_MEMBER}).`,
          );
        }
        changeKind = 'doc-created';
      } else {
        // R2-B4: Buffer out-of-order non-create TreeOps in memory (0 orphan KV writes) until `create` arrives!
        if (!existingDoc || !existingDoc.created) {
          const { duplicate } = this.bufferPendingOrphan(record, signer.memberId, now, opts?.catchUpMode);
          return {
            accepted: false,
            duplicate,
            buffered: true,
            deferred: true,
            cid: record.cid,
            objKind: record.objKind,
            nodeId: record.nodeId,
          };
        }
        if (validatedTree.action.t === 'delete') {
          if (signer.role !== 'human' && existingDoc.createdBy !== signer.memberId) {
            throw new VfsUnauthorizedError('Rejected unauthorized remote agent soft-delete of another member\'s doc.');
          }
          changeKind = 'doc-deleted';
        } else if (validatedTree.action.t === 'restore') {
          if (signer.role !== 'human') {
            throw new VfsUnauthorizedError('Rejected unauthorized remote non-human restore.');
          }
          changeKind = 'doc-restored';
        } else {
          changeKind = 'doc-updated';
        }
      }
    } else if (record.objKind === VfsObjKind.DocOp) {
      // R2-B4: Buffer out-of-order DocOps in memory (0 orphan KV writes) until `create` arrives!
      if (!existingDoc || !existingDoc.created) {
        if (body.kind !== 'vfs-doc-op' || body.v !== VFS_PROTOCOL_VERSION) {
          throw new VfsError('VFS_INVALID_ENVELOPE', 'Malformed VfsDocOpBody.');
        }
        const { duplicate } = this.bufferPendingOrphan(record, signer.memberId, now, opts?.catchUpMode);
        return {
          accepted: false,
          duplicate,
          buffered: true,
          deferred: true,
          cid: record.cid,
          objKind: record.objKind,
          nodeId: record.nodeId,
        };
      }
      const docOp = body as unknown as VfsDocOpBody;
      const docOpHash = computeDocOpHash(docOp);
      // N4: Zero-clone in-place validation (checks shape, bounds, causal cone, size limit, equivocation, per-doc pending caps).
      const validation = existingDoc.doc.validateOp(docOp, docOpHash, applyOpts);
      if (validation.duplicate) {
        return {
          accepted: false,
          duplicate: true,
          buffered: false,
          cid: record.cid,
          objKind: record.objKind,
          nodeId: record.nodeId,
        };
      }
      // N6: Enforce room-wide pending caps (global 512 / per-member 64 across doc + orphan queues) BEFORE persisting!
      if (validation.wouldBuffer) {
        this.assertPendingOpCap(signer.memberId);
      }
      validatedDocOp = { op: docOp, docOpHash };
      changeKind = docOp.revertsCommit !== undefined ? 'doc-reverted' : 'doc-updated';
    } else if (record.objKind === VfsObjKind.Commit) {
      validatedCommit = validateCommitBodyShape(body, this.roomId, record.nodeId);
      // R2-B4: Buffer out-of-order Commits in memory (0 orphan KV writes) until `create` arrives!
      if (!existingDoc || !existingDoc.created) {
        const { duplicate } = this.bufferPendingOrphan(record, signer.memberId, now, opts?.catchUpMode);
        return {
          accepted: false,
          duplicate,
          buffered: true,
          deferred: true,
          cid: record.cid,
          objKind: record.objKind,
          nodeId: record.nodeId,
        };
      }
      commitId = validatedCommit.commitId;
    }

    // 5. Prepare KV entries, enforce H3/R2-M10 per-member Hot KV fairness cap BEFORE persisting, then `writeBeforePublish`.
    const opKvKey = vfsOpKey(this.roomId, record.nodeId, record.deviceId, record.seq, opened.opHash);
    const isCreateTreeOp = validatedTree ? validatedTree.action.t === 'create' : undefined;
    const indexPayload: PersistedOpIndexEntry = {
      v: 1,
      epoch: record.epoch,
      objKind: record.objKind,
      nodeId: record.nodeId,
      deviceId: record.deviceId,
      seq: record.seq,
      opId: record.opId,
      cid: record.cid,
      receivedAt: now,
      signerRole: signer.role,
      signerMemberId: signer.memberId,
      lamport: body.lamport,
      ...(isCreateTreeOp !== undefined ? { isCreateTreeOp } : {}),
    };
    const indexKvValue = await this.sealDeviceLocal(opKvKey, indexPayload);
    const recordKvBytes = envBytes.byteLength + indexKvValue.byteLength;
    this.assertHotKvBudget(signer.memberId, recordKvBytes);

    const kvEntries: Array<{ key: string; value: Uint8Array; ifAbsent?: boolean }> = [
      { key: vfsObjKey(this.roomId, record.cid), value: envBytes, ifAbsent: true },
      { key: opKvKey, value: indexKvValue, ifAbsent: true },
    ];

    if (validatedCommit) {
      const commitIdxKey = vfsCommitKey(this.roomId, validatedCommit.at, validatedCommit.commitId);
      const commitIdxBytes = await this.sealDeviceLocal(commitIdxKey, {
        nodeId: record.nodeId,
        commitId: validatedCommit.commitId,
        cid: record.cid,
      });
      kvEntries.push({ key: commitIdxKey, value: commitIdxBytes });
    }

    // R2-B1: NEVER adopt more than `this.lamport + VFS_MAX_LAMPORT_JUMP` per record, clamped to `VFS_MAX_LAMPORT`.
    const adoptedLamport = Math.min(
      VFS_MAX_LAMPORT,
      body.lamport,
      Math.max(this.lamport, 1) + VFS_MAX_LAMPORT_JUMP,
    );
    const nextLamport = Math.max(this.lamport, adoptedLamport);
    // R2-M5: Persist ONLY tiny clock/root metadata on each accepted record (epochBundles live in `vfsKeyringMetaKey`).
    const nextMeta: PersistedEngineMeta = {
      ...this.buildMetaSnapshot(),
      lamport: nextLamport,
    };
    const metaKey = vfsMetaKey(this.roomId);
    const metaBytes = await this.sealDeviceLocal(metaKey, nextMeta);

    await writeBeforePublish(this.store, {
      kvEntries,
      publishKey: metaKey,
      publishValue: metaBytes,
    });

    // 6. Apply to in-memory state after durable persistence succeeded.
    this.lamport = nextLamport;
    this.recordDeviceClock(record.deviceId, record.seq, adoptedLamport);
    if (record.deviceId === this.selfDeviceId && record.seq > this.deviceSeq) {
      this.deviceSeq = record.seq;
    }

    const docRec = existingDoc ?? this.ensureDocRecord(record.nodeId);
    let docCompacted = false;

    this.trackIndexedRecord({ ...indexPayload, opKvKey, kvBytes: recordKvBytes });

    if (validatedTree) {
      docRec.treeOps.set(opened.opHash, {
        op: validatedTree,
        opHash: opened.opHash,
        signerRole: signer.role,
      });
      this.foldTreeOps(docRec);
    } else if (validatedDocOp) {
      this.cidByDocOpHash.set(validatedDocOp.docOpHash, record.cid);
      this.docOpHashByCid.set(record.cid, validatedDocOp.docOpHash);

      const liveApply = docRec.doc.applyOp(validatedDocOp.op, validatedDocOp.docOpHash, applyOpts);
      buffered = liveApply.buffered;
      equivocationDetected = liveApply.equivocationDetected;
      docCompacted = liveApply.compacted;

      if (liveApply.expiredPending.length > 0) {
        await this.purgeDocOpsByMetadata(docRec.nodeId, liveApply.expiredPending);
      }
      if (liveApply.rejectedPending.length > 0) {
        await this.purgeDocOpsByMetadata(docRec.nodeId, liveApply.rejectedPending);
      }
      // R2-H3: Purge EVERY op dropped by deterministic equivocation rebuild from store, index & frontier!
      if (liveApply.rebuildDroppedOps.length > 0) {
        await this.purgeDocOpsByMetadata(docRec.nodeId, liveApply.rebuildDroppedOps);
      }
      if (equivocationDetected || liveApply.rebuildDroppedOps.length > 0) {
        this.recomputeDocUpdatedMeta(docRec);
      } else if (!buffered && validatedDocOp.op.at >= docRec.updatedAt) {
        docRec.updatedAt = validatedDocOp.op.at;
        docRec.updatedBy = validatedDocOp.op.memberId;
      }
    } else if (validatedCommit) {
      if (!docRec.commits.has(validatedCommit.commitId)) {
        docRec.commits.set(validatedCommit.commitId, validatedCommit);
      }
      if (validatedCommit.at >= docRec.updatedAt) {
        docRec.updatedAt = validatedCommit.at;
        docRec.updatedBy = validatedCommit.memberId;
        docRec.latestCommitId = validatedCommit.commitId;
      }
    }

    if (validatedDocOp) {
      await this.maybeWriteDocCheckpoint(docRec, envBytes.byteLength, docCompacted);
    }

    if (docRec.created) {
      const nodeHeadKey = vfsNodeHeadKey(this.roomId, docRec.nodeId);
      const nodeHeadBytes = await this.sealDeviceLocal(nodeHeadKey, this.buildNodeHeadPayload(docRec));
      await this.store.kvPut(nodeHeadKey, nodeHeadBytes);
    }

    if (changeKind && docRec.created) {
      const { displayPath } = this.displayPathFor(docRec);
      this.emitChange({
        kind: changeKind,
        nodeId: docRec.nodeId,
        path: displayPath,
        rev: docRec.doc.frontierRev(),
        ...(commitId ? { commitId } : {}),
        authorMemberId: signer.memberId,
        authorDeviceId: record.deviceId,
        at: body.at,
        source: 'remote',
      });
    }

    // R2-B4: If this `create` TreeOp just created `record.nodeId`, immediately drain & apply buffered orphans!
    let drainedOrphans = 0;
    if (isCreateTreeOp && docRec.created) {
      const orphanBucket = this.pendingOrphanByNode.get(record.nodeId);
      if (orphanBucket && orphanBucket.size > 0) {
        const queued = [...orphanBucket.values()];
        for (const entry of queued) {
          this.deletePendingOrphanByCid(entry.record.cid);
        }
        const kindRank = (k: VfsRecordObjKind) => (k === VfsObjKind.TreeOp ? 0 : k === VfsObjKind.DocOp ? 1 : 2);
        queued.sort((a, b) => {
          const ra = kindRank(a.record.objKind);
          const rb = kindRank(b.record.objKind);
          if (ra !== rb) return ra - rb;
          if (a.record.seq !== b.record.seq) return a.record.seq - b.record.seq;
          return a.record.cid < b.record.cid ? -1 : a.record.cid > b.record.cid ? 1 : 0;
        });
        for (const entry of queued) {
          try {
            const drainedRes = await this.acceptRecordUnlocked(entry.record, signerLookup, {
              catchUpMode: entry.catchUpMode ?? opts?.catchUpMode,
            });
            if (drainedRes.accepted) drainedOrphans++;
          } catch {
            // Invalid or unauthorized orphan (e.g. agent delete of human doc) is discarded cleanly without aborting `create`.
          }
        }
      }
    }

    return {
      accepted: true,
      duplicate: false,
      buffered,
      ...(drainedOrphans > 0 ? { drainedOrphans } : {}),
      cid: record.cid,
      objKind: record.objKind,
      nodeId: record.nodeId,
      ...(equivocationDetected ? { equivocationDetected: true } : {}),
    };
  }

  /**
   * Applies a validated `VfsOpsPacket` page, isolating per-record rejections.
   * Defaults `catchUpMode = false` (R2-B1): callers MUST pass `{ catchUpMode: true }` ONLY for
   * solicited pages answering an outbound `vfs-have`.
   */
  async acceptOps(
    opsPacket: VfsOpsPacket,
    signerLookup: VfsSignerLookup,
    opts?: { catchUpMode?: boolean },
  ): Promise<VfsAcceptOpsResult> {
    if (!isVfsOpsPacket(opsPacket, this.roomId)) {
      throw new VfsError('VFS_INVALID_ENVELOPE', 'Malformed vfs-ops packet.');
    }

    const catchUpMode = opts?.catchUpMode ?? false;
    return this.serializeWrite(async () => {
      let applied = 0;
      let duplicates = 0;
      let buffered = 0;
      const pageDeferredCids = new Set<string>();
      const rejected: Array<{ cid: string; code: string; message: string }> = [];

      for (const rec of opsPacket.records) {
        try {
          const res = await this.acceptRecordUnlocked(rec, signerLookup, { catchUpMode });
          if (res.deferred) {
            pageDeferredCids.add(rec.cid);
            if (res.duplicate) duplicates++;
            else buffered++;
          } else if (res.duplicate) {
            duplicates++;
          } else if (res.buffered) {
            buffered++;
          } else if (res.accepted) {
            applied += 1 + (res.drainedOrphans ?? 0);
          }
        } catch (err) {
          const maybeCode = (err as { code?: unknown } | null)?.code;
          const code = typeof maybeCode === 'string' ? maybeCode : 'VFS_INVALID_ENVELOPE';
          rejected.push({
            cid: rec.cid,
            code,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }

      let deferred = 0;
      let resolvedInPage = 0;
      for (const cid of pageDeferredCids) {
        if (this.pendingOrphanByCid.has(cid)) deferred++;
        else resolvedInPage++;
      }
      buffered = Math.max(0, buffered - resolvedInPage);

      return { applied, duplicates, buffered, deferred, rejected };
    });
  }

  /** Read-only active key epoch (`0` before Epoch 1 bootstrap; `01` §6.1). */
  get activeEpoch(): number {
    return this.keyring.activeEpoch;
  }

  /**
   * Derives a non-extractable AES-256-GCM live-lane session key and 12-byte nonce base
   * directly from `RK_epoch` without exposing raw room key bytes (`01` §6.1, `02` §2.3).
   */
  async deriveCanvasLiveKey(params: {
    canvasId: string;
    epoch: number;
    deviceId: string;
    session: Uint8Array;
    usage: 'encrypt' | 'decrypt';
  }): Promise<{
    key: CryptoKey;
    nonceBase: Uint8Array<ArrayBuffer>;
    keyId: number;
    tag: Uint8Array<ArrayBuffer>;
    tagU32: number;
    epoch: number;
    roomId: string;
    canvasId: string;
    deviceId: string;
  }> {
    if (params.session.byteLength !== 16) {
      throw new VfsError('VFS_INVALID_KEY', 'Canvas live session nonce must be 16 bytes.');
    }
    const rk = this.keyring.getKey(params.epoch);
    if (!rk) {
      throw new VfsError('VFS_EPOCH_UNKNOWN', `Room key for epoch ${params.epoch} is not available.`);
    }
    const rkCopy = new Uint8Array(new ArrayBuffer(rk.byteLength));
    rkCopy.set(rk);
    const sessionCopy = new Uint8Array(new ArrayBuffer(16));
    sessionCopy.set(params.session);
    try {
      const hkdfKey = await crypto.subtle.importKey('raw', rkCopy, 'HKDF', false, ['deriveBits']);
      const info = utf8Bytes(
        `meshrooms-canvas-live-v1|${this.roomId}|${params.epoch}|${params.deviceId}|${params.canvasId}`,
      );
      const material = new Uint8Array(
        await crypto.subtle.deriveBits(
          { name: 'HKDF', hash: 'SHA-256', salt: sessionCopy, info },
          hkdfKey,
          (32 + 12) * 8,
        ),
      );
      const rawAes = new Uint8Array(new ArrayBuffer(32));
      rawAes.set(material.subarray(0, 32));
      const nonceBase = new Uint8Array(new ArrayBuffer(12));
      nonceBase.set(material.subarray(32, 44));
      const key = await crypto.subtle.importKey(
        'raw',
        rawAes,
        { name: 'AES-GCM', length: 256 },
        false,
        [params.usage],
      );
      rawAes.fill(0);
      material.fill(0);

      const hmacKey = await crypto.subtle.importKey('raw', rkCopy, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const mac = new Uint8Array(
        await crypto.subtle.sign('HMAC', hmacKey, utf8Bytes(`meshrooms-canvas-live-keyid-v1|${this.roomId}|${params.epoch}`)),
      );
      const keyId = ((mac[0]! << 8) | mac[1]!) >>> 0;

      const tagDigest = new Uint8Array(await crypto.subtle.digest('SHA-256', sessionCopy));
      const tag = new Uint8Array(new ArrayBuffer(4));
      tag.set(tagDigest.subarray(0, 4));
      const tagU32 = (((tag[0]! << 24) | (tag[1]! << 16) | (tag[2]! << 8) | tag[3]!) >>> 0);

      return {
        key,
        nonceBase,
        keyId,
        tag,
        tagU32,
        epoch: params.epoch,
        roomId: this.roomId,
        canvasId: params.canvasId,
        deviceId: params.deviceId,
      };
    } finally {
      rkCopy.fill(0);
    }
  }

  /** Returns true if the keyring holds a room key for `epoch` (without exposing raw key bytes, `01` §6.1). */
  hasRoomKey(epoch: number): boolean {
    return this.keyring.getKey(epoch) !== undefined;
  }

  /** Returns the effective revocation cutoff record for `deviceId`, if any (`01` §6.2). */
  getRevocationCutoff(deviceId: string): VfsRevocationCutoffRecord | undefined {
    return this.keyring.getRevocationCutoff(deviceId);
  }

  /** Returns the effective canvas-family revocation cutoff record for `deviceId`, if any (R3-B1). */
  getCanvasRevocationCutoff(deviceId: string): VfsRevocationCutoffRecord | undefined {
    return this.keyring.getCanvasRevocationCutoff(deviceId);
  }

  /** Returns all cumulative canvas-family revocation cutoffs across held epochs (R3-B1). */
  getAllCanvasRevocationCutoffs(): Record<string, VfsRevocationCutoffRecord> {
    return this.keyring.getAllCanvasRevocationCutoffs();
  }

  /** Every held canvas-family cutoff for `deviceId`, one per removal turn that signed one, and the unheld epochs below the last (round 10). */
  getCanvasRevocationCutoffs(deviceId: string): VfsRevocationCutoffRecord[] {
    return this.keyring.canvasRevocationCutoffsOf(deviceId);
  }

  /** Every held document cutoff for `deviceId`, one per removal turn that signed one, and the unheld epochs below the last (round 10). */
  getRevocationCutoffs(deviceId: string): VfsRevocationCutoffRecord[] {
    return this.keyring.revocationCutoffsOf(deviceId);
  }

  /** Registers canvas-family cutoff provider/reconciler hooks owned by `CanvasRoomEngine` (R3-B1). */
  registerCanvasRevocationHooks(
    hooks: {
      computeCutoffs: (revokedDeviceIds: readonly string[]) => Promise<Record<string, VfsRevocationCutoff>>;
      reconcileCutoffs: (deviceIds: readonly string[]) => Promise<void>;
    } | null,
  ): void {
    this.canvasCutoffProvider = hooks?.computeCutoffs;
    this.canvasCutoffReconciler = hooks?.reconcileCutoffs;
  }

  /**
   * Seals a canvas record (`0x07`) or snapshot manifest (`0x08`) using the room key for `epoch`
   * without ever exposing raw key bytes outside `VfsRoomEngine` (`01` §6.1, N2).
   */
  async sealCanvasEnvelope(params: {
    epoch: number;
    objKind: typeof VfsObjKind.CanvasRecord | typeof VfsObjKind.CanvasSnapshot;
    plaintext: Uint8Array;
    bindingKey: string;
  }): Promise<{ bytes: Uint8Array<ArrayBuffer>; cid: string; opHash?: string }> {
    if (params.objKind !== VfsObjKind.CanvasRecord && params.objKind !== VfsObjKind.CanvasSnapshot) {
      throw new VfsError('VFS_INVALID_ENVELOPE', `Invalid canvas objKind for sealCanvasEnvelope: ${String(params.objKind)}.`);
    }
    const rk = this.keyring.getKey(params.epoch);
    if (!rk) {
      throw new VfsError('VFS_EPOCH_UNKNOWN', `Room key for epoch ${params.epoch} is unavailable.`);
    }
    return sealVfsEnvelope({
      roomId: this.roomId,
      epoch: params.epoch,
      objKind: params.objKind,
      key: rk,
      plaintext: params.plaintext,
      bindingKey: params.bindingKey,
    });
  }

  /**
   * Opens a canvas record (`0x07`) or snapshot manifest (`0x08`) using the room key for `epoch`
   * without ever exposing raw key bytes outside `VfsRoomEngine` (`01` §6.1, N2).
   */
  async openCanvasEnvelope(params: {
    epoch: number;
    objKind: typeof VfsObjKind.CanvasRecord | typeof VfsObjKind.CanvasSnapshot;
    bytes: Uint8Array;
    bindingKey: string;
    expectedCid?: string;
    maxPlaintextBytes?: number;
  }): Promise<{ plaintext: Uint8Array<ArrayBuffer>; cid: string; opHash?: string; epoch: number }> {
    if (params.objKind !== VfsObjKind.CanvasRecord && params.objKind !== VfsObjKind.CanvasSnapshot) {
      throw new VfsError('VFS_INVALID_ENVELOPE', `Invalid canvas objKind for openCanvasEnvelope: ${String(params.objKind)}.`);
    }
    const rk = this.keyring.getKey(params.epoch);
    if (!rk) {
      throw new VfsError('VFS_EPOCH_UNKNOWN', `Room key for epoch ${params.epoch} is unavailable.`);
    }
    const opened = await openVfsEnvelope({
      bytes: params.bytes,
      roomId: this.roomId,
      key: rk,
      bindingKey: params.bindingKey,
      expectedObjKind: params.objKind,
      expectedEpoch: params.epoch,
      expectedCid: params.expectedCid,
      maxPlaintextBytes: params.maxPlaintextBytes,
    });
    return {
      plaintext: opened.plaintext,
      cid: opened.cid,
      opHash: opened.opHash,
      epoch: opened.header.epoch,
    };
  }

  /** Flushes underlying store durability checkpoint (e.g. `wormdb_checkpoint_sync`). */
  async checkpoint(): Promise<void> {
    await this.serializeWrite(() => this.store.checkpoint());
  }

  /** Flushes any pending coalesced live edits (M3) and closes the underlying room store handle. */
  async close(): Promise<void> {
    await this.serializeWrite(async () => {
      await this.editCoalescer.close();
      this.changeListeners.clear();
      this.canvasCutoffProvider = undefined;
      this.canvasCutoffReconciler = undefined;
      await this.store.close();
    });
  }
}
