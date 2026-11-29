import { Component, computed, effect, inject, input, output, signal } from '@angular/core';
import { IMAGE_TYPES } from '@domain/browser/files';
import { formatBytes } from '@domain/browser/attachments-view';
import { BlobUrls } from '../../platform/blob-urls';
import { DialogService } from '../dialog/dialog';
import { Icon } from '../icon/icon';
import { ImageViewerDialog } from '../image-viewer/image-viewer';
import { AspectRatio } from './aspect-ratio';
import type { AttachmentView } from './attachments.model';

interface ResolvedImage {
  readonly item: AttachmentView;
  readonly url: string | null;
  readonly canRenderImage: boolean;
  readonly aspectRatio: string | null;
  readonly note: string;
  readonly ariaLabel: string;
}

interface ResolvedFile {
  readonly item: AttachmentView;
  readonly url: string | null;
  readonly meta: string;
}

function fileKindLabel(type: string): string {
  if (type === 'application/pdf') return 'PDF';
  if (type === 'text/plain') return 'Text';
  return 'File';
}

@Component({
  selector: 'mr-attachments',
  imports: [Icon, AspectRatio],
  templateUrl: './attachments.html',
  styleUrl: './attachments.css',
  host: {
    class: 'mr-attachments',
  },
})
export class Attachments {
  private readonly blobUrls = inject(BlobUrls);
  private readonly dialogs = inject(DialogService);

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

  protected readonly images = computed<readonly ResolvedImage[]>(() => {
    const urlMap = this.acquiredUrls();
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
        const ariaLabel = fromAuthor
          ? `${item.ref.name} · ${fromAuthor}`
          : item.ref.name;
        return { item, url, canRenderImage, aspectRatio, note, ariaLabel };
      });
  });

  protected readonly files = computed<readonly ResolvedFile[]>(() => {
    const urlMap = this.acquiredUrls();
    return this.items()
      .filter(item => {
        if (item.displayKind) return item.displayKind !== 'image';
        return !IMAGE_TYPES.includes(item.ref.type);
      })
      .map(item => {
        const key = `att:${item.ref.sha256}`;
        const url = item.status === 'ready' ? (item.url ?? urlMap.get(key) ?? null) : null;
        const meta =
          item.note ?? `${fileKindLabel(item.ref.type)} · ${formatBytes(item.ref.size)}`;
        return { item, url, meta };
      });
  });

  /** One image shows whole; two to four make a gallery; five or more a three-column one. */
  protected readonly imageGridClass = computed(() => {
    const n = this.images().length;
    const layout = n >= 5 ? 'many' : String(n);
    return `mr-attachments__images mr-attachments__images--count-${layout}`;
  });

  constructor() {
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
