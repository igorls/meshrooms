import { DOCUMENT } from '@angular/common';
import {
  Component,
  DestroyRef,
  ElementRef,
  Signal,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  untracked,
} from '@angular/core';
import type { BrowserMember } from '@domain/browser/protocol';
import { REACTION_EMOJI, type ReactionEmoji } from '@domain/browser/reactions';
import { formatMessageThreadId, shortThreadLabel } from '@domain/browser/work-threads';
import type { Task } from '@domain/collab';
import type { Participant } from '@domain/room';
import type { FilesDelta, ReactionChipView, TimelineRowView, TopicCuratedView } from '../../../data-plane/protocol.model';
import { Copy } from '../../../platform/i18n/copy';
import { Formatters } from '../../../platform/i18n/formatters';
import { AgentMark } from '../../../ui/agent-mark/agent-mark';
import { agentMarkFor } from '../../../ui/agent-mark/agent-marks';
import { Attachments } from '../../../ui/attachments/attachments';
import { DirectOffers } from '../direct/direct';
import { DeferError } from '../../../boot/defer-error';
import type { AttachmentView } from '../../../ui/attachments/attachments.model';
import { buildAttachmentViews } from './attachment-views';
import { MessageCards } from './card/message-cards';
import { isHtmlPreview } from './card/card-model';
import { attachMessageGestures } from './message-gestures';
import { Avatar } from '../../../ui/avatar/avatar';
import type { MemberView } from '../../../ui/avatar/avatar.model';
import { CompanyBadge } from '../../../ui/company-badge/company-badge';
import { Button } from '../../../ui/button/button';
import { Icon } from '../../../ui/icon/icon';
import { Popover } from '../../../ui/popover/popover';
import { InlineConfirm } from '../../../ui/inline-confirm/inline-confirm';
import { Markdown } from '../../../ui/markdown/markdown';
import { ReactionSeen } from '../../../state/prefs/reaction-seen';
import { ReactionChip, type ReactionOwed } from '../../../ui/reaction-chip/reaction-chip';
import { reactionLandings } from '../../../ui/reaction-chip/reaction-landings';
import { ReactionPicker } from '../../../ui/reaction-picker/reaction-picker';
import { TimeAgo } from '../../../ui/time-ago/time-ago';
import { TopicStore } from '../../../state/room/topic-store';
import { TopicBadge } from '../topics/topics';
import { reactionsOwed } from './reaction-owed';
import { RoomAvatarUrls } from './room-avatar-urls';
import { RoomImages } from '../room-images';
import { ThreadPill } from './thread-pill';
import { Tooltip } from '../../../ui/tooltip/tooltip';

export type MessageRowData = Extract<TimelineRowView, { readonly kind: 'message' }>;

const EMPTY_ATTACHMENTS: readonly AttachmentView[] = [];

interface ReactionButtonView {
  readonly chip: ReactionChipView;
  readonly count: number;
  readonly mine: boolean;
  readonly owed: readonly ReactionOwed[];
  readonly tooltip: string;
  readonly ariaLabel: string;
}

@Component({
  selector: 'article[mrMessageRow]',
  imports: [AgentMark, Avatar, Button, MessageCards, CompanyBadge, DeferError, Icon, InlineConfirm, Markdown, Attachments, DirectOffers, Popover, ReactionChip, ReactionPicker, ThreadPill, TimeAgo, TopicBadge, Tooltip],
  templateUrl: './message-row.html',
  styleUrl: './message-row.css',
  host: {
    class: 'mr-message',
    '[class.mr-message--continuation]': 'row().continuation',
    '[class.mr-message--for-you]': 'row().forYou',
    '[class.mr-message--agent]': 'row().authorRole === "agent"',
    '[class.mr-message--highlighted]': 'highlighted()',
    '[class.is-action-active]': 'pickerOpen() || confirmingDelete()',
    '[class.is-held]': 'sheetOpen()',
    '(contextmenu)': 'onContextMenu($event)',
    '(pointerenter)': 'revealHeaderPicker()',
    '(focusin)': 'revealHeaderPicker()',
    // Focusable without joining the tab order: a tap on a touch screen focuses the message, which shows its actions.
    tabindex: '-1',
    '[attr.id]': 'domId()',
    '[attr.data-anchor-msg]': 'row().id',
    '[attr.aria-label]': 'articleAriaLabel()',
    '[attr.aria-posinset]': 'posInSet()',
    '[attr.aria-setsize]': 'setSize()',
  },
})
export class MessageRow {
  private readonly doc = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly copy = inject(Copy);
  private readonly formatters = inject(Formatters);
  private readonly avatarUrls = inject(RoomAvatarUrls, { optional: true });
  private readonly roomImages = inject(RoomImages, { optional: true });
  /** Absent outside a room page, as in tests. */
  protected readonly topics = inject(TopicStore, { optional: true });
  /** The row's topic, unless the conversation already shows only that topic. */
  protected readonly shownTopic = computed(() => {
    const tag = this.row().topicTag;
    return tag && tag !== this.topics?.activeTopic() ? tag : null;
  });

