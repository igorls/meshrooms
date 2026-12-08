import { AriaDescriber } from '@angular/cdk/a11y';
import { Directionality } from '@angular/cdk/bidi';
import {
  type ConnectedPosition,
  OverlayConfig,
  type OverlayRef,
  createFlexibleConnectedPositionStrategy,
  createOverlayRef,
} from '@angular/cdk/overlay';
import { ComponentPortal } from '@angular/cdk/portal';
import { DOCUMENT } from '@angular/common';
import {
  type ComponentRef,
  DestroyRef,
  Directive,
  ElementRef,
  Injector,
  Service,
  booleanAttribute,
  effect,
  inject,
  input,
  untracked,
} from '@angular/core';
import { Delays } from '../../platform/delays';
import { TooltipBubble, type TooltipSide } from './tooltip-bubble';

/** The side of the trigger a tooltip opens on when there is room. */
export type TooltipPlacement = TooltipSide;

/**
 * What the tooltip is to assistive technology: a `describe`d extra (the default), the trigger's `label` (an
 * icon-only control with no name of its own), or `none` when the trigger already says the same thing another way.
 */
export type TooltipAria = 'describe' | 'label' | 'none';

/** How long the pointer rests on a trigger before its tooltip opens. Keyboard focus opens it at once. */
export const TOOLTIP_OPEN_DELAY_MS = 200;
/** After one tooltip closes, the next opens without the wait for this long: reading along a toolbar is quick. */
export const TOOLTIP_WARM_MS = 300;

/** The space between a trigger and its tooltip, and between a tooltip and the edge of the window. */
const GAP = 6;
const VIEWPORT_MARGIN = 8;

const LEAVE_ANIMATION = 'mr-tooltip-out';

/** Where a tooltip above or below its trigger lines up: centred on it, or flush with one of its edges. */
type Align = 'center' | 'start' | 'end';

function position(side: TooltipSide, rtl: boolean, align: Align = 'center'): ConnectedPosition {
  // Offsets are physical, so the gap on the inline sides follows the reading direction.
  const inline = rtl ? -GAP : GAP;
  switch (side) {
    case 'top':
      return {
        originX: align,
        originY: 'top',
        overlayX: align,
        overlayY: 'bottom',
        offsetY: -GAP,
      };
    case 'bottom':
      return {
        originX: align,
        originY: 'bottom',
        overlayX: align,
        overlayY: 'top',
        offsetY: GAP,
      };
    case 'start':
      return {
        originX: 'start',
        originY: 'center',
        overlayX: 'end',
        overlayY: 'center',
        offsetX: -inline,
      };
    case 'end':
      return {
        originX: 'end',
        originY: 'center',
        overlayX: 'start',
        overlayY: 'center',
        offsetX: inline,
      };
  }
}

/**
 * The asked-for side first, then the one across from it, then the two on the other axis. Above or below, a
 * trigger near the window's edge gets the tooltip flush with its own edge before the tooltip turns to the side:
 * turned, it would sit over the neighbouring controls in a toolbar.
 */
const FALLBACKS: Readonly<Record<TooltipSide, readonly (readonly [TooltipSide, Align])[]>> = {
  top: [
    ['top', 'center'],
    ['bottom', 'center'],
    ['top', 'end'],
    ['top', 'start'],
    ['bottom', 'end'],
    ['bottom', 'start'],
    ['end', 'center'],
    ['start', 'center'],
  ],
  bottom: [
    ['bottom', 'center'],
    ['top', 'center'],
    ['bottom', 'end'],
    ['bottom', 'start'],
    ['top', 'end'],
    ['top', 'start'],
    ['end', 'center'],
    ['start', 'center'],
  ],
  start: [
    ['start', 'center'],
    ['end', 'center'],
    ['top', 'center'],
    ['bottom', 'center'],
    ['top', 'end'],
    ['top', 'start'],
    ['bottom', 'end'],
    ['bottom', 'start'],
  ],
  end: [
    ['end', 'center'],
    ['start', 'center'],
    ['top', 'center'],
    ['bottom', 'center'],
    ['top', 'end'],
    ['top', 'start'],
    ['bottom', 'end'],
    ['bottom', 'start'],
  ],
};

