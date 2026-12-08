/**
 * The two touch gestures of a message: a sideways drag that answers it, and a long press that opens its actions.
 *
 * A row is dragged toward the end of its line (right, in a left-to-right script): it follows the finger, eased, and
 * past `COMMIT_PX` it is armed, so letting go there answers the message. A press held still for `LONG_PRESS_MS` opens
 * the actions. Neither starts on a control, in a field, or (the drag) inside something that scrolls sideways itself,
 * such as a code block. The listeners are passive: the conversation keeps scrolling up and down under the finger, and
 * the row's `touch-action: pan-y` keeps the browser's own sideways pan out of the way.
 */

/** How far the finger travels sideways, clear of its up-and-down travel, before a drag begins. */
const SLOP_PX = 10;
/** A drag is sideways when its sideways travel is at least this many times its vertical travel. */
const SIDEWAYS_RATIO = 1.6;
/** The row follows the finger at this fraction of its travel, and stops at `MAX_PX`. */
const FOLLOW = 0.7;
const MAX_PX = 84;
const COMMIT_PX = 56;
const LONG_PRESS_MS = 450;
/** A press still counts as held when the finger has drifted no farther than this. */
const HOLD_DRIFT_PX = 8;

const CONTROL = 'a, button, input, textarea, select, summary, [contenteditable], [role="button"], [role="option"]';

export interface MessageGestureHandlers {
  /** The row is being dragged: how far it has moved (px, in the direction of the drag), and whether letting go answers. */
  swipe(offset: number, armed: boolean): void;
  /** The drag ended: `commit` when it ended armed. */
  swipeEnd(commit: boolean): void;
  /** The press was held. */
  longPress(): void;
}

type Mode = 'idle' | 'pending' | 'swipe' | 'scroll';

/** Whether something between `from` and `stop` scrolls sideways itself. */
function scrollsSideways(from: Element | null, stop: Element): boolean {
  for (let el = from; el && el !== stop; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 1) {
      const overflow = getComputedStyle(el).overflowX;
      if (overflow === 'auto' || overflow === 'scroll') return true;
    }
  }
  return false;
}

export function attachMessageGestures(row: HTMLElement, handlers: MessageGestureHandlers): () => void {
  let mode: Mode = 'idle';
  let startX = 0;
  let startY = 0;
  let canSwipe = false;
  let armed = false;
  let direction = 1;
  const win = row.ownerDocument.defaultView;
  let timer: number | undefined;

  const clearTimer = (): void => {
    if (timer !== undefined) {
      win?.clearTimeout(timer);
      timer = undefined;
    }
  };

  const onStart = (event: TouchEvent): void => {
    clearTimer();
    if (mode === 'swipe') handlers.swipeEnd(false);
    mode = 'idle';
    if (event.touches.length !== 1) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest(CONTROL)) return;
    const touch = event.touches[0];
    startX = touch.clientX;
    startY = touch.clientY;
    armed = false;
    direction = getComputedStyle(row).direction === 'rtl' ? -1 : 1;
    canSwipe = !scrollsSideways(target, row);
    mode = 'pending';
    timer = win?.setTimeout(() => {
      timer = undefined;
      if (mode !== 'pending') return;
      mode = 'idle';
      handlers.longPress();
    }, LONG_PRESS_MS);
  };

  const onMove = (event: TouchEvent): void => {
    if (mode === 'idle' || mode === 'scroll') return;
    const touch = event.touches[0];
    const dx = (touch.clientX - startX) * direction;
    const dy = touch.clientY - startY;
    if (mode === 'pending') {
      const along = Math.abs(dx);
      const across = Math.abs(dy);
      if (along <= HOLD_DRIFT_PX && across <= HOLD_DRIFT_PX) return;
      clearTimer();
      if (canSwipe && dx > SLOP_PX && along >= across * SIDEWAYS_RATIO) {
        mode = 'swipe';
      } else if (along > SLOP_PX || across > SLOP_PX) {
        mode = 'scroll';
        return;
      } else {
        return;
      }
    }
    const offset = Math.min(MAX_PX, Math.max(0, (dx - SLOP_PX) * FOLLOW));
    armed = offset >= COMMIT_PX;
    handlers.swipe(offset * direction, armed);
  };

  const onEnd = (): void => {
    clearTimer();
    if (mode === 'swipe') handlers.swipeEnd(armed);
    mode = 'idle';
  };

  const onCancel = (): void => {
    clearTimer();
    if (mode === 'swipe') handlers.swipeEnd(false);
    mode = 'idle';
  };

  const passive: AddEventListenerOptions = { passive: true };
  row.addEventListener('touchstart', onStart, passive);
  row.addEventListener('touchmove', onMove, passive);
  row.addEventListener('touchend', onEnd, passive);
  row.addEventListener('touchcancel', onCancel, passive);

  return () => {
    clearTimer();
    row.removeEventListener('touchstart', onStart);
    row.removeEventListener('touchmove', onMove);
    row.removeEventListener('touchend', onEnd);
    row.removeEventListener('touchcancel', onCancel);
  };
}
