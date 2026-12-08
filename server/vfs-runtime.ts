/**
 * Bridge Room VFS Runtime & RPC Dispatcher (`server/vfs-runtime.ts`).
 *
 * Manages the single persistent `VfsRoomEngine` owned by `runBridge`:
 * - Selects `MemoryVfsStore` for stateless (`useMemoryOnly`) tests.
 * - Prefers native `WormDbFfiVfsStore` rooted at `<roomDir>/vfs` when `libwormdb_ffi` is
 *   present and loads cleanly, falling back seamlessly to crash-safe `BunFileVfsStore` when
 *   the native shared library is absent or incompatible.
 * - Derives the room-and-device-scoped at-rest sealing key via `deriveVfsDeviceSealKey`.
 * - Persists a sealed monotonic VFS change cursor + ring-buffer headers (F5) and sealed
 *   request-fingerprint idempotency receipts (F2) inside `VfsRoomStore` so runner restarts
 *   preserve cursor monotonicity and reject `(actor, requestId)` reuse across different ops.
 * - Enforces F1 overwrite protection (`--base-rev` / `--create-only`), F6 bounded `vfs-diff`
 *   output caps (<= 512 KiB), F7 `canWrite` exception isolation, and F8 canonical §7.1 flags.
 */

import fs from 'node:fs';
import path from 'node:path';
import { importEncPrivateJwk, type SignFn } from '../src/browser/relay-crypto.ts';
import {
  CanvasError,
  CanvasRoomEngine,
  createCanvasEngineFromVfs,
  type CanvasColorPreset,
  type CanvasHandPacket,
  type CanvasObjectType,
  type CanvasRecordPacket,
  type CanvasShapeKind,
  type CanvasTextSize,
} from '../src/browser/canvas/index.ts';
import {
  VFS_KEY_PREFIX,
  VFS_MAX_RECEIPTS_PER_ACTOR,
  VfsError,
  VfsObjKind,
} from '../src/browser/vfs/constants.ts';
import {
  VfsRoomEngine,
  VfsUnauthorizedError,
  type VfsActorRole,
  type VfsChangeEvent,
  type VfsDiffHunk,
  type VfsDiffLine,
} from '../src/browser/vfs/engine.ts';
import {
  deriveVfsDeviceSealKey,
  openVfsEnvelope,
  sealVfsEnvelope,
  sha256Hex,
  utf8Bytes,
} from '../src/browser/vfs/envelope.ts';
import { VfsInvalidOpError, VfsSizeLimitError } from '../src/browser/vfs/fuguemax.ts';
import { VfsConflictError } from '../src/browser/vfs/patch.ts';
import { VfsPathError, foldVfsPath, normalizeVfsPath } from '../src/browser/vfs/path.ts';
import {
  MemoryVfsStore,
  type VfsRoomStore,
  type VfsStore,
  type VfsStoreKind,
  type VfsStoreQuotas,
} from '../src/browser/vfs/store.ts';
import type { VfsRecordPacket } from '../src/browser/vfs/wire.ts';
import { defaultOptions } from './daemon.ts';
import { DEFAULT_CANVAS_ENABLED, parseCanvasEnv, readVfsConfig } from './vfs-config.ts';
import { BunFileVfsStore } from './persistence/vfs-bunfile.ts';
import { WormDbFfiVfsStore } from './persistence/vfs-wormdb.ts';
import {
  VFS_RPC_DEFAULT_DIFF_CONTEXT_LINES,
  WAITING_FOR_ROSTER_MESSAGE,
  VFS_RPC_DEFAULT_DIFF_MAX_BYTES,
  VFS_RPC_DEFAULT_HISTORY_LIMIT,
  VFS_RPC_DEFAULT_READ_LIMIT,
  VFS_RPC_MAX_DIFF_BYTES,
  VFS_RPC_MAX_DIFF_CONTEXT_LINES,
  VFS_RPC_MAX_HISTORY_LIMIT,
  VFS_RPC_MAX_READ_LIMIT,
  VFS_RPC_UUID_RE,
  canvasDisabledReply,
  isCanvasRpcOp,
  parseVfsOutboxItem,
  type VfsChangesReplyData,
  type VfsDeleteReplyData,
  type VfsDiffReplyData,
  type VfsDocReplyData,
  type VfsHistoryReplyData,
  type VfsListReplyData,
  type VfsMutationOp,
  type VfsMutationRpc,
  type VfsPatchReplyData,
  type VfsReadReplyData,
  type VfsRemoveReplyData,
  type VfsRestoreReplyData,
  type VfsRevertReplyData,
  type VfsStateReplyData,
  type VfsUpsertReplyData,
  type VfsRpcErrorReply,
  type VfsRpcOp,
  type VfsRpcReply,
  type VfsRpcRequest,
  type VfsWriteReplyData,
} from './vfs-rpc.ts';

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

export type OpenBridgeVfsRuntimeOptions = {
  /** Agent/person room directory (`<dataDir>/browser-agents/<roomId>`). Unused when `useMemoryOnly` is true. */
  roomDir?: string;
  roomId: string;
  selfMemberId: string;
  selfDeviceId: string;
  selfSignPublicKey?: string;
  selfRole?: VfsActorRole;
  /** Device ECDH private key (`CryptoKey` or `JsonWebKey` from `identity.encPrivateJwk`). */
  selfEncPrivateKey?: CryptoKey | JsonWebKey;
  /** Alias for `selfEncPrivateKey` (accepts `CryptoKey`, `CryptoKeyPair`, or `JsonWebKey`). */
  selfEncKey?: CryptoKey | CryptoKeyPair | JsonWebKey;
  selfEncVersion?: number;
  /** Device ECDSA P-256 signing callback (`SignFn`). */
  sign?: SignFn;
  /** Optional ECDSA P-256 signing key (`CryptoKey`, `CryptoKeyPair`, or `JsonWebKey`). */
  selfSignKey?: CryptoKey | CryptoKeyPair | JsonWebKey;
  /** Optional explicit 32-byte at-rest sealing key; derived via `deriveVfsDeviceSealKey` when omitted. */
  deviceSealKey?: Uint8Array;
  /** Optional secret input for `deriveVfsDeviceSealKey` (defaults to `selfEncPrivateKey`). */
  identitySecret?: CryptoKey | JsonWebKey | Uint8Array;
  isHost?: boolean;
  pinnedHost?: string;
  /** In-memory store mode (unit tests only; production stateless runners do not open VFS). */
  useMemoryOnly?: boolean;
  /** Optional explicit path to `libwormdb_ffi.{so,dylib,dll}`; defaults to `defaultOptions().libraryPath`. */
  libraryPath?: string;
  /** Optional per-room Hot KV / Cold CAS storage quotas. */
  quotas?: VfsStoreQuotas;
  /** Optional diagnostic logger for native-library fallback messages. */
  log?: (message: string) => void;
  /** Debounce window (ms) for coalescing sealed change-feed KV writes (default 250 ms; flushed in close() and cursor reads). */
  changeFeedDebounceMs?: number;
  /** Enables Multiplayer Canvas (ON by default when Room VFS & signing key are present; disable via `canvasEnabled: false` or `MESHROOMS_CANVAS=0`). */
  canvasEnabled?: boolean;
  /**
   * Optional callback returning the count of active admitted `role === 'agent'` members
   * from the room's host-signed verified roster so `CanvasRoomEngine` divides the 50%
   * combined agent pool cleanly across `1/N` admitted agents (PR #318 follow-up).
   */
  getAdmittedAgentCount?: () => number | undefined;
  now?: () => number;
};

export type BridgeVfsFloorCheck =
  | boolean
  | ((req: VfsMutationRpc) => boolean | { allowed: boolean; reason?: string });

export type BridgeVfsRpcContext = {
  /**
   * Floor authorization check for mutations (`vfs-write`, `vfs-patch`, `vfs-revert`, `vfs-delete`, `canvas-*`).
   * Checked BEFORE invoking `VfsRoomEngine` / `CanvasRoomEngine`; rejected with `403 VFS_FLOOR_BLOCKED` when false.
   * Read-only queries ignore this.
   */
  canWrite: BridgeVfsFloorCheck;
  /** Optional refusal reason used when `canWrite` is `false` (or returns `{ allowed: false }`). */
  floorRefusal?: string;
  /** Optional member ID override for mutations (defaults to `engine.selfMemberId`). */
  actorMemberId?: string;
  /** Optional actor role override for mutations (defaults to `engine.selfRole`). */
  actorRole?: VfsActorRole;
  /** Broadcasts outbound encrypted `VfsRecordPacket`s to WebRTC peers and E2E relay. */
  broadcast: (packets: readonly VfsRecordPacket[]) => void | Promise<void>;
  /** Broadcasts outbound encrypted `CanvasRecordPacket`s to Canvas-capable peers (never wakes chat). */
  broadcastCanvas?: (packets: readonly CanvasRecordPacket[]) => void | Promise<void>;
  /** Sends a `canvas-hand` packet BEFORE signing and broadcasting a canvas call's ops (`02` §4.5). */
  sendCanvasHand?: (hand: CanvasHandPacket) => void | Promise<void>;
  /** True when `replyTo` references an addressing human message (unlocks 200-object agent call cap, `03` §9.4). */
  isReplyAddressingHuman?: (replyTo: string | undefined) => boolean;
  /** Optional hook invoked after a non-replayed mutation succeeds. */
  onVfsChange?: (op: VfsMutationOp, nodeId: string) => void;
};