function sideOf(pair: Pick<ConnectedPosition, 'overlayX' | 'overlayY'>): TooltipSide {
  if (pair.overlayY === 'bottom') return 'top';
  if (pair.overlayY === 'top') return 'bottom';
  return pair.overlayX === 'end' ? 'start' : 'end';
}

/** One tooltip at a time, and the memory of when the last one closed. */
@Service()
export class TooltipCoordinator {
  private current: Tooltip | null = null;
  private closedAt = Number.NEGATIVE_INFINITY;

  /** Whether a tooltip is open or closed a moment ago: the next one skips the wait and the entrance. */
  warm(): boolean {
    return this.current !== null || Date.now() - this.closedAt <= TOOLTIP_WARM_MS;
  }

  opened(tooltip: Tooltip): void {
    if (this.current && this.current !== tooltip) this.current.close(true);
    this.current = tooltip;
  }

  closed(tooltip: Tooltip, keepWarm = true): void {
    if (this.current !== tooltip) return;
    this.current = null;
    this.closedAt = keepWarm ? Date.now() : Number.NEGATIVE_INFINITY;
  }
}

/**
 * The app's tooltip: a short plain-text hint beside the element it explains.
 *
 * It opens after the pointer rests on its trigger, or at once when the keyboard focuses it, and closes when the
 * pointer or focus leaves, on Escape, on a press and when the page scrolls. The pointer passes through it: it is
 * never hovered or selected, so it cannot hold itself open. It opens on the asked-for side, turns to another when
 * there is no room, and stays inside the window. It never opens for touch, so nothing a person needs may live only
 * in a tooltip, and it never holds controls: that is a popover.
 */
@Directive({
  selector: '[mrTooltip]',
  exportAs: 'mrTooltip',
})
export class Tooltip {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly injector = inject(Injector);
  private readonly document = inject(DOCUMENT);
  private readonly directionality = inject(Directionality);
  private readonly describer = inject(AriaDescriber);
  private readonly coordinator = inject(TooltipCoordinator);
  private readonly delays = inject(Delays);

  /** The hint. Line breaks are kept; nothing, or only spaces, means no tooltip. */
  readonly text = input<string | null | undefined>('', { alias: 'mrTooltip' });
  readonly placement = input<TooltipPlacement>('top', { alias: 'mrTooltipPlacement' });
  /** A keyboard shortcut shown after the text, as the person would read it (Ctrl+K). */
  readonly keys = input<string | null | undefined>(null, { alias: 'mrTooltipKeys' });
  readonly aria = input<TooltipAria>('describe', { alias: 'mrTooltipAria' });
  readonly disabled = input(false, { alias: 'mrTooltipDisabled', transform: booleanAttribute });

  private overlayRef: OverlayRef | null = null;
  private bubble: ComponentRef<TooltipBubble> | null = null;
  private cancelOpenTimer: (() => void) | undefined;
  private run = 0;

  private hovering = false;
  private focused = false;
  /** A press closes the tooltip until the pointer or focus has left and come back. */
  private pressed = false;

  private described: { text: string; mode: TooltipAria } | null = null;

