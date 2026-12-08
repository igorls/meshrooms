/**
 * File-Mailbox RPC Schema & Symlink-Hardened Helpers for Room VFS (`server/vfs-rpc.ts`).
 *
 * Bridges sandboxed CLI / MCP commands (`vfs-list`, `vfs-read`, `vfs-write`, `vfs-patch`,
 * `vfs-history`, `vfs-diff`, `vfs-revert`, `vfs-delete`, `vfs-changes`) to the single
 * persistent `VfsRoomEngine` owned by `runBridge` without letting sandboxed harnesses touch
 * `identity.json` or the WormDB/VFS store directly. The desktop app's page reaches its person
 * device's engine the same way, through the daemon's local API (server/local-api.ts), with the
 * page ops (`vfs-state`, `vfs-doc`, `vfs-upsert`, `vfs-remove`, `vfs-restore`): the engine calls a
 * browser's own Documents panel makes (src/browser/vfs-browser.ts), so both behave alike.
 *
 * - Read queries land in `<roomDir>/outbox/q-<id>.json` (`0o600`, atomic temp + rename).
 * - Mutations land in `<roomDir>/outbox/<ts>-<requestId>.json` (`0o600`, atomic temp + rename).
 * - Ephemeral replies land in `<roomDir>/live/vfs-reply/<id>.json` (`0o600`, atomic symlink-
 *   replacing write), are read with `lstatSync().isFile()` + `O_NOFOLLOW`, and are unlinked
 *   immediately in `finally` so zero plaintext rests on disk.
 * - `sweepStaleVfsRpcReplies` purges orphaned reply files and stale `q-*.json` queries older
 *   than 30 seconds (and removes any planted symlinks without following them).
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { VfsError, type VfsErrorCode } from '../src/browser/vfs/constants.ts';
import type {
  VfsChangeEvent,
  VfsDeleteResult,
  VfsDiffResult,
  VfsDocSummary,
  VfsEpochState,
  VfsHistoryEntry,
  VfsPatchResult,
  VfsReadDocResult,
  VfsRevertResult,
  VfsWriteResult,
} from '../src/browser/vfs/engine.ts';
import type { VfsEditHunk } from '../src/browser/vfs/patch.ts';
import { whileBusy } from './agent-install.ts';
import { ensureSafeDir, prepareBaseDir, syncDirectory } from './persistence/vfs-bunfile.ts';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const VFS_RPC_OUTBOX_DIR = 'outbox';
export const VFS_RPC_LIVE_DIR = 'live';
export const VFS_RPC_REPLY_DIR = 'vfs-reply';

export const VFS_RPC_DEFAULT_TIMEOUT_MS = 10_000;
export const VFS_RPC_DEFAULT_POLL_MS = 25;
export const VFS_RPC_STALE_MAX_AGE_MS = 30_000;
/** Default bounded TTL for queued VFS mutations before runner expiry (F3). */
export const VFS_RPC_DEFAULT_MUTATION_TTL_MS = 60_000;
export const VFS_RPC_MIN_MUTATION_TTL_MS = 15_000;
export const VFS_RPC_MAX_MUTATION_TTL_MS = 120_000;
/** Grace period before sweeping crashed atomic `*.tmp` files in `outbox/` and `live/vfs-reply/` (F7). */
export const VFS_RPC_TMP_SWEEP_AGE_MS = 60_000;

/** Default page size for `vfs-read` (64 KiB UTF-8). */
export const VFS_RPC_DEFAULT_READ_LIMIT = 65_536;
/** Hard upper bound per `vfs-read` page (256 KiB UTF-8). */
export const VFS_RPC_MAX_READ_LIMIT = 256 * 1024;
/** Default output byte cap for `vfs-diff` (256 KiB UTF-8, well below 4 MiB reply cap; F6). */
export const VFS_RPC_DEFAULT_DIFF_MAX_BYTES = 256 * 1024;
/** Hard output byte ceiling for `vfs-diff` (512 KiB UTF-8; F6). */
export const VFS_RPC_MAX_DIFF_BYTES = 512 * 1024;
/** Default and hard upper bound for `vfs-diff` context lines. */
export const VFS_RPC_DEFAULT_DIFF_CONTEXT_LINES = 3;
export const VFS_RPC_MAX_DIFF_CONTEXT_LINES = 20;
/** Default and hard upper bound for `vfs-history` entries returned in one reply. */
export const VFS_RPC_DEFAULT_HISTORY_LIMIT = 20;
export const VFS_RPC_MAX_HISTORY_LIMIT = 200;
/** Hard upper bound for reply JSON payload read by CLI (4 MiB). */
export const VFS_RPC_MAX_REPLY_BYTES = 4 * 1024 * 1024;
/** Hard upper bound for commit summaries and target strings in RPC envelopes. */
export const VFS_RPC_MAX_MESSAGE_CHARS = 512;
export const VFS_RPC_MAX_TARGET_CHARS = 512;
export const VFS_RPC_MAX_HUNKS = 64;

export const VFS_RPC_UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

// ---------------------------------------------------------------------------
// RPC Request & Reply Types
// ---------------------------------------------------------------------------

export type CanvasQueryOp = 'canvas-list' | 'canvas-read' | 'canvas-history';
export type CanvasMutationOp =
  | 'canvas-create'
  | 'canvas-add'
  | 'canvas-update'
  | 'canvas-connect'
  | 'canvas-group'
  | 'canvas-layout'
  | 'canvas-annotate'
  | 'canvas-delete';
export const CANVAS_QUERY_OPS: readonly CanvasQueryOp[] = ['canvas-list', 'canvas-read', 'canvas-history'];
export const CANVAS_MUTATION_OPS: readonly CanvasMutationOp[] = [
  'canvas-create',
  'canvas-add',
  'canvas-update',
  'canvas-connect',
  'canvas-group',
  'canvas-layout',
  'canvas-annotate',
  'canvas-delete',
];
export const isCanvasRpcOp = (op: unknown): op is CanvasQueryOp | CanvasMutationOp =>
  (CANVAS_QUERY_OPS as readonly unknown[]).includes(op) || (CANVAS_MUTATION_OPS as readonly unknown[]).includes(op);

export type VfsQueryOp = 'vfs-list' | 'vfs-read' | 'vfs-history' | 'vfs-diff' | 'vfs-changes' | VfsPageQueryOp | CanvasQueryOp;
export type VfsMutationOp = 'vfs-write' | 'vfs-patch' | 'vfs-revert' | 'vfs-delete' | VfsPageMutationOp | CanvasMutationOp;
/** The desktop page's ops (see the header): where the documents stand, and one whole document. */
export type VfsPageQueryOp = 'vfs-state' | 'vfs-doc';
/** The desktop page's changes, as `upsertDoc`, `deleteDoc` and `restoreDoc` make them in a browser. */
export type VfsPageMutationOp = 'vfs-upsert' | 'vfs-remove' | 'vfs-restore';
export const VFS_MUTATION_OPS: readonly VfsMutationOp[] = [
  'vfs-write', 'vfs-patch', 'vfs-revert', 'vfs-delete', 'vfs-upsert', 'vfs-remove', 'vfs-restore',
  ...CANVAS_MUTATION_OPS,
];
export const isVfsMutationOp = (op: unknown): op is VfsMutationOp => (VFS_MUTATION_OPS as readonly unknown[]).includes(op);
export type VfsRpcOp = VfsQueryOp | VfsMutationOp;
export type VfsRpcTargetKind = 'path' | 'nodeId';

export type VfsListRpc = {
  type: 'vfs-query';
  id: string;
  op: 'vfs-list';
  prefix?: string;
  includeDeleted?: boolean;
};

export type VfsReadRpc = {
  type: 'vfs-query';
  id: string;
  op: 'vfs-read';
  nodeIdOrPath: string;
  targetKind?: VfsRpcTargetKind;
  rev?: string;
  startLine?: number;
  endLine?: number;
  maxBytes?: number;
};

export type VfsHistoryRpc = {
  type: 'vfs-query';
  id: string;
  op: 'vfs-history';
  nodeIdOrPath: string;
  targetKind?: VfsRpcTargetKind;
  limit?: number;
  before?: string;
};

export type VfsDiffRpc = {
  type: 'vfs-query';
  id: string;
  op: 'vfs-diff';
  nodeIdOrPath: string;
  targetKind?: VfsRpcTargetKind;
  fromRev: string;
  toRev?: string;
  contextLines?: number;
  maxBytes?: number;
};

export type VfsChangesRpc = {
  type: 'vfs-query';
  id: string;
  op: 'vfs-changes';
  afterCursor?: number;
};

/** Where the room's documents stand: the active key epoch and the change feed's cursor. */
export type VfsStateRpc = {
  type: 'vfs-query';
  id: string;
  op: 'vfs-state';
};

/** One whole document (the engine's `readDoc`, deleted ones included), or an earlier revision with `rev`. */
export type VfsDocRpc = {
  type: 'vfs-query';
  id: string;
  op: 'vfs-doc';
  nodeIdOrPath: string;
  rev?: string;
};

export type CanvasListRpc = {
  type: 'vfs-query';
  id: string;
  op: 'canvas-list';
  includeArchived?: boolean;
  limit?: number;
  cursor?: string;
};

export type CanvasReadRpc = {
  type: 'vfs-query';
  id: string;
  op: 'canvas-read';
  canvasId: string;
  frameId?: string;
  nearObjectId?: string;
  kind?: string;
  limit?: number;
  cursor?: string;
  summary?: boolean;
};

export type CanvasHistoryRpc = {
  type: 'vfs-query';
  id: string;
  op: 'canvas-history';
  canvasId: string;
  limit?: number;
  before?: string;
};

export type VfsQueryRpc =
  | VfsListRpc
  | VfsReadRpc
  | VfsHistoryRpc
  | VfsDiffRpc
  | VfsChangesRpc
  | VfsStateRpc
  | VfsDocRpc
  | CanvasListRpc
  | CanvasReadRpc
  | CanvasHistoryRpc;

type VfsMutationTiming = {
  createdAt?: number;
  expiresAt?: number;
};

export type VfsWriteRpc = VfsMutationTiming & {
  type: 'vfs-mutation';
  id: string;
  op: 'vfs-write';
  nodeIdOrPath: string;
  targetKind?: VfsRpcTargetKind;
  content: string;
  baseRev?: string;
  createOnly?: boolean;
  summary?: string;
  replyTo?: string;
};

