import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectorRef,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  afterRenderEffect,
  contentChild,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
  viewChildren,
} from '@angular/core';
import {
  defaultRangeExtractor,
  injectVirtualizer,
  measureElement,
  type VirtualItem,
  type Virtualizer,
} from '@tanstack/angular-virtual';
import { LayoutState } from '../../platform/layout-state';
import { Skeleton } from '../skeleton/skeleton';
import { TimelineInner, TimelineItem } from './timeline-layout';
import { TimelineRowTemplate } from './timeline-row-template';
import { TIMELINE_WIDTH_BUCKET_PX, TimelineSnapshots, widthBucketOf } from './timeline-snapshots';

const NEAR_TOP_THRESHOLD_INDEX = 5;
const SCROLL_END_THRESHOLD_PX = 80;
const OVERSCAN_ROWS = 8;
/** How long after the scroller's width last changed the reader's row is still held in place. */
const WIDTH_HOLD_MS = 400;

/** Where every row is now: reading the virtual rows brings the virtualizer's measurements up to date first. */
function measurementsOf(core: Virtualizer<HTMLElement, HTMLElement>): readonly VirtualItem[] {
  core.getVirtualItems();
  return core.measurementsCache;
}

@Component({
  selector: 'mr-timeline',
  imports: [NgTemplateOutlet, Skeleton, TimelineInner, TimelineItem],
  templateUrl: './timeline.html',
  styleUrl: './timeline.css',
})
export class Timeline<Row = unknown> {
  private readonly layout = inject(LayoutState);
  private readonly snapshots = inject(TimelineSnapshots);
  private readonly destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);
  private readonly cdr = inject(ChangeDetectorRef);

  readonly rows = input.required<readonly Row[]>();
  readonly keyOf = input.required<(row: Row) => string>();
  readonly estimateOf = input.required<(row: Row) => number>();
  readonly label = input<string>('Conversation');
  readonly snapshotKey = input.required<string>();
  readonly atLiveEnd = input.required<boolean>();
  readonly loading = input<boolean>(false);
  readonly skeletonRows = input<number>(6);
  readonly skeletonEstimate = input<number>(56);
  readonly loadingLabel = input<string | null>(null);

  readonly nearTop = output();
  readonly visibleRange = output<{ readonly startIndex: number; readonly endIndex: number }>();

  protected readonly rowTemplate = contentChild.required(TimelineRowTemplate);
  private readonly scroller = viewChild.required<ElementRef<HTMLElement>>('scroller');
  private readonly rowEls = viewChildren<ElementRef<HTMLElement>>('rowEl');

  private readonly widthBucket = signal<number>(TIMELINE_WIDTH_BUCKET_PX);
  private readonly focusedIndex = signal<number | null>(null);
  private readonly pinnedJumpIndex = signal<number | null>(null);
  /**
   * While a jump to the end is under way, rows appended at the end are followed instantly, not smoothly. A smooth
   * follow restarts every time a newly measured row moves the end, so across a long gap it crawls for seconds.
   */
  private readonly instantFollow = signal(false);
  private instantFollowFrame: number | null = null;

  /**
   * Whether the view has been placed for the rows it shows: at the end, or where the room was left. A fresh timeline
   * starts at the top for a frame, and from there it would read as reaching the top, asking for older history. That
   * request trims the newest rows from the window, so the room would open hundreds of messages back.
   */
  private readonly positioned = signal(false);
  private positionFrame: number | null = null;

  /**
   * A row kept where it is on screen while its height changes: its key, its top from the scroller's top, and until
   * when. Near the end the virtualizer keeps the bottom still instead, which would slide a row that opens upward.
   */
  private hold: { readonly key: string; readonly top: number; readonly until: number } | null = null;
  private holdFrame: number | null = null;
  private releaseHoldOnInput: (() => void) | null = null;

  /**
   * The row the reader was on when the scroller's width began to change (a side panel sliding open beside it, the
   * window resized), and where it sat from the scroller's top, held there until the width has settled. Rows rewrap at
   * a new width and the ones never measured at it are only estimated, so without it the view lands thousands of pixels
   * from where the reader was. At the end the view stays at the end instead.
   */
  private widthHold: { readonly key: VirtualItem['key']; readonly top: number; until: number } | null = null;
  private widthHoldFrame: number | null = null;
  private releaseWidthHoldOnInput: (() => void) | null = null;

  private activeSnapshotKey: string | null = null;
  private hadRows = false;
  private lastNearTopSignature = '';
  private lastEmittedRange = '';
  private lastEmittedEnd: boolean | undefined;
  private lastObservedWidth = 0;
  /** Where the reader was when last seen, for when the timeline is drawn again after a panel covered it. */
  private lastSeen = { offset: 0, atEnd: true };
  private covered = false;
  private lastTotalSize = -1;
  private measuring = false;
  private flushPending = false;
  private destroyed = false;
  private readonly observedEls = new WeakSet<HTMLElement>();

  protected readonly v = injectVirtualizer<HTMLElement, HTMLElement>(() => {
    const rows = this.rows();
    const keyOf = this.keyOf();
    const estimateOf = this.estimateOf();
    const bucket = this.widthBucket();
    const roomKey = this.snapshotKey();
    const focused = this.focusedIndex();
    const jumpPinned = this.pinnedJumpIndex();
    const follow = this.atLiveEnd() ? (this.layout.reducedMotion() || this.instantFollow() ? 'auto' : 'smooth') : false;
    const saved = untracked(() => this.snapshots.get(roomKey));

    return {
      scrollElement: this.scroller().nativeElement,
      count: rows.length,
      getItemKey: i => {
        const row = rows[i];
        return row !== undefined ? keyOf(row) : i;
      },
      estimateSize: i => {
        const row = rows[i];
        if (row === undefined) return 56;
        const key = keyOf(row);
        return this.snapshots.sizeNear(roomKey, bucket, key) ?? estimateOf(row);
      },
      anchorTo: 'end',
      followOnAppend: follow,
      scrollEndThreshold: SCROLL_END_THRESHOLD_PX,
      overscan: OVERSCAN_ROWS,
      useApplicationRefTick: false,
      // While a panel covers the timeline (`display: none`) every row reports no height: they keep the one they had.
      measureElement: (el, entry, instance) => {
        const size = measureElement(el, entry, instance);
        if (size > 0 || this.scroller().nativeElement.clientWidth > 0) return size;
        const index = instance.indexFromElement(el);
        return instance.measurementsCache.at(index)?.size ?? instance.options.estimateSize(index);
      },
      onChange: (instance, sync) => {
        if (this.destroyed || this.measuring) return;
        const totalSize = instance.getTotalSize();
        if (sync || totalSize !== this.lastTotalSize) {
          this.lastTotalSize = totalSize;
          this.syncRowPositions();
          this.scheduleFlush();
        }
      },
      initialMeasurementsCache: saved?.items,
      initialOffset: saved && !saved.atEnd && saved.offset !== null ? saved.offset : undefined,
      rangeExtractor: range => {
        const idxs = defaultRangeExtractor(range);
        let changed = false;
        for (const pin of [focused, jumpPinned]) {
          if (pin !== null && pin >= 0 && pin < rows.length && !idxs.includes(pin)) {
            idxs.push(pin);
            changed = true;
          }
        }
        if (changed) {
          idxs.sort((a, b) => a - b);
        }
        return idxs;
      },
    };
  });

  // Per M0b RESULTS.md: measureElement runs in afterRenderEffect({ mixedReadWrite }) to avoid double style recalcs.
  private readonly measureEffect = afterRenderEffect({
    mixedReadWrite: () => {
      const roomKey = this.snapshotKey();
      const bucket = this.widthBucket();
      const core = untracked(() => this.v());
      const measurements = measurementsOf(core);
      const reads: Array<{ el: HTMLElement; key: string; idx: number; h: number }> = [];

      // Pass 1 (read-only): read all mounted row heights in one layout before any virtualizer/scrollTop writes.
      for (const ref of this.rowEls()) {
        const el = ref.nativeElement;
        const key = el.dataset['key'] ?? '';
        const idxAttr = el.dataset['index'];
        const idx = idxAttr !== undefined ? Number(idxAttr) : -1;
        const h = el.getBoundingClientRect().height;
        reads.push({ el, key, idx, h });
      }

      // Pass 2 (write): update changed sizes first so measureElement sees delta === 0 when registering ResizeObserver.
      let changed = false;
      this.measuring = true;
      try {
        for (const { el, key, idx, h } of reads) {
          if (key && idx >= 0 && h > 0) {
            const currentSize = measurements.at(idx)?.size;
            if (currentSize === undefined || Math.abs(h - currentSize) > 0.5) {
              this.v.resizeItem(idx, h);
              changed = true;
            }
            this.snapshots.recordSize(roomKey, bucket, key, h);
          }
          if (!this.observedEls.has(el) && el.isConnected) {
            this.observedEls.add(el);
            this.v.measureElement(el);
          }
        }
      } finally {
        this.measuring = false;
      }
      if (changed) {
        this.lastTotalSize = core.getTotalSize();
        this.syncRowPositions();
        // Before paint: put a held row back where the reader saw it, whatever the resize did to the scroll position.
        this.applyHold();
        this.scheduleFlush();
      }
      this.applyWidthHold();
    },
  });

  constructor() {
    afterNextRender(() => {
      const scrollerEl = this.scroller().nativeElement;
      if (scrollerEl.clientWidth > 0) {
        this.widthBucket.set(widthBucketOf(scrollerEl.clientWidth));
        this.lastObservedWidth = Math.round(scrollerEl.clientWidth);
      }
      this.place();

      // A tall final row can fill the viewport on both sides of the follow threshold.
      // Report crossing it even when the virtualizer keeps exactly the same row indexes.
      const checkEnd = (): void => {
        if (this.destroyed || this.covered || !scrollerEl.clientHeight) return;
        const atEnd = this.isAtEnd();
        this.lastSeen = { offset: scrollerEl.scrollTop, atEnd };
        if (this.lastEmittedEnd === atEnd) return;
        const range = this.v.range();
        if (range) this.reportRange(range, atEnd);
      };
      scrollerEl.addEventListener('scroll', checkEnd, { passive: true });
      this.destroyRef.onDestroy(() => { scrollerEl.removeEventListener('scroll', checkEnd); });

      const win = scrollerEl.ownerDocument.defaultView as
        | (Window & { ResizeObserver?: typeof ResizeObserver })
        | null;
      if (win?.ResizeObserver) {
        const ro = new win.ResizeObserver(entries => {
          const entry = entries.at(0);
          if (!entry) return;
          const nextWidth = Math.round(entry.contentRect.width);
          if (nextWidth === 0) {
            this.covered = true;
            return;
          }
          const uncovered = this.covered;
          this.covered = false;
          const nextBucket = widthBucketOf(nextWidth);
          // Taken before the rows are measured again: where they were is still what the reader sees.
          if (nextWidth !== this.lastObservedWidth && this.lastObservedWidth > 0) this.holdReaderRow(win);
          if (nextBucket !== this.widthBucket()) {
            this.lastObservedWidth = nextWidth;
            this.widthBucket.set(nextBucket);
            this.v.measure();
            this.cdr.markForCheck();
          } else if (nextWidth !== this.lastObservedWidth) {
            this.lastObservedWidth = nextWidth;
            for (const ref of this.rowEls()) {
              this.v.measureElement(ref.nativeElement);
            }
            this.cdr.markForCheck();
          }
          this.applyWidthHold();
          if (uncovered) {
            if (this.lastSeen.atEnd) this.v.scrollToEnd({ behavior: 'auto' });
            else this.v.scrollToOffset(this.lastSeen.offset, { behavior: 'auto' });
          }
          checkEnd();
        });
        ro.observe(scrollerEl);
        this.destroyRef.onDestroy(() => {
          this.destroyed = true;
          ro.disconnect();
        });
      } else {
        this.destroyRef.onDestroy(() => {
          this.destroyed = true;
        });
      }
    });

    // Save previous room snapshot when switching snapshotKey
    effect(() => {
      const nextKey = this.snapshotKey();
      if (this.activeSnapshotKey !== null && this.activeSnapshotKey !== nextKey) {
        this.saveSnapshotFor(this.activeSnapshotKey);
        this.lastNearTopSignature = '';
        this.lastTotalSize = -1;
        this.hadRows = false;
        this.unplace();
        this.focusedIndex.set(null);
        this.pinnedJumpIndex.set(null);
      }
      this.activeSnapshotKey = nextKey;
    });

    // When rows transition from empty (loading) to populated on an end-anchored room, snap to end.
    effect(() => {
      const count = this.rows().length;
      if (count === 0) {
        this.hadRows = false;
        untracked(() => {
          this.unplace();
        });
        return;
      }
      if (!this.hadRows) {
        this.hadRows = true;
        untracked(() => {
          this.unplace();
        });
        afterNextRender(
          () => {
            this.place();
          },
          { injector: this.injector }
        );
      }
    });

    // Read virtualizer range signals ONLY inside effect(), never inside computed() (prevents NG0600).
    effect(() => {
      const range = this.v.range();
      const rows = this.rows();
      if (!range) return;

      untracked(() => { this.reportRange(range, this.isAtEnd()); });

      if (this.positioned() && rows.length > 0 && range.startIndex < NEAR_TOP_THRESHOLD_INDEX) {
        const firstKey = this.keyOf()(rows[0]);
        const sig = `${this.snapshotKey()}:${firstKey}:${String(rows.length)}`;
        if (sig !== this.lastNearTopSignature) {
          this.lastNearTopSignature = sig;
          this.nearTop.emit();
        }
      }
    });

    this.destroyRef.onDestroy(() => {
      this.releaseHold();
      this.releaseWidthHold();
      if (this.activeSnapshotKey !== null) {
        this.saveSnapshotFor(this.activeSnapshotKey);
      }
    });
  }

  /**
   * Scrolls to the row with `key`. A row outside the window is loaded first (a new window around it), and its rows
   * reach this timeline only on the next render: then the key is looked up again there.
   */
  jumpTo(key: string, align: 'start' | 'center' | 'end' | 'auto' = 'center'): boolean {
    const indexOf = () => {
      const keyOf = this.keyOf();
      return this.rows().findIndex(r => keyOf(r) === key);
    };
    const idx = indexOf();
    if (idx >= 0) this.pinnedJumpIndex.set(idx);
    afterNextRender(
      () => {
        const target = idx >= 0 ? idx : indexOf();
        if (target < 0) return;
        if (target !== idx) this.pinnedJumpIndex.set(target);
        this.v.scrollToIndex(target, { align, behavior: 'auto' });
      },
      { injector: this.injector }
    );
    return idx >= 0;
  }

  /**
   * Keeps the row with `key` still on screen while it grows or shrinks (a message unfolding from its line, or folding
   * back): the rows below it move, not the row. Call it just before the change. It lets go after `ms`, or as soon as
   * the reader scrolls.
   */
  holdInPlace(key: string, ms = 800): void {
    const scroller = this.scroller().nativeElement;
    const el = this.rowElFor(key);
    const win = scroller.ownerDocument.defaultView as (Window & { ResizeObserver?: typeof ResizeObserver }) | null;
    if (!el || !win) return;
    this.releaseHold();
    this.hold = {
      key,
      top: el.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
      until: win.performance.now() + ms,
    };
    const release = () => {
      this.releaseHold();
    };
    const opts = { passive: true } as const;
    scroller.addEventListener('wheel', release, opts);
    scroller.addEventListener('touchstart', release, opts);
    scroller.addEventListener('keydown', release);
    // Created after the virtualizer's own observer, so it runs after it in the same pass, before paint: the scroll
    // the virtualizer just moved is put back before the reader ever sees it.
    const ro = win.ResizeObserver
      ? new win.ResizeObserver(() => {
          this.syncRowPositions();
          this.applyHold();
        })
      : null;
    ro?.observe(el);
    this.releaseHoldOnInput = () => {
      ro?.disconnect();
      scroller.removeEventListener('wheel', release);
      scroller.removeEventListener('touchstart', release);
      scroller.removeEventListener('keydown', release);
    };
    // Every frame too, for the row swapping its element or the virtualizer moving the scroll outside a resize. It lets
    // go after `ms` and at least a dozen frames, so a slow machine still has the row held while it settles.
    let frames = 0;
    const tick = () => {
      this.holdFrame = null;
      if (this.destroyed || !this.hold) return;
      this.applyHold();
      if (++frames >= 12 && win.performance.now() > this.hold.until) {
        this.releaseHold();
        return;
      }
      this.holdFrame = win.requestAnimationFrame(tick);
    };
    this.holdFrame = win.requestAnimationFrame(tick);
  }

  /**
   * Moves the mounted rows to the virtualizer's current starts at once. They otherwise follow a resize on the next
   * render, a frame late, and a row growing in an animation would run over the one below it for that frame.
   */
  private syncRowPositions(): void {
    // Every row's start, not only those in the range: the range may still be the one for the old scroll position.
    const core = untracked(() => this.v());
    const measurements = measurementsOf(core);
    for (const ref of untracked(() => this.rowEls())) {
      const el = ref.nativeElement;
      const start = measurements.at(Number(el.dataset['index']))?.start;
      if (start !== undefined) el.style.transform = `translateY(${String(start)}px)`;
    }
    const inner = untracked(() => this.scroller()).nativeElement.querySelector<HTMLElement>(
      ':scope > .mr-timeline__inner'
    );
    if (inner) inner.style.height = `${String(core.getTotalSize())}px`;
  }

  /** useApplicationRefTick is false; flush updated item.start bindings once when row heights change. */
  private scheduleFlush(): void {
    if (this.flushPending || this.destroyed) return;
    this.flushPending = true;
    queueMicrotask(() => {
      this.flushPending = false;
      if (!this.destroyed) {
        this.cdr.markForCheck();
      }
    });
  }

  private applyHold(): void {
    const hold = this.hold;
    if (!hold) return;
    const scroller = this.scroller().nativeElement;
    const el = this.rowElFor(hold.key);
    if (!el) return;
    const drift = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - hold.top;
    if (Math.abs(drift) > 0.5) scroller.scrollTop += drift;
  }

  private releaseHold(): void {
    this.hold = null;
    this.releaseHoldOnInput?.();
    this.releaseHoldOnInput = null;
    if (this.holdFrame !== null) {
      this.scroller().nativeElement.ownerDocument.defaultView?.cancelAnimationFrame(this.holdFrame);
      this.holdFrame = null;
    }
  }

  /**
   * Notes the row the reader is on, before a change of width moves the rows: the first one starting in the top half
   * of the view, or else the one under its top edge. A hold already running is only made to last.
   */
  private holdReaderRow(win: Window): void {
    const until = win.performance.now() + WIDTH_HOLD_MS;
    if (this.widthHold) {
      this.widthHold.until = until;
      return;
    }
    if (this.hold || !untracked(() => this.positioned())) return;
    const core = untracked(() => this.v());
    if (core.isAtEnd(SCROLL_END_THRESHOLD_PX)) return;
    const offset = core.scrollOffset ?? 0;
    const view = this.scroller().nativeElement.clientHeight;
    const items = measurementsOf(core);
    const anchor =
      items.find(item => item.start >= offset && item.start < offset + view / 2) ??
      core.getVirtualItemForOffset(offset);
    if (!anchor) return;
    this.widthHold = { key: anchor.key, top: anchor.start - offset, until };

    const scroller = this.scroller().nativeElement;
    const release = () => {
      this.releaseWidthHold();
    };
    const opts = { passive: true } as const;
    scroller.addEventListener('wheel', release, opts);
    scroller.addEventListener('touchstart', release, opts);
    scroller.addEventListener('keydown', release);
    this.releaseWidthHoldOnInput = () => {
      scroller.removeEventListener('wheel', release);
      scroller.removeEventListener('touchstart', release);
      scroller.removeEventListener('keydown', release);
    };
    // Every frame until the width has settled: rows newly measured at the new width keep moving the ones above.
    const tick = () => {
      this.widthHoldFrame = null;
      if (this.destroyed || !this.widthHold) return;
      this.applyWidthHold();
      if (win.performance.now() > this.widthHold.until) {
        this.releaseWidthHold();
        return;
      }
      this.widthHoldFrame = win.requestAnimationFrame(tick);
    };
    this.widthHoldFrame = win.requestAnimationFrame(tick);
  }

  /** Scrolls so the held row is back where the reader saw it, by the virtualizer's own measure of where it is now. */
  private applyWidthHold(): void {
    const hold = this.widthHold;
    if (!hold) return;
    const core = untracked(() => this.v());
    const item = measurementsOf(core).find(m => m.key === hold.key);
    if (!item) return;
    const want = Math.max(0, item.start - hold.top);
    if (Math.abs((core.scrollOffset ?? 0) - want) < 0.5) return;
    // The rows and the list's height go to where the virtualizer now has them first: the scroll is then set in the
    // same frame they are drawn in, instead of over rows still drawn where they were (and clamped to the old height).
    this.syncRowPositions();
    core.scrollToOffset(want, { behavior: 'auto' });
    // The virtualizer learns where the view is from the scroll event, which comes only after this frame: told at once,
    // the next render keeps the rows for the new place instead of dropping the reader's row for a frame.
    const scroller = this.scroller().nativeElement;
    const EventCtor = scroller.ownerDocument.defaultView?.Event;
    if (EventCtor) scroller.dispatchEvent(new EventCtor('scroll'));
  }

  private releaseWidthHold(): void {
    this.widthHold = null;
    this.releaseWidthHoldOnInput?.();
    this.releaseWidthHoldOnInput = null;
    if (this.widthHoldFrame !== null) {
      this.scroller().nativeElement.ownerDocument.defaultView?.cancelAnimationFrame(this.widthHoldFrame);
      this.widthHoldFrame = null;
    }
  }

  private rowElFor(key: string): HTMLElement | undefined {
    return this.rowEls().find(ref => ref.nativeElement.dataset['key'] === key)?.nativeElement;
  }

  scrollToEnd(behavior: ScrollBehavior = 'auto'): void {
    this.pinnedJumpIndex.set(null);
    this.v.scrollToEnd({ behavior });
  }

  /**
   * Start a jump to the end: from now on rows appended at the end are followed instantly. Call it before the newest
   * rows are loaded, then `jumpToEnd()` once they are.
   */
  beginJumpToEnd(): void {
    this.instantFollow.set(true);
  }

  /**
   * Go straight to the end, and keep following instantly until the view has stayed at the end for a few frames (rows
   * being measured can still move it), or for at most two seconds; after that, new rows are followed smoothly again.
   */
  jumpToEnd(): void {
    this.instantFollow.set(true);
    this.scrollToEnd('auto');
    const win = this.scroller().nativeElement.ownerDocument.defaultView;
    if (!win) return;
    if (this.instantFollowFrame !== null) win.cancelAnimationFrame(this.instantFollowFrame);
    const started = win.performance.now();
    let settled = 0;
    const check = () => {
      if (this.destroyed) return;
      if (!this.isAtEnd(4)) {
        settled = 0;
        this.v.scrollToEnd({ behavior: 'auto' });
      } else {
        settled++;
      }
      if (settled >= 3 || win.performance.now() - started > 2000) {
        this.instantFollowFrame = null;
        this.instantFollow.set(false);
        return;
      }
      this.instantFollowFrame = win.requestAnimationFrame(check);
    };
    this.instantFollowFrame = win.requestAnimationFrame(check);
  }

  private reportRange({ startIndex, endIndex }: { startIndex: number; endIndex: number }, atEnd: boolean): void {
    const signature = `${String(startIndex)}:${String(endIndex)}`;
    if (signature === this.lastEmittedRange && atEnd === this.lastEmittedEnd) return;
    this.lastEmittedRange = signature;
    this.lastEmittedEnd = atEnd;
    this.visibleRange.emit({ startIndex, endIndex });
  }

  isAtEnd(threshold = SCROLL_END_THRESHOLD_PX): boolean {
    const el = this.scroller().nativeElement;
    return el.scrollHeight - el.clientHeight - el.scrollTop <= threshold;
  }

  saveSnapshot(): void {
    this.saveSnapshotFor(this.snapshotKey());
  }

  protected onRowFocusIn(index: number): void {
    this.focusedIndex.set(index);
  }

  protected onRowFocusOut(event: FocusEvent, container: HTMLElement): void {
    const related = event.relatedTarget;
    if (related instanceof Node && container.contains(related)) {
      return;
    }
    if (!this.scroller().nativeElement.contains(related as Node | null)) {
      this.focusedIndex.set(null);
      return;
    }
    const targetRow = related instanceof Element ? related.closest('.mr-timeline__item') : null;
    if (!targetRow) {
      this.focusedIndex.set(null);
    }
  }

  /** Places the view where the room belongs (its end, or where it was left), then lets near-top paging run. */
  private place(): void {
    const saved = this.snapshots.get(this.snapshotKey());
    if (!saved || saved.atEnd) {
      this.v.scrollToEnd({ behavior: 'auto' });
    } else if (saved.offset !== null) {
      this.v.scrollToOffset(saved.offset, { behavior: 'auto' });
    }
    const win = this.scroller().nativeElement.ownerDocument.defaultView;
    if (this.positionFrame !== null) win?.cancelAnimationFrame(this.positionFrame);
    // One frame on, the virtualizer's range follows the new offset; the top is only "reached" from there.
    this.positionFrame =
      win?.requestAnimationFrame(() => {
        this.positionFrame = null;
        if (!this.destroyed) this.positioned.set(true);
      }) ?? null;
    if (this.positionFrame === null) this.positioned.set(true);
  }

  private unplace(): void {
    if (this.positionFrame !== null) {
      this.scroller().nativeElement.ownerDocument.defaultView?.cancelAnimationFrame(this.positionFrame);
      this.positionFrame = null;
    }
    this.positioned.set(false);
  }

  private saveSnapshotFor(roomKey: string): void {
    const items = this.v.takeSnapshot();
    const offset = this.v.scrollOffset();
    const atEnd = this.v.isAtEnd(SCROLL_END_THRESHOLD_PX);
    const range = this.v.range();
    const rows = this.rows();
    const anchorRow = range ? rows[range.startIndex] : undefined;
    const anchorKey = anchorRow !== undefined ? this.keyOf()(anchorRow) : null;
    this.snapshots.save(roomKey, {
      items,
      offset,
      atEnd,
      anchorKey,
    });
  }
}
