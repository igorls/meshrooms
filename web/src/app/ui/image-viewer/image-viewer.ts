import {
  Component,
  DestroyRef,
  ElementRef,
  afterNextRender,
  computed,
  effect,
  inject,
  linkedSignal,
  untracked,
  viewChild,
  type Signal,
} from '@angular/core';
import { VIEW_SIZES, formatBytes, imageViews, type ImageView } from '@domain/browser/attachments-view';
import { Copy } from '../../platform/i18n/copy';
import { Button } from '../button/button';
import { DIALOG_DATA, DIALOG_REF, type DialogRef } from '../dialog/dialog.model';
import { Icon } from '../icon/icon';
import { Tooltip } from '../tooltip/tooltip';

export interface ImageViewerItem {
  readonly url: string;
  readonly name: string;
  readonly size: number;
  readonly width?: number;
  readonly height?: number;
  /** Who shared this image, where the images to step through come from more than one message. */
  readonly author?: string;
  /** The message the image came with: with `showMessageLabel`, the viewer offers to go to it. */
  readonly messageId?: string;
  /** What names the image across changes to a `live` gallery (its hash); the URL when absent. */
  readonly key?: string;
}

export interface ImageViewerData extends ImageViewerItem {
  /** The images to step through, in order (a message's, or a room's); the viewer opens at `start`. */
  readonly gallery?: readonly ImageViewerItem[];
  /**
   * The gallery as it stands now, for a list that changes while the viewer is open (a room's images): an image that
   * leaves it can no longer be stepped to, the one shown gives way to its neighbour, and the viewer closes when none is
   * left. Read in place of `gallery`.
   */
  readonly live?: Signal<readonly ImageViewerItem[]>;
  readonly start?: number;
  readonly author?: string;
  /** Labels "Show message": the viewer closes with the shown image's `messageId` as its result. */
  readonly showMessageLabel?: string;
  readonly fitLabel?: string;
  readonly widthLabel?: string;
  readonly actualLabel?: string;
  readonly downloadLabel?: string;
  readonly closeLabel?: string;
  readonly scrollableLabel?: string;
}

/** What the viewer closed with: the message to go to, when "Show message" was chosen. */
export interface ImageViewerResult {
  readonly showMessage: string;
}

const keyOf = (item: ImageViewerItem): string => item.key ?? item.url;

@Component({
  selector: 'mr-image-viewer',
  imports: [Button, Icon, Tooltip],
  templateUrl: './image-viewer.html',
  styleUrl: './image-viewer.css',
  host: {
    '(keydown)': 'onKey($event)',
  },
})
export class ImageViewerDialog {
  private readonly copy = inject(Copy);
  protected readonly common = this.copy.select('common');
  protected readonly data = inject<ImageViewerData>(DIALOG_DATA);
  private readonly ref = inject<DialogRef<ImageViewerResult>>(DIALOG_REF);
  private readonly destroyRef = inject(DestroyRef);

  private readonly stageEl = viewChild.required<ElementRef<HTMLElement>>('stageEl');
  private readonly closeBtn = viewChild.required<ElementRef<HTMLButtonElement>>('closeBtn');

  /** The images to step through: the live list, the message's gallery, or just the one that was opened. */
  protected readonly items = computed<readonly ImageViewerItem[]>(() => {
    if (this.data.live) return this.data.live();
    return this.data.gallery && this.data.gallery.length > 0 ? this.data.gallery : [this.data];
  });
  /**
   * The position shown. When the list changes it follows the shown image; if that image left the list, the neighbour
   * now in its place (or the last one) is shown instead.
   */
  protected readonly index = linkedSignal<readonly ImageViewerItem[], number>({
    source: this.items,
    computation: (items, previous) => {
      const last = Math.max(items.length - 1, 0);
      if (!previous) return Math.min(Math.max(this.data.start ?? 0, 0), last);
      const was = previous.source[previous.value] as ImageViewerItem | undefined;
      const found = was ? items.findIndex(item => keyOf(item) === keyOf(was)) : -1;
      return found >= 0 ? found : Math.min(previous.value, last);
    },
  });
  protected readonly current = computed(() => this.items()[this.index()] as ImageViewerItem | undefined);
  private readonly currentKey = computed(() => {
    const item = this.current();
    return item ? keyOf(item) : '';
  });
  protected readonly many = computed(() => this.items().length > 1);
  /** Keyed by position and image, so the image element is made anew (and fades in) on every change. */
  protected readonly shown = computed(() => {
    const item = this.current();
    return item ? [{ key: `${String(this.index())}:${keyOf(item)}`, item }] : [];
  });

  /** The shown image's own size, from its reference until it loads; a different image starts again. */
  private readonly natural = linkedSignal<string, { width: number; height: number } | null>({
    source: this.currentKey,
    computation: () => {
      const item = untracked(this.current);
      return item?.width && item.height ? { width: item.width, height: item.height } : null;
    },
  });
  private touchStart: { x: number; y: number } | null = null;
  protected readonly views = linkedSignal<string, { start: ImageView; other?: ImageView }>({
    source: this.currentKey,
    computation: () => ({ start: 'fit' }),
  });
  protected readonly view = linkedSignal<string, ImageView>({
    source: this.currentKey,
    computation: () => 'fit',
  });

  protected readonly nextView = computed<ImageView | undefined>(() => {
    const v = this.views();
    if (!v.other) return undefined;
    return this.view() === v.start ? v.other : v.start;
  });

  protected readonly toggleLabel = computed(() => {
    const next = this.nextView();
    if (next === 'fit') return this.data.fitLabel ?? 'Fit to screen';
    if (next === 'width') return this.data.widthLabel ?? 'Fit width';
    if (next === 'actual') return this.data.actualLabel ?? 'Actual size';
    return '';
  });