export type VfsPatchRpc = VfsMutationTiming & {
  type: 'vfs-mutation';
  id: string;
  op: 'vfs-patch';
  nodeIdOrPath: string;
  targetKind?: VfsRpcTargetKind;
  baseRev: string;
  edits: VfsEditHunk[];
  summary?: string;
  replyTo?: string;
};

export type VfsRevertRpc = VfsMutationTiming & {
  type: 'vfs-mutation';
  id: string;
  op: 'vfs-revert';
  nodeIdOrPath: string;
  targetKind?: VfsRpcTargetKind;
  toRev: string;
  baseRev: string;
  summary?: string;
  replyTo?: string;
};

export type VfsDeleteRpc = VfsMutationTiming & {
  type: 'vfs-mutation';
  id: string;
  op: 'vfs-delete';
  nodeIdOrPath: string;
  targetKind?: VfsRpcTargetKind;
  baseRev: string;
  summary?: string;
  replyTo?: string;
};

/** The whole text, as the engine's `upsertDoc`: only live documents count (see RoomVfsApi.write). */
export type VfsUpsertRpc = VfsMutationTiming & {
  type: 'vfs-mutation';
  id: string;
  op: 'vfs-upsert';
  nodeIdOrPath: string;
  content: string;
  baseRev?: string;
  createOnly?: boolean;
  summary?: string;
  replyTo?: string;
};

/** A soft delete, as the engine's `deleteDoc`. */
export type VfsRemoveRpc = VfsMutationTiming & {
  type: 'vfs-mutation';
  id: string;
  op: 'vfs-remove';
  nodeIdOrPath: string;
  summary?: string;
  replyTo?: string;
};

/** A deleted document back under its path, as the engine's `restoreDoc` (people only). */
export type VfsRestoreRpc = VfsMutationTiming & {
  type: 'vfs-mutation';
  id: string;
  op: 'vfs-restore';
  nodeIdOrPath: string;
  summary?: string;
  replyTo?: string;
};

export type CanvasCreateRpc = VfsMutationTiming & {
  type: 'vfs-mutation';
  id: string;
  op: 'canvas-create';
  canvasId?: string;
  title?: string;
  replyTo?: string;
};

export type CanvasAddRpc = VfsMutationTiming & {
  type: 'vfs-mutation';
  id: string;
  op: 'canvas-add';
  canvasId: string;
  kind: string;
  text?: string;
  title?: string;
  ref?: string;
  shape?: string;
  color?: string;
  textSize?: string;
  inFrame?: string;
  near?: string;
  side?: 'right' | 'below';
  at?: [number, number];
  w?: number;
  h?: number;
  dryRun?: boolean;
  replyTo?: string;
};

export type CanvasUpdateRpc = VfsMutationTiming & {
  type: 'vfs-mutation';
  id: string;
  op: 'canvas-update';
  canvasId: string;
  objectId: string;
  baseRev?: string;
  text?: string;
  title?: string;
  color?: string;
  textSize?: string;
  moveTo?: string;
  at?: [number, number];
  w?: number;
  h?: number;
  locked?: boolean;
  dryRun?: boolean;
  replyTo?: string;
};

export type CanvasConnectRpc = VfsMutationTiming & {
  type: 'vfs-mutation';
  id: string;
  op: 'canvas-connect';
  canvasId: string;
  fromId: string;
  toId: string;
  label?: string;
  route?: 'straight' | 'elbow';
  heads?: 'none' | 'end' | 'both';
  color?: string;
  dryRun?: boolean;
  replyTo?: string;
};

export type CanvasGroupRpc = VfsMutationTiming & {
  type: 'vfs-mutation';
  id: string;
  op: 'canvas-group';
  canvasId: string;
  objectIds: string[];
  frameTitle?: string;
  asGroup?: boolean;
  color?: string;
  dryRun?: boolean;
  replyTo?: string;
};

export type CanvasLayoutRpc = VfsMutationTiming & {
  type: 'vfs-mutation';
  id: string;
  op: 'canvas-layout';
  canvasId: string;
  frameId?: string;
  objectIds?: string[];
  algorithm: 'layered' | 'tree' | 'grid';
  direction?: 'down' | 'right';
  dryRun?: boolean;
  replyTo?: string;
};

export type CanvasAnnotateRpc = VfsMutationTiming & {
  type: 'vfs-mutation';
  id: string;
  op: 'canvas-annotate';
  canvasId: string;
  objectId: string;
  text: string;
  color?: string;
  dryRun?: boolean;
  replyTo?: string;
};

export type CanvasDeleteRpc = VfsMutationTiming & {
  type: 'vfs-mutation';
  id: string;
  op: 'canvas-delete';
  canvasId: string;
  objectIds: string[];
  dryRun?: boolean;
  replyTo?: string;
};

export type VfsMutationRpc =
  | VfsWriteRpc
  | VfsPatchRpc
  | VfsRevertRpc
  | VfsDeleteRpc
  | VfsUpsertRpc
  | VfsRemoveRpc
  | VfsRestoreRpc
  | CanvasCreateRpc
  | CanvasAddRpc
  | CanvasUpdateRpc
  | CanvasConnectRpc
  | CanvasGroupRpc
  | CanvasLayoutRpc
  | CanvasAnnotateRpc
  | CanvasDeleteRpc;

export type VfsRpcRequest = VfsQueryRpc | VfsMutationRpc;

/** Input shape for `writeVfsRpcQuery` (`type` and `id` may be omitted and auto-populated). */
export type VfsQueryRpcInput =
  | (Omit<VfsListRpc, 'type' | 'id'> & { type?: 'vfs-query'; id?: string })
  | (Omit<VfsReadRpc, 'type' | 'id'> & { type?: 'vfs-query'; id?: string })
  | (Omit<VfsHistoryRpc, 'type' | 'id'> & { type?: 'vfs-query'; id?: string })
  | (Omit<VfsDiffRpc, 'type' | 'id'> & { type?: 'vfs-query'; id?: string })
  | (Omit<VfsChangesRpc, 'type' | 'id'> & { type?: 'vfs-query'; id?: string })
  | (Omit<VfsStateRpc, 'type' | 'id'> & { type?: 'vfs-query'; id?: string })
  | (Omit<VfsDocRpc, 'type' | 'id'> & { type?: 'vfs-query'; id?: string })
  | (Omit<CanvasListRpc, 'type' | 'id'> & { type?: 'vfs-query'; id?: string })
  | (Omit<CanvasReadRpc, 'type' | 'id'> & { type?: 'vfs-query'; id?: string })
  | (Omit<CanvasHistoryRpc, 'type' | 'id'> & { type?: 'vfs-query'; id?: string });

/** Input shape for `writeVfsRpcMutation` (`type` may be omitted; `id` is required for idempotency). */
export type VfsMutationRpcInput =
  | (Omit<VfsWriteRpc, 'type'> & { type?: 'vfs-mutation' })
  | (Omit<VfsPatchRpc, 'type'> & { type?: 'vfs-mutation' })
  | (Omit<VfsRevertRpc, 'type'> & { type?: 'vfs-mutation' })
  | (Omit<VfsDeleteRpc, 'type'> & { type?: 'vfs-mutation' })
  | (Omit<VfsUpsertRpc, 'type'> & { type?: 'vfs-mutation' })
  | (Omit<VfsRemoveRpc, 'type'> & { type?: 'vfs-mutation' })
  | (Omit<VfsRestoreRpc, 'type'> & { type?: 'vfs-mutation' })
  | (Omit<CanvasCreateRpc, 'type'> & { type?: 'vfs-mutation' })
  | (Omit<CanvasAddRpc, 'type'> & { type?: 'vfs-mutation' })
  | (Omit<CanvasUpdateRpc, 'type'> & { type?: 'vfs-mutation' })
  | (Omit<CanvasConnectRpc, 'type'> & { type?: 'vfs-mutation' })
  | (Omit<CanvasGroupRpc, 'type'> & { type?: 'vfs-mutation' })
  | (Omit<CanvasLayoutRpc, 'type'> & { type?: 'vfs-mutation' })
  | (Omit<CanvasAnnotateRpc, 'type'> & { type?: 'vfs-mutation' })
  | (Omit<CanvasDeleteRpc, 'type'> & { type?: 'vfs-mutation' });

export type { VfsEpochState };

/**
 * What a document command answers while `epochState` is `'waiting-for-roster'`: the room has no document key for this
 * device yet because the room's host-signed member list does not include it, not because documents are not set up.
 */
export const WAITING_FOR_ROSTER_MESSAGE =
  'This device is in the room, but the room\'s host-signed member list does not include it yet. Members share documents '
  + 'and their keys with it once the host\'s device, or a device that may vouch for it, is online.';

export type VfsListReplyData = {
  roomId: string;
  vfsCursor: number;
  docs: VfsDocSummary[];
  activeEpoch: number;
  /**
   * Additive diagnostic readiness state:
   * - `'ready'`: this device holds the room's document key.
   * - `'waiting-for-host'`: no document key exists in the room yet; the host's device sets documents up.
   * - `'waiting-for-key-grant'`: documents exist; a member online gives this device the key.
   * - `'waiting-for-roster'`: this device is in the room, but the room's host-signed member list does not include it
   *   yet; members serve documents and keys once the host's device, or a device that may vouch for it, is online.
   */
  epochState?: VfsEpochState;
  /** Included when an authorized peer/header advertised an epoch newer than `activeEpoch`. */
  highestObservedEpoch?: number;
};

export type VfsReadReplyData = {
  roomId: string;
  nodeId: string;
  path: string;
  rawPath: string;
  rev: string;
  content: string;
  /** UTF-8 byte length of the returned `content` slice. */
  bytes: number;
  /** Total UTF-8 byte length of the full document at `rev`. */
  sizeBytes: number;
  /** Total line count of the full document at `rev`. */
  totalLines: number;
  /** 1-based starting line returned (0 when the document or slice is empty). */
  startLine: number;
  /** 1-based inclusive ending line returned (0 when the document or slice is empty). */
  endLine: number;
  /** Effective UTF-8 byte ceiling applied to this read. */
  maxBytes: number;
  truncated: boolean;
  nextStartLine?: number;
  overSoftLimit: boolean;
  deleted: boolean;
  createdBy: string;
  updatedBy: string;
  updatedAt: number;
};

