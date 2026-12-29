import {
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  linkedSignal,
  signal,
  untracked,
  viewChild,
  type Signal,
} from '@angular/core';
import { formatBytes } from '@domain/browser/attachments-view';
import {
  MAX_ZOOM,
  closeUpScale,
  fitScale,
  keepInside,
  nextStop,
  wheelFactor,
  zoomAt,
  type Placement,
  type Point,
  type Size,
} from '@domain/browser/image-zoom';
import { Copy } from '../../platform/i18n/copy';
import { Formatters } from '../../platform/i18n/formatters';
import { LayoutState } from '../../platform/layout-state';
import { scheduleTimeout } from '../../platform/timers';
import { Transitions } from '../../platform/transitions';
import { DIALOG_DATA, DIALOG_REF, type DialogRef } from '../dialog/dialog.model';
import { Icon } from '../icon/icon';
import { Tooltip } from '../tooltip/tooltip';
import { attachImageGestures, type DragUse } from './image-gestures';
import { ViewerPlace, ViewerShift, type ImagePlace } from './image-place';
import { flightTo, type Flight } from './thumb-flight';

export interface ImageViewerItem {
  /** Names the image within its set, across changes to it. */
  readonly key: string;
  readonly url: string;
  readonly name: string;
  readonly size: number;
  readonly width?: number;
  readonly height?: number;
  /** Who shared it, and when. */
  readonly author?: string;
  readonly at?: number;
  /** The message it came with: what Reply and Show in chat go to. */
  readonly messageId?: string;
}

/** Images stepped through sideways: one message's, or the whole room's. */
export interface ImageViewerSet {
  readonly key: string;
  readonly items: readonly ImageViewerItem[];
}

export interface ImageViewerLabels {
  readonly reply: string;
  readonly showInChat: string;
  readonly download: string;
  readonly zoomIn: string;
  readonly zoomOut: string;
  readonly fit: string;
  readonly closeUp: string;
  readonly images: string;
  readonly earlier: string;
  readonly later: string;
  readonly broken: string;
}

export interface ImageViewerData {
  /**
   * The sets as they stand now, stepped between up (earlier) and down (later). An image that leaves can no longer be
   * stepped to, the one shown gives way to its neighbour, and the viewer closes when none is left.
   */
  readonly sets: Signal<readonly ImageViewerSet[]>;
  /** The image to open at. */
  readonly start: { readonly set: string; readonly item: string };
  readonly labels: ImageViewerLabels;
  /** Whether the person can answer messages here. */
  readonly canReply?: Signal<boolean>;
  /** The image's thumbnail on the page, which it grows out of and goes back to. */
  readonly thumb?: (item: ImageViewerItem) => HTMLElement | null;
}

/** What the viewer closed with, when a message was chosen. */
export interface ImageViewerResult {
  readonly action: 'reply' | 'show';
  readonly messageId: string;
}

interface Place {
  readonly set: number;
  readonly item: number;
  readonly setKey: string;
  readonly itemKey: string;
}

interface Slide {
  readonly key: string;
  readonly item: ImageViewerItem;
  /** Which side of the one shown it waits on: -1, 0 or 1. */
  readonly offset: number;
}

const slideKey = (set: string, item: string): string => `${set}/${item}`;

/** Thumbnails shown under the picture at once; the row moves along with the picture. */
const STRIP = 7;
/** The space between two pictures while one is swiped to the other. */
const SLIDE_GAP = 24;
/** A picture let go past this share of the width, or thrown faster than this, gives way to the next. */
const STEP_DISTANCE = 0.22;
const STEP_VELOCITY = 0.35;
/** A picture pulled down this far, or thrown down, closes the viewer. */
const PULL_DISTANCE = 110;
const PULL_VELOCITY = 0.5;
/** How much of the finger's way counts once there is nothing further that way. */
const RESIST = 0.32;
/** How long a thrown picture keeps going, in milliseconds of its last speed. */
const GLIDE_MS = 170;
/** A second tap within this time zooms; until then the first does nothing. */
const DOUBLE_TAP_MS = 260;
const DOUBLE_TAP_PX = 32;
const KEY_PAN_PX = 90;

