/**
 * Pure, Clockless, Deterministic Multiplayer Canvas CRDT Fold Engine (`src/browser/canvas/fold.ts`).
 *
 * Implements `internal/docs/design/canvas/01-model-and-protocol.md` §§2–5, §9:
 * - Total order key `(lamport, deviceId, seq, opHash, sub)` — wall-clock `at` NEVER resolves conflicts.
 * - Per-property LWW registers (paired `pos`, `size`, `z`, `from`, `to` plus scalar registers and
 *   preserved unknown registers for forward compatibility).
 * - Cycle-free move-tree containment (Kleppmann et al.) with depth <= 16, fan-out <= 5,000,
 *   parent-relative `pos` validation (`01` §4.2), and late-arriving parent re-fold.
 * - Per-object `FugueMaxDoc` for text-bearing objects (`note`, `text`, `shape`, `connector`).
 * - Receiver-side authorship enforcement (`01` §5.5) checked against the signer's verified roster role:
 *   1. Agents rearrange; people author (agents cannot edit text/title/color/size/ref/shape/route/heads/
 *      from/to/locked or del/undel objects created by another member, nor edit canvas title/archived
 *      unless the agent created the canvas).
 *   2. Locked objects stay put for agents (agent `pos` / `move` skipped when `locked === true`).
 *   3. Agent `basis` preconditions checked per register (skipped if any written register has a winning
 *      write strictly newer than `basis[id]`).
 *   4. Sharing (`share` sub-op) is human-only.
 * - Equivocation preservation: two ops sharing `(deviceId, seq)` with different `opHash` are both kept,
 *   ordered deterministically by `opHash`, and surfaced in `equivocations`.
 *
 * Pure TypeScript with zero DOM/Node-only imports (identical in Browser workers and Bun).
 */

import {
  FugueMaxDoc,
  VfsInvalidOpError,
  canonicalJson,
  sha256Hex as sha256HexSync,
  type FugueSubOp,
  type VfsDocOpBody,
} from '../vfs/fuguemax';
import {
  MoveTree,
  compareOrderKeyToRev,
  compareOrderKeys,
  formatOrderKeyRev,
  parseOrderKeyRev,
} from '../vfs/move-tree';
import {
  CANVAS_COLOR_PRESET_SET,
  CANVAS_CONNECTOR_HEADS_SET,
  CANVAS_CONNECTOR_ROUTE_SET,
  CANVAS_HARD_OBJECTS,
  CANVAS_MAX_CHILDREN_PER_CONTAINER,
  CANVAS_MAX_CONNECTOR_LABEL_CHARS,
  CANVAS_MAX_TEXT_BYTES_PER_CANVAS,
  CANVAS_MAX_TITLE_CHARS,
  CANVAS_MAX_TREE_DEPTH,
  CANVAS_ROOT_PARENT_ID,
  CANVAS_SHAPE_KIND_SET,
  CANVAS_TEXT_SIZE_SET,
  isTextBearingObjectType,
  isValidCardRef,
  maxTextBytesForObjectType,
  normalizeCoord,
  normalizeSize,
} from './constants';
import { isValidZKey } from './fractional-z';
import { verifyCreatorBoundCanvasId, verifyCreatorBoundObjectId } from './ops';
import type {
  CanvasActorRole,
  CanvasColorPreset,
  CanvasConnectorHeads,
  CanvasConnectorRoute,
  CanvasEndpointValue,
  CanvasEquivocationRecord,
  CanvasFoldOpInput,
  CanvasFoldState,
  CanvasObjectState,
  CanvasObjectType,
  CanvasOrderKey,
  CanvasPosValue,
  CanvasRegisterEntry,
  CanvasRegisters,
  CanvasShapeKind,
  CanvasShareState,
  CanvasSizeValue,
  CanvasSkippedSubOp,
  CanvasSubOp,
  CanvasSubOpCanvas,
  CanvasSubOpDel,
  CanvasSubOpMove,
  CanvasSubOpNew,
  CanvasSubOpSet,
  CanvasSubOpShare,
  CanvasSubOpText,
  CanvasSubOpUndel,
  CanvasTextSize,
  CanvasZValue,
} from './types';

const UTF8_ENCODER = new TextEncoder();
const LOWER_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const KNOWN_SUBOP_TYPES = new Set(['canvas', 'new', 'set', 'move', 'text', 'del', 'undel', 'share']);
const KNOWN_REGISTER_KEYS = new Set([
  'parent',
  'text',
  'pos',
  'size',
  'z',
  'color',
  'textSize',
  'shape',
  'from',
  'to',
  'route',
  'heads',
  'title',
  'ref',
  'locked',
  'deleted',
  'lang',
  'width',
]);

/** Registers that an agent IS allowed to write on another member's object (`01` §5.5). */
const AGENT_REARRANGE_REGISTERS = new Set(['pos', 'z']);

export type ResolvedEndpointPoint = {
  x: number;
  y: number;
  boundObj: string | null;
  targetState: 'live' | 'deleted' | 'missing' | 'unbound';
};

export type ResolvedConnectorGeometry = {
  from: ResolvedEndpointPoint;
  to: ResolvedEndpointPoint;
  route: CanvasConnectorRoute;
  heads: CanvasConnectorHeads;
};

type InternalObject = {
  id: string;
  type: CanvasObjectType;
  createdBy: string;
  createdByRole: CanvasActorRole;
  createdAt: number;
  createdOrder: CanvasOrderKey;
  updatedBy: string;
  updatedAt: number;
  latestOrder: CanvasOrderKey;
  parent: string;
  requestedParent: string;
  parentOrder: CanvasOrderKey;
  x: number;
  y: number;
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
  extraRegisters: Record<string, unknown>;
  registers: Record<string, CanvasRegisterEntry>;
  textDoc?: FugueMaxDoc;
};

