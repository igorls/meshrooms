import { DOCUMENT } from '@angular/common';
import {
  Component,
  DestroyRef,
  Injector,
  Signal,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { agentActivities } from '@domain/browser/agent-presence';
import { MAX_TIME } from '@domain/browser/board';
import type { ReactionEmoji } from '@domain/browser/reactions';
import type { Task } from '@domain/collab';
import type { Participant } from '@domain/room';
import { DataBridge } from '../../../data-plane/data-bridge';
import { DATA_PLANE } from '../../../data-plane/data-plane';
import type { DataEvent, MessageRowView, TimelineRowView, TopicCuratedView } from '../../../data-plane/protocol.model';
import { Copy } from '../../../platform/i18n/copy';
import { ErrorCopy } from '../../../platform/i18n/error-copy';
import { Clock } from '../../../platform/clock';
import { BoardStore } from '../../../state/room/board-store';
import { FilesStore } from '../../../state/room/files-store';
import { PresenceStore } from '../../../state/room/presence-store';
import { RoomStore } from '../../../state/room/room-store';
import { TimelineStore } from '../../../state/room/timeline-store';
import { Button } from '../../../ui/button/button';
import { EmptyMushrooms } from '../../../ui/empty-mushrooms/empty-mushrooms';
import { EmptyState } from '../../../ui/empty-state/empty-state';
import { LayoutState } from '../../../platform/layout-state';
import { Delays } from '../../../platform/delays';
import { Timeline } from '../../../ui/timeline/timeline';
import { TimelineRowTemplate } from '../../../ui/timeline/timeline-row-template';
import { ClaimNoteRow } from './claim-note';
import { DayDivider } from './day-divider';
import { DecisionRow } from './decision-row';
import { EventsFoldRow } from './events-fold';
import { HistoryAnchor } from './history-anchor';
import { HistoryNoteRow } from './history-note';
import { MessageRow } from './message-row';
import { OutcomeCard } from './outcome-card';
import { AgentLine } from './agent-line';
import { RenameLineRow } from './rename-line';
import { RoomRenameLine } from './room-rename-line';
import { HandoffLine } from './handoff-line';
import { ResponseStackRow } from './response-stack';
import { RoomAvatarUrls } from './room-avatar-urls';
import { TaskLineRow } from './task-line';
import { ThreadPauseNoteRow } from './thread-pause-note';
import { UnreadDivider } from './unread-divider';

/**
 * How long a message takes to open out of its line, and to fold back into it. Long enough to be seen as motion: with
 * a sharp ease-out at 260 ms the height was nearly all spent in the first two frames and read as a jump.
 */
const UNFOLD_MS = 380;
const FOLD_MS = 300;
/** Starts and ends gently (standard ease-in-out), so the growth is visible all the way. */
const FOLD_EASING = 'cubic-bezier(0.4, 0, 0.2, 1)';
/** Grace period after returning to a hidden tab before auto-marking visible messages read and resuming live follow. */
export const RETURN_READ_SETTLE_MS = 1500;

export interface TranscriptRowEntry {
  readonly key: string;
  readonly row: Signal<TimelineRowView>;
  readonly posInSet: number | null;
}

function estimateRowHeight(row: TimelineRowView, folded = false): number {
  switch (row.kind) {
    case 'day':
    case 'unread-divider':
    case 'history-anchor':
      return 36;
    case 'task-line':
      return row.threadSummary && row.threadSummary.count > 0 ? 62 : 30;
    case 'room-rename-line':
    case 'history-line':
    case 'host-line':
    case 'handoff-line':
      return 40;
    case 'rename-line':
    case 'history-note':
    case 'claim-note':
    case 'thread-pause-note':
      return 30;
    case 'fold':
      return 36;
    case 'stack':
      return row.pinnedActions.length > 0 ? 96 + row.pinnedActions.length * 46 : 82;
    case 'decision':
      return 148 + row.options.length * 38 + (row.threadSummary && row.threadSummary.count > 0 ? 36 : 0);
    case 'message': {
      if (row.retracted) return 38;
      if (folded) return 64;
      const lines = Math.max(1, Math.ceil(row.text.length / 64));
      return (
        (row.surface === 'outcome' ? 92 : row.continuation ? 32 : 62) +
        lines * 20 +
        (row.attachments.length > 0 ? 124 : 0) +
        (row.reactions.length > 0 ? 28 : 0) +
        (row.replyTo ? 28 : 0) +
        (row.threadContext ? 24 : 0) +
        (row.threadSummary && row.threadSummary.count > 0 ? 34 : 0)
      );
    }
  }
}

@Component({
  selector: 'mr-transcript',
  imports: [
    Button,
    EmptyMushrooms,
    EmptyState,
    Timeline,
    TimelineRowTemplate,
    DayDivider,
    TaskLineRow,
    RenameLineRow,
    RoomRenameLine,
    HandoffLine,
    AgentLine,
    DecisionRow,
    ResponseStackRow,
    EventsFoldRow,
    HistoryNoteRow,
    ClaimNoteRow,
    ThreadPauseNoteRow,
    UnreadDivider,
    HistoryAnchor,
    MessageRow,
    OutcomeCard,
  ],
  providers: [RoomAvatarUrls],
  templateUrl: './transcript.html',
  styleUrl: './transcript.css',
})
export class Transcript {
  private readonly doc = inject(DOCUMENT);
  private readonly bridge = inject(DataBridge);
  private readonly plane = inject(DATA_PLANE);
  private readonly copy = inject(Copy);
  private readonly errorCopy = inject(ErrorCopy);
  private readonly clock = inject(Clock);
  private readonly roomStore = inject(RoomStore);
  private readonly timelineStore = inject(TimelineStore);
  private readonly presenceStore = inject(PresenceStore);
  private readonly filesStore = inject(FilesStore);
  private readonly boardStore = inject(BoardStore, { optional: true });
  private readonly destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);

  protected readonly text = this.copy.select('room');

  private readonly timeline = viewChild.required(Timeline);

  readonly roomId = input.required<string>();
  readonly reading = input(true);

  readonly replyRequested = output<string>();
  readonly openTaskRequested = output<string>();
  readonly openThreadRequested = output<string>();
  readonly invitePersonRequested = output();
  readonly connectAgentRequested = output();

  protected readonly announcement = signal('');
  private announcedKey: string | null = null;
  private announceSeq = 0;

  private readonly following = signal(true);
  private readonly detachedNewCount = signal(0);
  private readonly pageVisible = signal(this.doc.visibilityState === 'visible');
  private readonly windowFocused = signal(true);
  private readonly pageActive = computed(() => this.reading() && this.pageVisible() && this.windowFocused());
  private lastMarkedReadId: string | null = null;
  private activeRoomId = '';
  private boundRoomId = '';

  protected readonly rowKey = (entry: TranscriptRowEntry): string => entry.key;
  protected readonly estimateEntry = (entry: TranscriptRowEntry): number => {
    const row = untracked(() => entry.row());
    return estimateRowHeight(row, row.kind === 'message' && untracked(() => this.folded(row)));
  };

  protected readonly members = this.roomStore.members;
  protected readonly viewerId = this.roomStore.memberId;
  protected readonly admitted = this.roomStore.admitted;
  protected readonly busy = this.roomStore.busy;
  protected readonly closed = this.roomStore.closed;
  protected readonly requests = this.roomStore.requests;
  protected readonly canManageRoom = this.roomStore.canManageRoom;
  protected readonly repositories = this.roomStore.repositories;
  protected readonly connectedCount = this.presenceStore.connectedCount;
  protected readonly files = this.filesStore.files;
  protected readonly evictedShas = this.filesStore.evicted;
  protected readonly tasks = computed<readonly Task[]>(() => this.boardStore?.tasks() ?? []);
  protected readonly workingAgents = computed(() => {
    const agents = this.members().filter(member => member.role === 'agent');
    if (agents.length === 0) return [];
    const activities = agentActivities(
      agents,
      this.roomStore.devices(),
      this.presenceStore.connected(),
      this.presenceStore.activity(),
      this.clock.minute()
    );
    const activeAgents = agents.filter(agent => {
      const activity = activities.get(agent.id);
      return activity?.state === 'working' && activity.quiet === undefined;
    });
    if (activeAgents.length === 0) return [];
    const { messagePositions, replyPositions } = this.timelineStore.agentReplyIndex();
    return activeAgents.filter(agent => {
      const activity = activities.get(agent.id);
      if (activity?.state !== 'working' || activity.quiet !== undefined) return false;
      return (activity.on.messages ?? []).some(messageId => {
        const requestPosition = messagePositions.get(messageId);
        const replyPosition = replyPositions.get(agent.id)?.get(messageId);
        return requestPosition !== undefined && (replyPosition ?? -1) < requestPosition;
      });
    });
  });
  protected readonly highlightKey = this.timelineStore.highlightKey;
  protected readonly findQuery = this.timelineStore.findQuery;

  /** Agent messages unfolded from their one line in the Humans & Outcomes view, by row key (this session). */
  private readonly unfolded = signal<ReadonlySet<string>>(new Set());
  private readonly pendingUndoKeys = signal<ReadonlySet<string>>(new Set());

  protected isUndoPending(curated: TopicCuratedView | undefined): boolean {
    return curated ? this.pendingUndoKeys().has(`${curated.scope}:${curated.key}`) : false;
  }

  /** The row folded or unfolded last, so only that one plays the open or close motion. */
  protected readonly toggledKey = signal<string | null>(null);

  /**
   * Whether an agent's message can read as one line here: in Humans & Outcomes only, never an outcome or a question for
   * a person (they are why the view exists), never one for the viewer or a match of Find.
   */
  protected foldable(r: MessageRowView): boolean {
    if (r.authorRole !== 'agent' || r.retracted || r.forYou) return false;
    if (r.surface === 'outcome' || r.surface === 'needs-human') return false;
    if (this.timelineStore.currentView().zoom !== 'focused') return false;
    return !(this.highlightKey() === r.key || this.findQuery());
  }

  /** Whether it reads as one line now: foldable, and not unfolded by the viewer. */
  protected folded(r: MessageRowView): boolean {
    return this.foldable(r) && !this.unfolded().has(r.key);
  }

  /** Unfolds a message and moves focus to it, so a keyboard reader continues from what Show opened. */
  protected unfold(target: { readonly key: string; readonly domId: string; readonly fromHeight: number }): void {
    this.lineHeights.set(target.key, target.fromHeight);
    this.timeline().holdInPlace(target.key, UNFOLD_MS + 500);
    this.unfolded.update(keys => new Set(keys).add(target.key));
    afterNextRender(
      () => {
        const el = this.doc.getElementById(target.domId);
        if (!el) return;
        if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1');
        el.focus({ preventScroll: true });
        // The message grows out of its line, pushing the rows below down; the timeline holds its top still.
        void this.animateHeight(el, target.fromHeight, el.getBoundingClientRect().height);
      },
      { injector: this.injector }
    );
  }

  private readonly layout = inject(LayoutState);
  /** Each unfolded message's line height, so it folds back to the height it opened from. */
  private readonly lineHeights = new Map<string, number>();
  /** Messages shrinking back to their line: a second Hide while it runs does nothing. */
  private readonly folding = new Set<string>();
  private readonly delays = inject(Delays);
  private cancelToggled: (() => void) | undefined;
  private cancelReturnSettle: (() => void) | undefined;
  /**
   * Held while the tab is hidden and briefly after returning so messages that arrived while away stay anchored at the
   * unread divider instead of auto-scrolling past them or calling markRead on frame 0.
   */
  private readonly catchUpHold = signal(false);

  /** Marks the row that plays the motion, for as long as the motion lasts (it would replay on scrolling back in). */
  private markToggled(key: string): void {
    this.toggledKey.set(key);
    this.cancelToggled?.();
    this.cancelToggled = this.delays.after(600, () => {
      this.toggledKey.set(null);
    });
  }

  /** Animates an element's height, clipped, and resolves when it ends (at once under reduced motion). */
  private animateHeight(el: HTMLElement, from: number, to: number): Promise<void> {
    if (this.layout.reducedMotion() || Math.abs(to - from) < 2 || typeof el.animate !== 'function') {
      return Promise.resolve();
    }
    const run = el.animate(
      [
        { blockSize: `${String(from)}px`, overflow: 'hidden', opacity: from < to ? 0.55 : 1 },
        { blockSize: `${String(to)}px`, overflow: 'hidden', opacity: from < to ? 1 : 0.55 },
      ],
      { duration: from < to ? UNFOLD_MS : FOLD_MS, easing: FOLD_EASING, fill: from > to ? 'forwards' : 'none' }
    );
    return run.finished.then(
      () => undefined,
      () => undefined
    );
  }

  /**
   * Folds an unfolded message back to its line: it shrinks to the line's height, then the line takes its place and
   * focus goes to the line's Show, where the reader left off.
   */
  protected refold(key: string, messageId: string): void {
    if (this.folding.has(key)) return;
    const article = this.doc.querySelector<HTMLElement>(`article[data-anchor-msg="${CSS.escape(messageId)}"]`);
    const to = this.lineHeights.get(key) ?? 32;
    this.folding.add(key);
    this.timeline().holdInPlace(key, FOLD_MS + 500);
    const shrink = article ? this.animateHeight(article, article.getBoundingClientRect().height, to) : Promise.resolve();
    void shrink.then(() => {
      this.folding.delete(key);
      this.timeline().holdInPlace(key);
      this.unfolded.update(keys => {
        const next = new Set(keys);
        next.delete(key);
        return next;
      });
      this.markToggled(key);
      afterNextRender(
        () => {
          const line = this.doc.querySelector(`.mr-agent-line[data-anchor-msg="${CSS.escape(messageId)}"]`);
          line?.querySelector<HTMLElement>('.mr-agent-line__show')?.focus({ preventScroll: true });
        },
        { injector: this.injector }
      );
    });
  }

  protected readonly atLiveEnd = this.timelineStore.atLiveEnd;
  protected readonly followLiveEnd = computed(() => this.atLiveEnd() && this.pageActive() && !this.catchUpHold());
  protected readonly loadingOlder = this.timelineStore.loadingOlder;
  protected readonly windowState = this.timelineStore.window;

  protected readonly issueRepository = computed(() => this.repositories().at(0));

  protected readonly participants = computed<readonly Pick<Participant, 'id' | 'name' | 'role'>[]>(() =>
    this.members().map(m => ({ id: m.id, name: m.name, role: m.role ?? 'human' }))
  );

  private readonly computedRows = computed(() => {
    const keys = this.timelineStore.keys();
    const entries: TranscriptRowEntry[] = [];
    let msgPos = 0;
    let lastMsgId: string | null = null;
    let unreadDividerCount = 0;

    for (const key of keys) {
      const rowSig = this.timelineStore.maybeRow(key);
      if (!rowSig) continue;
      const snapshot = untracked(() => rowSig());
      let posInSet: number | null = null;
      if (snapshot.kind === 'message') {
        msgPos += 1;
        posInSet = msgPos;
        lastMsgId = snapshot.id;
      } else if (snapshot.kind === 'unread-divider') {
        unreadDividerCount = snapshot.unreadCount;
      }
      entries.push({ key, row: rowSig, posInSet });
    }

    return { entries, totalMessages: msgPos, lastMessageId: lastMsgId, unreadDividerCount };
  });

  protected readonly rowEntries = computed(() => this.computedRows().entries);

  protected readonly messageSetSize = computed(() => {
    const w = this.windowState();
    return w.hasOlder || w.hasNewer ? -1 : this.computedRows().totalMessages;
  });

  protected readonly loading = computed(
    () =>
      !this.roomStore.hasStatus() ||
      (this.rowEntries().length === 0 && (this.loadingOlder() || this.roomStore.network() !== null))
  );

  protected readonly showEmptyState = computed(
    () => !this.loading() && this.rowEntries().every(e => e.row().kind === 'history-note')
  );

  protected readonly emptyVariant = computed<'waiting' | 'members' | 'alone'>(() => {
    if (this.canManageRoom() && this.requests().length > 0) return 'waiting';
    const me = this.viewerId();
    const others = this.members().some(m => m.id !== me);
    return others ? 'members' : 'alone';
  });

  protected readonly emptyTitle = computed(() => {
    const c = this.text().conversation;
    switch (this.emptyVariant()) {
      case 'waiting':
        return c.emptyWaitingTitle;
      case 'members':
        return c.emptyMembersTitle;
      case 'alone':
        return c.emptyAloneTitle;
    }
  });

  protected readonly emptyBody = computed(() => {
    const c = this.text().conversation;
    switch (this.emptyVariant()) {
      case 'waiting':
        return c.emptyWaitingBody;
      case 'members':
        return c.emptyMembersBody;
      case 'alone':
        return c.emptyAloneBody;
    }
  });

  protected readonly snapshotKey = computed(
    () => `${this.roomId()}:${this.timelineStore.currentView().zoom}`
  );

  protected readonly pillCount = computed(() => {
    const windowNewer = this.windowState().newerUnread;
    const localNewer = this.detachedNewCount();
    const base = windowNewer > 0 ? windowNewer + localNewer : localNewer;
    if (base > 0) return base;
    return !this.following() ? this.computedRows().unreadDividerCount : 0;
  });

  protected readonly showNewMessagesPill = computed(
    () => !this.atLiveEnd() || (this.pillCount() > 0 && !this.following())
  );

  protected readonly newMessagesLabel = computed(() => {
    const count = Math.max(1, this.pillCount());
    return this.copy.plural(this.text().conversation.newMessagesPill, count);
  });

  protected replyStatus(name: string): string {
    return this.copy.format(this.text().conversation.agentReplying, { name });
  }

  constructor() {
    this.destroyRef.onDestroy(
      this.bridge.registerSink({
        applyEvents: events => {
          this.handleBridgeEvents(events);
        },
      })
    );

    const syncActivity = (): void => {
      const active = this.pageActive();
      this.cancelReturnSettle?.();
      this.cancelReturnSettle = undefined;
      if (!active) {
        this.catchUpHold.set(true);
        return;
      }
      if (!this.catchUpHold()) return;
      // If unread messages arrived below the fold while away, stay parked at the unread start until the user
      // manually scrolls to the bottom or clicks the skip-to-bottom pill.
      const hasUnreadBelow =
        (this.detachedNewCount() > 0 || this.computedRows().unreadDividerCount > 0) &&
        !this.timeline().isAtEnd();
      if (hasUnreadBelow) {
        this.following.set(false);
        return;
      }
      this.cancelReturnSettle = this.delays.after(RETURN_READ_SETTLE_MS, () => {
        this.cancelReturnSettle = undefined;
        if (!this.pageActive()) return;
        const stillUnreadBelow =
          (this.detachedNewCount() > 0 || this.computedRows().unreadDividerCount > 0) &&
          !this.timeline().isAtEnd();
        if (stillUnreadBelow) {
          this.following.set(false);
          return;
        }
        this.catchUpHold.set(false);
        // Scroll and layout changes while unfocused or settling can be the last events we get.
        this.onVisibleRange();
      });
    };
    const onVisibilityChange = (): void => {
      this.pageVisible.set(this.doc.visibilityState === 'visible');
      syncActivity();
    };
    const onWindowBlur = (): void => {
      this.windowFocused.set(false);
      syncActivity();
    };
    const onWindowFocus = (): void => {
      this.windowFocused.set(true);
      syncActivity();
    };
    const win = this.doc.defaultView;
    this.doc.addEventListener('visibilitychange', onVisibilityChange);
    win?.addEventListener('blur', onWindowBlur);
    win?.addEventListener('focus', onWindowFocus);
    this.destroyRef.onDestroy(() => {
      this.doc.removeEventListener('visibilitychange', onVisibilityChange);
      win?.removeEventListener('blur', onWindowBlur);
      win?.removeEventListener('focus', onWindowFocus);
      this.cancelReturnSettle?.();
      this.cancelReturnSettle = undefined;
    });

    effect(() => {
      const id = this.roomId();
      this.boundRoomId = id;
      if (id !== this.activeRoomId) {
        this.activeRoomId = id;
        this.announcedKey = null;
        this.announcement.set('');
        this.detachedNewCount.set(0);
        this.following.set(true);
        this.lastMarkedReadId = null;
        this.cancelReturnSettle?.();
        this.cancelReturnSettle = undefined;
        this.catchUpHold.set(false);
      }
    });

    // Clear polite live announcement if the announced message gets retracted or trimmed away.
    effect(() => {
      this.rowEntries();
      const key = this.announcedKey;
      if (!key) return;
      const rowSig = this.timelineStore.maybeRow(key);
      const row = rowSig?.();
      if (!row || (row.kind === 'message' && row.retracted)) {
        this.announcedKey = null;
        this.announcement.set('');
      }
    });

    // Mark newest message as read while active, admitted, live, and following.
    effect(() => {
      const active = this.pageActive();
      const hold = this.catchUpHold();
      const admitted = this.admitted();
      const closed = this.closed();
      const atLiveEnd = this.atLiveEnd();
      const following = this.following();
      const lastId = this.computedRows().lastMessageId;
      const roomId = this.roomId();

      if (!roomId || !active || hold || !admitted || closed !== null || !atLiveEnd || !following || !lastId) {
        return;
      }
      if (lastId === this.lastMarkedReadId) return;
      this.lastMarkedReadId = lastId;
      void this.plane.session(roomId, { kind: 'markRead', messageId: lastId }).catch(() => {
        /* Saved with the next message read. */
      });
    });
  }

  async jumpToKey(key: string): Promise<boolean> {
    const preResolved = this.timelineStore.resolveRowKey(key);
    if (this.highlightKey() === (preResolved ?? key)) {
      this.timelineStore.clearHighlight();
    }
    const found = await this.timelineStore.jumpTo(key);
    if (!found) return false;
    const resolved = this.timelineStore.resolveRowKey(key) ?? key;
    this.timeline().jumpTo(resolved, 'center');
    return true;
  }

  async jumpToLatest(): Promise<void> {
    this.cancelReturnSettle?.();
    this.cancelReturnSettle = undefined;
    this.catchUpHold.set(false);
    // The newest page lands as rows appended at the end; follow them at once, not with a smooth scroll that crawls
    // across a long gap.
    this.timeline().beginJumpToEnd();
    if (!this.atLiveEnd()) {
      await this.timelineStore.jumpToLatest();
    }
    this.detachedNewCount.set(0);
    this.following.set(true);
    this.timeline().jumpToEnd();
  }

  protected onNearTop(): void {
    void this.timelineStore.loadOlder();
  }

  protected onLoadOlder(): void {
    void this.timelineStore.loadOlder();
  }

  protected onVisibleRange(): void {
    const atBottom = this.atLiveEnd() && this.timeline().isAtEnd();
    if (!this.pageActive() || this.cancelReturnSettle !== undefined) {
      if (!atBottom) this.following.set(false);
      return;
    }
    this.following.set(atBottom);
    if (atBottom) {
      this.catchUpHold.set(false);
      this.detachedNewCount.set(0);
    }
  }

  protected onReply(messageId: string): void {
    this.replyRequested.emit(messageId);
  }

  protected onReact(event: { readonly messageId: string; readonly emoji: ReactionEmoji }): void {
    const roomId = this.roomId();
    if (!roomId) return;
    void this.plane
      .session(roomId, { kind: 'react', messageId: event.messageId, emoji: event.emoji })
      .catch((err: unknown) => {
        this.roomStore.setError(this.errorCopy.messageFor(err));
      });
  }

  protected onRetract(messageId: string): void {
    const roomId = this.roomId();
    if (!roomId) return;
    void this.plane.session(roomId, { kind: 'retract', messageId }).catch((err: unknown) => {
      this.roomStore.setError(this.errorCopy.messageFor(err));
    });
  }

  protected onUndoTopic(req: Pick<TopicCuratedView, 'scope' | 'key'>): void {
    const roomId = this.roomId();
    if (!roomId) return;
    const token = `${req.scope}:${req.key}`;
    if (this.pendingUndoKeys().has(token)) return;
    this.pendingUndoKeys.update(set => new Set(set).add(token));
    void this.plane
      .session(roomId, { kind: 'undoTopic', scope: req.scope, key: req.key })
      .catch((err: unknown) => {
        this.roomStore.setError(this.errorCopy.messageFor(err));
      })
      .finally(() => {
        this.pendingUndoKeys.update(set => {
          const next = new Set(set);
          next.delete(token);
          return next;
        });
      });
  }

  protected onFetchFile(sha: string): void {
    const roomId = this.roomId();
    if (!roomId) return;
    void this.plane.session(roomId, { kind: 'requestFile', sha }).catch((err: unknown) => {
      this.roomStore.setError(this.errorCopy.messageFor(err));
    });
  }

  protected onRowInteraction(key: string, active: boolean): void {
    this.timelineStore.setInteractingKey(active ? key : null);
  }

  protected onToggleStack(stackId: string): void {
    this.timelineStore.toggleStack(stackId);
  }

  protected onToggleFold(foldId: string): void {
    this.timelineStore.toggleFold(foldId);
  }

  protected onOpenMessage(key: string): void {
    void this.jumpToKey(key);
  }

  protected onOpenTask(taskId: string): void {
    this.openTaskRequested.emit(taskId);
  }

  protected hasClampedTime(at: number): boolean {
    return at <= MAX_TIME;
  }

  private handleBridgeEvents(events: readonly DataEvent[]): void {
    const currentRoom = this.boundRoomId;
    if (!currentRoom) return;
    for (const event of events) {
      if (event.t !== 'announce' || event.roomId !== currentRoom) continue;
      this.applyAnnounce(event);
      if (!this.atLiveEnd() || !this.pageActive() || this.catchUpHold() || !this.timeline().isAtEnd()) {
        this.following.set(false);
        this.detachedNewCount.update(c => c + 1);
      }
    }
  }

  private applyAnnounce(event: Extract<DataEvent, { readonly t: 'announce' }>): void {
    const c = this.text().conversation;
    const author = event.authorName || this.text().rows.formerMember;
    const files = event.attachmentNames.join(', ');
    let message = '';
    if (event.text && files) {
      message = this.copy.format(c.announceMessageWithFiles, {
        author,
        text: event.text,
        files,
      });
    } else if (event.text) {
      message = this.copy.format(c.announceMessage, { author, text: event.text });
    } else if (files) {
      message = this.copy.format(c.announceFiles, { author, files });
    }
    if (!message) return;

    this.announcedKey = event.key;
    this.announceSeq += 1;
    // Toggle invisible trailing space on repeated identical text so live regions always re-announce.
    this.announcement.set(this.announceSeq % 2 === 0 ? `${message}\u200B` : message);
  }
}