  protected readonly text = this.copy.select('room');

  readonly row = input.required<MessageRowData>();
  readonly roomId = input<string>('');
  readonly posInSet = input<number | null>(null);
  readonly setSize = input<number | null>(null);
  readonly members = input<readonly BrowserMember[]>([]);
  readonly participants = input<readonly Pick<Participant, 'id' | 'name' | 'role'>[]>([]);
  readonly viewerId = input<string | undefined>(undefined);
  readonly admitted = input<boolean>(true);
  readonly busy = input<boolean>(false);
  readonly highlighted = input<boolean>(false);
  readonly highlightQuery = input<string>('');
  readonly connectedCount = input<number>(0);
  readonly files = input<FilesDelta['files']>({});
  readonly evicted = input<ReadonlySet<string>>(new Set());
  readonly tasks = input<readonly Task[]>([]);
  readonly undoPending = input<boolean>(false);
  /** An agent's message unfolded from its one line in Humans & Outcomes: it shows Hide, to fold it back. */
  readonly collapsible = input<boolean>(false);

  readonly reply = output<string>();
  readonly react = output<{ readonly messageId: string; readonly emoji: ReactionEmoji }>();
  readonly retract = output<string>();
  readonly jumpToMessage = output<string>();
  readonly fetchFile = output<string>();
  readonly openThread = output<string>();
  readonly openTask = output<string>();
  readonly undoTopic = output<Pick<TopicCuratedView, 'scope' | 'key'>>();
  readonly interactionChange = output<boolean>();
  /** Fold the message back to its one line (only when collapsible). */
  readonly collapse = output<string>();

  protected readonly pickerOpen = signal(false);
  protected readonly confirmingDelete = signal(false);
  private readonly headerPickerRevealed = linkedSignal({
    source: () => this.row().key,
    computation: () => false,
  });
  protected readonly showHeaderPicker = computed(() => this.headerPickerRevealed() || this.pickerOpen());

  /** The message's actions as a sheet, opened by a long press on a touch screen. Built on the first press, not per row. */
  protected readonly sheetBuilt = signal(false);
  protected readonly sheetOpen = signal(false);
  protected readonly sheetEmoji = REACTION_EMOJI;
  protected readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private lastTouchAt = 0;

  private readonly acquiredAvatarUrl = signal<Signal<string | null> | null>(null);

  protected readonly domId = computed(() => {
    const r = this.row();
    return r.isCanonical
      ? `message-${r.id}`
      : `message-${r.deviceId.slice(0, 12)}-${r.id}`;
  });

  protected readonly authorLabel = computed(() => {
    const r = this.row();
    return r.authorKnown && r.authorName ? r.authorName : this.text().rows.formerMember;
  });

  protected readonly hideLabel = computed(() =>
    this.copy.format(this.text().rows.agentLineHideAria, { author: this.authorLabel() })
  );

  protected readonly operatorLabel = computed(() => {
    const r = this.row();
    if (r.authorRole !== 'agent' || !r.operatorId) return null;
    if (this.viewerId() && r.operatorId === this.viewerId()) {
      return this.text().rows.you;
    }
    return r.operatorName || this.text().rows.formerMemberLower;
  });

  protected readonly forOperatorText = computed(() => {
    const op = this.operatorLabel();
    return op ? this.copy.format(this.text().rows.forOperator, { operator: op }) : '';
  });

  /** The agent app's mark beside its name, when the app is one Meshrooms knows. */
  protected readonly harnessMark = computed(() => agentMarkFor(this.row().harnessLabel));

  protected readonly agentRoleTitle = computed(() => {
    const rt = this.row().runtimeLabel;
    if (!rt) return this.text().rows.agentRoleTitle;
    return this.copy.format(this.text().rows.agentRuntimeTitle, { runtime: rt });
  });

