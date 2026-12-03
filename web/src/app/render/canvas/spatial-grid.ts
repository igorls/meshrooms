import type { CanvasObject, CanvasWorldRect } from '../../data-plane/canvas-contract';

export const SPATIAL_CELL_SIZE = 256;
/** Hard world-space clamp so cell indices stay well inside safe 32-bit integer arithmetic (prevents ±Infinity / >2^53 hangs). */
export const MAX_WORLD_COORD = 1e9;
const MAX_CELL_INDEX = Math.floor(MAX_WORLD_COORD / SPATIAL_CELL_SIZE);
const MAX_QUERY_CELL_SPAN = 256;

export interface IndexedBounds {
  readonly id: string;
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

function clampWorld(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.max(-MAX_WORLD_COORD, Math.min(MAX_WORLD_COORD, val));
}

function cellCoord(worldVal: number): number {
  const c = Math.floor(clampWorld(worldVal) / SPATIAL_CELL_SIZE);
  return Math.max(-MAX_CELL_INDEX, Math.min(MAX_CELL_INDEX, c));
}

function cellKey(cx: number, cy: number): string {
  return `${String(cx)},${String(cy)}`;
}

/** Computes finite, clamped world bounding box for any object, returning null for hostile non-finite geometry. */
export function objectWorldBounds(
  obj: CanvasObject,
  byId: ReadonlyMap<string, CanvasObject>
): IndexedBounds | null {
  if (obj.kind === 'connector') {
    const from = obj.fromId ? byId.get(obj.fromId) : undefined;
    const to = obj.toId ? byId.get(obj.toId) : undefined;
    if (
      from &&
      to &&
      Number.isFinite(from.x) &&
      Number.isFinite(from.y) &&
      Number.isFinite(from.w) &&
      Number.isFinite(from.h) &&
      Number.isFinite(to.x) &&
      Number.isFinite(to.y) &&
      Number.isFinite(to.w) &&
      Number.isFinite(to.h)
    ) {
      const fx = clampWorld(from.x);
      const fy = clampWorld(from.y);
      const fw = Math.max(1, clampWorld(from.w));
      const fh = Math.max(1, clampWorld(from.h));
      const tx = clampWorld(to.x);
      const ty = clampWorld(to.y);
      const tw = Math.max(1, clampWorld(to.w));
      const th = Math.max(1, clampWorld(to.h));
      const x1 = fx + fw / 2;
      const y1 = fy + fh / 2;
      const x2 = tx + tw / 2;
      const y2 = ty + th / 2;
      const pad = 24;
      return {
        id: obj.id,
        minX: clampWorld(Math.min(x1, x2) - pad),
        minY: clampWorld(Math.min(y1, y2) - pad),
        maxX: clampWorld(Math.max(x1, x2) + pad),
        maxY: clampWorld(Math.max(y1, y2) + pad),
      };
    }
    return null;
  }

  if (
    !Number.isFinite(obj.x) ||
    !Number.isFinite(obj.y) ||
    !Number.isFinite(obj.w) ||
    !Number.isFinite(obj.h) ||
    Math.abs(obj.x) > MAX_WORLD_COORD ||
    Math.abs(obj.y) > MAX_WORLD_COORD
  ) {
    return null;
  }

  const minX = clampWorld(obj.x);
  const minY = clampWorld(obj.y);
  const w = Math.max(1, Math.min(MAX_WORLD_COORD, obj.w));
  const h = Math.max(1, Math.min(MAX_WORLD_COORD, obj.h));
  return {
    id: obj.id,
    minX,
    minY,
    maxX: clampWorld(minX + w),
    maxY: clampWorld(minY + h),
  };
}

/**
 * Uniform spatial hash grid of 256-unit cells for O(1) hit-testing and viewport culling (03 §2.6).
 * Hardened against non-finite and extreme coordinates: always terminates in bounded time.
 */
export class UniformSpatialGrid {
  private readonly cells = new Map<string, string[]>();
  private readonly bounds = new Map<string, IndexedBounds>();
  private readonly largeIds: string[] = [];

