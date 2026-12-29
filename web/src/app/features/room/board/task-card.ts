import {
  ChangeDetectionStrategy,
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
  signal,
  viewChild,
} from '@angular/core';
import type { TaskChange } from '@domain/browser/board';
import type { BrowserMember } from '@domain/browser/protocol';
import { TASK_STATUSES, type Task, type TaskStatus } from '@domain/collab';
import { Avatar, type MemberView } from '../../../ui/avatar/avatar';
import { scrollIntoNearestContainer } from '../../../platform/scroll-into-container';
import { TopicStore } from '../../../state/room/topic-store';
import { Button } from '../../../ui/button/button';
import { Icon } from '../../../ui/icon/icon';
import { Select } from '../../../ui/select/select';
import type { SelectOption } from '../../../ui/select/select.model';
import { TimeAgo } from '../../../ui/time-ago/time-ago';
import { PaneCopy, toMemberView } from '../side-pane/shared/shared';
import { TopicBadge, TopicPicker } from '../topics/topics';
import { IssueChip } from './issue-chip';
import { TaskIssue } from './task-issue';

export interface TaskUpdateEvent {
  readonly task: Task;
  readonly change: TaskChange;
}

/** A task's topic picked on its card: `null` takes the task out of every topic. */
export interface TaskTopicEvent {
  readonly task: Task;
  readonly topicTag: string | null;
}

@Component({
  selector: 'li[mrTaskCard]',
  imports: [Avatar, Button, Icon, Select, TimeAgo, IssueChip, TaskIssue, TopicBadge, TopicPicker],
  templateUrl: './task-card.html',
  styleUrl: './task-card.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'mr-task-card',
    '[class.is-expanded]': 'expanded()',
    '[class.is-highlighted]': 'highlighted()',
    '[class.is-done]': 'task().status === "done"',
  },
})
export class TaskCard {
  private readonly hostEl = inject<ElementRef<HTMLLIElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly paneCopy = inject(PaneCopy);
  /** Absent outside a room page, as in tests: then the card shows no topic and offers none. */
  protected readonly topics = inject(TopicStore, { optional: true });

  protected readonly t = this.paneCopy.text;

  readonly task = input.required<Task>();
  readonly members = input<readonly BrowserMember[]>([]);
  readonly viewerId = input<string | undefined>(undefined);
  readonly disabled = input<boolean>(false);
  readonly busy = input<boolean>(false);
  readonly highlighted = input<boolean>(false);
  readonly working = input<readonly string[]>([]);
  readonly repositories = input<readonly string[] | undefined>(undefined);
  readonly avatarUrls = input<Readonly<Record<string, string>>>({});

  readonly taskUpdated = output<TaskUpdateEvent>();
  readonly taskRemoved = output<Task>();
  readonly topicChanged = output<TaskTopicEvent>();

  private readonly titleBtn = viewChild<ElementRef<HTMLButtonElement>>('titleBtn');

  protected readonly expanded = signal(false);
  protected readonly notesOpen = signal(false);
  protected readonly notesDraft = linkedSignal<Task, string | null>({
    source: this.task,
    computation: () => null,
  });

  protected readonly locked = computed(() => this.disabled() || this.busy());

  /** The task's topic as the room shows it: a curator's move wins over the tag it was given. */
  protected readonly topic = computed(() => {
    const task = this.task();
    return this.topics ? this.topics.effectiveTopic('task', task.id, task.topicTag) : task.topicTag;
  });

  /** The topic tag on the card, except when the room already shows only that topic: then every card would repeat it. */
  protected readonly shownTopic = computed(() => {
    const tag = this.topic();
    return tag && tag !== this.topics?.activeTopic() ? tag : null;
  });

  protected readonly assigneeMember = computed(() => {
    const id = this.task().assigneeId;
    return id ? this.members().find(m => m.id === id) : undefined;
  });

  private readonly assigneeAvatarUrl = computed(() => {
    const member = this.assigneeMember();
    return member ? this.avatarUrls()[member.id] : undefined;
  });

  protected readonly assigneeAvatar = computed<MemberView | null>(() => {
    const member = this.assigneeMember();
    if (!member) return null;
    return toMemberView(member, this.t().thisWork.formerMember, this.assigneeAvatarUrl());
  });

  protected readonly assigneeLabel = computed(() => {
    const member = this.assigneeMember();
    if (!member) return this.t().thisWork.unassigned;
    return member.id === this.viewerId() ? this.t().thisWork.you : member.name;
  });

