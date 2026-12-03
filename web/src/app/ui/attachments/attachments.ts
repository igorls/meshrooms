import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { IMAGE_TYPES } from '@domain/browser/files';
import { formatBytes } from '@domain/browser/attachments-view';
import { BlobUrls } from '../../platform/blob-urls';
import { scheduleTimeout } from '../../platform/timers';
import { DialogService } from '../dialog/dialog';
import { Icon } from '../icon/icon';
import { ImageViewerDialog } from '../image-viewer/image-viewer';
import { AspectRatio } from './aspect-ratio';
import type { AttachmentView } from './attachments.model';
import { TransferProgress } from './transfer-progress';

interface TransferStateInfo {
  readonly isActive: boolean;
  readonly progress: number | null;
  readonly determinate: boolean;
  readonly indeterminate: boolean;
  readonly pct: number | null;
  readonly offlineWaiting: boolean;
  readonly damaged: boolean;
}

interface ResolvedImage extends TransferStateInfo {
  readonly item: AttachmentView;
  readonly url: string | null;
  readonly canRenderImage: boolean;
  readonly aspectRatio: string | null;
  readonly note: string;
  readonly ariaLabel: string;
  readonly arrived: boolean;
}

interface ResolvedFile extends TransferStateInfo {
  readonly item: AttachmentView;
  readonly url: string | null;
  readonly meta: string;
  readonly kind: string;
  readonly arrived: boolean;
}

const ARRIVAL_SETTLE_MS = 1400;

/** Short uppercase file extension badge (up to 4 chars) matching direct-offer cards. */
function fileExtBadge(name: string): string {
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1) : '';
  return /^[\p{L}\p{N}]{1,4}$/u.test(ext) ? ext.toUpperCase() : '';
}

function resolveTransferState(item: AttachmentView): TransferStateInfo {
  const isActive = item.status === 'fetching' || (item.status === 'waiting' && item.active === true);
  const totalBytes = item.totalBytes ?? item.ref.size;
  const rawProgress =
    item.progress ??
    (item.receivedBytes !== undefined && totalBytes > 0 ? item.receivedBytes / totalBytes : undefined);
  const progress =
    isActive && rawProgress !== undefined && Number.isFinite(rawProgress) && rawProgress > 0
      ? Math.min(1, rawProgress)
      : null;
  const determinate = item.status === 'fetching' && progress !== null && progress > 0;
  const indeterminate = isActive && !determinate;
  const pct = determinate ? Math.min(100, Math.round(progress * 100)) : null;
  const offlineWaiting = (item.status === 'waiting' && !isActive) || item.status === 'unavailable';
  const damaged = item.status === 'damaged';
  return { isActive, progress, determinate, indeterminate, pct, offlineWaiting, damaged };
}

@Component({
  selector: 'mr-attachments',
  imports: [NgTemplateOutlet, Icon, AspectRatio, TransferProgress],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './attachments.html',
  styleUrl: './attachments.css',
  host: {
    class: 'mr-attachments',
  },
})
export class Attachments {
  private readonly blobUrls = inject(BlobUrls);
  private readonly dialogs = inject(DialogService);
  private readonly destroyRef = inject(DestroyRef);

  readonly items = input.required<readonly AttachmentView[]>();
  readonly author = input<string>('');
  readonly openDialog = input<boolean>(true);
  readonly fitLabel = input<string>('Fit to screen');
  readonly widthLabel = input<string>('Fit width');
  readonly actualLabel = input<string>('Actual size');
  readonly downloadLabel = input<string>('Download');

  readonly open = output<AttachmentView>();
  readonly fetch = output<AttachmentView>();

  private readonly acquiredUrls = signal<ReadonlyMap<string, string>>(new Map());
  private readonly arrivedIds = signal<ReadonlySet<string>>(new Set());
  private readonly seenFetchingIds = new Set<string>();
  private readonly arrivalTimers = new Map<string, () => void>();

  protected readonly images = computed<readonly ResolvedImage[]>(() => {
    const urlMap = this.acquiredUrls();
    const arrivedSet = this.arrivedIds();
    const fromAuthor = this.author();
    return this.items()
      .filter(item => {
        if (item.displayKind) return item.displayKind === 'image';
        return IMAGE_TYPES.includes(item.ref.type);
      })
      .map(item => {
        const key = `att:${item.ref.sha256}`;
        const url = item.url ?? urlMap.get(key) ?? null;
        const canRenderImage = item.status === 'ready' && !!url && item.displayKind === 'image';
        const aspectRatio =
          item.ref.width && item.ref.height
            ? `${String(item.ref.width)} / ${String(item.ref.height)}`
            : null;
        const note = item.note ?? formatBytes(item.ref.size);
        const ariaLabel = fromAuthor ? `${item.ref.name} · ${fromAuthor}` : item.ref.name;
        return {
          item,
          url,
          canRenderImage,
          aspectRatio,
          note,
          ariaLabel,
          arrived: arrivedSet.has(item.ref.id),
          ...resolveTransferState(item),
        };
      });
  });

