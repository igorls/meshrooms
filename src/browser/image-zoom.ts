/** Framework-free zoom and pan arithmetic for the image viewer. */

export type Size = { width: number; height: number };
export type Point = { x: number; y: number };
/** The image's scale (1 is its own pixels), and how far its middle sits from the middle of the free area. */
export type Placement = { scale: number; x: number; y: number };

export const MAX_ZOOM = 4;
/** The sizes the zoom buttons stop at, besides the one that shows the whole image. */
const STOPS = [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, MAX_ZOOM];

const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high);

/** The scale that shows the whole image. A small image keeps its own size: it is never blown up to fill the screen. */
export const fitScale = (image: Size, area: Size): number =>
  Math.min(area.width / image.width, area.height / image.height, 1);

/**
 * Where one click zooms to. A long page or a log, which fitting shrinks to a sliver, goes to the width of the screen to
 * be read downwards; anything else goes to its own pixels, or to twice them when it already shows close to that size.
 */
export function closeUpScale(image: Size, area: Size): number {
  const across = Math.min(area.width / image.width, 1), fit = fitScale(image, area);
  if (fit < across / 2) return across;
  return fit <= 0.8 ? 1 : 2;
}

/** Keeps an image larger than the area from being dragged past its edges, and a smaller one in the middle. */
export function keepInside(at: Placement, image: Size, area: Size): Placement {
  const x = Math.max(0, (image.width * at.scale - area.width) / 2), y = Math.max(0, (image.height * at.scale - area.height) / 2);
  return { scale: at.scale, x: clamp(at.x, -x, x), y: clamp(at.y, -y, y) };
}

/** Rescales around a point (measured from the area's middle), so what is under the pointer stays under it. */
export function zoomAt(at: Placement, scale: number, point: Point, image: Size, area: Size): Placement {
  const next = clamp(scale, fitScale(image, area), MAX_ZOOM), ratio = next / at.scale;
  return keepInside({ scale: next, x: point.x - (point.x - at.x) * ratio, y: point.y - (point.y - at.y) * ratio }, image, area);
}

/** The next size up (1) or down (-1) from this one, never smaller than the whole image. */
export function nextStop(scale: number, direction: 1 | -1, fit: number): number {
  const stops = [fit, ...STOPS.filter(stop => stop > fit * 1.02)];
  return direction > 0
    ? stops.find(stop => stop > scale * 1.01) ?? MAX_ZOOM
    : [...stops].reverse().find(stop => stop < scale / 1.01) ?? fit;
}

/** How much one wheel event zooms. A trackpad pinch sends many small steps, a mouse wheel a few large ones. */
export const wheelFactor = (delta: number): number => Math.exp(-clamp(delta, -24, 24) * 0.01);