export type VfsHistoryReplyData = {
  nodeId: string;
  path: string;
  entries: VfsHistoryEntry[];
};

export type VfsDiffReplyData = VfsDiffResult & {
  diff: string;
  contextLines: number;
  truncated: boolean;
  diffBytes: number;
  totalDiffBytes: number;
};

export type VfsChangesReplyData = {
  events: VfsChangeEvent[];
  cursor: number;
  /** True when the caller's `afterCursor` exceeded the runner's persisted cursor and was resynced. */
  resynced?: boolean;
};

export type VfsWriteReplyData = Omit<VfsWriteResult, 'outbound'> & {
  created: boolean;
};

export type VfsPatchReplyData = Omit<VfsPatchResult, 'outbound'>;
export type VfsRevertReplyData = Omit<VfsRevertResult, 'outbound'> & {
  restored?: boolean;
};
export type VfsDeleteReplyData = Omit<VfsDeleteResult, 'outbound'>;
export type VfsStateReplyData = { roomId: string; epoch: number; cursor: number; /** Additive: why documents are not ready yet (see VfsEpochState). */ epochState?: VfsEpochState };
export type VfsDocReplyData = VfsReadDocResult;
export type VfsUpsertReplyData = Omit<VfsWriteResult, 'outbound'>;
export type VfsRemoveReplyData = Omit<VfsDeleteResult, 'outbound'>;
export type VfsRestoreReplyData = Omit<VfsDeleteResult, 'outbound'>;

export type VfsRpcReplyDataByOp = {
  'vfs-list': VfsListReplyData;
  'vfs-read': VfsReadReplyData;
  'vfs-history': VfsHistoryReplyData;
  'vfs-diff': VfsDiffReplyData;
  'vfs-changes': VfsChangesReplyData;
  'vfs-write': VfsWriteReplyData;
  'vfs-patch': VfsPatchReplyData;
  'vfs-revert': VfsRevertReplyData;
  'vfs-delete': VfsDeleteReplyData;
  'vfs-state': VfsStateReplyData;
  'vfs-doc': VfsDocReplyData;
  'vfs-upsert': VfsUpsertReplyData;
  'vfs-remove': VfsRemoveReplyData;
  'vfs-restore': VfsRestoreReplyData;
};

export type VfsRpcErrorCode =
  | VfsErrorCode
  | 'VFS_DISABLED'
  | 'VFS_NOT_SHARED'
  | 'VFS_UNAUTHORIZED'
  | 'VFS_FLOOR_BLOCKED'
  | 'VFS_BASE_REV_REQUIRED'
  | 'VFS_REQUEST_ID_CONFLICT'
  | 'VFS_REQUEST_EXPIRED'
  | 'VFS_INVALID_REQUEST'
  | 'VFS_INVALID_OP'
  | 'VFS_SIZE_LIMIT'
  | 'VFS_TIMEOUT'
  | 'VFS_INTERNAL_ERROR';

export const VFS_DISABLED_MESSAGE =
  'The Room VFS is disabled for this agent (MESHROOMS_VFS=0 or --no-vfs where its bridge runs). Do not retry; tell the person if they need it.';

export const CANVAS_DISABLED_MESSAGE =
  'Multiplayer Canvas is off for this agent (MESHROOMS_CANVAS=0 or Room VFS off where its bridge runs). Do not retry; tell the person if they need it.';

export function canvasDisabledReply(id: string, op?: VfsRpcOp | string): VfsRpcErrorReply {
  return {
    ok: false,
    id,
    ...(op !== undefined ? { op } : {}),
    status: 403,
    code: 'CANVAS_DISABLED',
    error: CANVAS_DISABLED_MESSAGE,
  };
}

export function vfsDisabledReply(id: string, op?: VfsRpcOp | string): VfsRpcErrorReply {
  return {
    ok: false,
    id,
    ...(op !== undefined ? { op } : {}),
    status: 403,
    code: 'VFS_DISABLED',
    error: VFS_DISABLED_MESSAGE,
  };
}

export type VfsRpcSuccessReply<T = unknown> = {
  ok: true;
  id: string;
  op: VfsRpcOp;
  status: 200;
  data: T;
};

export type VfsRpcErrorReply = {
  ok: false;
  id: string;
  op?: VfsRpcOp | string;
  status: number;
  code: VfsRpcErrorCode | string;
  error: string;
  details?: Record<string, unknown>;
};

export type VfsRpcReply<T = unknown> = VfsRpcSuccessReply<T> | VfsRpcErrorReply;

export type ParseVfsRpcResult =
  | { ok: true; request: VfsRpcRequest }
  | { ok: false; id?: string; op?: string; error: string };

export type VfsRpcWriteHandle<T extends VfsRpcRequest = VfsRpcRequest> = {
  id: string;
  fileName: string;
  filePath: string;
  request: T;
};

export type AwaitVfsRpcReplyOptions = {
  timeoutMs?: number;
  pollMs?: number;
  signal?: AbortSignal;
};

export class VfsRpcTimeoutError extends Error {
  override readonly name = 'VfsRpcTimeoutError';
  readonly code = 'VFS_TIMEOUT' as const;
  readonly status = 504 as const;
  readonly id: string;

  constructor(id: string, timeoutMs: number, isMutation = false) {
    super(
      isMutation
        ? `Timed out after ${timeoutMs} ms waiting for VFS RPC reply ${id}. Retry with the same --request-id ${id} so the change is never applied twice.`
        : `Timed out after ${timeoutMs} ms waiting for VFS RPC reply ${id}.`,
    );
    this.id = id;
  }
}

// ---------------------------------------------------------------------------
// Validation & Parsing
// ---------------------------------------------------------------------------

export function isValidVfsRpcId(value: unknown): value is string {
  return typeof value === 'string' && VFS_RPC_UUID_RE.test(value);
}

/** Fast discriminator for `outboxProblem` / `deliverOutbox` in `server/browser-agent.ts`. */
export function isVfsRpcOutboxItem(item: unknown): item is { type: 'vfs-query' | 'vfs-mutation'; id?: unknown; op?: unknown } {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const type = (item as { type?: unknown }).type;
  return type === 'vfs-query' || type === 'vfs-mutation';
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isValidTargetKind(value: unknown): value is VfsRpcTargetKind {
  return value === 'path' || value === 'nodeId';
}

function validateNonEmptyString(
  value: unknown,
  field: string,
  maxChars: number,
): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxChars || value.includes('\0')) {
    return `${field} must be a non-empty string of at most ${maxChars} characters`;
  }
  return null;
}

function validateOptionalSummary(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.length > VFS_RPC_MAX_MESSAGE_CHARS || value.includes('\0')) {
    return `summary must be a string of at most ${VFS_RPC_MAX_MESSAGE_CHARS} characters`;
  }
  return null;
}

function validateOptionalMutationTiming(
  createdAt: unknown,
  expiresAt: unknown,
): string | null {
  if (createdAt !== undefined) {
    if (typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt) || createdAt < 0) {
      return 'createdAt must be a non-negative integer';
    }
  }
  if (expiresAt !== undefined) {
    if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt < 0) {
      return 'expiresAt must be a non-negative integer';
    }
  }
  if (createdAt !== undefined && expiresAt !== undefined && (expiresAt as number) < (createdAt as number)) {
    return 'expiresAt must be greater than or equal to createdAt';
  }
  return null;
}

function validateOptionalTargetKind(value: unknown): string | null {
  if (value === undefined) return null;
  if (!isValidTargetKind(value)) return 'targetKind must be "path" or "nodeId"';
  return null;
}

function validateOptionalReplyTo(value: unknown): string | null {
  if (value === undefined) return null;
  if (!isValidVfsRpcId(value)) return 'replyTo must be a lowercase UUID';
  return null;
}

function isValidEditHunk(value: unknown): value is VfsEditHunk {
  if (!isPlainRecord(value)) return false;
  const op = value.op;
  const optStr = (v: unknown) => v === undefined || typeof v === 'string';
  if (op === 'replace') {
    return typeof value.old === 'string' && typeof value.new === 'string'
      && optStr(value.before) && optStr(value.after);
  }
  if (op === 'insert_after' || op === 'insert_before') {
    return typeof value.anchor === 'string' && typeof value.text === 'string'
      && optStr(value.before) && optStr(value.after);
  }
  if (op === 'append' || op === 'prepend') {
    return typeof value.text === 'string';
  }
  return false;
}

function normalizeEditHunk(hunk: VfsEditHunk): VfsEditHunk {
  if (hunk.op === 'replace') {
    return {
      op: 'replace',
      old: hunk.old,
      new: hunk.new,
      ...(hunk.before !== undefined ? { before: hunk.before } : {}),
      ...(hunk.after !== undefined ? { after: hunk.after } : {}),
    };
  }
  if (hunk.op === 'insert_after' || hunk.op === 'insert_before') {
    return {
      op: hunk.op,
      anchor: hunk.anchor,
      text: hunk.text,
      ...(hunk.before !== undefined ? { before: hunk.before } : {}),
      ...(hunk.after !== undefined ? { after: hunk.after } : {}),
    };
  }
  return { op: hunk.op, text: hunk.text };
}

/**
 * Strictly validates an untrusted JSON object read from `outbox/` into a typed `VfsRpcRequest`.
 * Rejects non-UUID ids, path traversal characters, malformed hunks, and invalid numeric bounds.
 */