const REST: Point = { x: 0, y: 0 };

@Component({
  selector: 'mr-image-viewer',
  imports: [Icon, Tooltip, ViewerPlace, ViewerShift],
  templateUrl: './image-viewer.html',
  styleUrl: './image-viewer.css',
  host: {
    // Takes the focus a press on the picture would otherwise drop, so the keys go on working.
    tabindex: '-1',
    '[class.is-bare]': 'bare()',
    '[class.is-closing]': 'closing()',
    '[class.is-gliding]': 'gliding()',
    '(keydown)': 'onKey($event)',
    '(focusin)': 'bare.set(false)',
  },
})
export class ImageViewerDialog {
  private readonly copy = inject(Copy);
  private readonly formatters = inject(Formatters);
  private readonly layout = inject(LayoutState);
  private readonly transitions = inject(Transitions);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly data = inject<ImageViewerData>(DIALOG_DATA);
  private readonly ref = inject<DialogRef<ImageViewerResult>>(DIALOG_REF);

  private readonly common = this.copy.select('common');
  protected readonly labels = this.data.labels;
  protected readonly closeLabel = computed(() => this.common().actions.close);
  protected readonly previousLabel = computed(() => this.common().imageViewer.previous);
  protected readonly nextLabel = computed(() => this.common().imageViewer.next);

  private readonly stageEl = viewChild.required<ElementRef<HTMLElement>>('stageEl');
  private readonly trackEl = viewChild.required<ElementRef<HTMLElement>>('trackEl');
  private readonly barEl = viewChild.required<ElementRef<HTMLElement>>('barEl');
  private readonly footEl = viewChild.required<ElementRef<HTMLElement>>('footEl');
  private readonly closeBtn = viewChild.required<ElementRef<HTMLButtonElement>>('closeBtn');

  // Which image is shown.

  private readonly place = linkedSignal<readonly ImageViewerSet[], Place | null>({
    source: this.data.sets,
    computation: (sets, previous) => this.follow(sets, previous?.value ?? null),
  });
  private readonly set = computed(() => {
    const at = this.place();
    return at ? this.data.sets()[at.set] : null;
  });
  private readonly items = computed(() => this.set()?.items ?? []);
  protected readonly current = computed(() => {
    const at = this.place();
    return at ? this.items()[at.item] : null;
  });
  private readonly currentKey = computed(() => {
    const at = this.place();
    return at ? slideKey(at.setKey, at.itemKey) : '';
  });
  protected readonly many = computed(() => this.items().length > 1);
  protected readonly hasPrevious = computed(() => (this.place()?.item ?? 0) > 0);
  protected readonly hasNext = computed(() => (this.place()?.item ?? 0) < this.items().length - 1);
  protected readonly manySets = computed(() => this.data.sets().length > 1);
  protected readonly hasEarlier = computed(() => (this.place()?.set ?? 0) > 0);
  protected readonly hasLater = computed(() => (this.place()?.set ?? 0) < this.data.sets().length - 1);

  /** The image shown and the ones on either side, which are ready before they are stepped to. */
  protected readonly slides = computed<readonly Slide[]>(() => {
    const at = this.place();
    if (!at) return [];
    const items = this.items();
    return [-1, 0, 1].flatMap(offset => {
      const item = items[at.item + offset] as ImageViewerItem | undefined;
      return item ? [{ key: slideKey(at.setKey, item.key), item, offset }] : [];
    });
  });

  /** The thumbnails around the one shown. */
  protected readonly strip = computed(() => {
    const place = this.place();
    if (!place) return [];
    const items = this.items();
    const first = Math.max(0, Math.min(place.item - Math.floor(STRIP / 2), items.length - STRIP));
    return items.slice(first, first + STRIP).map((item, i) => ({
      item,
      key: slideKey(place.setKey, item.key),
      index: first + i,
      current: first + i === place.item,
    }));
  });

