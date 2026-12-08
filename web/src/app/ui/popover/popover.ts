import { CdkConnectedOverlay, type ConnectedPosition } from '@angular/cdk/overlay';
import { DestroyRef, Directive, SimpleChange, effect, inject, input, output, untracked } from '@angular/core';
import { LayoutState } from '../../platform/layout-state';

/** Where the panel opens when there is room: its side of the trigger, then the edge the two share. */
export type PopoverPlacement = 'below-start' | 'below-end' | 'above-start' | 'above-end';

/** Why a panel asked to close: a click elsewhere, Escape, or the overlay going away on its own. */
export type PopoverDismissal = 'outside' | 'escape' | 'detach';

/** The space between a trigger and its panel, and between a panel and the edge of the window. */
const GAP = 6;
const VIEWPORT_MARGIN = 8;
/** For this long after a panel opens, a click elsewhere is the end of the press that opened it. */
const OPENING_CLICK_MS = 350;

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

function position(side: 'below' | 'above', edge: 'start' | 'end'): ConnectedPosition {
  return side === 'below'
    ? { originX: edge, originY: 'bottom', overlayX: edge, overlayY: 'top', offsetY: GAP }
    : { originX: edge, originY: 'top', overlayX: edge, overlayY: 'bottom', offsetY: -GAP };
}

/** The asked-for corner first, then the other side, then the other edge, then both. */
function positionsFor(placement: PopoverPlacement): ConnectedPosition[] {
  const [side, edge] = placement.split('-') as ['below' | 'above', 'start' | 'end'];
  const otherSide = side === 'below' ? 'above' : 'below';
  const otherEdge = edge === 'start' ? 'end' : 'start';
  return [
    position(side, edge),
    position(otherSide, edge),
    position(side, otherEdge),
    position(otherSide, otherEdge),
  ];
}

/**
 * Every dropdown panel in the app: a menu, a select's list, a picker, a small settings panel.
 *
 * It places the panel beside its trigger, turns it to the other side when there is no room, keeps it inside the
 * window, and holds it on the page while it closes so the way out can be seen. The panel inside carries
 * `mr-popover-surface`, which draws it and animates it from the corner it hangs from.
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

  readonly open = input<boolean>(false);
  readonly placement = input<PopoverPlacement>('below-start');
  /** `inline` keeps the panel beside its trigger in the document; `global` lifts it out of a clipped or recoloured parent. */
  readonly layer = input<'inline' | 'global'>('inline');

  /** The panel has just been put on the page. */
  readonly attached = output();
  /** The panel should close. The owner decides, by turning `open` off. */
  readonly dismissed = output<PopoverDismissal>();

  private placed: PopoverPlacement | null = null;
  private run = 0;
  private leaving = false;
  private attachedAt = 0;
  private readonly scrimPanes = new WeakSet<HTMLElement>();
  private drag: SheetDrag | null = null;

  constructor() {
    const overlay = this.overlay;
    overlay.hasBackdrop = false;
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
    if (placement !== this.placed) {
      const previous = this.overlay.positions;
      this.overlay.positions = positionsFor(placement);
      this.overlay.usePopover = this.layer() === 'inline' ? 'inline' : null;
      if (this.placed !== null) {
        this.overlay.ngOnChanges({ positions: new SimpleChange(previous, this.overlay.positions, false) });
      }
      this.placed = placement;
    }
    this.overlay.attachOverlay();
    this.attachedAt = performance.now();
    this.asSheet(this.layout.viewportCompact());
    this.attached.emit();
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
