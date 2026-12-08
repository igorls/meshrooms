/**
 * Canonical Multiplayer Canvas constants, object kinds, colour presets, limits,
 * and KV key builders (`internal/docs/design/canvas/01-model-and-protocol.md`).
 *
 * Pure TypeScript with zero runtime dependencies (identical in Browser and Bun).
 */

import {
  CANVAS_LIVE_CHANNEL_ID,
  CANVAS_LIVE_CHANNEL_LABEL,
} from '../pacer';
import {
  VFS_KEY_PREFIX,
  VFS_MAX_KV_KEY_BYTES,
  VFS_MAX_SEQ,
  VFS_OP_MAX_PLAINTEXT_BYTES,
  VFS_OP_MAX_SUBOPS,
  VFS_ROOT_DIR_ID,
  VfsError,
  vfsRoomPrefix,
} from '../vfs/constants';

export const CANVAS_PROTOCOL_VERSION = 1 as const;
export const CANVAS_SCHEMA_VERSION = 1 as const;

/** Pre-negotiated unordered, zero-retransmit live-lane WebRTC DataChannel (`02` §4.2, single source of truth in `pacer.ts`). */
export { CANVAS_LIVE_CHANNEL_ID, CANVAS_LIVE_CHANNEL_LABEL };

/** Root container ID (shared with VFS root dir UUID). */
export const CANVAS_ROOT_PARENT_ID = VFS_ROOT_DIR_ID;

// ---------------------------------------------------------------------------
// Object kinds, colour presets, text sizes, shapes, connectors (`01` §3)
// ---------------------------------------------------------------------------

export const CANVAS_V1_OBJECT_TYPES = [
  'note',
  'text',
  'shape',
  'connector',
  'frame',
  'group',
  'card',
] as const;

export const CANVAS_RESERVED_OBJECT_TYPES = ['ink', 'image'] as const;

export const CANVAS_COLOR_PRESETS = [
  'neutral',
  'blue',
  'green',
  'amber',
  'red',
  'teal',
  'violet',
  'slate',
] as const;

export const CANVAS_TEXT_SIZES = ['s', 'm', 'l'] as const;

export const CANVAS_SHAPE_KINDS = ['rect', 'ellipse', 'diamond'] as const;

export const CANVAS_CONNECTOR_ROUTES = ['straight', 'elbow'] as const;

export const CANVAS_CONNECTOR_HEADS = ['none', 'end', 'both'] as const;

/** Known v1 card reference kinds (plus forward-compatible grammar). */
export const CANVAS_CARD_REF_KINDS = [
  'task',
  'decision',
  'message',
  'file',
  'doc',
  'work-thread',
] as const;

/** Work-thread reference grammar (`01` §8.1). */
export const CANVAS_CARD_REF_RE = /^[a-z][a-z-]{0,15}(:[A-Za-z0-9-]{1,64}){1,4}$/;

export const CANVAS_COLOR_PRESET_SET: ReadonlySet<string> = new Set(CANVAS_COLOR_PRESETS);
export const CANVAS_TEXT_SIZE_SET: ReadonlySet<string> = new Set(CANVAS_TEXT_SIZES);
export const CANVAS_SHAPE_KIND_SET: ReadonlySet<string> = new Set(CANVAS_SHAPE_KINDS);
export const CANVAS_CONNECTOR_ROUTE_SET: ReadonlySet<string> = new Set(CANVAS_CONNECTOR_ROUTES);
export const CANVAS_CONNECTOR_HEADS_SET: ReadonlySet<string> = new Set(CANVAS_CONNECTOR_HEADS);
export const CANVAS_V1_OBJECT_TYPE_SET: ReadonlySet<string> = new Set(CANVAS_V1_OBJECT_TYPES);

// ---------------------------------------------------------------------------
// Limits & quotas (`01` §10, `03` §9.4)
// ---------------------------------------------------------------------------

export const CANVAS_MAX_PER_ROOM = 32;
export const CANVAS_SOFT_OBJECTS = 5_000;
export const CANVAS_HARD_OBJECTS = 20_000;
export const CANVAS_MAX_LIVE_PER_HUMAN = 2_000;
export const CANVAS_MAX_LIVE_PER_AGENT = 500;