  // What is said about it.

  protected readonly position = computed(() =>
    this.copy.format(this.common().imageViewer.position, {
      n: (this.place()?.item ?? 0) + 1,
      total: this.items().length,
    })
  );
  private readonly shownAt = computed(() => {
    const at = this.current()?.at;
    if (at === undefined) return null;
    const fmt = this.formatters.current();
    const now = new Date();
    const then = new Date(at);
    if (then.toDateString() === now.toDateString()) return fmt.time.format(at);
    if (then.getFullYear() !== now.getFullYear()) return fmt.day.format(at);
    return `${fmt.shortDate.format(at)}, ${fmt.time.format(at)}`;
  });
  protected readonly metaLine = computed(() => {
    const item = this.current();
    if (!item) return '';
    const size = this.natural();
    return [
      item.author,
      this.shownAt(),
      size ? `${String(size.width)}\u00d7${String(size.height)}` : null,
      formatBytes(item.size),
    ]
      .filter(part => !!part)
      .join(' \u00b7 ');
  });
  /** Heard on every change, not on opening: the dialog is already named by its title then. */
  protected readonly announcement = signal('');

  protected readonly canReply = computed(() => !!this.current()?.messageId && (this.data.canReply?.() ?? true));

  // Where it sits.

  /** Sizes as decoded, which win over what the message said (a photo can be stored on its side). */
  private readonly decoded = signal<ReadonlyMap<string, Size>>(new Map());
  private readonly brokenKeys = signal<ReadonlySet<string>>(new Set());
  protected readonly broken = computed(() => this.brokenKeys().has(this.currentKey()));

  private readonly stage = signal<Size>({ width: 0, height: 0 });
  private readonly insets = signal({ top: 0, bottom: 0, side: 0 });
  /** A tap on a touch screen leaves the picture alone on the screen, and another brings the controls back. */
  protected readonly bare = signal(false);
  /** The part of the screen the whole image is fitted into: between the bars, or all of it without them. */
  private readonly area = computed(() => {
    const stage = this.stage();
    const { top, bottom, side } = this.bare() ? { top: 0, bottom: 0, side: 0 } : this.insets();
    const width = Math.max(1, stage.width - 2 * side);
    const height = Math.max(1, stage.height - top - bottom);
    return { width, height, middle: { x: stage.width / 2, y: top + height / 2 } };
  });
  protected readonly ready = computed(() => this.stage().width > 0);

  private readonly natural = computed(() => {
    const item = this.current();
    return item ? this.sizeOf(this.currentKey(), item) : null;
  });
  protected readonly fit = computed(() => {
    const size = this.natural();
    return size ? fitScale(size, this.area()) : 1;
  });
  /** Where a zoomed image is; null while the whole image shows, so that it stays whole as the window changes. */
  private readonly zoom = linkedSignal<string, Placement | null>({ source: this.currentKey, computation: () => null });
  /** How far a finger has pulled the whole image away from its place. */
  private readonly pull = linkedSignal<string, Point | null>({ source: this.currentKey, computation: () => null });
  protected readonly zoomed = computed(() => (this.zoom()?.scale ?? 0) > this.fit() * 1.001);
  protected readonly scale = computed(() => this.zoom()?.scale ?? this.fit());
  protected readonly percent = computed(() => this.formatters.current().percent.format(this.scale()));
  protected readonly atMost = computed(() => this.scale() >= MAX_ZOOM);
  protected readonly toggleLabel = computed(() => (this.zoomed() ? this.labels.fit : this.labels.closeUp));

