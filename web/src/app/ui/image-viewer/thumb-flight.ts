import type { Size } from '@domain/browser/image-zoom';

/** Where a picture sits while it is still its thumbnail: how the full picture is moved, and what of it shows. */
export interface Flight {
  readonly transform: string;
  readonly clip: string;
}

/** Less of the thumbnail than this in view, and the picture fades instead of flying to or from it. */
const MIN_SHOWN = 0.5;

interface Box {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

const overlap = (a: Box, b: Box): Box => ({
  left: Math.max(a.left, b.left),
  top: Math.max(a.top, b.top),
  right: Math.min(a.right, b.right),
  bottom: Math.min(a.bottom, b.bottom),
});

const area = (box: Box): number => Math.max(0, box.right - box.left) * Math.max(0, box.bottom - box.top);

/** The share of the element that its scrollers and the window let show. */
function shownShare(element: HTMLElement, win: Window): number {
  const box = element.getBoundingClientRect();
  let shown = overlap(box, { left: 0, top: 0, right: win.innerWidth, bottom: win.innerHeight });
  for (let up = element.parentElement; up; up = up.parentElement) {
    const { overflowX, overflowY } = win.getComputedStyle(up);
    if (overflowX !== 'visible' || overflowY !== 'visible') shown = overlap(shown, up.getBoundingClientRect());
  }
  return area(shown) / Math.max(1, area(box));
}

const share = (position: string): number => {
  const value = Number.parseFloat(position);
  return position.endsWith('%') && Number.isFinite(value) ? value / 100 : 0.5;
};

/**
 * The full picture laid exactly over its thumbnail, cropped as the thumbnail crops it; null when the thumbnail is not
 * on the page or not in view. `stage` is the box the picture is placed in, with its transform starting at the corner.
 */
export function flightTo(thumb: HTMLElement | null, image: Size, stage: DOMRect): Flight | null {
  const win = thumb?.ownerDocument.defaultView;
  if (!thumb || !win) return null;
  const box = thumb.getBoundingClientRect();
  if (box.width < 1 || box.height < 1 || shownShare(thumb, win) < MIN_SHOWN) return null;
  const style = win.getComputedStyle(thumb);
  const fits = [box.width / image.width, box.height / image.height];
  const scale = style.objectFit === 'cover' ? Math.max(...fits) : Math.min(...fits);
  const [atX = '50%', atY = '50%'] = style.objectPosition.split(' ');
  const left = box.left + (box.width - image.width * scale) * share(atX);
  const top = box.top + (box.height - image.height * scale) * share(atY);
  // What the thumbnail hides, in the picture's own pixels.
  const hidden = [
    box.top - top,
    left + image.width * scale - box.right,
    top + image.height * scale - box.bottom,
    box.left - left,
  ].map(px => `${String(Math.max(0, px / scale))}px`);
  const frame = thumb.parentElement;
  const radius = frame ? Number.parseFloat(win.getComputedStyle(frame).borderTopLeftRadius) || 0 : 0;
  return {
    transform: `translate(${String(left - stage.left)}px, ${String(top - stage.top)}px) scale(${String(scale)})`,
    clip: `inset(${hidden.join(' ')} round ${String(radius / scale)}px)`,
  };
}