export const CANVAS_MAX_NOTE_TEXT_BYTES = 8 * 1024;
export const CANVAS_MAX_SHAPE_LABEL_BYTES = 2 * 1024;
export const CANVAS_MAX_CONNECTOR_LABEL_CHARS = 200;
export const CANVAS_MAX_TITLE_CHARS = 120;
export const CANVAS_MAX_TEXT_BYTES_PER_CANVAS = 2 * 1024 * 1024;

export const CANVAS_OP_MAX_SUBOPS = VFS_OP_MAX_SUBOPS; // 64
/** Wire-safe plaintext ceiling (9 KiB, matching `VFS_OP_MAX_PLAINTEXT_BYTES` so base64 fits in 14 KB pages). */
export const CANVAS_OP_WIRE_MAX_PLAINTEXT_BYTES = VFS_OP_MAX_PLAINTEXT_BYTES;
/** Hard signed op plaintext ceiling (`01` §6.3: <= 12 KiB). */
export const CANVAS_OP_MAX_PLAINTEXT_BYTES = 12 * 1024;

export const CANVAS_MAX_TREE_DEPTH = 16;
export const CANVAS_MAX_CHILDREN_PER_CONTAINER = 5_000;
export const CANVAS_MAX_Z_KEY_CHARS = 64;

export const CANVAS_COORD_MIN = -10_000_000;
export const CANVAS_COORD_MAX = 10_000_000;
export const CANVAS_SIZE_MIN = 8;
export const CANVAS_SIZE_MAX = 100_000;

export const CANVAS_OP_LOG_MAX_RECORDS = 40_000;
export const CANVAS_OP_LOG_MAX_BYTES = 8 * 1024 * 1024;
export const CANVAS_OP_LOG_EARLY_SNAP_RATIO = 0.8;
export const CANVAS_SHARED_SNAP_EVERY_OPS = 1_000;
export const CANVAS_TOMBSTONE_GC_DAYS = 30;
export const CANVAS_ROOM_MAX_BYTES = 16 * 1024 * 1024;
/** Maximum share of a room's canvas KV budget any single member may consume (R2-S7, R3-S2). */
export const CANVAS_PER_MEMBER_SHARE_FRACTION = 0.4;
/** Maximum combined share of a room's canvas KV budget all agent-role members together may consume (R4-S4). */
export const CANVAS_AGENTS_COMBINED_SHARE_FRACTION = 0.5;
/** Default fallback agent-slot divisor inside the 50% combined agent pool when roster agent count is omitted (PR #315 S2). */
export const CANVAS_AGENT_POOL_DEFAULT_SLOTS = 3;
/** Default fallback per-agent share of the combined agent pool when roster agent count is omitted (`1 / 3`). */
export const CANVAS_PER_AGENT_POOL_SHARE_FRACTION = 1 / CANVAS_AGENT_POOL_DEFAULT_SLOTS;
/** Share of a room's canvas KV budget reserved exclusively for members below their fair share (R3-S2). */
export const CANVAS_RESERVED_HEADROOM_FRACTION = 0.25;
/** Maximum unverified missing-key pending records held per member / globally (`01` §10, R3-N5, R4-N1). */
export const CANVAS_PENDING_UNVERIFIED_MAX_PER_MEMBER = 16;
export const CANVAS_PENDING_UNVERIFIED_MAX_GLOBAL = 64;
/** Maximum future epoch distance accepted into the unverified missing-key pending buffer (R3-N5). */
export const CANVAS_PENDING_MAX_EPOCH_AHEAD = 8;
/** Idle TTL (no new prefix progress) for disk-backed unfolded digest-mode revocation quarantine (R4-S2, R5-S1). */
export const CANVAS_REVOCATION_QUARANTINE_TTL_MS = 5 * 60_000;
/** Default page size / ceiling for paginated `canvas-list` queries (R3-S1). */
export const CANVAS_LIST_DEFAULT_LIMIT = 50;
export const CANVAS_LIST_MAX_LIMIT = 100;

export const CANVAS_AGENT_DAILY_OP_BUDGET = 2_000;
export const CANVAS_AGENT_CALL_CAP_DEFAULT = 20;
export const CANVAS_AGENT_CALL_CAP_ADDRESSED = 200;
export const CANVAS_AGENT_DELETE_CAP = 20;
export const CANVAS_LAYOUT_MIN_INTERVAL_MS = 10_000;
export const CANVAS_LAYOUT_RECENT_HUMAN_MOVE_MS = 60_000;

