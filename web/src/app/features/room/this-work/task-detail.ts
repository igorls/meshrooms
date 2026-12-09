import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  output,
} from '@angular/core';
import { decisionOfTask, taskHistory, type WorkRef } from '@domain/browser/work-pane';
import { formatTaskThreadId } from '@domain/browser/work-threads';
import { taskEventKey, type TaskEvent } from '@domain/browser/board';
import type { Decision } from '@domain/browser/decisions';
import type { BrowserMember } from '@domain/browser/protocol';
import type { CurationUndoScope } from '@domain/browser/topic-curation';
import { TASK_STATUSES, type Task, type TaskStatus } from '@domain/collab';
import { Avatar, type MemberView } from '../../../ui/avatar/avatar';
import { Button } from '../../../ui/button/button';
import { Facts } from '../../../ui/facts/facts';
import { HistoryRail } from '../../../ui/history-rail/history-rail';
import { Notice } from '../../../ui/notice/notice';
import {
  SegmentedToggle,
  type SegmentedToggleOption,
} from '../../../ui/segmented-toggle/segmented-toggle';
import { TimeAgo } from '../../../ui/time-ago/time-ago';
import { Tooltip } from '../../../ui/tooltip/tooltip';
import { IssueChip } from '../board/board';
import { PaneCopy, describeTaskHistory, toMemberView } from '../side-pane/shared/shared';
import { TopicStore } from '../../../state/room/topic-store';
import { TopicPicker } from '../topics/topics';
import { WorkGlyph } from './work-glyph';
import { WorkThread } from './work-thread';

export interface TaskStatusRequest {
  readonly task: Task;
  readonly status: TaskStatus;
}

export interface TaskTopicRequest {
  readonly task: Task;
  readonly topicTag: string | null;
}

interface HistoryRowView {
  readonly id: string;
  readonly avatar: MemberView;
  readonly description: string;
  readonly at: number;
}

@Component({
  selector: 'mr-task-detail',
  imports: [
    Avatar,
    Button,
    Facts,
    HistoryRail,
    IssueChip,
    Notice,
    SegmentedToggle,
    TimeAgo,
    Tooltip,
    WorkGlyph,
    WorkThread,
    TopicPicker,
  ],
  templateUrl: './task-detail.html',
  styleUrl: './task-detail.css',
})
export class TaskDetail {
  private readonly paneCopy = inject(PaneCopy);
  private readonly injector = inject(Injector);
  protected readonly t = this.paneCopy.text;
  /** Absent outside a room page, as in tests: then the topic isn't offered. */
  protected readonly topics = inject(TopicStore, { optional: true });

  readonly task = input.required<Task>();
  readonly tasks = input<readonly Task[]>([]);
  readonly decisions = input<readonly Decision[]>([]);
  readonly events = input<readonly TaskEvent[]>([]);
  readonly members = input<readonly BrowserMember[]>([]);
  readonly viewerId = input<string | undefined>(undefined);
  readonly disabled = input<boolean>(false);
  readonly pendingStatus = input<TaskStatus | null>(null);
  readonly statusError = input<string | null>(null);
  readonly avatarUrls = input<Readonly<Record<string, string>>>({});
  readonly undoPending = input<boolean>(false);

  readonly selectWork = output<WorkRef>();
  readonly statusRequested = output<TaskStatusRequest>();
  readonly topicRequested = output<TaskTopicRequest>();
  readonly undoTopic = output<{ readonly scope: CurationUndoScope; readonly key: string }>();
  readonly showOnBoard = output<string>();

  protected readonly effectiveTopicTag = computed(() => {
    const task = this.task();
    return this.topics ? this.topics.effectiveTopic('task', task.id, task.topicTag) : task.topicTag;
  });

  protected readonly topicCurated = computed(() => this.topics?.curatedOf('task', this.task().id));

  protected readonly canUndoTopic = computed(() => {
    if (this.disabled() || !this.topicCurated()) return false;
    const id = this.viewerId();
    if (!id) return false;
    return this.members().find(m => m.id === id)?.role !== 'agent';
  });

  protected readonly undoTopicTitle = computed(() => {
    const info = this.topicCurated();
    const tw = this.t().thisWork;
    if (info?.scope === 'merge') {
      return info.byName
        ? this.paneCopy.format(tw.topicUndoMergeTitle, { curator: info.byName })
        : tw.topicUndoMergeTitleFallback;
    }
    return info?.byName
      ? this.paneCopy.format(tw.topicUndoTitle, { curator: info.byName })
      : tw.topicUndoTitleFallback;
  });

  protected readonly undoTopicAria = computed(() => {
    const info = this.topicCurated();
    const tw = this.t().thisWork;
    return info?.byName
      ? this.paneCopy.format(tw.topicUndoAria, { curator: info.byName })
      : tw.topicUndoAriaFallback;
  });