function sanitizeEndpoint(raw: unknown): CanvasEndpointValue | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const e = raw as Record<string, unknown>;
  const obj = e.obj === null ? null : typeof e.obj === 'string' && LOWER_UUID.test(e.obj) ? e.obj : undefined;
  if (obj === undefined) return undefined;
  let anchor: CanvasEndpointValue['anchor'];
  if (e.anchor === 'auto') {
    anchor = 'auto';
  } else if (
    Array.isArray(e.anchor)
    && e.anchor.length === 2
    && typeof e.anchor[0] === 'number'
    && typeof e.anchor[1] === 'number'
    && Number.isFinite(e.anchor[0])
    && Number.isFinite(e.anchor[1])
  ) {
    anchor = [
      Math.max(0, Math.min(1, Math.round(e.anchor[0] * 1000) / 1000)),
      Math.max(0, Math.min(1, Math.round(e.anchor[1] * 1000) / 1000)),
    ];
  } else {
    return undefined;
  }
  if (
    !Array.isArray(e.at)
    || e.at.length !== 2
    || typeof e.at[0] !== 'number'
    || typeof e.at[1] !== 'number'
  ) {
    return undefined;
  }
  return {
    obj,
    anchor,
    at: [normalizeCoord(e.at[0]), normalizeCoord(e.at[1])],
  };
}

function sanitizeRegisterValue(key: string, value: unknown): { valid: boolean; normalized: unknown } {
  switch (key) {
    case 'pos': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return { valid: false, normalized: undefined };
      const p = value as Record<string, unknown>;
      if (typeof p.parent !== 'string' || !LOWER_UUID.test(p.parent)) return { valid: false, normalized: undefined };
      if (typeof p.x !== 'number' || typeof p.y !== 'number') return { valid: false, normalized: undefined };
      const normalized: CanvasPosValue = {
        parent: p.parent,
        x: normalizeCoord(p.x),
        y: normalizeCoord(p.y),
      };
      return { valid: true, normalized };
    }
    case 'size': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return { valid: false, normalized: undefined };
      const s = value as Record<string, unknown>;
      if (typeof s.w !== 'number' || typeof s.h !== 'number') return { valid: false, normalized: undefined };
      const normalized: CanvasSizeValue = {
        w: normalizeSize(s.w),
        h: normalizeSize(s.h),
      };
      return { valid: true, normalized };
    }
    case 'z': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return { valid: false, normalized: undefined };
      const z = value as Record<string, unknown>;
      if (typeof z.parent !== 'string' || !LOWER_UUID.test(z.parent)) return { valid: false, normalized: undefined };
      if (!isValidZKey(z.key)) {
        return { valid: false, normalized: undefined };
      }
      const normalized: CanvasZValue = { parent: z.parent, key: z.key };
      return { valid: true, normalized };
    }
    case 'color':
      return typeof value === 'string' && CANVAS_COLOR_PRESET_SET.has(value)
        ? { valid: true, normalized: value }
        : { valid: false, normalized: undefined };
    case 'textSize':
      return typeof value === 'string' && CANVAS_TEXT_SIZE_SET.has(value)
        ? { valid: true, normalized: value }
        : { valid: false, normalized: undefined };
    case 'shape':
      return typeof value === 'string' && CANVAS_SHAPE_KIND_SET.has(value)
        ? { valid: true, normalized: value }
        : { valid: false, normalized: undefined };
    case 'route':
      return typeof value === 'string' && CANVAS_CONNECTOR_ROUTE_SET.has(value)
        ? { valid: true, normalized: value }
        : { valid: false, normalized: undefined };
    case 'heads':
      return typeof value === 'string' && CANVAS_CONNECTOR_HEADS_SET.has(value)
        ? { valid: true, normalized: value }
        : { valid: false, normalized: undefined };
    case 'from':
    case 'to': {
      const ep = sanitizeEndpoint(value);
      return ep ? { valid: true, normalized: ep } : { valid: false, normalized: undefined };
    }
    case 'title':
      return typeof value === 'string'
        ? { valid: true, normalized: value.slice(0, CANVAS_MAX_TITLE_CHARS) }
        : { valid: false, normalized: undefined };
    case 'ref':
      return isValidCardRef(value)
        ? { valid: true, normalized: value }
        : { valid: false, normalized: undefined };
    case 'locked':
    case 'deleted':
      return typeof value === 'boolean'
        ? { valid: true, normalized: value }
        : { valid: false, normalized: undefined };
    case 'lang':
      return typeof value === 'string' && value.length <= 32
        ? { valid: true, normalized: value }
        : { valid: false, normalized: undefined };
    case 'width':
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1000
        ? { valid: true, normalized: value }
        : { valid: false, normalized: undefined };
    default:
      // Forward compatibility (`01` §9.2): unknown registers are kept untouched.
      return { valid: true, normalized: value };
  }
}

function compareOpInputs(a: CanvasFoldOpInput, b: CanvasFoldOpInput): number {
  if (a.body.lamport !== b.body.lamport) return a.body.lamport < b.body.lamport ? -1 : 1;
  if (a.body.deviceId !== b.body.deviceId) return a.body.deviceId < b.body.deviceId ? -1 : 1;
  if (a.body.seq !== b.body.seq) return a.body.seq < b.body.seq ? -1 : 1;
  if (a.opHash !== b.opHash) return a.opHash < b.opHash ? -1 : 1;
  return 0;
}

function truncateUtf16Safe(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text;
  let end = maxUnits;
  if (end > 0) {
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) {
      end -= 1;
    }
  }
  return text.slice(0, end);
}

/**
 * Pure, clockless deterministic fold of an unordered set of verified canvas ops.
 * Any permutation of `ops` folds to the exact same `CanvasFoldState` and `computeCanvasStateHash`.
 */