  protected readonly downloadLabel = computed(() => this.data.downloadLabel ?? 'Download');
  /** "Show message", for an image that names its message. */
  protected readonly showMessageLabel = computed(() =>
    this.data.showMessageLabel && this.current()?.messageId ? this.data.showMessageLabel : null
  );
  protected readonly closeLabel = computed(
    () => this.data.closeLabel ?? this.common().actions.close
  );
  protected readonly stageAriaLabel = computed(
    () => this.data.scrollableLabel ?? this.current()?.name ?? ''
  );
  protected readonly previousLabel = computed(() => this.common().imageViewer.previous);
  protected readonly nextLabel = computed(() => this.common().imageViewer.next);
  protected readonly position = computed(() =>
    this.copy.format(this.common().imageViewer.position, {
      n: this.index() + 1,
      total: this.items().length,
    })
  );

  protected readonly metaLine = computed(() => {
    const item = this.current();
    if (!item) return '';
    const parts: string[] = [];
    const author = item.author ?? this.data.author;
    if (author) parts.push(author);
    if (item.width && item.height) {
      parts.push(`${String(item.width)}\u00d7${String(item.height)}`);
    }
    parts.push(formatBytes(item.size));
    return parts.join(' \u00b7 ');
  });

  protected readonly imgClass = computed(() => {
    const current = this.view();
    const next = this.nextView();
    const zoom = next
      ? VIEW_SIZES.indexOf(next) > VIEW_SIZES.indexOf(current)
        ? ' mr-image-viewer__img--zoom-in'
        : ' mr-image-viewer__img--zoom-out'
      : '';
    return `mr-image-viewer__img mr-image-viewer__img--${current}${zoom}`;
  });

  constructor() {
    // Every image left the list (retracted, or no longer held): nothing is left to show.
    effect(() => {
      if (this.items().length === 0) this.ref.close();
    });

    afterNextRender(() => {
      this.closeBtn().nativeElement.focus({ preventScroll: true });

      const box = this.stageEl().nativeElement;
      const updateFromBox = () => {
        const nat = this.natural();
        if (!nat || box.offsetWidth <= 0 || box.offsetHeight <= 0) return;
        const found = imageViews(nat, { width: box.offsetWidth, height: box.offsetHeight });
        const cur = this.views();
        if (found.start === cur.start && found.other === cur.other) return;
        this.views.set(found);
        this.view.set(found.start);
      };

      updateFromBox();
      const win = box.ownerDocument.defaultView as
        | (Window & { ResizeObserver?: typeof ResizeObserver })
        | null;
      if (win?.ResizeObserver) {
        const ro = new win.ResizeObserver(() => {
          updateFromBox();
        });
        ro.observe(box);
        this.destroyRef.onDestroy(() => {
          ro.disconnect();
        });
      }
    });
  }

  protected onImageLoad(event: Event): void {
    const img = event.target as HTMLImageElement;
    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      this.natural.set({ width: img.naturalWidth, height: img.naturalHeight });
      const box = this.stageEl().nativeElement;
      if (box.offsetWidth > 0 && box.offsetHeight > 0) {
        const found = imageViews(
          { width: img.naturalWidth, height: img.naturalHeight },
          { width: box.offsetWidth, height: box.offsetHeight }
        );
        this.views.set(found);
        this.view.set(found.start);
      }
    }
  }

  protected toggleView(): void {
    const next = this.nextView();
    if (!next) return;
    this.view.set(next);
    this.stageEl().nativeElement.scrollTo(0, 0);
  }

  /** Steps to the previous (-1) or next (+1) image, wrapping at the ends. */
  protected step(delta: number): void {
    const items = this.items();
    if (items.length < 2) return;
    const next = (this.index() + delta + items.length) % items.length;
    const item = items[next];
    this.natural.set(item.width && item.height ? { width: item.width, height: item.height } : null);
    this.views.set({ start: 'fit' });
    this.view.set('fit');
    this.index.set(next);
    this.stageEl().nativeElement.scrollTo(0, 0);
  }

  /** Arrow keys step through the images, unless a zoomed image is there to be scrolled sideways. */
  protected onKey(event: KeyboardEvent): void {
    if (!this.many() || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
    const stage = this.stageEl().nativeElement;
    if (stage.scrollWidth > stage.clientWidth + 1) return;
    const rtl = getComputedStyle(stage).direction === 'rtl';
    const forward = (event.key === 'ArrowRight') !== rtl;
    event.preventDefault();
    this.step(forward ? 1 : -1);
  }

  protected onTouchStart(event: TouchEvent): void {
    const t = event.touches.item(0);
    this.touchStart = t && event.touches.length === 1 ? { x: t.clientX, y: t.clientY } : null;
  }

  /** A sideways swipe on a fitted image steps to the next or previous one. */
  protected onTouchEnd(event: TouchEvent): void {
    const start = this.touchStart;
    this.touchStart = null;
    const t = event.changedTouches.item(0);
    if (!start || !t || !this.many() || this.view() !== 'fit') return;
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    if (Math.abs(dx) < 48 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
    const rtl = getComputedStyle(this.stageEl().nativeElement).direction === 'rtl';
    this.step((dx < 0) !== rtl ? 1 : -1);
  }

  protected setViewMode(mode: ImageView): void {
    this.view.set(mode);
    this.stageEl().nativeElement.scrollTo(0, 0);
  }

  protected close(): void {
    this.ref.close();
  }

  protected showMessage(): void {
    const messageId = this.current()?.messageId;
    if (messageId) this.ref.close({ showMessage: messageId });
  }
}