  protected readonly articleAriaLabel = computed(() => {
    const r = this.row();
    const formattedTime = this.formatters.current().time.format(r.at);
    return this.copy.format(this.text().rows.messageAriaLabel, {
      author: this.authorLabel(),
      time: formattedTime,
    });
  });

  protected readonly avatarMember = computed<MemberView>(() => {
    const r = this.row();
    const urlSig = this.acquiredAvatarUrl();
    return {
      id: r.memberId,
      name: this.authorLabel(),
      role: r.authorRole,
      avatarHash: r.authorAvatar,
      avatarUrl: urlSig ? urlSig() : null,
    };
  });

  protected readonly replyActionAria = computed(() => {
    const r = this.row();
    const rows = this.text().rows;
    return r.ownDevice
      ? rows.replyAriaSelf
      : this.copy.format(rows.replyAriaOther, { author: this.authorLabel() });
  });

  protected readonly threadActionAria = computed(() => {
    const r = this.row();
    const rows = this.text().rows;
    return r.ownDevice
      ? rows.threadActionAriaSelf
      : this.copy.format(rows.threadActionAriaOther, { author: this.authorLabel() });
  });

  protected readonly canStartThread = computed(() => {
    const r = this.row();
    return !r.retracted && r.isCanonical && this.admitted() && !r.threadId;
  });

  protected readonly viewerIsHuman = computed(() => {
    const vId = this.viewerId();
    if (!vId) return false;
    const viewer = this.members().find(m => m.id === vId);
    return viewer ? (viewer.role ?? 'human') === 'human' : false;
  });

  protected readonly canUndoTopic = computed(() =>
    Boolean(
      this.row().topicCurated &&
        !this.row().retracted &&
        this.admitted() &&
        this.viewerIsHuman()
    )
  );

  protected readonly undoTopicTitle = computed(() => {
    const curated = this.row().topicCurated;
    const rows = this.text().rows;
    if (curated?.scope === 'merge') {
      return curated.byName
        ? this.copy.format(rows.topicUndoMergeTitle, { curator: curated.byName })
        : rows.topicUndoMergeTitleFallback;
    }
    return curated?.byName
      ? this.copy.format(rows.topicUndoTitle, { curator: curated.byName })
      : rows.topicUndoTitleFallback;
  });

  protected readonly undoTopicAria = computed(() => {
    const curated = this.row().topicCurated;
    const rows = this.text().rows;
    return curated?.byName
      ? this.copy.format(rows.topicUndoAria, { curator: curated.byName })
      : rows.topicUndoAriaFallback;
  });

  protected readonly showThreadEyebrow = computed(() => {
    const r = this.row();
    return r.surface === 'needs-human' || Boolean(r.threadContext?.missingRoot);
  });

  protected readonly threadContextLabel = computed(() => {
    const r = this.row();
    const ctx = r.threadContext;
    if (ctx?.rootLabel) return ctx.rootLabel;
    if (r.threadId) {
      return this.copy.format(this.text().rows.threadMissingRoot, {
        label: shortThreadLabel(r.threadId),
      });
    }
    return '';
  });

  protected readonly canOpenThreadContext = computed(() => {
    const ctx = this.row().threadContext;
    return Boolean(ctx && ctx.kind !== 'unknown');
  });

  protected readonly reactActionAria = computed(() => {
    const r = this.row();
    const rows = this.text().rows;
    return r.ownDevice
      ? rows.reactAriaSelf
      : this.copy.format(rows.reactAriaOther, { author: this.authorLabel() });
  });

  protected readonly replyPrefix = computed(() => {
    const replyTo = this.row().replyTo;
    if (!replyTo || !replyTo.resolved) return null;
    const rows = this.text().rows;
    const author = replyTo.authorKnown && replyTo.authorName ? replyTo.authorName : rows.formerMember;
    const rawQuote = replyTo.retracted
      ? rows.deletedReplyQuote
      : replyTo.text || replyTo.attachmentNames.join(', ');
    const quote = rawQuote.length > 120 ? `${rawQuote.slice(0, 120)}\u2026` : rawQuote;
    return { author, quote };
  });

  protected readonly attachmentItems = computed<readonly AttachmentView[]>(() => {
    const r = this.row();
    if (r.attachments.length === 0) return EMPTY_ATTACHMENTS;
    return buildAttachmentViews({
      attachments: r.attachments,
      files: this.files(),
      evicted: this.evicted(),
      connectedCount: this.connectedCount(),
      isLocal: r.receipts.isLocal,
      copy: this.text().rows,
      format: (template, params) => this.copy.format(template, params),
    });
  });

