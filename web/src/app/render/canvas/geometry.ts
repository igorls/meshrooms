import type { CanvasConnectorRoute, CanvasObject, CanvasWorldRect } from '../../data-plane/canvas-contract';
import { worldToScreen } from './camera';
import type { Camera, ResizeHandle, SnapGuide } from './types';

export interface Point2D {
  readonly x: number;
  readonly y: number;
}

/** Finds the intersection point on a box border along the ray from box center toward target. */
export function boxEdgeAnchor(box: CanvasWorldRect, targetX: number, targetY: number): Point2D {
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  const dx = targetX - cx;
  const dy = targetY - cy;
  if (Math.abs(dx) < 1e-4 && Math.abs(dy) < 1e-4) return { x: cx, y: cy };
  const halfW = Math.max(1, box.w / 2);
  const halfH = Math.max(1, box.h / 2);
  const tx = Math.abs(dx) > 1e-4 ? halfW / Math.abs(dx) : Infinity;
  const ty = Math.abs(dy) > 1e-4 ? halfH / Math.abs(dy) : Infinity;
  const t = Math.min(tx, ty);
  return { x: cx + dx * t, y: cy + dy * t };
}

/** Computes polyline points for straight or orthogonal elbow connectors. */
export function computeConnectorPoints(
  from: CanvasWorldRect,
  to: CanvasWorldRect,
  route: CanvasConnectorRoute = 'straight'
): readonly Point2D[] {
  const fcx = from.x + from.w / 2;
  const fcy = from.y + from.h / 2;
  const tcx = to.x + to.w / 2;
  const tcy = to.y + to.h / 2;

  if (route === 'elbow') {
    const dx = tcx - fcx;
    const dy = tcy - fcy;
    if (Math.abs(dx) >= Math.abs(dy)) {
      const startX = dx >= 0 ? from.x + from.w : from.x;
      const endX = dx >= 0 ? to.x : to.x + to.w;
      const midX = (startX + endX) / 2;
      return [
        { x: startX, y: fcy },
        { x: midX, y: fcy },
        { x: midX, y: tcy },
        { x: endX, y: tcy },
      ];
    }
    const startY = dy >= 0 ? from.y + from.h : from.y;
    const endY = dy >= 0 ? to.y : to.y + to.h;
    const midY = (startY + endY) / 2;
    return [
      { x: fcx, y: startY },
      { x: fcx, y: midY },
      { x: tcx, y: midY },
      { x: tcx, y: endY },
    ];
  }

  const start = boxEdgeAnchor(from, tcx, tcy);
  const end = boxEdgeAnchor(to, fcx, fcy);
  return [start, end];
}

export function pointToSegmentDistance(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): number {
  const vx = x2 - x1;
  const vy = y2 - y1;
  const lenSq = vx * vx + vy * vy;
  if (lenSq < 1e-6) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * vx + (py - y1) * vy) / lenSq));
  return Math.hypot(px - (x1 + t * vx), py - (y1 + t * vy));
}

export function hitTestObjectExact(
  obj: CanvasObject,
  wx: number,
  wy: number,
  toleranceWorld: number,
  byId: ReadonlyMap<string, CanvasObject>
): boolean {
  if (obj.kind === 'connector') {
    const from = obj.fromId ? byId.get(obj.fromId) : undefined;
    const to = obj.toId ? byId.get(obj.toId) : undefined;
    if (!from || !to) return false;
    const pts = computeConnectorPoints(from, to, obj.route ?? 'straight');
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      if (pointToSegmentDistance(wx, wy, a.x, a.y, b.x, b.y) <= toleranceWorld) {
        return true;
      }
    }
    return false;
  }

  if (obj.kind === 'shape' && obj.shape === 'ellipse') {
    const rx = Math.max(1, obj.w / 2) + toleranceWorld;
    const ry = Math.max(1, obj.h / 2) + toleranceWorld;
    const cx = obj.x + obj.w / 2;
    const cy = obj.y + obj.h / 2;
    const nx = (wx - cx) / rx;
    const ny = (wy - cy) / ry;
    return nx * nx + ny * ny <= 1;
  }

  if (obj.kind === 'shape' && obj.shape === 'diamond') {
    const rx = Math.max(1, obj.w / 2) + toleranceWorld;
    const ry = Math.max(1, obj.h / 2) + toleranceWorld;
    const cx = obj.x + obj.w / 2;
    const cy = obj.y + obj.h / 2;
    return Math.abs(wx - cx) / rx + Math.abs(wy - cy) / ry <= 1;
  }

  return (
    wx >= obj.x - toleranceWorld &&
    wx <= obj.x + obj.w + toleranceWorld &&
    wy >= obj.y - toleranceWorld &&
    wy <= obj.y + obj.h + toleranceWorld
  );
}

