/**
 * Core Multiplayer Canvas data types (`internal/docs/design/canvas/01-model-and-protocol.md`).
 *
 * Pure TypeScript with zero runtime dependencies.
 */

import type { FugueSubOp } from '../vfs/fuguemax';
import type {
  CANVAS_COLOR_PRESETS,
  CANVAS_CONNECTOR_HEADS,
  CANVAS_CONNECTOR_ROUTES,
  CANVAS_PROTOCOL_VERSION,
  CANVAS_RESERVED_OBJECT_TYPES,
  CANVAS_SHAPE_KINDS,
  CANVAS_TEXT_SIZES,
  CANVAS_V1_OBJECT_TYPES,
} from './constants';

export type CanvasActorRole = 'human' | 'agent';

export type CanvasV1ObjectType = (typeof CANVAS_V1_OBJECT_TYPES)[number];
export type CanvasReservedObjectType = (typeof CANVAS_RESERVED_OBJECT_TYPES)[number];
/** Forward-compatible object type (unknown future types are preserved as placeholders). */
export type CanvasObjectType = CanvasV1ObjectType | CanvasReservedObjectType | (string & {});

export type CanvasColorPreset = (typeof CANVAS_COLOR_PRESETS)[number];
export type CanvasTextSize = (typeof CANVAS_TEXT_SIZES)[number];
export type CanvasShapeKind = (typeof CANVAS_SHAPE_KINDS)[number];
export type CanvasConnectorRoute = (typeof CANVAS_CONNECTOR_ROUTES)[number];
export type CanvasConnectorHeads = (typeof CANVAS_CONNECTOR_HEADS)[number];

/**
 * Total order key for every canvas write (`01` §1):
 * `(lamport, deviceId, seq, opHash, sub)` compared left to right.
 * `deviceId` and `opHash` compare lexicographically with `<` / `>`.
 */
export type CanvasOrderKey = {
  lamport: number;
  deviceId: string;
  seq: number;
  opHash: string;
  sub: number;
};

/** Paired `pos` register (`01` §2.2, §4.2): coordinates relative to `parent`. */
export type CanvasPosValue = {
  parent: string;
  x: number;
  y: number;
};

/** Paired `size` register (`01` §2.2). */
export type CanvasSizeValue = {
  w: number;
  h: number;
};

/** Paired `z` register (`01` §2.2, §5.1): fractional key relative to `parent`. */
export type CanvasZValue = {
  parent: string;
  key: string;
};

export type CanvasEndpointAnchor = 'auto' | readonly [number, number];

/** Paired `from` / `to` connector endpoint register (`01` §2.2, §5.2). */
export type CanvasEndpointValue = {
  obj: string | null;
  anchor: CanvasEndpointAnchor;
  at: readonly [number, number];
};

/** All known object-level LWW registers (`01` §3.1). */
export type CanvasKnownRegisters = {
  pos?: CanvasPosValue;
  size?: CanvasSizeValue;
  z?: CanvasZValue;
  color?: CanvasColorPreset;
  textSize?: CanvasTextSize;
  shape?: CanvasShapeKind;
  from?: CanvasEndpointValue;
  to?: CanvasEndpointValue;
  route?: CanvasConnectorRoute;
  heads?: CanvasConnectorHeads;
  title?: string;
  ref?: string;
  locked?: boolean;
  deleted?: boolean;
  lang?: string;
  /** Reserved for CV6 ink/image (`01` §3.1). */
  width?: number;
};

/** Forward-compatible register bag (unknown registers are preserved and re-emitted on copy). */
export type CanvasRegisters = CanvasKnownRegisters & Record<string, unknown>;

export type CanvasKnownRegisterName = keyof CanvasKnownRegisters;

// ---------------------------------------------------------------------------
// Signed Op & Commit Bodies (`01` §6.3)
// ---------------------------------------------------------------------------

export type CanvasStamp = {
  v: typeof CANVAS_PROTOCOL_VERSION;
  roomId: string;
  opId: string;
  deviceId: string;
  memberId: string;
  epoch: number;
  /** Canvas family's own per-device sequence number (`cvseq`, 1-indexed). */
  seq: number;
  lamport: number;
  /** Wall-clock display timestamp only — NEVER used for conflict ordering. */
  at: number;
};

