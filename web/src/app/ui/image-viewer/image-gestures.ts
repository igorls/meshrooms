import type { Point } from '@domain/browser/image-zoom';

/** What the picture does with one finger (or the mouse button held) once it has moved. */
export type DragUse = 'pan' | 'step' | 'pull' | 'none';

export interface ImageGestureHandlers {
  /** What a drag that set off this way is for: moving a zoomed picture, changing picture, or pulling it away. */
  dragUse(touch: boolean, dx: number, dy: number): DragUse;
  dragStart(use: DragUse): void;
  /** The whole way from where the drag began. */
  drag(use: DragUse, dx: number, dy: number, touch: boolean): void;
  /** Let go, moving at this many pixels a millisecond; `cancelled` when the system took the gesture over. */
  dragEnd(use: DragUse, dx: number, dy: number, velocity: Point, cancelled: boolean): void;
  pinchStart(): void;
  /** Two fingers, from where they began to where they are, and how much further apart they are now. */
  pinch(from: Point, to: Point, ratio: number): void;
  pinchEnd(): void;
  /** A press that did not move: a mouse click or a finger's tap. */
  press(point: Point, touch: boolean): void;
  /** Ctrl and the wheel, or a trackpad pinch. */
  wheelZoom(point: Point, delta: number): void;
  wheelPan(dx: number, dy: number): void;
}

/** Safari tells a trackpad pinch through its own events. */
interface GestureEvent extends UIEvent {
  readonly scale: number;
  readonly clientX: number;
  readonly clientY: number;
}

const MOUSE_SLOP = 4;
const TOUCH_SLOP = 9;
/** A finger that rested this long before letting go was holding the picture, not throwing it. */
const REST_MS = 80;
const LINE_PX = 16;

/** Reads the pointer, the wheel and trackpad pinches on the picture's stage; points are the window's own. */
export function attachImageGestures(stage: HTMLElement, on: ImageGestureHandlers): () => void {
  const abort = new AbortController();
  const quiet = { signal: abort.signal };
  const active = { signal: abort.signal, passive: false };

  const points = new Map<number, Point>();
  let touch = false;
  /** The press moved or grew a second finger, so the click that ends it is not a click. */
  let moved = false;
  let use: DragUse | null = null;
  let from: Point = { x: 0, y: 0 };
  let last = { x: 0, y: 0, at: 0 };
  let velocity: Point = { x: 0, y: 0 };
  let pinching: { mid: Point; apart: number } | null = null;

  const fingers = (): { mid: Point; apart: number } => {
    const [a, b] = [...points.values()];
    return { mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, apart: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) };
  };

  const begin = (point: Point, at: number): void => {
    from = point;
    last = { ...point, at };
    velocity = { x: 0, y: 0 };
    use = null;
  };

  const finishDrag = (at: number, cancelled: boolean): void => {
    if (use === null) return;
    const rested = at - last.at > REST_MS;
    const ended = use;
    use = null;
    on.dragEnd(ended, last.x - from.x, last.y - from.y, rested ? { x: 0, y: 0 } : velocity, cancelled);
  };

  stage.addEventListener('pointerdown', event => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (points.size === 0) {
      touch = event.pointerType !== 'mouse';
      moved = false;
    }
    if (points.size === 2) return;
    points.set(event.pointerId, { x: event.clientX, y: event.clientY });
    try {
      stage.setPointerCapture(event.pointerId);
    } catch {
      // A pointer that is already gone (or made up by a test) cannot be captured; the drag still works over the stage.
    }
    if (points.size === 2) {
      finishDrag(event.timeStamp, true);
      moved = true;
      pinching = fingers();
      on.pinchStart();
    } else {
      begin({ x: event.clientX, y: event.clientY }, event.timeStamp);
    }
  }, quiet);

  stage.addEventListener('pointermove', event => {
    if (!points.has(event.pointerId)) return;
    points.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pinching) {
      const now = fingers();
      on.pinch(pinching.mid, now.mid, now.apart / pinching.apart);
      return;
    }
    const dx = event.clientX - from.x;
    const dy = event.clientY - from.y;
    if (use === null) {
      if (Math.hypot(dx, dy) < (touch ? TOUCH_SLOP : MOUSE_SLOP)) return;
      moved = true;
      use = on.dragUse(touch, dx, dy);
      on.dragStart(use);
    }
    const elapsed = event.timeStamp - last.at;
    if (elapsed > 0) velocity = { x: (event.clientX - last.x) / elapsed, y: (event.clientY - last.y) / elapsed };
    last = { x: event.clientX, y: event.clientY, at: event.timeStamp };
    on.drag(use, dx, dy, touch);
  }, quiet);

  const lift = (event: PointerEvent): void => {
    if (!points.delete(event.pointerId)) return;
    if (pinching) {
      pinching = null;
      on.pinchEnd();
      // The finger still down goes on from here, as a drag of its own.
      const [rest] = [...points.values()];
      begin(rest, event.timeStamp);
      return;
    }
    finishDrag(event.timeStamp, event.type === 'pointercancel');
  };
  // The drag is ours alone. Left to itself the browser also takes a thrown finger for a fling, and spends the next tap,
  // on whatever is under the closed viewer, on stopping it.
  stage.addEventListener('touchmove', event => {
    if (event.cancelable) event.preventDefault();
  }, active);

  stage.addEventListener('pointerup', lift, quiet);
  stage.addEventListener('pointercancel', lift, quiet);

  stage.addEventListener('click', event => {
    const pressed = !moved;
    moved = false;
    if (pressed) on.press({ x: event.clientX, y: event.clientY }, touch);
  }, quiet);

  stage.addEventListener('wheel', event => {
    // The picture is all there is to scroll: the browser neither zooms the page nor goes back a page from here.
    event.preventDefault();
    // The wheel counts in pixels, lines or pages.
    const unit = [1, LINE_PX, stage.clientHeight][event.deltaMode] ?? 1;
    if (event.ctrlKey || event.metaKey) on.wheelZoom({ x: event.clientX, y: event.clientY }, event.deltaY * unit);
    else on.wheelPan(event.deltaX * unit, event.deltaY * unit);
  }, active);

  const onGesture = (event: Event): void => {
    event.preventDefault();
    // On a phone the fingers are already read as pointers.
    if (points.size > 0) return;
    const { scale, clientX, clientY } = event as GestureEvent;
    if (event.type === 'gesturestart') on.pinchStart();
    else if (event.type === 'gestureend') on.pinchEnd();
    else on.pinch({ x: clientX, y: clientY }, { x: clientX, y: clientY }, scale);
  };
  for (const type of ['gesturestart', 'gesturechange', 'gestureend']) stage.addEventListener(type, onGesture, active);

  return () => {
    abort.abort();
  };
}
