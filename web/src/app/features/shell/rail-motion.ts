/**
 * The rail's parts that change place when it folds or unfolds: the toggle moves under the logo, the rows move up or down
 * as the room's topics and headings come and go, the self card restacks. CSS glides the rail's width; these glide from
 * where they were to where they land, so nothing jumps.
 */
const MOVERS = [
  '.mr-shell__rail-toggle',
  '.mr-room-nav__jump',
  '.mr-room-nav__item',
  '.mr-room-nav__divider',
  'mr-self-card',
  'mr-self-card mr-avatar',
  '.mr-self-card__actions',
].join(', ');

export type RailSnapshot = ReadonlyMap<Element, DOMRect>;

export interface RailTiming {
  readonly duration: number;
  readonly easing: string;
}

/** Where each moving part of the rail is now. Take it before the rail changes. */
export function measureRail(rail: Element): RailSnapshot {
  const rects = new Map<Element, DOMRect>();
  for (const el of rail.querySelectorAll(MOVERS)) rects.set(el, el.getBoundingClientRect());
  return rects;
}

/**
 * Glides each part from where `before` saw it to where it is now. A part inside another moving part moves only by
 * what differs from its parent, which already carries it. Parts that are new, or that did not move, are left alone.
 */
export function glideRail(rail: Element, before: RailSnapshot, timing: RailTiming): void {
  const after = measureRail(rail);
  for (const [el, now] of after) {
    const was = before.get(el);
    if (!was) continue;
    let dx = was.left - now.left;
    let dy = was.top - now.top;
    const parent = el.parentElement?.closest(MOVERS);
    const parentWas = parent ? before.get(parent) : undefined;
    const parentNow = parent ? after.get(parent) : undefined;
    if (parentWas && parentNow) {
      dx -= parentWas.left - parentNow.left;
      dy -= parentWas.top - parentNow.top;
    }
    if ((Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) || typeof el.animate !== 'function') continue;
    el.animate(
      [{ transform: `translate(${String(dx)}px, ${String(dy)}px)` }, { transform: 'none' }],
      { duration: timing.duration, easing: timing.easing }
    );
  }
}

/** The layout motion tokens, read where they are set, so reduced motion and theme overrides hold. */
export function railTiming(root: Element): RailTiming {
  const style = getComputedStyle(root);
  const raw = style.getPropertyValue('--dur-layout').trim();
  // The token may come back as "340ms" or, minified, ".34s".
  const amount = Number.parseFloat(raw) || 0;
  const duration = raw.endsWith('ms') ? amount : raw.endsWith('s') ? amount * 1000 : amount;
  const easing = style.getPropertyValue('--ease-out').trim() || 'ease-out';
  return { duration, easing };
}