export type CanvasSubOpCanvas = {
  t: 'canvas';
  /** Creator-binding salt proving `canvasId === deriveCreatorBoundCanvasId(memberId, salt)` (`01` §5.5, R2-B1). */
  salt?: string;
  set: {
    title?: string;
    archived?: boolean;
  };
};

export type CanvasSubOpNew = {
  t: 'new';
  id: string;
  /** Creator-binding salt proving `id === deriveCreatorBoundObjectId(memberId, salt)` (`01` §5.5, R2-B1). */
  salt?: string;
  type: CanvasObjectType;
  parent: string;
  z: string;
  x: number;
  y: number;
  set?: Partial<CanvasRegisters>;
};

export type CanvasSubOpSet = {
  t: 'set';
  id: string;
  set: Partial<CanvasRegisters>;
};

export type CanvasSubOpMove = {
  t: 'move';
  id: string;
  parent: string;
  z: string;
  x: number;
  y: number;
};

export type CanvasSubOpText = {
  t: 'text';
  id: string;
  counterStart: number;
  ops: readonly FugueSubOp[];
};

export type CanvasSubOpDel = {
  t: 'del';
  id: string;
};

export type CanvasSubOpUndel = {
  t: 'undel';
  id: string;
};

export type CanvasSubOpShare = {
  t: 'share';
  shareId: string;
  viewEpoch: number;
  vk?: string;
  stop?: true;
};

/** Forward-compatible unknown sub-op (stored, counted, and ignored by older builds). */
export type CanvasSubOpUnknown = {
  t: string;
  [key: string]: unknown;
};

export type CanvasKnownSubOp =
  | CanvasSubOpCanvas
  | CanvasSubOpNew
  | CanvasSubOpSet
  | CanvasSubOpMove
  | CanvasSubOpText
  | CanvasSubOpDel
  | CanvasSubOpUndel
  | CanvasSubOpShare;

export type CanvasSubOp = CanvasKnownSubOp | CanvasSubOpUnknown;

export type CanvasOpBody = CanvasStamp & {
  kind: 'canvas-op';
  canvasId: string;
  /** Shared across ops of one gesture larger than one op, or an agent call's request id. */
  gesture?: string;
  /** Agent preconditions: `objectId -> rev` it was computed against, checked in every receiver's fold (`01` §5.5). */
  basis?: Record<string, string>;
  subs: readonly CanvasSubOp[];
};

export type CanvasCommitBody = CanvasStamp & {
  kind: 'canvas-commit';
  canvasId: string;
  commitId: string;
  parentCommits: string[];
  /** `deviceId -> contiguous cvseq covered`. */
  frontier: Record<string, number>;
  counts: {
    added: number;
    changed: number;
    removed: number;
  };
  /** Author-written summary; never machine-translated (`01` §6.3). */
  summary?: string;
  revertsCommit?: string;
};

export type CanvasRecordBody = CanvasOpBody | CanvasCommitBody;

/** Signed & verified canvas op record fed into the deterministic fold. */
export type CanvasFoldOpInput = {
  body: CanvasOpBody;
  opHash: string;
  cid?: string;
  /** Verified roster role of `body.deviceId` / `body.memberId` (`01` §5.5). */
  authorRole: CanvasActorRole;
};

// ---------------------------------------------------------------------------
// Folded State Types
// ---------------------------------------------------------------------------

export type CanvasRegisterEntry<T = unknown> = {
  value: T;
  order: CanvasOrderKey;
  memberId: string;
  deviceId: string;
  authorRole: CanvasActorRole;
  at: number;
  gesture?: string;
};

export type CanvasEquivocationRecord = {
  deviceId: string;
  seq: number;
  opHashes: string[];
};

export type CanvasShareState = {
  shareId: string;
  viewEpoch: number;
  active: boolean;
  vk?: string;
  order: CanvasOrderKey;
  memberId: string;
};

