import {
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { taskTimeline } from '@domain/browser/board';
import { decisionTaskTitle, voteOptionIds, type Decision } from '@domain/browser/decisions';
import {
  resolveWork,
  taskFromDecision,
  type WorkRef,
} from '@domain/browser/work-pane';
import type { CurationUndoScope } from '@domain/browser/topic-curation';
import type { TaskStatus } from '@domain/collab';
import { Clock } from '../../../platform/clock';
import { Delays } from '../../../platform/delays';
import { SidePanelStore, type SelectedWorkRef } from '../../../state/prefs/side-panel-store';
import { AttentionStore } from '../../../state/room/attention-store';
import { BoardStore } from '../../../state/room/board-store';
import { DecisionsStore } from '../../../state/room/decisions-store';
import { RoomStore } from '../../../state/room/room-store';
import { TopicStore } from '../../../state/room/topic-store';
import { Skeleton } from '../../../ui/skeleton/skeleton';
import type { DecisionVoteEvent } from '../decisions/decisions';
import { PaneCopy } from '../side-pane/shared/shared';
import { DecisionDetail } from './decision-detail';
import { MessageThreadDetail } from './message-thread-detail';
import { TaskDetail, type TaskStatusRequest, type TaskTopicRequest } from './task-detail';

export { DecisionDetail } from './decision-detail';
export { MessageThreadDetail } from './message-thread-detail';
export { TaskDetail, type TaskStatusRequest } from './task-detail';
export { WorkGlyph, type WorkGlyphKind } from './work-glyph';
export { WorkThread } from './work-thread';

/**
 * How long a vote stays in view before the next decision takes its place: enough to see it count, and for the second
 * click of a double click to land on the card that was voted on, not on the next one's options.
 */
const NEXT_DECISION_MS = 700;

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

/** One task, decision or message of the room, with its thread: the Work panel's detail page. */
@Component({
  selector: 'mr-this-work',
  imports: [DecisionDetail, MessageThreadDetail, Skeleton, TaskDetail],
  templateUrl: './this-work.html',
  styleUrl: './this-work.css',
})
export class ThisWork {
  private readonly paneCopy = inject(PaneCopy);
  private readonly clock = inject(Clock);
  private readonly delays = inject(Delays);
  private readonly sidePanel = inject(SidePanelStore, { optional: true });
  private readonly roomStore = inject(RoomStore, { optional: true });
  private readonly boardStore = inject(BoardStore, { optional: true });
  private readonly decisionsStore = inject(DecisionsStore, { optional: true });
  private readonly attentionStore = inject(AttentionStore, { optional: true });
  private readonly topicStore = inject(TopicStore, { optional: true });
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  protected readonly t = this.paneCopy.text;

  /** Optional standalone overrides; when omitted, reads from room stores. */
  readonly selected = input<SelectedWorkRef | undefined>(undefined);
  readonly disabled = input<boolean>(false);
  readonly avatarUrls = input<Readonly<Record<string, string>>>({});
  readonly loading = input<boolean | undefined>(undefined);

  readonly workSelected = output<WorkRef | undefined>();
  readonly showInConversation = output<string>();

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

  protected readonly effectiveDisabled = computed(
    () => this.disabled() || !this.admitted() || this.roomBusy()
  );

  protected readonly activeRef = computed<WorkRef | undefined>(() => {
    const explicit = this.selected();
    if (explicit !== undefined) return toDomainWorkRef(explicit);
    return toDomainWorkRef(this.sidePanel?.panel().selectedWork);
  });

  protected readonly resolved = computed(() =>
    resolveWork(this.activeRef(), [...this.tasks()], [...this.decisions()])
  );

  protected readonly activeMessageId = computed(() => {
    const ref = this.activeRef();
    return ref?.kind === 'message' ? ref.id : null;
  });

  protected readonly events = computed(() => taskTimeline([...this.ops()]));

  protected readonly selectedKey = computed(() => {
    const item = this.resolved();
    if (item) {
      return item.kind === 'task' ? `task:${item.task.id}` : `decision:${item.decision.key}`;
    }
    const msgId = this.activeMessageId();
    return msgId ? `message:${msgId}` : undefined;
  });

  protected readonly pendingStatus = signal<TaskStatus | null>(null);
  protected readonly statusError = signal<string | null>(null);
  protected readonly decisionBusy = signal(false);
  protected readonly decisionError = signal<string | null>(null);
  /** The vote is in and the next decision is about to open; the card takes no clicks meanwhile. */
  protected readonly movingOn = signal(false);
  private cancelMoveOn: (() => void) | null = null;
  private readonly decisionDetail = viewChild(DecisionDetail);
  private readonly createdTaskDecisionKeys = signal<ReadonlySet<string>>(new Set());
  private readonly pendingUndoKeys = signal<ReadonlySet<string>>(new Set());

  private previousResolvedKey: string | undefined;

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
      if (currentKey !== prev) untracked(() => { this.stopMovingOn(); });

      if (currentKey) {
        if (currentKey === prev) return;
        untracked(() => {
          this.statusError.set(null);
          this.decisionError.set(null);
        });
        this.scrollPaneTop();
        return;
      }

      // Removed while it was on screen: back to where it was opened.
      if (prev && this.activeRef() && !this.effectiveLoading()) untracked(() => { this.sidePanel?.back(); });
    });
    inject(DestroyRef).onDestroy(() => { this.stopMovingOn(); });
  }

  protected onSelectWork(ref: WorkRef | undefined): void {
    this.statusError.set(null);
    this.decisionError.set(null);
    this.workSelected.emit(ref);
    if (this.selected() === undefined && this.sidePanel) {
      this.sidePanel.openWork(toPanelWorkRef(ref));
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

  protected onShowOnBoard(): void {
    this.sidePanel?.openTasks();
  }

  protected async onDecisionVote(decision: Decision, vote: DecisionVoteEvent): Promise<void> {
    if (!this.decisionsStore || this.decisionBusy() || this.movingOn()) return;
    const viewer = this.viewerId();
    const firstVote = !decision.votes.some(v => v.memberId === viewer && voteOptionIds(v).length > 0);
    this.decisionBusy.set(true);
    this.decisionError.set(null);
    try {
      const choice = decision.multiSelect
        ? (vote.optionIds ?? (vote.optionId ? [vote.optionId] : []))
        : vote.optionId;
      await this.decisionsStore.vote(decision, choice, vote.comment || undefined);
      // Changing a vote, taking it back or giving it a reason is not an answer the person was asked for: stay here.
      if (firstVote && choice !== null && choice.length > 0) this.moveOnFrom(decision.key);
    } catch (error) {
      this.decisionError.set(this.paneCopy.errorMessage(error));
    } finally {
      this.decisionBusy.set(false);
    }
  }

  /** The next decision waiting for this person, in the order the Needs you banner opens them. */
  private nextDecision(answeredKey: string): Decision | undefined {
    return this.attentionStore?.attention().decisions.find(d => d.key !== answeredKey);
  }

  /** After a vote, opens the next decision that needs one, unless the person went elsewhere or is writing here. */
  private moveOnFrom(answeredKey: string): void {
    const canMoveOn = () =>
      this.selectedKey() === `decision:${answeredKey}` && !this.decisionDetail()?.unsent();
    if (!canMoveOn() || !this.nextDecision(answeredKey)) return;
    this.stopMovingOn();
    this.movingOn.set(true);
    this.cancelMoveOn = this.delays.after(NEXT_DECISION_MS, () => {
      this.stopMovingOn();
      const next = this.nextDecision(answeredKey);
      if (next && canMoveOn()) this.onSelectWork({ kind: 'decision', key: next.key });
    });
  }

  private stopMovingOn(): void {
    this.cancelMoveOn?.();
    this.cancelMoveOn = null;
    this.movingOn.set(false);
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