  protected readonly toggleStatus = linkedSignal<
    { readonly status: TaskStatus; readonly pending: TaskStatus | null; readonly error: string | null },
    TaskStatus
  >({
    source: () => ({
      status: this.task().status,
      pending: this.pendingStatus(),
      error: this.statusError(),
    }),
    computation: src => src.pending ?? src.status,
  });

  protected readonly statusOptions = computed<readonly SegmentedToggleOption<TaskStatus>[]>(() => {
    const labels = this.t().thisWork.statuses;
    const lock = this.disabled() || this.pendingStatus() !== null;
    return TASK_STATUSES.map(status => ({
      value: status,
      label: labels[status],
      tone: status,
      disabled: lock,
    }));
  });

  protected readonly threadId = computed(() => formatTaskThreadId(this.task().id));

  protected readonly updatedAtMs = computed(() => Date.parse(this.task().updatedAt) || 0);

  protected readonly updatedByLabel = computed(() =>
    this.paneCopy.format(this.t().thisWork.updatedBy, {
      ago: '',
      name: this.nameOf(this.task().updatedBy, false),
    }).trim()
  );

  protected readonly updatedActorName = computed(() =>
    this.nameOf(this.task().updatedBy, false)
  );

  protected readonly ownerView = computed(() => {
    const assigneeId = this.task().assigneeId;
    return assigneeId ? this.personInfo(assigneeId) : null;
  });

  /** Unknown when this device holds the task only from a later revision on (it joined after the task was created). */
  protected readonly creatorView = computed(() => {
    const createdBy = this.task().createdBy;
    if (createdBy !== undefined) return this.personInfo(createdBy);
    const name = this.t().thisWork.unknownCreator;
    return { name, avatar: toMemberView(undefined, name, undefined) };
  });

  protected readonly assignerView = computed(() => {
    const task = this.task();
    if (!task.assignedBy || task.assignedBy === task.createdBy) return null;
    return this.personInfo(task.assignedBy);
  });

  private readonly rawHistory = computed(() =>
    taskHistory([...this.events()], this.task().id)
  );

  protected readonly createdAtMs = computed(() => {
    const created = this.rawHistory().find(e => e.created);
    return created ? created.at : null;
  });

  protected readonly sourceDecision = computed(() =>
    decisionOfTask(this.task(), [...this.decisions()], [...this.tasks()]) ?? null
  );

  protected readonly historyRows = computed<readonly HistoryRowView[]>(() => {
    const mapName = (memberId: string, subject = false) => this.nameOf(memberId, subject);
    return this.rawHistory().map(event => ({
      id: taskEventKey(event),
      avatar: this.memberView(event.memberId),
      description: describeTaskHistory(event, mapName, this.paneCopy, true),
      at: event.at,
    }));
  });

  private lastFocusedTaskId: string | null = null;
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  constructor() {
    effect(() => {
      const id = this.task().id;
      if (this.lastFocusedTaskId === id) return;
      this.lastFocusedTaskId = id;
      afterNextRender(
        () => {
          const title = this.host.nativeElement.querySelector<HTMLElement>('h3');
          if (!title) return;
          title.tabIndex = -1;
          title.focus({ preventScroll: true });
        },
        { injector: this.injector }
      );
    });
  }

  protected onSelectStatus(next: TaskStatus): void {
    const current = this.task().status;
    if (this.disabled() || this.pendingStatus() !== null || next === current) {
      this.toggleStatus.set(this.pendingStatus() ?? current);
      return;
    }
    this.statusRequested.emit({ task: this.task(), status: next });
  }

  protected openSourceDecision(): void {
    const decision = this.sourceDecision();
    if (decision) {
      this.selectWork.emit({ kind: 'decision', key: decision.key });
    }
  }

  protected onUndoTopic(): void {
    const info = this.topicCurated();
    if (!info || !this.canUndoTopic() || this.undoPending()) return;
    this.undoTopic.emit({ scope: info.scope, key: info.key });
  }

  private personInfo(memberId: string): { readonly name: string; readonly avatar: MemberView } {
    return {
      name: this.nameOf(memberId, false),
      avatar: this.memberView(memberId),
    };
  }

  private memberView(memberId: string): MemberView {
    const member = this.members().find(m => m.id === memberId);
    const urls = this.avatarUrls();
    const avatarUrl = Object.prototype.hasOwnProperty.call(urls, memberId) ? urls[memberId] : undefined;
    return toMemberView(member, this.t().thisWork.formerMember, avatarUrl);
  }

  private nameOf(memberId: string, subject: boolean): string {
    const tw = this.t().thisWork;
    if (memberId === this.viewerId()) {
      return subject ? tw.youSubject : tw.you;
    }
    return this.members().find(m => m.id === memberId)?.name ?? tw.formerMember;
  }
}
