import type { CanvasWorldRect } from '../../data-plane/canvas-contract';
import type { Camera, ViewportSize } from './types';

export const MIN_ZOOM = 0.05;
export const MAX_ZOOM = 8;

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom));
}

export function worldToScreen(camera: Camera, wx: number, wy: number): { readonly x: number; readonly y: number } {
  return {
    x: (wx - camera.x) * camera.zoom,
    y: (wy - camera.y) * camera.zoom,
  };
}

export function screenToWorld(camera: Camera, sx: number, sy: number): { readonly x: number; readonly y: number } {
  return {
    x: sx / camera.zoom + camera.x,
    y: sy / camera.zoom + camera.y,
  };
}

export function zoomAtPoint(camera: Camera, nextZoom: number, screenX: number, screenY: number): Camera {
  const clamped = clampZoom(nextZoom);
  if (clamped === camera.zoom) return camera;
  const worldBefore = screenToWorld(camera, screenX, screenY);
  return {
    x: worldBefore.x - screenX / clamped,
    y: worldBefore.y - screenY / clamped,
    zoom: clamped,
  };
}

export function viewportWorldBounds(
  camera: Camera,
  viewport: Pick<ViewportSize, 'width' | 'height'>,
  marginCssPx = 256
): CanvasWorldRect {
  const marginWorld = marginCssPx / camera.zoom;
  return {
    x: camera.x - marginWorld,
    y: camera.y - marginWorld,
    w: viewport.width / camera.zoom + marginWorld * 2,
    h: viewport.height / camera.zoom + marginWorld * 2,
  };
}

export function fitBounds(
  bounds: CanvasWorldRect | null,
  viewport: Pick<ViewportSize, 'width' | 'height'>,
  paddingPx = 48
): Camera {
  if (!bounds || viewport.width <= 0 || viewport.height <= 0) {
    return { x: -viewport.width / 2, y: -viewport.height / 2, zoom: 1 };
  }
  const availW = Math.max(64, viewport.width - paddingPx * 2);
  const availH = Math.max(64, viewport.height - paddingPx * 2);
  const bw = Math.max(1, bounds.w);
  const bh = Math.max(1, bounds.h);
  const zoom = clampZoom(Math.min(availW / bw, availH / bh, 1.5));
  const cx = bounds.x + bw / 2;
  const cy = bounds.y + bh / 2;
  return {
    x: cx - viewport.width / (2 * zoom),
    y: cy - viewport.height / (2 * zoom),
    zoom,
  };
}
