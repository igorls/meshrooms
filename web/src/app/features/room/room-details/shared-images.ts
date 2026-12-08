import { Component, DestroyRef, computed, effect, inject, output, signal, untracked } from '@angular/core';
import { displayKind, IMAGE_TYPES, type AttachmentRef } from '@domain/browser/files';
import { DATA_PLANE } from '../../../data-plane/data-plane';
import type { SharedFileEntryView } from '../../../data-plane/protocol.model';
import { scheduleTimeout } from '../../../platform/timers';
import { DialogService } from '../../../ui/dialog/dialog';
import { TransferProgress } from '../../../ui/attachments/transfer-progress';
import { Icon } from '../../../ui/icon/icon';
import {
  ImageViewerDialog,
  type ImageViewerData,
  type ImageViewerItem,
  type ImageViewerResult,
} from '../../../ui/image-viewer/image-viewer';
import { FilesStore } from '../../../state/room/files-store';
import { PresenceStore } from '../../../state/room/presence-store';
import { PaneCopy } from '../side-pane/shared/shared';

/**
 * How long a wanted image may wait for a source while devices are connected before it reads as offline: none of the
 * connected devices has it. The transfer keeps asking, and a device that has it takes the tile back to "Fetching".
 */
export const IMAGE_SEARCH_MS = 10_000;

export type SharedImageState = 'ready' | 'load' | 'fetching' | 'offline' | 'damaged' | 'not-kept';

export interface SharedImageTile {
  readonly ref: AttachmentRef;
  readonly messageId: string;
  readonly author: string;
  readonly state: SharedImageState;
  readonly url: string | null;
  /** 0..1 while bytes arrive from a source, otherwise null. */
  readonly progress: number | null;
  /** What a screen reader hears for the tile, and what its tooltip says. */
  readonly label: string;
  /** The short word under a tile that has no picture yet. */
  readonly caption: string;
}

/** The same pictures in the same order: a transfer elsewhere in the room doesn't disturb an open viewer. */
function sameGallery(a: readonly ImageViewerItem[], b: readonly ImageViewerItem[]): boolean {
  return (
    a.length === b.length &&
    a.every((item, i) => {
      const other = b[i];
      return item.key === other.key && item.url === other.url && item.author === other.author && item.messageId === other.messageId;
    })
  );
}

/**
 * Room details, Shared: a grid of every image shared in the room that this device knows of, newest first. A tile
 * shows the picture once this device holds it, and otherwise what is in the way: it can be fetched on request, it is
 * on its way, or no device that has it is connected. Opening a picture steps through all the room's held pictures.
 */
@Component({
  selector: 'section[mrSharedImages]',
  imports: [Icon, TransferProgress],
  templateUrl: './shared-images.html',
  styleUrl: './shared-images.css',
  host: {
    class: 'mr-shared-images',
    '[attr.aria-label]': 't().roomDetails.shared.imagesHeading',
  },
})
export class SharedImages {
  private readonly paneCopy = inject(PaneCopy);
  private readonly filesStore = inject(FilesStore, { optional: true });
  private readonly presenceStore = inject(PresenceStore, { optional: true });
  private readonly plane = inject(DATA_PLANE, { optional: true });
  private readonly dialogs = inject(DialogService);

  protected readonly t = this.paneCopy.text;
  private readonly rows = computed(() => this.paneCopy.room().rows);

  readonly showMessage = output<string>();

  private readonly connectedCount = computed(() => this.presenceStore?.connectedCount() ?? 0);
  /** Wanted images that found no source among the connected devices in time. */
  private readonly searchedOut = signal<ReadonlySet<string>>(new Set());
  private readonly searchTimers = new Map<string, () => void>();

  /** The room's image attachments, newest first: a file that turned out not to be an image is left out. */
  private readonly entries = computed<readonly SharedFileEntryView[]>(() => {
    const files = this.filesStore?.files() ?? {};
    return (this.filesStore?.sharedFiles() ?? []).filter(entry => {
      if (!IMAGE_TYPES.includes(entry.ref.type)) return false;
      const view = Object.hasOwn(files, entry.ref.sha256) ? files[entry.ref.sha256] : undefined;
      return !view?.url || displayKind(entry.ref, view.type) === 'image';
    });
  });

