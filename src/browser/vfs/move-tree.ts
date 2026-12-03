/**
 * Generic Kleppmann et al. Cycle-Free Move-Tree CRDT (`src/browser/vfs/move-tree.ts`).
 *
 * Implements `01-model-and-protocol.md` §4.1 (and `docs/flows/room-vfs.md` §5.2):
 * - Tree operations `(id, parent, z, x, y)` are ordered strictly by ascending order key
 *   `(lamport, deviceId, seq, opHash, sub)`.
 * - Applying an op is skipped deterministically if:
 *   1. `parent === id` or `parent` is currently a descendant of `id` (prevents cycles);
 *   2. placing `id` (and its existing subtree) under `parent` would exceed `maxDepth` (default 16);
 *   3. `parent` already holds `>= maxChildrenPerContainer` (default 5,000) other children.
 * - If `parent` is not the root and has not arrived yet (no created node with that id),
 *   the node is temporarily attached to `rootId` (`00000000-...`). When the parent later
 *   arrives and the tree re-folds from scratch in ascending order key, the node deterministically
 *   attaches to its parent on every replica.
 *
 * Pure, clockless, zero-dependency TypeScript (identical in Browser and Bun).
 */

import { VFS_ROOT_DIR_ID } from './constants';

export type MoveTreeOrderKey = {
  lamport: number;
  deviceId: string;
  seq: number;
  opHash: string;
  sub: number;
};

export type MoveTreeOp = {
  kind: 'create' | 'move';
  id: string;
  parent: string;
  z: string;
  x: number;
  y: number;
  order: MoveTreeOrderKey;
};

export type MoveTreeNode = {
  id: string;
  parent: string;
  /** Parent originally requested by the winning tree op (may differ from `parent` if parent hasn't arrived yet). */
  requestedParent: string;
  z: string;
  x: number;
  y: number;
  /** Order key of the latest applied tree op that placed this node. */
  parentOrder: MoveTreeOrderKey;
  /** Depth from root (`root` = 0, top-level child = 1, max `maxDepth`). */
  depth: number;
};

export type MoveTreeOptions = {
  rootId?: string;
  maxDepth?: number;
  maxChildrenPerContainer?: number;
  /** Optional predicate to skip an op (e.g. receiver-side authorship / locked-object rules). */
  allowOp?: (op: MoveTreeOp, currentNodes: ReadonlyMap<string, MoveTreeNode>) => boolean;
};

export type MoveTreeSkipReason = 'cycle' | 'depth' | 'fanout' | 'rejected' | 'missing-node' | 'duplicate';

export type MoveTreeApplyResult =
  | { applied: true; node: MoveTreeNode }
  | { applied: false; reason: MoveTreeSkipReason };

export type MoveTreeFoldResult = {
  nodes: Map<string, MoveTreeNode>;
  childrenByParent: Map<string, string[]>;
  skipped: Array<{ op: MoveTreeOp; reason: MoveTreeSkipReason }>;
};

/**
 * Total order comparison on `(lamport, deviceId, seq, opHash, sub)`.
 * Uses plain `<` / `>` string comparison (NEVER `localeCompare`).
 */
export function compareOrderKeys(a: MoveTreeOrderKey, b: MoveTreeOrderKey): number {
  if (a.lamport !== b.lamport) return a.lamport < b.lamport ? -1 : 1;
  if (a.deviceId !== b.deviceId) return a.deviceId < b.deviceId ? -1 : 1;
  if (a.seq !== b.seq) return a.seq < b.seq ? -1 : 1;
  if (a.opHash !== b.opHash) return a.opHash < b.opHash ? -1 : 1;
  if (a.sub !== b.sub) return a.sub < b.sub ? -1 : 1;
  return 0;
}

/**
 * Encodes an order key into the canonical object `rev` token (`01` §6.3):
 * `r:<lamport>.<deviceId8>.<seq>.<opHash8>`.
 */
export function formatOrderKeyRev(order: MoveTreeOrderKey): string {
  return `r:${order.lamport}.${order.deviceId.slice(0, 8)}.${order.seq}.${order.opHash.slice(0, 8)}`;
}

export type ParsedOrderKeyRev = {
  lamport: number;
  deviceId8: string;
  seq: number;
  opHash8: string;
};

const ORDER_REV_RE = /^r:(\d+)\.([a-f0-9]{8})\.(\d+)\.([a-f0-9]{8})$/;