export type CanvasObjectState = {
  id: string;
  type: CanvasObjectType;
  /** Verified memberId of the winning `new` sub-op (determines authorship rules in `01` §5.5). */
  createdBy: string;
  createdByRole: CanvasActorRole;
  createdAt: number;
  createdOrder: CanvasOrderKey;
  updatedBy: string;
  updatedAt: number;
  /** Latest applied order key across all registers and text edits on this object. */
  latestOrder: CanvasOrderKey;
  /** Encoded rev `r:<lamport>.<deviceId8>.<seq>.<opHash8>` (`01` §6.3). */
  rev: string;
  /** Folded containment parent (from the Kleppmann move-tree). */
  parent: string;
  /** Nearest live ancestor for drawing when an enclosing container is deleted (`01` §5.4). */
  drawParent: string;
  /** Position relative to `parent`. */
  x: number;
  y: number;
  /** Derived world position (walking live & deleted parents). */
  worldX: number;
  worldY: number;
  /** Effective fractional z-order key among siblings of `parent`. */
  zKey: string;
  w?: number;
  h?: number;
  color?: CanvasColorPreset;
  textSize?: CanvasTextSize;
  shape?: CanvasShapeKind;
  from?: CanvasEndpointValue;
  to?: CanvasEndpointValue;
  route?: CanvasConnectorRoute;
  heads?: CanvasConnectorHeads;
  title?: string;
  ref?: string;
  locked: boolean;
  deleted: boolean;
  deletedAt?: number;
  lang?: string;
  /** Materialized text (from per-object FugueMaxDoc for text-bearing types). */
  text: string;
  /** Unknown registers preserved for forward compatibility (`01` §9.2). */
  extraRegisters: Record<string, unknown>;
  /** Winning register metadata per register name (for undo/revert & basis checks). */
  registers: Record<string, CanvasRegisterEntry>;
};

export type CanvasSkippedSubOp = {
  opHash: string;
  sub: number;
  reason:
    | 'agent-not-author'
    | 'agent-locked'
    | 'basis-stale'
    | 'agent-share'
    | 'canvas-not-author'
    | 'invalid-id-binding'
    | 'unknown-subop'
    | 'object-limit'
    | 'text-limit'
    | 'text-jump'
    | 'text-invalid';
};

export type CanvasFoldState = {
  canvasId: string;
  /** Creator of the canvas (lowest order-key op on this canvas). */
  createdBy?: string;
  createdByRole?: CanvasActorRole;
  title: string;
  archived: boolean;
  canvasRegisters: Record<string, CanvasRegisterEntry>;
  objects: Map<string, CanvasObjectState>;
  /** Children per parent ID (including root), sorted deterministically by `(zKey, id)`. */
  childrenByParent: Map<string, string[]>;
  /** Live (non-deleted) object count. */
  liveCount: number;
  /** Total (including tombstones) object count. */
  totalCount: number;
  /** Equivocations observed in this canvas's op log. */
  equivocations: CanvasEquivocationRecord[];
  /** Skipped sub-ops (authorship, locks, stale basis, etc.) for diagnostics/tests. */
  skippedSubOps: CanvasSkippedSubOp[];
  /** Share state (CV5). */
  share?: CanvasShareState;
  /** Highest Lamport clock seen in folded ops. */
  maxLamport: number;
  /** Frontier `deviceId -> max contiguous cvseq`. */
  frontier: Record<string, number>;
  /** Deterministic canvas-level rev string. */
  rev: string;
};

/** Shared snapshot manifest (`0x08 CanvasSnapshot`, `01` §7.2). */
export type CanvasSharedSnapshotManifest = {
  v: typeof CANVAS_PROTOCOL_VERSION;
  kind: 'canvas-snapshot';
  roomId: string;
  canvasId: string;
  epoch: number;
  deviceId: string;
  memberId: string;
  at: number;
  frontier: Record<string, number>;
  frontierHash: string;
  /** Ordered list of `0x06` CAS chunk CIDs holding the deflated snapshot payload. */
  chunkCids: string[];
  totalCompressedBytes: number;
  totalUncompressedBytes: number;
  /** Deterministic SHA-256 hex of the canonical folded state at `frontier`. */
  stateHash: string;
};