export type BridgeVfsRuntime = {
  readonly engine: VfsRoomEngine;
  readonly canvasEngine?: CanvasRoomEngine;
  readonly store: VfsStore;
  readonly roomStore: VfsRoomStore;
  readonly storeKind: VfsStoreKind;
  handleRpcRequest: (rawRequest: VfsRpcRequest | unknown, ctx: BridgeVfsRpcContext) => Promise<VfsRpcReply>;
  close: () => Promise<void>;
};

// ---------------------------------------------------------------------------
// Internal Types & Constants
// ---------------------------------------------------------------------------

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const MAX_PERSISTED_CHANGE_EVENTS = 200;

type PersistedChangeFeed = {
  v: 1;
  cursor: number;
  events: VfsChangeEvent[];
};

type PersistedRuntimeReceipt = {
  v: 1;
  requestId: string;
  actorMemberId: string;
  op: VfsMutationOp;
  fingerprint: string;
  replyData: Record<string, unknown>;
  at: number;
};

function runtimeChangeCursorKey(roomId: string): string {
  return `${VFS_KEY_PREFIX}${roomId.toLowerCase()}:local:change-cursor`;
}

function runtimeReceiptPrefix(roomId: string): string {
  return `${VFS_KEY_PREFIX}${roomId.toLowerCase()}:local:rpc-req:`;
}

function runtimeReceiptKey(roomId: string, actorMemberId: string, requestId: string): string {
  return `${runtimeReceiptPrefix(roomId)}${actorMemberId.toLowerCase()}:${requestId.toLowerCase()}`;
}

function runtimeReceiptMapKey(actorMemberId: string, requestId: string): string {
  return `${actorMemberId.toLowerCase()}:${requestId.toLowerCase()}`;
}

// ---------------------------------------------------------------------------
// Internal Helpers
// ---------------------------------------------------------------------------

function isCryptoKey(value: unknown): value is CryptoKey {
  return typeof CryptoKey !== 'undefined' && value instanceof CryptoKey;
}

function isCryptoKeyPair(value: unknown): value is CryptoKeyPair {
  return !!value && typeof value === 'object' && 'privateKey' in value && isCryptoKey((value as CryptoKeyPair).privateKey);
}

async function resolveEncPrivateKey(options: OpenBridgeVfsRuntimeOptions): Promise<CryptoKey> {
  const raw = options.selfEncPrivateKey ?? options.selfEncKey;
  if (!raw) {
    throw new VfsError('VFS_INVALID_KEY', 'openBridgeVfsRuntime requires selfEncPrivateKey or selfEncKey.');
  }
  if (isCryptoKey(raw)) return raw;
  if (isCryptoKeyPair(raw)) return raw.privateKey;
  return await importEncPrivateJwk(raw as JsonWebKey, false);
}

async function resolveSignKeyOption(
  raw: CryptoKey | CryptoKeyPair | JsonWebKey | undefined,
): Promise<CryptoKey | CryptoKeyPair | undefined> {
  if (!raw) return undefined;
  if (isCryptoKey(raw) || isCryptoKeyPair(raw)) return raw;
  return await crypto.subtle.importKey(
    'jwk',
    raw,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
}

/**
 * Distinguishes native FFI load / symbol / platform errors (safe to fall back to `BunFileVfsStore`)
 * from security / corruption failures like symlink rejection (must fail closed).
 */
function shouldFallbackToBunFileStore(err: unknown): boolean {
  if (err instanceof VfsError) {
    if (err.code !== 'VFS_STORAGE_FAILED') return false;
    const msg = err.message.toLowerCase();
    if (msg.includes('symlink') || msg.includes('symbolic link') || msg.includes('invalid storage')) {
      return false;
    }
    return /not found|enoent|dlopen|symbol|architecture|wormdb/i.test(msg);
  }
  return true;
}

async function openRoomStore(options: OpenBridgeVfsRuntimeOptions): Promise<{
  store: VfsStore;
  roomStore: VfsRoomStore;
  storeKind: VfsStoreKind;
}> {
  if (options.useMemoryOnly) {
    const store = new MemoryVfsStore();
    const roomStore = await store.openRoom(options.roomId, options.quotas);
    return { store, roomStore, storeKind: 'memory' };
  }

  if (!options.roomDir || typeof options.roomDir !== 'string' || options.roomDir.includes('\0')) {
    throw new VfsError('VFS_INVALID_KEY', 'openBridgeVfsRuntime requires roomDir unless useMemoryOnly is true.');
  }

  const vfsBaseDir = path.join(options.roomDir, 'vfs');
  const libraryPath = options.libraryPath ?? defaultOptions().libraryPath;

  if (libraryPath && fs.existsSync(libraryPath)) {
    const wormStore = new WormDbFfiVfsStore({ baseDir: vfsBaseDir, libraryPath });
    try {
      const roomStore = await wormStore.openRoom(options.roomId, options.quotas);
      return { store: wormStore, roomStore, storeKind: 'wormdb-ffi' };
    } catch (err) {
      await wormStore.close().catch(() => {});
      if (!shouldFallbackToBunFileStore(err)) {
        throw err;
      }
      options.log?.(
        `vfs: native WormDB FFI unavailable (${err instanceof Error ? err.message : String(err)}); falling back to BunFileVfsStore`,
      );
    }
  } else {
    options.log?.('vfs: native WormDB FFI library not found; using BunFileVfsStore');
  }

  const bunStore = new BunFileVfsStore({ baseDir: vfsBaseDir });
  try {
    const roomStore = await bunStore.openRoom(options.roomId, options.quotas);
    return { store: bunStore, roomStore, storeKind: 'bun-file' };
  } catch (err) {
    await bunStore.close().catch(() => {});
    throw err;
  }
}

/** Truncates a UTF-8 string cleanly at `maxBytes` without ever splitting a multi-byte scalar. */
function truncateUtf8Bytes(text: string, maxBytes: number): { text: string; bytes: number; truncated: boolean } {
  const full = utf8Bytes(text);
  if (full.byteLength <= maxBytes) {
    return { text, bytes: full.byteLength, truncated: false };
  }
  let end = Math.max(0, maxBytes);
  while (end > 0 && end < full.byteLength && (full[end]! & 0xc0) === 0x80) {
    end--;
  }
  const slice = full.subarray(0, end);
  return {
    text: utf8Decoder.decode(slice),
    bytes: slice.byteLength,
    truncated: true,
  };
}

/** Splits document text into lines retaining each line's trailing newline (`""` -> `[]`). */
function splitDocumentLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 0x0a) {
      lines.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) {
    lines.push(text.slice(start));
  }
  return lines;
}

/**
 * Slices a document by 1-based inclusive `[startLine, endLine]` and bounds the result to
 * `maxBytes` UTF-8 bytes without splitting any multi-byte Unicode scalar value.
 */
function sliceDocumentRead(
  fullText: string,
  opts: { startLine?: number; endLine?: number; maxBytes?: number },
): {
  content: string;
  bytes: number;
  sizeBytes: number;
  totalLines: number;
  startLine: number;
  endLine: number;
  maxBytes: number;
  truncated: boolean;
  nextStartLine?: number;
} {
  const sizeBytes = utf8Bytes(fullText).byteLength;
  const maxBytes = Math.max(1, Math.min(VFS_RPC_MAX_READ_LIMIT, opts.maxBytes ?? VFS_RPC_DEFAULT_READ_LIMIT));
  const lines = splitDocumentLines(fullText);
  const totalLines = lines.length;
  const reqStart = opts.startLine ?? 1;

  if (totalLines === 0 || reqStart > totalLines) {
    return {
      content: '',
      bytes: 0,
      sizeBytes,
      totalLines,
      startLine: 0,
      endLine: 0,
      maxBytes,
      truncated: false,
    };
  }

  const reqEnd = Math.min(totalLines, opts.endLine ?? totalLines);
  const chosen: string[] = [];
  let usedBytes = 0;
  let lastLine = reqStart - 1;
  let cutByBytes = false;

  for (let lineNo = reqStart; lineNo <= reqEnd; lineNo++) {
    const line = lines[lineNo - 1]!;
    const lineBytes = utf8Bytes(line).byteLength;
    if (usedBytes + lineBytes <= maxBytes) {
      chosen.push(line);
      usedBytes += lineBytes;
      lastLine = lineNo;
      continue;
    }
    if (chosen.length === 0) {
      // Single line exceeds maxBytes: return a code-point-safe prefix so forward progress is guaranteed.
      const prefix = truncateUtf8Bytes(line, maxBytes);
      chosen.push(prefix.text);
      usedBytes = prefix.bytes;
      lastLine = lineNo;
    }
    cutByBytes = true;
    break;
  }

  const content = chosen.join('');
  const hasMoreAfterSlice = lastLine < totalLines;
  const truncated = cutByBytes || (opts.endLine !== undefined && reqEnd < totalLines);
  const nextStartLine = cutByBytes
    ? (lastLine < totalLines ? lastLine + 1 : undefined)
    : (hasMoreAfterSlice ? lastLine + 1 : undefined);

  return {
    content,
    bytes: usedBytes,
    sizeBytes,
    totalLines,
    startLine: reqStart,
    endLine: lastLine,
    maxBytes,
    truncated,
    ...(truncated && nextStartLine !== undefined ? { nextStartLine } : {}),
  };
}

/** Validates and normalizes an optional `--prefix` directory/path filter for `vfs-list`. */
function normalizeListPrefix(rawPrefix: string): string {
  const trailingSlash = rawPrefix.endsWith('/');
  const trimmed = trailingSlash ? rawPrefix.slice(0, -1) : rawPrefix;
  if (!trimmed) {
    throw new VfsError('VFS_INVALID_PATH', 'Invalid --prefix: leading or bare "/" is not allowed.');
  }
  const normalized = normalizeVfsPath(trimmed);
  return trailingSlash ? `${normalized}/` : normalized;
}