  protected readonly hasCardAttachment = computed(() => {
    const row = this.row();
    return !row.retracted && row.attachments.length > 0 && (!!row.card || row.attachments.some(isHtmlPreview));
  });

  private readonly reactionSeen = inject(ReactionSeen);
  private readonly landings = linkedSignal({ source: this.row, computation: reactionLandings });

  protected readonly reactionButtons = computed<readonly ReactionButtonView[]>(() => {
    const r = this.row();
    if (r.reactions.length === 0) return [];
    const vId = this.viewerId();
    const rows = this.text().rows;
    const members = this.members();
    const memberMap = new Map(members.map(m => [m.id, m.name]));
    const landings = this.landings();
    const roomId = this.roomId();

    return r.reactions.map(chip => {
      const names = chip.memberIds
        .map(id => (vId && id === vId ? rows.you : memberMap.get(id) ?? rows.formerMember))
        .join(', ');
      const count = chip.memberIds.length;
      return {
        chip,
        count,
        mine: chip.reacted,
        owed: reactionsOwed({
          roomId,
          message: r,
          chip,
          landing: landings.get(chip.emoji),
          members,
          viewerId: vId,
          seen: this.reactionSeen,
        }),
        tooltip: names,
        ariaLabel: this.copy.format(
          chip.reacted ? rows.reactChipAriaRemove : rows.reactChipAriaAdd,
          { emoji: chip.emoji, count }
        ),
      };
    });
  });

  protected readonly receiptLabel = computed(() => {
    const rec = this.row().receipts;
    if (!rec.show) return '';
    const rows = this.text().rows;
    if (rec.total > 0) {
      return this.copy.format(rows.receiptStored, {
        delivered: rec.delivered,
        total: rec.total,
      });
    }
    return rec.isLocal ? rows.receiptLocal : rows.receiptBrowser;
  });

  constructor() {
    effect(onCleanup => {
      const r = this.row();
      const rId = this.roomId();
      if (r.continuation || !r.authorAvatar || !rId || !this.avatarUrls) {
        this.acquiredAvatarUrl.set(null);
        return;
      }
      const sig = this.avatarUrls.acquire(rId, r.memberId, r.authorAvatar);
      this.acquiredAvatarUrl.set(sig);
      const memberId = r.memberId;
      const hash = r.authorAvatar;
      onCleanup(() => {
        this.avatarUrls?.release(rId, memberId, hash);
      });
    });

    afterNextRender(() => {
      const win = this.doc.defaultView;
      const isCoarsePointer = Boolean(
        win && typeof win.matchMedia === 'function' && win.matchMedia('(pointer: coarse)').matches
      );
      if (!isCoarsePointer) return;

      const row = this.host.nativeElement;
      const stamp = (): void => {
        this.lastTouchAt = performance.now();
      };
      row.addEventListener('touchstart', stamp, { passive: true });
      const detach = attachMessageGestures(row, {
        swipe: (offset, armed) => {
          row.style.setProperty('--swipe-x', `${String(Math.round(offset))}px`);
          row.classList.add('is-swiping');
          if (armed && !row.classList.contains('is-swipe-armed')) this.buzz(8);
          row.classList.toggle('is-swipe-armed', armed);
        },
        swipeEnd: commit => {
          row.classList.remove('is-swiping', 'is-swipe-armed');
          row.style.removeProperty('--swipe-x');
          if (commit && this.canReply()) this.reply.emit(this.row().id);
        },
        longPress: () => {
          this.openSheet();
        },
      });
      this.destroyRef.onDestroy(() => {
        row.removeEventListener('touchstart', stamp);
        detach();
      });
    });

    effect(() => {
      const active = this.pickerOpen() || this.confirmingDelete() || this.sheetOpen();
      untracked(() => {
        this.interactionChange.emit(active);
      });
    });

    if (typeof MR_PERF_HOOKS !== 'undefined' && MR_PERF_HOOKS) {
      effect(() => {
        const r = this.row();
        const win = this.doc.defaultView as
          | (Window & { __mrPerf?: { rowRenders?: Record<string, number> } })
          | null;
        if (!win) return;
        const perf = (win.__mrPerf ??= {});
        const map = (perf.rowRenders ??= {});
        map[r.key] = (map[r.key] ?? 0) + 1;
      });
    }
  }

