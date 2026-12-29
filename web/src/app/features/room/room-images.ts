import { DOCUMENT } from '@angular/common';
import { Injectable, computed, effect, inject, type Signal } from '@angular/core';
import { displayKind, type AttachmentRef } from '@domain/browser/files';
import { LoadFailure } from '../../boot/load-failure';
import { Copy } from '../../platform/i18n/copy';
import { FilesStore } from '../../state/room/files-store';
import { RoomStore } from '../../state/room/room-store';
import type { AttachmentView } from '../../ui/attachments/attachments.model';
import { DialogService } from '../../ui/dialog/dialog';
import type {
  ImageViewerData,
  ImageViewerItem,
  ImageViewerResult,
  ImageViewerSet,
} from '../../ui/image-viewer/image-viewer';

const loadViewer = async () => (await import('../../ui/image-viewer/image-viewer')).ImageViewerDialog;

/** The same pictures in the same order: a transfer elsewhere in the room doesn't disturb an open viewer. */
export function sameImages(a: readonly ImageViewerItem[], b: readonly ImageViewerItem[]): boolean {
  return (
    a.length === b.length &&
    a.every((item, i) => {
      const other = b[i];
      return item.key === other.key && item.url === other.url && item.author === other.author && item.messageId === other.messageId;
    })
  );
}

const sameSets = (a: readonly ImageViewerSet[], b: readonly ImageViewerSet[]): boolean =>
  a.length === b.length && a.every((set, i) => set.key === b[i].key && sameImages(set.items, b[i].items));

/**
 * Opens a room's pictures in the viewer. From the conversation, the pictures of one message are stepped through
 * sideways and the messages before and after it up and down; from Work’s Files, sideways goes through the whole room.
 * What the person chooses there (answer the picture's message, or see it in the conversation) goes to the room page,
 * since the row that opened the viewer may have scrolled away by then.
 */
@Injectable()
export class RoomImages {
  private readonly doc = inject(DOCUMENT);
  private readonly copy = inject(Copy);
  private readonly dialogs = inject(DialogService);
  private readonly filesStore = inject(FilesStore);
  private readonly roomStore = inject(RoomStore);
  private readonly loadFailure = inject(LoadFailure);
  private readonly text = this.copy.select('room');

  /** What the room page does with a choice made in the viewer. */
  onChosen: (choice: ImageViewerResult) => void = () => undefined;

  private opening = false;

  /** The messages with pictures this device holds, oldest first, as the conversation runs. */
  private readonly messageSets = computed<readonly ImageViewerSet[]>(
    () => {
      const files = this.filesStore.files();
      return this.filesStore.imageMessages().flatMap(message => {
        const items = message.images.flatMap(ref => {
          const view = Object.hasOwn(files, ref.sha256) ? files[ref.sha256] : undefined;
          return view?.url && displayKind(ref, view.type) === 'image'
            ? [this.item(ref, view.url, ref.id, { ...message, author: this.author(message.authorId, message.authorName) })]
            : [];
        });
        return items.length > 0 ? [{ key: message.messageId, items }] : [];
      });
    },
    { equal: sameSets }
  );

  constructor() {
    // Once the room has a picture the viewer's code is fetched, so the first press opens it at once, offline too.
    effect(() => {
      if (this.filesStore.imageMessages().length === 0) return;
      // A failed load is told when a picture is pressed, not before.
      void loadViewer().catch(() => undefined);
    });
  }

  /** A person's own pictures are theirs on every device. */
  author(memberId: string, name: string | null): string {
    const rows = this.text().rows;
    return memberId === this.roomStore.memberId() ? rows.youSubject : (name ?? rows.formerMember);
  }

  item(
    ref: AttachmentRef,
    url: string,
    key: string,
    from: { readonly messageId: string; readonly author: string; readonly at: number }
  ): ImageViewerItem {
    const { name, size, width, height } = ref;
    return { key, url, name, size, width, height, author: from.author, at: from.at, messageId: from.messageId };
  }

  /** From the conversation: `shown` is what the row itself draws, for a message the room's list does not carry. */
  openMessage(
    message: { readonly id: string; readonly at: number; readonly author: string },
    imageId: string,
    shown: readonly AttachmentView[]
  ): void {
    const listed = this.messageSets().some(set => set.key === message.id && set.items.some(item => item.key === imageId));
    let sets: Signal<readonly ImageViewerSet[]> = this.messageSets;
    if (!listed) {
      const from = { messageId: message.id, author: message.author, at: message.at };
      const items = shown.flatMap(view =>
        view.displayKind === 'image' && view.url ? [this.item(view.ref, view.url, view.ref.id, from)] : []
      );
      sets = computed(() => [{ key: message.id, items }]);
    }
    void this.open(sets, { set: message.id, item: imageId });
  }

  /** From Work’s Files: every picture of the room, in the order its grid has them. */
  openRoom(items: Signal<readonly ImageViewerItem[]>, key: string): void {
    const sets = computed<readonly ImageViewerSet[]>(() => {
      const all = items();
      return all.length > 0 ? [{ key: 'room', items: all }] : [];
    });
    void this.open(sets, { set: 'room', item: key });
  }

  private async open(sets: ImageViewerData['sets'], start: ImageViewerData['start']): Promise<void> {
    if (this.opening) return;
    this.opening = true;
    let viewer: Awaited<ReturnType<typeof loadViewer>>;
    try {
      viewer = await loadViewer();
    } catch (err) {
      this.loadFailure.fromChunk(err);
      return;
    } finally {
      this.opening = false;
    }
    const ref = this.dialogs.open<InstanceType<typeof viewer>, ImageViewerData, ImageViewerResult>(viewer, {
      data: {
        sets,
        start,
        labels: this.text().imageViewer,
        canReply: this.roomStore.admitted,
        thumb: item => this.doc.querySelector<HTMLElement>(`[data-image="${item.key}"] > img`),
      },
      size: 'viewer',
      presentation: 'dialog',
      labelledBy: 'mr-image-viewer-title',
    });
    const chosen = await ref.afterClosed();
    if (chosen) this.onChosen(chosen);
  }
}