export function parseVfsOutboxItem(item: unknown): ParseVfsRpcResult {
  if (!isPlainRecord(item)) {
    return { ok: false, error: 'VFS RPC item must be a JSON object' };
  }
  const id = typeof item.id === 'string' ? item.id : undefined;
  const op = typeof item.op === 'string' ? item.op : undefined;
  if (!isValidVfsRpcId(item.id)) {
    return { ok: false, id, op, error: 'VFS RPC id must be a lowercase UUID' };
  }
  const type = item.type;
  if (type === 'vfs-query') {
    switch (item.op) {
      case 'vfs-list': {
        if (item.includeDeleted !== undefined && typeof item.includeDeleted !== 'boolean') {
          return { ok: false, id: item.id, op: item.op, error: 'includeDeleted must be a boolean' };
        }
        if (item.prefix !== undefined) {
          const prefixErr = validateNonEmptyString(item.prefix, 'prefix', VFS_RPC_MAX_TARGET_CHARS);
          if (prefixErr) return { ok: false, id: item.id, op: item.op, error: prefixErr };
        }
        return {
          ok: true,
          request: {
            type: 'vfs-query',
            id: item.id,
            op: 'vfs-list',
            ...(item.prefix !== undefined ? { prefix: item.prefix as string } : {}),
            ...(item.includeDeleted !== undefined ? { includeDeleted: item.includeDeleted } : {}),
          },
        };
      }
      case 'vfs-read': {
        const targetErr = validateNonEmptyString(item.nodeIdOrPath, 'nodeIdOrPath', VFS_RPC_MAX_TARGET_CHARS);
        if (targetErr) return { ok: false, id: item.id, op: item.op, error: targetErr };
        const kindErr = validateOptionalTargetKind(item.targetKind);
        if (kindErr) return { ok: false, id: item.id, op: item.op, error: kindErr };
        if (item.rev !== undefined) {
          const revErr = validateNonEmptyString(item.rev, 'rev', 128);
          if (revErr) return { ok: false, id: item.id, op: item.op, error: revErr };
        }
        if (item.startLine !== undefined) {
          if (typeof item.startLine !== 'number' || !Number.isSafeInteger(item.startLine) || item.startLine < 1) {
            return { ok: false, id: item.id, op: item.op, error: 'startLine must be a positive integer' };
          }
        }
        if (item.endLine !== undefined) {
          if (typeof item.endLine !== 'number' || !Number.isSafeInteger(item.endLine) || item.endLine < 1) {
            return { ok: false, id: item.id, op: item.op, error: 'endLine must be a positive integer' };
          }
        }
        if (
          item.startLine !== undefined
          && item.endLine !== undefined
          && (item.endLine as number) < (item.startLine as number)
        ) {
          return { ok: false, id: item.id, op: item.op, error: 'endLine must be >= startLine' };
        }
        if (item.maxBytes !== undefined) {
          if (typeof item.maxBytes !== 'number' || !Number.isSafeInteger(item.maxBytes) || item.maxBytes < 1) {
            return { ok: false, id: item.id, op: item.op, error: 'maxBytes must be a positive integer' };
          }
        }
        return {
          ok: true,
          request: {
            type: 'vfs-query',
            id: item.id,
            op: 'vfs-read',
            nodeIdOrPath: item.nodeIdOrPath as string,
            ...(item.targetKind !== undefined ? { targetKind: item.targetKind as VfsRpcTargetKind } : {}),
            ...(item.rev !== undefined ? { rev: item.rev as string } : {}),
            ...(item.startLine !== undefined ? { startLine: item.startLine as number } : {}),
            ...(item.endLine !== undefined ? { endLine: item.endLine as number } : {}),
            ...(item.maxBytes !== undefined ? { maxBytes: item.maxBytes as number } : {}),
          },
        };
      }
      case 'vfs-history': {
        const targetErr = validateNonEmptyString(item.nodeIdOrPath, 'nodeIdOrPath', VFS_RPC_MAX_TARGET_CHARS);
        if (targetErr) return { ok: false, id: item.id, op: item.op, error: targetErr };
        const kindErr = validateOptionalTargetKind(item.targetKind);
        if (kindErr) return { ok: false, id: item.id, op: item.op, error: kindErr };
        if (item.limit !== undefined) {
          if (typeof item.limit !== 'number' || !Number.isSafeInteger(item.limit) || item.limit < 1) {
            return { ok: false, id: item.id, op: item.op, error: 'limit must be a positive integer' };
          }
        }
        if (item.before !== undefined) {
          const beforeErr = validateNonEmptyString(item.before, 'before', 128);
          if (beforeErr) return { ok: false, id: item.id, op: item.op, error: beforeErr };
        }
        return {
          ok: true,
          request: {
            type: 'vfs-query',
            id: item.id,
            op: 'vfs-history',
            nodeIdOrPath: item.nodeIdOrPath as string,
            ...(item.targetKind !== undefined ? { targetKind: item.targetKind as VfsRpcTargetKind } : {}),
            ...(item.limit !== undefined ? { limit: item.limit } : {}),
            ...(item.before !== undefined ? { before: item.before as string } : {}),
          },
        };
      }
      case 'vfs-diff': {
        const targetErr = validateNonEmptyString(item.nodeIdOrPath, 'nodeIdOrPath', VFS_RPC_MAX_TARGET_CHARS);
        if (targetErr) return { ok: false, id: item.id, op: item.op, error: targetErr };
        const kindErr = validateOptionalTargetKind(item.targetKind);
        if (kindErr) return { ok: false, id: item.id, op: item.op, error: kindErr };
        const fromErr = validateNonEmptyString(item.fromRev, 'fromRev', 128);
        if (fromErr) return { ok: false, id: item.id, op: item.op, error: fromErr };
        if (item.toRev !== undefined) {
          const toErr = validateNonEmptyString(item.toRev, 'toRev', 128);
          if (toErr) return { ok: false, id: item.id, op: item.op, error: toErr };
        }
        if (item.contextLines !== undefined) {
          if (
            typeof item.contextLines !== 'number'
            || !Number.isSafeInteger(item.contextLines)
            || item.contextLines < 0
            || item.contextLines > VFS_RPC_MAX_DIFF_CONTEXT_LINES
          ) {
            return {
              ok: false,
              id: item.id,
              op: item.op,
              error: `contextLines must be an integer between 0 and ${VFS_RPC_MAX_DIFF_CONTEXT_LINES}`,
            };
          }
        }
        if (item.maxBytes !== undefined) {
          if (typeof item.maxBytes !== 'number' || !Number.isSafeInteger(item.maxBytes) || item.maxBytes < 1) {
            return { ok: false, id: item.id, op: item.op, error: 'maxBytes must be a positive integer' };
          }
        }
        return {
          ok: true,
          request: {
            type: 'vfs-query',
            id: item.id,
            op: 'vfs-diff',
            nodeIdOrPath: item.nodeIdOrPath as string,
            ...(item.targetKind !== undefined ? { targetKind: item.targetKind as VfsRpcTargetKind } : {}),
            fromRev: item.fromRev as string,
            ...(item.toRev !== undefined ? { toRev: item.toRev as string } : {}),
            ...(item.contextLines !== undefined ? { contextLines: item.contextLines } : {}),
            ...(item.maxBytes !== undefined ? { maxBytes: item.maxBytes } : {}),
          },
        };
      }
      case 'vfs-changes': {
        if (item.afterCursor !== undefined) {
          if (typeof item.afterCursor !== 'number' || !Number.isSafeInteger(item.afterCursor) || item.afterCursor < 0) {
            return { ok: false, id: item.id, op: item.op, error: 'afterCursor must be a non-negative integer' };
          }
        }
        return {
          ok: true,
          request: {
            type: 'vfs-query',
            id: item.id,
            op: 'vfs-changes',
            ...(item.afterCursor !== undefined ? { afterCursor: item.afterCursor } : {}),
          },
        };
      }
      case 'vfs-state':
        return { ok: true, request: { type: 'vfs-query', id: item.id, op: 'vfs-state' } };
      case 'vfs-doc': {
        const targetErr = validateNonEmptyString(item.nodeIdOrPath, 'nodeIdOrPath', VFS_RPC_MAX_TARGET_CHARS);
        if (targetErr) return { ok: false, id: item.id, op: item.op, error: targetErr };
        if (item.rev !== undefined) {
          const revErr = validateNonEmptyString(item.rev, 'rev', 128);
          if (revErr) return { ok: false, id: item.id, op: item.op, error: revErr };
        }
        return {
          ok: true,
          request: {
            type: 'vfs-query',
            id: item.id,
            op: 'vfs-doc',
            nodeIdOrPath: item.nodeIdOrPath as string,
            ...(item.rev !== undefined ? { rev: item.rev as string } : {}),
          },
        };
      }
      case 'canvas-list': {
        return {
          ok: true,
          request: {
            type: 'vfs-query',
            id: item.id,
            op: 'canvas-list',
            ...(item.includeArchived === true ? { includeArchived: true } : {}),
            ...(typeof item.limit === 'number' && Number.isSafeInteger(item.limit) && item.limit > 0 ? { limit: item.limit } : {}),
            ...(typeof item.cursor === 'string' && item.cursor.length > 0 && item.cursor.length <= 32 ? { cursor: item.cursor } : {}),
          },
        };
      }
      case 'canvas-read': {
        if (typeof item.canvasId !== 'string' || !VFS_RPC_UUID_RE.test(item.canvasId)) {
          return { ok: false, id: item.id, op: item.op, error: 'canvasId must be a lowercase UUID' };
        }
        return {
          ok: true,
          request: {
            type: 'vfs-query',
            id: item.id,
            op: 'canvas-read',
            canvasId: item.canvasId,
            ...(typeof item.frameId === 'string' && VFS_RPC_UUID_RE.test(item.frameId) ? { frameId: item.frameId } : {}),
            ...(typeof item.nearObjectId === 'string' && VFS_RPC_UUID_RE.test(item.nearObjectId) ? { nearObjectId: item.nearObjectId } : {}),
            ...(typeof item.kind === 'string' ? { kind: item.kind } : {}),
            ...(typeof item.limit === 'number' && Number.isSafeInteger(item.limit) && item.limit > 0 ? { limit: item.limit } : {}),
            ...(typeof item.cursor === 'string' ? { cursor: item.cursor } : {}),
            ...(item.summary === true ? { summary: true } : {}),
          },
        };
      }
      case 'canvas-history': {
        if (typeof item.canvasId !== 'string' || !VFS_RPC_UUID_RE.test(item.canvasId)) {
          return { ok: false, id: item.id, op: item.op, error: 'canvasId must be a lowercase UUID' };
        }
        return {
          ok: true,
          request: {
            type: 'vfs-query',
            id: item.id,
            op: 'canvas-history',
            canvasId: item.canvasId,
            ...(typeof item.limit === 'number' && Number.isSafeInteger(item.limit) && item.limit > 0 ? { limit: item.limit } : {}),
            ...(typeof item.before === 'string' ? { before: item.before } : {}),
          },
        };
      }
      default:
        return { ok: false, id: item.id, op, error: `Unknown VFS query op "${String(item.op)}"` };
    }
  }

  if (type === 'vfs-mutation') {
    const replyToErr = validateOptionalReplyTo(item.replyTo);
    if (replyToErr) return { ok: false, id: item.id, op, error: replyToErr };
    const summaryErr = validateOptionalSummary(item.summary);
    if (summaryErr) return { ok: false, id: item.id, op, error: summaryErr };
    const timingErr = validateOptionalMutationTiming(item.createdAt, item.expiresAt);
    if (timingErr) return { ok: false, id: item.id, op, error: timingErr };
    const timing: VfsMutationTiming = {
      ...(item.createdAt !== undefined ? { createdAt: item.createdAt as number } : {}),
      ...(item.expiresAt !== undefined ? { expiresAt: item.expiresAt as number } : {}),
    };

    switch (item.op) {
      case 'vfs-write': {
        const targetErr = validateNonEmptyString(item.nodeIdOrPath, 'nodeIdOrPath', VFS_RPC_MAX_TARGET_CHARS);
        if (targetErr) return { ok: false, id: item.id, op: item.op, error: targetErr };
        const kindErr = validateOptionalTargetKind(item.targetKind);
        if (kindErr) return { ok: false, id: item.id, op: item.op, error: kindErr };
        if (typeof item.content !== 'string') {
          return { ok: false, id: item.id, op: item.op, error: 'content must be a string' };
        }
        if (item.createOnly !== undefined && typeof item.createOnly !== 'boolean') {
          return { ok: false, id: item.id, op: item.op, error: 'createOnly must be a boolean' };
        }
        if (item.baseRev !== undefined) {
          const baseErr = validateNonEmptyString(item.baseRev, 'baseRev', 128);
          if (baseErr) return { ok: false, id: item.id, op: item.op, error: baseErr };
        }
        if (item.createOnly === true && item.baseRev !== undefined) {
          return { ok: false, id: item.id, op: item.op, error: 'Cannot combine createOnly with baseRev' };
        }
        return {
          ok: true,
          request: {
            type: 'vfs-mutation',
            id: item.id,
            op: 'vfs-write',
            nodeIdOrPath: item.nodeIdOrPath as string,
            ...(item.targetKind !== undefined ? { targetKind: item.targetKind as VfsRpcTargetKind } : {}),
            content: item.content,
            ...(item.baseRev !== undefined ? { baseRev: item.baseRev as string } : {}),
            ...(item.createOnly !== undefined ? { createOnly: item.createOnly } : {}),
            ...(item.summary !== undefined ? { summary: item.summary as string } : {}),
            ...(item.replyTo !== undefined ? { replyTo: item.replyTo as string } : {}),
            ...timing,
          },
        };
      }
      case 'vfs-patch': {
        const targetErr = validateNonEmptyString(item.nodeIdOrPath, 'nodeIdOrPath', VFS_RPC_MAX_TARGET_CHARS);
        if (targetErr) return { ok: false, id: item.id, op: item.op, error: targetErr };
        const kindErr = validateOptionalTargetKind(item.targetKind);
        if (kindErr) return { ok: false, id: item.id, op: item.op, error: kindErr };
        const baseErr = validateNonEmptyString(item.baseRev, 'baseRev', 128);
        if (baseErr) return { ok: false, id: item.id, op: item.op, error: baseErr };
        if (!Array.isArray(item.edits) || item.edits.length === 0 || item.edits.length > VFS_RPC_MAX_HUNKS) {
          return {
            ok: false,
            id: item.id,
            op: item.op,
            error: `edits must be a non-empty array of at most ${VFS_RPC_MAX_HUNKS} edit hunks`,
          };
        }
        const normalizedEdits: VfsEditHunk[] = [];
        for (let i = 0; i < item.edits.length; i++) {
          const rawHunk = item.edits[i];
          if (!isValidEditHunk(rawHunk)) {
            return { ok: false, id: item.id, op: item.op, error: `Invalid edit hunk at index ${i}` };
          }
          normalizedEdits.push(normalizeEditHunk(rawHunk));
        }
        return {
          ok: true,
          request: {
            type: 'vfs-mutation',
            id: item.id,
            op: 'vfs-patch',
            nodeIdOrPath: item.nodeIdOrPath as string,
            ...(item.targetKind !== undefined ? { targetKind: item.targetKind as VfsRpcTargetKind } : {}),
            baseRev: item.baseRev as string,
            edits: normalizedEdits,
            ...(item.summary !== undefined ? { summary: item.summary as string } : {}),
            ...(item.replyTo !== undefined ? { replyTo: item.replyTo as string } : {}),
            ...timing,
          },
        };
      }
      case 'vfs-revert': {
        const targetErr = validateNonEmptyString(item.nodeIdOrPath, 'nodeIdOrPath', VFS_RPC_MAX_TARGET_CHARS);
        if (targetErr) return { ok: false, id: item.id, op: item.op, error: targetErr };
        const kindErr = validateOptionalTargetKind(item.targetKind);
        if (kindErr) return { ok: false, id: item.id, op: item.op, error: kindErr };
        const toRevErr = validateNonEmptyString(item.toRev, 'toRev', 128);
        if (toRevErr) return { ok: false, id: item.id, op: item.op, error: toRevErr };
        const baseErr = validateNonEmptyString(item.baseRev, 'baseRev', 128);
        if (baseErr) return { ok: false, id: item.id, op: item.op, error: baseErr };
        return {
          ok: true,
          request: {
            type: 'vfs-mutation',
            id: item.id,
            op: 'vfs-revert',
            nodeIdOrPath: item.nodeIdOrPath as string,
            ...(item.targetKind !== undefined ? { targetKind: item.targetKind as VfsRpcTargetKind } : {}),
            toRev: item.toRev as string,
            baseRev: item.baseRev as string,
            ...(item.summary !== undefined ? { summary: item.summary as string } : {}),
            ...(item.replyTo !== undefined ? { replyTo: item.replyTo as string } : {}),
            ...timing,
          },
        };
      }
      case 'vfs-delete': {
        const targetErr = validateNonEmptyString(item.nodeIdOrPath, 'nodeIdOrPath', VFS_RPC_MAX_TARGET_CHARS);
        if (targetErr) return { ok: false, id: item.id, op: item.op, error: targetErr };
        const kindErr = validateOptionalTargetKind(item.targetKind);
        if (kindErr) return { ok: false, id: item.id, op: item.op, error: kindErr };
        const baseErr = validateNonEmptyString(item.baseRev, 'baseRev', 128);
        if (baseErr) return { ok: false, id: item.id, op: item.op, error: baseErr };
        return {
          ok: true,
          request: {
            type: 'vfs-mutation',
            id: item.id,
            op: 'vfs-delete',
            nodeIdOrPath: item.nodeIdOrPath as string,
            ...(item.targetKind !== undefined ? { targetKind: item.targetKind as VfsRpcTargetKind } : {}),
            baseRev: item.baseRev as string,
            ...(item.summary !== undefined ? { summary: item.summary as string } : {}),
            ...(item.replyTo !== undefined ? { replyTo: item.replyTo as string } : {}),
            ...timing,
          },
        };
      }
      case 'vfs-upsert': {
        const targetErr = validateNonEmptyString(item.nodeIdOrPath, 'nodeIdOrPath', VFS_RPC_MAX_TARGET_CHARS);
        if (targetErr) return { ok: false, id: item.id, op: item.op, error: targetErr };
        if (typeof item.content !== 'string') {
          return { ok: false, id: item.id, op: item.op, error: 'content must be a string' };
        }
        if (item.createOnly !== undefined && typeof item.createOnly !== 'boolean') {
          return { ok: false, id: item.id, op: item.op, error: 'createOnly must be a boolean' };
        }
        if (item.baseRev !== undefined) {
          const baseErr = validateNonEmptyString(item.baseRev, 'baseRev', 128);
          if (baseErr) return { ok: false, id: item.id, op: item.op, error: baseErr };
        }
        return {
          ok: true,
          request: {
            type: 'vfs-mutation',
            id: item.id,
            op: 'vfs-upsert',
            nodeIdOrPath: item.nodeIdOrPath as string,
            content: item.content,
            ...(item.baseRev !== undefined ? { baseRev: item.baseRev as string } : {}),
            ...(item.createOnly !== undefined ? { createOnly: item.createOnly } : {}),
            ...(item.summary !== undefined ? { summary: item.summary as string } : {}),
            ...(item.replyTo !== undefined ? { replyTo: item.replyTo as string } : {}),
            ...timing,
          },
        };
      }
      case 'vfs-remove':
      case 'vfs-restore': {
        const targetErr = validateNonEmptyString(item.nodeIdOrPath, 'nodeIdOrPath', VFS_RPC_MAX_TARGET_CHARS);
        if (targetErr) return { ok: false, id: item.id, op: item.op, error: targetErr };
        return {
          ok: true,
          request: {
            type: 'vfs-mutation',
            id: item.id,
            op: item.op,
            nodeIdOrPath: item.nodeIdOrPath as string,
            ...(item.summary !== undefined ? { summary: item.summary as string } : {}),
            ...(item.replyTo !== undefined ? { replyTo: item.replyTo as string } : {}),
            ...timing,
          },
        };
      }
      case 'canvas-create': {
        if (item.canvasId !== undefined && (typeof item.canvasId !== 'string' || !VFS_RPC_UUID_RE.test(item.canvasId))) {
          return { ok: false, id: item.id, op: item.op, error: 'canvasId must be a lowercase UUID' };
        }
        return {
          ok: true,
          request: {
            type: 'vfs-mutation',
            id: item.id,
            op: 'canvas-create',
            ...(typeof item.canvasId === 'string' ? { canvasId: item.canvasId } : {}),
            ...(typeof item.title === 'string' ? { title: item.title } : {}),
            ...(item.replyTo !== undefined ? { replyTo: item.replyTo as string } : {}),
            ...timing,
          },
        };
      }
      case 'canvas-add': {
        if (typeof item.canvasId !== 'string' || !VFS_RPC_UUID_RE.test(item.canvasId)) {
          return { ok: false, id: item.id, op: item.op, error: 'canvasId must be a lowercase UUID' };
        }
        if (typeof item.kind !== 'string' || item.kind.length === 0) {
          return { ok: false, id: item.id, op: item.op, error: 'kind must be a non-empty string' };
        }
        const rawAt = Array.isArray(item.at) && item.at.length === 2
          && typeof item.at[0] === 'number' && typeof item.at[1] === 'number'
          ? [item.at[0], item.at[1]] as [number, number]
          : undefined;
        return {
          ok: true,
          request: {
            type: 'vfs-mutation',
            id: item.id,
            op: 'canvas-add',
            canvasId: item.canvasId,
            kind: item.kind,
            ...(typeof item.text === 'string' ? { text: item.text } : {}),
            ...(typeof item.title === 'string' ? { title: item.title } : {}),
            ...(typeof item.ref === 'string' ? { ref: item.ref } : {}),
            ...(typeof item.shape === 'string' ? { shape: item.shape } : {}),
            ...(typeof item.color === 'string' ? { color: item.color } : {}),
            ...(typeof item.textSize === 'string' ? { textSize: item.textSize } : {}),
            ...(typeof item.inFrame === 'string' && VFS_RPC_UUID_RE.test(item.inFrame) ? { inFrame: item.inFrame } : {}),
            ...(typeof item.near === 'string' && VFS_RPC_UUID_RE.test(item.near) ? { near: item.near } : {}),
            ...(item.side === 'right' || item.side === 'below' ? { side: item.side } : {}),
            ...(rawAt ? { at: rawAt } : {}),
            ...(typeof item.w === 'number' ? { w: item.w } : {}),
            ...(typeof item.h === 'number' ? { h: item.h } : {}),
            ...(item.dryRun === true ? { dryRun: true } : {}),
            ...(item.replyTo !== undefined ? { replyTo: item.replyTo as string } : {}),
            ...timing,
          },
        };
      }
      case 'canvas-update': {
        if (typeof item.canvasId !== 'string' || !VFS_RPC_UUID_RE.test(item.canvasId)) {
          return { ok: false, id: item.id, op: item.op, error: 'canvasId must be a lowercase UUID' };
        }
        if (typeof item.objectId !== 'string' || !VFS_RPC_UUID_RE.test(item.objectId)) {
          return { ok: false, id: item.id, op: item.op, error: 'objectId must be a lowercase UUID' };
        }
        const rawAt = Array.isArray(item.at) && item.at.length === 2
          && typeof item.at[0] === 'number' && typeof item.at[1] === 'number'
          ? [item.at[0], item.at[1]] as [number, number]
          : undefined;
        return {
          ok: true,
          request: {
            type: 'vfs-mutation',
            id: item.id,
            op: 'canvas-update',
            canvasId: item.canvasId,
            objectId: item.objectId,
            ...(typeof item.baseRev === 'string' ? { baseRev: item.baseRev } : {}),
            ...(typeof item.text === 'string' ? { text: item.text } : {}),
            ...(typeof item.title === 'string' ? { title: item.title } : {}),
            ...(typeof item.color === 'string' ? { color: item.color } : {}),
            ...(typeof item.textSize === 'string' ? { textSize: item.textSize } : {}),
            ...(typeof item.moveTo === 'string' && VFS_RPC_UUID_RE.test(item.moveTo) ? { moveTo: item.moveTo } : {}),
            ...(rawAt ? { at: rawAt } : {}),
            ...(typeof item.w === 'number' ? { w: item.w } : {}),
            ...(typeof item.h === 'number' ? { h: item.h } : {}),
            ...(typeof item.locked === 'boolean' ? { locked: item.locked } : {}),
            ...(item.dryRun === true ? { dryRun: true } : {}),
            ...(item.replyTo !== undefined ? { replyTo: item.replyTo as string } : {}),
            ...timing,
          },
        };
      }
      case 'canvas-connect': {
        if (typeof item.canvasId !== 'string' || !VFS_RPC_UUID_RE.test(item.canvasId)) {
          return { ok: false, id: item.id, op: item.op, error: 'canvasId must be a lowercase UUID' };
        }
        if (typeof item.fromId !== 'string' || !VFS_RPC_UUID_RE.test(item.fromId)
          || typeof item.toId !== 'string' || !VFS_RPC_UUID_RE.test(item.toId)) {
          return { ok: false, id: item.id, op: item.op, error: 'fromId and toId must be lowercase UUIDs' };
        }
        return {
          ok: true,
          request: {
            type: 'vfs-mutation',
            id: item.id,
            op: 'canvas-connect',
            canvasId: item.canvasId,
            fromId: item.fromId,
            toId: item.toId,
            ...(typeof item.label === 'string' ? { label: item.label } : {}),
            ...(item.route === 'straight' || item.route === 'elbow' ? { route: item.route } : {}),
            ...(item.heads === 'none' || item.heads === 'end' || item.heads === 'both' ? { heads: item.heads } : {}),
            ...(typeof item.color === 'string' ? { color: item.color } : {}),
            ...(item.dryRun === true ? { dryRun: true } : {}),
            ...(item.replyTo !== undefined ? { replyTo: item.replyTo as string } : {}),
            ...timing,
          },
        };
      }
      case 'canvas-group': {
        if (typeof item.canvasId !== 'string' || !VFS_RPC_UUID_RE.test(item.canvasId)) {
          return { ok: false, id: item.id, op: item.op, error: 'canvasId must be a lowercase UUID' };
        }
        if (!Array.isArray(item.objectIds) || item.objectIds.length === 0
          || item.objectIds.some(o => typeof o !== 'string' || !VFS_RPC_UUID_RE.test(o))) {
          return { ok: false, id: item.id, op: item.op, error: 'objectIds must be a non-empty array of lowercase UUIDs' };
        }
        return {
          ok: true,
          request: {
            type: 'vfs-mutation',
            id: item.id,
            op: 'canvas-group',
            canvasId: item.canvasId,
            objectIds: item.objectIds as string[],
            ...(typeof item.frameTitle === 'string' ? { frameTitle: item.frameTitle } : {}),
            ...(item.asGroup === true ? { asGroup: true } : {}),
            ...(typeof item.color === 'string' ? { color: item.color } : {}),
            ...(item.dryRun === true ? { dryRun: true } : {}),
            ...(item.replyTo !== undefined ? { replyTo: item.replyTo as string } : {}),
            ...timing,
          },
        };
      }
      case 'canvas-layout': {
        if (typeof item.canvasId !== 'string' || !VFS_RPC_UUID_RE.test(item.canvasId)) {
          return { ok: false, id: item.id, op: item.op, error: 'canvasId must be a lowercase UUID' };
        }
        if (item.algorithm !== 'layered' && item.algorithm !== 'tree' && item.algorithm !== 'grid') {
          return { ok: false, id: item.id, op: item.op, error: 'algorithm must be layered, tree, or grid' };
        }
        return {
          ok: true,
          request: {
            type: 'vfs-mutation',
            id: item.id,
            op: 'canvas-layout',
            canvasId: item.canvasId,
            algorithm: item.algorithm,
            ...(typeof item.frameId === 'string' && VFS_RPC_UUID_RE.test(item.frameId) ? { frameId: item.frameId } : {}),
            ...(Array.isArray(item.objectIds) && item.objectIds.every(o => typeof o === 'string' && VFS_RPC_UUID_RE.test(o))
              ? { objectIds: item.objectIds as string[] }
              : {}),
            ...(item.direction === 'down' || item.direction === 'right' ? { direction: item.direction } : {}),
            ...(item.dryRun === true ? { dryRun: true } : {}),
            ...(item.replyTo !== undefined ? { replyTo: item.replyTo as string } : {}),
            ...timing,
          },
        };
      }
      case 'canvas-annotate': {
        if (typeof item.canvasId !== 'string' || !VFS_RPC_UUID_RE.test(item.canvasId)) {
          return { ok: false, id: item.id, op: item.op, error: 'canvasId must be a lowercase UUID' };
        }
        if (typeof item.objectId !== 'string' || !VFS_RPC_UUID_RE.test(item.objectId)) {
          return { ok: false, id: item.id, op: item.op, error: 'objectId must be a lowercase UUID' };
        }
        if (typeof item.text !== 'string' || item.text.length === 0) {
          return { ok: false, id: item.id, op: item.op, error: 'text must be a non-empty string' };
        }
        return {
          ok: true,
          request: {
            type: 'vfs-mutation',
            id: item.id,
            op: 'canvas-annotate',
            canvasId: item.canvasId,
            objectId: item.objectId,
            text: item.text,
            ...(typeof item.color === 'string' ? { color: item.color } : {}),
            ...(item.dryRun === true ? { dryRun: true } : {}),
            ...(item.replyTo !== undefined ? { replyTo: item.replyTo as string } : {}),
            ...timing,
          },
        };
      }
      case 'canvas-delete': {
        if (typeof item.canvasId !== 'string' || !VFS_RPC_UUID_RE.test(item.canvasId)) {
          return { ok: false, id: item.id, op: item.op, error: 'canvasId must be a lowercase UUID' };
        }
        if (!Array.isArray(item.objectIds) || item.objectIds.length === 0
          || item.objectIds.some(o => typeof o !== 'string' || !VFS_RPC_UUID_RE.test(o))) {
          return { ok: false, id: item.id, op: item.op, error: 'objectIds must be a non-empty array of lowercase UUIDs' };
        }
        return {
          ok: true,
          request: {
            type: 'vfs-mutation',
            id: item.id,
            op: 'canvas-delete',
            canvasId: item.canvasId,
            objectIds: item.objectIds as string[],
            ...(item.dryRun === true ? { dryRun: true } : {}),
            ...(item.replyTo !== undefined ? { replyTo: item.replyTo as string } : {}),
            ...timing,
          },
        };
      }
      default:
        return { ok: false, id: item.id, op, error: `Unknown VFS mutation op "${String(item.op)}"` };
    }
  }

  return { ok: false, id: item.id, op, error: `Unknown VFS RPC type "${String(type)}"` };
}