  private lastPickerReaction: { emoji: ReactionEmoji; at: number } | null = null;

  protected revealHeaderPicker(): void {
    if (!this.headerPickerRevealed()) {
      this.headerPickerRevealed.set(true);
    }
  }

  protected onPickerOpenChange(open: boolean): void {
    this.pickerOpen.set(open);
  }

  protected onPickReaction(emoji: ReactionEmoji): void {
    const now = performance.now();
    if (
      !this.pickerOpen() &&
      this.lastPickerReaction?.emoji === emoji &&
      now - this.lastPickerReaction.at < 250
    ) {
      return;
    }
    this.lastPickerReaction = { emoji, at: now };
    this.pickerOpen.set(false);
    this.react.emit({ messageId: this.row().id, emoji });
  }

  protected onToggleReactionChip(emoji: ReactionEmoji): void {
    this.react.emit({ messageId: this.row().id, emoji });
  }

  /** The reader has now seen these land; this device will not play them again. */
  protected onReactionsLanded(emoji: ReactionEmoji, landed: readonly ReactionOwed[]): void {
    const row = this.row();
    const others = landed.filter(o => !o.self).map(o => o.memberId);
    this.reactionSeen.mark(this.roomId(), row.id, row.at, emoji, others);
  }

  /** Whether this message can be answered at all: it stands, it is the room's copy, and the viewer is in the room. */
  protected readonly canReply = computed(() => {
    const r = this.row();
    return !r.retracted && r.isCanonical && this.admitted();
  });

  /** A long press: the actions rise as a sheet. Nothing opens for a message that offers no action. */
  private openSheet(): void {
    const r = this.row();
    if (r.retracted && !r.mine) return;
    this.buzz(10);
    this.sheetBuilt.set(true);
    this.sheetOpen.set(true);
  }

  /** A touch screen's own long-press menu would cover the sheet this row opens for the same press. */
  protected onContextMenu(event: Event): void {
    if (performance.now() - this.lastTouchAt < 1500) event.preventDefault();
  }

  protected closeSheet(): void {
    this.sheetOpen.set(false);
  }

  protected onSheetReact(emoji: ReactionEmoji): void {
    this.sheetOpen.set(false);
    this.react.emit({ messageId: this.row().id, emoji });
  }

  protected onSheetReply(): void {
    this.sheetOpen.set(false);
    this.reply.emit(this.row().id);
  }

  protected onSheetThread(): void {
    this.sheetOpen.set(false);
    this.onStartThread();
  }

  protected onSheetCopy(): void {
    this.sheetOpen.set(false);
    const nav = this.doc.defaultView?.navigator;
    // No clipboard outside a secure context: the action then does nothing rather than throw.
    if (nav && 'clipboard' in nav) void nav.clipboard.writeText(this.row().text).catch(() => undefined);
  }

  /** A short tap from the phone's motor where it has one (not iOS Safari): the gesture took. */
  private buzz(ms: number): void {
    const nav = this.doc.defaultView?.navigator;
    if (nav && 'vibrate' in nav) nav.vibrate(ms);
  }

  protected onSheetDelete(): void {
    this.sheetOpen.set(false);
    this.confirmingDelete.set(true);
  }

  protected toggleDeleteConfirm(): void {
    this.confirmingDelete.update(v => !v);
  }

  protected confirmRetract(): void {
    this.confirmingDelete.set(false);
    this.retract.emit(this.row().id);
  }

  protected cancelRetract(): void {
    this.confirmingDelete.set(false);
  }

  protected onOpenImage(image: AttachmentView): void {
    const { id, at, ownDevice } = this.row();
    const author = ownDevice ? this.text().rows.youSubject : this.authorLabel();
    this.roomImages?.openMessage({ id, at, author }, image.ref.id, this.attachmentItems());
  }

  protected onFetchAttachment(item: AttachmentView): void {
    this.fetchFile.emit(item.ref.sha256);
  }

  protected onStartThread(): void {
    this.openThread.emit(formatMessageThreadId(this.row().id));
  }

  protected onOpenThreadContext(): void {
    const tid = this.row().threadContext?.threadId ?? this.row().threadId;
    if (tid) this.openThread.emit(tid);
  }

  protected onUndoTopic(): void {
    if (this.busy() || this.undoPending()) return;
    const curated = this.row().topicCurated;
    if (curated) this.undoTopic.emit({ scope: curated.scope, key: curated.key });
  }
}
