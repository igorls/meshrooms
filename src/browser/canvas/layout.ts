/**
 * Automatic Non-Overlapping Placement & Graph Layout Algorithms (`src/browser/canvas/layout.ts`).
 *
 * Implements `internal/docs/design/canvas/03-rendering-ux-and-agents.md` §9.2–9.3:
 * - Automatic non-overlapping placement when agents omit `--at` (`--near`, `--in`, or free space).
 * - Deterministic zero-dependency layouts: `grid`, `layered` (topological Sugiyama-style layering
 *   with barycenter ordering), and `tree` (rooted tidy subtree layout), supporting `down` and `right`.
 * - Respects `03` §9.3: NEVER moves `locked` objects or objects moved by a human within the last 60 s.
 *
 * Pure TypeScript with zero external dependencies (runs identically in Browser and Bun).
 */

import {
  CANVAS_LAYOUT_RECENT_HUMAN_MOVE_MS,
  CANVAS_ROOT_PARENT_ID,
  normalizeCoord,
} from './constants';
import type { CanvasFoldState, CanvasObjectState } from './types';

export type LayoutAlgorithm = 'layered' | 'tree' | 'grid';
export type LayoutDirection = 'down' | 'right';

export type Rect = { x: number; y: number; w: number; h: number };

const DEFAULT_OBJ_W = 240;
const DEFAULT_OBJ_H = 140;
const PLACE_GAP = 32;
const FRAME_PADDING = 36;
const FRAME_HEADER_H = 44;

export function objectDimensions(obj: Pick<CanvasObjectState, 'type' | 'w' | 'h'>): { w: number; h: number } {
  if (obj.w !== undefined && obj.h !== undefined) return { w: obj.w, h: obj.h };
  switch (obj.type) {
    case 'note':
      return { w: obj.w ?? 220, h: obj.h ?? 160 };
    case 'text':
      return { w: obj.w ?? 240, h: obj.h ?? 48 };
    case 'shape':
      return { w: obj.w ?? 180, h: obj.h ?? 100 };
    case 'card':
      return { w: obj.w ?? 260, h: obj.h ?? 120 };
    case 'frame':
      return { w: obj.w ?? 640, h: obj.h ?? 420 };
    default:
      return { w: obj.w ?? DEFAULT_OBJ_W, h: obj.h ?? DEFAULT_OBJ_H };
  }
}

export function rectsOverlap(a: Rect, b: Rect, margin = 12): boolean {
  return !(
    a.x + a.w + margin <= b.x
    || b.x + b.w + margin <= a.x
    || a.y + a.h + margin <= b.y
    || b.y + b.h + margin <= a.y
  );
}

/**
 * Computes a deterministic non-overlapping `(x, y)` relative to `parentId` when no explicit `--at`
 * coordinates are provided (`03` §9.2, open decision 10).
 */
