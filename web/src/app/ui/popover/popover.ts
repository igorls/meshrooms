import { CdkConnectedOverlay, type ConnectedPosition } from '@angular/cdk/overlay';
import { DestroyRef, Directive, SimpleChange, effect, inject, input, output, untracked } from '@angular/core';

/** Where the panel opens when there is room: its side of the trigger, then the edge the two share. */
export type PopoverPlacement = 'below-start' | 'below-end' | 'above-start' | 'above-end';

/** Why a panel asked to close: a click elsewhere, Escape, or the overlay going away on its own. */
export type PopoverDismissal = 'outside' | 'escape' | 'detach';

/** The space between a trigger and its panel, and between a panel and the edge of the window. */
const GAP = 6;
const VIEWPORT_MARGIN = 8;

const CLOSING_CLASS = 'mr-popover-pane--closing';
const LEAVE_ANIMATION = 'mr-popover-out';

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

  constructor() {
    const overlay = this.overlay;
    overlay.hasBackdrop = false;
    overlay.push = true;
    overlay.viewportMargin = VIEWPORT_MARGIN;
    overlay.transformOriginSelector = '.mr-popover-surface';
    // Escape is answered here, so the panel leaves through its closing state.
    overlay.disableClose = true;

    overlay.overlayOutsideClick.subscribe(() => {
      this.dismissed.emit('outside');
    });
    overlay.overlayKeydown.subscribe(event => {
      if (event.key === 'Escape' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        event.preventDefault();
        this.dismissed.emit('escape');
      }
    });
    overlay.detach.subscribe(() => {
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
    this.attached.emit();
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
            .filter(a => (a as Partial<CSSAnimation>).animationName === LEAVE_ANIMATION)
        : [];
    const finish = (): void => {
      if (run !== this.run) return;
      this.leaving = true;
      this.overlay.detachOverlay();
      this.leaving = false;
      pane.classList.remove(CLOSING_CLASS);
    };
    if (animations.length === 0) {
      finish();
    } else {
      void Promise.allSettled(animations.map(a => a.finished)).then(finish);
    }
  }
}