  /** Moves made by a press, a key or letting go glide into place; the ones under a finger do not. */
  protected readonly gliding = signal(false);
  private readonly trackX = signal(0);
  protected readonly trackGliding = signal(false);
  private finishStep: (() => void) | null = null;
  /** The side the shown image came from, when it was stepped to without a finger. */
  protected readonly arriving = signal<'previous' | 'next' | 'earlier' | 'later' | null>(null);

  protected readonly flying = signal<'in' | 'out' | null>(null);
  private readonly flight = signal<Flight | null>(null);
  protected readonly closing = computed(() => this.ref.closing?.() ?? false);
  /** The thumbnail whose picture is away, hidden until it is back. */
  private lent: HTMLElement | null = null;

  private grabbed: Placement = { scale: 1, x: 0, y: 0 };
  private cancelTap: (() => void) | null = null;
  private lastTap: { point: Point; at: number } | null = null;

  constructor() {
    // Every image left (retracted, or no longer held): nothing is left to show.
    effect(() => {
      if (!this.current()) this.ref.close();
    });

    let first = true;
    effect(() => {
      const item = this.current();
      const position = this.position();
      const many = this.many();
      const opening = first;
      first = false;
      if (item && !opening) {
        this.announcement.set([item.name, item.author, many ? position : null].filter(part => !!part).join(', '));
      }
    });

    effect(() => {
      if (!this.closing()) return;
      untracked(() => {
        this.flyOut();
      });
    });

    // The page shows through as the image is pulled away. The dialog's own ground does it, as it is what fades on close.
    effect(() => {
      const pulled = Math.max(0, this.pull()?.y ?? 0);
      const dialog = this.host.closest<HTMLElement>('dialog');
      if (!dialog || this.closing()) return;
      dialog.toggleAttribute('data-pulled', pulled > 0);
      dialog.style.setProperty('--viewer-ground', String(1 - 0.75 * Math.min(1, pulled / (this.stage().height * 0.5 || 1))));
    });

    afterNextRender(() => {
      this.closeBtn().nativeElement.focus({ preventScroll: true });
      this.measure();
      this.flyIn();
      this.listen();
    });

    this.destroyRef.onDestroy(() => {
      this.cancelTap?.();
      this.returnThumb();
    });
  }

  /** The same image after the sets changed; its neighbour when it is gone, and the next set when its set is. */
  private follow(sets: readonly ImageViewerSet[], was: Place | null): Place | null {
    if (sets.length === 0) return null;
    const { setKey, itemKey } = was ?? { setKey: this.data.start.set, itemKey: this.data.start.item };
    const found = sets.findIndex(set => set.key === setKey);
    const set = found >= 0 ? found : Math.min(was?.set ?? 0, sets.length - 1);
    const items = sets[set].items;
    const same = found >= 0 ? items.findIndex(item => item.key === itemKey) : 0;
    return this.placeAt(sets, set, same >= 0 ? same : Math.min(was?.item ?? 0, items.length - 1));
  }

  private placeAt(sets: readonly ImageViewerSet[], set: number, item: number): Place | null {
    const shown = sets[set].items[item] as ImageViewerItem | undefined;
    return shown ? { set, item, setKey: sets[set].key, itemKey: shown.key } : null;
  }

  private sizeOf(key: string, item: ImageViewerItem): Size | null {
    const decoded = this.decoded().get(key);
    if (decoded) return decoded;
    return item.width && item.height ? { width: item.width, height: item.height } : null;
  }

  // Drawing.

  protected isBroken(key: string): boolean {
    return this.brokenKeys().has(key);
  }

  protected sizeOfSlide(slide: Slide): Size | null {
    return this.sizeOf(slide.key, slide.item);
  }

  private placementOf(slide: Slide): Placement {
    const size = this.sizeOf(slide.key, slide.item);
    const whole = { scale: size ? fitScale(size, this.area()) : 1, ...REST };
    if (slide.offset !== 0) return whole;
    const pull = this.pull();
    if (!pull) return this.zoom() ?? whole;
    const gone = Math.min(1, Math.max(0, pull.y) / (this.stage().height || 1));
    return { scale: whole.scale * (1 - 0.35 * gone), x: pull.x, y: pull.y };
  }