// ---------------------------------------------------------------------------
// Symlink-Hardened Atomic File Helpers
// ---------------------------------------------------------------------------

function writeAllSync(fd: number, data: Uint8Array): void {
  let offset = 0;
  while (offset < data.byteLength) {
    const written = fs.writeSync(fd, data, offset, data.byteLength - offset);
    if (written <= 0) {
      throw new VfsError('VFS_STORAGE_FAILED', 'Short write while writing VFS RPC file.');
    }
    offset += written;
  }
}

/**
 * Atomically writes `data` (`0o600`) to `<dirPath>/<fileName>` via an `O_EXCL | O_NOFOLLOW` temp
 * file, `fsync`, rename, and directory `fsync`.
 *
 * When `replacePlantedSymlink` is true (used by the runner for `writeVfsRpcReply`), any planted
 * symlink at `<dirPath>/<fileName>` is unlinked and replaced atomically without ever following it.
 * When false (used by CLI writers), any existing symlink at `<dirPath>/<fileName>` is rejected.
 */
function writeAtomicRpcFile(
  dirPath: string,
  fileName: string,
  data: Uint8Array,
  replacePlantedSymlink: boolean,
): string {
  if (!fileName || fileName.includes('/') || fileName.includes('\\') || fileName.includes('\0') || fileName === '.' || fileName === '..') {
    throw new VfsError('VFS_INVALID_KEY', `Invalid VFS RPC filename "${fileName}".`);
  }
  const targetPath = path.join(dirPath, fileName);
  const existing = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (existing) {
    if (existing.isSymbolicLink()) {
      if (replacePlantedSymlink) {
        try { fs.unlinkSync(targetPath); } catch { /* May already be gone. */ }
      } else {
        throw new VfsError('VFS_STORAGE_FAILED', `Refusing to follow symbolic link at "${fileName}".`);
      }
    } else if (!existing.isFile()) {
      throw new VfsError('VFS_STORAGE_FAILED', `Expected regular file at "${fileName}".`);
    }
  }

  const tempPath = path.join(dirPath, `.${fileName}.${randomUUID()}.tmp`);
  const fd = fs.openSync(
    tempPath,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW,
    0o600,
  );
  let closed = false;
  let renamed = false;
  try {
    writeAllSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    closed = true;

    // On POSIX, rename(2) atomically replaces a symlink without following it; on Windows,
    // retrying brief contention via `whileBusy` handles transient antivirus/reader locks.
    whileBusy(() => fs.renameSync(tempPath, targetPath));
    renamed = true;
    syncDirectory(dirPath);
    return targetPath;
  } catch (err) {
    if (!closed) {
      try { fs.closeSync(fd); } catch { /* Best effort. */ }
    }
    if (!renamed) {
      try { fs.unlinkSync(tempPath); } catch { /* Best effort. */ }
    }
    throw err;
  }
}