  rebuild(objects: readonly CanvasObject[], byId: ReadonlyMap<string, CanvasObject>): void {
    this.cells.clear();
    this.bounds.clear();
    this.largeIds.length = 0;

    for (const obj of objects) {
      const b = objectWorldBounds(obj, byId);
      if (!b) continue;
      this.bounds.set(obj.id, b);
      const minCx = cellCoord(b.minX);
      const maxCx = cellCoord(b.maxX);
      const minCy = cellCoord(b.minY);
      const maxCy = cellCoord(b.maxY);
      const spanX = maxCx - minCx + 1;
      const spanY = maxCy - minCy + 1;
      // Objects spanning > 64 cells stay in the large list instead of exploding bucket count.
      if (spanX <= 0 || spanY <= 0 || spanX > 64 || spanY > 64 || spanX * spanY > 64) {
        this.largeIds.push(obj.id);
        continue;
      }
      for (let cx = minCx; cx <= maxCx; cx++) {
        for (let cy = minCy; cy <= maxCy; cy++) {
          const key = cellKey(cx, cy);
          const list = this.cells.get(key);
          if (list) list.push(obj.id);
          else this.cells.set(key, [obj.id]);
        }
      }
    }
  }

  boundsOf(id: string): IndexedBounds | undefined {
    return this.bounds.get(id);
  }

  queryRect(rect: CanvasWorldRect): Set<string> {
    const out = new Set<string>();
    if (
      !Number.isFinite(rect.x) ||
      !Number.isFinite(rect.y) ||
      !Number.isFinite(rect.w) ||
      !Number.isFinite(rect.h)
    ) {
      return out;
    }

    const minX = clampWorld(Math.min(rect.x, rect.x + rect.w));
    const minY = clampWorld(Math.min(rect.y, rect.y + rect.h));
    const maxX = clampWorld(Math.max(rect.x, rect.x + rect.w));
    const maxY = clampWorld(Math.max(rect.y, rect.y + rect.h));

    const minCx = cellCoord(minX);
    const maxCx = cellCoord(maxX);
    const minCy = cellCoord(minY);
    const maxCy = cellCoord(maxY);
    const spanX = maxCx - minCx + 1;
    const spanY = maxCy - minCy + 1;

    // For huge viewport queries (e.g. fit zoom over massive extents), scan bounds directly instead of walking millions of empty cells.
    if (spanX * spanY > MAX_QUERY_CELL_SPAN) {
      for (const b of this.bounds.values()) {
        if (b.maxX >= minX && b.minX <= maxX && b.maxY >= minY && b.minY <= maxY) {
          out.add(b.id);
        }
      }
      return out;
    }

    for (const id of this.largeIds) {
      const b = this.bounds.get(id);
      if (b && b.maxX >= minX && b.minX <= maxX && b.maxY >= minY && b.minY <= maxY) {
        out.add(id);
      }
    }

    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cy = minCy; cy <= maxCy; cy++) {
        const bucket = this.cells.get(cellKey(cx, cy));
        if (!bucket) continue;
        for (const id of bucket) {
          if (out.has(id)) continue;
          const b = this.bounds.get(id);
          if (b && b.maxX >= minX && b.minX <= maxX && b.maxY >= minY && b.minY <= maxY) {
            out.add(id);
          }
        }
      }
    }
    return out;
  }

  queryPoint(wx: number, wy: number, pad = 0): Set<string> {
    if (!Number.isFinite(wx) || !Number.isFinite(wy) || !Number.isFinite(pad)) {
      return new Set<string>();
    }
    const safePad = Math.max(0, Math.min(MAX_WORLD_COORD, pad));
    return this.queryRect({
      x: wx - safePad,
      y: wy - safePad,
      w: safePad * 2,
      h: safePad * 2,
    });
  }

  computeContentBounds(): CanvasWorldRect | null {
    if (this.bounds.size === 0) return null;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const b of this.bounds.values()) {
      if (b.minX < minX) minX = b.minX;
      if (b.minY < minY) minY = b.minY;
      if (b.maxX > maxX) maxX = b.maxX;
      if (b.maxY > maxY) maxY = b.maxY;
    }
    return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
  }
}