export const CANVAS_UNDO_STACK_MAX = 100;

/** Bounded pending-record buffer limits (`01` §10: 64 per device/member, 512 global, 5 min TTL). */
export const CANVAS_PENDING_MAX_PER_DEVICE = 64;
export const CANVAS_PENDING_MAX_GLOBAL = 512;
export const CANVAS_PENDING_TTL_MS = 5 * 60 * 1000;
/**
 * Round 12: records waiting for a removal's cutoff have budgets of their own, apart from the ones above (lamport gaps),
 * so removed devices cannot evict a listed member's waiting records: 64 per member, 512 in all.
 */
export const CANVAS_CUTOFF_PENDING_MAX_PER_MEMBER = 64;
export const CANVAS_CUTOFF_PENDING_MAX_GLOBAL = 512;

export const CANVAS_LIVE_RELAY_FRAMES_PER_MIN = 12;
export const CANVAS_LIVE_EPOCH_GRACE_MS = 10_000;
export const CANVAS_HAND_MAX_FOCUS = 8;
export const CANVAS_HAND_TTL_MS = 60_000;

// ---------------------------------------------------------------------------
// Domain separation strings (`01` §6, `02` §2)
// ---------------------------------------------------------------------------

export const CANVAS_LIVE_KEYID_DOMAIN = 'meshrooms-canvas-live-keyid-v1|';
export const CANVAS_LIVE_HKDF_DOMAIN = 'meshrooms-canvas-live-v1|';
export const CANVAS_FRONTIER_HASH_DOMAIN = 'meshrooms-canvas-frontier-v1|';
export const CANVAS_HELLO_SIG_DOMAIN = 'meshrooms-canvas-hello-v1';
export const CANVAS_SNAPSHOT_SIG_DOMAIN = 'meshrooms-canvas-snap-v1';

// ---------------------------------------------------------------------------
// Coordinate / value helpers (`01` §3.2)
// ---------------------------------------------------------------------------