function readRegularFileNoFollow(filePath: string, maxBytes: number): Uint8Array | undefined {
  const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!st) return undefined;
  if (st.isSymbolicLink()) {
    // Unlink the planted symlink itself (never its target) and fail closed.
    try { fs.unlinkSync(filePath); } catch { /* Best effort. */ }
    throw new VfsError('VFS_STORAGE_FAILED', `Refusing to follow symbolic link at "${path.basename(filePath)}".`);
  }
  if (!st.isFile()) {
    throw new VfsError('VFS_STORAGE_FAILED', `Expected regular file at "${path.basename(filePath)}".`);
  }

  let fd: number;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return undefined;
    if (code === 'ELOOP') {
      try { fs.unlinkSync(filePath); } catch { /* Best effort. */ }
      throw new VfsError('VFS_STORAGE_FAILED', `Refusing to follow symbolic link at "${path.basename(filePath)}".`);
    }
    throw err;
  }
  try {
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) {
      throw new VfsError('VFS_STORAGE_FAILED', `Expected regular file at "${path.basename(filePath)}".`);
    }
    if (fstat.size > maxBytes) {
      throw new VfsError(
        'VFS_LIMIT_EXCEEDED',
        `VFS RPC file "${path.basename(filePath)}" (${fstat.size} bytes) exceeds maximum allowed size (${maxBytes} bytes).`,
      );
    }
    const buf = fs.readFileSync(fd);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Safely inspects an existing subdirectory beneath `roomDir` without creating it or following
 * any symlink component. Returns the resolved path if all segments exist as real directories,
 * `undefined` if any segment does not exist, or throws `VFS_STORAGE_FAILED` if a symlink or
 * non-directory is encountered.
 */
