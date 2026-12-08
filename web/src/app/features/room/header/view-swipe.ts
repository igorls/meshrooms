/**
 * A sideways swipe across the room, on a phone: it shows the view beside the one on screen, as picking its tab would.
 *
 * It is a flick or a long drag that runs clearly sideways. It never starts in a field, inside something that scrolls
 * sideways itself (a row of chips, a code block, the board's columns) or inside a part that asks to be left alone
 * (`data-view-swipe="off"`, as the canvas does, which is panned with the same finger). The listeners are passive:
 * nothing here stops the page scrolling.
 */

/** Sideways travel before the gesture is judged at all. */
const SLOP_PX = 14;
/** Sideways travel must be at least this many times the vertical travel. */
const SIDEWAYS_RATIO = 2;
/** A flick: this far, within `FLICK_MS`. */
const FLICK_PX = 64;
const FLICK_MS = 500;
/** A slow drag still counts once it has gone this far. */
const DRAG_PX = 120;

const FIELD = 'input, textarea, select, [contenteditable], [data-view-swipe="off"]';

function scrollsSideways(from: Element | null, stop: Element): boolean {
  for (let el = from; el && el !== stop; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 1) {
      const overflow = getComputedStyle(el).overflowX;
      if (overflow === 'auto' || overflow === 'scroll') return true;
    }
  }
  return false;
}

/** Calls `step(1)` for the next view and `step(-1)` for the one before; returns the function that stops listening. */
export function attachViewSwipe(surface: HTMLElement, step: (by: 1 | -1) => void): () => void {
  let tracking = false;
  let sideways = false;
  let startX = 0;
  let startY = 0;
  let startAt = 0;
  let lastX = 0;

  const onStart = (event: TouchEvent): void => {
    tracking = false;
    sideways = false;
    if (event.touches.length !== 1) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest(FIELD) || scrollsSideways(target, surface)) return;
    const touch = event.touches[0];
    startX = lastX = touch.clientX;
    startY = touch.clientY;
    startAt = performance.now();
    tracking = true;
  };

  const onMove = (event: TouchEvent): void => {
    if (!tracking) return;
    if (event.touches.length !== 1) {
      tracking = false;
      return;
    }
    const touch = event.touches[0];
    lastX = touch.clientX;
    if (sideways) return;
    const dx = Math.abs(touch.clientX - startX);
    const dy = Math.abs(touch.clientY - startY);
    if (dx < SLOP_PX && dy < SLOP_PX) return;
    if (dx >= dy * SIDEWAYS_RATIO) sideways = true;
    else tracking = false;
  };

  const onEnd = (): void => {
    if (!tracking || !sideways) {
      tracking = false;
      return;
    }
    tracking = false;
    const dx = lastX - startX;
    const far = Math.abs(dx);
    const quick = performance.now() - startAt <= FLICK_MS;
    if (far < (quick ? FLICK_PX : DRAG_PX)) return;
    const rtl = getComputedStyle(surface).direction === 'rtl';
    // The next view lies toward the end of the line, so the finger pulls it in from there.
    step((dx < 0) !== rtl ? 1 : -1);
  };

  const onCancel = (): void => {
    tracking = false;
  };

  const passive: AddEventListenerOptions = { passive: true };
  surface.addEventListener('touchstart', onStart, passive);
  surface.addEventListener('touchmove', onMove, passive);
  surface.addEventListener('touchend', onEnd, passive);
  surface.addEventListener('touchcancel', onCancel, passive);

  return () => {
    surface.removeEventListener('touchstart', onStart);
    surface.removeEventListener('touchmove', onMove);
    surface.removeEventListener('touchend', onEnd);
    surface.removeEventListener('touchcancel', onCancel);
  };
}