  protected placeOf(slide: Slide): ImagePlace {
    const size = this.sizeOf(slide.key, slide.item);
    const { scale, x, y } = this.placementOf(slide);
    const { middle } = this.area();
    const left = middle.x + x - ((size?.width ?? 0) * scale) / 2;
    const top = middle.y + y - ((size?.height ?? 0) * scale) / 2;
    return {
      size,
      scale,
      transform: `translate(${String(left)}px, ${String(top)}px) scale(${String(scale)})`,
      flight: this.flight(),
    };
  }

  protected readonly trackShift = computed(() => (this.trackX() === 0 ? null : `translateX(${String(this.trackX())}px)`));

  protected slideShift(slide: Slide): string {
    const side = slide.offset * this.forward();
    return `translateX(calc(${String(side)} * (100% + ${String(SLIDE_GAP)}px)))`;
  }

  protected onLoad(slide: Slide, event: Event): void {
    const { naturalWidth: width, naturalHeight: height } = event.target as HTMLImageElement;
    if (width === 0 || height === 0) return;
    const known = this.sizeOf(slide.key, slide.item);
    if (known?.width === width && known.height === height) return;
    this.decoded.update(sizes => new Map(sizes).set(slide.key, { width, height }));
  }

  protected onError(key: string): void {
    this.brokenKeys.update(keys => new Set(keys).add(key));
  }

  // Zooming.

  protected zoomStep(direction: 1 | -1): void {
    this.glideTo(nextStop(this.scale(), direction, this.fit()), REST);
  }

  /** The whole image, or a closer look at this point of it. */
  protected toggleZoom(point?: Point): void {
    const size = this.natural();
    if (!size) return;
    if (this.zoomed()) {
      this.showWhole();
      return;
    }
    // From a button a picture opens up around its middle, but a page is read from its top.
    const page = size.height > size.width * 2;
    this.glideTo(closeUpScale(size, this.area()), point ?? { x: 0, y: page ? (-size.height * this.fit()) / 2 : 0 });
  }

  protected showWhole(): void {
    this.gliding.set(true);
    this.zoom.set(null);
  }

  private glideTo(scale: number, point: Point): void {
    this.gliding.set(true);
    this.zoomTo(scale, point);
  }

  private zoomTo(scale: number, point: Point): void {
    const size = this.natural();
    if (!size || this.broken() || this.flying() === 'out') return;
    const next = zoomAt(this.zoom() ?? { scale: this.fit(), ...REST }, scale, point, size, this.area());
    this.zoom.set(next.scale > this.fit() * 1.001 ? next : null);
  }

  private panBy(dx: number, dy: number): void {
    const at = this.zoom();
    const size = this.natural();
    if (at && size) this.zoom.set(keepInside({ scale: at.scale, x: at.x + dx, y: at.y + dy }, size, this.area()));
  }

  // Changing image.

  protected step(delta: 1 | -1): void {
    this.settleStep();
    const at = this.place();
    if (at) this.show(at.set, at.item + delta, delta > 0 ? 'next' : 'previous');
  }

  protected stepSet(delta: 1 | -1): void {
    this.settleStep();
    const at = this.place();
    if (at) this.show(at.set + delta, 0, delta > 0 ? 'later' : 'earlier');
  }

  protected pick(index: number): void {
    this.settleStep();
    const at = this.place();
    if (at && at.item !== index) this.show(at.set, index, index > at.item ? 'next' : 'previous');
  }

  /** Nothing happens past either end: the first and last images are where the row stops. */
  private show(set: number, item: number, from: 'previous' | 'next' | 'earlier' | 'later' | null): void {
    const sets = this.data.sets();
    if (set < 0 || set >= sets.length || item < 0 || item >= sets[set].items.length) return;
    this.gliding.set(false);
    this.arriving.set(from);
    this.place.set(this.placeAt(sets, set, item));
  }