function inspectSafeSubdir(roomDir: string, segments: readonly string[]): string | undefined {
  if (typeof roomDir !== 'string' || roomDir.length === 0 || roomDir.includes('\0')) {
    throw new VfsError('VFS_INVALID_KEY', 'roomDir must be a non-empty path.');
  }
  const resolved = path.resolve(roomDir);
  if (!fs.existsSync(resolved)) return undefined;
  const baseReal = fs.realpathSync(resolved);
  let current = baseReal;
  for (const seg of segments) {
    current = path.join(current, seg);
    const st = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!st) return undefined;
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new VfsError('VFS_STORAGE_FAILED', `Refusing symlink or non-directory at "${seg}".`);
    }
  }
  return current;
}

// ---------------------------------------------------------------------------
// Public Mailbox Functions
// ---------------------------------------------------------------------------

/** Returns the canonical reply path `<roomDir>/live/vfs-reply/<id>.json` after validating `id`. */
export function vfsRpcReplyPath(roomDir: string, id: string): string {
  if (!isValidVfsRpcId(id)) {
    throw new VfsError('VFS_INVALID_KEY', 'VFS RPC reply id must be a lowercase UUID.');
  }
  return path.join(roomDir, VFS_RPC_LIVE_DIR, VFS_RPC_REPLY_DIR, `${id}.json`);
}

/**
 * Writes a read-only VFS RPC query to `<roomDir>/outbox/q-<id>.json` (`0o600`, atomic).
 * Refuses symlinked `outbox/` or target paths.
 */
export function writeVfsRpcQuery(
  roomDir: string,
  query: VfsQueryRpcInput,
): VfsRpcWriteHandle<VfsQueryRpc> {
  const id = query.id ?? randomUUID().toLowerCase();
  const candidate = { ...query, type: 'vfs-query' as const, id };
  const parsed = parseVfsOutboxItem(candidate);
  if (!parsed.ok || parsed.request.type !== 'vfs-query') {
    throw new VfsError('VFS_INVALID_KEY', `Invalid VFS RPC query: ${parsed.ok ? 'unexpected type' : parsed.error}.`);
  }
  const baseReal = prepareBaseDir(roomDir);
  const outboxDir = ensureSafeDir(baseReal, [VFS_RPC_OUTBOX_DIR]);
  const fileName = `q-${parsed.request.id}.json`;
  const payload = Buffer.from(JSON.stringify(parsed.request), 'utf8');
  const filePath = writeAtomicRpcFile(outboxDir, fileName, payload, false);
  return { id: parsed.request.id, fileName, filePath, request: parsed.request };
}

export type WriteVfsRpcMutationOptions = {
  now?: () => number;
  ttlMs?: number;
};

/**
 * Writes a mutating VFS RPC request to `<roomDir>/outbox/<ts>-<requestId>.json` (`0o600`, atomic),
 * stamped with bounded `createdAt` and `expiresAt` (F3) so stale mutations never execute hours later.
 * Refuses symlinked `outbox/` or target paths.
 */
export function writeVfsRpcMutation(
  roomDir: string,
  mutation: VfsMutationRpcInput,
  nowOrOptions: (() => number) | WriteVfsRpcMutationOptions = () => Date.now(),
): VfsRpcWriteHandle<VfsMutationRpc> {
  const opts: WriteVfsRpcMutationOptions = typeof nowOrOptions === 'function'
    ? { now: nowOrOptions }
    : nowOrOptions;
  const nowFn = opts.now ?? (() => Date.now());
  const nowMs = Math.max(0, Math.floor(nowFn()));
  const ttlMs = opts.ttlMs !== undefined
    ? Math.max(1, Math.min(VFS_RPC_MAX_MUTATION_TTL_MS, Math.floor(opts.ttlMs)))
    : VFS_RPC_DEFAULT_MUTATION_TTL_MS;
  const createdAt = mutation.createdAt ?? nowMs;
  const expiresAt = mutation.expiresAt ?? (createdAt + ttlMs);
  const candidate = { ...mutation, type: 'vfs-mutation' as const, createdAt, expiresAt };
  const parsed = parseVfsOutboxItem(candidate);
  if (!parsed.ok || parsed.request.type !== 'vfs-mutation') {
    throw new VfsError('VFS_INVALID_KEY', `Invalid VFS RPC mutation: ${parsed.ok ? 'unexpected type' : parsed.error}.`);
  }
  const baseReal = prepareBaseDir(roomDir);
  const outboxDir = ensureSafeDir(baseReal, [VFS_RPC_OUTBOX_DIR]);
  const ts = String(nowMs).padStart(15, '0');
  const fileName = `${ts}-${parsed.request.id}.json`;
  const payload = Buffer.from(JSON.stringify(parsed.request), 'utf8');
  const filePath = writeAtomicRpcFile(outboxDir, fileName, payload, false);
  return { id: parsed.request.id, fileName, filePath, request: parsed.request };
}

/**
 * Runner-side helper: atomically writes an ephemeral `0o600` JSON reply to
 * `<roomDir>/live/vfs-reply/<id>.json`.
 *
 * Refuses symlinked `live/` or `live/vfs-reply/` directories, and safely replaces any symlink
 * pre-planted at `<id>.json` without ever following it or writing to its target.
 */
export function writeVfsRpcReply(
  roomDir: string,
  id: string,
  reply: VfsRpcReply,
): string {
  if (!isValidVfsRpcId(id)) {
    throw new VfsError('VFS_INVALID_KEY', 'VFS RPC reply id must be a lowercase UUID.');
  }
  const baseReal = prepareBaseDir(roomDir);
  const replyDir = ensureSafeDir(baseReal, [VFS_RPC_LIVE_DIR, VFS_RPC_REPLY_DIR]);
  const payload = Buffer.from(JSON.stringify(reply), 'utf8');
  return writeAtomicRpcFile(replyDir, `${id}.json`, payload, true);
}

/**
 * CLI-side helper: watches/polls for `<roomDir>/live/vfs-reply/<id>.json`, verifies
 * `lstatSync().isFile()` + `O_NOFOLLOW`, parses the JSON reply, and **immediately unlinks the
 * reply file in `finally`** so zero plaintext rests on disk.
 */
