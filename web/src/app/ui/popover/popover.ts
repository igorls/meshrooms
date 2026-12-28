import { Directionality } from '@angular/cdk/bidi';
import { CdkConnectedOverlay, type ConnectedPosition } from '@angular/cdk/overlay';
import { DestroyRef, Directive, SimpleChange, effect, inject, input, output, untracked } from '@angular/core';
import { Frames } from '../../platform/frames';
import { LayoutState } from '../../platform/layout-state';

/**
 * Where the panel opens when there is room: its side of the trigger, then the edge the two share. `below` and `above`
 * hang it under or over the trigger (start and end are the inline edges); `end` and `start` set it beside the trigger
 * (top and bottom are the block edges), as from a vertical toolbar.
 */
export type PopoverPlacement =
  | 'below-start'
  | 'below-end'
  | 'above-start'
  | 'above-end'
  | 'end-top'
  | 'end-bottom'
  | 'start-top'
  | 'start-bottom';

type Side = 'below' | 'above' | 'end' | 'start';

/** Why a panel asked to close: a click elsewhere, Escape, or the overlay going away on its own. */
export type PopoverDismissal = 'outside' | 'escape' | 'detach';

/** The space between a trigger and its panel, and between a panel and the edge of the window. */
const GAP = 6;
const VIEWPORT_MARGIN = 8;
/**
 * A side with at least this much room may take a panel taller than the room it has: the panel is cut to the room and
 * scrolls inside, instead of being pushed over its own trigger. Below this the other side is tried.
 */
const MIN_ROOM = 120;
/** For this long after a panel opens, a click elsewhere is the end of the press that opened it. */
const OPENING_CLICK_MS = 350;

const PANE_CLASS = 'mr-popover-pane';
const CLOSING_CLASS = 'mr-popover-pane--closing';
/** On a phone the panel is a sheet: it rises from the bottom edge over a dimmed page instead of hanging from its trigger. */
const SHEET_CLASS = 'mr-popover-pane--sheet';
const LEAVE_ANIMATIONS = new Set(['mr-popover-out', 'mr-popover-sheet-out', 'mr-popover-scrim-out']);
/** A sheet let go past this share of its height, or flicked down faster than this, closes (as a dialog's sheet does). */
const DISMISS_DISTANCE = 0.3;
const DISMISS_VELOCITY = 0.5;
const FLICK_MIN_PX = 16;
/** A finger that rested this long before letting go was holding the sheet, not flicking it. */
const FLICK_REST_MS = 80;

interface SheetDrag {
  pointer: number;
  startY: number;
  height: number;
  lastY: number;
  lastTime: number;
  velocity: number;
}

/** The class the overlay puts on the pane for the side the panel took, so it can come in from its trigger. */
function sideClass(side: Side): string {
  return `${PANE_CLASS}--${side}`;
}

function position(side: Side, edge: 'start' | 'end' | 'top' | 'bottom', rtl: boolean): ConnectedPosition {
  const panelClass = sideClass(side);
  switch (side) {
    case 'below':
    case 'above': {
      const x = edge === 'end' ? 'end' : 'start';
      return side === 'below'
        ? { originX: x, originY: 'bottom', overlayX: x, overlayY: 'top', offsetY: GAP, panelClass }
        : { originX: x, originY: 'top', overlayX: x, overlayY: 'bottom', offsetY: -GAP, panelClass };
    }
    case 'end':
    case 'start': {
      const y = edge === 'bottom' ? 'bottom' : 'top';
      // The overlay reads start and end by the page's direction, but moves the offset in screen pixels.
      const away = (side === 'end') !== rtl ? GAP : -GAP;
      return side === 'end'
        ? { originX: 'end', originY: y, overlayX: 'start', overlayY: y, offsetX: away, panelClass }
        : { originX: 'start', originY: y, overlayX: 'end', overlayY: y, offsetX: away, panelClass };
    }
  }
}

/**
 * The asked-for corner first, then the other side, then the other edge, then both. A panel beside its trigger falls
 * back to hanging under it, then over it, when neither side of the trigger has room.
 */
