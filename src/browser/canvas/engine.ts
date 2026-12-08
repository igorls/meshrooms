/**
 * Persistent Multiplayer Canvas Room Engine (`src/browser/canvas/engine.ts`).
 *
 * Coordinates the canvas family on top of `VfsRoomStore` + `VfsRoomEngine` (`01` §6–§11):
 * - Separate per-device `cvseq` sequence (`1, 2, 3, ...`) and room-scoped canvas Lamport clock so
 *   pre-canvas VFS engines NEVER see or stall on canvas traffic (`01` §6.2).
 * - Stores encrypted `0x07 CanvasRecord` envelopes under `cvop:<deviceId>:<cvseq12>:<opHash8>` and
 *   per-canvas indices under `cvidx:<canvasId>:<deviceId>:<cvseq12>:<opHash8>`, plus device-sealed
 *   O(1) heads (`canvas:<canvasId>:head`) and commit indices (`cvcommit:<canvasId>:<ts12>:<id16>`).
 * - Per-canvas lazy hydration: closed canvases stay as lightweight heads (`01` §6.5).
 * - P2P anti-entropy (`buildHave`, `handleHave`, `acceptRecord`, `acceptOps`) with forward-compatible
 *   retention of unknown sub-ops (`01` §6.2) and equivocation preservation.
 * - Shared snapshot manifest creation/verification (`0x08 CanvasSnapshot` + `0x06` CAS chunks, human-only,
 *   mismatch tamper detection, 80% early snapshot trigger & `CANVAS_FULL` cap enforcement, `01` §7.2).
 * - Semantic graph reads (`untrusted: true`) and compiled writes (`canvas-add`, `canvas-update`,
 *   `canvas-connect`, `canvas-group`, `canvas-layout`, `canvas-annotate`, `canvas-delete`) enforcing
 *   per-call caps, daily agent op budget, live object caps, `--base-rev` conflict detection, and
 *   idempotent `--request-id` object ID derivation (`03` §9).
 *
 * Pure TypeScript + WebCrypto (runs identically in Browser and Bun).
 */

import { VfsServeCostLimiter } from '../quota';
import { bytesToBase64, type SignFn } from '../relay-crypto';
import {
  VFS_MAX_LAMPORT_JUMP,
  VFS_MAX_SEQ_JUMP,
  VfsError,
  VfsObjKind,
} from '../vfs/constants';
import { VFS_HAVE_MAX_CONFLICT_IDS } from '../vfs/wire';
import type { VfsRoomEngine, VfsSignerLookup } from '../vfs/engine';
import { openVfsEnvelope, sealVfsEnvelope, sha256Hex, utf8Bytes } from '../vfs/envelope';
import { validateTextScalars, type FugueMaxDoc } from '../vfs/fuguemax';
import { compareOrderKeys } from '../vfs/move-tree';
import {
  computeRevocationPrefixCidDigest,
  coveringRevocationCutoff,
  isRecordAllowedByRevocationCutoff,
  judgeByRevocationCutoffs,
  type VfsRevocationCutoff,
  type VfsRevocationCutoffRecord,
} from '../vfs/keyring';
import { VFS_REVOCATION_CUTOFF_MAX_CIDS } from '../vfs/constants';
import type { VfsRoomStore } from '../vfs/store';
import {
  CANVAS_AGENT_CALL_CAP_ADDRESSED,
  CANVAS_AGENT_CALL_CAP_DEFAULT,
  CANVAS_AGENT_DAILY_OP_BUDGET,
  CANVAS_AGENT_DELETE_CAP,
  CANVAS_AGENT_POOL_DEFAULT_SLOTS,
  CANVAS_AGENTS_COMBINED_SHARE_FRACTION,
  CANVAS_HARD_OBJECTS,
  CANVAS_LAYOUT_MIN_INTERVAL_MS,
  CANVAS_LIST_DEFAULT_LIMIT,
  CANVAS_LIST_MAX_LIMIT,
  CANVAS_MAX_CONNECTOR_LABEL_CHARS,
  CANVAS_MAX_LIVE_PER_AGENT,
  CANVAS_MAX_LIVE_PER_HUMAN,
  CANVAS_MAX_PER_ROOM,
  CANVAS_MAX_TEXT_BYTES_PER_CANVAS,
  CANVAS_MAX_TITLE_CHARS,
  CANVAS_OP_LOG_EARLY_SNAP_RATIO,
  CANVAS_OP_LOG_MAX_BYTES,
  CANVAS_OP_LOG_MAX_RECORDS,
  CANVAS_PENDING_MAX_EPOCH_AHEAD,
  CANVAS_PENDING_MAX_GLOBAL,
  CANVAS_CUTOFF_PENDING_MAX_GLOBAL,
  CANVAS_CUTOFF_PENDING_MAX_PER_MEMBER,
  CANVAS_PENDING_MAX_PER_DEVICE,
  CANVAS_PENDING_TTL_MS,
  CANVAS_PENDING_UNVERIFIED_MAX_GLOBAL,
  CANVAS_PENDING_UNVERIFIED_MAX_PER_MEMBER,
  CANVAS_PER_MEMBER_SHARE_FRACTION,
  CANVAS_PROTOCOL_VERSION,
  CANVAS_RESERVED_HEADROOM_FRACTION,
  CANVAS_REVOCATION_QUARANTINE_TTL_MS,
  CANVAS_ROOM_MAX_BYTES,
  CANVAS_ROOT_PARENT_ID,
  CANVAS_SOFT_OBJECTS,
  canvasCommitKey,
  canvasCommitRoomPrefix,
  canvasHeadKey,
  canvasHeadPrefix,
  canvasIdxKey,
  canvasIdxPrefix,
  canvasIdxRoomPrefix,
  canvasOpKey,
  canvasOpPrefix,
  canvasQuarantineKey,
  canvasQuarantinePrefix,
  canvasShareKey,
  canvasShareRoomPrefix,
  isTextBearingObjectType,
  isValidCardRef,
  maxTextBytesForObjectType,
  normalizeCoord,
  normalizeSize,
} from './constants';
import {
  computeCanvasStateHash,
  foldCanvasOps,
  lowestCommonContainer,
} from './fold';
import { generateKeyBetween, isValidZKey, needsZRebalance, rebalanceSiblingKeys } from './fractional-z';
import {
  computeAutoPlacement,
  computeCanvasLayout,
  objectDimensions,
  type LayoutAlgorithm,
  type LayoutDirection,
} from './layout';
import {
  deriveCreatorBoundCanvasId,
  deriveCreatorBoundObjectId,
  openCanvasRecord,
  openCanvasSnapshotManifest,
  sealCanvasRecord,
  sealCanvasSnapshotManifest,
  splitSubOpsIntoBatches,
  verifyCreatorBoundCanvasId,
  type CanvasEnvelopeOpener,
  type CanvasEnvelopeSealer,
} from './ops';
import type {
  CanvasActorRole,
  CanvasColorPreset,
  CanvasCommitBody,
  CanvasConnectorHeads,
  CanvasConnectorRoute,
  CanvasFoldOpInput,
  CanvasFoldState,
  CanvasObjectState,
  CanvasObjectType,
  CanvasOpBody,
  CanvasOrderKey,
  CanvasRegisters,
  CanvasShapeKind,
  CanvasSharedSnapshotManifest,
  CanvasSubOp,
  CanvasTextSize,
} from './types';
import {
  buildRevertAgentGesture,
  buildRevertToFrontierGesture,
  planTextReplaceSubOps,
} from './undo';
import {
  buildSingleCanvasOpsPage,
  computeCanvasFrontierHash,
  decodeCanvasRecordEnvelope,
  isCanvasHavePacket,
  isCanvasOpsPacket,
  isCanvasRecordPacket,
  type CanvasHavePacket,
  type CanvasOpsPacket,
  type CanvasRecordPacket,
} from './wire';

const LOWER_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const textDecoder = new TextDecoder('utf-8', { fatal: true });