export async function awaitVfsRpcReply<T = unknown>(
  roomDir: string,
  id: string,
  timeoutMsOrOptions: number | AwaitVfsRpcReplyOptions = VFS_RPC_DEFAULT_TIMEOUT_MS,
): Promise<VfsRpcReply<T>> {
  if (!isValidVfsRpcId(id)) {
    throw new VfsError('VFS_INVALID_KEY', 'VFS RPC reply id must be a lowercase UUID.');
  }
  const opts: AwaitVfsRpcReplyOptions = typeof timeoutMsOrOptions === 'number'
    ? { timeoutMs: timeoutMsOrOptions }
    : timeoutMsOrOptions;
  const timeoutMs = Math.max(1, Math.floor(opts.timeoutMs ?? VFS_RPC_DEFAULT_TIMEOUT_MS));
  const pollMs = Math.max(5, Math.min(250, Math.floor(opts.pollMs ?? VFS_RPC_DEFAULT_POLL_MS)));

  const baseReal = prepareBaseDir(roomDir);
  const replyDir = ensureSafeDir(baseReal, [VFS_RPC_LIVE_DIR, VFS_RPC_REPLY_DIR]);
  const fileName = `${id}.json`;

  const tryReadAndConsume = (): VfsRpcReply<T> | undefined => {
    // Re-verify parent directories were not swapped for symlinks while waiting.
    const verifiedDir = inspectSafeSubdir(roomDir, [VFS_RPC_LIVE_DIR, VFS_RPC_REPLY_DIR]);
    if (!verifiedDir) return undefined;
    const currentPath = path.join(verifiedDir, fileName);

    let consumed = false;
    let rawBytes: Uint8Array | undefined;
    try {
      rawBytes = readRegularFileNoFollow(currentPath, VFS_RPC_MAX_REPLY_BYTES);
      if (!rawBytes) return undefined;
      consumed = true;
      const text = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);
      const parsed = JSON.parse(text) as unknown;
      if (!isPlainRecord(parsed) || typeof parsed.ok !== 'boolean' || typeof parsed.id !== 'string') {
        throw new VfsError('VFS_INVALID_ENVELOPE', `Malformed VFS RPC reply JSON for ${id}.`);
      }
      if (parsed.id !== id) {
        throw new VfsError('VFS_INVALID_ENVELOPE', `Mismatched VFS RPC reply id: expected ${id}, got ${parsed.id}.`);
      }
      return parsed as VfsRpcReply<T>;
    } finally {
      if (consumed) {
        try { fs.unlinkSync(currentPath); } catch { /* Already unlinked. */ }
      }
    }
  };

  // Immediate check before attaching watcher/timers.
  const immediate = tryReadAndConsume();
  if (immediate !== undefined) return immediate;

  if (opts.signal?.aborted) {
    throw new VfsRpcTimeoutError(id, 0);
  }

  return await new Promise<VfsRpcReply<T>>((resolve, reject) => {
    let settled = false;
    let watcher: fs.FSWatcher | undefined;
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (watcher) {
        try { watcher.close(); } catch { /* Best effort. */ }
        watcher = undefined;
      }
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = undefined;
      }
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = undefined;
      }
      if (opts.signal) {
        opts.signal.removeEventListener('abort', onAbort);
      }
    };

    const finishOk = (reply: VfsRpcReply<T>) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(reply);
    };

    const finishErr = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const check = () => {
      if (settled) return;
      try {
        const reply = tryReadAndConsume();
        if (reply !== undefined) finishOk(reply);
      } catch (err) {
        finishErr(err);
      }
    };

    const onAbort = () => {
      finishErr(new VfsRpcTimeoutError(id, timeoutMs));
    };

    if (opts.signal) {
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      watcher = fs.watch(replyDir, (_eventType, changedName) => {
        if (!changedName || changedName === fileName) {
          check();
        }
      });
      watcher.on('error', () => {
        // Polling fallback continues safely if fs.watch encounters a transient platform error.
      });
    } catch {
      // Fall back silently to polling when fs.watch is unavailable in a confined sandbox.
    }

    pollTimer = setInterval(check, pollMs);
    deadlineTimer = setTimeout(() => {
      // One final check at the deadline before reporting timeout.
      check();
      if (!settled) {
        finishErr(new VfsRpcTimeoutError(id, timeoutMs));
      }
    }, timeoutMs);

    // Check once more right after registering watcher to avoid any race between initial read and watch.
    check();
  });
}

/**
 * Purges:
 * 1. Orphaned replies older than `maxAgeMs` (default 30s) and stale `*.tmp` files (>60s) in `<roomDir>/live/vfs-reply/`.
 * 2. Stale `q-*.json` queries (> `maxAgeMs`), expired queued `vfs-mutation` files (`now > expiresAt`
 *    or age > `mutationMaxAgeMs`), and stale `*.tmp` files (>60s) in `<roomDir>/outbox/`.
 *
 * Refuses to follow symlinked `live/`, `live/vfs-reply/`, or `outbox/` directories; unlinks any
 * planted symlinks found *inside* them immediately without following their targets.
 */
export function sweepStaleVfsRpcReplies(
  roomDir: string,
  maxAgeMs = VFS_RPC_STALE_MAX_AGE_MS,
  now: () => number = () => Date.now(),
  mutationMaxAgeMs = VFS_RPC_MAX_MUTATION_TTL_MS,
  tmpMaxAgeMs = VFS_RPC_TMP_SWEEP_AGE_MS,
): { removedReplies: number; removedQueries: number; removedMutations: number; removedTemps: number } {
  const nowMs = now();
  const cutoff = nowMs - Math.max(0, maxAgeMs);
  const mutationCutoff = nowMs - Math.max(0, mutationMaxAgeMs);
  const tmpCutoff = nowMs - Math.max(0, tmpMaxAgeMs);
  let removedReplies = 0;
  let removedQueries = 0;
  let removedMutations = 0;
  let removedTemps = 0;

  // 1. Sweep `<roomDir>/live/vfs-reply/`.
  try {
    const replyDir = inspectSafeSubdir(roomDir, [VFS_RPC_LIVE_DIR, VFS_RPC_REPLY_DIR]);
    if (replyDir) {
      for (const entry of fs.readdirSync(replyDir)) {
        const entryPath = path.join(replyDir, entry);
        let st: fs.Stats | undefined;
        try {
          st = fs.lstatSync(entryPath, { throwIfNoEntry: false });
        } catch {
          continue;
        }
        if (!st) continue;
        if (st.isSymbolicLink()) {
          // Always remove planted symlinks immediately without following their target.
          try { fs.unlinkSync(entryPath); removedReplies++; } catch { /* Best effort. */ }
          continue;
        }
        if (!st.isFile()) continue;
        if (entry.endsWith('.tmp')) {
          if (st.mtimeMs <= tmpCutoff) {
            try { fs.unlinkSync(entryPath); removedTemps++; } catch { /* Best effort. */ }
          }
          continue;
        }
        if (st.mtimeMs <= cutoff) {
          try { fs.unlinkSync(entryPath); removedReplies++; } catch { /* Best effort. */ }
        }
      }
    }
  } catch {
    // Refuse to descend into a symlinked live/ or live/vfs-reply/ directory without throwing in prune().
  }

  // 2. Sweep stale `q-*.json` queries, expired `vfs-mutation` items, and stale `*.tmp` files in `<roomDir>/outbox/`.
  try {
    const outboxDir = inspectSafeSubdir(roomDir, [VFS_RPC_OUTBOX_DIR]);
    if (outboxDir) {
      for (const entry of fs.readdirSync(outboxDir)) {
        const entryPath = path.join(outboxDir, entry);
        let st: fs.Stats | undefined;
        try {
          st = fs.lstatSync(entryPath, { throwIfNoEntry: false });
        } catch {
          continue;
        }
        if (!st) continue;
        if (entry.endsWith('.tmp')) {
          if (st.isSymbolicLink() || (st.isFile() && st.mtimeMs <= tmpCutoff)) {
            try { fs.unlinkSync(entryPath); removedTemps++; } catch { /* Best effort. */ }
          }
          continue;
        }
        if (!entry.endsWith('.json')) continue;
        if (entry.startsWith('q-')) {
          if (st.isSymbolicLink()) {
            try { fs.unlinkSync(entryPath); removedQueries++; } catch { /* Best effort. */ }
            continue;
          }
          if (st.isFile() && st.mtimeMs <= cutoff) {
            try { fs.unlinkSync(entryPath); removedQueries++; } catch { /* Best effort. */ }
          }
          continue;
        }
        // Inspect non-`q-` JSON files only to expire queued `vfs-mutation` items (never chat/task/decision outbox files).
        if (!st.isFile()) continue;
        let parsedJson: unknown;
        try {
          const bytes = readRegularFileNoFollow(entryPath, VFS_RPC_MAX_REPLY_BYTES);
          if (!bytes) continue;
          parsedJson = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        } catch {
          continue;
        }
        if (!isPlainRecord(parsedJson) || parsedJson.type !== 'vfs-mutation') continue;
        const rawExpiresAt = parsedJson.expiresAt;
        const expiredByField = typeof rawExpiresAt === 'number' && Number.isFinite(rawExpiresAt) && nowMs > rawExpiresAt;
        const expiredByAge = rawExpiresAt === undefined && st.mtimeMs <= mutationCutoff;
        if (!expiredByField && !expiredByAge) continue;
        const reqId = typeof parsedJson.id === 'string' ? parsedJson.id : '';
        if (isValidVfsRpcId(reqId)) {
          try {
            writeVfsRpcReply(roomDir, reqId, {
              ok: false,
              id: reqId,
              op: typeof parsedJson.op === 'string' ? parsedJson.op : undefined,
              status: 408,
              code: 'VFS_REQUEST_EXPIRED',
              error: `Queued VFS mutation ${reqId} expired before delivery. Retry with the same --request-id ${reqId} or re-read the document.`,
            });
          } catch { /* Best effort. */ }
        }
        try { fs.unlinkSync(entryPath); removedMutations++; } catch { /* Best effort. */ }
      }
    }
  } catch {
    // Refuse to descend into a symlinked outbox/ directory.
  }

  return { removedReplies, removedQueries, removedMutations, removedTemps };
}