  protected readonly nextStatus = computed<TaskStatus | null>(() => {
    const s = this.task().status;
    if (s === 'todo') return 'doing';
    // Review is a stop on the way, not a required one: the quick action finishes work, and accepts reviewed work.
    if (s === 'doing' || s === 'review') return 'done';
    return null;
  });

  protected readonly advanceLabel = computed(() => {
    const b = this.t().board;
    const next = this.nextStatus();
    if (next === 'doing') return b.startAction;
    if (next === 'done') return this.task().status === 'review' ? b.acceptAction : b.doneAction;
    return b.reopenAction;
  });

  protected readonly workingText = computed(() => {
    const names = this.working();
    if (names.length === 0) return '';
    return this.paneCopy.format(this.t().board.workingList, {
      names: this.paneCopy.list(names),
    });
  });

  protected readonly assigneeOptions = computed<readonly SelectOption[]>(() => {
    const b = this.t().board;
    const w = this.t().thisWork;
    const rm = this.t().roomSettings.members;
    const viewer = this.viewerId();
    return [
      { value: '', label: w.unassigned },
      ...this.members().map(m => {
        const base = m.id === viewer ? this.paneCopy.format(rm.youSuffix, { name: m.name }) : m.name;
        const label = m.role === 'agent' ? `${base} · ${b.agentSuffix}` : base;
        return { value: m.id, label };
      }),
    ];
  });

  protected readonly statusOptions = computed<readonly SelectOption<TaskStatus>[]>(() => {
    const statuses = this.t().thisWork.statuses;
    return TASK_STATUSES.map(status => ({ value: status, label: statuses[status] }));
  });

  protected readonly currentNotes = computed(() => this.notesDraft() ?? this.task().notes);

  protected readonly notesChanged = computed(() => {
    const draft = this.notesDraft();
    return draft !== null && draft !== this.task().notes;
  });

  protected readonly updatedAtMs = computed(() => Date.parse(this.task().updatedAt) || 0);

  protected readonly historyPrefix = computed(() =>
    this.paneCopy.format(this.t().board.taskHistory, {
      creator: this.creatorName(),
      updater: this.nameOf(this.task().updatedBy),
    })
  );

  protected readonly notesFieldId = computed(() => `mr-task-notes-${this.task().id}`);

  constructor() {
    effect(() => {
      if (!this.highlighted()) return;
      afterNextRender(() => {
        scrollIntoNearestContainer(this.hostEl.nativeElement);
        this.titleBtn()?.nativeElement.focus({ preventScroll: true });
      }, { injector: this.injector });
    });
  }

  protected toggleExpanded(): void {
    this.expanded.update(v => !v);
    this.notesDraft.set(null);
  }

  protected advance(): void {
    if (this.locked()) return;
    const next = this.nextStatus() ?? 'todo';
    this.taskUpdated.emit({ task: this.task(), change: { status: next } });
  }

  protected onAssigneeChange(value: string | null): void {
    if (this.locked() || value === null) return;
    this.taskUpdated.emit({
      task: this.task(),
      change: { assigneeId: value || null },
    });
  }

  protected onStatusChange(value: TaskStatus | null): void {
    if (this.locked() || !value || value === this.task().status) return;
    this.taskUpdated.emit({
      task: this.task(),
      change: { status: value },
    });
  }

  protected onIssueChange(issue: string | null): void {
    if (this.locked()) return;
    this.taskUpdated.emit({
      task: this.task(),
      change: { issue },
    });
  }

  protected onTopicChange(topicTag: string | null): void {
    if (this.locked()) return;
    this.topicChanged.emit({ task: this.task(), topicTag });
  }

  protected saveNotes(): void {
    if (this.locked() || !this.notesChanged()) return;
    this.taskUpdated.emit({
      task: this.task(),
      change: { notes: this.notesDraft() ?? '' },
    });
    this.notesDraft.set(null);
  }

  protected remove(): void {
    if (this.locked()) return;
    this.taskRemoved.emit(this.task());
  }

  /** Unknown when this device holds the task only from a later revision on (it joined after the task was created). */
  private creatorName(): string {
    const createdBy = this.task().createdBy;
    return createdBy === undefined ? this.t().thisWork.unknownCreator : this.nameOf(createdBy);
  }

  private nameOf(memberId: string): string {
    if (memberId === this.viewerId()) return this.t().thisWork.you;
    return this.members().find(m => m.id === memberId)?.name ?? this.t().thisWork.formerMember;
  }
}
