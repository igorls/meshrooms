import {
  Component,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { taskTimeline } from '@domain/browser/board';
import { decisionTaskTitle, type Decision } from '@domain/browser/decisions';
import {
  resolveWork,
  taskFromDecision,
  workList,
  type WorkRef,
} from '@domain/browser/work-pane';
import type { CurationUndoScope } from '@domain/browser/topic-curation';
import type { TaskStatus } from '@domain/collab';
import { Clock } from '../../../platform/clock';
import { LayoutState } from '../../../platform/layout-state';
import { SidePanelStore, type SelectedWorkRef } from '../../../state/prefs/side-panel-store';
import { AttentionStore } from '../../../state/room/attention-store';
import { BoardStore } from '../../../state/room/board-store';
import { DecisionsStore } from '../../../state/room/decisions-store';
import { RoomStore } from '../../../state/room/room-store';
import { ThreadStore } from '../../../state/room/thread-store';
import { TopicStore } from '../../../state/room/topic-store';
import { Skeleton } from '../../../ui/skeleton/skeleton';
import type { DecisionVoteEvent } from '../decisions/decisions';
import { PaneCopy } from '../side-pane/shared/shared';
import { DecisionDetail } from './decision-detail';
import { MessageThreadDetail } from './message-thread-detail';
import { TaskDetail, type TaskStatusRequest, type TaskTopicRequest } from './task-detail';
import { WorkGlyph } from './work-glyph';
import { WorkList } from './work-list';

export { DecisionDetail } from './decision-detail';
export { MessageThreadDetail } from './message-thread-detail';
export { TaskDetail, type TaskStatusRequest } from './task-detail';
export { WorkGlyph, type WorkGlyphKind } from './work-glyph';
export { WorkList } from './work-list';
export { WorkRow, type WorkRowItem } from './work-row';
export { WorkThread } from './work-thread';

function toDomainWorkRef(ref: SelectedWorkRef | undefined): WorkRef | undefined {
  if (!ref) return undefined;
  if (ref.kind === 'task') return { kind: 'task', id: ref.key };
  if (ref.kind === 'message') return { kind: 'message', id: ref.key };
  return { kind: 'decision', key: ref.key };
}

function toPanelWorkRef(ref: WorkRef | undefined): SelectedWorkRef | undefined {
  if (!ref) return undefined;
  if (ref.kind === 'task') return { kind: 'task', key: ref.id };
  if (ref.kind === 'message') return { kind: 'message', key: ref.id };
  return { kind: 'decision', key: ref.key };
}

@Component({
  selector: 'mr-this-work',
  imports: [DecisionDetail, MessageThreadDetail, Skeleton, TaskDetail, WorkGlyph, WorkList],
  templateUrl: './this-work.html',
  styleUrl: './this-work.css',
})
export class ThisWork {
  private readonly paneCopy = inject(PaneCopy);
  private readonly clock = inject(Clock);
  private readonly layout = inject(LayoutState);
  private readonly sidePanel = inject(SidePanelStore, { optional: true });
  private readonly roomStore = inject(RoomStore, { optional: true });
  private readonly boardStore = inject(BoardStore, { optional: true });
  private readonly decisionsStore = inject(DecisionsStore, { optional: true });
  private readonly attentionStore = inject(AttentionStore, { optional: true });
  private readonly threadStore = inject(ThreadStore, { optional: true });
  private readonly topicStore = inject(TopicStore, { optional: true });
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  protected readonly t = this.paneCopy.text;

  /** Optional standalone overrides; when omitted, reads from room stores. */
  readonly selected = input<SelectedWorkRef | undefined>(undefined);
  readonly disabled = input<boolean>(false);
  readonly avatarUrls = input<Readonly<Record<string, string>>>({});
  readonly covering = input<boolean | undefined>(undefined);
  readonly needsYouCount = input<number | undefined>(undefined);
  readonly loading = input<boolean | undefined>(undefined);

  readonly workSelected = output<WorkRef | undefined>();
  readonly openBoard = output<string | undefined>();
  readonly showInConversation = output<string>();
  readonly backToConversation = output();

  protected readonly effectiveLoading = computed(
    () => this.loading() ?? (this.roomStore ? !this.roomStore.hasStatus() : false)
  );

  protected readonly now = computed(() => this.clock.halfMinute());
  protected readonly tasks = computed(() => this.boardStore?.tasks() ?? []);
  protected readonly ops = computed(() => this.boardStore?.ops() ?? []);
  protected readonly decisions = computed(() => this.decisionsStore?.decisions() ?? []);
  protected readonly members = computed(() => this.roomStore?.members() ?? []);
  protected readonly viewerId = computed(() => this.roomStore?.memberId());
  protected readonly ownerId = computed(() => this.roomStore?.ownerId());
  protected readonly admitted = computed(() => this.roomStore?.admitted() ?? true);
  protected readonly roomBusy = computed(() => this.roomStore?.busy() ?? false);

  protected readonly showCoveringBack = computed(
    () => this.covering() ?? !this.layout.paneBeside()
  );

  protected readonly attentionCount = computed(
    () => this.needsYouCount() ?? this.attentionStore?.count() ?? 0
  );

  protected readonly coveringBackLabel = computed(() => {
    const n = this.attentionCount();
    const sp = this.t().sidePane;
    return n > 0
      ? this.paneCopy.plural(sp.backToConversationNeedsYou, n)
      : sp.backToConversation;
  });

  protected readonly viewerIsPerson = computed(() => {
    const id = this.viewerId();
    return !!id && this.members().find(m => m.id === id)?.role === 'human';
  });

  protected readonly effectiveDisabled = computed(
    () => this.disabled() || !this.admitted() || this.roomBusy()
  );

  protected readonly activeRef = computed<WorkRef | undefined>(() => {
    const explicit = this.selected();
    if (explicit !== undefined) return toDomainWorkRef(explicit);
    return toDomainWorkRef(this.sidePanel?.panel().selectedWork);
  });

  protected readonly list = computed(() =>
    workList([...this.tasks()], [...this.decisions()], this.now())
  );

  protected readonly resolved = computed(() =>
    resolveWork(this.activeRef(), [...this.tasks()], [...this.decisions()])
  );

  protected readonly activeMessageId = computed(() => {
    const ref = this.activeRef();
    return ref?.kind === 'message' ? ref.id : null;
  });

  protected readonly threadSummaries = computed(() => this.threadStore?.summaries() ?? {});

  protected readonly events = computed(() => taskTimeline([...this.ops()]));

  protected readonly selectedKey = computed(() => {
    const item = this.resolved();
    if (item) {
      return item.kind === 'task' ? `task:${item.task.id}` : `decision:${item.decision.key}`;
    }
    const msgId = this.activeMessageId();
    return msgId ? `message:${msgId}` : undefined;
  });

  protected readonly leftKey = signal<string | undefined>(undefined);
  protected readonly removalFocusCounter = signal(0);
  protected readonly pendingStatus = signal<TaskStatus | null>(null);
  protected readonly statusError = signal<string | null>(null);
  protected readonly decisionBusy = signal(false);
  protected readonly decisionError = signal<string | null>(null);
  private readonly createdTaskDecisionKeys = signal<ReadonlySet<string>>(new Set());
  private readonly pendingUndoKeys = signal<ReadonlySet<string>>(new Set());

  private previousResolvedKey: string | undefined;
  private leavingViaBack = false;

  protected readonly currentUndoPending = computed(() => {
    const item = this.resolved();
    if (!item || !this.topicStore) return false;
    const info =
      item.kind === 'task'
        ? this.topicStore.curatedOf('task', item.task.id)
        : this.topicStore.curatedOf('decision', item.decision.key);
    return info ? this.pendingUndoKeys().has(`${info.scope}:${info.key}`) : false;
  });

  protected readonly extraTaskCreated = computed(() => {
    const item = this.resolved();
    if (!item || item.kind !== 'decision') return false;
    return this.createdTaskDecisionKeys().has(item.decision.key);
  });

  constructor() {
    effect(() => {
      const currentKey = this.selectedKey();
      const prev = this.previousResolvedKey;
      this.previousResolvedKey = currentKey;

      if (currentKey) {
        untracked(() => {
          this.leftKey.set(undefined);
          this.statusError.set(null);
          this.decisionError.set(null);
        });
        this.leavingViaBack = false;
        this.scrollPaneTop();
        return;
      }

      if (prev && !this.leavingViaBack) {
        untracked(() => {
          this.leftKey.set(undefined);
          this.removalFocusCounter.update(c => c + 1);
        });
      }
      this.leavingViaBack = false;
    });
  }

  protected onSelectWork(ref: WorkRef | undefined): void {
    this.statusError.set(null);
    this.decisionError.set(null);
    this.workSelected.emit(ref);
    if (this.selected() === undefined && this.sidePanel) {
      this.sidePanel.openWork(toPanelWorkRef(ref), this.sidePanel.panel().opener);
    }
  }

  protected onBackToList(): void {
    const current = this.selectedKey();
    this.leavingViaBack = true;
    this.leftKey.set(current);
    this.onSelectWork(undefined);
  }

  protected onBackToConversation(): void {
    this.backToConversation.emit();
    if (this.sidePanel && this.sidePanel.kind() === 'work') {
      this.sidePanel.close();
    }
  }

  protected async onStatusRequested(req: TaskStatusRequest): Promise<void> {
    if (!this.boardStore || this.pendingStatus() !== null) return;
    this.pendingStatus.set(req.status);
    this.statusError.set(null);
    try {
      await this.boardStore.changeTask({ status: req.status }, req.task);
    } catch (error) {
      this.statusError.set(this.paneCopy.errorMessage(error, this.t().thisWork.statusMoveFailed));
    } finally {
      this.pendingStatus.set(null);
    }
  }

  protected async onTopicRequested(req: TaskTopicRequest): Promise<void> {
    if (!this.boardStore) return;
    const effective = this.topicStore
      ? this.topicStore.effectiveTopic('task', req.task.id, req.task.topicTag)
      : req.task.topicTag;
    if ((effective ?? null) === req.topicTag) return;
    const hasOverlay = this.topicStore?.hasOverlay('task', req.task.id) ?? false;
    this.statusError.set(null);
    try {
      if ((req.task.topicTag ?? null) !== req.topicTag) {
        await this.boardStore.changeTask({ topicTag: req.topicTag }, req.task);
      }
      if (hasOverlay && this.topicStore) {
        await this.topicStore.assignTopic('task', req.task.id, req.topicTag);
      }
    } catch (error) {
      this.statusError.set(this.paneCopy.errorMessage(error, this.t().thisWork.topicFailed));
    }
  }

  protected async onUndoTopic(
    req: { readonly scope: CurationUndoScope; readonly key: string },
    target: 'task' | 'decision'
  ): Promise<void> {
    if (!this.topicStore) return;
    const token = `${req.scope}:${req.key}`;
    if (this.pendingUndoKeys().has(token)) return;
    this.pendingUndoKeys.update(set => {
      const next = new Set(set);
      next.add(token);
      return next;
    });
    if (target === 'task') this.statusError.set(null);
    else this.decisionError.set(null);
    try {
      await this.topicStore.undoTopic(req.scope, req.key);
    } catch (error) {
      const message = this.paneCopy.errorMessage(error, this.t().thisWork.topicFailed);
      if (target === 'task') this.statusError.set(message);
      else this.decisionError.set(message);
    } finally {
      this.pendingUndoKeys.update(set => {
        if (!set.has(token)) return set;
        const next = new Set(set);
        next.delete(token);
        return next;
      });
    }
  }

  protected onShowOnBoard(taskId: string): void {
    this.openBoard.emit(taskId);
    if (this.sidePanel) {
      this.sidePanel.openTasks(this.sidePanel.panel().opener);
    }
  }

  protected onOpenBoardFromList(): void {
    this.openBoard.emit(undefined);
    if (this.sidePanel) {
      this.sidePanel.openTasks(this.sidePanel.panel().opener);
    }
  }

  protected async onDecisionVote(decision: Decision, vote: DecisionVoteEvent): Promise<void> {
    if (!this.decisionsStore || this.decisionBusy()) return;
    this.decisionBusy.set(true);
    this.decisionError.set(null);
    try {
      const choice = decision.multiSelect
        ? (vote.optionIds ?? (vote.optionId ? [vote.optionId] : []))
        : vote.optionId;
      await this.decisionsStore.vote(decision, choice, vote.comment || undefined);
    } catch (error) {
      this.decisionError.set(this.paneCopy.errorMessage(error));
    } finally {
      this.decisionBusy.set(false);
    }
  }

  protected async onDecisionOptionAdded(decision: Decision, option: string): Promise<void> {
    if (!this.decisionsStore || this.decisionBusy()) return;
    this.decisionBusy.set(true);
    this.decisionError.set(null);
    try {
      await this.decisionsStore.reviseDecision(decision, { addOption: option });
    } catch (error) {
      this.decisionError.set(this.paneCopy.errorMessage(error));
    } finally {
      this.decisionBusy.set(false);
    }
  }

  protected async onDecisionClosed(decision: Decision): Promise<void> {
    if (!this.decisionsStore || this.decisionBusy()) return;
    this.decisionBusy.set(true);
    this.decisionError.set(null);
    try {
      await this.decisionsStore.reviseDecision(decision, { close: true });
    } catch (error) {
      this.decisionError.set(this.paneCopy.errorMessage(error));
    } finally {
      this.decisionBusy.set(false);
    }
  }

  protected async onDecisionWithdrawn(decision: Decision): Promise<void> {
    if (!this.decisionsStore || this.decisionBusy()) return;
    this.decisionBusy.set(true);
    this.decisionError.set(null);
    try {
      await this.decisionsStore.reviseDecision(decision, { withdraw: true });
    } catch (error) {
      this.decisionError.set(this.paneCopy.errorMessage(error));
    } finally {
      this.decisionBusy.set(false);
    }
  }

  protected async onDecisionToTask(decision: Decision): Promise<void> {
    if (!this.boardStore || this.decisionBusy()) return;
    if (taskFromDecision(decision, [...this.tasks()], [...this.decisions()])) return;
    if (this.createdTaskDecisionKeys().has(decision.key)) return;
    const winnerId = decision.tally.optionIds[0];
    const winnerLabel = decision.options.find(o => o.id === winnerId)?.label;
    if (!winnerLabel) return;
    const title = decisionTaskTitle(decision.question, winnerLabel, 120);
    this.decisionBusy.set(true);
    this.decisionError.set(null);
    try {
      await this.boardStore.changeTask({ title });
      this.createdTaskDecisionKeys.update(set => {
        const next = new Set(set);
        next.add(decision.key);
        return next;
      });
    } catch (error) {
      this.decisionError.set(this.paneCopy.errorMessage(error));
    } finally {
      this.decisionBusy.set(false);
    }
  }

  private scrollPaneTop(): void {
    const body = this.host.nativeElement.closest('.mr-side-pane__body');
    if (body && typeof body.scrollTo === 'function') {
      body.scrollTo({ top: 0 });
    }
  }
}