  /** 1 where the next image is to the right, -1 where the page reads the other way. */
  private forward(): 1 | -1 {
    return getComputedStyle(this.host).direction === 'rtl' ? -1 : 1;
  }

  /** A swipe that is still sliding is finished at once: the next press starts from the image it was going to. */
  private settleStep(): void {
    this.finishStep?.();
  }

  private slideTrack(delta: 1 | -1 | 0): void {
    this.trackGliding.set(true);
    this.trackX.set(-delta * this.forward() * (this.stage().width + SLIDE_GAP));
    let cancel: (() => void) | null = null;
    const finish = (): void => {
      if (this.finishStep !== finish) return;
      this.finishStep = null;
      cancel?.();
      this.trackGliding.set(false);
      this.trackX.set(0);
      const at = this.place();
      if (delta !== 0 && at) this.show(at.set, at.item + delta, null);
    };
    this.finishStep = finish;
    afterNextRender(
      () => {
        if (this.finishStep === finish) cancel = this.transitions.whenSettled([this.trackEl().nativeElement], finish);
      },
      { injector: this.injector }
    );
  }

  // The keyboard.

  protected onKey(event: KeyboardEvent): void {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const act = this.keyAction(event.key);
    if (!act) return;
    event.preventDefault();
    act();
  }

  private keyAction(key: string): (() => void) | null {
    const page = this.area().height * 0.8;
    const pan = (dx: number, dy: number) => (): void => {
      this.gliding.set(true);
      this.panBy(dx, dy);
    };
    switch (key) {
      case '+':
      case '=':
        return () => { this.zoomStep(1); };
      case '-':
      case '_':
        return () => { this.zoomStep(-1); };
      case '0':
        return () => { this.showWhole(); };
    }
    if (this.zoomed()) {
      switch (key) {
        case 'ArrowLeft': return pan(KEY_PAN_PX, 0);
        case 'ArrowRight': return pan(-KEY_PAN_PX, 0);
        case 'ArrowUp': return pan(0, KEY_PAN_PX);
        case 'ArrowDown': return pan(0, -KEY_PAN_PX);
        case 'PageUp': return pan(0, page);
        case 'PageDown': return pan(0, -page);
        default: return null;
      }
    }
    switch (key) {
      case 'ArrowLeft': return () => { this.step(this.forward() > 0 ? -1 : 1); };
      case 'ArrowRight': return () => { this.step(this.forward() > 0 ? 1 : -1); };
      case 'ArrowUp': return () => { this.stepSet(-1); };
      case 'ArrowDown': return () => { this.stepSet(1); };
      default: return null;
    }
  }

  // The pointer.

  private measure(): void {
    const stage = this.stageEl().nativeElement;
    this.stage.set({ width: stage.clientWidth, height: stage.clientHeight });
    const style = getComputedStyle(stage);
    const least = Number.parseFloat(style.paddingBlockStart) || 0;
    this.insets.set({
      top: Math.max(least, this.barEl().nativeElement.offsetHeight),
      bottom: Math.max(least, this.footEl().nativeElement.offsetHeight),
      side: Number.parseFloat(style.paddingInlineStart) || 0,
    });
  }