export function parseOrderKeyRev(rev: string): ParsedOrderKeyRev | null {
  const m = ORDER_REV_RE.exec(rev);
  if (!m) return null;
  const lamport = Number(m[1]);
  const seq = Number(m[3]);
  if (!Number.isSafeInteger(lamport) || !Number.isSafeInteger(seq)) return null;
  return { lamport, deviceId8: m[2]!, seq, opHash8: m[4]! };
}

/**
 * Compares a full `MoveTreeOrderKey` against a compact `ParsedOrderKeyRev`.
 * Returns > 0 when `order` is strictly newer than `rev`, 0 when equal on all rev fields,
 * and < 0 when `order` is strictly older than `rev`.
 */
export function compareOrderKeyToRev(order: MoveTreeOrderKey, rev: ParsedOrderKeyRev): number {
  if (order.lamport !== rev.lamport) return order.lamport < rev.lamport ? -1 : 1;
  const dev8 = order.deviceId.slice(0, 8);
  if (dev8 !== rev.deviceId8) return dev8 < rev.deviceId8 ? -1 : 1;
  if (order.seq !== rev.seq) return order.seq < rev.seq ? -1 : 1;
  const hash8 = order.opHash.slice(0, 8);
  if (hash8 !== rev.opHash8) return hash8 < rev.opHash8 ? -1 : 1;
  return 0;
}

/**
 * Incremental Kleppmann et al. Cycle-Free Move-Tree engine.
 * Shared by both `foldMoveTree` and `foldCanvasOps` so containment, cycle avoidance,
 * depth bounds, and fan-out caps execute through one canonical implementation.
 */
export class MoveTree {
  readonly rootId: string;
  readonly maxDepth: number;
  readonly maxChildren: number;
  readonly nodes = new Map<string, MoveTreeNode>();
  readonly childSets = new Map<string, Set<string>>();
  readonly skipped: MoveTreeFoldResult['skipped'] = [];
  private readonly allowOp?: MoveTreeOptions['allowOp'];
  private readonly fallbackCreateToRoot: boolean;

  constructor(options?: MoveTreeOptions & { fallbackCreateToRoot?: boolean }) {
    this.rootId = options?.rootId ?? VFS_ROOT_DIR_ID;
    this.maxDepth = options?.maxDepth ?? 16;
    this.maxChildren = options?.maxChildrenPerContainer ?? 5_000;
    this.allowOp = options?.allowOp;
    this.fallbackCreateToRoot = options?.fallbackCreateToRoot ?? false;
  }

  private getChildSet(parentId: string): Set<string> {
    let set = this.childSets.get(parentId);
    if (!set) {
      set = new Set();
      this.childSets.set(parentId, set);
    }
    return set;
  }

  depthOf(id: string): number {
    if (id === this.rootId) return 0;
    let d = 0;
    let cur: string | undefined = id;
    const seen = new Set<string>();
    while (cur && cur !== this.rootId) {
      if (seen.has(cur)) return this.maxDepth + 1;
      seen.add(cur);
      const node = this.nodes.get(cur);
      if (!node) return d;
      d++;
      cur = node.parent;
    }
    return d;
  }

  /** Height of subtree rooted at `id` (0 if leaf). Iterative to prevent call-stack overflow. */
  subtreeHeight(id: string): number {
    const children = this.childSets.get(id);
    if (!children || children.size === 0) return 0;
    let maxH = 0;
    const stack: Array<{ nodeId: string; h: number }> = [];
    for (const cid of children) stack.push({ nodeId: cid, h: 1 });
    while (stack.length > 0) {
      const top = stack.pop()!;
      if (top.h > maxH) maxH = top.h;
      const kids = this.childSets.get(top.nodeId);
      if (kids && kids.size > 0 && top.h <= this.maxDepth) {
        for (const kid of kids) stack.push({ nodeId: kid, h: top.h + 1 });
      }
    }
    return maxH;
  }

  /** True if `candidate` is `ancestorId` or a descendant of `ancestorId`. */
  isAncestorOrSelf(ancestorId: string, candidate: string): boolean {
    if (ancestorId === candidate) return true;
    let cur: string | undefined = candidate;
    const seen = new Set<string>();
    while (cur && cur !== this.rootId) {
      if (cur === ancestorId) return true;
      if (seen.has(cur)) return false;
      seen.add(cur);
      cur = this.nodes.get(cur)?.parent;
    }
    return false;
  }

  private attachChild(childId: string, newParent: string): void {
    const existing = this.nodes.get(childId);
    if (existing && existing.parent !== newParent) {
      this.childSets.get(existing.parent)?.delete(childId);
    }
    this.getChildSet(newParent).add(childId);
  }