  protected readonly files = computed<readonly ResolvedFile[]>(() => {
    const urlMap = this.acquiredUrls();
    const arrivedSet = this.arrivedIds();
    return this.items()
      .filter(item => {
        if (item.displayKind) return item.displayKind !== 'image';
        return !IMAGE_TYPES.includes(item.ref.type);
      })
      .map(item => {
        const key = `att:${item.ref.sha256}`;
        const url = item.status === 'ready' ? (item.url ?? urlMap.get(key) ?? null) : null;
        const meta = item.note ?? formatBytes(item.ref.size);
        return {
          item,
          url,
          meta,
          kind: fileExtBadge(item.ref.name),
          arrived: arrivedSet.has(item.ref.id),
          ...resolveTransferState(item),
        };
      });
  });

  /** One image shows whole; two to four make a gallery; five or more a three-column one. */
  protected readonly imageGridClass = computed(() => {
    const n = this.images().length;
    const layout = n >= 5 ? 'many' : String(n);
    return `a-grid a-grid--${layout}`;
  });

  constructor() {
    this.destroyRef.onDestroy(() => {
      for (const cancel of this.arrivalTimers.values()) cancel();
      this.arrivalTimers.clear();
    });

    // Track items that transition from active fetching/waiting to ready in this component instance
    // so only live completions play the arrival settle micro-animation (never initial history mount).
    effect(() => {
      const items = this.items();
      untracked(() => {
        const presentIds = new Set(items.map(i => i.ref.id));
        for (const id of this.seenFetchingIds) {
          if (!presentIds.has(id)) this.seenFetchingIds.delete(id);
        }
        for (const [id, cancel] of this.arrivalTimers) {
          if (!presentIds.has(id)) {
            cancel();
            this.arrivalTimers.delete(id);
          }
        }

        let changed = false;
        const nextArrived = new Set(this.arrivedIds());
        for (const id of [...nextArrived]) {
          if (!presentIds.has(id)) {
            nextArrived.delete(id);
            changed = true;
          }
        }

        for (const item of items) {
          const id = item.ref.id;
          const isFetching =
            item.status === 'fetching' || (item.status === 'waiting' && item.active === true);
          if (isFetching) {
            this.seenFetchingIds.add(id);
            this.arrivalTimers.get(id)?.();
            this.arrivalTimers.delete(id);
            if (nextArrived.delete(id)) changed = true;
          } else if (item.status === 'ready' && this.seenFetchingIds.has(id)) {
            this.seenFetchingIds.delete(id);
            if (!nextArrived.has(id)) {
              nextArrived.add(id);
              changed = true;
            }
            this.arrivalTimers.get(id)?.();
            this.arrivalTimers.set(
              id,
              scheduleTimeout(() => {
                this.arrivalTimers.delete(id);
                this.arrivedIds.update(curr => {
                  if (!curr.has(id)) return curr;
                  const updated = new Set(curr);
                  updated.delete(id);
                  return updated;
                });
              }, ARRIVAL_SETTLE_MS),
            );
          }
        }

        if (changed) {
          this.arrivedIds.set(nextArrived);
        }
      });
    });

    effect(onCleanup => {
      const nextMap = new Map<string, string>();
      const acquiredKeys: string[] = [];
      for (const item of this.items()) {
        if (!item.blob) continue;
        const key = `att:${item.ref.sha256}`;
        if (!nextMap.has(key)) {
          const url = this.blobUrls.acquire(key, item.blob);
          nextMap.set(key, url);
          acquiredKeys.push(key);
        }
      }
      this.acquiredUrls.set(nextMap);
      onCleanup(() => {
        for (const key of acquiredKeys) {
          this.blobUrls.release(key);
        }
      });
    });
  }

  protected onOpenImage(entry: ResolvedImage): void {
    if (!entry.url) return;
    this.open.emit(entry.item);
    if (this.openDialog()) {
      const viewable = this.images().filter(img => img.canRenderImage && !!img.url);
      const gallery = viewable.map(img => ({
        url: img.url ?? '',
        name: img.item.ref.name,
        size: img.item.ref.size,
        width: img.item.ref.width,
        height: img.item.ref.height,
      }));
      this.dialogs.open(ImageViewerDialog, {
        data: {
          gallery,
          start: Math.max(0, viewable.indexOf(entry)),
          url: entry.url,
          name: entry.item.ref.name,
          size: entry.item.ref.size,
          width: entry.item.ref.width,
          height: entry.item.ref.height,
          author: this.author() || undefined,
          fitLabel: this.fitLabel(),
          widthLabel: this.widthLabel(),
          actualLabel: this.actualLabel(),
          downloadLabel: this.downloadLabel(),
        },
        size: 'viewer',
        presentation: 'dialog',
        labelledBy: 'mr-image-viewer-title',
      });
    }
  }

  protected onFetch(item: AttachmentView): void {
    this.fetch.emit(item);
  }
}
