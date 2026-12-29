import { Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import type { MessageRowView, ThreadSurface } from '../../../data-plane/protocol.model';
import { RoomStore } from '../../../state/room/room-store';
import { ThreadStore } from '../../../state/room/thread-store';
import { Avatar, type MemberView } from '../../../ui/avatar/avatar';
import { Copy } from '../../../platform/i18n/copy';
import { ComposerCore } from '../../../ui/composer-core/composer-core';
import type {
  MentionOptionLabels,
  MentionParticipant,
} from '../../../ui/mention-autocomplete/mention-autocomplete.model';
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
  imports: [Avatar, ComposerCore, Markdown, Notice, SegmentedToggle, TimeAgo],
  templateUrl: './work-thread.html',
  styleUrl: './work-thread.css',
})
export class WorkThread {
  private readonly paneCopy = inject(PaneCopy);
  private readonly ids = inject(IdFactory);
  private readonly roomStore = inject(RoomStore, { optional: true });
  private readonly threadStore = inject(ThreadStore, { optional: true });

  protected readonly t = this.paneCopy.text;
  protected readonly roomText = inject(Copy).select('room');
  protected readonly headingId = this.ids.next('mr-work-thread-heading');

  readonly threadId = input.required<string>();
  /** The message a message thread hangs from, as the panel shows it; null when the panel can't show it. */
  readonly anchor = input<Pick<MessageRowView, 'id' | 'memberId' | 'retracted'> | null>(null);
  /** Whom a task thread's work is for. */
  readonly assigneeId = input<string | undefined>(undefined);
  readonly disabled = input<boolean>(false);
  readonly avatarUrls = input<Readonly<Record<string, string>>>({});

  protected readonly draft = signal('');
  protected readonly surface = signal<ThreadSurface>('thread');
  protected readonly sending = signal(false);
  protected readonly sendError = signal<string | null>(null);

  protected readonly viewerId = computed(() => this.roomStore?.memberId());

  /** The room's people and agents, as the room's own composer offers them after an @. */
  protected readonly participants = computed<readonly MentionParticipant[]>(() =>
    (this.roomStore?.members() ?? []).map(m => ({
      id: m.id,
      name: m.name,
      role: m.role ?? 'human',
      ...(m.operatorId ? { operatorId: m.operatorId } : {}),
    }))
  );

  protected readonly mentionLabels = computed<MentionOptionLabels>(() => {
    const c = this.roomText().composer;
    return {
      agent: c.mentionAgent,
      human: c.mentionHuman,
      yours: c.mentionYours,
      allAgentsTemplate: c.mentionAllAgents,
    };
  });

  /**
   * What a message written here answers: the thread's latest message from someone else, or the message the thread hangs
   * from while it is there and not the writer's own. A reply is what wakes an agent, so whoever spoke last in the thread
   * hears the answer without an @.
   */
  protected readonly replyTo = computed<string | undefined>(() => {
    const viewer = this.viewerId();
    const list = this.threadStore?.messagesFor(this.threadId()) ?? [];
    for (let i = list.length - 1; i >= 0; i--) {
      const row = list[i];
      if (!row.retracted && row.memberId !== viewer) return row.id;
    }
    const anchor = this.anchor();
    return anchor && !anchor.retracted && anchor.memberId !== viewer ? anchor.id : undefined;
  });

  /**
   * A task thread where nothing answers anyone yet starts its message with an @ for the task's assignee, as the room's
   * composer writes one, so the message reaches them and the writer sees whom it addresses (and can take the @ out).
   */
  protected readonly opening = computed(() => {
    const id = this.assigneeId();
    if (!id || id === this.viewerId() || this.replyTo()) return '';
    const name = this.roomStore?.members().find(m => m.id === id)?.name;
    return name ? `@${name} ` : '';
  });

  protected readonly messages = computed<readonly ThreadMessageItem[]>(() => {
    const list = this.threadStore?.messagesFor(this.threadId()) ?? [];
    const urls = this.avatarUrls();
    const tw = this.t().thisWork;

    return list.map(row => {
      const authorName = row.authorKnown && row.authorName ? row.authorName : tw.formerMember;
      const avatarUrl = Object.prototype.hasOwnProperty.call(urls, row.memberId)
        ? urls[row.memberId]
        : null;
      const surfaceBadge = row.surface === 'needs-human' || row.surface === 'outcome' ? row.surface : null;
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

  /** Whether a reply is written here (or on its way) that leaving the thread would lose. */
  readonly unsent = computed(() => {
    const draft = this.draft().trim();
    return this.sending() || (draft.length > 0 && draft !== this.opening().trim());
  });

  protected onDraftChange(value: string): void {
    this.draft.set(value);
    if (this.sendError()) this.sendError.set(null);
  }

  constructor() {
    // The @ goes into an empty box. Left untouched, it follows the task to a new assignee, and comes out once a reply
    // answers someone instead.
    let shown = '';
    effect(() => {
      const opening = this.opening();
      untracked(() => {
        const draft = this.draft();
        if ((shown && draft === shown) || (opening && !draft.trim())) this.draft.set(opening);
        shown = opening;
      });
    });
  }

  /**
   * The box empties as the message goes, as the room's composer does, so what is typed while it sends stays; a message
   * that fails comes back ahead of it.
   */
  protected async submit(): Promise<void> {
    const sendingText = this.draft();
    const text = sendingText.trim();
    if (!text || this.disabled() || this.sending() || !this.threadStore) return;
    const replyTo = this.replyTo();
    const opening = this.opening();
    this.sending.set(true);
    this.sendError.set(null);
    this.draft.set(opening);
    try {
      await this.threadStore.sendToThread(this.threadId(), text, this.surface(), replyTo ? { replyTo } : undefined);
      this.surface.set('thread');
    } catch (error) {
      this.draft.update(current =>
        current === opening || !current.trim() ? sendingText : `${sendingText}\n${current}`
      );
      this.sendError.set(this.paneCopy.errorMessage(error, this.t().thisWork.threadSendFailed));
    } finally {
      this.sending.set(false);
    }
  }
}