  /** Applies one `MoveTreeOp` in ascending order key, enforcing cycle, depth, and fan-out bounds. */
  applyOp(op: MoveTreeOp): MoveTreeApplyResult {
    if (this.allowOp && !this.allowOp(op, this.nodes)) {
      this.skipped.push({ op, reason: 'rejected' });
      return { applied: false, reason: 'rejected' };
    }

    const existing = this.nodes.get(op.id);
    if (op.kind === 'create' && existing) {
      this.skipped.push({ op, reason: 'duplicate' });
      return { applied: false, reason: 'duplicate' };
    }
    if (op.kind === 'move' && !existing) {
      this.skipped.push({ op, reason: 'missing-node' });
      return { applied: false, reason: 'missing-node' };
    }

    // Determine effective parent: if requested parent has not been created yet, place at root (`01` §4.1 step 4).
    const requestedParent = op.parent;
    const parentExists = requestedParent === this.rootId || this.nodes.has(requestedParent);
    let targetParent = parentExists ? requestedParent : this.rootId;

    // Rule 1: cycle check (`parent` is `id` itself or a descendant of `id`).
    if (targetParent !== this.rootId && this.isAncestorOrSelf(op.id, targetParent)) {
      if (op.kind === 'create' && this.fallbackCreateToRoot) {
        targetParent = this.rootId;
      } else {
        this.skipped.push({ op, reason: 'cycle' });
        return { applied: false, reason: 'cycle' };
      }
    }

    // Rule 2: depth check (targetParent depth + 1 + subtreeHeight(id) <= maxDepth).
    let targetParentDepth = this.depthOf(targetParent);
    const existingSubtreeH = existing ? this.subtreeHeight(op.id) : 0;
    if (targetParentDepth + 1 + existingSubtreeH > this.maxDepth) {
      if (op.kind === 'create' && this.fallbackCreateToRoot && targetParent !== this.rootId) {
        targetParent = this.rootId;
        targetParentDepth = 0;
      } else {
        this.skipped.push({ op, reason: 'depth' });
        return { applied: false, reason: 'depth' };
      }
    }

    // Rule 3: fan-out cap (targetParent already has >= maxChildren other children).
    const parentKids = this.childSets.get(targetParent);
    const alreadyInParent = parentKids?.has(op.id) ?? false;
    if (!alreadyInParent && (parentKids?.size ?? 0) >= this.maxChildren) {
      if (op.kind === 'create' && this.fallbackCreateToRoot && targetParent !== this.rootId) {
        targetParent = this.rootId;
        targetParentDepth = 0;
      } else if (!(op.kind === 'create' && this.fallbackCreateToRoot)) {
        this.skipped.push({ op, reason: 'fanout' });
        return { applied: false, reason: 'fanout' };
      }
    }

    this.attachChild(op.id, targetParent);
    const node: MoveTreeNode = {
      id: op.id,
      parent: targetParent,
      requestedParent,
      z: op.z,
      x: op.x,
      y: op.y,
      parentOrder: op.order,
      depth: targetParentDepth + 1,
    };
    this.nodes.set(op.id, node);
    return { applied: true, node };
  }

  /** Updates a node's cached z-order key after a `set z` register write. */
  updateZ(id: string, z: string): void {
    const node = this.nodes.get(id);
    if (node) node.z = z;
  }

  /** Recomputes accurate depths and returns deterministically sorted sibling lists by `(z, id)`. */
  finalize(): MoveTreeFoldResult {
    for (const [id, node] of this.nodes) {
      node.depth = this.depthOf(id);
    }
    const childrenByParent = new Map<string, string[]>();
    for (const parentId of [...this.childSets.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
      const set = this.childSets.get(parentId)!;
      if (set.size === 0) continue;
      const list = [...set].sort((aId, bId) => {
        const a = this.nodes.get(aId)!;
        const b = this.nodes.get(bId)!;
        if (a.z !== b.z) return a.z < b.z ? -1 : 1;
        return aId < bId ? -1 : aId > bId ? 1 : 0;
      });
      childrenByParent.set(parentId, list);
    }
    return { nodes: this.nodes, childrenByParent, skipped: this.skipped };
  }
}

/**
 * Deterministically folds an unordered collection of `MoveTreeOp`s into an acyclic tree.
 * Re-running on any permutation of the same ops produces the exact same tree.
 */
export function foldMoveTree(ops: readonly MoveTreeOp[], options?: MoveTreeOptions): MoveTreeFoldResult {
  const sorted = [...ops].sort((a, b) => compareOrderKeys(a.order, b.order));
  const tree = new MoveTree(options);
  for (const op of sorted) {
    tree.applyOp(op);
  }
  return tree.finalize();
}