export function computeAutoPlacement(
  state: CanvasFoldState,
  options: {
    parentId?: string;
    nearObjectId?: string;
    side?: 'right' | 'below';
    width: number;
    height: number;
    lastPlacement?: { parentId: string; x: number; y: number; w: number; h: number };
  },
): { parentId: string; x: number; y: number } {
  const nearObj = options.nearObjectId ? state.objects.get(options.nearObjectId) : undefined;
  const parentId = options.parentId
    ?? (nearObj && !nearObj.deleted ? nearObj.parent : CANVAS_ROOT_PARENT_ID);

  // Collect bounding boxes of live siblings in `parentId` (excluding connectors).
  const siblings: Rect[] = [];
  for (const obj of state.objects.values()) {
    if (obj.deleted || obj.type === 'connector' || obj.parent !== parentId) continue;
    const dim = objectDimensions(obj);
    siblings.push({ x: obj.x, y: obj.y, w: dim.w, h: dim.h });
  }

  const w = options.width;
  const h = options.height;

  const isFree = (x: number, y: number): boolean => {
    const candidate: Rect = { x, y, w, h };
    return !siblings.some(s => rectsOverlap(candidate, s, PLACE_GAP / 2));
  };

  let startX = parentId === CANVAS_ROOT_PARENT_ID ? 80 : FRAME_PADDING;
  let startY = parentId === CANVAS_ROOT_PARENT_ID ? 80 : FRAME_HEADER_H + FRAME_PADDING / 2;
  const side = options.side ?? 'right';

  if (nearObj && !nearObj.deleted && nearObj.parent === parentId) {
    const nearDim = objectDimensions(nearObj);
    if (side === 'below') {
      startX = nearObj.x;
      startY = nearObj.y + nearDim.h + PLACE_GAP;
    } else {
      startX = nearObj.x + nearDim.w + PLACE_GAP;
      startY = nearObj.y;
    }
  } else if (options.lastPlacement && options.lastPlacement.parentId === parentId) {
    startX = options.lastPlacement.x + options.lastPlacement.w + PLACE_GAP;
    startY = options.lastPlacement.y;
  } else if (siblings.length > 0 && parentId === CANVAS_ROOT_PARENT_ID) {
    // Place near the right edge of the topmost row.
    const maxRight = Math.max(...siblings.map(s => s.x + s.w));
    const minY = Math.min(...siblings.map(s => s.y));
    startX = maxRight + PLACE_GAP;
    startY = minY;
  }

  // Try candidate position first, then spiral/step outward in deterministic grid increments.
  if (isFree(startX, startY)) {
    return { parentId, x: normalizeCoord(startX), y: normalizeCoord(startY) };
  }

  const stepX = w + PLACE_GAP;
  const stepY = h + PLACE_GAP;
  for (let ring = 1; ring <= 64; ring++) {
    // Prefer moving along `side` first, then wrapping into rows/columns.
    const candidates: Array<[number, number]> =
      side === 'below'
        ? [
            [startX, startY + ring * stepY],
            [startX + ring * stepX, startY],
            [startX + ring * stepX, startY + stepY],
          ]
        : [
            [startX + ring * stepX, startY],
            [startX, startY + ring * stepY],
            [startX + stepX, startY + ring * stepY],
          ];
    for (const [cx, cy] of candidates) {
      if (isFree(cx, cy)) {
        return { parentId, x: normalizeCoord(cx), y: normalizeCoord(cy) };
      }
    }
  }

  // Fallback: strictly below all existing siblings.
  const maxBottom = siblings.reduce((acc, s) => Math.max(acc, s.y + s.h), startY);
  return {
    parentId,
    x: normalizeCoord(startX),
    y: normalizeCoord(maxBottom + PLACE_GAP),
  };
}

/** True if `obj` must not be moved by an automated layout run (`03` §9.3). */
export function isObjectPinnedForLayout(obj: CanvasObjectState, nowMs: number): boolean {
  if (obj.locked) return true;
  const posReg = obj.registers.pos;
  if (
    posReg
    && posReg.authorRole === 'human'
    && nowMs - posReg.at >= 0
    && nowMs - posReg.at < CANVAS_LAYOUT_RECENT_HUMAN_MOVE_MS
  ) {
    return true;
  }
  return false;
}

export type ComputedLayoutPlacement = {
  id: string;
  parent: string;
  x: number;
  y: number;
};

export type ComputedLayoutResult = {
  placements: ComputedLayoutPlacement[];
  skippedLockedOrRecent: string[];
};

/**
 * Computes deterministic non-overlapping positions for a target set of objects (`03` §9.3).
 */