  protected readonly tiles = computed<readonly SharedImageTile[]>(() => {
    const files = this.filesStore?.files() ?? {};
    const evicted = this.filesStore?.evicted() ?? new Set<string>();
    const peers = this.connectedCount();
    const searchedOut = this.searchedOut();
    const sh = this.t().roomDetails.shared;
    const rows = this.rows();
    const former = this.t().thisWork.formerMember;
    const evictedNote = this.plane?.isLocal ? rows.attachmentEvictedLocal : rows.attachmentEvictedBrowser;

    return this.entries().map(entry => {
      const { ref } = entry;
      const view = Object.hasOwn(files, ref.sha256) ? files[ref.sha256] : undefined;
      const author = entry.authorName ?? former;
      const transfer = view?.transfer;
      let state: SharedImageState;
      let progress: number | null = null;
      if (view?.url) state = 'ready';
      else if (transfer?.state === 'fetching') {
        state = 'fetching';
        const total = transfer.size > 0 ? transfer.size : ref.size;
        progress = total > 0 && transfer.received > 0 ? Math.min(1, transfer.received / total) : null;
      } else if (transfer?.state === 'damaged') state = 'damaged';
      else if (transfer?.state === 'waiting') {
        state = peers > 0 && !searchedOut.has(ref.sha256) ? 'fetching' : 'offline';
      } else if (evicted.has(ref.sha256)) state = 'not-kept';
      else state = 'load';

      const params = { name: ref.name, author };
      let label: string;
      let caption = '';
      switch (state) {
        case 'ready':
          label = this.paneCopy.format(sh.imageOpenLabel, params);
          break;
        case 'load':
          label = this.paneCopy.format(sh.imageLoadLabel, params);
          caption = sh.imageLoad;
          break;
        default: {
          const note =
            state === 'fetching'
              ? rows.attachmentFetching
              : state === 'offline'
                ? rows.attachmentWaitingOffline
                : state === 'damaged'
                  ? rows.attachmentDamaged
                  : evictedNote;
          label = this.paneCopy.format(sh.imageStateLabel, { ...params, state: note });
          caption =
            state === 'fetching'
              ? rows.attachmentFetching
              : state === 'offline'
                ? sh.imageOffline
                : state === 'damaged'
                  ? sh.imageRetrying
                  : sh.imageNotKept;
        }
      }
      return { ref, messageId: entry.messageId, author, state, url: view?.url ?? null, progress, label, caption };
    });
  });

  /**
   * The pictures this device holds, in the grid's order: what the viewer steps through. It follows the room while the
   * viewer is open, so an image whose message is retracted, or that this device no longer holds, leaves it.
   */
  private readonly gallery = computed<readonly ImageViewerItem[]>(
    () =>
      this.tiles()
        .filter(tile => tile.state === 'ready' && tile.url)
        .map(tile => ({
          url: tile.url ?? '',
          name: tile.ref.name,
          size: tile.ref.size,
          width: tile.ref.width,
          height: tile.ref.height,
          author: tile.author,
          messageId: tile.messageId,
          key: tile.ref.sha256,
        })),
    { equal: sameGallery }
  );

  constructor() {
    const destroyRef = inject(DestroyRef);
    destroyRef.onDestroy(() => {
      this.clearSearch();
    });

    // A device that joins may have what the others did not: every wanted image is looked for again.
    let lastPeers = -1;
    effect(() => {
      const peers = this.connectedCount();
      const files = this.filesStore?.files() ?? {};
      const entries = this.entries();
      untracked(() => {
        if (peers !== lastPeers) {
          lastPeers = peers;
          this.clearSearch();
        }
        const waiting = new Set<string>();
        if (peers > 0) {
          for (const entry of entries) {
            const view = Object.hasOwn(files, entry.ref.sha256) ? files[entry.ref.sha256] : undefined;
            if (!view?.url && view?.transfer?.state === 'waiting') waiting.add(entry.ref.sha256);
          }
        }
        for (const [sha, cancel] of this.searchTimers) {
          if (waiting.has(sha)) continue;
          cancel();
          this.searchTimers.delete(sha);
        }
        const out = this.searchedOut();
        if ([...out].some(sha => !waiting.has(sha))) {
          this.searchedOut.set(new Set([...out].filter(sha => waiting.has(sha))));
        }
        for (const sha of waiting) {
          if (this.searchTimers.has(sha) || this.searchedOut().has(sha)) continue;
          this.searchTimers.set(
            sha,
            scheduleTimeout(() => {
              this.searchTimers.delete(sha);
              this.searchedOut.update(set => new Set(set).add(sha));
            }, IMAGE_SEARCH_MS)
          );
        }
      });
    });
  }

  private clearSearch(): void {
    for (const cancel of this.searchTimers.values()) cancel();
    this.searchTimers.clear();
    if (this.searchedOut().size > 0) this.searchedOut.set(new Set());
  }

  /** Asks the room's devices for an image this device does not fetch by itself. */
  protected load(tile: SharedImageTile): void {
    void this.filesStore?.requestFile(tile.ref.sha256).catch(() => undefined);
  }

  protected open(tile: SharedImageTile): void {
    const gallery = this.gallery();
    const start = gallery.findIndex(item => item.key === tile.ref.sha256);
    if (start < 0) return;
    const rows = this.rows();
    const ref = this.dialogs.open<ImageViewerDialog, ImageViewerData, ImageViewerResult>(ImageViewerDialog, {
      data: {
        ...gallery[start],
        gallery,
        live: this.gallery,
        start,
        fitLabel: rows.attachmentFit,
        widthLabel: rows.attachmentWidth,
        actualLabel: rows.attachmentActual,
        downloadLabel: rows.attachmentDownload,
        showMessageLabel: this.t().roomDetails.shared.imageShowMessage,
      },
      size: 'viewer',
      presentation: 'dialog',
      labelledBy: 'mr-image-viewer-title',
    });
    void ref.afterClosed().then(result => {
      if (result?.showMessage) this.showMessage.emit(result.showMessage);
    });
  }
}