type DiffLineOp = { type: 'context' | 'add' | 'del'; text: string };

/** Splits text into diff lines (without trailing `\n`, matching `engine.ts` unified diff semantics). */
function splitLinesForDiff(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Bounded LCS line diff (exact up to 400k DP cells, clean trim + replace fallback beyond). */
function computeLineDiffOps(aLines: string[], bLines: string[]): DiffLineOp[] {
  let prefix = 0;
  const minLen = Math.min(aLines.length, bLines.length);
  while (prefix < minLen && aLines[prefix] === bLines[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < minLen - prefix
    && aLines[aLines.length - 1 - suffix] === bLines[bLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const out: DiffLineOp[] = [];
  for (let i = 0; i < prefix; i++) out.push({ type: 'context', text: aLines[i]! });

  const midA = aLines.slice(prefix, aLines.length - suffix);
  const midB = bLines.slice(prefix, bLines.length - suffix);
  const m = midA.length;
  const n = midB.length;

  if (m === 0) {
    for (const line of midB) out.push({ type: 'add', text: line });
  } else if (n === 0) {
    for (const line of midA) out.push({ type: 'del', text: line });
  } else if (m * n <= 400_000) {
    const stride = n + 1;
    const dp = new Int32Array((m + 1) * stride);
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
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
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        out.push({ type: 'context', text: midA[i]! });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
        out.push({ type: 'del', text: midA[i]! });
        i++;
      } else {
        out.push({ type: 'add', text: midB[j]! });
        j++;
      }
    }
    while (i < m) out.push({ type: 'del', text: midA[i++]! });
    while (j < n) out.push({ type: 'add', text: midB[j++]! });
  } else {
    for (const line of midA) out.push({ type: 'del', text: line });
    for (const line of midB) out.push({ type: 'add', text: line });
  }

  for (let i = aLines.length - suffix; i < aLines.length; i++) {
    out.push({ type: 'context', text: aLines[i]! });
  }
  return out;
}

/**
 * Builds a unified diff with configurable `contextLines` and enforces a strict byte cap (`maxBytes`)
 * on BOTH the rendered unified string AND the `hunks` array so `vfs-diff` replies stay safely under
 * `VFS_RPC_MAX_REPLY_BYTES` (F6).
 */
function buildBoundedUnifiedDiff(
  displayPath: string,
  fromText: string,
  toText: string,
  contextLines: number,
  maxBytes: number,
): {
  hunks: VfsDiffHunk[];
  unified: string;
  addedLines: number;
  removedLines: number;
  identical: boolean;
  truncated: boolean;
  diffBytes: number;
  totalDiffBytes: number;
} {
  if (fromText === toText) {
    return {
      hunks: [],
      unified: '',
      addedLines: 0,
      removedLines: 0,
      identical: true,
      truncated: false,
      diffBytes: 0,
      totalDiffBytes: 0,
    };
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

  const allHunks: VfsDiffHunk[] = [];
  let idx = 0;
  while (idx < annotated.length) {
    while (idx < annotated.length && annotated[idx]!.type === 'context') idx++;
    if (idx >= annotated.length) break;

    const hunkStart = Math.max(0, idx - contextLines);
    let hunkEnd = idx;
    while (hunkEnd < annotated.length) {
      while (hunkEnd < annotated.length && annotated[hunkEnd]!.type !== 'context') hunkEnd++;
      let ctxRun = 0;
      while (hunkEnd + ctxRun < annotated.length && annotated[hunkEnd + ctxRun]!.type === 'context') {
        ctxRun++;
      }
      if (hunkEnd + ctxRun < annotated.length && ctxRun <= contextLines * 2) {
        hunkEnd += ctxRun;
      } else {
        hunkEnd = Math.min(annotated.length, hunkEnd + contextLines);
        break;
      }
    }

    const slice = annotated.slice(hunkStart, hunkEnd);
    let oldLines = 0;
    let newLines = 0;
    const lines: VfsDiffLine[] = [];
    for (const item of slice) {
      if (item.type === 'context') {
        oldLines++;
        newLines++;
        lines.push({ type: 'context', text: item.text });
      } else if (item.type === 'del') {
        oldLines++;
        lines.push({ type: 'del', text: item.text });
      } else {
        newLines++;
        lines.push({ type: 'add', text: item.text });
      }
    }

    const first = slice[0]!;
    allHunks.push({
      oldStart: oldLines === 0 ? Math.max(0, first.oldLine - 1) : first.oldLine,
      oldLines,
      newStart: newLines === 0 ? Math.max(0, first.newLine - 1) : first.newLine,
      newLines,
      lines,
    });
    idx = hunkEnd;
  }

  const formatDiffLine = (line: VfsDiffLine): string =>
    `${line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}${line.text}`;

  const headerLines = [`--- a/${displayPath}`, `+++ b/${displayPath}`];
  const fullUnifiedLines = [...headerLines];
  for (const h of allHunks) {
    fullUnifiedLines.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`);
    for (const line of h.lines) {
      fullUnifiedLines.push(formatDiffLine(line));
    }
  }
  const fullUnified = `${fullUnifiedLines.join('\n')}\n`;
  const totalDiffBytes = utf8Bytes(fullUnified).byteLength;

  if (totalDiffBytes <= maxBytes) {
    return {
      hunks: allHunks,
      unified: fullUnified,
      addedLines,
      removedLines,
      identical: false,
      truncated: false,
      diffBytes: totalDiffBytes,
      totalDiffBytes,
    };
  }

  // Strictly bound BOTH the unified diff text AND the `hunks` array within `maxBytes`.
  const trailer = `\n... [diff truncated at ${maxBytes} bytes of ${totalDiffBytes} total bytes]\n`;
  const trailerBytes = utf8Bytes(trailer).byteLength;
  const bodyBudget = Math.max(0, maxBytes - trailerBytes);

  const boundedHunks: VfsDiffHunk[] = [];
  const boundedLines: string[] = [];
  let usedBytes = 0;
  let reachedLimit = false;

  const tryPushLine = (line: string): boolean => {
    const lineWithNl = `${line}\n`;
    const b = utf8Bytes(lineWithNl).byteLength;
    if (usedBytes + b > bodyBudget) {
      reachedLimit = true;
      return false;
    }
    boundedLines.push(line);
    usedBytes += b;
    return true;
  };

  for (const hdr of headerLines) {
    if (!tryPushLine(hdr)) break;
  }

  for (const h of allHunks) {
    if (reachedLimit) break;
    const hunkHeader = `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`;
    if (!tryPushLine(hunkHeader)) break;
    const keptLines: VfsDiffLine[] = [];
    for (const line of h.lines) {
      if (!tryPushLine(formatDiffLine(line))) break;
      keptLines.push(line);
    }
    if (keptLines.length > 0) {
      boundedHunks.push({ ...h, lines: keptLines });
    }
  }

  let unified: string;
  if (boundedLines.length > 0) {
    unified = `${boundedLines.join('\n')}${trailer}`;
  } else {
    unified = truncateUtf8Bytes(fullUnified, maxBytes).text;
  }
  if (utf8Bytes(unified).byteLength > maxBytes) {
    unified = truncateUtf8Bytes(unified, maxBytes).text;
  }

  return {
    hunks: boundedHunks,
    unified,
    addedLines,
    removedLines,
    identical: false,
    truncated: true,
    diffBytes: utf8Bytes(unified).byteLength,
    totalDiffBytes,
  };
}

/** Deterministic SHA-256 fingerprint over the logical operation, target, and payload (F2). */
async function computeMutationFingerprint(req: VfsMutationRpc): Promise<string> {
  if (isCanvasRpcOp(req.op)) {
    const { createdAt: _c, expiresAt: _e, type: _t, ...rest } = req as Record<string, unknown>;
    return sha256Hex(utf8Bytes(JSON.stringify(rest)));
  }
  const vfsReq = req as Exclude<VfsMutationRpc, { op: `canvas-${string}` }>;
  const givenKind = 'targetKind' in vfsReq ? vfsReq.targetKind : undefined;
  const targetKind = givenKind ?? 'path';
  let normalizedTarget = vfsReq.nodeIdOrPath;
  if (targetKind === 'nodeId' || (givenKind === undefined && VFS_RPC_UUID_RE.test(vfsReq.nodeIdOrPath.toLowerCase()))) {
    normalizedTarget = vfsReq.nodeIdOrPath.toLowerCase();
  } else {
    try {
      normalizedTarget = foldVfsPath(normalizeVfsPath(vfsReq.nodeIdOrPath));
    } catch {
      normalizedTarget = vfsReq.nodeIdOrPath;
    }
  }

  let payload: Record<string, unknown>;
  switch (vfsReq.op) {
    case 'vfs-write':
      payload = {
        op: vfsReq.op,
        targetKind,
        target: normalizedTarget,
        baseRev: vfsReq.baseRev ?? null,
        createOnly: vfsReq.createOnly === true,
        contentSha256: await sha256Hex(utf8Bytes(vfsReq.content)),
        summary: vfsReq.summary ?? null,
      };
      break;
    case 'vfs-patch':
      payload = {
        op: vfsReq.op,
        targetKind,
        target: normalizedTarget,
        baseRev: vfsReq.baseRev,
        edits: vfsReq.edits,
        summary: vfsReq.summary ?? null,
      };
      break;
    case 'vfs-revert':
      payload = {
        op: vfsReq.op,
        targetKind,
        target: normalizedTarget,
        toRev: vfsReq.toRev,
        baseRev: vfsReq.baseRev,
        summary: vfsReq.summary ?? null,
      };
      break;
    case 'vfs-delete':
      payload = {
        op: vfsReq.op,
        targetKind,
        target: normalizedTarget,
        baseRev: vfsReq.baseRev,
        summary: vfsReq.summary ?? null,
      };
      break;
    case 'vfs-upsert':
      payload = {
        op: vfsReq.op,
        targetKind,
        target: normalizedTarget,
        baseRev: vfsReq.baseRev ?? null,
        createOnly: vfsReq.createOnly === true,
        contentSha256: await sha256Hex(utf8Bytes(vfsReq.content)),
        summary: vfsReq.summary ?? null,
      };
      break;
    case 'vfs-remove':
    case 'vfs-restore':
      payload = {
        op: vfsReq.op,
        targetKind,
        target: normalizedTarget,
        summary: vfsReq.summary ?? null,
      };
      break;
  }
  return await sha256Hex(utf8Bytes(JSON.stringify(payload)));
}

function evaluateFloorCheck(
  req: VfsMutationRpc,
  ctx: BridgeVfsRpcContext,
):
  | { allowed: true }
  | { allowed: false; status: number; code: 'VFS_FLOOR_BLOCKED' | 'VFS_INTERNAL_ERROR'; reason: string } {
  const fallback = ctx.floorRefusal || 'Floor policy currently forbids agent VFS mutations.';
  if (typeof ctx.canWrite === 'boolean') {
    return ctx.canWrite
      ? { allowed: true }
      : { allowed: false, status: 403, code: 'VFS_FLOOR_BLOCKED', reason: fallback };
  }
  try {
    const verdict = ctx.canWrite(req);
    if (typeof verdict === 'boolean') {
      return verdict
        ? { allowed: true }
        : { allowed: false, status: 403, code: 'VFS_FLOOR_BLOCKED', reason: fallback };
    }
    return verdict.allowed
      ? { allowed: true }
      : { allowed: false, status: 403, code: 'VFS_FLOOR_BLOCKED', reason: verdict.reason || fallback };
  } catch (err) {
    return {
      allowed: false,
      status: 500,
      code: 'VFS_INTERNAL_ERROR',
      reason: `Floor authorization check failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** Maps any VFS engine or validation error into a canonical HTTP-like `VfsRpcErrorReply`. */
export function mapVfsRpcError(
  id: string,
  op: VfsRpcOp | string | undefined,
  err: unknown,
): VfsRpcErrorReply {
  if (err instanceof VfsConflictError) {
    return {
      ok: false,
      id,
      ...(op ? { op } : {}),
      status: 409,
      code: 'VFS_CONFLICT',
      error: err.message,
      details: {
        baseRev: err.baseRev,
        currentRev: err.currentRev,
        reason: err.reason,
        conflicts: err.conflicts,
      },
    };
  }

  if (err instanceof VfsUnauthorizedError) {
    return {
      ok: false,
      id,
      ...(op ? { op } : {}),
      status: 403,
      code: 'VFS_UNAUTHORIZED',
      error: err.message,
      ...(err.details ? { details: err.details } : {}),
    };
  }

  if (err instanceof VfsPathError) {
    return {
      ok: false,
      id,
      ...(op ? { op } : {}),
      status: 400,
      code: 'VFS_INVALID_PATH',
      error: err.message,
      details: { reason: err.reason, rawPath: err.rawPath },
    };
  }

  if (err instanceof VfsSizeLimitError) {
    return {
      ok: false,
      id,
      ...(op ? { op } : {}),
      status: 413,
      code: 'VFS_SIZE_LIMIT',
      error: err.message,
      details: { byteLength: err.byteLength, limitBytes: err.limitBytes },
    };
  }

  if (err instanceof VfsInvalidOpError) {
    return {
      ok: false,
      id,
      ...(op ? { op } : {}),
      status: 400,
      code: 'VFS_INVALID_OP',
      error: err.message,
      details: { reason: err.reason },
    };
  }

  if (err instanceof VfsError) {
    let status = err.status;
    if (status === undefined) {
      switch (err.code) {
        case 'VFS_NOT_FOUND':
          status = 404;
          break;
        case 'VFS_ALREADY_EXISTS':
        case 'VFS_CONFLICT':
          status = 409;
          break;
        case 'VFS_EPOCH_UNAUTHORIZED':
          status = 403;
          break;
        case 'VFS_EPOCH_UNINITIALIZED':
        case 'VFS_NO_ONLINE_PEER':
        case 'VFS_STORAGE_CLOSED':
        case 'VFS_STORAGE_FENCED':
          status = 503;
          break;
        case 'VFS_LIMIT_EXCEEDED':
        case 'VFS_STORAGE_QUOTA':
          status = 413;
          break;
        case 'VFS_STORAGE_FAILED':
          status = 500;
          break;
        default:
          status = 400;
          break;
      }
    }
    return {
      ok: false,
      id,
      ...(op ? { op } : {}),
      status,
      code: err.code,
      error: err.message,
      ...(err.details ? { details: err.details } : {}),
    };
  }

  if (err instanceof CanvasError) {
    return {
      ok: false,
      id,
      ...(op ? { op } : {}),
      status: err.status,
      code: err.code,
      error: err.message,
      ...(err.details ? { details: err.details } : {}),
    };
  }

  return {
    ok: false,
    id,
    ...(op ? { op } : {}),
    status: 500,
    code: 'VFS_INTERNAL_ERROR',
    error: err instanceof Error ? err.message : String(err),
  };
}

// ---------------------------------------------------------------------------
// Public Factory
// ---------------------------------------------------------------------------

/**
 * Opens the bridge's persistent (or in-memory test) Room VFS runtime and returns
 * the engine, backing store metadata, RPC request dispatcher, and clean shutdown hook.
 */
export async function openBridgeVfsRuntime(
  options: OpenBridgeVfsRuntimeOptions,
): Promise<BridgeVfsRuntime> {
  const nowFn = options.now ?? (() => Date.now());
  const encPrivateKey = await resolveEncPrivateKey(options);
  const signKey = await resolveSignKeyOption(options.selfSignKey);
  const deviceSealKey = options.deviceSealKey
    ? new Uint8Array(options.deviceSealKey)
    : await deriveVfsDeviceSealKey(options.identitySecret ?? encPrivateKey, {
        roomId: options.roomId,
        deviceId: options.selfDeviceId,
      });

  const { store, roomStore, storeKind } = await openRoomStore(options);

  let engine: VfsRoomEngine;
  try {
    engine = await VfsRoomEngine.open({
      roomId: options.roomId,
      store: roomStore,
      selfMemberId: options.selfMemberId,
      selfDeviceId: options.selfDeviceId,
      selfSignPublicKey: options.selfSignPublicKey,
      selfRole: options.selfRole ?? 'agent',
      selfEncPrivateKey: encPrivateKey,
      selfEncVersion: options.selfEncVersion ?? 1,
      sign: options.sign,
      selfSignKey: signKey,
      deviceSealKey,
      isHost: options.isHost ?? false,
      pinnedHost: options.pinnedHost,
      now: nowFn,
    });
  } catch (err) {
    await roomStore.close().catch(() => {});
    await store.close().catch(() => {});
    throw err;
  }

  let canvasEngine: CanvasRoomEngine | undefined;
  const resolveDefaultCanvas = () => {
    const envVal = parseCanvasEnv(process.env, options.log);
    if (envVal !== undefined) return envVal;
    const roomCfg = readVfsConfig(options.roomDir);
    if (roomCfg?.canvasEnabled !== undefined) return roomCfg.canvasEnabled;
    const homeDir = options.roomDir ? path.resolve(options.roomDir, '..', '..') : undefined;
    const homeCfg = readVfsConfig(homeDir);
    if (homeCfg?.canvasEnabled !== undefined) return homeCfg.canvasEnabled;
    return DEFAULT_CANVAS_ENABLED;
  };
  const openCanvas = options.canvasEnabled !== undefined
    ? options.canvasEnabled
    : (resolveDefaultCanvas() && Boolean(options.sign || signKey));
  if (openCanvas) {
    const canvasSignFn: SignFn = options.sign
      ?? (async (value: unknown) => {
        if (!signKey) throw new VfsError('VFS_INVALID_KEY', 'Canvas requires sign or selfSignKey.');
        const priv = isCryptoKeyPair(signKey) ? signKey.privateKey : signKey;
        const { canonicalJson, bytesToBase64 } = await import('../src/browser/relay-crypto.ts');
        const sig = await crypto.subtle.sign(
          { name: 'ECDSA', hash: 'SHA-256' },
          priv,
          utf8Bytes(canonicalJson(value)),
        );
        return bytesToBase64(new Uint8Array(sig));
      });
    try {
      canvasEngine = await createCanvasEngineFromVfs({
        vfsEngine: engine,
        store: roomStore,
        sign: canvasSignFn,
        deviceSealKey,
        ...(options.getAdmittedAgentCount ? { getAdmittedAgentCount: options.getAdmittedAgentCount } : {}),
        now: nowFn,
      });
    } catch (err) {
      await engine.close().catch(() => {});
      await store.close().catch(() => {});
      throw err;
    }
  }

  const sealDeviceRecord = async (kvKey: string, payload: unknown): Promise<Uint8Array<ArrayBuffer>> => {
    const sealed = await sealVfsEnvelope({
      roomId: options.roomId,
      epoch: 0,
      objKind: VfsObjKind.DeviceLocal,
      key: deviceSealKey,
      bindingKey: kvKey,
      plaintext: utf8Bytes(JSON.stringify(payload)),
    });
    return sealed.bytes;
  };

  const openDeviceRecord = async <T>(kvKey: string, bytes: Uint8Array): Promise<T | undefined> => {
    try {
      const opened = await openVfsEnvelope({
        bytes,
        roomId: options.roomId,
        key: deviceSealKey,
        bindingKey: kvKey,
        expectedObjKind: VfsObjKind.DeviceLocal,
        expectedEpoch: 0,
      });
      return JSON.parse(utf8Decoder.decode(opened.plaintext)) as T;
    } catch {
      return undefined;
    }
  };

  // --- F5: Hydrate & maintain sealed persistent monotonic VFS change cursor ---
  const changeCursorKey = runtimeChangeCursorKey(options.roomId);
  let persistentCursor = 0;
  let persistentEvents: VfsChangeEvent[] = [];
  try {
    const rawCursor = await roomStore.kvGet(changeCursorKey);
    if (rawCursor) {
      const parsed = await openDeviceRecord<PersistedChangeFeed>(changeCursorKey, rawCursor);
      if (parsed && parsed.v === 1 && typeof parsed.cursor === 'number' && Number.isSafeInteger(parsed.cursor) && parsed.cursor >= 0) {
        persistentCursor = parsed.cursor;
        if (Array.isArray(parsed.events)) {
          persistentEvents = parsed.events.slice(-MAX_PERSISTED_CHANGE_EVENTS);
        }
      }
    }
  } catch {
    // Start fresh if unreadable; never fail open on optional passive change feed.
  }

  let closed = false;
  let persistChangeFeedChain: Promise<void> = Promise.resolve();
  let changeFeedDirty = false;
  let changeFeedTimer: ReturnType<typeof setTimeout> | undefined;
  const changeFeedDebounceMs = Math.max(0, options.changeFeedDebounceMs ?? 250);

  // R2-M9: Coalesce/debounce change-feed KV writes (250 ms default) instead of rewriting the full
  // 200-event snapshot on every single VFS event; flushed synchronously in `close()` and on explicit cursor reads.
  const flushChangeFeedPersist = async (): Promise<void> => {
    if (changeFeedTimer !== undefined) {
      clearTimeout(changeFeedTimer);
      changeFeedTimer = undefined;
    }
    if (changeFeedDirty && !closed) {
      changeFeedDirty = false;
      const snapshot: PersistedChangeFeed = {
        v: 1,
        cursor: persistentCursor,
        events: persistentEvents.slice(-MAX_PERSISTED_CHANGE_EVENTS),
      };
      persistChangeFeedChain = persistChangeFeedChain
        .then(async () => {
          if (closed) return;
          const sealed = await sealDeviceRecord(changeCursorKey, snapshot);
          if (closed) return;
          await roomStore.kvPut(changeCursorKey, sealed);
        })
        .catch(() => {
          // Best-effort persistence if store closes concurrently.
        });
    }
    await persistChangeFeedChain;
  };

  const scheduleChangeFeedPersist = () => {
    if (closed) return;
    changeFeedDirty = true;
    if (changeFeedDebounceMs === 0) {
      void flushChangeFeedPersist();
      return;
    }
    if (changeFeedTimer !== undefined) return;
    changeFeedTimer = setTimeout(() => {
      changeFeedTimer = undefined;
      void flushChangeFeedPersist();
    }, changeFeedDebounceMs);
    changeFeedTimer.unref?.();
  };

  const unsubscribeChanges = engine.onChange(event => {
    const nextCursor = ++persistentCursor;
    persistentEvents.push({ ...event, cursor: nextCursor });
    if (persistentEvents.length > MAX_PERSISTED_CHANGE_EVENTS) {
      persistentEvents.splice(0, persistentEvents.length - MAX_PERSISTED_CHANGE_EVENTS);
    }
    scheduleChangeFeedPersist();
  });

  // --- F2: Hydrate & maintain sealed request-fingerprint idempotency receipts ---
  const runtimeReceipts = new Map<string, PersistedRuntimeReceipt>();
  const receiptOrderByActor = new Map<string, string[]>();
  try {
    const scanned = await roomStore.kvScanPrefix(runtimeReceiptPrefix(options.roomId));
    const loaded: Array<{ key: string; receipt: PersistedRuntimeReceipt }> = [];
    for (const entry of scanned) {
      const rec = await openDeviceRecord<PersistedRuntimeReceipt>(entry.key, entry.value);
      if (
        rec
        && rec.v === 1
        && typeof rec.requestId === 'string'
        && typeof rec.actorMemberId === 'string'
        && typeof rec.fingerprint === 'string'
        && rec.replyData
        && typeof rec.replyData === 'object'
      ) {
        loaded.push({ key: entry.key, receipt: rec });
      }
    }
    loaded.sort((a, b) => a.receipt.at - b.receipt.at);
    for (const { receipt } of loaded) {
      const mapKey = runtimeReceiptMapKey(receipt.actorMemberId, receipt.requestId);
      runtimeReceipts.set(mapKey, receipt);
      const actorKey = receipt.actorMemberId.toLowerCase();
      const list = receiptOrderByActor.get(actorKey) ?? [];
      list.push(receipt.requestId.toLowerCase());
      receiptOrderByActor.set(actorKey, list);
    }
  } catch {
    // Non-fatal on open; new mutations still persist receipts.
  }

  const saveRuntimeReceipt = async (
    actorMemberId: string,
    requestId: string,
    op: VfsMutationOp,
    fingerprint: string,
    replyData: Record<string, unknown>,
  ): Promise<void> => {
    const storedReply = { ...replyData };
    delete storedReply.replayed;
    const receipt: PersistedRuntimeReceipt = {
      v: 1,
      requestId: requestId.toLowerCase(),
      actorMemberId,
      op,
      fingerprint,
      replyData: storedReply,
      at: nowFn(),
    };
    const kvKey = runtimeReceiptKey(options.roomId, actorMemberId, requestId);
    const sealed = await sealDeviceRecord(kvKey, receipt);
    await roomStore.kvPut(kvKey, sealed);

    const mapKey = runtimeReceiptMapKey(actorMemberId, requestId);
    runtimeReceipts.set(mapKey, receipt);
    const actorKey = actorMemberId.toLowerCase();
    const list = receiptOrderByActor.get(actorKey) ?? [];
    list.push(requestId.toLowerCase());
    receiptOrderByActor.set(actorKey, list);
    while (list.length > VFS_MAX_RECEIPTS_PER_ACTOR) {
      const oldestReqId = list.shift()!;
      runtimeReceipts.delete(runtimeReceiptMapKey(actorMemberId, oldestReqId));
      await roomStore.kvDelete(runtimeReceiptKey(options.roomId, actorMemberId, oldestReqId)).catch(() => {});
    }
  };

  const handleRpcRequest = async (
    rawRequest: VfsRpcRequest | unknown,
    ctx: BridgeVfsRpcContext,
  ): Promise<VfsRpcReply> => {
    const parsed = parseVfsOutboxItem(rawRequest);
    if (!parsed.ok) {
      return {
        ok: false,
        id: parsed.id ?? '',
        ...(parsed.op ? { op: parsed.op } : {}),
        status: 400,
        code: 'VFS_INVALID_REQUEST',
        error: parsed.error,
      };
    }

    const req = parsed.request;
    const actorMemberId = ctx.actorMemberId ?? engine.selfMemberId;
    const actorRole = ctx.actorRole ?? engine.selfRole;

    // Enforce floor policy on ALL mutations BEFORE touching VfsRoomEngine (F7: canWrite exceptions caught cleanly).
    let mutationFingerprint: string | undefined;
    if (req.type === 'vfs-mutation') {
      const floor = evaluateFloorCheck(req, ctx);
      if (!floor.allowed) {
        return {
          ok: false,
          id: req.id,
          op: req.op,
          status: floor.status,
          code: floor.code,
          error: floor.reason,
        };
      }

      // F2: Check receipt operation/target fingerprint BEFORE validating create-only / base-rev conflicts
      // so idempotent retries succeed cleanly while request-id reuse on a different op/target fails 409!
      mutationFingerprint = await computeMutationFingerprint(req);
      const existingReceipt = runtimeReceipts.get(runtimeReceiptMapKey(actorMemberId, req.id));
      if (existingReceipt) {
        if (existingReceipt.fingerprint !== mutationFingerprint) {
          return {
            ok: false,
            id: req.id,
            op: req.op,
            status: 409,
            code: 'VFS_REQUEST_ID_CONFLICT',
            error: `Request ID ${req.id} was already used for a different VFS operation (${existingReceipt.op}) or target. Generate a new --request-id UUID.`,
            details: {
              requestId: req.id,
              previousOp: existingReceipt.op,
              requestedOp: req.op,
            },
          };
        }
        return {
          ok: true,
          id: req.id,
          op: req.op,
          status: 200,
          data: { ...existingReceipt.replyData, replayed: true },
        };
      }
    }

    try {
      switch (req.op) {
        case 'vfs-list': {
          await flushChangeFeedPersist();
          let docs = engine.listDocs({ includeDeleted: req.includeDeleted ?? false });
          if (req.prefix !== undefined) {
            const normPrefix = normalizeListPrefix(req.prefix);
            const foldedPrefix = foldVfsPath(normPrefix);
            const dirBound = foldedPrefix.endsWith('/') ? foldedPrefix : `${foldedPrefix}/`;
            docs = docs.filter(d => {
              const foldedPath = foldVfsPath(d.path);
              const foldedRaw = foldVfsPath(d.rawPath);
              if (foldedPrefix.endsWith('/')) {
                return foldedPath.startsWith(foldedPrefix) || foldedRaw.startsWith(foldedPrefix);
              }
              return foldedPath === foldedPrefix
                || foldedPath.startsWith(dirBound)
                || foldedRaw === foldedPrefix
                || foldedRaw.startsWith(dirBound);
            });
          }
          const activeEpoch = engine.keyring.activeEpoch;
          const highestObservedEpoch = engine.highestObservedEpoch;
          const data: VfsListReplyData = {
            roomId: options.roomId,
            vfsCursor: persistentCursor,
            docs,
            activeEpoch,
            epochState: engine.epochState,
            ...(highestObservedEpoch > activeEpoch ? { highestObservedEpoch } : {}),
          };
          return { ok: true, id: req.id, op: req.op, status: 200, data };
        }

        case 'vfs-read': {
          const doc = engine.readDoc(
            req.nodeIdOrPath,
            req.rev !== undefined ? { rev: req.rev } : undefined,
          );
          const page = sliceDocumentRead(doc.text, {
            startLine: req.startLine,
            endLine: req.endLine,
            maxBytes: req.maxBytes,
          });
          const data: VfsReadReplyData = {
            roomId: options.roomId,
            nodeId: doc.nodeId,
            path: doc.path,
            rawPath: doc.rawPath,
            rev: doc.rev,
            content: page.content,
            bytes: page.bytes,
            sizeBytes: page.sizeBytes,
            totalLines: page.totalLines,
            startLine: page.startLine,
            endLine: page.endLine,
            maxBytes: page.maxBytes,
            truncated: page.truncated,
            ...(page.nextStartLine !== undefined ? { nextStartLine: page.nextStartLine } : {}),
            overSoftLimit: doc.overSoftLimit,
            deleted: doc.deleted,
            createdBy: doc.createdBy,
            updatedBy: doc.updatedBy,
            updatedAt: doc.updatedAt,
          };
          return { ok: true, id: req.id, op: req.op, status: 200, data };
        }

        case 'vfs-history': {
          const doc = engine.readDoc(req.nodeIdOrPath);
          const limit = Math.min(req.limit ?? VFS_RPC_DEFAULT_HISTORY_LIMIT, VFS_RPC_MAX_HISTORY_LIMIT);
          let entries = engine.history(doc.nodeId);
          if (req.before !== undefined) {
            const targetBefore = req.before.toLowerCase();
            const idx = entries.findIndex(
              e => e.commitId.toLowerCase() === targetBefore || e.rev === req.before,
            );
            if (idx < 0) {
              return {
                ok: false,
                id: req.id,
                op: req.op,
                status: 404,
                code: 'VFS_NOT_FOUND',
                error: `History cursor "${req.before}" not found on document "${doc.path}".`,
              };
            }
            entries = entries.slice(idx + 1);
          }
          const data: VfsHistoryReplyData = {
            nodeId: doc.nodeId,
            path: doc.path,
            entries: entries.slice(0, limit),
          };
          return { ok: true, id: req.id, op: req.op, status: 200, data };
        }

        case 'vfs-diff': {
          const doc = engine.readDoc(req.nodeIdOrPath);
          let effectiveFrom = req.fromRev;
          if (effectiveFrom === 'prev') {
            const hist = engine.history(doc.nodeId, { limit: 2 });
            effectiveFrom = hist.length >= 2 ? hist[1]!.commitId : 'empty';
          }
          const effectiveTo = req.toRev ?? 'head';
          const fromDoc = engine.readDoc(doc.nodeId, { rev: effectiveFrom });
          const toDoc = engine.readDoc(doc.nodeId, { rev: effectiveTo });
          const contextLines = Math.max(
            0,
            Math.min(VFS_RPC_MAX_DIFF_CONTEXT_LINES, req.contextLines ?? VFS_RPC_DEFAULT_DIFF_CONTEXT_LINES),
          );
          const maxBytes = Math.max(
            1,
            Math.min(VFS_RPC_MAX_DIFF_BYTES, req.maxBytes ?? VFS_RPC_DEFAULT_DIFF_MAX_BYTES),
          );
          const built = buildBoundedUnifiedDiff(doc.path, fromDoc.text, toDoc.text, contextLines, maxBytes);
          const data: VfsDiffReplyData = {
            nodeId: doc.nodeId,
            path: doc.path,
            fromRev: fromDoc.rev,
            toRev: toDoc.rev,
            hunks: built.hunks,
            unified: built.unified,
            diff: built.unified,
            addedLines: built.addedLines,
            removedLines: built.removedLines,
            identical: built.identical,
            contextLines,
            truncated: built.truncated,
            diffBytes: built.diffBytes,
            totalDiffBytes: built.totalDiffBytes,
          };
          return { ok: true, id: req.id, op: req.op, status: 200, data };
        }

        case 'vfs-state': {
          await flushChangeFeedPersist();
          const data: VfsStateReplyData = { roomId: options.roomId, epoch: engine.keyring.activeEpoch, cursor: persistentCursor, epochState: engine.epochState };
          return { ok: true, id: req.id, op: req.op, status: 200, data };
        }

        case 'vfs-doc': {
          const data: VfsDocReplyData = engine.readDoc(req.nodeIdOrPath, req.rev !== undefined ? { rev: req.rev } : undefined);
          return { ok: true, id: req.id, op: req.op, status: 200, data };
        }

        case 'vfs-changes': {
          await flushChangeFeedPersist();
          const afterCursor = req.afterCursor ?? 0;
          if (afterCursor > persistentCursor) {
            // F5: Stale/corrupted cursor ahead of current persisted cursor -> resync cleanly!
            const data: VfsChangesReplyData = {
              events: [...persistentEvents],
              cursor: persistentCursor,
              resynced: true,
            };
            return { ok: true, id: req.id, op: req.op, status: 200, data };
          }
          const data: VfsChangesReplyData = {
            events: persistentEvents.filter(e => e.cursor > afterCursor),
            cursor: persistentCursor,
          };
          return { ok: true, id: req.id, op: req.op, status: 200, data };
        }

        case 'vfs-write': {
          if (req.createOnly === true && req.baseRev !== undefined) {
            return {
              ok: false,
              id: req.id,
              op: req.op,
              status: 400,
              code: 'VFS_INVALID_REQUEST',
              error: 'Cannot combine --create-only with --base-rev.',
            };
          }
          const liveDocs = engine.listDocs({ includeDeleted: false });
          let created = false;
          let result;

          if (req.targetKind === 'nodeId') {
            if (req.createOnly === true) {
              return {
                ok: false,
                id: req.id,
                op: req.op,
                status: 400,
                code: 'VFS_INVALID_REQUEST',
                error: '--create-only requires --path, not --node-id.',
              };
            }
            const byId = liveDocs.find(d => d.nodeId === req.nodeIdOrPath.toLowerCase());
            if (!byId) {
              return {
                ok: false,
                id: req.id,
                op: req.op,
                status: 404,
                code: 'VFS_NOT_FOUND',
                error: `Document "${req.nodeIdOrPath}" does not exist.`,
              };
            }
            if (req.baseRev === undefined) {
              return {
                ok: false,
                id: req.id,
                op: req.op,
                status: 409,
                code: 'VFS_BASE_REV_REQUIRED',
                error: `Document "${byId.path}" already exists; read it with vfs-read and pass --base-rev ${byId.rev} to update without overwriting concurrent edits.`,
                details: { path: byId.path, nodeId: byId.nodeId, currentRev: byId.rev },
              };
            }
            result = await engine.writeDoc({
              nodeIdOrPath: byId.nodeId,
              content: req.content,
              baseRev: req.baseRev,
              requestId: req.id,
              message: req.summary,
              actorMemberId,
              actorRole,
            });
          } else {
            const lowerTarget = req.nodeIdOrPath.toLowerCase();
            const byId = req.targetKind === undefined && VFS_RPC_UUID_RE.test(lowerTarget)
              ? liveDocs.find(d => d.nodeId === lowerTarget)
              : undefined;

            const normalized = byId ? byId.path : normalizeVfsPath(req.nodeIdOrPath);
            const folded = foldVfsPath(normalized);
            const existing = byId ?? liveDocs.find(
              d => foldVfsPath(d.path) === folded || foldVfsPath(d.rawPath) === folded,
            );

            if (existing) {
              if (req.createOnly === true) {
                return {
                  ok: false,
                  id: req.id,
                  op: req.op,
                  status: 409,
                  code: 'VFS_ALREADY_EXISTS',
                  error: `Document "${existing.path}" already exists (--create-only refused to overwrite it).`,
                  details: { path: existing.path, nodeId: existing.nodeId, currentRev: existing.rev },
                };
              }
              if (req.baseRev === undefined) {
                return {
                  ok: false,
                  id: req.id,
                  op: req.op,
                  status: 409,
                  code: 'VFS_BASE_REV_REQUIRED',
                  error: `Document "${existing.path}" already exists; read it with vfs-read and pass --base-rev ${existing.rev} to update without overwriting concurrent edits.`,
                  details: { path: existing.path, nodeId: existing.nodeId, currentRev: existing.rev },
                };
              }
              result = await engine.writeDoc({
                nodeIdOrPath: existing.nodeId,
                content: req.content,
                baseRev: req.baseRev,
                requestId: req.id,
                message: req.summary,
                actorMemberId,
                actorRole,
              });
            } else {
              if (req.baseRev !== undefined) {
                return {
                  ok: false,
                  id: req.id,
                  op: req.op,
                  status: 409,
                  code: 'VFS_NOT_FOUND',
                  error: `Document "${normalized}" does not exist (cannot update with --base-rev); omit --base-rev or pass --create-only to create it.`,
                  details: { path: normalized, baseRev: req.baseRev },
                };
              }
              created = true;
              result = await engine.createDoc({
                path: normalized,
                content: req.content,
                requestId: req.id,
                message: req.summary,
                actorMemberId,
                actorRole,
              });
            }
          }

          if (result.replayed) {
            // Engine replayed a legacy receipt with no runtime fingerprint record -> verify target matches.
            const normalizedExpected = req.targetKind === 'nodeId'
              ? req.nodeIdOrPath.toLowerCase()
              : foldVfsPath(normalizeVfsPath(req.nodeIdOrPath));
            const matchesTarget = req.targetKind === 'nodeId'
              ? result.nodeId.toLowerCase() === normalizedExpected
              : foldVfsPath(result.path) === normalizedExpected;
            if (!matchesTarget) {
              return {
                ok: false,
                id: req.id,
                op: req.op,
                status: 409,
                code: 'VFS_REQUEST_ID_CONFLICT',
                error: `Request ID ${req.id} was already used for a different VFS target (${result.path}). Generate a new --request-id UUID.`,
              };
            }
          }

          if (result.outbound.length > 0) {
            await ctx.broadcast(result.outbound);
          }
          if (!result.replayed) {
            ctx.onVfsChange?.('vfs-write', result.nodeId);
          }
          const { outbound: _outbound, ...rest } = result;
          const data: VfsWriteReplyData = { ...rest, created };
          if (!result.replayed && mutationFingerprint) {
            await saveRuntimeReceipt(actorMemberId, req.id, req.op, mutationFingerprint, data);
          }
          return { ok: true, id: req.id, op: req.op, status: 200, data };
        }

        case 'vfs-patch': {
          const result = await engine.patchDoc({
            nodeIdOrPath: req.nodeIdOrPath,
            baseRev: req.baseRev,
            hunks: req.edits,
            requestId: req.id,
            message: req.summary,
            actorMemberId,
            actorRole,
          });
          if (result.outbound.length > 0) {
            await ctx.broadcast(result.outbound);
          }
          if (!result.replayed) {
            ctx.onVfsChange?.('vfs-patch', result.nodeId);
          }
          const { outbound: _outbound, ...rest } = result;
          const data: VfsPatchReplyData = rest;
          if (!result.replayed && mutationFingerprint) {
            await saveRuntimeReceipt(actorMemberId, req.id, req.op, mutationFingerprint, data);
          }
          return { ok: true, id: req.id, op: req.op, status: 200, data };
        }

        case 'vfs-revert': {
          const currentDoc = engine.readDoc(req.nodeIdOrPath);
          if (currentDoc.rev !== req.baseRev) {
            return {
              ok: false,
              id: req.id,
              op: req.op,
              status: 409,
              code: 'VFS_CONFLICT',
              error: `Document changed since baseRev "${req.baseRev}" (current head "${currentDoc.rev}").`,
              details: {
                baseRev: req.baseRev,
                currentRev: currentDoc.rev,
                reason: 'boundary-changed',
                conflicts: [{ hunkIndex: -1, reason: 'boundary-changed', message: 'baseRev does not match current head.' }],
              },
            };
          }

          if (currentDoc.deleted) {
            // R2-M9: Validate authorization (Decision 4 humans-only) AND target revision BEFORE
            // mutating the document so invalid `toRev` never leaves a half-applied restore on disk.
            if (actorRole !== 'human') {
              throw new VfsUnauthorizedError('Only humans may restore soft-deleted documents (Decision 4).');
            }
            const wantsHistoricalRevert = req.toRev !== 'restore'
              && req.toRev !== currentDoc.rev
              && req.toRev !== 'head';
            let needsRevertOp = false;
            if (wantsHistoricalRevert) {
              // Throws VFS_NOT_FOUND cleanly before mutating if `toRev` does not exist on this doc!
              engine.readDoc(currentDoc.nodeId, { rev: req.toRev });
              const latestHist = engine.history(currentDoc.nodeId, { limit: 1 });
              needsRevertOp = latestHist[0]?.commitId.toLowerCase() !== req.toRev.toLowerCase();
            }

            // Use a deterministic derived requestId for the restore leg when a historical revert follows,
            // and the caller's `req.id` for the final leg — so even a crash between restore and revert
            // converges cleanly on retry with the same `--request-id` (zero half-applied conflict).
            let restoreReqId = req.id;
            if (needsRevertOp) {
              const restoreHash = await sha256Hex(utf8Bytes(`vfs-restore-for-revert:${req.id}`));
              restoreReqId = `${restoreHash.slice(0, 8)}-${restoreHash.slice(8, 12)}-4${restoreHash.slice(13, 16)}-8${restoreHash.slice(17, 20)}-${restoreHash.slice(20, 32)}`;
            }

            const restored = await engine.restoreDoc({
              nodeIdOrPath: currentDoc.nodeId,
              requestId: restoreReqId,
              message: req.summary,
              actorMemberId,
              actorRole,
            });
            const outbound = [...restored.outbound];
            let finalRev = currentDoc.rev;
            let commitId = '';
            let noChanges = true;
            let concurrentEditsDuringRevert: VfsRevertReplyData['concurrentEditsDuringRevert'] = [];
            let bytes = currentDoc.bytes;
            let overSoftLimit = currentDoc.overSoftLimit;
            let replayed = restored.replayed;

            if (needsRevertOp) {
              const reverted = await engine.revertDoc({
                nodeIdOrPath: currentDoc.nodeId,
                targetCommitId: req.toRev,
                baseRev: currentDoc.rev,
                requestId: req.id,
                message: req.summary,
                actorMemberId,
                actorRole,
              });
              outbound.push(...reverted.outbound);
              finalRev = reverted.rev;
              commitId = reverted.commitId;
              noChanges = reverted.noChanges;
              concurrentEditsDuringRevert = reverted.concurrentEditsDuringRevert;
              bytes = reverted.bytes;
              overSoftLimit = reverted.overSoftLimit;
              replayed = restored.replayed && reverted.replayed;
            }

            if (outbound.length > 0) {
              await ctx.broadcast(outbound);
            }
            if (!replayed) {
              ctx.onVfsChange?.('vfs-revert', restored.nodeId);
            }
            const data: VfsRevertReplyData = {
              nodeId: restored.nodeId,
              path: restored.path,
              rev: finalRev,
              commitId,
              targetCommitId: req.toRev,
              noChanges,
              bytes,
              overSoftLimit,
              concurrentEditsDuringRevert,
              replayed,
              restored: true,
            };
            if (!replayed && mutationFingerprint) {
              await saveRuntimeReceipt(actorMemberId, req.id, req.op, mutationFingerprint, data);
            }
            return { ok: true, id: req.id, op: req.op, status: 200, data };
          }

          if (req.toRev === 'restore') {
            return {
              ok: false,
              id: req.id,
              op: req.op,
              status: 409,
              code: 'VFS_CONFLICT',
              error: `Document "${currentDoc.path}" is not deleted and cannot be restored.`,
              details: { baseRev: req.baseRev, currentRev: currentDoc.rev, reason: 'doc-not-deleted' },
            };
          }

          const result = await engine.revertDoc({
            nodeIdOrPath: currentDoc.nodeId,
            targetCommitId: req.toRev,
            baseRev: req.baseRev,
            requestId: req.id,
            message: req.summary,
            actorMemberId,
            actorRole,
          });
          if (result.outbound.length > 0) {
            await ctx.broadcast(result.outbound);
          }
          if (!result.replayed) {
            ctx.onVfsChange?.('vfs-revert', result.nodeId);
          }
          const { outbound: _outbound, ...rest } = result;
          const data: VfsRevertReplyData = rest;
          if (!result.replayed && mutationFingerprint) {
            await saveRuntimeReceipt(actorMemberId, req.id, req.op, mutationFingerprint, data);
          }
          return { ok: true, id: req.id, op: req.op, status: 200, data };
        }

        case 'vfs-delete': {
          const currentDoc = engine.readDoc(req.nodeIdOrPath);
          if (currentDoc.deleted) {
            return {
              ok: false,
              id: req.id,
              op: req.op,
              status: 409,
              code: 'VFS_CONFLICT',
              error: `Document "${currentDoc.path}" is already soft-deleted.`,
              details: { baseRev: req.baseRev, currentRev: currentDoc.rev, reason: 'doc-deleted' },
            };
          }
          if (currentDoc.rev !== req.baseRev) {
            return {
              ok: false,
              id: req.id,
              op: req.op,
              status: 409,
              code: 'VFS_CONFLICT',
              error: `Document changed since baseRev "${req.baseRev}" (current head "${currentDoc.rev}").`,
              details: { baseRev: req.baseRev, currentRev: currentDoc.rev, reason: 'boundary-changed' },
            };
          }
          const result = await engine.deleteDoc({
            nodeIdOrPath: currentDoc.nodeId,
            requestId: req.id,
            message: req.summary,
            actorMemberId,
            actorRole,
          });
          if (result.outbound.length > 0) {
            await ctx.broadcast(result.outbound);
          }
          if (!result.replayed) {
            ctx.onVfsChange?.('vfs-delete', result.nodeId);
          }
          const { outbound: _outbound, ...rest } = result;
          const data: VfsDeleteReplyData = rest;
          if (!result.replayed && mutationFingerprint) {
            await saveRuntimeReceipt(actorMemberId, req.id, req.op, mutationFingerprint, data);
          }
          return { ok: true, id: req.id, op: req.op, status: 200, data };
        }

        // The desktop page's changes: the engine calls a browser's Documents panel makes (vfs-browser.ts), with
        // its rules (only live documents take a write; `baseRev` only when given), not the CLI's stricter ones.
        case 'vfs-upsert':
        case 'vfs-remove':
        case 'vfs-restore': {
          // The person's own page only: an agent's outbox is writable from its harness, and these ops skip the CLI's
          // base-revision rule, which agents keep.
          if (actorRole !== 'human') {
            return {
              ok: false,
              id: req.id,
              op: req.op,
              status: 403,
              code: 'VFS_UNAUTHORIZED',
              error: `${req.op} is for a person's own page; agents use vfs-write, vfs-delete and vfs-revert.`,
            };
          }
          const common = { nodeIdOrPath: req.nodeIdOrPath, requestId: req.id, message: req.summary, actorMemberId, actorRole };
          const result = req.op === 'vfs-upsert'
            ? await engine.upsertDoc({
              ...common,
              content: req.content,
              ...(req.createOnly !== undefined ? { createOnly: req.createOnly } : {}),
              ...(req.baseRev !== undefined ? { baseRev: req.baseRev } : {}),
            })
            : req.op === 'vfs-remove' ? await engine.deleteDoc(common) : await engine.restoreDoc(common);
          if (result.outbound.length > 0) {
            await ctx.broadcast(result.outbound);
          }
          if (!result.replayed) {
            ctx.onVfsChange?.(req.op, result.nodeId);
          }
          const { outbound: _outbound, ...rest } = result;
          const data: VfsUpsertReplyData | VfsRemoveReplyData | VfsRestoreReplyData = rest;
          if (!result.replayed && mutationFingerprint) {
            await saveRuntimeReceipt(actorMemberId, req.id, req.op, mutationFingerprint, data);
          }
          return { ok: true, id: req.id, op: req.op, status: 200, data };
        }

        // --- Multiplayer Canvas RPC operations (gated behind MESHROOMS_CANVAS=1) ---
        case 'canvas-list': {
          if (!canvasEngine) return canvasDisabledReply(req.id, req.op);
          const page = canvasEngine.listCanvasesPage({
            includeArchived: req.includeArchived,
            limit: req.limit,
            cursor: req.cursor,
          });
          return {
            ok: true,
            id: req.id,
            op: req.op,
            status: 200,
            data: {
              roomId: options.roomId,
              untrusted: true,
              canvases: page.canvases,
              total: page.total,
              ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
            },
          };
        }

        case 'canvas-read': {
          if (!canvasEngine) return canvasDisabledReply(req.id, req.op);
          if (ctx.sendCanvasHand) {
            await Promise.resolve(ctx.sendCanvasHand({
              kind: 'canvas-hand',
              roomId: options.roomId,
              at: nowFn(),
              canvasId: req.canvasId,
              gesture: req.id,
              intent: 'reading',
              ...(req.frameId ? { focus: [req.frameId] } : {}),
            })).catch(() => {});
          }
          const data = await canvasEngine.readCanvas({
            canvasId: req.canvasId,
            frameId: req.frameId,
            nearObjectId: req.nearObjectId,
            kind: req.kind as CanvasObjectType | undefined,
            limit: req.limit,
            cursor: req.cursor,
            summary: req.summary,
          });
          return { ok: true, id: req.id, op: req.op, status: 200, data };
        }

        case 'canvas-history': {
          if (!canvasEngine) return canvasDisabledReply(req.id, req.op);
          const entries = await canvasEngine.history({
            canvasId: req.canvasId,
            limit: req.limit,
            before: req.before,
          });
          return {
            ok: true,
            id: req.id,
            op: req.op,
            status: 200,
            data: { roomId: options.roomId, canvasId: req.canvasId, untrusted: true, entries },
          };
        }

        case 'canvas-create':
        case 'canvas-add':
        case 'canvas-update':
        case 'canvas-connect':
        case 'canvas-group':
        case 'canvas-layout':
        case 'canvas-annotate':
        case 'canvas-delete': {
          if (!canvasEngine) return canvasDisabledReply(req.id, req.op);
          const addressedByHuman = ctx.isReplyAddressingHuman?.(req.replyTo) ?? false;

          let result;
          switch (req.op) {
            case 'canvas-create':
              result = await canvasEngine.createCanvas({
                canvasId: req.canvasId,
                title: req.title,
                requestId: req.id,
              });
              break;
            case 'canvas-add':
              result = await canvasEngine.addObject({
                canvasId: req.canvasId,
                kind: req.kind as CanvasObjectType,
                text: req.text,
                title: req.title,
                ref: req.ref,
                shape: req.shape as CanvasShapeKind | undefined,
                color: req.color as CanvasColorPreset | undefined,
                textSize: req.textSize as CanvasTextSize | undefined,
                inFrame: req.inFrame,
                near: req.near,
                side: req.side,
                at: req.at,
                w: req.w,
                h: req.h,
                requestId: req.id,
                dryRun: req.dryRun,
              });
              break;
            case 'canvas-update':
              result = await canvasEngine.updateObject({
                canvasId: req.canvasId,
                objectId: req.objectId,
                baseRev: req.baseRev,
                text: req.text,
                title: req.title,
                color: req.color as CanvasColorPreset | undefined,
                textSize: req.textSize as CanvasTextSize | undefined,
                moveTo: req.moveTo,
                at: req.at,
                w: req.w,
                h: req.h,
                locked: req.locked,
                requestId: req.id,
                dryRun: req.dryRun,
              });
              break;
            case 'canvas-connect':
              result = await canvasEngine.connectObjects({
                canvasId: req.canvasId,
                fromId: req.fromId,
                toId: req.toId,
                label: req.label,
                route: req.route,
                heads: req.heads,
                color: req.color as CanvasColorPreset | undefined,
                requestId: req.id,
                dryRun: req.dryRun,
              });
              break;
            case 'canvas-group':
              result = await canvasEngine.groupObjects({
                canvasId: req.canvasId,
                objectIds: req.objectIds,
                frameTitle: req.frameTitle,
                asGroup: req.asGroup,
                color: req.color as CanvasColorPreset | undefined,
                addressedByHuman,
                requestId: req.id,
                dryRun: req.dryRun,
              });
              break;
            case 'canvas-layout':
              result = await canvasEngine.layoutObjects({
                canvasId: req.canvasId,
                frameId: req.frameId,
                objectIds: req.objectIds,
                algorithm: req.algorithm,
                direction: req.direction,
                addressedByHuman,
                requestId: req.id,
                dryRun: req.dryRun,
              });
              break;
            case 'canvas-annotate':
              result = await canvasEngine.annotateObject({
                canvasId: req.canvasId,
                objectId: req.objectId,
                text: req.text,
                color: req.color as CanvasColorPreset | undefined,
                requestId: req.id,
                dryRun: req.dryRun,
              });
              break;
            case 'canvas-delete':
              result = await canvasEngine.deleteObjects({
                canvasId: req.canvasId,
                objectIds: req.objectIds,
                requestId: req.id,
                dryRun: req.dryRun,
              });
              break;
          }

          // Emit `canvas-hand` AFTER engine validation succeeds and BEFORE broadcasting the call's ops (`02` §4.5, N4).
          if (!result.dryRun && result.outbound.length > 0 && ctx.sendCanvasHand) {
            const intent =
              req.op === 'canvas-add' || req.op === 'canvas-annotate' ? 'placing'
                : req.op === 'canvas-connect' ? 'connecting'
                : req.op === 'canvas-layout' || req.op === 'canvas-group' ? 'arranging'
                : 'editing';
            const focus =
              req.op === 'canvas-update' || req.op === 'canvas-annotate' ? [req.objectId]
                : req.op === 'canvas-connect' ? [req.fromId, req.toId]
                : req.op === 'canvas-group' || req.op === 'canvas-delete' ? req.objectIds.slice(0, 8)
                : req.op === 'canvas-layout' && req.frameId ? [req.frameId]
                : result.createdIds.length > 0 ? result.createdIds.slice(0, 8)
                : undefined;
            await Promise.resolve(ctx.sendCanvasHand({
              kind: 'canvas-hand',
              roomId: options.roomId,
              at: nowFn(),
              canvasId: result.canvasId,
              gesture: req.id,
              intent,
              ...(focus ? { focus } : {}),
            })).catch(() => {});
          }

          if (result.outbound.length > 0 && ctx.broadcastCanvas) {
            await ctx.broadcastCanvas(result.outbound);
          }
          const { outbound: _out, commit: _commit, ...data } = result;
          if (!result.dryRun && mutationFingerprint) {
            await saveRuntimeReceipt(actorMemberId, req.id, req.op, mutationFingerprint, data);
          }
          return { ok: true, id: req.id, op: req.op, status: 200, data };
        }
      }
    } catch (err) {
      const reply = mapVfsRpcError(req.id, req.op, err);
      // No document key because the room's host-signed member list leaves this device out, not because the host has
      // not set documents up: say so.
      if (reply.code === 'VFS_EPOCH_UNINITIALIZED' && engine.epochState === 'waiting-for-roster') {
        return { ...reply, error: WAITING_FOR_ROSTER_MESSAGE, details: { ...(reply.details ?? {}), epochState: 'waiting-for-roster' } };
      }
      return reply;
    }
  };

  const close = async (): Promise<void> => {
    if (closed) return;
    unsubscribeChanges();
    await flushChangeFeedPersist().catch(() => {});
    closed = true;
    try {
      await engine.close();
    } finally {
      await store.close();
    }
  };

  return {
    engine,
    ...(canvasEngine ? { canvasEngine } : {}),
    store,
    roomStore,
    storeKind,
    handleRpcRequest,
    close,
  };
}