function positionsFor(placement: PopoverPlacement, rtl: boolean): ConnectedPosition[] {
  const [side, edge] = placement.split('-') as [Side, 'start' | 'end' | 'top' | 'bottom'];
  if (side === 'below' || side === 'above') {
    const otherSide = side === 'below' ? 'above' : 'below';
    const otherEdge = edge === 'start' ? 'end' : 'start';
    return [
      position(side, edge, rtl),
      position(otherSide, edge, rtl),
      position(side, otherEdge, rtl),
      position(otherSide, otherEdge, rtl),
    ];
  }
  const otherSide = side === 'end' ? 'start' : 'end';
  const otherEdge = edge === 'top' ? 'bottom' : 'top';
  // Hanging under or over, the panel keeps to the edge of the trigger nearest the side it wanted.
  const inline = side === 'end' ? 'end' : 'start';
  return [
    position(side, edge, rtl),
    position(otherSide, edge, rtl),
    position(side, otherEdge, rtl),
    position(otherSide, otherEdge, rtl),
    position('below', inline, rtl),
    position('above', inline, rtl),
  ];
}

/**
 * Every dropdown panel in the app: a menu, a select's list, a picker, a small settings panel.
 *
 * It places the panel beside its trigger, turns it to the other side when there is no room, keeps it inside the
 * window, and holds it on the page while it closes so the way out can be seen. When neither side has room for the
 * whole panel it takes the side with more, is cut to fit there and scrolls inside, and never covers its trigger
 * (unless no side has even `MIN_ROOM`). Once open it keeps its side while its content changes, so a list being
 * filtered does not jump over its trigger; it follows its own size and the window's. The pane carries the side it
 * took (`mr-popover-pane--below`, `--above`, `--end`, `--start`). The panel inside carries `mr-popover-surface`,
 * which draws it and animates it out of the corner it hangs from, coming a little way from its trigger.
 *
 * On a phone-width window the same panel is a bottom sheet: full width, risen from the bottom edge, over a dimmed
 * page that closes it when pressed. Nothing changes for the owner: it still turns `open` on and off.
 */
@Directive({
  selector: 'ng-template[mrPopover]',
  exportAs: 'mrPopover',
  hostDirectives: [
    {
      directive: CdkConnectedOverlay,
      inputs: ['cdkConnectedOverlayOrigin: origin', 'cdkConnectedOverlayMinWidth: minWidth'],
    },
  ],
})
export class Popover {
  private readonly overlay = inject(CdkConnectedOverlay);
  private readonly layout = inject(LayoutState);
  private readonly dir = inject(Directionality, { optional: true });
  private readonly frames = inject(Frames);

  readonly open = input<boolean>(false);
  readonly placement = input<PopoverPlacement>('below-start');
  /** `inline` keeps the panel beside its trigger in the document; `global` lifts it out of a clipped or recoloured parent. */
  readonly layer = input<'inline' | 'global'>('inline');
  /**
   * On a phone-width window the panel is a bottom sheet over a dimmed page. A panel whose point is the page behind it
   * (Find, whose matches are in the conversation) turns this off and stays a dropdown, kept inside the window.
   */
  readonly sheet = input<boolean>(true);

  /** The panel has just been put on the page. */
  readonly attached = output();
  /** The panel should close. The owner decides, by turning `open` off. */
  readonly dismissed = output<PopoverDismissal>();

  private placed: string | null = null;
  private run = 0;
  private leaving = false;
  private attachedAt = 0;
  private readonly scrimPanes = new WeakSet<HTMLElement>();
  private drag: SheetDrag | null = null;
  private resizes: ResizeObserver | null = null;
  private cancelResizeFrame: (() => void) | null = null;

  constructor() {
    const overlay = this.overlay;
    overlay.hasBackdrop = false;
    overlay.panelClass = PANE_CLASS;
    // Cut to the room on the side it takes rather than pushed over its trigger; pushed only when no side has MIN_ROOM.
    overlay.flexibleDimensions = true;
    overlay.minHeight = MIN_ROOM;
    overlay.growAfterOpen = true;
    overlay.lockPosition = true;
    overlay.push = true;
    overlay.viewportMargin = VIEWPORT_MARGIN;
    overlay.transformOriginSelector = '.mr-popover-surface';
    // Escape is answered here, so the panel leaves through its closing state.
    overlay.disableClose = true;

    overlay.overlayOutsideClick.subscribe(() => {
      // A panel opened by a held press is on the page before the finger lifts; the click that lifting sends to what
      // was under it is not a press outside. A sheet's own dimmed page takes its outside presses (asSheet).
      if (performance.now() - this.attachedAt < OPENING_CLICK_MS || this.pane()?.classList.contains(SHEET_CLASS)) return;
      this.dismissed.emit('outside');
    });
    overlay.overlayKeydown.subscribe(event => {
      if (event.key === 'Escape' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        event.preventDefault();
        this.dismissed.emit('escape');
      }
    });
    overlay.detach.subscribe(() => {
      this.unwatchSize();
      // An empty pane lets the overlay take its host away (addGrab).
      const ref = overlay.overlayRef as CdkConnectedOverlay['overlayRef'] | undefined;
      ref?.overlayElement.querySelector(':scope > .mr-popover-grab')?.remove();
      if (!this.leaving && untracked(this.open)) {
        this.dismissed.emit('detach');
      }
    });

    effect(() => {
      const open = this.open();
      untracked(() => {
        if (open) {
          this.show();
        } else {
          this.hide();
        }
      });
    });

    inject(DestroyRef).onDestroy(() => {
      this.run++;
      this.unwatchSize();
    });
  }