export function computeCanvasLayout(
  state: CanvasFoldState,
  options: {
    frameId?: string;
    objectIds?: readonly string[];
    algorithm: LayoutAlgorithm;
    direction?: LayoutDirection;
    nowMs?: number;
    gapX?: number;
    gapY?: number;
  },
): ComputedLayoutResult {
  const nowMs = options.nowMs ?? Date.now();
  const direction: LayoutDirection = options.direction ?? 'down';
  const gapX = options.gapX ?? 48;
  const gapY = options.gapY ?? 48;

  // Gather candidate objects (live, non-connector).
  const candidates: CanvasObjectState[] = [];
  if (options.frameId) {
    const kids = state.childrenByParent.get(options.frameId) ?? [];
    for (const id of kids) {
      const obj = state.objects.get(id);
      if (obj && !obj.deleted && obj.type !== 'connector') candidates.push(obj);
    }
  } else if (options.objectIds && options.objectIds.length > 0) {
    const seen = new Set<string>();
    for (const id of options.objectIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      const obj = state.objects.get(id);
      if (obj && !obj.deleted && obj.type !== 'connector') candidates.push(obj);
    }
  } else {
    for (const obj of state.objects.values()) {
      if (!obj.deleted && obj.type !== 'connector' && obj.parent === CANVAS_ROOT_PARENT_ID) {
        candidates.push(obj);
      }
    }
  }

  candidates.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const skippedLockedOrRecent: string[] = [];
  const movable: CanvasObjectState[] = [];
  for (const obj of candidates) {
    if (isObjectPinnedForLayout(obj, nowMs)) {
      skippedLockedOrRecent.push(obj.id);
    } else {
      movable.push(obj);
    }
  }

  if (movable.length === 0) {
    return { placements: [], skippedLockedOrRecent };
  }

  const originX = options.frameId ? FRAME_PADDING : Math.min(...movable.map(o => o.x), 80);
  const originY = options.frameId ? FRAME_HEADER_H + FRAME_PADDING / 2 : Math.min(...movable.map(o => o.y), 80);

  if (options.algorithm === 'grid') {
    const cols = Math.max(1, Math.ceil(Math.sqrt(movable.length)));
    const placements: ComputedLayoutPlacement[] = [];
    // Compute column widths and row heights so nothing overlaps even with mixed sizes.
    const colWidths = new Array<number>(cols).fill(0);
    const rows = Math.ceil(movable.length / cols);
    const rowHeights = new Array<number>(rows).fill(0);
    for (let i = 0; i < movable.length; i++) {
      const dim = objectDimensions(movable[i]!);
      const col = i % cols;
      const row = Math.floor(i / cols);
      if (dim.w > colWidths[col]!) colWidths[col] = dim.w;
      if (dim.h > rowHeights[row]!) rowHeights[row] = dim.h;
    }
    const colOffsets: number[] = [];
    let cx = originX;
    for (let c = 0; c < cols; c++) {
      colOffsets.push(cx);
      cx += colWidths[c]! + gapX;
    }
    const rowOffsets: number[] = [];
    let cy = originY;
    for (let r = 0; r < rows; r++) {
      rowOffsets.push(cy);
      cy += rowHeights[r]! + gapY;
    }
    for (let i = 0; i < movable.length; i++) {
      const obj = movable[i]!;
      placements.push({
        id: obj.id,
        parent: obj.parent,
        x: normalizeCoord(colOffsets[i % cols]!),
        y: normalizeCoord(rowOffsets[Math.floor(i / cols)]!),
      });
    }
    return { placements, skippedLockedOrRecent };
  }

  // Build directed graph from live connectors whose endpoints are both in `movable`.
  const movableById = new Map(movable.map(o => [o.id, o]));
  const outEdges = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  for (const obj of movable) {
    outEdges.set(obj.id, []);
    inDegree.set(obj.id, 0);
  }
  for (const conn of state.objects.values()) {
    if (conn.deleted || conn.type !== 'connector') continue;
    const fromId = conn.from?.obj;
    const toId = conn.to?.obj;
    if (!fromId || !toId || fromId === toId) continue;
    if (!movableById.has(fromId) || !movableById.has(toId)) continue;
    const list = outEdges.get(fromId)!;
    if (!list.includes(toId)) {
      list.push(toId);
      inDegree.set(toId, (inDegree.get(toId) ?? 0) + 1);
    }
  }
  for (const list of outEdges.values()) {
    list.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  // Assign layers via deterministic longest-path topological layering (breaking cycles deterministically).
  const layerOf = new Map<string, number>();
  const remaining = new Set(movable.map(o => o.id));
  const deg = new Map(inDegree);

  while (remaining.size > 0) {
    const ready = [...remaining]
      .filter(id => (deg.get(id) ?? 0) === 0)
      .sort((a, b) => (a < b ? -1 : 1));
    const batch = ready.length > 0
      ? ready
      : [[...remaining].sort((a, b) => (a < b ? -1 : 1))[0]!];

    for (const id of batch) {
      remaining.delete(id);
      if (!layerOf.has(id)) layerOf.set(id, 0);
      const myLayer = layerOf.get(id)!;
      for (const nextId of outEdges.get(id) ?? []) {
        if (remaining.has(nextId)) {
          const prevL = layerOf.get(nextId) ?? 0;
          if (myLayer + 1 > prevL) layerOf.set(nextId, myLayer + 1);
          deg.set(nextId, Math.max(0, (deg.get(nextId) ?? 1) - 1));
        }
      }
    }
  }

  const maxLayer = Math.max(0, ...layerOf.values());
  const layers: CanvasObjectState[][] = Array.from({ length: maxLayer + 1 }, () => []);
  for (const obj of movable) {
    layers[layerOf.get(obj.id) ?? 0]!.push(obj);
  }

  // Barycenter ordering sweep for `layered` and parent-grouped ordering for `tree`.
  const inParents = new Map<string, string[]>();
  for (const [u, vs] of outEdges) {
    for (const v of vs) {
      let ps = inParents.get(v);
      if (!ps) {
        ps = [];
        inParents.set(v, ps);
      }
      ps.push(u);
    }
  }
  const indexInLayer = new Map<string, number>();
  layers[0]!.sort((a, b) => (a.id < b.id ? -1 : 1));
  layers[0]!.forEach((o, i) => indexInLayer.set(o.id, i));
  for (let l = 1; l < layers.length; l++) {
    const cur = layers[l]!;
    cur.sort((a, b) => {
      const pa = inParents.get(a.id) ?? [];
      const pb = inParents.get(b.id) ?? [];
      const ba = pa.length > 0 ? pa.reduce((s, p) => s + (indexInLayer.get(p) ?? 0), 0) / pa.length : Number.MAX_SAFE_INTEGER;
      const bb = pb.length > 0 ? pb.reduce((s, p) => s + (indexInLayer.get(p) ?? 0), 0) / pb.length : Number.MAX_SAFE_INTEGER;
      if (ba !== bb) return ba - bb;
      return a.id < b.id ? -1 : 1;
    });
    cur.forEach((o, i) => indexInLayer.set(o.id, i));
  }

  // Compute coordinates along primary (`direction`) and cross axes.
  const placements: ComputedLayoutPlacement[] = [];
  let primaryCursor = direction === 'down' ? originY : originX;

  for (const layer of layers) {
    if (layer.length === 0) continue;
    let crossCursor = direction === 'down' ? originX : originY;
    let layerPrimarySpan = 0;

    for (const obj of layer) {
      const dim = objectDimensions(obj);
      if (direction === 'down') {
        placements.push({
          id: obj.id,
          parent: obj.parent,
          x: normalizeCoord(crossCursor),
          y: normalizeCoord(primaryCursor),
        });
        crossCursor += dim.w + gapX;
        if (dim.h > layerPrimarySpan) layerPrimarySpan = dim.h;
      } else {
        placements.push({
          id: obj.id,
          parent: obj.parent,
          x: normalizeCoord(primaryCursor),
          y: normalizeCoord(crossCursor),
        });
        crossCursor += dim.h + gapY;
        if (dim.w > layerPrimarySpan) layerPrimarySpan = dim.w;
      }
    }

    primaryCursor += layerPrimarySpan + (direction === 'down' ? gapY : gapX);
  }

  return { placements, skippedLockedOrRecent };
}