export class CanvasError extends Error {
  override readonly name = 'CanvasError';
  constructor(
    readonly code:
      | 'CANVAS_NOT_FOUND'
      | 'CANVAS_OBJECT_NOT_FOUND'
      | 'CANVAS_CONFLICT'
      | 'CANVAS_FULL'
      | 'CANVAS_FORBIDDEN'
      | 'CANVAS_LIMIT_EXCEEDED'
      | 'CANVAS_INVALID_REQUEST'
      | 'CANVAS_COOLDOWN'
      | 'CANVAS_EPOCH_UNINITIALIZED',
    message: string,
    readonly status: number = 400,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export type CanvasHeadSummary = {
  canvasId: string;
  title: string;
  archived: boolean;
  objects: number;
  updatedAt: number;
  updatedBy: string;
  /** Verified canvas creator memberId (`01` §5.5, R3-S1). */
  createdBy?: string;
  /** Role of the canvas creator for accurate agent/human quota accounting across restarts (R4-S4). */
  createdByRole?: CanvasActorRole;
  opCount: number;
  opBytes: number;
  rev: string;
  hasMatchedSnapshot?: boolean;
  /** Last winning LWW order key for `archived` / `title` so unopened canvases stay accurate on receive (R3-S1). */
  archivedOrder?: CanvasOrderKey;
  titleOrder?: CanvasOrderKey;
};

export type CanvasCommitSummary = {
  commitId: string;
  canvasId: string;
  deviceId: string;
  memberId: string;
  authorRole: CanvasActorRole;
  at: number;
  frontier: Record<string, number>;
  counts: { added: number; changed: number; removed: number };
  summary?: string;
  revertsCommit?: string;
};

export type CanvasSemanticReadObject = {
  id: string;
  alias: string;
  kind: CanvasObjectType;
  text?: string;
  title?: string;
  truncated?: boolean;
  frame?: string;
  x: number;
  y: number;
  w?: number;
  h?: number;
  color?: CanvasColorPreset;
  shape?: CanvasShapeKind;
  ref?: string;
  refTitle?: string;
  locked?: boolean;
  rev: string;
  createdBy: string;
  updatedBy: string;
};

export type CanvasSemanticReadResult = {
  roomId: string;
  canvasId: string;
  title: string;
  rev: string;
  untrusted: true;
  objects: CanvasSemanticReadObject[];
  edges: Array<{ id: string; from: string; to: string; label?: string; route?: CanvasConnectorRoute }>;
  frames: Array<{ id: string; title: string; count: number }>;
  summary?: {
    totalObjects: number;
    byKind: Record<string, number>;
    frames: Array<{ id: string; title: string; count: number }>;
    frequentTerms: Array<{ term: string; count: number }>;
  };
  nextCursor?: string;
};

export type CanvasWriteResult = {
  canvasId: string;
  gesture: string;
  rev: string;
  createdIds: string[];
  updatedIds: string[];
  deletedIds: string[];
  outbound: CanvasRecordPacket[];
  commit?: CanvasRecordPacket;
  dryRun?: boolean;
  warning?: string;
  skippedLockedOrRecent?: string[];
};

export type CanvasRoomCrypto = {
  hasKey: (epoch: number) => boolean;
  sealEnvelope: CanvasEnvelopeSealer;
  openEnvelope: CanvasEnvelopeOpener;
};

export type CanvasRoomEngineOptions = {
  roomId: string;
  store: VfsRoomStore;
  selfMemberId: string;
  selfDeviceId: string;
  selfSignPublicKey?: string;
  selfRole: CanvasActorRole;
  sign: SignFn;
  /** Preferred opaque envelope crypto adapter (avoids exposing raw room key bytes, `01` §6.1 / N2). */
  crypto?: CanvasRoomCrypto;
  /** Legacy/test room key provider (adapted internally into `CanvasRoomCrypto` when `crypto` is omitted). */
  getRoomKey?: (epoch: number) => Uint8Array | undefined;
  /** Supplies the active room key epoch (`0` if uninitialized). */
  getActiveEpoch: () => number;
  /** Optional revocation cutoff lookup so pre-cutoff historical records from departed devices still sync (S3). */
  getRevocationCutoff?: (deviceId: string) => VfsRevocationCutoffRecord | undefined;
  /**
   * Round 10: every held canvas cutoff of a device (one per removal turn). Each record is judged by the one with the
   * smallest epoch above its own; when omitted, `getRevocationCutoff` stands for a single one.
   */
  getRevocationCutoffs?: (deviceId: string) => VfsRevocationCutoffRecord[];
  /**
   * Optional active admitted agent-role member count from the verified room roster (PR #315 S2).
   * When provided, each agent receives `floor(agentPool / max(1, admittedAgents, activeAgents))`
   * (so a lone admitted agent can use the full per-member cap, while N agents share the 50% agent pool evenly).
   * When omitted, falls back to `max(CANVAS_AGENT_POOL_DEFAULT_SLOTS, activeAgents)` (`1/3` default cap).
   */
  getAdmittedAgentCount?: () => number | undefined;
  /** 32-byte device-local at-rest sealing key for heads/index metadata. */
  deviceSealKey: Uint8Array;
  now?: () => number;
};

/** Lightweight per-record index entry retained in RAM (zero raw base64 envelopes or decrypted bodies, B3). */
type StoredCanvasRecordMeta = {
  opKey: string;
  cid: string;
  canvasId: string;
  deviceId: string;
  seq: number;
  opId: string;
  epoch: number;
  opHash: string;
  lamport: number;
  authorRole: CanvasActorRole;
  signerMemberId: string;
  signerPublicKey?: string;
  bytes: number;
  receivedOrder: number;
  /** Persisted staging timestamp (`ms`) for `cvq:` quarantine rows so restarts honor the original idle TTL (PR #315 Nit 2). */
  stagedAt?: number;
};

type PendingCanvasRecord = {
  packet: CanvasRecordPacket;
  signerLookup: VfsSignerLookup;
  /** Resolved memberId for per-member pending cap (`01` §10, R2-S4). */
  memberId: string;
  /** Original arrival timestamp — NEVER refreshed on retry so the 5-minute TTL always fires (R2-S4). */
  receivedAt: number;
  /** `cutoff` (round 10): a removed device's verified record waiting for the cutoff of its removal. */
  reason: 'missing-key' | 'lamport-gap' | 'cutoff';
  /** Minimum local Lamport required before a `lamport-gap` entry can be admitted without re-verifying (R2-S4). */
  requiredLamport?: number;
};

/** Compact in-memory index entry for a disk-backed unfolded revocation-quarantine record (`cvq:`, R5-S1). */
type StagedRevocationEntry = {
  cid: string;
  qKey: string;
  canvasId: string;
  deviceId: string;
  seq: number;
  opId: string;
  epoch: number;
  opHash: string;
  lamport: number;
  authorRole: CanvasActorRole;
  signerMemberId: string;
  signerPublicKey?: string;
  bytes: number;
  receivedAt: number;
};

/** Self-describing local `cvop:` wrapper magic (`"MRC1"` / `"MRC2"`) enabling zero-data-loss crash recovery of missing `cvidx:` rows (R2-S3, R3-N4). */
const LOCAL_OP_MAGIC_0 = 0x4d; // 'M'
const LOCAL_OP_MAGIC_1 = 0x52; // 'R'
const LOCAL_OP_MAGIC_2 = 0x43; // 'C'
const LOCAL_OP_MAGIC_3_V1 = 0x31; // '1'
const LOCAL_OP_MAGIC_3_V2 = 0x32; // '2'

function serializeIdxMeta(meta: StoredCanvasRecordMeta): Uint8Array {
  // Compact keys drop redundant `opKey` (derivable from roomId/deviceId/seq/opHash) to trim storage overhead (R3-N4).
  return utf8Bytes(JSON.stringify({
    c: meta.canvasId,
    d: meta.deviceId,
    s: meta.seq,
    o: meta.opId,
    e: meta.epoch,
    h: meta.opHash,
    i: meta.cid,
    l: meta.lamport,
    r: meta.authorRole === 'agent' ? 1 : 0,
    m: meta.signerMemberId,
    ...(meta.signerPublicKey ? { k: meta.signerPublicKey } : {}),
    b: meta.bytes,
    q: meta.receivedOrder,
    ...(typeof meta.stagedAt === 'number' && meta.stagedAt > 0 ? { t: meta.stagedAt } : {}),
  }));
}

function parseIdxMeta(raw: unknown, roomId: string): Partial<StoredCanvasRecordMeta> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  // Compact v2 shape
  if (typeof o.c === 'string' && typeof o.d === 'string' && typeof o.s === 'number' && typeof o.h === 'string') {
    const opKey = canvasOpKey(roomId, o.d, o.s, o.h);
    return {
      opKey,
      canvasId: o.c,
      deviceId: o.d,
      seq: o.s,
      opId: typeof o.o === 'string' ? o.o : '',
      epoch: typeof o.e === 'number' ? o.e : 0,
      opHash: o.h,
      cid: typeof o.i === 'string' ? o.i : '',
      lamport: typeof o.l === 'number' ? o.l : 0,
      authorRole: o.r === 1 ? 'agent' : 'human',
      signerMemberId: typeof o.m === 'string' ? o.m : '',
      ...(typeof o.k === 'string' ? { signerPublicKey: o.k } : {}),
      bytes: typeof o.b === 'number' ? o.b : 0,
      receivedOrder: typeof o.q === 'number' ? o.q : 0,
      ...(typeof o.t === 'number' && o.t > 0 ? { stagedAt: o.t } : {}),
    };
  }
  // Legacy v1 shape
  return o as Partial<StoredCanvasRecordMeta>;
}

function packLocalCanvasOp(
  canvasId: string,
  idxSealedBytes: Uint8Array,
  rawEnvBytes: Uint8Array,
): Uint8Array<ArrayBuffer> {
  // MRC2 layout: "MRC2" (4) + canvasId ASCII (36) + uint32(idxSealedLen) (4) + idxSealedBytes + rawEnvBytes (R3-N4).
  const cidBytes = utf8Bytes(canvasId);
  const total = 8 + cidBytes.byteLength + idxSealedBytes.byteLength + rawEnvBytes.byteLength;
  const out = new Uint8Array(new ArrayBuffer(total));
  out[0] = LOCAL_OP_MAGIC_0;
  out[1] = LOCAL_OP_MAGIC_1;
  out[2] = LOCAL_OP_MAGIC_2;
  out[3] = LOCAL_OP_MAGIC_3_V2;
  out.set(cidBytes, 4);
  const view = new DataView(out.buffer);
  view.setUint32(4 + cidBytes.byteLength, idxSealedBytes.byteLength, false);
  const metaStart = 8 + cidBytes.byteLength;
  out.set(idxSealedBytes, metaStart);
  out.set(rawEnvBytes, metaStart + idxSealedBytes.byteLength);
  return out;
}

function unpackLocalCanvasOp(
  stored: Uint8Array,
  opKeyContext?: { roomId: string; deviceId: string; seq: number; opHash8: string },
): {
  idxKvKey?: string;
  idxSealedBytes?: Uint8Array;
  rawEnvBytes: Uint8Array;
} {
  if (
    stored.byteLength >= 44
    && stored[0] === LOCAL_OP_MAGIC_0
    && stored[1] === LOCAL_OP_MAGIC_1
    && stored[2] === LOCAL_OP_MAGIC_2
    && stored[3] === LOCAL_OP_MAGIC_3_V2
  ) {
    const view = new DataView(stored.buffer, stored.byteOffset, stored.byteLength);
    const metaLen = view.getUint32(40, false);
    const envStart = 44 + metaLen;
    if (envStart <= stored.byteLength) {
      let idxKvKey: string | undefined;
      if (opKeyContext) {
        const cid = textDecoder.decode(stored.subarray(4, 40));
        if (LOWER_UUID.test(cid)) {
          idxKvKey = canvasIdxKey(opKeyContext.roomId, cid, opKeyContext.deviceId, opKeyContext.seq, opKeyContext.opHash8);
        }
      }
      return {
        ...(idxKvKey ? { idxKvKey } : {}),
        idxSealedBytes: stored.subarray(44, envStart),
        rawEnvBytes: stored.subarray(envStart),
      };
    }
  }
  if (
    stored.byteLength >= 10
    && stored[0] === LOCAL_OP_MAGIC_0
    && stored[1] === LOCAL_OP_MAGIC_1
    && stored[2] === LOCAL_OP_MAGIC_2
    && stored[3] === LOCAL_OP_MAGIC_3_V1
  ) {
    const view = new DataView(stored.buffer, stored.byteOffset, stored.byteLength);
    const keyLen = view.getUint16(4, false);
    const metaLen = view.getUint32(6, false);
    const envStart = 10 + keyLen + metaLen;
    if (envStart <= stored.byteLength) {
      return {
        idxKvKey: textDecoder.decode(stored.subarray(10, 10 + keyLen)),
        idxSealedBytes: stored.subarray(10 + keyLen, envStart),
        rawEnvBytes: stored.subarray(envStart),
      };
    }
  }
  return { rawEnvBytes: stored };
}

type HydratedCanvasCache = {
  ops: CanvasFoldOpInput[];
  commits: CanvasCommitSummary[];
  state: CanvasFoldState;
  textDocs: Map<string, FugueMaxDoc>;
  opBytes: number;
  matchedSnapshotFrontier?: Record<string, number>;
  snapshotTamperWarning?: string;
};

function adaptRawRoomKeyCrypto(
  roomId: string,
  getRoomKey: (epoch: number) => Uint8Array | undefined,
): CanvasRoomCrypto {
  return {
    hasKey: (epoch) => getRoomKey(epoch) !== undefined,
    sealEnvelope: async (params) => {
      const rk = getRoomKey(params.epoch);
      if (!rk) throw new VfsError('VFS_EPOCH_UNKNOWN', `Room key for epoch ${params.epoch} is unavailable.`);
      return sealVfsEnvelope({
        roomId,
        epoch: params.epoch,
        objKind: params.objKind,
        key: rk,
        plaintext: params.plaintext,
        bindingKey: params.bindingKey,
      });
    },
    openEnvelope: async (params) => {
      const rk = getRoomKey(params.epoch);
      if (!rk) throw new VfsError('VFS_EPOCH_UNKNOWN', `Room key for epoch ${params.epoch} is unavailable.`);
      const opened = await openVfsEnvelope({
        bytes: params.bytes,
        roomId,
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
    },
  };
}

function kvEntryBytes(key: string, value: Uint8Array): number {
  return utf8Bytes(key).byteLength + value.byteLength;
}

function safeZAfterSiblings(
  siblings: readonly string[],
  objects: ReadonlyMap<string, CanvasObjectState>,
): string {
  for (let i = siblings.length - 1; i >= 0; i--) {
    const z = objects.get(siblings[i]!)?.zKey;
    if (isValidZKey(z)) {
      try {
        return generateKeyBetween(z, null);
      } catch {
        break;
      }
    }
  }
  return generateKeyBetween(null, null);
}

function safeZBeforeSiblings(
  siblings: readonly string[],
  objects: ReadonlyMap<string, CanvasObjectState>,
): string {
  for (let i = 0; i < siblings.length; i++) {
    const z = objects.get(siblings[i]!)?.zKey;
    if (isValidZKey(z)) {
      try {
        return generateKeyBetween(null, z);
      } catch {
        break;
      }
    }
  }
  return generateKeyBetween(null, null);
}

/** Helper constructing `CanvasRoomEngineOptions` directly from a live `VfsRoomEngine` without exposing raw room keys (N2, R3-B1). */
export async function createCanvasEngineFromVfs(options: {
  vfsEngine: VfsRoomEngine;
  store: VfsRoomStore;
  sign: SignFn;
  deviceSealKey: Uint8Array;
  getAdmittedAgentCount?: () => number | undefined;
  now?: () => number;
}): Promise<CanvasRoomEngine> {
  const engine = await CanvasRoomEngine.open({
    roomId: options.vfsEngine.roomId,
    store: options.store,
    selfMemberId: options.vfsEngine.selfMemberId,
    selfDeviceId: options.vfsEngine.selfDeviceId,
    selfSignPublicKey: options.vfsEngine.selfSignPublicKey,
    selfRole: options.vfsEngine.selfRole,
    sign: options.sign,
    crypto: {
      hasKey: (epoch) => options.vfsEngine.hasRoomKey(epoch),
      sealEnvelope: (params) => options.vfsEngine.sealCanvasEnvelope(params),
      openEnvelope: (params) => options.vfsEngine.openCanvasEnvelope(params),
    },
    getActiveEpoch: () => options.vfsEngine.activeEpoch,
    getRevocationCutoff: (deviceId) => options.vfsEngine.getCanvasRevocationCutoff(deviceId),
    getRevocationCutoffs: (deviceId) => options.vfsEngine.getCanvasRevocationCutoffs(deviceId),
    ...(options.getAdmittedAgentCount ? { getAdmittedAgentCount: options.getAdmittedAgentCount } : {}),
    deviceSealKey: options.deviceSealKey,
    now: options.now,
  });
  options.vfsEngine.registerCanvasRevocationHooks({
    computeCutoffs: (revokedDeviceIds) => engine.computeRevocationCutoffs(revokedDeviceIds),
    reconcileCutoffs: (deviceIds) => engine.reconcileRevocationCutoffs(deviceIds),
  });
  // Round 10: at open, each held record by the cutoff that covers its epoch (a device listed again keeps what it wrote since).
  const existingCutoffIds = Object.keys(options.vfsEngine.getAllCanvasRevocationCutoffs());
  if (existingCutoffIds.length > 0) {
    await engine.reconcileRevocationCutoffs(existingCutoffIds);
  }
  return engine;
}

export class CanvasRoomEngine {
  readonly roomId: string;
  readonly selfMemberId: string;
  readonly selfDeviceId: string;
  private readonly selfSignPublicKey?: string;
  readonly selfRole: CanvasActorRole;

  private readonly store: VfsRoomStore;
  private readonly sign: SignFn;
  private readonly roomCrypto: CanvasRoomCrypto;
  private readonly getActiveEpoch: () => number;
  private readonly getRevocationCutoff?: (deviceId: string) => VfsRevocationCutoffRecord | undefined;
  private readonly getRevocationCutoffs?: (deviceId: string) => VfsRevocationCutoffRecord[];
  private readonly getAdmittedAgentCount?: () => number | undefined;
  private readonly deviceSealKey: Uint8Array;
  private readonly now: () => number;
  /** Room-wide canvas KV share ceiling (`01` §10: <= 16 MiB AND <= 50% of room hot-KV so docs never starve, B3). */
  private readonly canvasRoomMaxBytes: number;
  /** Per-member canvas KV ceiling so one member cannot starve honest peers (R2-S7, R3-S2). */
  private readonly canvasPerMemberMaxBytes: number;
  /** Combined canvas KV ceiling across ALL agent-role members so colluding agents cannot crowd out humans (R4-S4). */
  private readonly canvasAgentsCombinedMaxBytes: number;
  /** Room canvas KV headroom reserved exclusively for members at or below their fair share (R3-S2). */
  private readonly canvasReservedHeadroomBytes: number;
  /** Per-peer serve cost limiter for inbound `canvas-have` requests (S5). */
  private readonly serveLimiter: VfsServeCostLimiter;

  /** Separate per-device `cvseq` sequence (`01` §6.2). */
  private selfCvSeq = 0;
  private lamport = 0;
  private receiptCounter = 0;
  private writeQueue: Promise<void> = Promise.resolve();

  /** Tracked canvas KV storage usage across `canvas:`, `cvop:`, `cvidx:`, `cvq:`, `cvcommit:`, `cvshare:` (B3, R2-S7, R4-S4, R5-S3). */
  private canvasKeySizes = new Map<string, number>();
  private canvasKeyOwner = new Map<string, string>();
  private canvasKeyRole = new Map<string, CanvasActorRole>();
  private canvasKvBytesByMember = new Map<string, number>();
  private canvasKvBytesByAgent = new Map<string, number>();
  private canvasAgentKvBytes = 0;
  private canvasKvBytes = 0;

  /** Lightweight room canvas record metadata index (cid -> meta; envelopes stay in KV store, B3). */
  private recordMetaByCid = new Map<string, StoredCanvasRecordMeta>();
  /** Per-device seq -> set of CIDs (preserves equivocation!). */
  private seqToCids = new Map<string, Map<number, Set<string>>>();
  /** Bounded pending buffer for VERIFIED `lamport-gap` records (`01` §10, S6, R2-S4, R3-N5). */
  private pendingRecords = new Map<string, PendingCanvasRecord>();
  /** Separate bounded pending buffer for UNVERIFIED `missing-key` records so forged packets cannot evict verified entries (R3-N5, R4-N1). */
  private unverifiedPendingRecords = new Map<string, PendingCanvasRecord>();
  /** `deviceId:cutoffEpoch` whose digest-form revocation cutoff prefix (`1..cutoff.seq`) has been verified (R3-B1, round 10). */
  private verifiedRevocationPrefixes = new Set<string>();
  /** Compact in-memory `seq -> metadata` index for disk-backed unfolded `cvq:` quarantine records (envelopes live in KV, R5-S1). */
  private stagedRevocationPrefixes = new Map<string, Map<number, StagedRevocationEntry>>();
  private stagedRevocationPrefixMeta = new Map<string, { lastProgressAt: number }>();
  /** Lightweight heads for all known canvases (hydrated lazily on view). */
  private heads = new Map<string, CanvasHeadSummary>();
  /** Lazily hydrated canvas fold caches. */
  private hydrated = new Map<string, HydratedCanvasCache>();
  /** Last automatic placement per canvas for smooth non-overlapping chaining. */
  private lastPlacement = new Map<string, { parentId: string; x: number; y: number; w: number; h: number }>();
  /** Per-frame layout cooldown timestamps (`03` §9.3: 10 s). */
  private lastLayoutAt = new Map<string, number>();
  /** Per-agent daily op budget tracker (`canvasId:YYYY-MM-DD` -> count). */
  private dailyAgentOps = new Map<string, number>();
  /** Shared snapshot verification tracking (`canvasId` -> matched frontierHash per deviceId). */
  private snapshotMatches = new Map<string, Map<string, Set<string>>>();
  /** Tamper/equivocation warnings detected on snapshots or records. */
  readonly tamperWarnings: string[] = [];

  private constructor(opts: CanvasRoomEngineOptions) {
    this.roomId = opts.roomId;
    this.store = opts.store;
    this.selfMemberId = opts.selfMemberId;
    this.selfDeviceId = opts.selfDeviceId;
    this.selfSignPublicKey = opts.selfSignPublicKey;
    this.selfRole = opts.selfRole;
    this.sign = opts.sign;
    if (opts.crypto) {
      this.roomCrypto = opts.crypto;
    } else if (opts.getRoomKey) {
      this.roomCrypto = adaptRawRoomKeyCrypto(opts.roomId, opts.getRoomKey);
    } else {
      throw new CanvasError('CANVAS_INVALID_REQUEST', 'CanvasRoomEngine requires crypto or getRoomKey.');
    }
    this.getActiveEpoch = opts.getActiveEpoch;
    this.getRevocationCutoff = opts.getRevocationCutoff;
    this.getRevocationCutoffs = opts.getRevocationCutoffs;
    this.getAdmittedAgentCount = opts.getAdmittedAgentCount;
    this.deviceSealKey = opts.deviceSealKey;
    this.now = opts.now ?? (() => Date.now());
    this.canvasRoomMaxBytes = Math.min(
      CANVAS_ROOM_MAX_BYTES,
      Math.floor(this.store.quotas.hotKvMaxBytes * 0.5),
    );
    this.canvasPerMemberMaxBytes = Math.max(
      64 * 1024,
      Math.floor(this.canvasRoomMaxBytes * CANVAS_PER_MEMBER_SHARE_FRACTION),
    );
    this.canvasAgentsCombinedMaxBytes = Math.max(
      64 * 1024,
      Math.floor(this.canvasRoomMaxBytes * CANVAS_AGENTS_COMBINED_SHARE_FRACTION),
    );
    this.canvasReservedHeadroomBytes = Math.floor(
      this.canvasRoomMaxBytes * CANVAS_RESERVED_HEADROOM_FRACTION,
    );
    this.serveLimiter = new VfsServeCostLimiter(() => this.now(), 240, 200);
  }

  /**
   * Computes effective per-agent slot divisor from ACTIVE agents bounded gently by admitted agents
   * so idle admitted agents never starve active writers while active agents remain isolated (launch item #5a).
   */
  private computeEffectiveAgentSlots(activeAgents: number): number {
    const active = Math.max(1, activeAgents);
    const rawAdmitted = this.getAdmittedAgentCount?.();
    const admittedAgents = typeof rawAdmitted === 'number' && Number.isFinite(rawAdmitted) && rawAdmitted >= 1
      ? Math.floor(rawAdmitted)
      : undefined;
    if (admittedAgents === undefined) {
      return Math.max(CANVAS_AGENT_POOL_DEFAULT_SLOTS, active);
    }
    if (admittedAgents <= 1) {
      return active;
    }
    return Math.max(active, Math.min(admittedAgents, active + 2));
  }

  /** Effective single-agent ceiling inside the 50% combined agent pool (PR #315 S2, launch item #5a). */
  private get canvasPerAgentMaxBytes(): number {
    let activeAgents = 0;
    for (const bytes of this.canvasKvBytesByAgent.values()) {
      if (bytes > 0) activeAgents++;
    }
    const slots = this.computeEffectiveAgentSlots(activeAgents);
    return Math.min(
      this.canvasPerMemberMaxBytes,
      Math.floor(this.canvasAgentsCombinedMaxBytes / slots),
    );
  }

  /**
   * Compact quota-state fingerprint covering all inputs to `assertCanvasRoomQuota`
   * (active agents, admitted roster agent count, total room canvas bytes, total agent canvas bytes)
   * so bridges can pause `canvas-have` retries after full-page `CANVAS_FULL` rejection until quota headroom changes (S4).
   */
  getQuotaStateKey(): string {
    let activeAgents = 0;
    for (const bytes of this.canvasKvBytesByAgent.values()) {
      if (bytes > 0) activeAgents++;
    }
    const rawAdmitted = this.getAdmittedAgentCount?.();
    const admittedKey = typeof rawAdmitted === 'number' && Number.isFinite(rawAdmitted) && rawAdmitted >= 1
      ? Math.floor(rawAdmitted)
      : 'default';
    return `${activeAgents}:${admittedKey}:${this.canvasKvBytes}:${this.canvasAgentKvBytes}`;
  }

  static async open(opts: CanvasRoomEngineOptions): Promise<CanvasRoomEngine> {
    const engine = new CanvasRoomEngine(opts);
    await engine.loadMetadataAndHeads();
    return engine;
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(work, work);
    this.writeQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  /** Streams a prefix page-by-page without retaining all KV values in memory at once (R2-S3, N7). */
  private async forEachPrefixPage(
    prefix: string,
    pageSize: number,
    visit: (rows: ReadonlyArray<{ key: string; value: Uint8Array }>) => Promise<void> | void,
  ): Promise<void> {
    let afterKey: string | undefined;
    while (true) {
      const batch = await this.store.kvScanPrefix(prefix, { limit: pageSize, ...(afterKey ? { afterKey } : {}) });
      if (batch.length === 0) break;
      await visit(batch);
      if (batch.length < pageSize) break;
      afterKey = batch[batch.length - 1]!.key;
    }
  }

  private recordCanvasKeyUsage(key: string, size: number, ownerMemberId?: string, ownerRole?: CanvasActorRole): void {
    const prevSize = this.canvasKeySizes.get(key) ?? 0;
    const prevOwner = this.canvasKeyOwner.get(key);
    const prevRole = this.canvasKeyRole.get(key);
    this.canvasKeySizes.set(key, size);
    this.canvasKvBytes = Math.max(0, this.canvasKvBytes - prevSize + size);
    const nextOwner = ownerMemberId ?? prevOwner;
    const nextRole = ownerRole ?? prevRole;
    if (prevRole === 'agent') {
      this.canvasAgentKvBytes = Math.max(0, this.canvasAgentKvBytes - prevSize);
      if (prevOwner) {
        const nextPrevAgent = Math.max(0, (this.canvasKvBytesByAgent.get(prevOwner) ?? 0) - prevSize);
        if (nextPrevAgent === 0) this.canvasKvBytesByAgent.delete(prevOwner);
        else this.canvasKvBytesByAgent.set(prevOwner, nextPrevAgent);
      }
    }
    if (nextRole) {
      this.canvasKeyRole.set(key, nextRole);
      if (nextRole === 'agent') {
        this.canvasAgentKvBytes += size;
        if (nextOwner) {
          this.canvasKvBytesByAgent.set(nextOwner, (this.canvasKvBytesByAgent.get(nextOwner) ?? 0) + size);
        }
      }
    }
    if (prevOwner && prevOwner !== nextOwner) {
      this.canvasKvBytesByMember.set(prevOwner, Math.max(0, (this.canvasKvBytesByMember.get(prevOwner) ?? 0) - prevSize));
    }
    if (nextOwner) {
      this.canvasKeyOwner.set(key, nextOwner);
      const prevForNext = prevOwner === nextOwner ? prevSize : 0;
      this.canvasKvBytesByMember.set(
        nextOwner,
        Math.max(0, (this.canvasKvBytesByMember.get(nextOwner) ?? 0) - prevForNext + size),
      );
    }
  }

  private untrackCanvasKeyUsage(key: string): void {
    const prevSize = this.canvasKeySizes.get(key);
    if (prevSize === undefined) return;
    const prevOwner = this.canvasKeyOwner.get(key);
    const prevRole = this.canvasKeyRole.get(key);
    this.canvasKeySizes.delete(key);
    this.canvasKeyOwner.delete(key);
    this.canvasKeyRole.delete(key);
    this.canvasKvBytes = Math.max(0, this.canvasKvBytes - prevSize);
    if (prevRole === 'agent') {
      this.canvasAgentKvBytes = Math.max(0, this.canvasAgentKvBytes - prevSize);
      if (prevOwner) {
        const nextAgent = Math.max(0, (this.canvasKvBytesByAgent.get(prevOwner) ?? 0) - prevSize);
        if (nextAgent === 0) this.canvasKvBytesByAgent.delete(prevOwner);
        else this.canvasKvBytesByAgent.set(prevOwner, nextAgent);
      }
    }
    if (prevOwner) {
      const next = Math.max(0, (this.canvasKvBytesByMember.get(prevOwner) ?? 0) - prevSize);
      if (next === 0) this.canvasKvBytesByMember.delete(prevOwner);
      else this.canvasKvBytesByMember.set(prevOwner, next);
    }
  }

  private assertCanvasRoomQuota(
    entries: ReadonlyArray<{ key: string; value: Uint8Array; ownerMemberId?: string; ownerRole?: CanvasActorRole }>,
    replacesKeys?: readonly string[],
  ): void {
    let roomDelta = 0;
    let agentDelta = 0;
    const memberDeltas = new Map<string, number>();
    const agentMemberDeltas = new Map<string, number>();
    const projectedSizes = new Map<string, { size: number; owner?: string; role?: CanvasActorRole }>();
    if (replacesKeys) {
      for (const rk of replacesKeys) {
        const prevSize = this.canvasKeySizes.get(rk);
        if (prevSize === undefined) continue;
        const prevOwner = this.canvasKeyOwner.get(rk);
        const prevRole = this.canvasKeyRole.get(rk);
        roomDelta -= prevSize;
        if (prevRole === 'agent') {
          agentDelta -= prevSize;
          if (prevOwner) agentMemberDeltas.set(prevOwner, (agentMemberDeltas.get(prevOwner) ?? 0) - prevSize);
        }
        if (prevOwner) memberDeltas.set(prevOwner, (memberDeltas.get(prevOwner) ?? 0) - prevSize);
        projectedSizes.set(rk, { size: 0, owner: prevOwner, role: prevRole });
      }
    }
    for (const { key, value, ownerMemberId, ownerRole } of entries) {
      const prevProj = projectedSizes.get(key);
      const prevSize = prevProj ? prevProj.size : (this.canvasKeySizes.get(key) ?? 0);
      const prevOwner = prevProj ? prevProj.owner : this.canvasKeyOwner.get(key);
      const prevRole = prevProj ? prevProj.role : this.canvasKeyRole.get(key);
      const nextSize = kvEntryBytes(key, value);
      const nextOwner = ownerMemberId ?? prevOwner;
      const nextRole = ownerRole ?? prevRole;
      roomDelta += nextSize - prevSize;
      if (prevRole === 'agent') {
        agentDelta -= prevSize;
        if (prevOwner) agentMemberDeltas.set(prevOwner, (agentMemberDeltas.get(prevOwner) ?? 0) - prevSize);
      }
      if (nextRole === 'agent') {
        agentDelta += nextSize;
        if (nextOwner) agentMemberDeltas.set(nextOwner, (agentMemberDeltas.get(nextOwner) ?? 0) + nextSize);
      }
      if (prevOwner && prevOwner !== nextOwner) {
        memberDeltas.set(prevOwner, (memberDeltas.get(prevOwner) ?? 0) - prevSize);
      }
      if (nextOwner) {
        const prevForNext = prevOwner === nextOwner ? prevSize : 0;
        memberDeltas.set(nextOwner, (memberDeltas.get(nextOwner) ?? 0) + (nextSize - prevForNext));
      }
      projectedSizes.set(key, { size: nextSize, owner: nextOwner, role: nextRole });
    }
    const projectedRoomTotal = this.canvasKvBytes + roomDelta;
    if (roomDelta > 0 && projectedRoomTotal > this.canvasRoomMaxBytes) {
      throw new CanvasError(
        'CANVAS_FULL',
        "This room's canvases are full on this device.",
        507,
        { canvasKvBytes: this.canvasKvBytes, delta: roomDelta, canvasRoomMaxBytes: this.canvasRoomMaxBytes },
      );
    }
    // R4-S4 + R5-S3 + PR #315 S2 + PR #321 B1: Cap ALL agent-role members combined at 50% of the room's canvas byte
    // share (protecting humans), divide the 50% agent pool across ACTIVE agents bounded gently by admitted agents
    // (`max(active, min(admitted, active + 2))`, or `max(3, active)` when omitted), AND enforce a guaranteed floor
    // `floor(agentPool / (2 * admitted))` reserved for all remaining active & idle admitted agents when `admitted >= 2`
    // so late-starting agents are never locked out with 0 notes (note: under storage pressure total per-agent caps
    // still exceed 100%, so exact bytes kept can vary slightly with delivery order).
    const projectedAgentTotal = this.canvasAgentKvBytes + agentDelta;
    if (agentDelta > 0 && projectedAgentTotal > this.canvasAgentsCombinedMaxBytes) {
      throw new CanvasError(
        'CANVAS_FULL',
        'Combined agent canvas storage share exceeded on this device.',
        507,
        {
          canvasAgentKvBytes: this.canvasAgentKvBytes,
          agentDelta,
          canvasAgentsCombinedMaxBytes: this.canvasAgentsCombinedMaxBytes,
        },
      );
    }
    if (agentMemberDeltas.size > 0) {
      let activeAgents = 0;
      const seenAgents = new Set<string>();
      for (const [aid, bytes] of this.canvasKvBytesByAgent) {
        if (bytes > 0) {
          activeAgents++;
          seenAgents.add(aid);
        }
      }
      for (const [aid, d] of agentMemberDeltas) {
        if (d > 0 && !seenAgents.has(aid)) activeAgents++;
      }
      const agentSlotDivisor = this.computeEffectiveAgentSlots(activeAgents);
      const effectivePerAgentMaxBytes = Math.min(
        this.canvasPerMemberMaxBytes,
        Math.floor(this.canvasAgentsCombinedMaxBytes / agentSlotDivisor),
      );
      const rawAdmitted = this.getAdmittedAgentCount?.();
      const admittedAgents = typeof rawAdmitted === 'number' && Number.isFinite(rawAdmitted) && rawAdmitted >= 1
        ? Math.floor(rawAdmitted)
        : undefined;
      for (const [agentId, aDelta] of agentMemberDeltas) {
        if (aDelta <= 0) continue;
        const curAgent = this.canvasKvBytesByAgent.get(agentId) ?? 0;
        const projectedAgent = curAgent + aDelta;
        if (projectedAgent > effectivePerAgentMaxBytes) {
          throw new CanvasError(
            'CANVAS_FULL',
            'Agent canvas storage share exceeded on this device.',
            507,
            {
              memberId: agentId,
              agentCanvasKvBytes: curAgent,
              delta: aDelta,
              canvasPerAgentMaxBytes: effectivePerAgentMaxBytes,
              agentSlotDivisor,
            },
          );
        }
        if (admittedAgents !== undefined && admittedAgents >= 2) {
          const floor = Math.floor(this.canvasAgentsCombinedMaxBytes / (2 * admittedAgents));
          if (projectedAgent > floor) {
            let reserve = 0;
            let holders = 0;
            for (const [aid, b] of this.canvasKvBytesByAgent) {
              if (aid === agentId || b <= 0) continue;
              holders++;
              reserve += Math.max(0, floor - b);
            }
            reserve += Math.max(0, admittedAgents - 1 - holders) * floor;
            if (projectedAgentTotal + reserve > this.canvasAgentsCombinedMaxBytes) {
              throw new CanvasError(
                'CANVAS_FULL',
                'Agent canvas pool floor is reserved for other admitted agents.',
                507,
                {
                  memberId: agentId,
                  agentCanvasKvBytes: curAgent,
                  delta: aDelta,
                  floor,
                  reserve,
                  projectedAgentTotal,
                  canvasAgentsCombinedMaxBytes: this.canvasAgentsCombinedMaxBytes,
                },
              );
            }
          }
        }
      }
    }
    // R3-S2 / R4-S4: Per-member 40% cap + dynamic fair share above 75% soft ceiling (`share / max(6, activeMembers * 2)`)
    // so even 3 colluding members leave guaranteed headroom for a 4th honest member.
    let activeMembers = 0;
    for (const bytes of this.canvasKvBytesByMember.values()) {
      if (bytes > 0) activeMembers++;
    }
    const fairShareBytes = Math.floor(this.canvasRoomMaxBytes / Math.max(6, activeMembers * 2));
    const softRoomCeiling = this.canvasRoomMaxBytes - this.canvasReservedHeadroomBytes;
    for (const [memberId, mDelta] of memberDeltas) {
      if (mDelta <= 0) continue;
      const cur = this.canvasKvBytesByMember.get(memberId) ?? 0;
      const projectedMember = cur + mDelta;
      if (projectedMember > this.canvasPerMemberMaxBytes) {
        throw new CanvasError(
          'CANVAS_FULL',
          'Member canvas storage share exceeded on this device.',
          507,
          { memberId, memberCanvasKvBytes: cur, delta: mDelta, canvasPerMemberMaxBytes: this.canvasPerMemberMaxBytes },
        );
      }
      if (projectedMember > fairShareBytes && projectedRoomTotal > softRoomCeiling) {
        throw new CanvasError(
          'CANVAS_FULL',
          'Room canvas headroom is reserved for members below their fair storage share.',
          507,
          { memberId, memberCanvasKvBytes: cur, fairShareBytes, projectedRoomTotal, softRoomCeiling },
        );
      }
    }
  }

  private async putCanvasKvBatch(
    entries: ReadonlyArray<{ key: string; value: Uint8Array; ownerMemberId?: string; ownerRole?: CanvasActorRole }>,
    replacesKeys?: readonly string[],
  ): Promise<void> {
    this.assertCanvasRoomQuota(entries, replacesKeys);
    for (const { key, value, ownerMemberId, ownerRole } of entries) {
      await this.store.kvPut(key, value);
      this.recordCanvasKeyUsage(key, kvEntryBytes(key, value), ownerMemberId, ownerRole);
    }
  }

  /**
   * Loads lightweight O(canvases) heads + per-device cvseq/record index + per-member byte accounting
   * without hydrating canvas folds (`01` §6.5, S2, B3, R2-S3, R2-S7, N7).
   * Streams pages in parallel batches and repairs any orphan `cvop:` records whose `cvidx:` write crashed.
   */
  private async loadMetadataAndHeads(): Promise<void> {
    const indexedOpKeys = new Set<string>();
    const opKeyOwner = new Map<string, string>();
    const opKeyRole = new Map<string, CanvasActorRole>();

    const registerLoadedMeta = (meta: Partial<StoredCanvasRecordMeta>, fallbackCanvasId?: string, fallbackOpHash?: string) => {
      const canvasId = meta.canvasId ?? fallbackCanvasId;
      if (
        !meta.opKey
        || !meta.cid
        || !canvasId
        || !meta.deviceId
        || typeof meta.seq !== 'number'
        || !meta.opId
        || typeof meta.epoch !== 'number'
      ) {
        return undefined;
      }
      const receivedOrder = typeof meta.receivedOrder === 'number' && meta.receivedOrder > 0
        ? meta.receivedOrder
        : ++this.receiptCounter;
      if (receivedOrder > this.receiptCounter) this.receiptCounter = receivedOrder;
      const lamport = typeof meta.lamport === 'number' && meta.lamport > 0 ? meta.lamport : 0;
      if (lamport > this.lamport) this.lamport = lamport;
      if (meta.deviceId === this.selfDeviceId && meta.seq > this.selfCvSeq) {
        this.selfCvSeq = meta.seq;
      }
      const normalized: StoredCanvasRecordMeta = {
        opKey: meta.opKey,
        cid: meta.cid,
        canvasId,
        deviceId: meta.deviceId,
        seq: meta.seq,
        opId: meta.opId,
        epoch: meta.epoch,
        opHash: meta.opHash ?? fallbackOpHash ?? meta.cid,
        lamport,
        authorRole: meta.authorRole ?? 'human',
        signerMemberId: meta.signerMemberId ?? '',
        ...(meta.signerPublicKey ? { signerPublicKey: meta.signerPublicKey } : {}),
        bytes: typeof meta.bytes === 'number' ? meta.bytes : 0,
        receivedOrder,
      };
      this.recordMetaByCid.set(normalized.cid, normalized);
      this.trackSeqCid(normalized.deviceId, normalized.seq, normalized.cid);
      indexedOpKeys.add(normalized.opKey);
      if (normalized.signerMemberId) opKeyOwner.set(normalized.opKey, normalized.signerMemberId);
      opKeyRole.set(normalized.opKey, normalized.authorRole);
      return normalized;
    };

    // 1. Load heads (`canvas:<canvasId>:head`) with full pagination and attribute bytes to canvas creator (R3-S1, R4-S4).
    await this.forEachPrefixPage(canvasHeadPrefix(this.roomId), 256, async rows => {
      await Promise.all(rows.map(async row => {
        if (!row.key.endsWith(':head')) {
          this.recordCanvasKeyUsage(row.key, kvEntryBytes(row.key, row.value));
          return;
        }
        try {
          const opened = await openVfsEnvelope({
            bytes: row.value,
            roomId: this.roomId,
            key: this.deviceSealKey,
            bindingKey: row.key,
            expectedObjKind: VfsObjKind.DeviceLocal,
            expectedEpoch: 0,
          });
          const parsed = JSON.parse(textDecoder.decode(opened.plaintext)) as CanvasHeadSummary;
          if (parsed && typeof parsed.canvasId === 'string') {
            this.heads.set(parsed.canvasId, parsed);
            this.recordCanvasKeyUsage(
              row.key,
              kvEntryBytes(row.key, row.value),
              parsed.createdBy || parsed.updatedBy || undefined,
              parsed.createdByRole,
            );
            return;
          }
        } catch {
          // Ignore corrupt local head cache; will rebuild from cvop log on demand.
        }
        this.recordCanvasKeyUsage(row.key, kvEntryBytes(row.key, row.value));
      }));
    });

    // 2. Rebuild `seqToCids`, `recordMetaByCid`, `lamport`, and `receiptCounter` from device-sealed `cvidx:` entries
    //    in parallel chunks of 64 without decrypting room-key envelopes or hydrating closed canvases (S2, R2-S3).
    const idxPrefix = canvasIdxRoomPrefix(this.roomId);
    await this.forEachPrefixPage(idxPrefix, 512, async rows => {
      for (let i = 0; i < rows.length; i += 64) {
        const chunk = rows.slice(i, i + 64);
        const decoded = await Promise.all(chunk.map(async row => {
          try {
            const openedIdx = await openVfsEnvelope({
              bytes: row.value,
              roomId: this.roomId,
              key: this.deviceSealKey,
              bindingKey: row.key,
              expectedObjKind: VfsObjKind.DeviceLocal,
              expectedEpoch: 0,
            });
            const meta = parseIdxMeta(JSON.parse(textDecoder.decode(openedIdx.plaintext)), this.roomId);
            return { row, meta };
          } catch {
            return { row, meta: undefined };
          }
        }));
        for (const { row, meta } of decoded) {
          if (meta) {
            const suffix = row.key.slice(idxPrefix.length);
            const parts = suffix.split(':');
            const norm = registerLoadedMeta(meta, parts[0], parts[3]);
            this.recordCanvasKeyUsage(row.key, kvEntryBytes(row.key, row.value), norm?.signerMemberId || undefined, norm?.authorRole);
          } else {
            this.recordCanvasKeyUsage(row.key, kvEntryBytes(row.key, row.value));
          }
        }
      }
    });

    // 3. Stream `cvop:` keys page-by-page (never keeping all envelopes in RAM simultaneously!):
    //    track exact per-member byte usage AND repair any orphan `cvop:` whose `cvidx:` write crashed (R2-S3, R3-N4).
    const opPrefix = canvasOpPrefix(this.roomId);
    await this.forEachPrefixPage(opPrefix, 256, async rows => {
      for (const row of rows) {
        const suffix = row.key.slice(opPrefix.length);
        const parts = suffix.split(':');
        let opKeyContext: { roomId: string; deviceId: string; seq: number; opHash8: string } | undefined;
        if (parts.length === 3) {
          const devId = parts[0]!;
          const seq = parseInt(parts[1]!, 16);
          const opHash8 = parts[2]!;
          if (Number.isSafeInteger(seq) && seq >= 1) {
            opKeyContext = { roomId: this.roomId, deviceId: devId, seq, opHash8 };
          }
          if (devId === this.selfDeviceId && seq > this.selfCvSeq) {
            this.selfCvSeq = seq;
          }
        }
        if (!indexedOpKeys.has(row.key)) {
          // Crash recovery (R2-S3, R3-N4): rebuild missing `cvidx:` from self-describing `"MRC2"` / `"MRC1"` op wrapper!
          const unpacked = unpackLocalCanvasOp(row.value, opKeyContext);
          if (unpacked.idxKvKey && unpacked.idxSealedBytes) {
            try {
              const openedIdx = await openVfsEnvelope({
                bytes: unpacked.idxSealedBytes,
                roomId: this.roomId,
                key: this.deviceSealKey,
                bindingKey: unpacked.idxKvKey,
                expectedObjKind: VfsObjKind.DeviceLocal,
                expectedEpoch: 0,
              });
              const meta = parseIdxMeta(JSON.parse(textDecoder.decode(openedIdx.plaintext)), this.roomId);
              const norm = meta ? registerLoadedMeta(meta) : undefined;
              if (norm) {
                await this.store.kvPut(unpacked.idxKvKey, unpacked.idxSealedBytes);
                this.recordCanvasKeyUsage(
                  unpacked.idxKvKey,
                  kvEntryBytes(unpacked.idxKvKey, unpacked.idxSealedBytes),
                  norm.signerMemberId || undefined,
                  norm.authorRole,
                );
              }
            } catch {
              // Unrecoverable corrupt orphan entry.
            }
          }
        }
        this.recordCanvasKeyUsage(row.key, kvEntryBytes(row.key, row.value), opKeyOwner.get(row.key), opKeyRole.get(row.key));
      }
    });

    // 4. Count remaining canvas KV prefixes (`cvcommit:`, `cvshare:`) for accurate room share accounting (B3),
    //    and reload compact metadata for any disk-backed unfolded revocation-quarantine entries (`cvq:`, R5-S1).
    for (const prefix of [canvasCommitRoomPrefix(this.roomId), canvasShareRoomPrefix(this.roomId)]) {
      await this.forEachPrefixPage(prefix, 256, rows => {
        for (const row of rows) {
          this.recordCanvasKeyUsage(row.key, kvEntryBytes(row.key, row.value));
        }
      });
    }
    const qPrefix = canvasQuarantinePrefix(this.roomId);
    await this.forEachPrefixPage(qPrefix, 256, async rows => {
      for (const row of rows) {
        const suffix = row.key.slice(qPrefix.length);
        const parts = suffix.split(':');
        let restored: StagedRevocationEntry | undefined;
        if (parts.length === 3) {
          const devId = parts[0]!;
          const seq = parseInt(parts[1]!, 16);
          if (Number.isSafeInteger(seq) && seq >= 1) {
            const unpacked = unpackLocalCanvasOp(row.value);
            if (unpacked.idxSealedBytes) {
              try {
                const openedQ = await openVfsEnvelope({
                  bytes: unpacked.idxSealedBytes,
                  roomId: this.roomId,
                  key: this.deviceSealKey,
                  bindingKey: row.key,
                  expectedObjKind: VfsObjKind.DeviceLocal,
                  expectedEpoch: 0,
                });
                const meta = parseIdxMeta(JSON.parse(textDecoder.decode(openedQ.plaintext)), this.roomId);
                if (meta && meta.cid && meta.canvasId && meta.deviceId === devId && meta.seq === seq && meta.opId && typeof meta.epoch === 'number' && meta.opHash) {
                  const stagedAt = typeof meta.stagedAt === 'number' && meta.stagedAt > 0 ? meta.stagedAt : this.now();
                  restored = {
                    cid: meta.cid,
                    qKey: row.key,
                    canvasId: meta.canvasId,
                    deviceId: devId,
                    seq,
                    opId: meta.opId,
                    epoch: meta.epoch,
                    opHash: meta.opHash,
                    lamport: meta.lamport ?? 0,
                    authorRole: meta.authorRole ?? 'human',
                    signerMemberId: meta.signerMemberId ?? '',
                    ...(meta.signerPublicKey ? { signerPublicKey: meta.signerPublicKey } : {}),
                    bytes: meta.bytes ?? unpacked.rawEnvBytes.byteLength,
                    receivedAt: stagedAt,
                  };
                  let byDev = this.stagedRevocationPrefixes.get(devId);
                  if (!byDev) {
                    byDev = new Map();
                    this.stagedRevocationPrefixes.set(devId, byDev);
                  }
                  byDev.set(seq, restored);
                  const prevQMeta = this.stagedRevocationPrefixMeta.get(devId);
                  if (!prevQMeta) {
                    this.stagedRevocationPrefixMeta.set(devId, { lastProgressAt: stagedAt });
                  } else if (stagedAt > prevQMeta.lastProgressAt) {
                    prevQMeta.lastProgressAt = stagedAt;
                  }
                }
              } catch {
                // Corrupt/unreadable quarantine entry; delete below so bytes are never orphaned (PR #315 Nit 1).
              }
            }
          }
        }
        if (!restored) {
          await this.store.kvDelete(row.key);
          continue;
        }
        this.recordCanvasKeyUsage(
          row.key,
          kvEntryBytes(row.key, row.value),
          restored.signerMemberId || undefined,
          restored.authorRole,
        );
      }
    });
    // Immediately prune any restored quarantine prefixes that already exceeded the idle TTL before restart (PR #315 Nit 2).
    await this.pruneExpiredRevocationQuarantine();

    // 5. Crash recovery (R3-N4): rebuild missing `cvhead:` entries for canvases present in `recordMetaByCid`
    //    so a crash before `persistHead` never hides a canvas from `canvas-list` or authoring caps.
    const missingHeadStats = new Map<string, { opCount: number; opBytes: number; updatedBy: string; createdBy?: string; createdByRole?: CanvasActorRole }>();
    for (const meta of this.recordMetaByCid.values()) {
      if (this.heads.has(meta.canvasId)) continue;
      let stat = missingHeadStats.get(meta.canvasId);
      if (!stat) {
        stat = { opCount: 0, opBytes: 0, updatedBy: meta.signerMemberId };
        missingHeadStats.set(meta.canvasId, stat);
      }
      stat.opCount += 1;
      stat.opBytes += meta.bytes;
      if (meta.signerMemberId) {
        stat.updatedBy = meta.signerMemberId;
        if (!stat.createdBy) {
          stat.createdBy = meta.signerMemberId;
          stat.createdByRole = meta.authorRole;
        }
      }
    }
    for (const [canvasId, stat] of missingHeadStats) {
      await this.persistHead({
        canvasId,
        title: '',
        archived: false,
        objects: 0,
        updatedAt: this.now(),
        updatedBy: stat.updatedBy,
        ...(stat.createdBy ? { createdBy: stat.createdBy } : {}),
        ...(stat.createdByRole ? { createdByRole: stat.createdByRole } : {}),
        opCount: stat.opCount,
        opBytes: stat.opBytes,
        rev: 'f:0000000000000000',
      }, stat.createdBy ?? stat.updatedBy, stat.createdByRole);
    }
  }

  private async persistHead(summary: CanvasHeadSummary, ownerMemberId?: string, ownerRole?: CanvasActorRole): Promise<void> {
    this.heads.set(summary.canvasId, summary);
    const key = canvasHeadKey(this.roomId, summary.canvasId);
    const sealed = await sealVfsEnvelope({
      roomId: this.roomId,
      epoch: 0,
      objKind: VfsObjKind.DeviceLocal,
      key: this.deviceSealKey,
      plaintext: utf8Bytes(JSON.stringify(summary)),
      bindingKey: key,
    });
    const owner = ownerMemberId ?? summary.createdBy ?? (summary.updatedBy || undefined);
    const role = ownerRole ?? summary.createdByRole;
    await this.putCanvasKvBatch([{
      key,
      value: sealed.bytes,
      ...(owner ? { ownerMemberId: owner } : {}),
      ...(role ? { ownerRole: role } : {}),
    }]);
  }

  private trackSeqCid(deviceId: string, seq: number, cid: string): void {
    let bySeq = this.seqToCids.get(deviceId);
    if (!bySeq) {
      bySeq = new Map();
      this.seqToCids.set(deviceId, bySeq);
    }
    let cids = bySeq.get(seq);
    if (!cids) {
      cids = new Set();
      bySeq.set(seq, cids);
    }
    cids.add(cid);
  }

  /** Contiguous `cvseq` heads per device (halting at first missing seq or equivocation), with `conflictIds` capped at 128 (`01` §6.2, B2). */
  getContiguousHeads(): { heads: Record<string, number>; conflictIds: string[] } {
    const heads: Record<string, number> = {};
    const conflictIds: string[] = [];
    for (const devId of [...this.seqToCids.keys()].sort((a, b) => (a < b ? -1 : 1))) {
      const bySeq = this.seqToCids.get(devId)!;
      let contiguous = 0;
      for (const [, cids] of bySeq) {
        if (cids.size > 1) {
          for (const c of cids) conflictIds.push(c);
        }
      }
      while (true) {
        const next = bySeq.get(contiguous + 1);
        if (!next || next.size !== 1) break;
        contiguous++;
      }
      if (contiguous > 0) heads[devId] = contiguous;
    }
    conflictIds.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return {
      heads,
      conflictIds: conflictIds.length > VFS_HAVE_MAX_CONFLICT_IDS
        ? conflictIds.slice(0, VFS_HAVE_MAX_CONFLICT_IDS)
        : conflictIds,
    };
  }

  /** Lists canvases in O(canvases) without hydrating closed canvases (`01` §6.5). */
  listCanvases(options?: { includeArchived?: boolean }): CanvasHeadSummary[] {
    const out: CanvasHeadSummary[] = [];
    for (const head of this.heads.values()) {
      if (!options?.includeArchived && head.archived) continue;
      out.push({ ...head });
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt || (a.canvasId < b.canvasId ? -1 : 1));
    return out;
  }

  /** Paginated canvas list (R3-S1) so large rooms never return unbounded arrays to bridge RPC/CLI callers. */
  listCanvasesPage(options?: {
    includeArchived?: boolean;
    limit?: number;
    cursor?: string;
  }): { canvases: CanvasHeadSummary[]; total: number; nextCursor?: string } {
    const all = this.listCanvases({ includeArchived: options?.includeArchived });
    const total = all.length;
    const rawLimit = options?.limit ?? CANVAS_LIST_DEFAULT_LIMIT;
    const limit = Math.max(1, Math.min(CANVAS_LIST_MAX_LIMIT, Math.floor(rawLimit)));
    let offset = 0;
    if (options?.cursor) {
      const parsed = Number.parseInt(options.cursor, 10);
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        offset = parsed;
      }
    }
    const page = all.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    return {
      canvases: page,
      total,
      ...(nextOffset < total ? { nextCursor: String(nextOffset) } : {}),
    };
  }

  /** Every held canvas cutoff of `deviceId` (round 10). */
  private cutoffsOf(deviceId: string): VfsRevocationCutoffRecord[] {
    if (this.getRevocationCutoffs) return this.getRevocationCutoffs(deviceId);
    const one = this.getRevocationCutoff?.(deviceId);
    return one ? [one] : [];
  }

  /**
   * Round 10: whether a held record stays, by the held cutoff that covers its epoch; a record none covers stays (it was
   * taken when its device was listed, or before this device learned of a removal; the cutoff of that removal decides it
   * when it arrives).
   */
  private async isHeldRecordKept(rec: { deviceId: string; epoch: number; seq: number; lamport: number; cid: string }): Promise<boolean> {
    const cutoffs = this.cutoffsOf(rec.deviceId);
    if (cutoffs.length === 0) return true;
    const cutoff = coveringRevocationCutoff(cutoffs, rec.epoch);
    if (!cutoff) return true;
    return this.isStoredRecordAllowedByCutoff(rec, cutoff);
  }

  private async isStoredRecordAllowedByCutoff(
    rec: { deviceId: string; epoch: number; seq: number; lamport: number; cid: string },
    cutoff: VfsRevocationCutoffRecord | undefined,
  ): Promise<boolean> {
    if (!cutoff) return false;
    if (!isRecordAllowedByRevocationCutoff(cutoff, rec)) return false;
    if (cutoff.contiguousCidDigest !== undefined && cutoff.seq > 0 && rec.seq <= cutoff.seq) {
      const prefixKey = `${rec.deviceId}:${cutoff.epoch}`;
      if (this.verifiedRevocationPrefixes.has(prefixKey)) return true;
      const bySeq = this.seqToCids.get(rec.deviceId);
      if (!bySeq) return false;
      const prefixCids: string[] = [];
      for (let s = 1; s <= cutoff.seq; s++) {
        const cids = bySeq.get(s);
        if (!cids || cids.size !== 1) return false;
        prefixCids.push(cids.values().next().value!);
      }
      const digest = await computeRevocationPrefixCidDigest(prefixCids);
      if (digest === cutoff.contiguousCidDigest) {
        this.verifiedRevocationPrefixes.add(prefixKey);
        return true;
      }
      return false;
    }
    return true;
  }

  /** Lazily hydrates a single canvas from `cvidx:<canvasId>:` + `cvop:` (`01` §6.5). */
  async getCanvasState(canvasId: string, signerLookup?: VfsSignerLookup): Promise<CanvasFoldState> {
    if (this.pendingRecords.size > 0 || this.unverifiedPendingRecords.size > 0) {
      await this.serialize(() => this.drainPendingUnlocked());
    }
    const cache = await this.ensureHydrated(canvasId, signerLookup);
    return cache.state;
  }

  private async ensureHydrated(canvasId: string, signerLookup?: VfsSignerLookup): Promise<HydratedCanvasCache> {
    const existing = this.hydrated.get(canvasId);
    if (existing) {
      if (!signerLookup) return existing;
      // R3-B1: Re-check held ops against updated `signerLookup` + canvas revocation cutoffs so a peer whose
      // roster lagged immediately drops post-removal records without diverging from newcomers!
      const filteredOps: CanvasFoldOpInput[] = [];
      let dropped = false;
      for (const op of existing.ops) {
        // R4-S3 / R5-S2 / round 10: a held op is checked against the held cutoff that covers its epoch, whatever its
        // device is now (listed again or not). With no covering cutoff (none published, or not received yet) it stays,
        // while new inbound records are judged in `acceptRecordUnlocked` (see `docs/flows/canvas-substrate.md` for the
        // known newcomer trade-off when a room host runs without `MESHROOMS_CANVAS`).
        if (this.cutoffsOf(op.body.deviceId).length > 0) {
          const cid = op.cid ?? '';
          const ok = cid
            ? await this.isHeldRecordKept({ deviceId: op.body.deviceId, epoch: op.body.epoch, seq: op.body.seq, lamport: op.body.lamport, cid })
            : false;
          if (!ok) {
            dropped = true;
            continue;
          }
        }
        filteredOps.push(op);
      }
      if (dropped) {
        existing.ops = filteredOps;
        this.refoldCache(canvasId, existing);
      }
      return existing;
    }

    // Hydrate persisted records for `canvasId` using streaming paginated scan + parallel crypto batches (N7, R2-S3).
    const ops: CanvasFoldOpInput[] = [];
    const commits: CanvasCommitSummary[] = [];
    const seenHashes = new Set<string>();
    let opBytes = 0;

    await this.forEachPrefixPage(canvasIdxPrefix(this.roomId, canvasId), 256, async rows => {
      for (let i = 0; i < rows.length; i += 32) {
        const chunk = rows.slice(i, i + 32);
        const results = await Promise.all(chunk.map(async row => {
          try {
            const openedIdx = await openVfsEnvelope({
              bytes: row.value,
              roomId: this.roomId,
              key: this.deviceSealKey,
              bindingKey: row.key,
              expectedObjKind: VfsObjKind.DeviceLocal,
              expectedEpoch: 0,
            });
            const meta = parseIdxMeta(JSON.parse(textDecoder.decode(openedIdx.plaintext)), this.roomId);
            if (!meta || !meta.opKey || !meta.cid || !meta.deviceId || typeof meta.seq !== 'number' || !meta.opId || typeof meta.epoch !== 'number') {
              return null;
            }
            const storedOp = await this.store.kvGet(meta.opKey);
            if (!storedOp) return null;
            const envBytes = unpackLocalCanvasOp(storedOp).rawEnvBytes;
            if (!this.roomCrypto.hasKey(meta.epoch)) return null;
            const signer = signerLookup ? await signerLookup(meta.deviceId) : undefined;
            // Round 10: a held record is checked against the member and role it was taken under (verified then, kept
            // sealed on this device), not the device's member now: a device admitted again as a new member keeps what it
            // wrote before. The key is the device's own (its id is the key's hash); the cutoffs below still judge it.
            // Older local index entries omit their own public key. The device can verify its own work offline.
            const pubKey = meta.signerPublicKey || (meta.deviceId === this.selfDeviceId ? this.selfSignPublicKey : undefined) || signer?.signPublicKey;
            const memberId = meta.signerMemberId || signer?.memberId;
            const role: CanvasActorRole = meta.authorRole ?? signer?.role ?? 'human';
            if (!pubKey || !memberId) return null;
            const opened = await openCanvasRecord({
              bytes: envBytes,
              roomId: this.roomId,
              expectedCanvasId: canvasId,
              expectedEpoch: meta.epoch,
              expectedDeviceId: meta.deviceId,
              expectedSeq: meta.seq,
              expectedOpId: meta.opId,
              expectedCid: meta.cid,
              openEnvelope: this.roomCrypto.openEnvelope,
              signerPublicKey: pubKey,
              signerMemberId: memberId,
            });
            // R3-B1 / R4-S3 / round 10: enforce the host-signed canvas cutoff that covers the record's epoch during
            // hydration, whatever its device is now; keep held records no cutoff covers.
            const kept = await this.isHeldRecordKept(
              { deviceId: meta.deviceId, epoch: meta.epoch, seq: meta.seq, lamport: opened.body.lamport, cid: opened.cid },
            );
            if (!kept) return null;
            return { meta, envBytes, pubKey, memberId, role, opened };
          } catch {
            return null;
          }
        }));
        for (const item of results) {
          if (!item) continue;
          const { meta, envBytes, pubKey, memberId, role, opened } = item;
          if (!this.recordMetaByCid.has(opened.cid)) {
            const receivedOrder = typeof meta.receivedOrder === 'number' && meta.receivedOrder > 0
              ? meta.receivedOrder
              : ++this.receiptCounter;
            if (receivedOrder > this.receiptCounter) this.receiptCounter = receivedOrder;
            this.recordMetaByCid.set(opened.cid, {
              opKey: meta.opKey!,
              cid: opened.cid,
              canvasId,
              deviceId: meta.deviceId!,
              seq: meta.seq!,
              opId: meta.opId!,
              epoch: meta.epoch!,
              opHash: opened.opHash,
              lamport: opened.body.lamport,
              authorRole: role,
              signerMemberId: memberId,
              signerPublicKey: pubKey,
              bytes: envBytes.byteLength,
              receivedOrder,
            });
          }
          this.trackSeqCid(meta.deviceId!, meta.seq!, opened.cid);
          if (opened.body.lamport > this.lamport) this.lamport = opened.body.lamport;
          if (!seenHashes.has(opened.opHash)) {
            seenHashes.add(opened.opHash);
            opBytes += envBytes.byteLength;
            if (opened.body.kind === 'canvas-op') {
              ops.push({ body: opened.body, opHash: opened.opHash, cid: opened.cid, authorRole: role });
            } else {
              commits.push({
                commitId: opened.body.commitId,
                canvasId: opened.body.canvasId,
                deviceId: opened.body.deviceId,
                memberId: opened.body.memberId,
                authorRole: role,
                at: opened.body.at,
                frontier: opened.body.frontier,
                counts: opened.body.counts,
                ...(opened.body.summary ? { summary: opened.body.summary } : {}),
                ...(opened.body.revertsCommit ? { revertsCommit: opened.body.revertsCommit } : {}),
              });
            }
          }
        }
      }
    });

    commits.sort((a, b) => b.at - a.at || (a.commitId < b.commitId ? -1 : 1));
    const { state, textDocs } = foldCanvasOps(canvasId, ops);
    const cache: HydratedCanvasCache = { ops, commits, state, textDocs, opBytes };
    this.hydrated.set(canvasId, cache);
    return cache;
  }

  private refoldCache(canvasId: string, cache: HydratedCanvasCache): void {
    const { state, textDocs } = foldCanvasOps(canvasId, cache.ops);
    cache.state = state;
    cache.textDocs = textDocs;
  }

  private updateHeadFromCache(canvasId: string, cache: HydratedCanvasCache, updatedBy: string, updatedAt: number): Promise<void> {
    const prev = this.heads.get(canvasId);
    const createdBy = cache.state.createdBy ?? prev?.createdBy;
    const creatorOp = createdBy ? cache.ops.find(o => o.body.memberId === createdBy) : undefined;
    const createdByRole = prev?.createdByRole ?? creatorOp?.authorRole ?? (createdBy === this.selfMemberId ? this.selfRole : undefined);
    const summary: CanvasHeadSummary = {
      canvasId,
      title: cache.state.title,
      archived: cache.state.archived,
      objects: cache.state.liveCount,
      updatedAt,
      updatedBy,
      ...(createdBy ? { createdBy } : {}),
      ...(createdByRole ? { createdByRole } : {}),
      opCount: cache.ops.length,
      opBytes: cache.opBytes,
      rev: cache.state.rev,
      ...(cache.matchedSnapshotFrontier ? { hasMatchedSnapshot: true } : {}),
      ...(prev?.archivedOrder ? { archivedOrder: prev.archivedOrder } : {}),
      ...(prev?.titleOrder ? { titleOrder: prev.titleOrder } : {}),
    };
    return this.persistHead(summary, createdBy ?? updatedBy, createdByRole);
  }

  private checkAuthoringCap(canvasId: string, cache: HydratedCanvasCache): { warning?: string } {
    const atCap = cache.ops.length >= CANVAS_OP_LOG_MAX_RECORDS || cache.opBytes >= CANVAS_OP_LOG_MAX_BYTES;
    if (atCap && !cache.matchedSnapshotFrontier) {
      throw new CanvasError(
        'CANVAS_FULL',
        'This canvas is full until another device confirms a snapshot. Start a new canvas to keep going.',
        429,
      );
    }
    if (
      cache.ops.length >= Math.floor(CANVAS_OP_LOG_MAX_RECORDS * CANVAS_OP_LOG_EARLY_SNAP_RATIO)
      || cache.opBytes >= Math.floor(CANVAS_OP_LOG_MAX_BYTES * CANVAS_OP_LOG_EARLY_SNAP_RATIO)
    ) {
      return { warning: 'canvas-near-cap-snapshot-recommended' };
    }
    if (cache.state.liveCount >= CANVAS_SOFT_OBJECTS) {
      return { warning: `Canvas has ${cache.state.liveCount} objects (soft limit ${CANVAS_SOFT_OBJECTS}).` };
    }
    return {};
  }

  private checkAgentDailyBudget(canvasId: string, opsCount: number): void {
    if (this.selfRole !== 'agent') return;
    const day = new Date(this.now()).toISOString().slice(0, 10);
    const key = `${canvasId}:${day}`;
    const used = this.dailyAgentOps.get(key) ?? 0;
    if (used + opsCount > CANVAS_AGENT_DAILY_OP_BUDGET) {
      throw new CanvasError(
        'CANVAS_LIMIT_EXCEEDED',
        `Agent daily op budget (${CANVAS_AGENT_DAILY_OP_BUDGET} ops/canvas/day) exceeded.`,
        429,
      );
    }
    this.dailyAgentOps.set(key, used + opsCount);
  }

  /** Emits, signs, seals, stores (write-before-publish), and folds a gesture of sub-ops. */
  private async emitGesture(options: {
    canvasId: string;
    subs: readonly CanvasSubOp[];
    gesture: string;
    basis?: Record<string, string>;
    commitSummary?: string;
    commitCounts?: { added: number; changed: number; removed: number };
    revertsCommit?: string;
    emitCommit?: boolean;
    signerPublicKeyForCache?: string;
  }): Promise<{ outbound: CanvasRecordPacket[]; commit?: CanvasRecordPacket; state: CanvasFoldState; warning?: string }> {
    const epoch = this.getActiveEpoch();
    if (epoch < 1) {
      throw new CanvasError('CANVAS_EPOCH_UNINITIALIZED', 'Room VFS key epoch is not initialized yet.', 503);
    }
    if (!this.roomCrypto.hasKey(epoch)) {
      throw new CanvasError('CANVAS_EPOCH_UNINITIALIZED', `Room key for epoch ${epoch} is unavailable.`, 503);
    }

    const cache = await this.ensureHydrated(options.canvasId);
    // R3-S1: Count live canvases per creator so one rogue member's 32 canvases cannot block other members' authoring!
    if (
      !this.heads.has(options.canvasId)
      && this.listCanvases().filter(h => h.createdBy === this.selfMemberId).length >= CANVAS_MAX_PER_ROOM
    ) {
      throw new CanvasError('CANVAS_LIMIT_EXCEEDED', `Member reached max ${CANVAS_MAX_PER_ROOM} live canvases.`, 400);
    }

    const capInfo = this.checkAuthoringCap(options.canvasId, cache);
    const batches = splitSubOpsIntoBatches(options.subs);
    if (batches.length === 0) {
      return { outbound: [], state: cache.state, ...(capInfo.warning ? { warning: capInfo.warning } : {}) };
    }
    this.checkAgentDailyBudget(options.canvasId, batches.length);

    const at = this.now();
    // Pre-seal ALL op batches + optional commit BEFORE writing any KV entry so a mid-gesture `CANVAS_FULL`
    // error never leaves a gesture half-stored or half-sequenced (R2-N4).
    type StagedOp = {
      body: CanvasOpBody;
      sealed: Awaited<ReturnType<typeof sealCanvasRecord<CanvasOpBody>>>;
      opKvKey: string;
      idxKvKey: string;
      idxMeta: StoredCanvasRecordMeta;
      idxSealedBytes: Uint8Array;
      packedOpBytes: Uint8Array;
      packet: CanvasRecordPacket;
    };
    const stagedOps: StagedOp[] = [];
    const allKvEntries: Array<{ key: string; value: Uint8Array; ownerMemberId?: string; ownerRole?: CanvasActorRole }> = [];
    let nextSeq = this.selfCvSeq;
    let nextLamport = this.lamport;
    let nextReceipt = this.receiptCounter;

    for (let i = 0; i < batches.length; i++) {
      const seq = ++nextSeq;
      const lamport = ++nextLamport;
      const receivedOrder = ++nextReceipt;
      const opId = `${options.gesture}-${i}`;
      const body: CanvasOpBody = {
        v: CANVAS_PROTOCOL_VERSION,
        kind: 'canvas-op',
        roomId: this.roomId,
        canvasId: options.canvasId,
        opId,
        deviceId: this.selfDeviceId,
        memberId: this.selfMemberId,
        epoch,
        seq,
        lamport,
        at,
        gesture: options.gesture,
        ...(options.basis && Object.keys(options.basis).length > 0 ? { basis: options.basis } : {}),
        subs: batches[i]!,
      };

      const sealed = await sealCanvasRecord({ body, sealEnvelope: this.roomCrypto.sealEnvelope, sign: this.sign });
      const opKvKey = canvasOpKey(this.roomId, this.selfDeviceId, seq, sealed.opHash);
      const idxKvKey = canvasIdxKey(this.roomId, options.canvasId, this.selfDeviceId, seq, sealed.opHash);
      const idxMeta: StoredCanvasRecordMeta = {
        opKey: opKvKey,
        cid: sealed.cid,
        canvasId: options.canvasId,
        deviceId: this.selfDeviceId,
        seq,
        opId,
        epoch,
        opHash: sealed.opHash,
        lamport,
        authorRole: this.selfRole,
        signerMemberId: this.selfMemberId,
        ...(options.signerPublicKeyForCache ? { signerPublicKey: options.signerPublicKeyForCache } : {}),
        bytes: sealed.bytes.byteLength,
        receivedOrder,
      };
      const idxSealed = await sealVfsEnvelope({
        roomId: this.roomId,
        epoch: 0,
        objKind: VfsObjKind.DeviceLocal,
        key: this.deviceSealKey,
        plaintext: serializeIdxMeta(idxMeta),
        bindingKey: idxKvKey,
      });
      const packedOpBytes = packLocalCanvasOp(options.canvasId, idxSealed.bytes, sealed.bytes);
      const packet: CanvasRecordPacket = {
        kind: 'canvas-record',
        v: CANVAS_PROTOCOL_VERSION,
        roomId: this.roomId,
        epoch,
        objKind: VfsObjKind.CanvasRecord,
        canvasId: options.canvasId,
        deviceId: this.selfDeviceId,
        seq,
        opId,
        cid: sealed.cid,
        env: sealed.envB64,
      };
      stagedOps.push({
        body,
        sealed,
        opKvKey,
        idxKvKey,
        idxMeta,
        idxSealedBytes: idxSealed.bytes,
        packedOpBytes,
        packet,
      });
      allKvEntries.push(
        { key: opKvKey, value: packedOpBytes, ownerMemberId: this.selfMemberId, ownerRole: this.selfRole },
        { key: idxKvKey, value: idxSealed.bytes, ownerMemberId: this.selfMemberId, ownerRole: this.selfRole },
      );
    }

    type StagedCommit = {
      commitBody: CanvasCommitBody;
      sealedCommit: Awaited<ReturnType<typeof sealCanvasRecord<CanvasCommitBody>>>;
      opKvKey: string;
      idxKvKey: string;
      commitKvKey: string;
      idxMeta: StoredCanvasRecordMeta;
      idxSealedBytes: Uint8Array;
      packedOpBytes: Uint8Array;
      commitIdxSealedBytes: Uint8Array;
      commitSummaryObj: CanvasCommitSummary;
      commitPacket: CanvasRecordPacket;
    };
    let stagedCommit: StagedCommit | undefined;
    if (options.emitCommit) {
      const seq = ++nextSeq;
      const lamport = ++nextLamport;
      const receivedOrder = ++nextReceipt;
      const commitId = crypto.randomUUID().toLowerCase();
      const parentCommits = cache.commits.length > 0 ? [cache.commits[0]!.commitId] : [];
      const projectedHeads = { ...this.getContiguousHeads().heads };
      // Include staged ops in projected contiguous frontier for this device if no pre-existing gap.
      if ((projectedHeads[this.selfDeviceId] ?? 0) === this.selfCvSeq) {
        projectedHeads[this.selfDeviceId] = seq - 1;
      }
      const commitBody: CanvasCommitBody = {
        v: CANVAS_PROTOCOL_VERSION,
        kind: 'canvas-commit',
        roomId: this.roomId,
        canvasId: options.canvasId,
        opId: commitId,
        deviceId: this.selfDeviceId,
        memberId: this.selfMemberId,
        epoch,
        seq,
        lamport,
        at,
        commitId,
        parentCommits,
        frontier: projectedHeads,
        counts: options.commitCounts ?? { added: 0, changed: 0, removed: 0 },
        ...(options.commitSummary ? { summary: options.commitSummary.slice(0, 240) } : {}),
        ...(options.revertsCommit ? { revertsCommit: options.revertsCommit } : {}),
      };
      const sealedCommit = await sealCanvasRecord({ body: commitBody, sealEnvelope: this.roomCrypto.sealEnvelope, sign: this.sign });
      const opKvKey = canvasOpKey(this.roomId, this.selfDeviceId, seq, sealedCommit.opHash);
      const idxKvKey = canvasIdxKey(this.roomId, options.canvasId, this.selfDeviceId, seq, sealedCommit.opHash);
      const commitKvKey = canvasCommitKey(this.roomId, options.canvasId, at, commitId);
      const idxMeta: StoredCanvasRecordMeta = {
        opKey: opKvKey,
        cid: sealedCommit.cid,
        canvasId: options.canvasId,
        deviceId: this.selfDeviceId,
        seq,
        opId: commitId,
        epoch,
        opHash: sealedCommit.opHash,
        lamport,
        authorRole: this.selfRole,
        signerMemberId: this.selfMemberId,
        ...(options.signerPublicKeyForCache ? { signerPublicKey: options.signerPublicKeyForCache } : {}),
        bytes: sealedCommit.bytes.byteLength,
        receivedOrder,
      };
      const idxSealed = await sealVfsEnvelope({
        roomId: this.roomId,
        epoch: 0,
        objKind: VfsObjKind.DeviceLocal,
        key: this.deviceSealKey,
        plaintext: serializeIdxMeta(idxMeta),
        bindingKey: idxKvKey,
      });
      const packedOpBytes = packLocalCanvasOp(options.canvasId, idxSealed.bytes, sealedCommit.bytes);
      const commitSummaryObj: CanvasCommitSummary = {
        commitId,
        canvasId: options.canvasId,
        deviceId: this.selfDeviceId,
        memberId: this.selfMemberId,
        authorRole: this.selfRole,
        at,
        frontier: commitBody.frontier,
        counts: commitBody.counts,
        ...(commitBody.summary ? { summary: commitBody.summary } : {}),
        ...(commitBody.revertsCommit ? { revertsCommit: commitBody.revertsCommit } : {}),
      };
      const commitIdxSealed = await sealVfsEnvelope({
        roomId: this.roomId,
        epoch: 0,
        objKind: VfsObjKind.DeviceLocal,
        key: this.deviceSealKey,
        plaintext: utf8Bytes(JSON.stringify(commitSummaryObj)),
        bindingKey: commitKvKey,
      });
      const commitPacket: CanvasRecordPacket = {
        kind: 'canvas-record',
        v: CANVAS_PROTOCOL_VERSION,
        roomId: this.roomId,
        epoch,
        objKind: VfsObjKind.CanvasRecord,
        canvasId: options.canvasId,
        deviceId: this.selfDeviceId,
        seq,
        opId: commitId,
        cid: sealedCommit.cid,
        env: sealedCommit.envB64,
      };
      stagedCommit = {
        commitBody,
        sealedCommit,
        opKvKey,
        idxKvKey,
        commitKvKey,
        idxMeta,
        idxSealedBytes: idxSealed.bytes,
        packedOpBytes,
        commitIdxSealedBytes: commitIdxSealed.bytes,
        commitSummaryObj,
        commitPacket,
      };
      allKvEntries.push(
        { key: opKvKey, value: packedOpBytes, ownerMemberId: this.selfMemberId, ownerRole: this.selfRole },
        { key: idxKvKey, value: idxSealed.bytes, ownerMemberId: this.selfMemberId, ownerRole: this.selfRole },
        { key: commitKvKey, value: commitIdxSealed.bytes, ownerMemberId: this.selfMemberId, ownerRole: this.selfRole },
      );
    }

    // Atomic quota check across ALL batches + commit before writing anything (`01` §6.4, R2-N4, R2-S7).
    await this.putCanvasKvBatch(allKvEntries);

    const outbound: CanvasRecordPacket[] = [];
    for (const s of stagedOps) {
      this.recordMetaByCid.set(s.sealed.cid, s.idxMeta);
      this.trackSeqCid(this.selfDeviceId, s.body.seq, s.sealed.cid);
      cache.ops.push({ body: s.body, opHash: s.sealed.opHash, cid: s.sealed.cid, authorRole: this.selfRole });
      cache.opBytes += s.sealed.bytes.byteLength;
      outbound.push(s.packet);
    }
    this.selfCvSeq = nextSeq;
    this.lamport = nextLamport;
    this.receiptCounter = nextReceipt;
    this.refoldCache(options.canvasId, cache);

    if (stagedCommit) {
      this.recordMetaByCid.set(stagedCommit.sealedCommit.cid, stagedCommit.idxMeta);
      this.trackSeqCid(this.selfDeviceId, stagedCommit.commitBody.seq, stagedCommit.sealedCommit.cid);
      cache.commits.unshift(stagedCommit.commitSummaryObj);
      outbound.push(stagedCommit.commitPacket);
    }

    await this.updateHeadFromCache(options.canvasId, cache, this.selfMemberId, at);
    // Belt-and-suspenders: surface any text sub-op skipped during refold (PR #318 follow-up).
    const emittedHashes = new Set(stagedOps.map(s => s.sealed.opHash));
    const droppedTextReasons = cache.state.skippedSubOps
      .filter(s => emittedHashes.has(s.opHash) && (s.reason === 'text-limit' || s.reason === 'text-jump' || s.reason === 'text-invalid'))
      .map(s => s.reason);
    const warnings: string[] = [];
    if (capInfo.warning) warnings.push(capInfo.warning);
    if (droppedTextReasons.length > 0) {
      warnings.push(`Canvas text sub-op was skipped by fold (${[...new Set(droppedTextReasons)].join(', ')}).`);
    }
    const warning = warnings.length > 0 ? warnings.join(' ') : undefined;
    return {
      outbound,
      ...(stagedCommit ? { commit: stagedCommit.commitPacket } : {}),
      state: cache.state,
      ...(warning ? { warning } : {}),
    };
  }

  /**
   * Pre-validates text scalar validity, per-object byte cap, and the 2 MiB per-canvas text budget
   * BEFORE emitting an op so `addObject`/`updateObject`/`connectObjects`/`annotateObject` fail cleanly
   * instead of silently creating an empty note or dropping an edit (PR #318 follow-up).
   */
  private validateCanvasTextWrite(
    cache: HydratedCanvasCache,
    objectType: CanvasObjectType,
    objectId: string | undefined,
    text: string,
  ): void {
    if (!isTextBearingObjectType(objectType)) return;
    try {
      validateTextScalars(text);
    } catch (err) {
      throw new CanvasError(
        'CANVAS_INVALID_REQUEST',
        err instanceof Error ? err.message : 'Canvas text contains invalid characters.',
        400,
      );
    }
    const nextBytes = utf8Bytes(text).byteLength;
    if (objectType === 'connector' && text.length > CANVAS_MAX_CONNECTOR_LABEL_CHARS) {
      throw new CanvasError(
        'CANVAS_LIMIT_EXCEEDED',
        `Connector label (${text.length} UTF-16 code units) exceeds maximum length (${CANVAS_MAX_CONNECTOR_LABEL_CHARS} UTF-16 code units, e.g. 100 emoji).`,
        400,
        { length: text.length, maxChars: CANVAS_MAX_CONNECTOR_LABEL_CHARS, objectType },
      );
    }
    const objMaxBytes = maxTextBytesForObjectType(objectType);
    if (nextBytes > objMaxBytes) {
      throw new CanvasError(
        'CANVAS_LIMIT_EXCEEDED',
        `Object text (${nextBytes} B) exceeds maximum byte limit (${objMaxBytes} B) for ${objectType}.`,
        400,
        { nextBytes, maxBytes: objMaxBytes, objectType },
      );
    }
    let currentCanvasTextBytes = 0;
    for (const doc of cache.textDocs.values()) {
      currentCanvasTextBytes += doc.utf8ByteLength();
    }
    const prevObjBytes = objectId ? (cache.textDocs.get(objectId)?.utf8ByteLength() ?? 0) : 0;
    const projectedCanvasTextBytes = currentCanvasTextBytes - prevObjBytes + nextBytes;
    if (projectedCanvasTextBytes > CANVAS_MAX_TEXT_BYTES_PER_CANVAS) {
      throw new CanvasError(
        'CANVAS_LIMIT_EXCEEDED',
        `Canvas reached maximum text budget (${CANVAS_MAX_TEXT_BYTES_PER_CANVAS} B).`,
        400,
        {
          currentCanvasTextBytes,
          prevObjBytes,
          nextBytes,
          projectedCanvasTextBytes,
          maxBytes: CANVAS_MAX_TEXT_BYTES_PER_CANVAS,
        },
      );
    }
  }

  // -------------------------------------------------------------------------
  // P2P Anti-Entropy (`01` §6.2)
  // -------------------------------------------------------------------------

  private async clearStagedRevocationPrefix(deviceId: string): Promise<void> {
    const staged = this.stagedRevocationPrefixes.get(deviceId);
    this.stagedRevocationPrefixMeta.delete(deviceId);
    this.stagedRevocationPrefixes.delete(deviceId);
    if (staged) {
      for (const entry of staged.values()) {
        await this.store.kvDelete(entry.qKey);
        this.untrackCanvasKeyUsage(entry.qKey);
      }
    }
  }

  /**
   * Expires incomplete disk-backed digest-mode revocation quarantines after idle timeout (no new seq progress).
   * Actively progressing slow-relay syncs (no absolute TTL) and >1 MiB prefixes are never dropped (R4-S2, R5-S1).
   */
  private async pruneExpiredRevocationQuarantine(): Promise<void> {
    if (this.stagedRevocationPrefixMeta.size === 0) return;
    const now = this.now();
    for (const [devId, meta] of [...this.stagedRevocationPrefixMeta.entries()]) {
      if (now - meta.lastProgressAt > CANVAS_REVOCATION_QUARANTINE_TTL_MS) {
        await this.clearStagedRevocationPrefix(devId);
      }
    }
  }

  private pruneExpiredPending(): void {
    const now = this.now();
    for (const [cid, entry] of this.pendingRecords) {
      if (now - entry.receivedAt > CANVAS_PENDING_TTL_MS) {
        this.pendingRecords.delete(cid);
      }
    }
    for (const [cid, entry] of this.unverifiedPendingRecords) {
      if (now - entry.receivedAt > CANVAS_PENDING_TTL_MS) {
        this.unverifiedPendingRecords.delete(cid);
      }
    }
  }

  private holdPendingRecord(params: {
    packet: CanvasRecordPacket;
    signerLookup: VfsSignerLookup;
    memberId: string;
    reason: 'missing-key' | 'lamport-gap' | 'cutoff';
    requiredLamport?: number;
    receivedAt?: number;
  }): void {
    this.pruneExpiredPending();
    // R3-N5 / R4-N1: Partition unverified `missing-key` packets into a separate bounded per-member buffer
    // so forged packets claiming an honest member's identity can NEVER evict verified `lamport-gap` entries!
    const targetMap = params.reason === 'missing-key' ? this.unverifiedPendingRecords : this.pendingRecords;
    const perMemberCap = params.reason === 'missing-key'
      ? CANVAS_PENDING_UNVERIFIED_MAX_PER_MEMBER
      : params.reason === 'cutoff' ? CANVAS_CUTOFF_PENDING_MAX_PER_MEMBER : CANVAS_PENDING_MAX_PER_DEVICE;
    const globalCap = params.reason === 'missing-key'
      ? CANVAS_PENDING_UNVERIFIED_MAX_GLOBAL
      : params.reason === 'cutoff' ? CANVAS_CUTOFF_PENDING_MAX_GLOBAL : CANVAS_PENDING_MAX_GLOBAL;
    const existing = targetMap.get(params.packet.cid);
    const receivedAt = existing?.receivedAt ?? params.receivedAt ?? this.now();
    if (existing) {
      // Update reason/requiredLamport without refreshing original `receivedAt` (R2-S4).
      existing.reason = params.reason;
      existing.requiredLamport = params.requiredLamport;
      return;
    }
    // Round 12: a waiting cutoff record and a lamport-gap record count against budgets of their own kind, so one kind
    // never evicts the other.
    const sameKind = (entry: PendingCanvasRecord) => (entry.reason === 'cutoff') === (params.reason === 'cutoff');
    let memberCount = 0;
    let kindCount = 0;
    let oldestMemberCid: string | undefined;
    let oldestKindCid: string | undefined;
    for (const [cid, entry] of targetMap) {
      if (!sameKind(entry)) continue;
      kindCount++;
      if (oldestKindCid === undefined) oldestKindCid = cid;
      if (entry.memberId === params.memberId) {
        memberCount++;
        if (oldestMemberCid === undefined) oldestMemberCid = cid;
      }
    }
    if (memberCount >= perMemberCap && oldestMemberCid) {
      targetMap.delete(oldestMemberCid);
      kindCount--;
      if (oldestKindCid === oldestMemberCid) oldestKindCid = undefined;
    }
    while (kindCount >= globalCap) {
      if (oldestKindCid === undefined) {
        for (const [cid, entry] of targetMap) if (sameKind(entry)) { oldestKindCid = cid; break; }
      }
      if (oldestKindCid === undefined) break;
      targetMap.delete(oldestKindCid);
      oldestKindCid = undefined;
      kindCount--;
    }
    targetMap.set(params.packet.cid, {
      packet: params.packet,
      signerLookup: params.signerLookup,
      memberId: params.memberId,
      receivedAt,
      reason: params.reason,
      ...(params.requiredLamport !== undefined ? { requiredLamport: params.requiredLamport } : {}),
    });
  }

  /** Attempts to apply any pending records whose room key or Lamport gap is now satisfied (S6, R2-S4, R3-N5). */
  async drainPending(): Promise<number> {
    if (this.pendingRecords.size === 0 && this.unverifiedPendingRecords.size === 0) return 0;
    return this.serialize(() => this.drainPendingUnlocked());
  }

  private async drainPendingUnlocked(): Promise<number> {
    this.pruneExpiredPending();
    if (this.pendingRecords.size === 0 && this.unverifiedPendingRecords.size === 0) return 0;
    let appliedTotal = 0;
    // Loop while progress is made (e.g. sequential Lamport catch-up), skipping entries that still cannot apply
    // WITHOUT deleting/re-verifying them or refreshing their `receivedAt` TTL (R2-S4).
    let madeProgress = true;
    while (madeProgress && (this.pendingRecords.size > 0 || this.unverifiedPendingRecords.size > 0)) {
      madeProgress = false;
      for (const [cid, entry] of [...this.unverifiedPendingRecords.entries()]) {
        if (!this.unverifiedPendingRecords.has(cid)) continue;
        if (!this.roomCrypto.hasKey(entry.packet.epoch)) continue;
        this.unverifiedPendingRecords.delete(cid);
        try {
          const res = await this.acceptRecordUnlocked(entry.packet, entry.signerLookup, true, entry.receivedAt);
          if (res.accepted) {
            appliedTotal++;
            madeProgress = true;
          }
        } catch {
          // Drop permanently invalid pending record rather than spinning forever.
        }
      }
      for (const [cid, entry] of [...this.pendingRecords.entries()]) {
        if (!this.pendingRecords.has(cid)) continue;
        if (entry.requiredLamport !== undefined && this.lamport < entry.requiredLamport) {
          continue;
        }
        // Round 10: a record waiting for its removal's cutoff is tried again only when a cutoff of its device arrived
        // or its device is listed again (`drainCutoffPending`), not on every pass.
        if (entry.reason === 'cutoff') continue;
        this.pendingRecords.delete(cid);
        try {
          const res = await this.acceptRecordUnlocked(entry.packet, entry.signerLookup, true, entry.receivedAt);
          if (res.accepted) {
            appliedTotal++;
            madeProgress = true;
          }
        } catch {
          // Drop permanently invalid pending record rather than spinning forever.
        }
      }
    }
    return appliedTotal;
  }

  async buildHave(options?: { canvasId?: string; cursor?: string }): Promise<CanvasHavePacket> {
    await this.pruneExpiredRevocationQuarantine();
    if (this.pendingRecords.size > 0 || this.unverifiedPendingRecords.size > 0) {
      await this.serialize(() => this.drainPendingUnlocked());
    }
    const { heads, conflictIds } = this.getContiguousHeads();
    const frontierHash = await computeCanvasFrontierHash(this.roomId, heads, conflictIds);
    return {
      kind: 'canvas-have',
      v: CANVAS_PROTOCOL_VERSION,
      roomId: this.roomId,
      deviceId: this.selfDeviceId,
      frontierHash,
      latestEpoch: this.getActiveEpoch(),
      heads,
      ...(options?.canvasId ? { canvasId: options.canvasId } : {}),
      ...(options?.cursor ? { cursor: options.cursor } : {}),
      ...(conflictIds.length > 0 ? { conflictIds } : {}),
    };
  }

  async handleHave(have: CanvasHavePacket, signerLookup?: VfsSignerLookup): Promise<CanvasOpsPacket | null> {
    if (!isCanvasHavePacket(have, this.roomId)) {
      throw new VfsError('VFS_INVALID_ENVELOPE', 'Invalid canvas-have packet.');
    }
    await this.pruneExpiredRevocationQuarantine();
    if (this.pendingRecords.size > 0 || this.unverifiedPendingRecords.size > 0) {
      await this.serialize(() => this.drainPendingUnlocked());
    }
    // Per-peer serve cost limiter (S5): prevent `heads: {}` amplification floods.
    if (!this.serveLimiter.admit(have.deviceId, 1)) {
      if (this.serveLimiter.maySendRetryHint(have.deviceId)) {
        return {
          kind: 'canvas-ops',
          v: CANVAS_PROTOCOL_VERSION,
          roomId: this.roomId,
          deviceId: this.selfDeviceId,
          records: [],
          more: true,
          retryAfterMs: this.serveLimiter.retryAfterMs(have.deviceId, 1),
        };
      }
      return null;
    }

    const { heads, conflictIds } = this.getContiguousHeads();
    const myHash = await computeCanvasFrontierHash(this.roomId, heads, conflictIds);
    if (myHash === have.frontierHash && !have.cursor) {
      return null; // Identical frontier — O(1) no-op.
    }

    // Two-phase cursor when `have.canvasId` priority is set (`p:<order>` then `o:<order>`, N1).
    let cursorPhase = 0;
    let cursorOrder = 0;
    if (have.cursor) {
      if (have.cursor.startsWith('p:')) {
        cursorPhase = 0;
        cursorOrder = Number(have.cursor.slice(2)) || 0;
      } else if (have.cursor.startsWith('o:')) {
        cursorPhase = 1;
        cursorOrder = Number(have.cursor.slice(2)) || 0;
      } else {
        cursorPhase = have.canvasId ? 1 : 0;
        cursorOrder = Number(have.cursor) || 0;
      }
    }

    const peerConflicts = new Set(have.conflictIds ?? []);
    const missing: Array<{ meta: StoredCanvasRecordMeta; phase: number }> = [];
    let scannedCount = 0;
    // Round 10 (E6): never offer a record this device would not take itself now (its covering cutoff refuses it, or its
    // device is removed and no held cutoff covers it), so a refusal on the other side does not repeat each exchange.
    const offerable = new Map<string, boolean | ((meta: StoredCanvasRecordMeta) => boolean)>();
    const mayOffer = async (meta: StoredCanvasRecordMeta): Promise<boolean> => {
      let rule = offerable.get(meta.deviceId);
      if (rule === undefined) {
        const cutoffs = this.cutoffsOf(meta.deviceId);
        const signer = signerLookup ? await signerLookup(meta.deviceId) : undefined;
        const listed = signer ? (signer.listed ?? !signer.revoked) : true;
        if (cutoffs.length === 0 && listed) {
          rule = true;
        } else {
          rule = (m: StoredCanvasRecordMeta) => {
            const cutoff = coveringRevocationCutoff(cutoffs, m.epoch);
            if (cutoff) return isRecordAllowedByRevocationCutoff(cutoff, m);
            return listed;
          };
        }
        offerable.set(meta.deviceId, rule);
      }
      return rule === true ? true : rule === false ? false : rule(meta);
    };

    for (const meta of this.recordMetaByCid.values()) {
      scannedCount++;
      const phase = have.canvasId ? (meta.canvasId === have.canvasId ? 0 : 1) : 0;
      if (have.cursor) {
        if (phase < cursorPhase) continue;
        if (phase === cursorPhase && meta.receivedOrder <= cursorOrder) continue;
      }
      const peerHead = have.heads[meta.deviceId] ?? 0;
      const isConflict = (this.seqToCids.get(meta.deviceId)?.get(meta.seq)?.size ?? 0) > 1;
      if (meta.seq > peerHead || (isConflict && !peerConflicts.has(meta.cid))) {
        if (!(await mayOffer(meta))) continue;
        missing.push({ meta, phase });
      }
    }
    if (missing.length === 0 && !have.cursor) return null;

    // Prioritize open canvas (phase 0) first (`01` §6.2), then other canvases (phase 1), ascending receipt order.
    missing.sort((a, b) => (a.phase !== b.phase ? a.phase - b.phase : a.meta.receivedOrder - b.meta.receivedOrder));

    // Load encrypted envelopes from KV store on-demand only for candidates needed to fill a single 14 KB / 64-record page (B3).
    const candidates: CanvasRecordPacket[] = [];
    const maxCandidatesToRead = Math.min(missing.length, 65);
    let approxBytes = 0;
    for (let i = 0; i < maxCandidatesToRead; i++) {
      const m = missing[i]!.meta;
      const storedOp = await this.store.kvGet(m.opKey);
      if (!storedOp) continue;
      const envBytes = unpackLocalCanvasOp(storedOp).rawEnvBytes;
      candidates.push({
        kind: 'canvas-record',
        v: CANVAS_PROTOCOL_VERSION,
        roomId: this.roomId,
        epoch: m.epoch,
        objKind: VfsObjKind.CanvasRecord,
        canvasId: m.canvasId,
        deviceId: m.deviceId,
        seq: m.seq,
        opId: m.opId,
        cid: m.cid,
        env: bytesToBase64(envBytes),
      });
      approxBytes += Math.ceil((envBytes.byteLength * 4) / 3) + 256;
      if (candidates.length >= 2 && approxBytes > 16 * 1024 && i + 1 < missing.length) {
        // Ensure at least one extra record is present so `buildSingleCanvasOpsPage` detects `more: true`.
        break;
      }
    }

    const { packet } = buildSingleCanvasOpsPage({
      roomId: this.roomId,
      deviceId: this.selfDeviceId,
      records: candidates,
      nextCursorFor: (last) => {
        const meta = this.recordMetaByCid.get(last.cid);
        if (!meta) return '';
        const phase = have.canvasId ? (meta.canvasId === have.canvasId ? 'p' : 'o') : 'o';
        return `${phase}:${meta.receivedOrder}`;
      },
    });
    if (candidates.length < missing.length && !packet.more && packet.records.length > 0) {
      const last = packet.records[packet.records.length - 1]!;
      const meta = this.recordMetaByCid.get(last.cid);
      if (meta) {
        const phase = have.canvasId ? (meta.canvasId === have.canvasId ? 'p' : 'o') : 'o';
        packet.more = true;
        packet.nextCursor = `${phase}:${meta.receivedOrder}`;
      }
    }

    const responseBytes = packet.records.reduce((n, r) => n + r.env.length + 220, 128);
    this.serveLimiter.charge(
      have.deviceId,
      VfsServeCostLimiter.responseExtraCost(responseBytes, packet.records.length, scannedCount),
    );
    return packet;
  }

  /**
   * Verifies, stores, and folds an inbound `canvas-record` packet (`01` §6.2).
   * Forward-compatible: every valid signed `0x07` record is stored and counted even if it contains
   * unknown future sub-op kinds, and receivers NEVER refuse valid records at the authoring cap.
   * Records arriving before their room key or ahead of a Lamport gap are held in the bounded pending buffer (S6).
   */
  async acceptRecord(
    packet: CanvasRecordPacket,
    signerLookup: VfsSignerLookup,
  ): Promise<{ accepted: boolean; duplicate: boolean; equivocationDetected: boolean; pending?: boolean; cid: string }> {
    if (!isCanvasRecordPacket(packet, this.roomId)) {
      throw new VfsError('VFS_INVALID_ENVELOPE', 'Invalid canvas-record packet.');
    }
    return this.serialize(() => this.acceptRecordUnlocked(packet, signerLookup));
  }

  private async acceptRecordUnlocked(
    packet: CanvasRecordPacket,
    signerLookup: VfsSignerLookup,
    fromDrain = false,
    originalReceivedAt?: number,
  ): Promise<{ accepted: boolean; duplicate: boolean; equivocationDetected: boolean; pending?: boolean; cid: string }> {
    if (this.recordMetaByCid.has(packet.cid)) {
      return { accepted: false, duplicate: true, equivocationDetected: false, cid: packet.cid };
    }
    await this.pruneExpiredRevocationQuarantine();
    // R4-S2 / R5-S1: Deduplicate already-quarantined prefix packets before decrypting/verifying again on anti-entropy rounds.
    const existingStaged = this.stagedRevocationPrefixes.get(packet.deviceId)?.get(packet.seq);
    if (existingStaged && existingStaged.cid === packet.cid) {
      return { accepted: false, duplicate: true, equivocationDetected: false, pending: true, cid: packet.cid };
    }

    const signer = await signerLookup(packet.deviceId);
    if (!signer) {
      throw new VfsError('VFS_INVALID_SIGNATURE', `Unknown roster signer for device ${packet.deviceId}.`);
    }

    // R2-B3 / round 10: judged by the held canvas cutoff that covers the record's epoch, whatever its device is now; a
    // record none covers is taken from a listed device and waits (verified, below) for one removed with a cutoff.
    const deviceCutoffs = this.cutoffsOf(packet.deviceId);
    const judged = judgeByRevocationCutoffs(
      deviceCutoffs,
      { epoch: packet.epoch, seq: packet.seq, lamport: 0, cid: packet.cid },
      signer,
    );
    const revocationCutoff: VfsRevocationCutoffRecord | undefined = judged.cutoff;
    const awaitsCutoff = judged.verdict === 'pending';
    if (!awaitsCutoff && (judged.verdict !== 'accept' || (revocationCutoff && !signer.signPublicKey))) {
      throw new VfsError(
        'VFS_EPOCH_UNAUTHORIZED',
        `Rejected post-cutoff canvas record from revoked device ${packet.deviceId}.`,
        { status: 403 },
      );
    }

    if (!this.roomCrypto.hasKey(packet.epoch)) {
      // R3-N5: Reject out-of-range future epochs before buffering into unverified pending storage.
      const activeEpoch = this.getActiveEpoch();
      if (packet.epoch < 1 || packet.epoch > activeEpoch + CANVAS_PENDING_MAX_EPOCH_AHEAD) {
        throw new VfsError('VFS_EPOCH_UNKNOWN', `Room key for epoch ${packet.epoch} is unavailable.`);
      }
      // Hold in bounded unverified pending buffer until key grant arrives (`01` §10, S6, R2-S4, R3-N5).
      this.holdPendingRecord({
        packet,
        signerLookup,
        memberId: signer.memberId,
        reason: 'missing-key',
        receivedAt: originalReceivedAt,
      });
      return { accepted: false, duplicate: false, equivocationDetected: false, pending: true, cid: packet.cid };
    }

    // Bound seq jump (`01` §10).
    const existingMaxSeq = this.maxSeqForDevice(packet.deviceId);
    if (packet.seq - existingMaxSeq > VFS_MAX_SEQ_JUMP) {
      throw new VfsError('VFS_LIMIT_EXCEEDED', `Canvas cvseq jump too large (${packet.seq} vs ${existingMaxSeq}).`);
    }

    const envBytes = decodeCanvasRecordEnvelope(packet);
    const opened = await openCanvasRecord({
      bytes: envBytes,
      roomId: this.roomId,
      expectedCanvasId: packet.canvasId,
      expectedEpoch: packet.epoch,
      expectedDeviceId: packet.deviceId,
      expectedSeq: packet.seq,
      expectedOpId: packet.opId,
      expectedCid: packet.cid,
      openEnvelope: this.roomCrypto.openEnvelope,
      signerPublicKey: signer.signPublicKey,
      signerMemberId: signer.memberId,
    });

    if (awaitsCutoff) {
      // Round 10 (E4): authentic, but its removal's cutoff has not arrived. Held in the bounded verified buffer (per-device
      // and global caps, 5-minute TTL), never stored or folded, never remembered as refused; tried again when a cutoff of
      // its device arrives or it is listed again, and offered again by the next exchange if it was dropped.
      this.holdPendingRecord({
        packet,
        signerLookup,
        memberId: signer.memberId,
        reason: 'cutoff',
        receivedAt: originalReceivedAt,
      });
      return { accepted: false, duplicate: false, equivocationDetected: false, pending: true, cid: packet.cid };
    }

    // R2-B3 / R3-B1 / R5-S1: Post-decrypt revocation cutoff enforcement with authentic `body.lamport`
    // AND disk-backed unfolded digest-prefix verification (envelopes live in KV under `cvq:`, keeping only
    // compact `seq -> cid` metadata in RAM so >1 MiB prefixes and >15-min slow syncs verify cleanly!).
    let promoteVerifiedPrefixEntries: StagedRevocationEntry[] | undefined;
    if (revocationCutoff) {
      if (
        !isRecordAllowedByRevocationCutoff(revocationCutoff, {
          epoch: packet.epoch,
          seq: packet.seq,
          lamport: opened.body.lamport,
          cid: opened.cid,
        })
      ) {
        throw new VfsError(
          'VFS_EPOCH_UNAUTHORIZED',
          `Rejected post-cutoff canvas record from revoked device ${packet.deviceId}.`,
          { status: 403 },
        );
      }
      if (
        revocationCutoff.contiguousCidDigest !== undefined
        && revocationCutoff.seq > 0
        && packet.seq <= revocationCutoff.seq
        && !this.verifiedRevocationPrefixes.has(`${packet.deviceId}:${revocationCutoff.epoch}`)
      ) {
        let staged = this.stagedRevocationPrefixes.get(packet.deviceId);
        // Count already-held contiguous seqs + already-staged contiguous seqs for this device.
        let contiguous = 0;
        const bySeq = this.seqToCids.get(packet.deviceId);
        while (
          (bySeq?.get(contiguous + 1)?.size === 1)
          || staged?.has(contiguous + 1)
        ) {
          contiguous++;
        }
        // Reject non-contiguous single back-dated records immediately (R3-B1: forged `seq: 7` without `1..6`!).
        if (packet.seq > contiguous + 1) {
          throw new VfsError(
            'VFS_EPOCH_UNAUTHORIZED',
            `Rejected unverified non-contiguous canvas record (seq ${packet.seq}) from revoked device ${packet.deviceId}.`,
            { status: 403 },
          );
        }
        // Check whether adding this record completes the `1..cutoff.seq` prefix.
        const prefixCids: string[] = [];
        let complete = true;
        for (let s = 1; s <= revocationCutoff.seq; s++) {
          if (s === packet.seq) {
            prefixCids.push(opened.cid);
            continue;
          }
          const heldAtS = bySeq?.get(s);
          if (heldAtS && heldAtS.size === 1) {
            prefixCids.push(heldAtS.values().next().value!);
          } else {
            const st = staged?.get(s);
            if (!st) {
              complete = false;
              break;
            }
            prefixCids.push(st.cid);
          }
        }
        if (!complete) {
          // Persist unfolded quarantined record in KV under `cvq:` (charged to member's canvas byte share, R5-S1).
          const nowTs = this.now();
          const prevEntry = staged?.get(packet.seq);
          // Preserve original staging timestamp when overwriting an existing seq so replacements never refresh the idle TTL across restarts (PR #315 Nit 2).
          const stagedAt = prevEntry ? prevEntry.receivedAt : (originalReceivedAt ?? nowTs);
          const qKey = canvasQuarantineKey(this.roomId, packet.deviceId, packet.seq, opened.cid);
          const qMetaObj: StoredCanvasRecordMeta = {
            opKey: canvasOpKey(this.roomId, packet.deviceId, packet.seq, opened.opHash),
            cid: opened.cid,
            canvasId: packet.canvasId,
            deviceId: packet.deviceId,
            seq: packet.seq,
            opId: packet.opId,
            epoch: packet.epoch,
            opHash: opened.opHash,
            lamport: opened.body.lamport,
            authorRole: signer.role,
            signerMemberId: signer.memberId,
            signerPublicKey: signer.signPublicKey,
            bytes: envBytes.byteLength,
            receivedOrder: 0,
            stagedAt,
          };
          const qIdxSealed = await sealVfsEnvelope({
            roomId: this.roomId,
            epoch: 0,
            objKind: VfsObjKind.DeviceLocal,
            key: this.deviceSealKey,
            plaintext: serializeIdxMeta(qMetaObj),
            bindingKey: qKey,
          });
          const packedQBytes = packLocalCanvasOp(packet.canvasId, qIdxSealed.bytes, envBytes);
          await this.putCanvasKvBatch(
            [{ key: qKey, value: packedQBytes, ownerMemberId: signer.memberId, ownerRole: signer.role }],
            prevEntry && prevEntry.qKey !== qKey ? [prevEntry.qKey] : undefined,
          );
          if (prevEntry && prevEntry.qKey !== qKey) {
            await this.store.kvDelete(prevEntry.qKey);
            this.untrackCanvasKeyUsage(prevEntry.qKey);
          }
          if (!staged) {
            staged = new Map();
            this.stagedRevocationPrefixes.set(packet.deviceId, staged);
          }
          let qMeta = this.stagedRevocationPrefixMeta.get(packet.deviceId);
          if (!qMeta) {
            qMeta = { lastProgressAt: stagedAt };
            this.stagedRevocationPrefixMeta.set(packet.deviceId, qMeta);
          } else if (!prevEntry) {
            qMeta.lastProgressAt = nowTs;
          }
          staged.set(packet.seq, {
            cid: opened.cid,
            qKey,
            canvasId: packet.canvasId,
            deviceId: packet.deviceId,
            seq: packet.seq,
            opId: packet.opId,
            epoch: packet.epoch,
            opHash: opened.opHash,
            lamport: opened.body.lamport,
            authorRole: signer.role,
            signerMemberId: signer.memberId,
            signerPublicKey: signer.signPublicKey,
            bytes: envBytes.byteLength,
            receivedAt: stagedAt,
          });
          return { accepted: false, duplicate: false, equivocationDetected: false, pending: true, cid: opened.cid };
        }
        const digest = await computeRevocationPrefixCidDigest(prefixCids);
        if (digest !== revocationCutoff.contiguousCidDigest) {
          await this.clearStagedRevocationPrefix(packet.deviceId);
          throw new VfsError(
            'VFS_EPOCH_UNAUTHORIZED',
            `Rejected post-cutoff canvas record from revoked device ${packet.deviceId}: prefix CID digest mismatch.`,
            { status: 403 },
          );
        }
        this.verifiedRevocationPrefixes.add(`${packet.deviceId}:${revocationCutoff.epoch}`);
        // Extract earlier disk-backed quarantined entries (excluding current `packet.seq`) to promote cleanly; round 10:
        // only those this cutoff judges (an entry another removal's cutoff covers waits for that one's prefix).
        const judgedHere = (entry: StagedRevocationEntry) => coveringRevocationCutoff(deviceCutoffs, entry.epoch)?.epoch === revocationCutoff.epoch;
        promoteVerifiedPrefixEntries = staged
          ? [...staged.entries()]
              .filter(([s, entry]) => s !== packet.seq && judgedHere(entry))
              .sort(([a], [b]) => a - b)
              .map(([, entry]) => entry)
          : [];
        const currentReplaced = staged?.get(packet.seq);
        if (staged) {
          staged.delete(packet.seq);
          for (const entry of promoteVerifiedPrefixEntries) staged.delete(entry.seq);
        }
        if (!staged || staged.size === 0) {
          this.stagedRevocationPrefixMeta.delete(packet.deviceId);
          this.stagedRevocationPrefixes.delete(packet.deviceId);
        }
        if (currentReplaced) {
          await this.store.kvDelete(currentReplaced.qKey);
          this.untrackCanvasKeyUsage(currentReplaced.qKey);
        }
      }
    }

    // Promote verified disk-backed prefix entries (1..cutoff.seq-1) BEFORE storing the completing record
    // so `this.lamport` advances cleanly across >1,024-record prefixes and `receivedOrder` stays ascending (R5-S1).
    if (promoteVerifiedPrefixEntries && promoteVerifiedPrefixEntries.length > 0) {
      const affectedCanvases = new Set<string>();
      for (const entry of promoteVerifiedPrefixEntries) {
        try {
          if (this.recordMetaByCid.has(entry.cid)) {
            await this.store.kvDelete(entry.qKey);
            this.untrackCanvasKeyUsage(entry.qKey);
            continue;
          }
          const rawQ = await this.store.kvGet(entry.qKey);
          if (!rawQ) continue;
          const unpacked = unpackLocalCanvasOp(rawQ);
          const envB = unpacked.rawEnvBytes;
          const opK = canvasOpKey(this.roomId, entry.deviceId, entry.seq, entry.opHash);
          const idxK = canvasIdxKey(this.roomId, entry.canvasId, entry.deviceId, entry.seq, entry.opHash);
          const promotedOrder = this.receiptCounter + 1;
          const meta: StoredCanvasRecordMeta = {
            opKey: opK,
            cid: entry.cid,
            canvasId: entry.canvasId,
            deviceId: entry.deviceId,
            seq: entry.seq,
            opId: entry.opId,
            epoch: entry.epoch,
            opHash: entry.opHash,
            lamport: entry.lamport,
            authorRole: entry.authorRole,
            signerMemberId: entry.signerMemberId,
            ...(entry.signerPublicKey ? { signerPublicKey: entry.signerPublicKey } : {}),
            bytes: envB.byteLength,
            receivedOrder: promotedOrder,
          };
          const idxS = await sealVfsEnvelope({
            roomId: this.roomId,
            epoch: 0,
            objKind: VfsObjKind.DeviceLocal,
            key: this.deviceSealKey,
            plaintext: serializeIdxMeta(meta),
            bindingKey: idxK,
          });
          const packed = packLocalCanvasOp(entry.canvasId, idxS.bytes, envB);
          await this.putCanvasKvBatch(
            [
              { key: opK, value: packed, ownerMemberId: entry.signerMemberId, ownerRole: entry.authorRole },
              { key: idxK, value: idxS.bytes, ownerMemberId: entry.signerMemberId, ownerRole: entry.authorRole },
            ],
            [entry.qKey],
          );
          await this.store.kvDelete(entry.qKey);
          this.untrackCanvasKeyUsage(entry.qKey);
          this.receiptCounter = promotedOrder;
          this.recordMetaByCid.set(entry.cid, meta);
          this.trackSeqCid(entry.deviceId, entry.seq, entry.cid);
          if (entry.lamport > this.lamport) this.lamport = entry.lamport;
          affectedCanvases.add(entry.canvasId);
          if (!this.heads.has(entry.canvasId)) {
            await this.persistHead(
              {
                canvasId: entry.canvasId,
                title: '',
                archived: false,
                objects: 0,
                updatedAt: entry.receivedAt,
                updatedBy: entry.signerMemberId,
                createdBy: entry.signerMemberId,
                createdByRole: entry.authorRole,
                opCount: 1,
                opBytes: envB.byteLength,
                rev: 'f:0000000000000000',
              },
              entry.signerMemberId,
              entry.authorRole,
            );
          }
        } catch {
          // Best-effort cleanup of quarantined entry if promotion fails.
          await this.store.kvDelete(entry.qKey);
          this.untrackCanvasKeyUsage(entry.qKey);
        }
      }
      for (const cid of affectedCanvases) {
        this.hydrated.delete(cid);
      }
    }

    if (opened.body.lamport - this.lamport > VFS_MAX_LAMPORT_JUMP) {
      this.holdPendingRecord({
        packet,
        signerLookup,
        memberId: signer.memberId,
        reason: 'lamport-gap',
        requiredLamport: opened.body.lamport - VFS_MAX_LAMPORT_JUMP,
        receivedAt: originalReceivedAt,
      });
      return { accepted: false, duplicate: false, equivocationDetected: false, pending: true, cid: packet.cid };
    }

    // Store record & index (`01` §6.4) while strictly enforcing BOTH room-wide AND per-member canvas byte shares (B3, R2-B2, R2-S7, R3-S2).
    const opKvKey = canvasOpKey(this.roomId, packet.deviceId, packet.seq, opened.opHash);
    const idxKvKey = canvasIdxKey(this.roomId, packet.canvasId, packet.deviceId, packet.seq, opened.opHash);
    const receivedOrder = this.receiptCounter + 1;
    const idxMeta: StoredCanvasRecordMeta = {
      opKey: opKvKey,
      cid: opened.cid,
      canvasId: packet.canvasId,
      deviceId: packet.deviceId,
      seq: packet.seq,
      opId: packet.opId,
      epoch: packet.epoch,
      opHash: opened.opHash,
      lamport: opened.body.lamport,
      authorRole: signer.role,
      signerMemberId: signer.memberId,
      signerPublicKey: signer.signPublicKey,
      bytes: envBytes.byteLength,
      receivedOrder,
    };
    const idxSealed = await sealVfsEnvelope({
      roomId: this.roomId,
      epoch: 0,
      objKind: VfsObjKind.DeviceLocal,
      key: this.deviceSealKey,
      plaintext: serializeIdxMeta(idxMeta),
      bindingKey: idxKvKey,
    });
    const packedOpBytes = packLocalCanvasOp(packet.canvasId, idxSealed.bytes, envBytes);

    await this.putCanvasKvBatch([
      { key: opKvKey, value: packedOpBytes, ownerMemberId: signer.memberId, ownerRole: signer.role },
      { key: idxKvKey, value: idxSealed.bytes, ownerMemberId: signer.memberId, ownerRole: signer.role },
    ]);
    this.receiptCounter = receivedOrder;

    const existingAtSeq = this.seqToCids.get(packet.deviceId)?.get(packet.seq);
    const equivocationDetected = Boolean(existingAtSeq && existingAtSeq.size > 0 && !existingAtSeq.has(opened.cid));

    this.recordMetaByCid.set(opened.cid, idxMeta);
    this.trackSeqCid(packet.deviceId, packet.seq, opened.cid);
    if (opened.body.lamport > this.lamport) this.lamport = opened.body.lamport;

    // Update hydrated cache if open, or update lightweight head (tracking verified `createdBy`, `archived`, `title` without hydrating, R3-S1).
    const cache = this.hydrated.get(packet.canvasId);
    if (cache) {
      cache.opBytes += envBytes.byteLength;
      if (opened.body.kind === 'canvas-op') {
        cache.ops.push({
          body: opened.body,
          opHash: opened.opHash,
          cid: opened.cid,
          authorRole: signer.role,
        });
        this.refoldCache(packet.canvasId, cache);
      } else {
        cache.commits.unshift({
          commitId: opened.body.commitId,
          canvasId: opened.body.canvasId,
          deviceId: opened.body.deviceId,
          memberId: opened.body.memberId,
          authorRole: signer.role,
          at: opened.body.at,
          frontier: opened.body.frontier,
          counts: opened.body.counts,
          ...(opened.body.summary ? { summary: opened.body.summary } : {}),
          ...(opened.body.revertsCommit ? { revertsCommit: opened.body.revertsCommit } : {}),
        });
        cache.commits.sort((a, b) => b.at - a.at || (a.commitId < b.commitId ? -1 : 1));
      }
      await this.updateHeadFromCache(packet.canvasId, cache, opened.body.memberId, opened.body.at);
    } else {
      const prev = this.heads.get(packet.canvasId);
      let createdBy = prev?.createdBy;
      let createdByRole = prev?.createdByRole;
      let archived = prev?.archived ?? false;
      let title = prev?.title ?? '';
      let archivedOrder = prev?.archivedOrder;
      let titleOrder = prev?.titleOrder;
      if (opened.body.kind === 'canvas-op') {
        for (let subIdx = 0; subIdx < opened.body.subs.length; subIdx++) {
          const sub = opened.body.subs[subIdx]!;
          if (sub.t !== 'canvas') continue;
          const opOrder: CanvasOrderKey = {
            lamport: opened.body.lamport,
            deviceId: opened.body.deviceId,
            seq: opened.body.seq,
            opHash: opened.opHash,
            sub: subIdx,
          };
          if (!createdBy && 'salt' in sub && verifyCreatorBoundCanvasId(packet.canvasId, opened.body.memberId, sub.salt)) {
            createdBy = opened.body.memberId;
            createdByRole = signer.role;
          }
          const canMutateMeta = signer.role === 'human' || (createdBy !== undefined && createdBy === opened.body.memberId);
          if (!canMutateMeta) continue;
          const metaSet = (sub as { set?: { archived?: unknown; title?: unknown } }).set;
          if (metaSet && typeof metaSet.archived === 'boolean') {
            if (!archivedOrder || compareOrderKeys(opOrder, archivedOrder) >= 0) {
              archived = metaSet.archived;
              archivedOrder = opOrder;
            }
          }
          if (metaSet && typeof metaSet.title === 'string') {
            if (!titleOrder || compareOrderKeys(opOrder, titleOrder) >= 0) {
              title = metaSet.title.slice(0, CANVAS_MAX_TITLE_CHARS);
              titleOrder = opOrder;
            }
          }
        }
      }
      await this.persistHead(
        {
          canvasId: packet.canvasId,
          title,
          archived,
          objects: prev?.objects ?? 0,
          updatedAt: Math.max(prev?.updatedAt ?? 0, opened.body.at),
          updatedBy: opened.body.memberId,
          ...(createdBy ? { createdBy } : {}),
          ...(createdByRole ? { createdByRole } : {}),
          opCount: (prev?.opCount ?? 0) + (opened.body.kind === 'canvas-op' ? 1 : 0),
          opBytes: (prev?.opBytes ?? 0) + envBytes.byteLength,
          rev: prev?.rev ?? 'f:0000000000000000',
          ...(archivedOrder ? { archivedOrder } : {}),
          ...(titleOrder ? { titleOrder } : {}),
        },
        createdBy ?? opened.body.memberId,
        createdByRole ?? signer.role,
      );
    }

    if (equivocationDetected) {
      this.tamperWarnings.push(`Equivocation detected on canvas ${packet.canvasId} from device ${packet.deviceId.slice(0, 8)} at cvseq ${packet.seq}.`);
    }

    if (!fromDrain && (this.pendingRecords.size > 0 || this.unverifiedPendingRecords.size > 0)) {
      await this.drainPendingUnlocked();
    }

    return { accepted: true, duplicate: false, equivocationDetected, cid: opened.cid };
  }

  async acceptOps(
    opsPacket: CanvasOpsPacket,
    signerLookup: VfsSignerLookup,
  ): Promise<{ applied: number; duplicates: number; pending: number; rejected: Array<{ cid: string; code?: string; message: string }> }> {
    if (!isCanvasOpsPacket(opsPacket, this.roomId)) {
      throw new VfsError('VFS_INVALID_ENVELOPE', 'Invalid canvas-ops packet.');
    }
    return this.serialize(async () => {
      let applied = 0;
      let duplicates = 0;
      let pending = 0;
      const rejected: Array<{ cid: string; code?: string; message: string }> = [];
      for (const rec of opsPacket.records) {
        try {
          const res = await this.acceptRecordUnlocked(rec, signerLookup, true);
          if (res.accepted) applied++;
          else if (res.duplicate) duplicates++;
          else if (res.pending) pending++;
        } catch (err) {
          const code = err instanceof CanvasError || err instanceof VfsError ? err.code : undefined;
          rejected.push({
            cid: rec.cid,
            ...(code ? { code } : {}),
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (this.pendingRecords.size > 0 || this.unverifiedPendingRecords.size > 0) {
        applied += await this.drainPendingUnlocked();
      }
      return { applied, duplicates, pending, rejected };
    });
  }

  /**
   * Reconciles already-held and pending canvas records against host-signed `canvasRevocationCutoffs`
   * so replicas whose roster lagged purge post-removal records and converge identically with newcomers (R3-B1).
   */
  async reconcileRevocationCutoffs(
    devices: Iterable<string> | Readonly<Record<string, VfsRevocationCutoffRecord>>,
  ): Promise<void> {
    const deviceIds = [...new Set(
      typeof (devices as Iterable<string>)[Symbol.iterator] === 'function'
        ? (devices as Iterable<string>)
        : Object.keys(devices as Record<string, VfsRevocationCutoffRecord>),
    )];
    if (deviceIds.length === 0) return;
    const given = typeof (devices as Iterable<string>)[Symbol.iterator] === 'function'
      ? undefined
      : devices as Readonly<Record<string, VfsRevocationCutoffRecord>>;
    await this.serialize(async () => {
      const affectedCanvases = new Set<string>();
      for (const devId of deviceIds) {
        // Round 10: every held cutoff of the device; a record is judged by the one that covers its epoch.
        const held = this.getRevocationCutoffs || this.getRevocationCutoff
          ? this.cutoffsOf(devId)
          : (given?.[devId] ? [given[devId]!] : []);
        if (held.length === 0) continue;
        await this.clearStagedRevocationPrefix(devId);
        // Drop disallowed pending records.
        for (const map of [this.pendingRecords, this.unverifiedPendingRecords]) {
          for (const [cid, entry] of map) {
            if (entry.packet.deviceId !== devId) continue;
            const cutoff = coveringRevocationCutoff(held, entry.packet.epoch);
            if (cutoff && !isRecordAllowedByRevocationCutoff(cutoff, {
              epoch: entry.packet.epoch,
              seq: entry.packet.seq,
              lamport: 0,
              cid: entry.packet.cid,
            })) {
              map.delete(cid);
            }
          }
        }
        // Inspect held records from `devId` and purge any excluded by the host-signed canvas cutoff that covers them.
        const heldForDev = [...this.recordMetaByCid.values()].filter(m => m.deviceId === devId);
        for (const meta of heldForDev) {
          const cutoff = coveringRevocationCutoff(held, meta.epoch);
          const allowed = !cutoff || await this.isStoredRecordAllowedByCutoff(
            { deviceId: meta.deviceId, epoch: meta.epoch, seq: meta.seq, lamport: meta.lamport, cid: meta.cid },
            cutoff,
          );
          if (!allowed) {
            affectedCanvases.add(meta.canvasId);
            this.recordMetaByCid.delete(meta.cid);
            const bySeq = this.seqToCids.get(devId);
            const cids = bySeq?.get(meta.seq);
            if (cids) {
              cids.delete(meta.cid);
              if (cids.size === 0) bySeq!.delete(meta.seq);
              if (bySeq!.size === 0) this.seqToCids.delete(devId);
            }
            const idxKey = canvasIdxKey(this.roomId, meta.canvasId, meta.deviceId, meta.seq, meta.opHash);
            await this.store.kvDelete(meta.opKey);
            await this.store.kvDelete(idxKey);
            this.untrackCanvasKeyUsage(meta.opKey);
            this.untrackCanvasKeyUsage(idxKey);
          }
        }
      }
      for (const canvasId of affectedCanvases) {
        this.hydrated.delete(canvasId);
        // Refresh or remove head if no records remain for this canvas.
        const remaining = [...this.recordMetaByCid.values()].filter(m => m.canvasId === canvasId);
        if (remaining.length === 0) {
          this.heads.delete(canvasId);
          const hKey = canvasHeadKey(this.roomId, canvasId);
          await this.store.kvDelete(hKey);
          this.untrackCanvasKeyUsage(hKey);
        } else {
          const cache = await this.ensureHydrated(canvasId);
          const last = remaining[remaining.length - 1]!;
          await this.updateHeadFromCache(canvasId, cache, last.signerMemberId, this.now());
        }
      }
      await this.drainCutoffPendingUnlocked(deviceIds);
    });
  }

  /**
   * Round 10: tries again the records of `deviceIds` that wait for their removal's cutoff (after a cutoff arrived, or
   * when the caller knows a device was listed again). Each is judged afresh, as an offer arriving now would be: taken,
   * refused, or left waiting until its TTL. `signerLookup`, when given, replaces the one each record arrived with.
   */
  async drainCutoffPending(deviceIds: Iterable<string>, signerLookup?: VfsSignerLookup): Promise<number> {
    return this.serialize(() => this.drainCutoffPendingUnlocked(deviceIds, signerLookup));
  }

  private async drainCutoffPendingUnlocked(deviceIds: Iterable<string>, signerLookup?: VfsSignerLookup): Promise<number> {
    this.pruneExpiredPending();
    const ids = new Set(deviceIds);
    let applied = 0;
    for (const [cid, entry] of [...this.pendingRecords.entries()]) {
      if (entry.reason !== 'cutoff' || !ids.has(entry.packet.deviceId)) continue;
      this.pendingRecords.delete(cid);
      try {
        const res = await this.acceptRecordUnlocked(entry.packet, signerLookup ?? entry.signerLookup, true, entry.receivedAt);
        if (res.accepted) applied++;
      } catch {
        // Refused now that its cutoff is known: dropped, as a fresh offer would be.
      }
    }
    if (applied > 0) {
      for (const meta of this.recordMetaByCid.values()) if (ids.has(meta.deviceId)) this.hydrated.delete(meta.canvasId);
    }
    return applied;
  }

  /** Computes host-signed CID-committed revocation cutoffs for the canvas family (matching `VfsRoomEngine.computeRevocationCutoffs`, R2-B3). */
  async computeRevocationCutoffs(
    revokedDeviceIds: readonly string[],
  ): Promise<Record<string, VfsRevocationCutoff>> {
    const out: Record<string, VfsRevocationCutoff> = {};
    for (const devId of revokedDeviceIds) {
      const bySeq = this.seqToCids.get(devId);
      let contiguous = 0;
      let maxLamport = 0;
      const allCids = new Set<string>();
      const prefixCids: string[] = [];
      const extraCids: string[] = [];
      if (bySeq) {
        while (true) {
          const next = bySeq.get(contiguous + 1);
          if (!next || next.size !== 1) break;
          contiguous++;
          const cid = next.values().next().value!;
          prefixCids.push(cid);
        }
        for (const [seq, cids] of bySeq) {
          for (const cid of cids) {
            allCids.add(cid);
            const meta = this.recordMetaByCid.get(cid);
            if (meta && meta.lamport > maxLamport) maxLamport = meta.lamport;
            if (seq > contiguous) extraCids.push(cid);
          }
        }
      }
      if (allCids.size <= VFS_REVOCATION_CUTOFF_MAX_CIDS) {
        out[devId] = {
          seq: contiguous,
          lamport: maxLamport,
          exactCids: [...allCids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
        };
      } else {
        const contiguousCidDigest = await computeRevocationPrefixCidDigest(prefixCids);
        out[devId] = {
          seq: contiguous,
          lamport: maxLamport,
          contiguousCidDigest,
          ...(extraCids.length > 0
            ? { extraCids: extraCids.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, VFS_REVOCATION_CUTOFF_MAX_CIDS) }
            : {}),
        };
      }
    }
    return out;
  }

  private maxSeqForDevice(deviceId: string): number {
    const map = this.seqToCids.get(deviceId);
    if (!map || map.size === 0) return 0;
    let max = 0;
    for (const seq of map.keys()) if (seq > max) max = seq;
    return max;
  }

  // -------------------------------------------------------------------------
  // Shared Snapshots (`0x08 CanvasSnapshot`, `01` §7.2)
  // -------------------------------------------------------------------------

  /** Produces a human-only shared snapshot manifest (`0x08`) over the current folded canvas state. */
  async createSharedSnapshot(canvasId: string): Promise<{
    manifest: CanvasSharedSnapshotManifest;
    manifestBytes: Uint8Array<ArrayBuffer>;
    cid: string;
    statePayload: Uint8Array<ArrayBuffer>;
  }> {
    if (this.selfRole !== 'human') {
      throw new CanvasError('CANVAS_FORBIDDEN', 'Only human devices may produce shared canvas snapshots.', 403);
    }
    const epoch = this.getActiveEpoch();
    if (epoch < 1 || !this.roomCrypto.hasKey(epoch)) {
      throw new CanvasError('CANVAS_EPOCH_UNINITIALIZED', 'Room key epoch is not initialized.', 503);
    }
    const cache = await this.ensureHydrated(canvasId);
    const { heads: contiguousHeads } = this.getContiguousHeads();
    const coveredOps = cache.ops.filter(o => o.body.seq <= (contiguousHeads[o.body.deviceId] ?? 0));
    const { state: foldedAtFrontier } = foldCanvasOps(canvasId, coveredOps);
    const stateHash = computeCanvasStateHash(foldedAtFrontier);
    const frontierHash = await computeCanvasFrontierHash(this.roomId, contiguousHeads);
    const statePayload = utf8Bytes(
      JSON.stringify({
        canvasId,
        frontier: contiguousHeads,
        stateHash,
        title: foldedAtFrontier.title,
        archived: foldedAtFrontier.archived,
        objects: [...foldedAtFrontier.objects.values()],
      }),
    );
    const chunkCid = await sha256Hex(statePayload);
    await this.store.putBlock(chunkCid, statePayload, { authorMemberId: this.selfMemberId });

    const manifest: CanvasSharedSnapshotManifest = {
      v: CANVAS_PROTOCOL_VERSION,
      kind: 'canvas-snapshot',
      roomId: this.roomId,
      canvasId,
      epoch,
      deviceId: this.selfDeviceId,
      memberId: this.selfMemberId,
      at: this.now(),
      frontier: { ...contiguousHeads },
      frontierHash,
      chunkCids: [chunkCid],
      totalCompressedBytes: statePayload.byteLength,
      totalUncompressedBytes: statePayload.byteLength,
      stateHash,
    };

    const sealed = await sealCanvasSnapshotManifest({ manifest, sealEnvelope: this.roomCrypto.sealEnvelope, sign: this.sign });
    await this.putCanvasKvBatch([{ key: canvasShareKey(this.roomId, canvasId, sealed.cid), value: sealed.bytes }]);
    this.recordSnapshotMatch(canvasId, frontierHash, this.selfDeviceId, cache);

    return { manifest, manifestBytes: sealed.bytes, cid: sealed.cid, statePayload };
  }

  /**
   * Verifies and accepts an inbound `0x08 CanvasSnapshot` manifest (`01` §7.2):
   * - Agents' snapshots are ignored (`01` §7.2).
   * - If this device holds the covered ops, folds them and checks `stateHash` — mismatch raises
   *   a tamper/equivocation warning and rejects the snapshot!
   * - When two distinct devices match the same `(canvasId, frontierHash)`, lifts any authoring cap.
   */
  async acceptSharedSnapshot(options: {
    canvasId: string;
    manifestBytes: Uint8Array;
    signerDeviceId: string;
    signerLookup: VfsSignerLookup;
  }): Promise<{ accepted: boolean; matchedByCount: number; mismatchTamper?: boolean; reason?: string }> {
    const signer = await options.signerLookup(options.signerDeviceId);
    if (!signer || signer.revoked) return { accepted: false, matchedByCount: 0, reason: 'unknown-signer' };
    if (signer.role !== 'human') {
      return { accepted: false, matchedByCount: 0, reason: 'agent-snapshot-ignored' };
    }
    const epoch = this.getActiveEpoch();
    let opened: Awaited<ReturnType<typeof openCanvasSnapshotManifest>> | undefined;
    for (let e = epoch; e >= 1; e--) {
      if (!this.roomCrypto.hasKey(e)) continue;
      try {
        opened = await openCanvasSnapshotManifest({
          bytes: options.manifestBytes,
          roomId: this.roomId,
          canvasId: options.canvasId,
          epoch: e,
          openEnvelope: this.roomCrypto.openEnvelope,
          signerPublicKey: signer.signPublicKey,
          signerMemberId: signer.memberId,
        });
        break;
      } catch {
        continue;
      }
    }
    if (!opened) return { accepted: false, matchedByCount: 0, reason: 'decrypt-or-verify-failed' };

    const { manifest, cid } = opened;
    const cache = await this.ensureHydrated(options.canvasId, options.signerLookup);
    const { heads: localHeads } = this.getContiguousHeads();
    // Check if we hold all ops covered by `manifest.frontier`.
    const holdsAllCovered = Object.entries(manifest.frontier).every(
      ([dev, reqSeq]) => (localHeads[dev] ?? 0) >= reqSeq,
    );
    if (holdsAllCovered) {
      const coveredOps = cache.ops.filter(o => o.body.seq <= (manifest.frontier[o.body.deviceId] ?? 0));
      const { state: foldedAtFrontier } = foldCanvasOps(options.canvasId, coveredOps);
      const localHash = computeCanvasStateHash(foldedAtFrontier);
      if (localHash !== manifest.stateHash) {
        const msg = `Canvas snapshot mismatch from ${manifest.deviceId.slice(0, 8)} on ${options.canvasId}: local hash ${localHash.slice(0, 8)} !== ${manifest.stateHash.slice(0, 8)}.`;
        this.tamperWarnings.push(msg);
        cache.snapshotTamperWarning = msg;
        return { accepted: false, matchedByCount: 0, mismatchTamper: true, reason: 'state-hash-mismatch' };
      }
      this.recordSnapshotMatch(options.canvasId, manifest.frontierHash, this.selfDeviceId, cache);
    }

    await this.putCanvasKvBatch([{ key: canvasShareKey(this.roomId, options.canvasId, cid), value: options.manifestBytes }]);
    const matchedByCount = this.recordSnapshotMatch(options.canvasId, manifest.frontierHash, manifest.deviceId, cache);
    return { accepted: true, matchedByCount };
  }

  private recordSnapshotMatch(
    canvasId: string,
    frontierHash: string,
    deviceId: string,
    cache: HydratedCanvasCache,
  ): number {
    let byHash = this.snapshotMatches.get(canvasId);
    if (!byHash) {
      byHash = new Map();
      this.snapshotMatches.set(canvasId, byHash);
    }
    let devs = byHash.get(frontierHash);
    if (!devs) {
      devs = new Set();
      byHash.set(frontierHash, devs);
    }
    devs.add(deviceId);
    if (devs.size >= 2) {
      cache.matchedSnapshotFrontier = { ...cache.state.frontier };
    }
    return devs.size;
  }

  // -------------------------------------------------------------------------
  // High-Level Semantic Read & Write API (`03` §9)
  // -------------------------------------------------------------------------

  async readCanvas(options: {
    canvasId: string;
    frameId?: string;
    nearObjectId?: string;
    kind?: CanvasObjectType;
    limit?: number;
    cursor?: string;
    summary?: boolean;
    resolveCardTitle?: (ref: string) => string | undefined;
  }): Promise<CanvasSemanticReadResult> {
    const cache = await this.ensureHydrated(options.canvasId);
    const { state } = cache;
    const limit = Math.max(1, Math.min(200, options.limit ?? 200));

    // Reading order: top-to-bottom (y), then left-to-right (x), then id.
    let liveObjs = [...state.objects.values()].filter(o => !o.deleted);
    const framesList = liveObjs
      .filter(o => o.type === 'frame')
      .map(f => ({
        id: f.id,
        title: f.title ?? '',
        count: (state.childrenByParent.get(f.id) ?? []).filter(cid => !state.objects.get(cid)?.deleted).length,
      }))
      .sort((a, b) => (a.id < b.id ? -1 : 1));

    const edgesAll = liveObjs
      .filter(o => o.type === 'connector')
      .map(c => ({
        id: c.id,
        from: c.from?.obj ?? '',
        to: c.to?.obj ?? '',
        ...(c.text ? { label: c.text } : {}),
        ...(c.route ? { route: c.route } : {}),
      }));

    if (options.frameId) {
      liveObjs = liveObjs.filter(o => o.parent === options.frameId || o.id === options.frameId);
    }
    if (options.kind) {
      liveObjs = liveObjs.filter(o => o.type === options.kind);
    }
    if (options.nearObjectId) {
      const anchor = state.objects.get(options.nearObjectId);
      if (anchor) {
        liveObjs.sort((a, b) => {
          const da = Math.hypot(a.worldX - anchor.worldX, a.worldY - anchor.worldY);
          const db = Math.hypot(b.worldX - anchor.worldX, b.worldY - anchor.worldY);
          return da - db || (a.id < b.id ? -1 : 1);
        });
      }
    } else {
      liveObjs.sort((a, b) => a.worldY - b.worldY || a.worldX - b.worldX || (a.id < b.id ? -1 : 1));
    }

    const nonConnectors = liveObjs.filter(o => o.type !== 'connector');

    // Stable aliases (`n1`, `f1`, `c1`, ...)
    const aliasById = new Map<string, string>();
    const kindCounter = new Map<string, number>();
    for (const o of nonConnectors) {
      const prefix = o.type[0] ?? 'o';
      const n = (kindCounter.get(prefix) ?? 0) + 1;
      kindCounter.set(prefix, n);
      aliasById.set(o.id, `${prefix}${n}`);
    }

    const offset = options.cursor ? Math.max(0, Number(options.cursor) || 0) : 0;
    const page = nonConnectors.slice(offset, offset + limit);
    const nextCursor = offset + page.length < nonConnectors.length ? String(offset + page.length) : undefined;

    const objectsOut: CanvasSemanticReadObject[] = page.map(o => {
      const refTitle = o.ref && options.resolveCardTitle ? options.resolveCardTitle(o.ref) : undefined;
      return {
        id: o.id,
        alias: aliasById.get(o.id) ?? o.id.slice(0, 6),
        kind: o.type,
        ...(o.text ? { text: o.text.slice(0, 1024), truncated: o.text.length > 1024 } : {}),
        ...(o.title !== undefined ? { title: o.title } : {}),
        ...(o.parent !== CANVAS_ROOT_PARENT_ID ? { frame: o.parent } : {}),
        x: o.x,
        y: o.y,
        ...(o.w !== undefined ? { w: o.w } : {}),
        ...(o.h !== undefined ? { h: o.h } : {}),
        ...(o.color !== undefined ? { color: o.color } : {}),
        ...(o.shape !== undefined ? { shape: o.shape } : {}),
        ...(o.ref !== undefined ? { ref: o.ref } : {}),
        ...(refTitle !== undefined ? { refTitle } : {}),
        ...(o.locked ? { locked: true } : {}),
        rev: o.rev,
        createdBy: o.createdBy,
        updatedBy: o.updatedBy,
      };
    });

    const pageIds = new Set(page.map(o => o.id));
    const edgesOut = edgesAll
      .filter(e => pageIds.has(e.from) || pageIds.has(e.to))
      .map(e => ({
        id: e.id,
        from: aliasById.get(e.from) ?? e.from,
        to: aliasById.get(e.to) ?? e.to,
        ...(e.label ? { label: e.label } : {}),
        ...(e.route ? { route: e.route } : {}),
      }));

    let summaryObj: CanvasSemanticReadResult['summary'];
    if (options.summary) {
      const byKind: Record<string, number> = {};
      const termFreq = new Map<string, number>();
      for (const o of state.objects.values()) {
        if (o.deleted) continue;
        byKind[o.type] = (byKind[o.type] ?? 0) + 1;
        const raw = `${o.title ?? ''} ${o.text ?? ''}`.toLowerCase();
        for (const token of raw.split(/[^a-z0-9_-]+/)) {
          if (token.length < 3) continue;
          termFreq.set(token, (termFreq.get(token) ?? 0) + 1);
        }
      }
      const frequentTerms = [...termFreq.entries()]
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
        .slice(0, 15)
        .map(([term, count]) => ({ term, count }));
      summaryObj = {
        totalObjects: state.liveCount,
        byKind,
        frames: framesList,
        frequentTerms,
      };
    }

    return {
      roomId: this.roomId,
      canvasId: options.canvasId,
      title: state.title,
      rev: state.rev,
      untrusted: true,
      objects: options.summary ? [] : objectsOut,
      edges: options.summary ? [] : edgesOut,
      frames: framesList,
      ...(summaryObj ? { summary: summaryObj } : {}),
      ...(nextCursor && !options.summary ? { nextCursor } : {}),
    };
  }

  async history(options: { canvasId: string; limit?: number; before?: string }): Promise<CanvasCommitSummary[]> {
    const cache = await this.ensureHydrated(options.canvasId);
    const limit = Math.max(1, Math.min(200, options.limit ?? 20));
    let list = cache.commits;
    if (options.before) {
      const idx = list.findIndex(c => c.commitId === options.before);
      if (idx >= 0) list = list.slice(idx + 1);
    }
    return list.slice(0, limit);
  }

  async createCanvas(options: {
    canvasId?: string;
    salt?: string;
    title?: string;
    requestId?: string;
  }): Promise<CanvasWriteResult> {
    return this.serialize(async () => {
      const gesture = options.requestId ?? crypto.randomUUID().toLowerCase();
      let canvasId: string;
      let salt: string;
      if (options.canvasId) {
        const rawId = options.canvasId.toLowerCase();
        if (!LOWER_UUID.test(rawId)) {
          throw new CanvasError('CANVAS_INVALID_REQUEST', 'Invalid canvasId UUID.', 400);
        }
        if (options.salt && verifyCreatorBoundCanvasId(rawId, this.selfMemberId, options.salt)) {
          canvasId = rawId;
          salt = options.salt;
        } else {
          // R3-N1: Never create an ownerless canvas; derive a deterministic creator-bound ID using the passed UUID as salt!
          salt = `explicit:${rawId}`;
          canvasId = deriveCreatorBoundCanvasId(this.selfMemberId, salt);
        }
      } else {
        salt = options.salt ?? `${gesture}:canvas`;
        canvasId = deriveCreatorBoundCanvasId(this.selfMemberId, salt);
      }
      if (!LOWER_UUID.test(canvasId)) {
        throw new CanvasError('CANVAS_INVALID_REQUEST', 'Invalid canvasId UUID.', 400);
      }
      const subs: CanvasSubOp[] = [
        {
          t: 'canvas',
          salt,
          set: {
            title: (options.title ?? '').slice(0, CANVAS_MAX_TITLE_CHARS),
            archived: false,
          },
        },
      ];
      const res = await this.emitGesture({
        canvasId,
        subs,
        gesture,
        emitCommit: true,
        commitCounts: { added: 0, changed: 1, removed: 0 },
        commitSummary: options.title ? `Created canvas "${options.title.slice(0, 60)}"` : 'Created canvas',
      });
      return {
        canvasId,
        gesture,
        rev: res.state.rev,
        createdIds: [],
        updatedIds: [],
        deletedIds: [],
        outbound: res.outbound,
        commit: res.commit,
        ...(res.warning ? { warning: res.warning } : {}),
      };
    });
  }

  async addObject(options: {
    canvasId: string;
    kind: CanvasObjectType;
    text?: string;
    title?: string;
    ref?: string;
    shape?: CanvasShapeKind;
    color?: CanvasColorPreset;
    textSize?: CanvasTextSize;
    inFrame?: string;
    near?: string;
    side?: 'right' | 'below';
    at?: readonly [number, number];
    w?: number;
    h?: number;
    lang?: string;
    requestId: string;
    dryRun?: boolean;
  }): Promise<CanvasWriteResult> {
    return this.serialize(async () => {
      const cache = await this.ensureHydrated(options.canvasId);
      const { state } = cache;

      // Enforce hard canvas object limit & per-member live object cap (`01` §10).
      if (state.totalCount >= CANVAS_HARD_OBJECTS) {
        throw new CanvasError('CANVAS_LIMIT_EXCEEDED', `Canvas reached hard limit of ${CANVAS_HARD_OBJECTS} objects.`, 400);
      }
      const myLive = [...state.objects.values()].filter(o => !o.deleted && o.createdBy === this.selfMemberId).length;
      const memberCap = this.selfRole === 'agent' ? CANVAS_MAX_LIVE_PER_AGENT : CANVAS_MAX_LIVE_PER_HUMAN;
      if (myLive >= memberCap) {
        throw new CanvasError('CANVAS_LIMIT_EXCEEDED', `Member reached live object limit (${memberCap}) on this canvas.`, 400);
      }

      if (options.kind === 'card') {
        if (!isValidCardRef(options.ref)) {
          throw new CanvasError('CANVAS_INVALID_REQUEST', 'Card requires a valid --ref (e.g. task:<uuid>).', 400);
        }
      }

      const salt = this.selfRole === 'agent'
        ? `${options.requestId.toLowerCase()}:0`
        : crypto.randomUUID().toLowerCase();
      const id = deriveCreatorBoundObjectId(this.selfMemberId, salt);

      const dim = objectDimensions({ type: options.kind, w: options.w, h: options.h });
      let parent = options.inFrame ?? CANVAS_ROOT_PARENT_ID;
      let x: number;
      let y: number;

      if (options.at) {
        x = normalizeCoord(options.at[0]);
        y = normalizeCoord(options.at[1]);
      } else {
        const auto = computeAutoPlacement(state, {
          parentId: options.inFrame,
          nearObjectId: options.near,
          side: options.side,
          width: dim.w,
          height: dim.h,
          lastPlacement: this.lastPlacement.get(options.canvasId),
        });
        parent = auto.parentId;
        x = auto.x;
        y = auto.y;
      }

      const siblings = state.childrenByParent.get(parent) ?? [];
      const zKey = safeZAfterSiblings(siblings, state.objects);

      const setBag: Partial<CanvasRegisters> = {
        size: { w: normalizeSize(dim.w), h: normalizeSize(dim.h) },
        ...(options.color ? { color: options.color } : {}),
        ...(options.textSize ? { textSize: options.textSize } : {}),
        ...(options.kind === 'shape' ? { shape: options.shape ?? 'rect' } : {}),
        ...(options.title !== undefined ? { title: options.title.slice(0, CANVAS_MAX_TITLE_CHARS) } : {}),
        ...(options.ref !== undefined ? { ref: options.ref } : {}),
        ...(options.lang !== undefined ? { lang: options.lang } : {}),
      };

      const subs: CanvasSubOp[] = [
        {
          t: 'new',
          id,
          salt,
          type: options.kind,
          parent,
          z: zKey,
          x,
          y,
          set: setBag,
        },
      ];

      if (options.text && isTextBearingObjectType(options.kind)) {
        this.validateCanvasTextWrite(cache, options.kind, undefined, options.text);
        subs.push({
          t: 'text',
          id,
          counterStart: 0,
          ops: [{ t: 'ins', parent: null, side: 'R', rightOrigin: null, text: options.text }],
        });
      }

      if (options.dryRun) {
        return {
          canvasId: options.canvasId,
          gesture: options.requestId,
          rev: state.rev,
          createdIds: [id],
          updatedIds: [],
          deletedIds: [],
          outbound: [],
          dryRun: true,
        };
      }

      this.lastPlacement.set(options.canvasId, { parentId: parent, x, y, w: dim.w, h: dim.h });

      const res = await this.emitGesture({
        canvasId: options.canvasId,
        subs,
        gesture: options.requestId,
        emitCommit: this.selfRole === 'agent',
        commitCounts: { added: 1, changed: 0, removed: 0 },
        commitSummary: `Added ${options.kind}`,
      });

      return {
        canvasId: options.canvasId,
        gesture: options.requestId,
        rev: res.state.rev,
        createdIds: [id],
        updatedIds: [],
        deletedIds: [],
        outbound: res.outbound,
        commit: res.commit,
        ...(res.warning ? { warning: res.warning } : {}),
      };
    });
  }

  async updateObject(options: {
    canvasId: string;
    objectId: string;
    baseRev?: string;
    text?: string;
    title?: string;
    color?: CanvasColorPreset;
    textSize?: CanvasTextSize;
    moveTo?: string;
    at?: readonly [number, number];
    w?: number;
    h?: number;
    locked?: boolean;
    requestId: string;
    dryRun?: boolean;
  }): Promise<CanvasWriteResult> {
    return this.serialize(async () => {
      const cache = await this.ensureHydrated(options.canvasId);
      const obj = cache.state.objects.get(options.objectId);
      if (!obj || obj.deleted) {
        throw new CanvasError('CANVAS_OBJECT_NOT_FOUND', `Canvas object ${options.objectId} not found.`, 404);
      }

      // Check `--base-rev` conflict (`03` §9.2).
      if (options.baseRev !== undefined && options.baseRev !== obj.rev) {
        throw new CanvasError(
          'CANVAS_CONFLICT',
          `Object ${options.objectId} changed since ${options.baseRev} (current rev: ${obj.rev}). Re-read the canvas before retrying.`,
          409,
          { currentRev: obj.rev, baseRev: options.baseRev },
        );
      }

      // Enforce bridge-side authorship rules before signing (receiver fold also enforces independently!).
      const isOtherAuthor = obj.createdBy !== this.selfMemberId;
      if (this.selfRole === 'agent') {
        if (isOtherAuthor) {
          const writesAuthorField =
            options.text !== undefined
            || options.title !== undefined
            || options.color !== undefined
            || options.textSize !== undefined
            || options.w !== undefined
            || options.h !== undefined
            || options.locked !== undefined;
          if (writesAuthorField) {
            throw new CanvasError(
              'CANVAS_FORBIDDEN',
              'Agents cannot modify text, title, colour, size, or lock state of another member\'s object.',
              403,
            );
          }
        }
        if (obj.locked && (options.moveTo !== undefined || options.at !== undefined)) {
          throw new CanvasError('CANVAS_FORBIDDEN', 'Agents cannot move a locked object.', 403);
        }
      }

      const subs: CanvasSubOp[] = [];
      const targetParent = options.moveTo ?? obj.parent;
      const targetX = options.at ? normalizeCoord(options.at[0]) : obj.x;
      const targetY = options.at ? normalizeCoord(options.at[1]) : obj.y;

      if (options.moveTo !== undefined && options.moveTo !== obj.parent) {
        const siblings = cache.state.childrenByParent.get(targetParent) ?? [];
        const zKey = safeZAfterSiblings(siblings, cache.state.objects);
        subs.push({ t: 'move', id: obj.id, parent: targetParent, x: targetX, y: targetY, z: zKey });
      } else if (options.at !== undefined) {
        subs.push({ t: 'set', id: obj.id, set: { pos: { parent: obj.parent, x: targetX, y: targetY } } });
      }

      const setBag: Partial<CanvasRegisters> = {};
      if (options.title !== undefined) setBag.title = options.title.slice(0, CANVAS_MAX_TITLE_CHARS);
      if (options.color !== undefined) setBag.color = options.color;
      if (options.textSize !== undefined) setBag.textSize = options.textSize;
      if (options.w !== undefined || options.h !== undefined) {
        setBag.size = {
          w: normalizeSize(options.w ?? obj.w ?? 200),
          h: normalizeSize(options.h ?? obj.h ?? 120),
        };
      }
      if (options.locked !== undefined) setBag.locked = options.locked;
      if (Object.keys(setBag).length > 0) {
        subs.push({ t: 'set', id: obj.id, set: setBag });
      }

      if (options.text !== undefined && isTextBearingObjectType(obj.type)) {
        this.validateCanvasTextWrite(cache, obj.type, obj.id, options.text);
        const planned = planTextReplaceSubOps(cache.textDocs.get(obj.id), obj.id, options.text, this.selfDeviceId);
        if (planned) {
          subs.push({ t: 'text', id: obj.id, counterStart: planned.counterStart, ops: planned.ops });
        }
      }

      if (options.dryRun) {
        return {
          canvasId: options.canvasId,
          gesture: options.requestId,
          rev: cache.state.rev,
          createdIds: [],
          updatedIds: subs.length > 0 ? [obj.id] : [],
          deletedIds: [],
          outbound: [],
          dryRun: true,
        };
      }

      const res = await this.emitGesture({
        canvasId: options.canvasId,
        subs,
        gesture: options.requestId,
        basis: options.baseRev ? { [obj.id]: options.baseRev } : undefined,
        emitCommit: this.selfRole === 'agent',
        commitCounts: { added: 0, changed: 1, removed: 0 },
        commitSummary: `Updated ${obj.type}`,
      });

      return {
        canvasId: options.canvasId,
        gesture: options.requestId,
        rev: res.state.rev,
        createdIds: [],
        updatedIds: [obj.id],
        deletedIds: [],
        outbound: res.outbound,
        commit: res.commit,
        ...(res.warning ? { warning: res.warning } : {}),
      };
    });
  }

  async connectObjects(options: {
    canvasId: string;
    fromId: string;
    toId: string;
    label?: string;
    route?: CanvasConnectorRoute;
    heads?: CanvasConnectorHeads;
    color?: CanvasColorPreset;
    requestId: string;
    dryRun?: boolean;
  }): Promise<CanvasWriteResult> {
    return this.serialize(async () => {
      const cache = await this.ensureHydrated(options.canvasId);
      const fromObj = cache.state.objects.get(options.fromId);
      const toObj = cache.state.objects.get(options.toId);
      if (!fromObj || fromObj.deleted || !toObj || toObj.deleted) {
        throw new CanvasError('CANVAS_OBJECT_NOT_FOUND', 'Both --from and --to objects must exist and be live.', 404);
      }

      const salt = this.selfRole === 'agent'
        ? `${options.requestId.toLowerCase()}:0`
        : crypto.randomUUID().toLowerCase();
      const id = deriveCreatorBoundObjectId(this.selfMemberId, salt);

      const parent = lowestCommonContainer(fromObj.id, toObj.id, cache.state.objects);
      const siblings = cache.state.childrenByParent.get(parent) ?? [];
      const zKey = safeZAfterSiblings(siblings, cache.state.objects);

      const subs: CanvasSubOp[] = [
        {
          t: 'new',
          id,
          salt,
          type: 'connector',
          parent,
          z: zKey,
          x: 0,
          y: 0,
          set: {
            from: { obj: fromObj.id, anchor: 'auto', at: [fromObj.worldX, fromObj.worldY] },
            to: { obj: toObj.id, anchor: 'auto', at: [toObj.worldX, toObj.worldY] },
            route: options.route ?? 'straight',
            heads: options.heads ?? 'end',
            ...(options.color ? { color: options.color } : {}),
          },
        },
      ];

      if (options.label) {
        this.validateCanvasTextWrite(cache, 'connector', undefined, options.label);
        subs.push({
          t: 'text',
          id,
          counterStart: 0,
          ops: [{ t: 'ins', parent: null, side: 'R', rightOrigin: null, text: options.label }],
        });
      }

      if (options.dryRun) {
        return {
          canvasId: options.canvasId,
          gesture: options.requestId,
          rev: cache.state.rev,
          createdIds: [id],
          updatedIds: [],
          deletedIds: [],
          outbound: [],
          dryRun: true,
        };
      }

      const res = await this.emitGesture({
        canvasId: options.canvasId,
        subs,
        gesture: options.requestId,
        emitCommit: this.selfRole === 'agent',
        commitCounts: { added: 1, changed: 0, removed: 0 },
        commitSummary: 'Connected objects',
      });

      return {
        canvasId: options.canvasId,
        gesture: options.requestId,
        rev: res.state.rev,
        createdIds: [id],
        updatedIds: [],
        deletedIds: [],
        outbound: res.outbound,
        commit: res.commit,
        ...(res.warning ? { warning: res.warning } : {}),
      };
    });
  }

  async groupObjects(options: {
    canvasId: string;
    objectIds: readonly string[];
    frameTitle?: string;
    asGroup?: boolean;
    color?: CanvasColorPreset;
    addressedByHuman?: boolean;
    requestId: string;
    dryRun?: boolean;
  }): Promise<CanvasWriteResult> {
    return this.serialize(async () => {
      const cache = await this.ensureHydrated(options.canvasId);
      const targets: CanvasObjectState[] = [];
      for (const id of new Set(options.objectIds)) {
        const o = cache.state.objects.get(id);
        if (o && !o.deleted && o.type !== 'connector') targets.push(o);
      }
      if (targets.length === 0) {
        throw new CanvasError('CANVAS_OBJECT_NOT_FOUND', 'No live objects found to group.', 404);
      }

      const callCap = options.addressedByHuman ? CANVAS_AGENT_CALL_CAP_ADDRESSED : CANVAS_AGENT_CALL_CAP_DEFAULT;
      if (this.selfRole === 'agent') {
        const othersCount = targets.filter(o => o.createdBy !== this.selfMemberId).length;
        if (othersCount > callCap) {
          throw new CanvasError(
            'CANVAS_LIMIT_EXCEEDED',
            `Agent per-call cap exceeded (${othersCount} > ${callCap} other-member objects).`,
            400,
          );
        }
      }

      const movable = this.selfRole === 'agent' ? targets.filter(o => !o.locked) : targets;
      if (movable.length === 0) {
        throw new CanvasError('CANVAS_FORBIDDEN', 'All target objects are locked.', 403);
      }

      const padding = 36;
      const headerH = options.asGroup ? 0 : 44;
      const minX = Math.min(...movable.map(o => o.worldX));
      const minY = Math.min(...movable.map(o => o.worldY));
      const maxX = Math.max(...movable.map(o => o.worldX + objectDimensions(o).w));
      const maxY = Math.max(...movable.map(o => o.worldY + objectDimensions(o).h));

      const containerX = normalizeCoord(minX - padding);
      const containerY = normalizeCoord(minY - padding - headerH);
      const containerW = normalizeSize(maxX - minX + padding * 2);
      const containerH = normalizeSize(maxY - minY + padding * 2 + headerH);

      const containerSalt = this.selfRole === 'agent'
        ? `${options.requestId.toLowerCase()}:0`
        : crypto.randomUUID().toLowerCase();
      const containerId = deriveCreatorBoundObjectId(this.selfMemberId, containerSalt);

      const rootSiblings = cache.state.childrenByParent.get(CANVAS_ROOT_PARENT_ID) ?? [];
      const containerZ = safeZBeforeSiblings(rootSiblings, cache.state.objects);

      const subs: CanvasSubOp[] = [
        {
          t: 'new',
          id: containerId,
          salt: containerSalt,
          type: options.asGroup ? 'group' : 'frame',
          parent: CANVAS_ROOT_PARENT_ID,
          z: containerZ,
          x: containerX,
          y: containerY,
          set: options.asGroup
            ? {}
            : {
                size: { w: containerW, h: containerH },
                ...(options.frameTitle !== undefined ? { title: options.frameTitle.slice(0, CANVAS_MAX_TITLE_CHARS) } : {}),
                ...(options.color ? { color: options.color } : {}),
              },
        },
      ];

      const basis: Record<string, string> = {};
      let prevZ: string | null = null;
      for (const obj of movable) {
        const z = generateKeyBetween(prevZ, null);
        prevZ = z;
        subs.push({
          t: 'move',
          id: obj.id,
          parent: containerId,
          x: normalizeCoord(obj.worldX - containerX),
          y: normalizeCoord(obj.worldY - containerY),
          z,
        });
        basis[obj.id] = obj.rev;
      }

      if (options.dryRun) {
        return {
          canvasId: options.canvasId,
          gesture: options.requestId,
          rev: cache.state.rev,
          createdIds: [containerId],
          updatedIds: movable.map(o => o.id),
          deletedIds: [],
          outbound: [],
          dryRun: true,
        };
      }

      const res = await this.emitGesture({
        canvasId: options.canvasId,
        subs,
        gesture: options.requestId,
        basis: this.selfRole === 'agent' ? basis : undefined,
        emitCommit: this.selfRole === 'agent',
        commitCounts: { added: 1, changed: movable.length, removed: 0 },
        commitSummary: options.asGroup ? `Grouped ${movable.length} objects` : `Framed ${movable.length} objects`,
      });

      return {
        canvasId: options.canvasId,
        gesture: options.requestId,
        rev: res.state.rev,
        createdIds: [containerId],
        updatedIds: movable.map(o => o.id),
        deletedIds: [],
        outbound: res.outbound,
        commit: res.commit,
        ...(res.warning ? { warning: res.warning } : {}),
      };
    });
  }

  async layoutObjects(options: {
    canvasId: string;
    frameId?: string;
    objectIds?: readonly string[];
    algorithm: LayoutAlgorithm;
    direction?: LayoutDirection;
    addressedByHuman?: boolean;
    requestId: string;
    dryRun?: boolean;
  }): Promise<CanvasWriteResult> {
    return this.serialize(async () => {
      const cache = await this.ensureHydrated(options.canvasId);
      const cooldownKey = `${options.canvasId}:${options.frameId ?? 'root'}`;
      const at = this.now();
      const lastRun = this.lastLayoutAt.get(cooldownKey);
      if (!options.dryRun && lastRun !== undefined && at - lastRun < CANVAS_LAYOUT_MIN_INTERVAL_MS) {
        throw new CanvasError(
          'CANVAS_COOLDOWN',
          `Layout cooldown active (${CANVAS_LAYOUT_MIN_INTERVAL_MS / 1000}s per frame).`,
          429,
        );
      }

      const computed = computeCanvasLayout(cache.state, {
        frameId: options.frameId,
        objectIds: options.objectIds,
        algorithm: options.algorithm,
        direction: options.direction,
        nowMs: at,
      });

      const callCap = options.addressedByHuman ? CANVAS_AGENT_CALL_CAP_ADDRESSED : CANVAS_AGENT_CALL_CAP_DEFAULT;
      if (this.selfRole === 'agent') {
        const othersCount = computed.placements.filter(
          p => cache.state.objects.get(p.id)?.createdBy !== this.selfMemberId,
        ).length;
        if (othersCount > callCap) {
          throw new CanvasError(
            'CANVAS_LIMIT_EXCEEDED',
            `Agent layout per-call cap exceeded (${othersCount} > ${callCap} other-member objects).`,
            400,
          );
        }
      }

      const subs: CanvasSubOp[] = [];
      const basis: Record<string, string> = {};
      for (const p of computed.placements) {
        const obj = cache.state.objects.get(p.id)!;
        subs.push({ t: 'set', id: p.id, set: { pos: { parent: p.parent, x: p.x, y: p.y } } });
        basis[p.id] = obj.rev;
      }

      if (options.dryRun) {
        return {
          canvasId: options.canvasId,
          gesture: options.requestId,
          rev: cache.state.rev,
          createdIds: [],
          updatedIds: computed.placements.map(p => p.id),
          deletedIds: [],
          outbound: [],
          dryRun: true,
          skippedLockedOrRecent: computed.skippedLockedOrRecent,
        };
      }

      this.lastLayoutAt.set(cooldownKey, at);

      const res = await this.emitGesture({
        canvasId: options.canvasId,
        subs,
        gesture: options.requestId,
        basis: this.selfRole === 'agent' ? basis : undefined,
        emitCommit: true,
        commitCounts: { added: 0, changed: computed.placements.length, removed: 0 },
        commitSummary: `Laid out ${computed.placements.length} objects (${options.algorithm})`,
      });

      return {
        canvasId: options.canvasId,
        gesture: options.requestId,
        rev: res.state.rev,
        createdIds: [],
        updatedIds: computed.placements.map(p => p.id),
        deletedIds: [],
        outbound: res.outbound,
        commit: res.commit,
        skippedLockedOrRecent: computed.skippedLockedOrRecent,
        ...(res.warning ? { warning: res.warning } : {}),
      };
    });
  }

  async annotateObject(options: {
    canvasId: string;
    objectId: string;
    text: string;
    color?: CanvasColorPreset;
    requestId: string;
    dryRun?: boolean;
  }): Promise<CanvasWriteResult> {
    return this.serialize(async () => {
      const cache = await this.ensureHydrated(options.canvasId);
      const target = cache.state.objects.get(options.objectId);
      if (!target || target.deleted) {
        throw new CanvasError('CANVAS_OBJECT_NOT_FOUND', `Target object ${options.objectId} not found.`, 404);
      }

      this.validateCanvasTextWrite(cache, 'note', undefined, options.text);

      const noteSalt = this.selfRole === 'agent'
        ? `${options.requestId.toLowerCase()}:0`
        : crypto.randomUUID().toLowerCase();
      const connSalt = this.selfRole === 'agent'
        ? `${options.requestId.toLowerCase()}:1`
        : crypto.randomUUID().toLowerCase();
      const noteId = deriveCreatorBoundObjectId(this.selfMemberId, noteSalt);
      const connId = deriveCreatorBoundObjectId(this.selfMemberId, connSalt);

      const dim = objectDimensions({ type: 'note' });
      const placement = computeAutoPlacement(cache.state, {
        parentId: target.parent,
        nearObjectId: target.id,
        side: 'right',
        width: dim.w,
        height: dim.h,
      });

      const siblings = cache.state.childrenByParent.get(placement.parentId) ?? [];
      const noteZ = safeZAfterSiblings(siblings, cache.state.objects);
      const connZ = generateKeyBetween(noteZ, null);

      const subs: CanvasSubOp[] = [
        {
          t: 'new',
          id: noteId,
          salt: noteSalt,
          type: 'note',
          parent: placement.parentId,
          z: noteZ,
          x: placement.x,
          y: placement.y,
          set: {
            size: { w: dim.w, h: dim.h },
            color: options.color ?? 'amber',
          },
        },
        {
          t: 'text',
          id: noteId,
          counterStart: 0,
          ops: [{ t: 'ins', parent: null, side: 'R', rightOrigin: null, text: options.text }],
        },
        {
          t: 'new',
          id: connId,
          salt: connSalt,
          type: 'connector',
          parent: placement.parentId,
          z: connZ,
          x: 0,
          y: 0,
          set: {
            from: { obj: noteId, anchor: 'auto', at: [placement.x, placement.y] },
            to: { obj: target.id, anchor: 'auto', at: [target.worldX, target.worldY] },
            route: 'straight',
            heads: 'end',
          },
        },
      ];

      if (options.dryRun) {
        return {
          canvasId: options.canvasId,
          gesture: options.requestId,
          rev: cache.state.rev,
          createdIds: [noteId, connId],
          updatedIds: [],
          deletedIds: [],
          outbound: [],
          dryRun: true,
        };
      }

      const res = await this.emitGesture({
        canvasId: options.canvasId,
        subs,
        gesture: options.requestId,
        emitCommit: this.selfRole === 'agent',
        commitCounts: { added: 2, changed: 0, removed: 0 },
        commitSummary: 'Annotated object',
      });

      return {
        canvasId: options.canvasId,
        gesture: options.requestId,
        rev: res.state.rev,
        createdIds: [noteId, connId],
        updatedIds: [],
        deletedIds: [],
        outbound: res.outbound,
        commit: res.commit,
        ...(res.warning ? { warning: res.warning } : {}),
      };
    });
  }

  async deleteObjects(options: {
    canvasId: string;
    objectIds: readonly string[];
    requestId: string;
    dryRun?: boolean;
  }): Promise<CanvasWriteResult> {
    return this.serialize(async () => {
      const cache = await this.ensureHydrated(options.canvasId);
      const uniqueIds = [...new Set(options.objectIds)];
      if (this.selfRole === 'agent' && uniqueIds.length > CANVAS_AGENT_DELETE_CAP) {
        throw new CanvasError(
          'CANVAS_LIMIT_EXCEEDED',
          `Agents may delete at most ${CANVAS_AGENT_DELETE_CAP} objects per call.`,
          400,
        );
      }

      const subs: CanvasSubOp[] = [];
      const deletedIds: string[] = [];
      for (const id of uniqueIds) {
        const obj = cache.state.objects.get(id);
        if (!obj || obj.deleted) continue;
        if (this.selfRole === 'agent' && obj.createdBy !== this.selfMemberId) {
          throw new CanvasError(
            'CANVAS_FORBIDDEN',
            `Agents may only delete objects they created (object ${id} belongs to another member).`,
            403,
          );
        }
        subs.push({ t: 'del', id });
        deletedIds.push(id);
      }

      if (options.dryRun) {
        return {
          canvasId: options.canvasId,
          gesture: options.requestId,
          rev: cache.state.rev,
          createdIds: [],
          updatedIds: [],
          deletedIds,
          outbound: [],
          dryRun: true,
        };
      }

      const res = await this.emitGesture({
        canvasId: options.canvasId,
        subs,
        gesture: options.requestId,
        emitCommit: this.selfRole === 'agent',
        commitCounts: { added: 0, changed: 0, removed: deletedIds.length },
        commitSummary: `Deleted ${deletedIds.length} objects`,
      });

      return {
        canvasId: options.canvasId,
        gesture: options.requestId,
        rev: res.state.rev,
        createdIds: [],
        updatedIds: [],
        deletedIds,
        outbound: res.outbound,
        commit: res.commit,
        ...(res.warning ? { warning: res.warning } : {}),
      };
    });
  }

  /** Rebalances siblings inside `parentId` when any z-key nears the 64-char cap (`01` §5.1). */
  async rebalanceZIfNeeded(canvasId: string, parentId: string, requestId: string): Promise<CanvasWriteResult | null> {
    return this.serialize(async () => {
      const cache = await this.ensureHydrated(canvasId);
      const kids = cache.state.childrenByParent.get(parentId) ?? [];
      const needsIt = kids.some(id => {
        const o = cache.state.objects.get(id);
        return o && needsZRebalance(o.zKey);
      });
      if (!needsIt) return null;
      const rebalanced = rebalanceSiblingKeys(kids);
      const subs: CanvasSubOp[] = [];
      for (const [id, key] of rebalanced) {
        subs.push({ t: 'set', id, set: { z: { parent: parentId, key } } });
      }
      const res = await this.emitGesture({
        canvasId,
        subs,
        gesture: requestId,
      });
      return {
        canvasId,
        gesture: requestId,
        rev: res.state.rev,
        createdIds: [],
        updatedIds: [...rebalanced.keys()],
        deletedIds: [],
        outbound: res.outbound,
      };
    });
  }

  /** Reverts a single agent gesture in one step while preserving subsequent human edits (`01` §7.4, R2-N1, R3-N2). */
  async revertAgentGesture(options: {
    canvasId: string;
    agentGestureId: string;
    agentMemberId: string;
    requestId: string;
  }): Promise<CanvasWriteResult & { someKept: boolean; keptByMembers: string[] }> {
    if (!options.agentMemberId || !LOWER_UUID.test(options.agentMemberId.toLowerCase())) {
      throw new CanvasError('CANVAS_INVALID_REQUEST', 'revertAgentGesture requires an explicit agentMemberId UUID.', 400);
    }
    return this.serialize(async () => {
      const cache = await this.ensureHydrated(options.canvasId);
      const compiled = buildRevertAgentGesture(
        options.canvasId,
        cache.ops,
        options.agentGestureId,
        this.selfDeviceId,
        options.requestId,
        options.agentMemberId.toLowerCase(),
      );
      const res = await this.emitGesture({
        canvasId: options.canvasId,
        subs: compiled.subs,
        gesture: options.requestId,
        emitCommit: true,
        commitSummary: `Reverted agent batch ${options.agentGestureId.slice(0, 8)}`,
      });
      return {
        canvasId: options.canvasId,
        gesture: options.requestId,
        rev: res.state.rev,
        createdIds: [],
        updatedIds: [],
        deletedIds: [],
        outbound: res.outbound,
        commit: res.commit,
        someKept: compiled.someKept,
        keptByMembers: compiled.keptByMembers,
      };
    });
  }

  /** Restores canvas state to a prior commit's frontier via forward compensating ops (`01` §7.4). */
  async revertToCommit(options: {
    canvasId: string;
    commitId: string;
    requestId: string;
  }): Promise<CanvasWriteResult> {
    return this.serialize(async () => {
      const cache = await this.ensureHydrated(options.canvasId);
      const commit = cache.commits.find(c => c.commitId === options.commitId);
      if (!commit) {
        throw new CanvasError('CANVAS_NOT_FOUND', `Commit ${options.commitId} not found.`, 404);
      }
      const { subs, counts } = buildRevertToFrontierGesture(
        options.canvasId,
        cache.ops,
        commit.frontier,
        this.selfDeviceId,
      );
      const res = await this.emitGesture({
        canvasId: options.canvasId,
        subs,
        gesture: options.requestId,
        emitCommit: true,
        commitCounts: counts,
        revertsCommit: commit.commitId,
        commitSummary: `Restored version ${commit.commitId.slice(0, 8)}`,
      });
      return {
        canvasId: options.canvasId,
        gesture: options.requestId,
        rev: res.state.rev,
        createdIds: [],
        updatedIds: [],
        deletedIds: [],
        outbound: res.outbound,
        commit: res.commit,
      };
    });
  }
}