  private pane(): HTMLElement | null {
    // Typed as always present, yet it is only created on the first attach.
    const ref = this.overlay.overlayRef as CdkConnectedOverlay['overlayRef'] | undefined;
    return ref?.hasAttached() ? ref.overlayElement : null;
  }

  private show(): void {
    this.run++;
    const pane = this.pane();
    if (pane) {
      // Asked to open again while it was closing.
      pane.classList.remove(CLOSING_CLASS);
      pane.style.pointerEvents = '';
      this.clearDrag(pane);
      return;
    }
    const placement = this.placement();
    const rtl = this.dir?.value === 'rtl';
    const key = `${placement}:${rtl ? 'rtl' : 'ltr'}`;
    if (key !== this.placed) {
      const previous = this.overlay.positions;
      this.overlay.positions = positionsFor(placement, rtl);
      this.overlay.usePopover = this.layer() === 'inline' ? 'inline' : null;
      if (this.placed !== null) {
        this.overlay.ngOnChanges({ positions: new SimpleChange(previous, this.overlay.positions, false) });
      }
      this.placed = key;
    }
    this.overlay.attachOverlay();
    this.attachedAt = performance.now();
    this.asSheet(this.layout.viewportCompact() && this.sheet());
    this.watchSize();
    this.attached.emit();
  }

  /**
   * A panel whose content grows or shrinks while it is open (rows arriving, a list being filtered) is placed again,
   * once a frame at most, on the side it took: a panel over its trigger stays on its trigger as it grows.
   */
  private watchSize(): void {
    const pane = this.pane();
    if (!pane || typeof ResizeObserver === 'undefined') return;
    this.unwatchSize();
    let first = true;
    this.resizes = new ResizeObserver(() => {
      // The first report is the size it opened at, already placed.
      if (first) {
        first = false;
        return;
      }
      if (this.cancelResizeFrame || pane.classList.contains(CLOSING_CLASS) || pane.classList.contains(SHEET_CLASS)) {
        return;
      }
      this.cancelResizeFrame = this.frames.next(() => {
        this.cancelResizeFrame = null;
        const ref = this.overlay.overlayRef as CdkConnectedOverlay['overlayRef'] | undefined;
        if (ref?.hasAttached()) ref.updatePosition();
      });
    });
    for (const child of Array.from(pane.children)) {
      if (!child.classList.contains('mr-popover-grab')) this.resizes.observe(child);
    }
  }

  private unwatchSize(): void {
    this.resizes?.disconnect();
    this.resizes = null;
    this.cancelResizeFrame?.();
    this.cancelResizeFrame = null;
  }

  /** Marks the pane as a sheet or a dropdown for this opening; a press on the sheet's dimmed page closes it. */
  private asSheet(sheet: boolean): void {
    const pane = this.pane();
    if (!pane) return;
    pane.classList.toggle(SHEET_CLASS, sheet);
    if (!sheet) return;
    this.addGrab(pane);
    if (this.scrimPanes.has(pane)) return;
    this.scrimPanes.add(pane);
    pane.addEventListener('click', event => {
      // The dimmed page is drawn by the pane itself, so only a press that lands on the pane is a press outside.
      if (event.target === pane && pane.classList.contains(SHEET_CLASS)) {
        this.dismissed.emit('outside');
      }
    });
  }

  /**
   * The handle: a strip over the top of the sheet that a finger drags down to close it. It is put in for each opening
   * and taken out before the pane is let go, because the overlay only takes its host off the page once the pane is
   * empty: a handle left behind would keep a closed sheet's dimmed page over everything.
   */
  private addGrab(pane: HTMLElement): void {
    if (pane.querySelector(':scope > .mr-popover-grab')) return;
    const grab = pane.ownerDocument.createElement('div');
    grab.className = 'mr-popover-grab';
    grab.setAttribute('aria-hidden', 'true');
    pane.prepend(grab);
    grab.addEventListener('pointerdown', event => {
      this.grabStart(event, pane, grab);
    });
    grab.addEventListener('pointermove', event => {
      this.grabMove(event, pane);
    });
    grab.addEventListener('pointerup', event => {
      this.grabEnd(event, pane);
    });
    grab.addEventListener('pointercancel', event => {
      this.grabEnd(event, pane);
    });
  }

