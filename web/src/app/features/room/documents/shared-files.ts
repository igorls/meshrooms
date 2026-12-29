import { Component, computed, inject, input, output, signal } from '@angular/core';
import { formatBytes } from '@domain/browser/attachments-view';
import { mentionedRepositories, repositoryFrom } from '@domain/browser/board';
import { displayKind, type AttachmentRef } from '@domain/browser/files';
import { MAX_REPOSITORIES } from '@domain/browser/protocol';
import { Button } from '../../../ui/button/button';
import { Chip } from '../../../ui/chip/chip';
import { FilesStore } from '../../../state/room/files-store';
import { ROOM_ID } from '../../../state/room/room-context';
import { RoomStore } from '../../../state/room/room-store';
import { TimelineStore } from '../../../state/room/timeline-store';
import { RoomCommands } from '../../../state/rooms/room-commands';
import { PaneCopy } from '../side-pane/shared/shared';
import { SharedImages } from './shared-images';

export interface SharedFileItem {
  readonly ref: AttachmentRef;
  readonly messageId: string;
  readonly authorName: string;
  readonly at: number;
  readonly thumbnailUrl: string | null;
  readonly isImage: boolean;
  readonly extension: string;
  readonly sizeLabel: string;
}

export interface SharedMessageSource {
  readonly id: string;
  readonly memberId: string;
  readonly authorName: string | null;
  readonly at: number;
  readonly text: string;
  readonly attachments: readonly AttachmentRef[];
  readonly retracted: boolean;
}

/** Files shown before the rest wait behind Show more. */
const FILES_PREVIEW = 5;

/** Under the room's documents: the images and files sent in the chat, and the repositories the room works on. */
@Component({
  selector: 'section[mrSharedFiles]',
  imports: [Button, Chip, SharedImages],
  templateUrl: './shared-files.html',
  styleUrl: './shared-files.css',
  host: {
    class: 'mr-shared-files',
  },
})
export class SharedFiles {
  private readonly paneCopy = inject(PaneCopy);
  private readonly roomStore = inject(RoomStore, { optional: true });
  private readonly filesStore = inject(FilesStore, { optional: true });
  private readonly timelineStore = inject(TimelineStore, { optional: true });
  private readonly commands = inject(RoomCommands, { optional: true });
  private readonly roomIdToken = inject(ROOM_ID, { optional: true }) ?? '';

  protected readonly t = this.paneCopy.text;
  protected readonly maxRepositories = MAX_REPOSITORIES;

  readonly roomIdInput = input<string | undefined>(undefined);
  readonly active = input<boolean>(true);
  /** What Files is being searched for: only the shared files that match are listed then. */
  readonly query = input<string>('');
  readonly messagesOverride = input<readonly SharedMessageSource[] | null>(null);

  readonly showMessage = output<string>();
  readonly notice = output<string>();

  protected readonly draft = signal('');
  protected readonly actionBusy = signal(false);

  protected readonly roomId = computed(() => this.roomIdInput() ?? this.roomIdToken);
  protected readonly members = computed(() => this.roomStore?.members() ?? []);
  protected readonly pinned = computed(() => this.roomStore?.repositories() ?? []);
  protected readonly filesMap = computed(() => this.filesStore?.files() ?? {});
  protected readonly viewerId = computed(() => this.roomStore?.memberId());

  protected readonly viewerIsAgent = computed(() => {
    const id = this.viewerId();
    return !!id && this.members().find(m => m.id === id)?.role === 'agent';
  });

  protected readonly busy = computed(
    () => this.actionBusy() || (this.roomStore?.busy() ?? false) || (this.commands?.busy() ?? false)
  );

  protected readonly parsedDraftRepo = computed(() => repositoryFrom(this.draft()) ?? null);

  private readonly loadedMessages = computed<readonly SharedMessageSource[]>(() => {
    const explicit = this.messagesOverride();
    if (explicit) return explicit;
    if (!this.timelineStore) return [];
    const keys = this.timelineStore.keys();
    const out: SharedMessageSource[] = [];
    for (const key of keys) {
      const row = this.timelineStore.maybeRow(key)?.();
      if (row && row.kind === 'message') {
        out.push({
          id: row.id,
          memberId: row.memberId,
          authorName: row.authorName,
          at: row.at,
          text: row.text,
          attachments: row.attachments,
          retracted: row.retracted,
        });
      }
    }
    return out;
  });

