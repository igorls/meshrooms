import { Component, computed, inject, input, signal } from '@angular/core';
import type { Participant } from '@domain/room';
import type { MessageRowView, ThreadSurface } from '../../../data-plane/protocol.model';
import { RoomStore } from '../../../state/room/room-store';
import { ThreadStore } from '../../../state/room/thread-store';
import { Avatar, type MemberView } from '../../../ui/avatar/avatar';
import { Button } from '../../../ui/button/button';
import { Icon } from '../../../ui/icon/icon';
import { Markdown } from '../../../ui/markdown/markdown';
import { Notice } from '../../../ui/notice/notice';
import {
  SegmentedToggle,
  type SegmentedToggleOption,
} from '../../../ui/segmented-toggle/segmented-toggle';
import { TimeAgo } from '../../../ui/time-ago/time-ago';
import { IdFactory } from '../../../ui/id-factory';
import { PaneCopy } from '../side-pane/shared/shared';

interface ThreadMessageItem {
  readonly row: MessageRowView;
  readonly authorName: string;
  readonly avatar: MemberView;
  readonly surfaceBadge: 'needs-human' | 'outcome' | null;
}

@Component({
  selector: 'mr-work-thread',
  imports: [Avatar, Button, Icon, Markdown, Notice, SegmentedToggle, TimeAgo],
  templateUrl: './work-thread.html',
  styleUrl: './work-thread.css',
})
export class WorkThread {
  private readonly paneCopy = inject(PaneCopy);
  private readonly ids = inject(IdFactory);
  private readonly roomStore = inject(RoomStore, { optional: true });
  private readonly threadStore = inject(ThreadStore, { optional: true });

  protected readonly t = this.paneCopy.text;
  protected readonly headingId = this.ids.next('mr-work-thread-heading');
  protected readonly inputId = this.ids.next('mr-work-thread-input');

  readonly threadId = input.required<string>();
  readonly disabled = input<boolean>(false);
  readonly avatarUrls = input<Readonly<Record<string, string>>>({});

  protected readonly draft = signal('');
  protected readonly surface = signal<ThreadSurface>('thread');
  protected readonly sending = signal(false);
  protected readonly sendError = signal<string | null>(null);

  protected readonly viewerId = computed(() => this.roomStore?.memberId());

  protected readonly participants = computed<readonly Pick<Participant, 'id' | 'name' | 'role'>[]>(() =>
    (this.roomStore?.members() ?? []).map(m => ({ id: m.id, name: m.name, role: m.role ?? 'human' }))
  );

  protected readonly messages = computed<readonly ThreadMessageItem[]>(() => {
    const list = this.threadStore?.messagesFor(this.threadId()) ?? [];
    const urls = this.avatarUrls();
    const tw = this.t().thisWork;

    return list.map(row => {
      const authorName = row.authorKnown && row.authorName ? row.authorName : tw.formerMember;
      const avatarUrl = Object.prototype.hasOwnProperty.call(urls, row.memberId)
        ? urls[row.memberId]
        : null;
      const surfaceBadge =
        row.surface === 'needs-human'
          ? 'needs-human'
          : row.surface === 'outcome'
            ? 'outcome'
            : null;
      return {
        row,
        authorName,
        avatar: {
          id: row.memberId,
          name: authorName,
          role: row.authorRole,
          avatarHash: row.authorAvatar,
          avatarUrl,
        },
        surfaceBadge,
      };
    });
  });

  protected readonly surfaceOptions = computed<readonly SegmentedToggleOption<ThreadSurface>[]>(() => {
    const tw = this.t().thisWork;
    const locked = this.disabled() || this.sending();
    return [
      { value: 'thread', label: tw.threadSurfaceThread, tone: 'default', disabled: locked },
      { value: 'needs-human', label: tw.threadSurfaceNeedsHuman, tone: 'doing', disabled: locked },
      { value: 'outcome', label: tw.threadSurfaceOutcome, tone: 'done', disabled: locked },
    ];
  });

  protected readonly canSend = computed(
    () => !this.disabled() && !this.sending() && this.draft().trim().length > 0 && Boolean(this.threadStore)
  );

  protected onDraftInput(event: Event): void {
    const target = event.target as HTMLTextAreaElement;
    this.draft.set(target.value);
    if (this.sendError()) this.sendError.set(null);
  }

  protected onKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void this.submit();
    }
  }

  protected async submit(event?: Event): Promise<void> {
    event?.preventDefault();
    const text = this.draft().trim();
    if (!text || this.disabled() || this.sending() || !this.threadStore) return;
    this.sending.set(true);
    this.sendError.set(null);
    try {
      await this.threadStore.sendToThread(this.threadId(), text, this.surface());
      this.draft.set('');
      this.surface.set('thread');
    } catch (error) {
      this.sendError.set(this.paneCopy.errorMessage(error, this.t().thisWork.threadSendFailed));
    } finally {
      this.sending.set(false);
    }
  }
}