  private grabStart(event: PointerEvent, pane: HTMLElement, grab: HTMLElement): void {
    if (!pane.classList.contains(SHEET_CLASS) || pane.classList.contains(CLOSING_CLASS)) return;
    if (!event.isPrimary || event.button !== 0) return;
    // The handle never takes focus: a field being typed in keeps it, and the keyboard stays where it is.
    event.preventDefault();
    try {
      grab.setPointerCapture(event.pointerId);
    } catch {
      // A pointer already gone (or a synthetic one): the drag still follows the events that reach the handle.
    }
    const surface = pane.querySelector<HTMLElement>('.mr-popover-surface');
    this.drag = {
      pointer: event.pointerId,
      startY: event.clientY,
      height: Math.max(1, surface?.offsetHeight ?? pane.offsetHeight),
      lastY: event.clientY,
      lastTime: event.timeStamp,
      velocity: 0,
    };
    pane.removeAttribute('data-settling');
    pane.setAttribute('data-dragging', '');
  }

  private grabMove(event: PointerEvent, pane: HTMLElement): void {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.pointer) return;
    const elapsed = event.timeStamp - drag.lastTime;
    if (elapsed > 0) drag.velocity = (event.clientY - drag.lastY) / elapsed;
    drag.lastY = event.clientY;
    drag.lastTime = event.timeStamp;
    const offset = Math.max(0, event.clientY - drag.startY);
    pane.style.setProperty('--sheet-drag', `${String(Math.round(offset))}px`);
    pane.style.setProperty('--sheet-progress', String(Math.min(1, offset / drag.height)));
  }

  private grabEnd(event: PointerEvent, pane: HTMLElement): void {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.pointer) return;
    this.drag = null;
    const offset = Math.max(0, event.clientY - drag.startY);
    const far = offset > drag.height * DISMISS_DISTANCE;
    const moving = event.timeStamp - drag.lastTime < FLICK_REST_MS;
    const flicked = moving && offset > FLICK_MIN_PX && drag.velocity > DISMISS_VELOCITY;
    if (event.type === 'pointerup' && (far || flicked)) {
      // Still dragged: the way out starts from where the finger left the sheet (hide clears it).
      this.dismissed.emit('outside');
      return;
    }
    // Short of closing: the sheet settles back into place, and lets go of the drag once it is there.
    const surface = pane.querySelector<HTMLElement>('.mr-popover-surface');
    if (offset < 1 || !surface) {
      this.clearDrag(pane);
      return;
    }
    const settled = (event: TransitionEvent): void => {
      // A row's own colour change ending inside the sheet is not the sheet arriving.
      if (event.target !== surface || event.propertyName !== 'translate') return;
      surface.removeEventListener('transitionend', settled);
      surface.removeEventListener('transitioncancel', settled);
      if (pane.hasAttribute('data-settling')) this.clearDrag(pane);
    };
    surface.addEventListener('transitionend', settled);
    surface.addEventListener('transitioncancel', settled);
    pane.setAttribute('data-settling', '');
    pane.style.setProperty('--sheet-drag', '0px');
    pane.style.setProperty('--sheet-progress', '0');
  }

  private clearDrag(pane: HTMLElement): void {
    this.drag = null;
    pane.removeAttribute('data-dragging');
    pane.removeAttribute('data-settling');
    pane.style.removeProperty('--sheet-drag');
    pane.style.removeProperty('--sheet-progress');
  }

  private hide(): void {
    const pane = this.pane();
    if (!pane) return;
    const run = ++this.run;
    pane.classList.add(CLOSING_CLASS);
    pane.style.pointerEvents = 'none';

    const animations =
      typeof pane.getAnimations === 'function'
        ? pane
            .getAnimations({ subtree: true })
            .filter(a => LEAVE_ANIMATIONS.has((a as Partial<CSSAnimation>).animationName ?? ''))
        : [];
    const finish = (): void => {
      if (run !== this.run) return;
      pane.querySelector(':scope > .mr-popover-grab')?.remove();
      this.leaving = true;
      this.overlay.detachOverlay();
      this.leaving = false;
      pane.classList.remove(CLOSING_CLASS);
      this.clearDrag(pane);
    };
    if (animations.length === 0) {
      finish();
    } else {
      void Promise.allSettled(animations.map(a => a.finished)).then(finish);
    }
  }
}