  protected readonly sharedFiles = computed<readonly SharedFileItem[]>(() => {
    const names = new Map(this.members().map(m => [m.id, m.name]));
    const messages = [...this.loadedMessages()].sort((a, b) => a.at - b.at);
    const seen = new Set<string>();
    const filesMap = this.filesMap();
    const former = this.t().thisWork.formerMember;
    const out: SharedFileItem[] = [];

    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg.retracted) continue;
      for (const ref of msg.attachments) {
        if (seen.has(ref.sha256)) continue;
        seen.add(ref.sha256);
        const view = filesMap[ref.sha256] as (typeof filesMap)[string] | undefined;
        const isImage = !!view?.url && displayKind(ref, view.type) === 'image';
        const parts = ref.name.split('.');
        const ext = parts.length > 1 ? parts[parts.length - 1].slice(0, 4).toUpperCase() : 'FILE';
        out.push({
          ref,
          messageId: msg.id,
          authorName: msg.authorName ?? names.get(msg.memberId) ?? former,
          at: msg.at,
          thumbnailUrl: view?.url ?? null,
          isImage,
          extension: ext,
          sizeLabel: formatBytes(ref.size),
        });
        if (out.length >= 40) return out;
      }
    }
    return out;
  });

  protected readonly allFiles = signal(false);
  protected readonly searching = computed(() => this.query().trim().length > 0);
  private readonly matchingFiles = computed(() => {
    const query = this.query().trim().toLowerCase();
    return query ? this.sharedFiles().filter(item => item.ref.name.toLowerCase().includes(query)) : this.sharedFiles();
  });
  protected readonly fileCount = computed(() => this.matchingFiles().length);
  protected readonly moreFiles = computed(() => (this.searching() ? 0 : this.fileCount() - FILES_PREVIEW));
  protected readonly shownFiles = computed(() =>
    this.moreFiles() > 0 && !this.allFiles() ? this.matchingFiles().slice(0, FILES_PREVIEW) : this.matchingFiles()
  );
  protected readonly moreLabel = computed(() =>
    this.allFiles()
      ? this.t().work.showFewer
      : this.paneCopy.format(this.t().work.showMore, { n: this.moreFiles() })
  );

  protected readonly mentionedRepos = computed(() => {
    if (!this.active()) return [];
    const pinnedSet = this.pinned();
    const texts = [...this.loadedMessages()]
      .sort((a, b) => a.at - b.at)
      .map(m => m.text);
    return mentionedRepositories(texts).filter(
      repo => !pinnedSet.some(p => p.toLowerCase() === repo.toLowerCase())
    );
  });

  protected fileMeta(item: SharedFileItem): string {
    return this.paneCopy.format(this.t().roomSettings.shared.fileMeta, {
      size: item.sizeLabel,
      author: item.authorName,
    });
  }

  protected unpinLabel(repo: string): string {
    return this.paneCopy.format(this.t().roomSettings.shared.unpinAriaLabel, { repo });
  }

  protected pinChipLabel(repo: string): string {
    return this.paneCopy.format(this.t().roomSettings.shared.pinChip, { repo });
  }

  protected onDraftInput(event: Event): void {
    this.draft.set((event.target as HTMLInputElement).value);
  }

  protected async onSubmitRepo(event: Event): Promise<void> {
    event.preventDefault();
    const repo = this.parsedDraftRepo();
    if (!repo) return;
    await this.pinRepository({ pin: repo });
  }

  protected async pinRepository(change: { readonly pin: string } | { readonly unpin: string }): Promise<void> {
    if (this.actionBusy()) return;
    this.actionBusy.set(true);
    this.roomStore?.setError(null);
    try {
      await this.commands?.updateRepositories(this.roomId(), change);
      const name = 'pin' in change ? change.pin : change.unpin;
      if ('pin' in change) {
        this.draft.set('');
      }
      const sh = this.t().roomSettings.shared;
      const msg = this.paneCopy.format('pin' in change ? sh.pinnedNotice : sh.unpinnedNotice, {
        repo: name,
      });
      this.roomStore?.setNotice(msg);
      this.notice.emit(msg);
    } catch (error) {
      this.roomStore?.setError(error);
    } finally {
      this.actionBusy.set(false);
    }
  }
}