export function resizeHandlePositions(box: CanvasWorldRect): Readonly<Record<ResizeHandle, Point2D>> {
  const x0 = box.x;
  const xm = box.x + box.w / 2;
  const x1 = box.x + box.w;
  const y0 = box.y;
  const ym = box.y + box.h / 2;
  const y1 = box.y + box.h;
  return {
    nw: { x: x0, y: y0 },
    n: { x: xm, y: y0 },
    ne: { x: x1, y: y0 },
    e: { x: x1, y: ym },
    se: { x: x1, y: y1 },
    s: { x: xm, y: y1 },
    sw: { x: x0, y: y1 },
    w: { x: x0, y: ym },
  };
}

export function hitTestResizeHandles(
  obj: CanvasObject,
  camera: Camera,
  screenX: number,
  screenY: number,
  coarse: boolean
): ResizeHandle | null {
  if (obj.kind === 'connector' || obj.locked) return null;
  const radius = coarse ? 22 : 9;
  const handles = resizeHandlePositions(obj);
  for (const key of ['nw', 'ne', 'se', 'sw', 'n', 'e', 's', 'w'] as const) {
    const p = worldToScreen(camera, handles[key].x, handles[key].y);
    if (Math.abs(screenX - p.x) <= radius && Math.abs(screenY - p.y) <= radius) {
      return key;
    }
  }
  return null;
}

/** Computes alignment snap delta and guide lines for a dragged box against nearby objects. */
export function computeSnapGuides(
  moving: CanvasWorldRect,
  others: readonly CanvasObject[],
  excludeIds: ReadonlySet<string>,
  thresholdWorld = 8
): { readonly dx: number; readonly dy: number; readonly guides: readonly SnapGuide[] } {
  const guides: SnapGuide[] = [];
  let bestDx = 0;
  let bestDy = 0;
  let bestDistX = thresholdWorld + 1;
  let bestDistY = thresholdWorld + 1;
  let matchX: SnapGuide | null = null;
  let matchY: SnapGuide | null = null;

  const mxs = [moving.x, moving.x + moving.w / 2, moving.x + moving.w];
  const mys = [moving.y, moving.y + moving.h / 2, moving.y + moving.h];

  for (const other of others) {
    if (excludeIds.has(other.id) || other.kind === 'connector') continue;
    const oxs = [other.x, other.x + other.w / 2, other.x + other.w];
    for (const mx of mxs) {
      for (const ox of oxs) {
        const d = Math.abs(ox - mx);
        if (d < bestDistX) {
          bestDistX = d;
          bestDx = ox - mx;
          matchX = {
            axis: 'x',
            value: ox,
            from: Math.min(moving.y, other.y) - 24,
            to: Math.max(moving.y + moving.h, other.y + other.h) + 24,
          };
        }
      }
    }
    const oys = [other.y, other.y + other.h / 2, other.y + other.h];
    for (const my of mys) {
      for (const oy of oys) {
        const d = Math.abs(oy - my);
        if (d < bestDistY) {
          bestDistY = d;
          bestDy = oy - my;
          matchY = {
            axis: 'y',
            value: oy,
            from: Math.min(moving.x, other.x) - 24,
            to: Math.max(moving.x + moving.w, other.x + other.w) + 24,
          };
        }
      }
    }
  }

  if (matchX) guides.push(matchX);
  if (matchY) guides.push(matchY);
  return { dx: matchX ? bestDx : 0, dy: matchY ? bestDy : 0, guides };
}