export function foldCanvasOps(
  canvasId: string,
  ops: readonly CanvasFoldOpInput[],
  options?: { maxObjects?: number; maxDepth?: number; maxChildren?: number },
): { state: CanvasFoldState; textDocs: Map<string, FugueMaxDoc> } {
  const maxObjects = options?.maxObjects ?? CANVAS_HARD_OBJECTS;
  const maxDepth = options?.maxDepth ?? CANVAS_MAX_TREE_DEPTH;
  const maxChildren = options?.maxChildren ?? CANVAS_MAX_CHILDREN_PER_CONTAINER;

  // Deduplicate identical opHashes and sort strictly by `(lamport, deviceId, seq, opHash)`.
  const uniqueByHash = new Map<string, CanvasFoldOpInput>();
  for (const op of ops) {
    if (op.body.canvasId !== canvasId) continue;
    if (!uniqueByHash.has(op.opHash)) uniqueByHash.set(op.opHash, op);
  }
  const sortedOps = [...uniqueByHash.values()].sort(compareOpInputs);

  // Detect equivocations: same `(deviceId, seq)` with >1 distinct `opHash`.
  const seqHashes = new Map<string, Set<string>>();
  const seqsByDevice = new Map<string, Set<number>>();
  let maxLamport = 0;

  for (const op of sortedOps) {
    if (op.body.lamport > maxLamport) maxLamport = op.body.lamport;
    const eqKey = `${op.body.deviceId}:${op.body.seq}`;
    let hs = seqHashes.get(eqKey);
    if (!hs) {
      hs = new Set();
      seqHashes.set(eqKey, hs);
    }
    hs.add(op.opHash);
    let devSeqs = seqsByDevice.get(op.body.deviceId);
    if (!devSeqs) {
      devSeqs = new Set();
      seqsByDevice.set(op.body.deviceId, devSeqs);
    }
    devSeqs.add(op.body.seq);
  }

  const equivocations: CanvasEquivocationRecord[] = [];
  for (const [eqKey, hs] of seqHashes) {
    if (hs.size > 1) {
      const idx = eqKey.indexOf(':');
      equivocations.push({
        deviceId: eqKey.slice(0, idx),
        seq: Number(eqKey.slice(idx + 1)),
        opHashes: [...hs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
      });
    }
  }
  equivocations.sort((a, b) => {
    if (a.deviceId !== b.deviceId) return a.deviceId < b.deviceId ? -1 : 1;
    return a.seq - b.seq;
  });

  // Compute per-canvas highest non-equivocating observed seq per device.
  // Note: `cvseq` is room-wide across canvases, so gaps inside one canvas are normal ops on other canvases
  // (room-wide contiguous contiguity is tracked in `CanvasRoomEngine.getContiguousHeads()`).
  const equivocatingSeqByDev = new Map<string, number>();
  for (const eq of equivocations) {
    const prev = equivocatingSeqByDev.get(eq.deviceId);
    if (prev === undefined || eq.seq < prev) equivocatingSeqByDev.set(eq.deviceId, eq.seq);
  }
  const frontier: Record<string, number> = {};
  for (const devId of [...seqsByDevice.keys()].sort((a, b) => (a < b ? -1 : 1))) {
    const set = seqsByDevice.get(devId)!;
    const haltAt = equivocatingSeqByDev.get(devId);
    let maxSeq = 0;
    for (const s of set) {
      if (haltAt !== undefined && s >= haltAt) continue;
      if (s > maxSeq) maxSeq = s;
    }
    frontier[devId] = maxSeq;
  }

  // Pass 0 (`01` §5.5, R2-B1 / R2-S1 / R2-S2): Cryptographic creator-bound authorship resolution.
  // A canvas creator is the signer of a `canvas` sub-op whose `salt` verifies
  // `deriveCreatorBoundCanvasId(memberId, salt) === canvasId`. This is strictly order-independent
  // and prevents both same-role takeover (R2-B1) and human edits stripping an agent's canvas title (R2-S2).
  let canvasCreator: string | undefined;
  let canvasCreatorRole: CanvasActorRole | undefined;
  for (const op of sortedOps) {
    for (const rawSub of op.body.subs) {
      if (rawSub && typeof rawSub === 'object' && rawSub.t === 'canvas') {
        const sub = rawSub as CanvasSubOpCanvas;
        if (sub.salt !== undefined && verifyCreatorBoundCanvasId(canvasId, op.body.memberId, sub.salt)) {
          canvasCreator = op.body.memberId;
          canvasCreatorRole = op.authorRole;
          break;
        }
      }
    }
    if (canvasCreator !== undefined) break;
  }

  const objects = new Map<string, InternalObject>();
  const moveTree = new MoveTree({
    rootId: CANVAS_ROOT_PARENT_ID,
    maxDepth,
    maxChildrenPerContainer: maxChildren,
    fallbackCreateToRoot: true,
  });
  const canvasRegisters: Record<string, CanvasRegisterEntry> = {};
  const skippedSubOps: CanvasSkippedSubOp[] = [];
  let title = '';
  let archived = false;
  let share: CanvasShareState | undefined;
  let totalCanvasTextBytes = 0;

  /** Checks `basis[objId]` precondition (`01` §5.5): returns true if stale (must skip). */
  const isBasisStale = (
    basis: Record<string, string> | undefined,
    obj: InternalObject,
    registerNames: readonly string[],
  ): boolean => {
    if (!basis) return false;
    const rawRev = basis[obj.id];
    if (typeof rawRev !== 'string') return false;
    const parsed = parseOrderKeyRev(rawRev);
    if (!parsed) return true; // Malformed basis rev fails closed.
    for (const regName of registerNames) {
      const entry = obj.registers[regName];
      if (entry && compareOrderKeyToRev(entry.order, parsed) > 0) {
        return true;
      }
    }
    return false;
  };

  const touchLatest = (obj: InternalObject, order: CanvasOrderKey, memberId: string, at: number) => {
    if (compareOrderKeys(order, obj.latestOrder) > 0) {
      obj.latestOrder = order;
      obj.updatedBy = memberId;
      obj.updatedAt = at;
    }
  };

  const writeRegister = (
    obj: InternalObject,
    regKey: string,
    normalizedValue: unknown,
    order: CanvasOrderKey,
    memberId: string,
    deviceId: string,
    authorRole: CanvasActorRole,
    at: number,
    gesture?: string,
  ): boolean => {
    const prev = obj.registers[regKey];
    if (prev && compareOrderKeys(order, prev.order) <= 0) return false;
    obj.registers[regKey] = {
      value: normalizedValue,
      order,
      memberId,
      deviceId,
      authorRole,
      at,
      ...(gesture !== undefined ? { gesture } : {}),
    };
    switch (regKey) {
      case 'pos': {
        const p = normalizedValue as CanvasPosValue;
        obj.x = p.x;
        obj.y = p.y;
        break;
      }
      case 'size': {
        const s = normalizedValue as CanvasSizeValue;
        obj.w = s.w;
        obj.h = s.h;
        break;
      }
      case 'z': {
        const z = normalizedValue as CanvasZValue;
        obj.zKey = z.key;
        moveTree.updateZ(obj.id, z.key);
        break;
      }
      case 'color':
        obj.color = normalizedValue as CanvasColorPreset;
        break;
      case 'textSize':
        obj.textSize = normalizedValue as CanvasTextSize;
        break;
      case 'shape':
        obj.shape = normalizedValue as CanvasShapeKind;
        break;
      case 'from':
        obj.from = normalizedValue as CanvasEndpointValue;
        break;
      case 'to':
        obj.to = normalizedValue as CanvasEndpointValue;
        break;
      case 'route':
        obj.route = normalizedValue as CanvasConnectorRoute;
        break;
      case 'heads':
        obj.heads = normalizedValue as CanvasConnectorHeads;
        break;
      case 'title':
        obj.title = normalizedValue as string;
        break;
      case 'ref':
        obj.ref = normalizedValue as string;
        break;
      case 'locked':
        obj.locked = normalizedValue as boolean;
        break;
      case 'deleted':
        obj.deleted = normalizedValue as boolean;
        if (obj.deleted) obj.deletedAt = at;
        else obj.deletedAt = undefined;
        break;
      case 'lang':
        obj.lang = normalizedValue as string;
        break;
      default:
        if (!KNOWN_REGISTER_KEYS.has(regKey)) {
          obj.extraRegisters[regKey] = normalizedValue;
        }
        break;
    }
    touchLatest(obj, order, memberId, at);
    return true;
  };

  // Main deterministic ascending-order pass across all ops and sub-ops.
  let maxLamportSeen = 0;
  const maxSeqByDevice = new Map<string, number>();
  for (const op of sortedOps) {
    const { body, opHash, authorRole } = op;
    const prevDevSeq = maxSeqByDevice.get(body.deviceId) ?? 0;
    const subs = body.subs;
    for (let subIdx = 0; subIdx < subs.length; subIdx++) {
      const rawSub = subs[subIdx] as CanvasSubOp;
      const order: CanvasOrderKey = {
        lamport: body.lamport,
        deviceId: body.deviceId,
        seq: body.seq,
        opHash,
        sub: subIdx,
      };

      if (!rawSub || typeof rawSub !== 'object' || typeof rawSub.t !== 'string') continue;
      if (!KNOWN_SUBOP_TYPES.has(rawSub.t)) {
        skippedSubOps.push({ opHash, sub: subIdx, reason: 'unknown-subop' });
        continue;
      }

      if (rawSub.t === 'canvas') {
        const sub = rawSub as CanvasSubOpCanvas;
        if (sub.salt !== undefined && !verifyCreatorBoundCanvasId(canvasId, body.memberId, sub.salt)) {
          skippedSubOps.push({ opHash, sub: subIdx, reason: 'invalid-id-binding' });
          continue;
        }
        // `01` §5.5: Canvas-level title and archived from an agent are skipped unless that agent
        // cryptographically proved creation of `canvasId` via `salt`.
        if (authorRole === 'agent' && canvasCreator !== body.memberId) {
          skippedSubOps.push({ opHash, sub: subIdx, reason: 'canvas-not-author' });
          continue;
        }
        if (sub.set && typeof sub.set === 'object') {
          if (typeof sub.set.title === 'string') {
            const normTitle = sub.set.title.slice(0, CANVAS_MAX_TITLE_CHARS);
            const prev = canvasRegisters.title;
            if (!prev || compareOrderKeys(order, prev.order) > 0) {
              canvasRegisters.title = {
                value: normTitle,
                order,
                memberId: body.memberId,
                deviceId: body.deviceId,
                authorRole,
                at: body.at,
                ...(body.gesture ? { gesture: body.gesture } : {}),
              };
              title = normTitle;
            }
          }
          if (typeof sub.set.archived === 'boolean') {
            const prev = canvasRegisters.archived;
            if (!prev || compareOrderKeys(order, prev.order) > 0) {
              canvasRegisters.archived = {
                value: sub.set.archived,
                order,
                memberId: body.memberId,
                deviceId: body.deviceId,
                authorRole,
                at: body.at,
                ...(body.gesture ? { gesture: body.gesture } : {}),
              };
              archived = sub.set.archived;
            }
          }
        }
        continue;
      }

      if (rawSub.t === 'share') {
        const sub = rawSub as CanvasSubOpShare;
        // `01` §5.5: Sharing is for people (CV5).
        if (authorRole === 'agent') {
          skippedSubOps.push({ opHash, sub: subIdx, reason: 'agent-share' });
          continue;
        }
        if (typeof sub.shareId === 'string' && typeof sub.viewEpoch === 'number') {
          if (!share || compareOrderKeys(order, share.order) > 0) {
            share = {
              shareId: sub.shareId,
              viewEpoch: sub.viewEpoch,
              active: sub.stop !== true,
              ...(sub.vk !== undefined && sub.stop !== true ? { vk: sub.vk } : {}),
              order,
              memberId: body.memberId,
            };
          }
        }
        continue;
      }

      if (rawSub.t === 'new') {
        const sub = rawSub as CanvasSubOpNew;
        if (typeof sub.id !== 'string' || !LOWER_UUID.test(sub.id)) continue;
        if (typeof sub.type !== 'string' || sub.type.length === 0 || sub.type.length > 32) continue;
        // `01` §5.5 (R2-B1 / R2-S1): Every `new` MUST prove creator binding `id === deriveCreatorBoundObjectId(memberId, salt)`.
        // Because `id` commits to `memberId`, no other member (same-role or cross-role) can ever back-date or steal it.
        if (!verifyCreatorBoundObjectId(sub.id, body.memberId, sub.salt)) {
          skippedSubOps.push({ opHash, sub: subIdx, reason: 'invalid-id-binding' });
          continue;
        }
        if (objects.has(sub.id)) continue; // Lowest order key among verified same-creator ops wins (`type` & `createdBy` immutable).
        if (objects.size >= maxObjects) {
          skippedSubOps.push({ opHash, sub: subIdx, reason: 'object-limit' });
          continue;
        }
        const reqParent = typeof sub.parent === 'string' && LOWER_UUID.test(sub.parent)
          ? sub.parent
          : CANVAS_ROOT_PARENT_ID;
        const x = normalizeCoord(typeof sub.x === 'number' ? sub.x : 0);
        const y = normalizeCoord(typeof sub.y === 'number' ? sub.y : 0);
        const zKey = isValidZKey(sub.z) ? sub.z : 'V';

        // Apply through shared Kleppmann move-tree (`01` §4.1): forward-referenced parents default to root
        // until the parent is created earlier in total order; cycles, depth > 16, and fan-out > 5000 are enforced.
        const treeRes = moveTree.applyOp({
          kind: 'create',
          id: sub.id,
          parent: reqParent,
          z: zKey,
          x,
          y,
          order,
        });
        if (!treeRes.applied) continue;
        const effParent = treeRes.node.parent;

        const obj: InternalObject = {
          id: sub.id,
          type: sub.type,
          createdBy: body.memberId,
          createdByRole: authorRole,
          createdAt: body.at,
          createdOrder: order,
          updatedBy: body.memberId,
          updatedAt: body.at,
          latestOrder: order,
          parent: effParent,
          requestedParent: reqParent,
          parentOrder: order,
          x,
          y,
          zKey,
          locked: false,
          deleted: false,
          extraRegisters: {},
          registers: {},
        };
        objects.set(sub.id, obj);

        writeRegister(obj, 'pos', { parent: effParent, x, y }, order, body.memberId, body.deviceId, authorRole, body.at, body.gesture);
        writeRegister(obj, 'z', { parent: effParent, key: zKey }, order, body.memberId, body.deviceId, authorRole, body.at, body.gesture);
        writeRegister(obj, 'parent', effParent, order, body.memberId, body.deviceId, authorRole, body.at, body.gesture);

        if (sub.set && typeof sub.set === 'object') {
          for (const [regKey, rawVal] of Object.entries(sub.set)) {
            if (regKey === 'pos' || regKey === 'z' || regKey === 'parent') continue; // Set from tree fields above.
            const { valid, normalized } = sanitizeRegisterValue(regKey, rawVal);
            if (!valid) continue;
            writeRegister(obj, regKey, normalized, order, body.memberId, body.deviceId, authorRole, body.at, body.gesture);
          }
        }
        continue;
      }

      if (rawSub.t === 'move') {
        const sub = rawSub as CanvasSubOpMove;
        const obj = objects.get(sub.id);
        if (!obj) continue;
        // `01` §5.5 Rule 2: Locked objects stay put for agents.
        if (authorRole === 'agent' && obj.locked) {
          skippedSubOps.push({ opHash, sub: subIdx, reason: 'agent-locked' });
          continue;
        }
        // `01` §5.5 Rule 3: Agent preconditions hold.
        if (isBasisStale(body.basis, obj, ['parent', 'pos', 'z'])) {
          skippedSubOps.push({ opHash, sub: subIdx, reason: 'basis-stale' });
          continue;
        }
        const reqParent = typeof sub.parent === 'string' && LOWER_UUID.test(sub.parent)
          ? sub.parent
          : CANVAS_ROOT_PARENT_ID;
        const x = normalizeCoord(typeof sub.x === 'number' ? sub.x : obj.x);
        const y = normalizeCoord(typeof sub.y === 'number' ? sub.y : obj.y);
        const zKey = isValidZKey(sub.z) ? sub.z : obj.zKey;

        // Shared Kleppmann cycle / depth / fan-out check (`01` §4.1).
        const treeRes = moveTree.applyOp({
          kind: 'move',
          id: obj.id,
          parent: reqParent,
          z: zKey,
          x,
          y,
          order,
        });
        if (!treeRes.applied) continue;
        const targetParent = treeRes.node.parent;

        obj.parent = targetParent;
        obj.requestedParent = reqParent;
        obj.parentOrder = order;

        writeRegister(obj, 'parent', targetParent, order, body.memberId, body.deviceId, authorRole, body.at, body.gesture);
        writeRegister(obj, 'pos', { parent: targetParent, x, y }, order, body.memberId, body.deviceId, authorRole, body.at, body.gesture);
        writeRegister(obj, 'z', { parent: targetParent, key: zKey }, order, body.memberId, body.deviceId, authorRole, body.at, body.gesture);
        continue;
      }

      if (rawSub.t === 'set') {
        const sub = rawSub as CanvasSubOpSet;
        const obj = objects.get(sub.id);
        if (!obj || !sub.set || typeof sub.set !== 'object') continue;
        const isOtherMembersObject = obj.createdBy !== body.memberId;

        const keys = Object.keys(sub.set).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        // `01` §5.5 Rule 1: Agents rearrange; people author.
        if (authorRole === 'agent' && isOtherMembersObject) {
          const disallowed = keys.some(k => !AGENT_REARRANGE_REGISTERS.has(k));
          if (disallowed) {
            skippedSubOps.push({ opHash, sub: subIdx, reason: 'agent-not-author' });
            continue;
          }
        }
        // `01` §5.5 Rule 2: Locked objects stay put for agents.
        if (authorRole === 'agent' && obj.locked && keys.includes('pos')) {
          skippedSubOps.push({ opHash, sub: subIdx, reason: 'agent-locked' });
          continue;
        }
        // `01` §5.5 Rule 3: Agent preconditions hold (`basis`).
        if (isBasisStale(body.basis, obj, keys)) {
          skippedSubOps.push({ opHash, sub: subIdx, reason: 'basis-stale' });
          continue;
        }

        for (const regKey of keys) {
          const { valid, normalized } = sanitizeRegisterValue(regKey, (sub.set as Record<string, unknown>)[regKey]);
          if (!valid) continue;
          // `01` §4.2: A `pos` write applies only if its `parent` matches the folded parent AND order > parentOrder.
          if (regKey === 'pos') {
            const p = normalized as CanvasPosValue;
            if (p.parent !== obj.parent) continue;
            if (compareOrderKeys(order, obj.parentOrder) <= 0) continue;
          }
          if (regKey === 'z') {
            const z = normalized as CanvasZValue;
            if (z.parent !== obj.parent) continue;
            if (compareOrderKeys(order, obj.parentOrder) <= 0) continue;
          }
          writeRegister(obj, regKey, normalized, order, body.memberId, body.deviceId, authorRole, body.at, body.gesture);
        }
        continue;
      }

      if (rawSub.t === 'del' || rawSub.t === 'undel') {
        const sub = rawSub as CanvasSubOpDel | CanvasSubOpUndel;
        const obj = objects.get(sub.id);
        if (!obj) continue;
        // `01` §5.5: Agents may delete/undel ONLY objects they created.
        if (authorRole === 'agent' && obj.createdBy !== body.memberId) {
          skippedSubOps.push({ opHash, sub: subIdx, reason: 'agent-not-author' });
          continue;
        }
        if (isBasisStale(body.basis, obj, ['deleted'])) {
          skippedSubOps.push({ opHash, sub: subIdx, reason: 'basis-stale' });
          continue;
        }
        writeRegister(
          obj,
          'deleted',
          rawSub.t === 'del',
          order,
          body.memberId,
          body.deviceId,
          authorRole,
          body.at,
          body.gesture,
        );
        continue;
      }

      if (rawSub.t === 'text') {
        const sub = rawSub as CanvasSubOpText;
        const obj = objects.get(sub.id);
        if (!obj || !isTextBearingObjectType(obj.type)) continue;
        // `01` §5.5: Agents cannot edit text on another member's object.
        if (authorRole === 'agent' && obj.createdBy !== body.memberId) {
          skippedSubOps.push({ opHash, sub: subIdx, reason: 'agent-not-author' });
          continue;
        }
        if (isBasisStale(body.basis, obj, ['text'])) {
          skippedSubOps.push({ opHash, sub: subIdx, reason: 'basis-stale' });
          continue;
        }
        if (!Array.isArray(sub.ops) || sub.ops.length === 0) continue;

        const objMaxBytes = maxTextBytesForObjectType(obj.type);
        const prevBytes = obj.textDoc ? obj.textDoc.utf8ByteLength() : 0;
        let insertedBytes = 0;
        let hasDeleteOp = false;
        for (const fop of sub.ops as FugueSubOp[]) {
          if (fop && typeof fop === 'object') {
            if (fop.t === 'ins' && typeof fop.text === 'string') {
              insertedBytes += UTF8_ENCODER.encode(fop.text).byteLength;
            } else if (fop.t === 'del') {
              hasDeleteOp = true;
            }
          }
        }

        // Fast-reject pure inserts on an empty doc that would immediately exceed the 2 MiB canvas text cap (`01` §10).
        if (prevBytes === 0 && !hasDeleteOp && totalCanvasTextBytes + insertedBytes > CANVAS_MAX_TEXT_BYTES_PER_CANVAS) {
          skippedSubOps.push({ opHash, sub: subIdx, reason: 'text-limit' });
          continue;
        }

        const docOpBody: VfsDocOpBody = {
          v: 1,
          kind: 'vfs-doc-op',
          roomId: body.roomId,
          nodeId: obj.id,
          opId: `${body.opId}:${subIdx}`,
          deviceId: body.deviceId,
          memberId: body.memberId,
          epoch: body.epoch,
          seq: body.seq,
          lamport: body.lamport,
          at: body.at,
          visibility: 'room',
          parents: obj.textDoc ? obj.textDoc.frontier() : [],
          counterStart: sub.counterStart,
          ops: sub.ops as FugueSubOp[],
        };

        const applyOpts = {
          catchUpMode: true,
          maxOpPlaintextBytes: 16 * 1024,
          nowMs: body.at,
          // Relative-jump anti-DoS bounds are enforced at ingest against the room-wide clock;
          // derive per-canvas fold baselines from the op itself so cross-canvas clock/seq jumps
          // never cause honest text edits on idle canvases to be skipped (PR #315 S1).
          roomSeq: Math.max(prevDevSeq, body.seq - 1),
          roomLamport: Math.max(maxLamportSeen, body.lamport - 1),
        };

        try {
          const mightExceedCap = totalCanvasTextBytes + insertedBytes > CANVAS_MAX_TEXT_BYTES_PER_CANVAS;
          let targetDoc: FugueMaxDoc;
          let speculative = false;
          if (!obj.textDoc) {
            targetDoc = new FugueMaxDoc({
              softLimitBytes: objMaxBytes,
              hardLimitBytes: objMaxBytes,
              autoCompact: false,
            });
            speculative = mightExceedCap;
          } else if (mightExceedCap) {
            // Speculatively apply on a clone so rejected sub-ops never mutate `obj.textDoc` (S9).
            targetDoc = obj.textDoc.clone();
            speculative = true;
          } else {
            targetDoc = obj.textDoc;
          }

          const result = targetDoc.applyOp(docOpBody, undefined, applyOpts);
          if (result.applied) {
            const nextBytes = targetDoc.utf8ByteLength();
            if (totalCanvasTextBytes - prevBytes + nextBytes > CANVAS_MAX_TEXT_BYTES_PER_CANVAS) {
              // Deterministic canvas-wide text budget cap (`01` §10): discard speculative doc.
              skippedSubOps.push({ opHash, sub: subIdx, reason: 'text-limit' });
            } else {
              if (!obj.textDoc || speculative) obj.textDoc = targetDoc;
              totalCanvasTextBytes = totalCanvasTextBytes - prevBytes + nextBytes;
              let textVal = targetDoc.getText();
              if (obj.type === 'connector' && textVal.length > CANVAS_MAX_CONNECTOR_LABEL_CHARS) {
                textVal = truncateUtf16Safe(textVal, CANVAS_MAX_CONNECTOR_LABEL_CHARS);
              }
              writeRegister(obj, 'text', textVal, order, body.memberId, body.deviceId, authorRole, body.at, body.gesture);
            }
          } else if (!obj.textDoc && !speculative) {
            obj.textDoc = targetDoc;
          }
        } catch (err) {
          const reason = err instanceof VfsInvalidOpError
            ? (err.reason === 'lamport-jump-exceeded' || err.reason === 'seq-jump-exceeded' ? 'text-jump' : 'text-invalid')
            : 'text-limit';
          skippedSubOps.push({ opHash, sub: subIdx, reason });
        }
        continue;
      }
    }
    if (body.lamport > maxLamportSeen) maxLamportSeen = body.lamport;
    if (body.seq > prevDevSeq) maxSeqByDevice.set(body.deviceId, body.seq);
  }

  // Finalize world positions (iterative to guarantee no call-stack overflow), nearest live drawParent (`01` §5.4),
  // and sorted sibling lists from the shared move-tree.
  const worldPosCache = new Map<string, { x: number; y: number }>();
  const resolveWorldPos = (startId: string): { x: number; y: number } => {
    const existing = worldPosCache.get(startId);
    if (existing) return existing;
    const chain: string[] = [];
    const seen = new Set<string>();
    let cur: string | undefined = startId;
    while (cur && cur !== CANVAS_ROOT_PARENT_ID && !worldPosCache.has(cur) && !seen.has(cur)) {
      const node = objects.get(cur);
      if (!node) break;
      seen.add(cur);
      chain.push(cur);
      cur = node.parent;
    }
    let accX = 0;
    let accY = 0;
    if (cur && cur !== CANVAS_ROOT_PARENT_ID) {
      const base = worldPosCache.get(cur);
      if (base) {
        accX = base.x;
        accY = base.y;
      }
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      const id = chain[i]!;
      const node = objects.get(id)!;
      accX = normalizeCoord(accX + node.x);
      accY = normalizeCoord(accY + node.y);
      worldPosCache.set(id, { x: accX, y: accY });
    }
    return worldPosCache.get(startId) ?? { x: 0, y: 0 };
  };

  /** Nearest live ancestor for a live object inside a deleted container (`01` §5.4). */
  const resolveDrawParent = (obj: InternalObject): string => {
    let cur = obj.parent;
    const seen = new Set<string>();
    while (cur !== CANVAS_ROOT_PARENT_ID && !seen.has(cur)) {
      seen.add(cur);
      const p = objects.get(cur);
      if (!p) return CANVAS_ROOT_PARENT_ID;
      if (!p.deleted) return p.id;
      cur = p.parent;
    }
    return CANVAS_ROOT_PARENT_ID;
  };

  const outObjects = new Map<string, CanvasObjectState>();
  const textDocs = new Map<string, FugueMaxDoc>();
  let liveCount = 0;

  for (const id of [...objects.keys()].sort((a, b) => (a < b ? -1 : 1))) {
    const o = objects.get(id)!;
    const world = resolveWorldPos(id);
    const drawParent = resolveDrawParent(o);
    let text = o.textDoc ? o.textDoc.getText() : '';
    if (o.type === 'connector' && text.length > CANVAS_MAX_CONNECTOR_LABEL_CHARS) {
      text = truncateUtf16Safe(text, CANVAS_MAX_CONNECTOR_LABEL_CHARS);
    }
    if (o.textDoc) textDocs.set(id, o.textDoc);
    if (!o.deleted) liveCount++;
    outObjects.set(id, {
      id: o.id,
      type: o.type,
      createdBy: o.createdBy,
      createdByRole: o.createdByRole,
      createdAt: o.createdAt,
      createdOrder: o.createdOrder,
      updatedBy: o.updatedBy,
      updatedAt: o.updatedAt,
      latestOrder: o.latestOrder,
      rev: formatOrderKeyRev(o.latestOrder),
      parent: o.parent,
      drawParent,
      x: o.x,
      y: o.y,
      worldX: world.x,
      worldY: world.y,
      zKey: o.zKey,
      ...(o.w !== undefined ? { w: o.w } : {}),
      ...(o.h !== undefined ? { h: o.h } : {}),
      ...(o.color !== undefined ? { color: o.color } : {}),
      ...(o.textSize !== undefined ? { textSize: o.textSize } : {}),
      ...(o.shape !== undefined ? { shape: o.shape } : {}),
      ...(o.from !== undefined ? { from: o.from } : {}),
      ...(o.to !== undefined ? { to: o.to } : {}),
      ...(o.route !== undefined ? { route: o.route } : {}),
      ...(o.heads !== undefined ? { heads: o.heads } : {}),
      ...(o.title !== undefined ? { title: o.title } : {}),
      ...(o.ref !== undefined ? { ref: o.ref } : {}),
      locked: o.locked,
      deleted: o.deleted,
      ...(o.deletedAt !== undefined ? { deletedAt: o.deletedAt } : {}),
      ...(o.lang !== undefined ? { lang: o.lang } : {}),
      text,
      extraRegisters: { ...o.extraRegisters },
      registers: { ...o.registers },
    });
  }

  // Deterministic sorted sibling lists by `(zKey, id)` from the shared move-tree.
  const { childrenByParent } = moveTree.finalize();

  const frontierDigest = sha256HexSync(canonicalJson({ canvasId, frontier, opCount: sortedOps.length })).slice(0, 16);

  const state: CanvasFoldState = {
    canvasId,
    ...(canvasCreator !== undefined ? { createdBy: canvasCreator, createdByRole: canvasCreatorRole } : {}),
    title,
    archived,
    canvasRegisters,
    objects: outObjects,
    childrenByParent,
    liveCount,
    totalCount: outObjects.size,
    equivocations,
    skippedSubOps,
    ...(share ? { share } : {}),
    maxLamport,
    frontier,
    rev: `f:${frontierDigest}`,
  };

  return { state, textDocs };
}

/**
 * Resolves a connector's endpoints (`01` §5.2):
 * - Live target: uses its current world bounds & anchor (`auto` or `[u, v]`).
 * - Deleted target: retains registers, so endpoint stays where target was (`targetState: 'deleted'`).
 * - Never-received target: falls back cleanly to `endpoint.at` (`targetState: 'missing'`).
 */
export function resolveConnectorGeometry(
  connector: CanvasObjectState,
  objects: ReadonlyMap<string, CanvasObjectState>,
): ResolvedConnectorGeometry {
  const resolveEnd = (
    ep: CanvasEndpointValue | undefined,
    otherPoint?: { x: number; y: number },
  ): ResolvedEndpointPoint => {
    if (!ep) return { x: 0, y: 0, boundObj: null, targetState: 'unbound' };
    if (ep.obj === null) {
      return { x: ep.at[0], y: ep.at[1], boundObj: null, targetState: 'unbound' };
    }
    const target = objects.get(ep.obj);
    if (!target) {
      return { x: ep.at[0], y: ep.at[1], boundObj: ep.obj, targetState: 'missing' };
    }
    const w = target.w ?? 200;
    const h = target.h ?? 120;
    let x: number;
    let y: number;
    if (ep.anchor === 'auto') {
      const cx = target.worldX + w / 2;
      const cy = target.worldY + h / 2;
      if (otherPoint) {
        const dx = otherPoint.x - cx;
        const dy = otherPoint.y - cy;
        if (Math.abs(dx) * h >= Math.abs(dy) * w) {
          x = dx >= 0 ? target.worldX + w : target.worldX;
          y = cy;
        } else {
          x = cx;
          y = dy >= 0 ? target.worldY + h : target.worldY;
        }
      } else {
        x = cx;
        y = cy;
      }
    } else {
      x = target.worldX + w * ep.anchor[0];
      y = target.worldY + h * ep.anchor[1];
    }
    return {
      x: normalizeCoord(x),
      y: normalizeCoord(y),
      boundObj: target.id,
      targetState: target.deleted ? 'deleted' : 'live',
    };
  };

  // Two-pass auto anchor so both ends aim at each other's centers.
  const roughFrom = resolveEnd(connector.from);
  const roughTo = resolveEnd(connector.to);
  const from = resolveEnd(connector.from, roughTo);
  const to = resolveEnd(connector.to, roughFrom);

  return {
    from,
    to,
    route: connector.route ?? 'straight',
    heads: connector.heads ?? 'end',
  };
}

/**
 * Computes the lowest common container of two objects (`01` §5.2), else root.
 */
export function lowestCommonContainer(
  aId: string | null,
  bId: string | null,
  objects: ReadonlyMap<string, CanvasObjectState>,
): string {
  if (!aId || !bId) return CANVAS_ROOT_PARENT_ID;
  const aAncestors = new Set<string>();
  let cur: string | undefined = objects.get(aId)?.parent;
  while (cur && cur !== CANVAS_ROOT_PARENT_ID && !aAncestors.has(cur)) {
    aAncestors.add(cur);
    cur = objects.get(cur)?.parent;
  }
  let curB: string | undefined = objects.get(bId)?.parent;
  const seen = new Set<string>();
  while (curB && curB !== CANVAS_ROOT_PARENT_ID && !seen.has(curB)) {
    if (aAncestors.has(curB)) return curB;
    seen.add(curB);
    curB = objects.get(curB)?.parent;
  }
  return CANVAS_ROOT_PARENT_ID;
}

/**
 * Computes a deterministic SHA-256 hash over the canonical rendered state of a `CanvasFoldState`.
 * Used by convergence fuzz tests and shared snapshot verification (`01` §7.2, §11.2).
 */
export function computeCanvasStateHash(state: CanvasFoldState): string {
  const canonicalObjects = [...state.objects.values()]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(o => ({
      id: o.id,
      type: o.type,
      createdBy: o.createdBy,
      parent: o.parent,
      drawParent: o.drawParent,
      x: o.x,
      y: o.y,
      worldX: o.worldX,
      worldY: o.worldY,
      zKey: o.zKey,
      w: o.w ?? null,
      h: o.h ?? null,
      color: o.color ?? null,
      textSize: o.textSize ?? null,
      shape: o.shape ?? null,
      from: o.from ?? null,
      to: o.to ?? null,
      route: o.route ?? null,
      heads: o.heads ?? null,
      title: o.title ?? null,
      ref: o.ref ?? null,
      locked: o.locked,
      deleted: o.deleted,
      lang: o.lang ?? null,
      text: o.text,
      extra: o.extraRegisters,
      rev: o.rev,
    }));

  const canonicalChildren = [...state.childrenByParent.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  return sha256HexSync(
    canonicalJson({
      canvasId: state.canvasId,
      title: state.title,
      archived: state.archived,
      objects: canonicalObjects,
      children: canonicalChildren,
      equivocations: state.equivocations,
      share: state.share
        ? {
            shareId: state.share.shareId,
            viewEpoch: state.share.viewEpoch,
            active: state.share.active,
          }
        : null,
    }),
  );
}
