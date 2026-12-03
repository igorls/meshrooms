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
import { defaultRangeExtractor, injectVirtualizer } from '@tanstack/angular-virtual';
import { LayoutState } from '../../platform/layout-state';
import { Skeleton } from '../skeleton/skeleton';
import { TimelineInner, TimelineItem } from './timeline-layout';
import { TimelineRowTemplate } from './timeline-row-template';
import { TIMELINE_WIDTH_BUCKET_PX, TimelineSnapshots, widthBucketOf } from './timeline-snapshots';

const NEAR_TOP_THRESHOLD_INDEX = 5;
const SCROLL_END_THRESHOLD_PX = 80;
const OVERSCAN_ROWS = 8;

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

  private activeSnapshotKey: string | null = null;
  private hadRows = false;
  private lastNearTopSignature = '';
  private lastEmittedRange = '';
  private lastObservedWidth = 0;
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
        return this.snapshots.size(roomKey, bucket, key) ?? estimateOf(row);
      },
      anchorTo: 'end',
      followOnAppend: follow,
      scrollEndThreshold: SCROLL_END_THRESHOLD_PX,
      overscan: OVERSCAN_ROWS,
      useApplicationRefTick: false,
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
      const measurements = untracked(() => this.v.measurementsCache());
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
      for (const { el, key, idx, h } of reads) {
        if (key && idx >= 0 && h > 0) {
          const currentSize = measurements.at(idx)?.size;
          if (currentSize === undefined || Math.abs(h - currentSize) > 0.5) {
            this.v.resizeItem(idx, h);
            changed = true;
          }
          this.snapshots.recordSize(roomKey, bucket, key, h);
        }
        if (!this.observedEls.has(el)) {
          this.observedEls.add(el);
          this.v.measureElement(el);
        }
      }
      // useApplicationRefTick is false; flush updated item.start positions once when a row height changes.
      if (changed && !this.flushPending) {
        this.flushPending = true;
        queueMicrotask(() => {
          this.flushPending = false;
          if (!this.destroyed) {
            this.cdr.markForCheck();
          }
        });
      }
    },
  });

  constructor() {
    afterNextRender(() => {
      const scrollerEl = this.scroller().nativeElement;
      if (scrollerEl.clientWidth > 0) {
        this.widthBucket.set(widthBucketOf(scrollerEl.clientWidth));
      }
      this.place();

      const win = scrollerEl.ownerDocument.defaultView as
        | (Window & { ResizeObserver?: typeof ResizeObserver })
        | null;
      if (win?.ResizeObserver) {
        const ro = new win.ResizeObserver(entries => {
          const entry = entries.at(0);
          if (!entry) return;
          const nextWidth = Math.round(entry.contentRect.width);
          const nextBucket = widthBucketOf(nextWidth);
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

      const rangeSig = `${String(range.startIndex)}:${String(range.endIndex)}`;
      if (rangeSig !== this.lastEmittedRange) {
        this.lastEmittedRange = rangeSig;
        this.visibleRange.emit({ startIndex: range.startIndex, endIndex: range.endIndex });
      }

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

  isAtEnd(threshold = SCROLL_END_THRESHOLD_PX): boolean {
    return this.v.isAtEnd(threshold);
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