  private readonly onDocumentKeydown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
      return;
    // This Escape belongs to the tooltip: a dialog or panel behind it stays open.
    event.preventDefault();
    event.stopPropagation();
    this.pressed = true;
    this.close();
  };

  private readonly onScroll = (event: Event): void => {
    // Only when the trigger itself moved: a transcript scrolling elsewhere leaves the tooltip alone.
    const target = event.target;
    if (target instanceof Node && target.contains(this.host)) this.close(true, false);
  };

  constructor() {
    const hostAbort = new AbortController();
    const opts = { signal: hostAbort.signal, passive: true } as const;
    this.host.addEventListener('pointerenter', e => { this.onPointerEnter(e); }, opts);
    this.host.addEventListener('pointerleave', () => { this.onPointerLeave(); }, opts);
    this.host.addEventListener('pointerdown', () => { this.onPress(); }, opts);
    this.host.addEventListener('click', () => { this.onPress(); }, opts);
    this.host.addEventListener('focusin', e => { this.onFocusIn(e); }, opts);
    this.host.addEventListener('focusout', () => { this.onFocusOut(); }, opts);
    effect(() => {
      const text = this.message();
      const keys = this.keys() ?? '';
      const disabled = this.disabled();
      untracked(() => {
        if (!text || disabled) {
          this.cancelOpen();
          this.close(true);
          return;
        }
        if (this.bubble) {
          this.bubble.instance.text.set(text);
          this.bubble.instance.keys.set(keys);
          this.overlayRef?.updatePosition();
        }
      });
    });

    effect(() => {
      const text = this.message();
      const mode = this.aria();
      untracked(() => {
        this.name(text, mode);
      });
    });

    inject(DestroyRef).onDestroy(() => {
      hostAbort.abort();
      this.run++;
      this.cancelOpen();
      this.unlisten();
      this.coordinator.closed(this, false);
      const overlayRef = this.overlayRef;
      this.overlayRef = null;
      this.bubble = null;
      overlayRef?.dispose();
      this.name('', 'none');
    });
  }

  /** Whether the tooltip is on the page (it may be on its way out). */
  isOpen(): boolean {
    return this.bubble !== null;
  }

  /** Open now, without the wait. */
  open(): void {
    this.cancelOpen();
    const text = this.message();
    if (!text || this.disabled()) return;

    if (this.bubble) {
      // Asked to open again while it was closing.
      this.run++;
      this.bubble.instance.leaving.set(false);
      this.coordinator.opened(this);
      this.listen();
      return;
    }

    const warm = this.coordinator.warm();
    this.coordinator.opened(this);

    const rtl = this.directionality.value === 'rtl';
    const strategy = createFlexibleConnectedPositionStrategy(this.injector, this.host)
      .withPositions(FALLBACKS[this.placement()].map(([side, align]) => position(side, rtl, align)))
      .withViewportMargin(VIEWPORT_MARGIN)
      .withFlexibleDimensions(false)
      .withPush(true)
      // The browser's top layer, so a tooltip inside a dialog is drawn above it.
      .withPopoverLocation('global');
    const config = new OverlayConfig();
    config.positionStrategy = strategy;
    config.direction = this.directionality;
    config.panelClass = 'mr-tooltip-pane';
    config.usePopover = true;
    config.disposeOnNavigation = true;
    const overlayRef = createOverlayRef(this.injector, config);
    const bubble = overlayRef.attach(new ComponentPortal(TooltipBubble, null, this.injector));
    bubble.instance.text.set(text);
    bubble.instance.keys.set(this.keys() ?? '');
    bubble.instance.side.set(this.placement());
    bubble.instance.warm.set(warm);
    strategy.positionChanges.subscribe((change) => {
      bubble.instance.side.set(sideOf(change.connectionPair));
    });
    overlayRef.detachments().subscribe(() => {
      // Taken away from outside (a navigation): forget it.
      if (this.overlayRef === overlayRef) this.discard();
    });
    bubble.changeDetectorRef.detectChanges();
    overlayRef.updatePosition();

    this.overlayRef = overlayRef;
    this.bubble = bubble;
    this.listen();
  }

  /** Close; `instant` skips the fade (scrolling, or another tooltip taking over). */
  close(instant = false, keepWarm = true): void {
    this.cancelOpen();
    this.unlisten();
    this.coordinator.closed(this, keepWarm);
    const bubble = this.bubble;
    if (!bubble) return;

    const run = ++this.run;
    const finish = (): void => {
      if (run === this.run) this.discard();
    };
    if (instant) {
      finish();
      return;
    }
    bubble.instance.leaving.set(true);
    bubble.changeDetectorRef.detectChanges();
    const element = bubble.location.nativeElement as HTMLElement;
    const animations =
      typeof element.getAnimations === 'function'
        ? element
            .getAnimations({ subtree: true })
            .filter((a) => (a as Partial<CSSAnimation>).animationName === LEAVE_ANIMATION)
        : [];
    if (animations.length === 0) finish();
    else void Promise.allSettled(animations.map((a) => a.finished)).then(finish);
  }

  protected onPointerEnter(event: PointerEvent): void {
    // A finger has no hover: a touch tooltip would open on the press and cover what was pressed.
    if (event.pointerType === 'touch') return;
    this.hovering = true;
    if (this.pressed || this.cancelOpenTimer) return;
    // Already on the page (perhaps on its way out), or another tooltip was just read: no wait.
    if (this.bubble || this.coordinator.warm()) {
      this.open();
      return;
    }
    this.cancelOpenTimer = this.delays.after(TOOLTIP_OPEN_DELAY_MS, () => {
      this.cancelOpenTimer = undefined;
      this.open();
    });
  }

  protected onPointerLeave(): void {
    this.hovering = false;
    if (!this.focused) this.pressed = false;
    this.cancelOpen();
    this.settle();
  }

  protected onFocusIn(event: FocusEvent): void {
    // Only focus the keyboard brought: a click focuses too, and that is a press, not a question.
    const target = event.target instanceof Element ? event.target : this.host;
    if (!this.focusIsVisible(target)) return;
    this.focused = true;
    if (!this.pressed) this.open();
  }

  protected onFocusOut(): void {
    this.focused = false;
    if (!this.hovering) this.pressed = false;
    this.settle();
  }

  protected onPress(): void {
    this.pressed = true;
    this.close();
  }

  /** Close unless the pointer or keyboard focus is still on the trigger. */
  private settle(): void {
    if (!this.bubble || this.hovering || this.focused) return;
    this.close();
  }

  private message(): string {
    // Read as text, the way a `title` attribute would be: a label object that stands in for missing copy still shows.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-conversion -- at run time a copy proxy can stand in for the string
    return String(this.text() ?? '').trim();
  }

  private focusIsVisible(element: Element): boolean {
    try {
      return element.matches(':focus-visible');
    } catch {
      return true;
    }
  }

  private cancelOpen(): void {
    this.cancelOpenTimer?.();
    this.cancelOpenTimer = undefined;
  }

  private discard(): void {
    const overlayRef = this.overlayRef;
    this.overlayRef = null;
    this.bubble = null;
    this.unlisten();
    this.coordinator.closed(this);
    overlayRef?.dispose();
  }

  private listen(): void {
    this.document.addEventListener('keydown', this.onDocumentKeydown, true);
    this.document.defaultView?.addEventListener('scroll', this.onScroll, {
      capture: true,
      passive: true,
    });
  }

  private unlisten(): void {
    this.document.removeEventListener('keydown', this.onDocumentKeydown, true);
    this.document.defaultView?.removeEventListener('scroll', this.onScroll, { capture: true });
  }

  /** Keeps the trigger's accessible description (or name) in step with the text. */
  private name(text: string, mode: TooltipAria): void {
    const previous = this.described;
    if (previous?.text === text && previous.mode === mode) return;
    if (previous?.mode === 'describe')
      this.describer.removeDescription(this.host, previous.text, 'tooltip');
    if (previous?.mode === 'label' && this.host.getAttribute('aria-label') === previous.text) {
      this.host.removeAttribute('aria-label');
    }
    this.described = null;
    if (!text || mode === 'none') return;
    if (mode === 'describe') {
      this.describer.describe(this.host, text, 'tooltip');
    } else if (
      !this.host.hasAttribute('aria-label') &&
      !this.host.hasAttribute('aria-labelledby')
    ) {
      this.host.setAttribute('aria-label', text);
    } else {
      return;
    }
    this.described = { text, mode };
  }
}