  private listen(): void {
    const win = this.host.ownerDocument.defaultView as (Window & { ResizeObserver?: typeof ResizeObserver }) | null;
    if (win?.ResizeObserver) {
      const observer = new win.ResizeObserver(() => {
        this.measure();
        // A zoomed image keeps its size in a window that changed, within its new edges.
        this.panBy(0, 0);
      });
      for (const el of [this.stageEl(), this.barEl(), this.footEl()]) observer.observe(el.nativeElement);
      this.destroyRef.onDestroy(() => {
        observer.disconnect();
      });
    }
    this.destroyRef.onDestroy(
      attachImageGestures(this.stageEl().nativeElement, {
        dragUse: (touch, dx, dy) => this.dragUse(touch, dx, dy),
        dragStart: use => {
          this.gliding.set(false);
          this.arriving.set(null);
          if (use === 'pan') this.grab();
        },
        drag: (use, dx, dy, touch) => {
          this.onDrag(use, dx, dy, touch);
        },
        dragEnd: (use, dx, dy, velocity, cancelled) => {
          this.onDragEnd(use, dx, dy, velocity, cancelled);
        },
        pinchStart: () => {
          this.settleStep();
          this.gliding.set(false);
          this.grab();
        },
        pinch: (from, to, ratio) => {
          this.onPinch(this.toArea(from), this.toArea(to), ratio);
        },
        pinchEnd: () => {
          this.onPinchEnd();
        },
        press: (point, touch) => {
          this.onPress(point, touch);
        },
        wheelZoom: (point, delta) => {
          this.gliding.set(false);
          this.zoomTo(this.scale() * wheelFactor(delta), this.toArea(point));
        },
        wheelPan: (dx, dy) => {
          this.gliding.set(false);
          this.panBy(-dx, -dy);
        },
      })
    );
  }

  /** A point of the window, measured from the middle of the free area. */
  private toArea(point: Point): Point {
    const box = this.stageEl().nativeElement.getBoundingClientRect();
    const { middle } = this.area();
    return { x: point.x - box.left - middle.x, y: point.y - box.top - middle.y };
  }

  private grab(): void {
    this.grabbed = this.zoom() ?? { scale: this.fit(), ...REST };
  }

  private dragUse(touch: boolean, dx: number, dy: number): DragUse {
    this.settleStep();
    if (this.closing()) return 'none';
    if (this.zoomed()) return 'pan';
    if (!touch) return 'none';
    if (Math.abs(dx) > Math.abs(dy)) return this.many() ? 'step' : 'none';
    return dy > 0 ? 'pull' : 'none';
  }

  private onDrag(use: DragUse, dx: number, dy: number, touch: boolean): void {
    if (use === 'pan') {
      const size = this.natural();
      if (!size) return;
      const to = { scale: this.grabbed.scale, x: this.grabbed.x + dx, y: this.grabbed.y + dy };
      const inside = keepInside(to, size, this.area());
      const give = touch ? RESIST : 0;
      this.zoom.set({ scale: to.scale, x: inside.x + (to.x - inside.x) * give, y: inside.y + (to.y - inside.y) * give });
    } else if (use === 'step') {
      const open = dx * this.forward() < 0 ? this.hasNext() : this.hasPrevious();
      this.trackX.set(open ? dx : dx * RESIST);
    } else if (use === 'pull') {
      this.pull.set({ x: dy > 0 ? dx : dx * RESIST, y: dy > 0 ? dy : dy * RESIST });
    }
  }

  private onDragEnd(use: DragUse, dx: number, dy: number, velocity: Point, cancelled: boolean): void {
    if (use === 'pan') {
      this.gliding.set(true);
      this.panBy(cancelled ? 0 : velocity.x * GLIDE_MS, cancelled ? 0 : velocity.y * GLIDE_MS);
    } else if (use === 'step') {
      const far = Math.abs(dx) > this.stage().width * STEP_DISTANCE;
      const thrown = Math.abs(velocity.x) > STEP_VELOCITY && Math.sign(velocity.x) === Math.sign(dx);
      const delta = dx * this.forward() < 0 ? 1 : -1;
      const open = delta > 0 ? this.hasNext() : this.hasPrevious();
      this.slideTrack(!cancelled && open && (far || thrown) ? delta : 0);
    } else if (use === 'pull') {
      if (!cancelled && dy > 0 && (dy > PULL_DISTANCE || velocity.y > PULL_VELOCITY)) {
        // The way out takes over from where the finger left the image.
        this.ref.close();
      } else {
        this.gliding.set(true);
        this.pull.set(null);
      }
    }
  }

