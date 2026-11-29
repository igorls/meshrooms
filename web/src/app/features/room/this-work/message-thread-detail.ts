import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
} from '@angular/core';
import { formatMessageThreadId, shortThreadLabel } from '@domain/browser/work-threads';
import type { Participant } from '@domain/room';
import type { MessageRowView } from '../../../data-plane/protocol.model';
import { RoomStore } from '../../../state/room/room-store';
import { TimelineStore } from '../../../state/room/timeline-store';
import { Avatar, type MemberView } from '../../../ui/avatar/avatar';
import { Button } from '../../../ui/button/button';
import { Markdown } from '../../../ui/markdown/markdown';
import { TimeAgo } from '../../../ui/time-ago/time-ago';
import { PaneCopy } from '../side-pane/shared/shared';
import { WorkGlyph } from './work-glyph';
import { WorkThread } from './work-thread';

@Component({
  selector: 'mr-message-thread-detail',
  imports: [Avatar, Button, Markdown, TimeAgo, WorkGlyph, WorkThread],
  templateUrl: './message-thread-detail.html',
  styleUrl: './message-thread-detail.css',
})
export class MessageThreadDetail {
  private readonly paneCopy = inject(PaneCopy);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly roomStore = inject(RoomStore, { optional: true });
  private readonly timelineStore = inject(TimelineStore, { optional: true });

  protected readonly t = this.paneCopy.text;

  readonly messageId = input.required<string>();
  readonly disabled = input<boolean>(false);
  readonly avatarUrls = input<Readonly<Record<string, string>>>({});

  readonly showInConversation = output<string>();

  protected readonly threadId = computed(() => formatMessageThreadId(this.messageId()));

  protected readonly viewerId = computed(() => this.roomStore?.memberId());

  protected readonly participants = computed<readonly Pick<Participant, 'id' | 'name' | 'role'>[]>(() =>
    (this.roomStore?.members() ?? []).map(m => ({ id: m.id, name: m.name, role: m.role ?? 'human' }))
  );

  protected readonly rootMessage = computed<MessageRowView | null>(() => {
    const store = this.timelineStore;
    if (!store) return null;
    const key = store.resolveRowKey(this.messageId());
    if (!key) return null;
    const row = store.maybeRow(key)?.();
    return row?.kind === 'message' ? row : null;
  });

  protected readonly rootAuthor = computed(() => {
    const root = this.rootMessage();
    if (!root) return '';
    return root.authorKnown && root.authorName ? root.authorName : this.t().thisWork.formerMember;
  });

  protected readonly rootAvatar = computed<MemberView | null>(() => {
    const root = this.rootMessage();
    if (!root) return null;
    const urls = this.avatarUrls();
    const avatarUrl = Object.prototype.hasOwnProperty.call(urls, root.memberId)
      ? urls[root.memberId]
      : null;
    return {
      id: root.memberId,
      name: this.rootAuthor(),
      role: root.authorRole,
      avatarHash: root.authorAvatar,
      avatarUrl,
    };
  });

  protected readonly fallbackHeading = computed(() =>
    this.paneCopy.format(this.t().thisWork.messageThreadMissing, {
      label: shortThreadLabel(this.threadId()),
    })
  );

  private lastFocusedId: string | null = null;

  constructor() {
    effect(() => {
      const id = this.messageId();
      if (this.lastFocusedId === id) return;
      this.lastFocusedId = id;
      afterNextRender(
        () => {
          const heading = this.host.nativeElement.querySelector<HTMLElement>('h3');
          if (!heading) return;
          heading.tabIndex = -1;
          heading.focus({ preventScroll: true });
        },
        { injector: this.injector }
      );
    });
  }
}