/** Rounds to 0.01 and clamps to ±10,000,000 world units. */
export function normalizeCoord(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const clamped = Math.max(CANVAS_COORD_MIN, Math.min(CANVAS_COORD_MAX, value));
  const rounded = Math.round(clamped * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** Rounds to 0.01 and clamps to [8, 100_000] world units. */
export function normalizeSize(value: number): number {
  if (!Number.isFinite(value)) return CANVAS_SIZE_MIN;
  const clamped = Math.max(CANVAS_SIZE_MIN, Math.min(CANVAS_SIZE_MAX, value));
  return Math.round(clamped * 100) / 100;
}

/** Validates a card reference against the work-thread ref grammar (`01` §8.1). */
export function isValidCardRef(ref: unknown): ref is string {
  return typeof ref === 'string' && CANVAS_CARD_REF_RE.test(ref);
}

/** Extracts the kind prefix of a valid card reference (e.g. `'task'` from `'task:<id>'`). */
export function cardRefKind(ref: string): string {
  const idx = ref.indexOf(':');
  return idx > 0 ? ref.slice(0, idx) : '';
}

export function isTextBearingObjectType(type: string): boolean {
  return type === 'note' || type === 'text' || type === 'shape' || type === 'connector';
}

export function isContainerObjectType(type: string): boolean {
  return type === 'frame' || type === 'group';
}

export function maxTextBytesForObjectType(type: string): number {
  switch (type) {
    case 'note':
    case 'text':
      return CANVAS_MAX_NOTE_TEXT_BYTES;
    case 'shape':
      return CANVAS_MAX_SHAPE_LABEL_BYTES;
    case 'connector':
      return CANVAS_MAX_CONNECTOR_LABEL_CHARS * 4;
    default:
      return 0;
  }
}

// ---------------------------------------------------------------------------
// Opaque KV key builders (`01` §6.4, sitting under `vfs:v1:<roomId>:`)
// ---------------------------------------------------------------------------

const LOWER_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HEX_64 = /^[a-f0-9]{64}$/;
const HEX_ANY = /^[a-f0-9]+$/;
const MAX_U48 = 0xffff_ffff_ffff;

function assertLowerUuid(value: string, label: string): string {
  if (typeof value !== 'string' || !LOWER_UUID.test(value)) {
    throw new VfsError('VFS_INVALID_KEY', `Invalid ${label}: expected lowercase UUID.`);
  }
  return value;
}

function assertHex64(value: string, label: string): string {
  if (typeof value !== 'string' || !HEX_64.test(value)) {
    throw new VfsError('VFS_INVALID_KEY', `Invalid ${label}: expected 64 lowercase hex chars.`);
  }
  return value;
}

function assertHexPrefix(value: string, minLen: number, takeLen: number, label: string): string {
  if (typeof value !== 'string') {
    throw new VfsError('VFS_INVALID_KEY', `Invalid ${label}: expected hex string.`);
  }
  const normalized = value.replace(/-/g, '').toLowerCase();
  if (normalized.length < minLen || !HEX_ANY.test(normalized)) {
    throw new VfsError('VFS_INVALID_KEY', `Invalid ${label}: expected at least ${minLen} hex chars.`);
  }
  return normalized.slice(0, takeLen);
}

function hexU48(value: number, label: string): string {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_U48) {
    throw new VfsError('VFS_INVALID_KEY', `Invalid ${label}: expected uint48.`);
  }
  return value.toString(16).padStart(12, '0');
}

function checkedKey(key: string): string {
  if (key.length > VFS_MAX_KV_KEY_BYTES || key.includes('\0') || !key.startsWith(VFS_KEY_PREFIX)) {
    throw new VfsError('VFS_INVALID_KEY', `Canvas KV key exceeds ${VFS_MAX_KV_KEY_BYTES} bytes or is invalid.`);
  }
  return key;
}

/** `${P}cvop:` prefix (optionally scoped to `deviceId`). */
export function canvasOpPrefix(roomId: string, deviceId?: string): string {
  const base = `${vfsRoomPrefix(roomId)}cvop:`;
  return checkedKey(deviceId !== undefined ? `${base}${assertHex64(deviceId, 'deviceId')}:` : base);
}

/** `${P}cvop:<deviceId>:<cvseq12>:<opHash8>` — equivocation-preserving canvas op-log key. */
export function canvasOpKey(roomId: string, deviceId: string, cvseq: number, opHash: string): string {
  if (!Number.isSafeInteger(cvseq) || cvseq < 1 || cvseq > VFS_MAX_SEQ) {
    throw new VfsError('VFS_INVALID_KEY', `Invalid cvseq: expected 1..${VFS_MAX_SEQ}.`);
  }
  const h8 = assertHexPrefix(opHash, 8, 8, 'opHash');
  return checkedKey(`${canvasOpPrefix(roomId, deviceId)}${hexU48(cvseq, 'cvseq')}:${h8}`);
}

/** `${P}cvq:` prefix (optionally scoped to `deviceId`) for disk-backed unfolded revocation quarantine (R5-S1). */
export function canvasQuarantinePrefix(roomId: string, deviceId?: string): string {
  const base = `${vfsRoomPrefix(roomId)}cvq:`;
  return checkedKey(deviceId !== undefined ? `${base}${assertHex64(deviceId, 'deviceId')}:` : base);
}

/** `${P}cvq:<deviceId>:<cvseq12>:<cid8>` — unfolded quarantined digest-prefix record awaiting verification (R5-S1). */
export function canvasQuarantineKey(roomId: string, deviceId: string, cvseq: number, cid: string): string {
  if (!Number.isSafeInteger(cvseq) || cvseq < 1 || cvseq > VFS_MAX_SEQ) {
    throw new VfsError('VFS_INVALID_KEY', `Invalid cvseq: expected 1..${VFS_MAX_SEQ}.`);
  }
  const c8 = assertHexPrefix(cid, 8, 8, 'cid');
  return checkedKey(`${canvasQuarantinePrefix(roomId, deviceId)}${hexU48(cvseq, 'cvseq')}:${c8}`);
}

/** `${P}cvidx:` room-wide prefix across all canvases (used for lightweight restart index rebuild). */
export function canvasIdxRoomPrefix(roomId: string): string {
  return checkedKey(`${vfsRoomPrefix(roomId)}cvidx:`);
}

/** `${P}cvidx:<canvasId>:` prefix (optionally scoped to `deviceId`). */
export function canvasIdxPrefix(roomId: string, canvasId: string, deviceId?: string): string {
  const base = `${vfsRoomPrefix(roomId)}cvidx:${assertLowerUuid(canvasId, 'canvasId')}:`;
  return checkedKey(deviceId !== undefined ? `${base}${assertHex64(deviceId, 'deviceId')}:` : base);
}

/** `${P}cvidx:<canvasId>:<deviceId>:<cvseq12>:<opHash8>` — per-canvas index entry pointing to op key / cid. */
export function canvasIdxKey(roomId: string, canvasId: string, deviceId: string, cvseq: number, opHash?: string): string {
  if (!Number.isSafeInteger(cvseq) || cvseq < 1 || cvseq > VFS_MAX_SEQ) {
    throw new VfsError('VFS_INVALID_KEY', `Invalid cvseq: expected 1..${VFS_MAX_SEQ}.`);
  }
  const base = `${canvasIdxPrefix(roomId, canvasId, deviceId)}${hexU48(cvseq, 'cvseq')}`;
  if (opHash !== undefined) {
    return checkedKey(`${base}:${assertHexPrefix(opHash, 8, 8, 'opHash')}`);
  }
  return checkedKey(base);
}

/** `${P}canvas:` prefix for listing all canvas heads in O(canvases). */
export function canvasHeadPrefix(roomId: string): string {
  return checkedKey(`${vfsRoomPrefix(roomId)}canvas:`);
}

/** `${P}canvas:<canvasId>:head` — device-sealed O(1) canvas head summary. */
export function canvasHeadKey(roomId: string, canvasId: string): string {
  return checkedKey(`${canvasHeadPrefix(roomId)}${assertLowerUuid(canvasId, 'canvasId')}:head`);
}

/** `${P}cvsnap:<canvasId>:` prefix for local checkpoints. */
export function canvasSnapPrefix(roomId: string, canvasId: string): string {
  return checkedKey(`${vfsRoomPrefix(roomId)}cvsnap:${assertLowerUuid(canvasId, 'canvasId')}:`);
}

/** `${P}cvsnap:<canvasId>:<ts12>:<cid16>` — device-sealed local checkpoint. */
export function canvasSnapKey(roomId: string, canvasId: string, tsMs: number, cid: string): string {
  const c16 = assertHexPrefix(cid, 16, 16, 'cid');
  return checkedKey(`${canvasSnapPrefix(roomId, canvasId)}${hexU48(tsMs, 'tsMs')}:${c16}`);
}

/** `${P}cvshare:` room-wide prefix across all canvases. */
export function canvasShareRoomPrefix(roomId: string): string {
  return checkedKey(`${vfsRoomPrefix(roomId)}cvshare:`);
}

/** `${P}cvshare:<canvasId>:` prefix for shared snapshot manifests (`0x08`). */
export function canvasSharePrefix(roomId: string, canvasId: string): string {
  return checkedKey(`${vfsRoomPrefix(roomId)}cvshare:${assertLowerUuid(canvasId, 'canvasId')}:`);
}

/** `${P}cvshare:<canvasId>:<cid64>` — room-encrypted `0x08` shared snapshot manifest. */
export function canvasShareKey(roomId: string, canvasId: string, cid: string): string {
  return checkedKey(`${canvasSharePrefix(roomId, canvasId)}${assertHex64(cid, 'cid')}`);
}

/** `${P}cvcommit:` room-wide prefix across all canvases. */
export function canvasCommitRoomPrefix(roomId: string): string {
  return checkedKey(`${vfsRoomPrefix(roomId)}cvcommit:`);
}

/** `${P}cvcommit:<canvasId>:` prefix for commit index entries. */
export function canvasCommitPrefix(roomId: string, canvasId: string): string {
  return checkedKey(`${vfsRoomPrefix(roomId)}cvcommit:${assertLowerUuid(canvasId, 'canvasId')}:`);
}

/** `${P}cvcommit:<canvasId>:<ts12>:<commitId16>` — commit history index entry. */
export function canvasCommitKey(roomId: string, canvasId: string, tsMs: number, commitId: string): string {
  const id16 = assertHexPrefix(commitId, 16, 16, 'commitId');
  return checkedKey(`${canvasCommitPrefix(roomId, canvasId)}${hexU48(tsMs, 'tsMs')}:${id16}`);
}