  private onPinch(from: Point, to: Point, ratio: number): void {
    if (!this.natural() || this.broken() || this.closing()) return;
    // A little past either end, so the limit is felt; it goes back when the fingers lift.
    const scale = Math.min(Math.max(this.grabbed.scale * ratio, this.fit() * 0.75), MAX_ZOOM * 1.25);
    const grown = scale / this.grabbed.scale;
    this.zoom.set({
      scale,
      x: to.x - (from.x - this.grabbed.x) * grown,
      y: to.y - (from.y - this.grabbed.y) * grown,
    });
  }

  private onPinchEnd(): void {
    const at = this.zoom();
    if (!at) return;
    this.gliding.set(true);
    if (at.scale <= this.fit() * 1.02) this.zoom.set(null);
    else if (at.scale > MAX_ZOOM) this.zoomTo(MAX_ZOOM, REST);
    else this.panBy(0, 0);
  }

  /** A click zooms at that point, and beside the image closes. A finger's tap clears the screen; two taps zoom. */
  private onPress(point: Point, touch: boolean): void {
    if (this.closing()) return;
    if (!touch) {
      if (this.onImage(point)) this.toggleZoom(this.toArea(point));
      else this.ref.close();
      return;
    }
    const now = performance.now();
    const last = this.lastTap;
    this.cancelTap?.();
    this.cancelTap = null;
    if (last && now - last.at < DOUBLE_TAP_MS && Math.hypot(point.x - last.point.x, point.y - last.point.y) < DOUBLE_TAP_PX) {
      this.lastTap = null;
      this.toggleZoom(this.toArea(point));
      return;
    }
    this.lastTap = { point, at: now };
    this.cancelTap = scheduleTimeout(() => {
      this.cancelTap = null;
      this.gliding.set(true);
      this.bare.update(bare => !bare);
    }, DOUBLE_TAP_MS);
  }

  private onImage(point: Point): boolean {
    if (this.broken()) return true;
    const size = this.natural();
    if (!size) return false;
    const at = this.zoom() ?? { scale: this.fit(), ...REST };
    const { x, y } = this.toArea(point);
    return Math.abs(x - at.x) <= (size.width * at.scale) / 2 && Math.abs(y - at.y) <= (size.height * at.scale) / 2;
  }

  // Opening, closing, and what the person chose.

  private thumbFlight(): { thumb: HTMLElement; flight: Flight } | null {
    const item = this.current();
    const size = this.natural();
    if (!item || !size || this.layout.reducedMotion() || this.broken()) return null;
    const thumb = this.data.thumb?.(item) ?? null;
    const flight = flightTo(thumb, size, this.stageEl().nativeElement.getBoundingClientRect());
    return thumb && flight ? { thumb, flight } : null;
  }

  private flyIn(): void {
    const from = this.thumbFlight();
    if (!from) return;
    this.lend(from.thumb);
    this.flight.set(from.flight);
    this.flying.set('in');
  }

  private flyOut(): void {
    this.cancelTap?.();
    this.settleStep();
    this.arriving.set(null);
    this.returnThumb();
    const to = this.thumbFlight();
    this.flight.set(to?.flight ?? null);
    this.flying.set(to ? 'out' : null);
    if (to) this.lend(to.thumb);
  }

  protected onLanded(event: AnimationEvent): void {
    if (event.target !== event.currentTarget || this.flying() !== 'in') return;
    this.flying.set(null);
    this.returnThumb();
  }

  private lend(thumb: HTMLElement): void {
    this.lent = thumb;
    thumb.style.visibility = 'hidden';
  }

  private returnThumb(): void {
    this.lent?.style.removeProperty('visibility');
    this.lent = null;
  }

  protected close(): void {
    this.ref.close();
  }

  protected choose(action: ImageViewerResult['action']): void {
    const messageId = this.current()?.messageId;
    if (messageId) this.ref.close({ action, messageId });
  }
}
