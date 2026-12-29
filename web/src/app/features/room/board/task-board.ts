import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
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
import {
  issueFromTitle,
  issueLabel,
  issueLinkFrom,
  type TaskChange,
} from '@domain/browser/board';
import type { BrowserMember } from '@domain/browser/protocol';
import { topicMatchesFilter } from '@domain/browser/work-topics';
import {
  TASK_STATUSES,
  groupTasks,
  matchesTaskFilter,
  type Task,
  type TaskFilter,
  type TaskStatus,
} from '@domain/collab';
import { LayoutState } from '../../../platform/layout-state';
import { WIDE_BOARD_PX } from '../../../platform/breakpoints';
import { PrefsStore } from '../../../state/prefs/prefs-store';
import { SidePanelStore } from '../../../state/prefs/side-panel-store';
import { BoardStore } from '../../../state/room/board-store';
import { RoomStore } from '../../../state/room/room-store';
import { TopicStore } from '../../../state/room/topic-store';
import { Button } from '../../../ui/button/button';
import { Icon } from '../../../ui/icon/icon';
import { Notice } from '../../../ui/notice/notice';
import {
  SegmentedToggle,
  type SegmentedToggleOption,
} from '../../../ui/segmented-toggle/segmented-toggle';
import { Select } from '../../../ui/select/select';
import type { SelectOption } from '../../../ui/select/select.model';
import { PaneCopy } from '../side-pane/shared/shared';
import { WorkNav } from '../side-pane/work-nav';
import { topicLabel } from '../topics/topics';
import { TaskCard, type TaskTopicEvent, type TaskUpdateEvent } from './task-card';

const DONE_PREVIEW = 10;
/** Cards a stage shows in the panel before the rest wait behind Show more; wide columns scroll on their own instead. */
const STAGE_PREVIEW = 5;
const SEGMENTED_AGENT_LIMIT = 6;

interface ColumnView {
  readonly status: TaskStatus;
  readonly headingId: string;
  readonly label: string;
  readonly total: number;
  readonly items: readonly Task[];
  readonly folded: boolean;
  readonly canExpandAll: boolean;
  /** How many cards wait behind Show more, or were let out by it; 0 when all of them fit. */
  readonly more: number;
  readonly expanded: boolean;
  readonly emptyText: string;
}

@Component({
  selector: 'mr-task-board',
  imports: [Button, Icon, Notice, SegmentedToggle, Select, TaskCard, WorkNav],
  templateUrl: './task-board.html',
  styleUrl: './task-board.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'mr-task-board',
    '[class.is-wide]': 'isWide()',
    '[hidden]': '!open()',
    '(keydown.escape)': 'onEscape($event)',
  },
})
export class TaskBoard {
  private readonly hostEl = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly destroyRef = inject(DestroyRef);
  private readonly paneCopy = inject(PaneCopy);
  /** The phone layout: whose tasks to show is one scrolling row there, not a block of wrapped rows. */
  protected readonly phone = inject(LayoutState).viewportCompact;
  private readonly sidePanel = inject(SidePanelStore);
  private readonly titleEl = viewChild<ElementRef<HTMLHeadingElement>>('titleEl');
  private readonly prefs = inject(PrefsStore, { optional: true });
  private readonly boardStore = inject(BoardStore, { optional: true });
  private readonly roomStore = inject(RoomStore, { optional: true });
  /** The room's shown topic, shared with the conversation; absent outside a room page, as in tests. */
  private readonly topics = inject(TopicStore, { optional: true });

  protected readonly t = this.paneCopy.text;
  protected readonly common = this.paneCopy.common;
  protected readonly noWorking: readonly string[] = [];

  readonly tasks = input<readonly Task[] | null>(null);
  readonly members = input<readonly BrowserMember[] | null>(null);
  readonly viewerId = input<string | undefined>(undefined);
  readonly disabled = input<boolean>(false);
  readonly paired = input<boolean>(false);
  readonly highlight = input<string | undefined>(undefined);
  readonly working = input<Readonly<Record<string, readonly string[]>>>({});
  readonly repositories = input<readonly string[] | undefined>(undefined);
  readonly avatarUrls = input<Readonly<Record<string, string>>>({});
  readonly open = input<boolean>(true);
  readonly autoPersist = input<boolean>(true);

  readonly closed = output();
  readonly taskCreated = output<TaskChange>();
  readonly taskUpdated = output<TaskUpdateEvent>();
  readonly taskRemoved = output<Task>();

  protected readonly titleDraft = signal('');
  protected readonly assigneeDraft = signal('');
  protected readonly busy = signal(false);
  protected readonly boardError = signal<string | null>(null);
  protected readonly filter = signal<TaskFilter>('all');
  protected readonly doneOpen = signal(this.prefs?.boardDone() ?? false);
  protected readonly allDone = signal(false);
  private readonly expandedStages = signal<ReadonlySet<TaskStatus>>(new Set());
  protected readonly isWide = signal(false);

  protected readonly effectiveTasks = computed<readonly Task[]>(
    () => this.tasks() ?? this.boardStore?.tasks() ?? []
  );

  /** The topic the room shows, the conversation and the board alike; `null` shows every topic. */
  protected readonly activeTopic = computed(() => this.topics?.activeTopic() ?? null);

  /**
   * The tasks in the shown topic, with the topics inside it. A task opened from elsewhere stays on the board even when it
   * is in another topic, so showing it never changes what the conversation shows.
   */
  protected readonly topicTasks = computed<readonly Task[]>(() => {
    const list = this.effectiveTasks();
    const topic = this.activeTopic();
    if (topic === null) return list;
    const keep = this.highlight();
    const moved = this.movedHere();
    return list.filter(t => t.id === keep || moved.has(t.id) || topicMatchesFilter(this.topicOf(t), topic));
  });

  /**
   * Tasks moved to another topic from their card while this topic is shown. They stay where they are, with their new
   * topic on them, so the card someone is editing doesn't vanish under them; showing another topic lets them go.
   */
  private readonly movedHere = signal<ReadonlySet<string>>(new Set());

  /** Each topic that holds tasks, with its open ones counted (its inner topics' included), in the room's topic order. */
  protected readonly topicOptions = computed<readonly SelectOption[]>(() => {
    const topics = this.topics;
    if (!topics) return [];
    const list = this.effectiveTasks();
    const active = this.activeTopic();
    const tags = list.map(t => this.topicOf(t));
    const options: SelectOption[] = [];
    for (const node of topics.flat()) {
      let open = 0;
      let any = false;
      for (let i = 0; i < list.length; i++) {
        if (!topicMatchesFilter(tags[i], node.path)) continue;
        any = true;
        if (list[i].status !== 'done') open++;
      }
      if (any || node.path === active) options.push({ value: node.path, label: `${topicLabel(node.path)} (${String(open)})` });
    }
    if (options.length === 0) return [];
    return [{ value: '', label: this.t().board.filterTopicAll }, ...options];
  });

  protected readonly topicSelectValue = computed(() => this.activeTopic() ?? '');

  protected readonly effectiveMembers = computed<readonly BrowserMember[]>(
    () => this.members() ?? this.roomStore?.members() ?? []
  );

  protected readonly effectiveViewerId = computed<string | undefined>(
    () => this.viewerId() ?? this.roomStore?.memberId()
  );

  protected readonly effectiveRepositories = computed<readonly string[] | undefined>(
    () => this.repositories() ?? this.roomStore?.repositories()
  );

  protected readonly openCount = computed(
    () => this.effectiveTasks().filter(t => t.status !== 'done').length
  );

  protected readonly subtitle = computed(() => {
    const b = this.t().board;
    return this.paneCopy.plural(
      this.paired() ? b.subtitlePaired : b.subtitlePublic,
      this.openCount()
    );
  });

  protected readonly assigneeOptions = computed<readonly SelectOption[]>(() => {
    const b = this.t().board;
    const w = this.t().thisWork;
    const rm = this.t().roomSettings.members;
    const viewer = this.effectiveViewerId();
    return [
      { value: '', label: w.unassigned },
      ...this.effectiveMembers().map(m => {
        const base = m.id === viewer ? this.paneCopy.format(rm.youSuffix, { name: m.name }) : m.name;
        const label = m.role === 'agent' ? `${base} · ${b.agentSuffix}` : base;
        return { value: m.id, label };
      }),
    ];
  });

  protected readonly agentFilters = computed<readonly { readonly key: TaskFilter; readonly name: string; readonly count: number }[]>(() => {
    const list = this.topicTasks();
    return this.effectiveMembers()
      .filter(m => m.role === 'agent' && list.some(t => t.assigneeId === m.id))
      .map(m => ({
        key: `member:${m.id}` as TaskFilter,
        name: m.name,
        count: list.filter(t => t.status !== 'done' && t.assigneeId === m.id).length,
      }));
  });

  protected readonly useAgentSelect = computed(
    () => this.agentFilters().length > SEGMENTED_AGENT_LIMIT
  );

  protected readonly activeFilter = computed<TaskFilter>(() => {
    const current = this.filter();
    if (current === 'all' || current === 'unassigned') return current;
    if (current === 'mine') return this.effectiveViewerId() ? 'mine' : 'all';
    return this.agentFilters().some(f => f.key === current) ? current : 'all';
  });

  protected readonly segmentedFilterOptions = computed<readonly SegmentedToggleOption<TaskFilter>[]>(() => {
    const b = this.t().board;
    const list = this.topicTasks();
    const viewer = this.effectiveViewerId();
    const openMatching = (key: TaskFilter) =>
      list.filter(t => t.status !== 'done' && matchesTaskFilter(t, key, viewer)).length;

    const base: SegmentedToggleOption<TaskFilter>[] = [
      { value: 'all', label: `${b.filterAll} (${String(openMatching('all'))})` },
      ...(viewer ? [{ value: 'mine' as TaskFilter, label: `${b.filterMine} (${String(openMatching('mine'))})` }] : []),
      { value: 'unassigned', label: `${b.filterUnassigned} (${String(openMatching('unassigned'))})` },
    ];
    if (this.useAgentSelect()) return base;
    return [
      ...base,
      ...this.agentFilters().map(a => ({
        value: a.key,
        label: `${a.name} (${String(a.count)})`,
      })),
    ];
  });

  protected readonly segmentedFilterValue = computed<TaskFilter>(() => {
    const active = this.activeFilter();
    if (this.useAgentSelect() && active.startsWith('member:')) {
      return 'all';
    }
    return active;
  });

  protected readonly agentSelectOptions = computed<readonly SelectOption[]>(() => {
    const b = this.t().board;
    return [
      { value: '', label: b.filterAgentSelectAll },
      ...this.agentFilters().map(a => ({
        value: a.key,
        label: `${a.name} (${String(a.count)})`,
      })),
    ];
  });

  protected readonly agentSelectValue = computed<string>(() => {
    const active = this.activeFilter();
    return active.startsWith('member:') ? active : '';
  });

  protected readonly pastedIssue = computed(() => {
    const repos = this.effectiveRepositories();
    return repos && repos.length > 0 ? issueLinkFrom(this.titleDraft()) : undefined;
  });

  protected readonly titleTooLong = computed(
    () => !this.pastedIssue() && this.titleDraft().trim().length > 120
  );

  protected readonly titleIssue = computed(() => {
    if (this.pastedIssue() || this.titleTooLong()) return undefined;
    return issueFromTitle(this.titleDraft(), this.effectiveRepositories());
  });

  protected readonly addHint = computed(() => {
    const b = this.t().board;
    const issue = this.pastedIssue() ?? this.titleIssue();
    if (issue) return this.paneCopy.format(b.hintLinksIssue, { issue: issueLabel(issue) });
    if (this.titleTooLong()) return b.hintTooLong;
    const topic = this.activeTopic();
    if (topic !== null && this.titleDraft().trim()) return this.paneCopy.format(b.hintTopic, { topic: topicLabel(topic) });
    return '';
  });

  protected readonly columns = computed<readonly ColumnView[]>(() => {
    const b = this.t().board;
    const statuses = this.t().thisWork.statuses;
    const list = this.topicTasks();
    const active = this.activeFilter();
    const filtered = active !== 'all' || this.activeTopic() !== null;
    const groups = groupTasks([...list], active, this.effectiveViewerId());
    const wide = this.isWide();
    const doneExpanded = this.doneOpen();
    const showAll = this.allDone();
    const expandedStages = this.expandedStages();

    const emptyMap: Record<TaskStatus, string> = {
      todo: b.emptyTodo,
      doing: b.emptyDoing,
      review: b.emptyReview,
      done: b.emptyDone,
    };

    return TASK_STATUSES.map(status => {
      const items = groups[status];
      const isDone = status === 'done';
      const folded = isDone && !wide && !doneExpanded;
      const expanded = expandedStages.has(status);
      const more = isDone || wide ? 0 : Math.max(0, items.length - STAGE_PREVIEW);
      const shown = isDone
        ? (showAll ? items : items.slice(0, DONE_PREVIEW))
        : more > 0 && !expanded ? items.slice(0, STAGE_PREVIEW) : items;
      return {
        status,
        headingId: `board-${status}`,
        label: statuses[status],
        total: items.length,
        items: shown,
        folded,
        canExpandAll: isDone && items.length > DONE_PREVIEW,
        more,
        expanded,
        emptyText: filtered ? b.emptyFiltered : emptyMap[status],
      };
    });
  });

  constructor() {
    effect(() => {
      this.activeTopic();
      untracked(() => {
        if (this.movedHere().size > 0) this.movedHere.set(new Set());
      });
    });

    // Opened by the person, the board starts on its name, as the other sections do; not when it opened with the room.
    const injector = inject(Injector);
    effect(() => {
      if (!this.open() || untracked(() => this.sidePanel.panel().restored)) return;
      afterNextRender(() => { this.titleEl()?.nativeElement.focus({ preventScroll: true }); }, { injector });
    });

    afterNextRender(() => {
      const el = this.hostEl.nativeElement;
      const win = el.ownerDocument.defaultView as (Window & { ResizeObserver?: typeof ResizeObserver }) | null;
      if (!win?.ResizeObserver) return;
      const measure = (entries?: readonly ResizeObserverEntry[]) => {
        const inlineSize = entries?.[0]?.borderBoxSize?.[0]?.inlineSize ?? el.offsetWidth;
        this.isWide.set(inlineSize >= WIDE_BOARD_PX);
      };
      measure();
      const observer = new win.ResizeObserver(measure);
      observer.observe(el);
      this.destroyRef.onDestroy(() => {
        observer.disconnect();
      });
    });

    effect(() => {
      const id = this.highlight();
      if (!id) return;
      const tasks = untracked(() => this.effectiveTasks());
      const viewer = untracked(() => this.effectiveViewerId());
      const task = tasks.find(t => t.id === id);
      if (!task) return;
      const active = untracked(() => this.activeFilter());
      const shownFilter = matchesTaskFilter(task, active, viewer) ? active : 'all';
      if (shownFilter !== active) {
        this.filter.set('all');
      }
      if (task.status !== 'done') {
        const stage = groupTasks([...tasks], shownFilter, viewer)[task.status];
        if (stage.findIndex(t => t.id === task.id) >= STAGE_PREVIEW) this.setStageExpanded(task.status, true);
        return;
      }
      this.doneOpen.set(true);
      const doneList = groupTasks([...tasks], shownFilter, viewer).done;
      if (!doneList.slice(0, DONE_PREVIEW).some(t => t.id === task.id)) {
        this.allDone.set(true);
      }
    });
  }

  protected onSegmentedFilterChange(next: TaskFilter): void {
    this.filter.set(next);
  }

  protected onTopicFilterChange(next: string | null): void {
    this.topics?.setActiveTopic(next || null);
  }

  protected onAgentSelectChange(next: string | null): void {
    if (!next) {
      this.filter.set('all');
      return;
    }
    this.filter.set(next as TaskFilter);
  }

  protected setStageExpanded(status: TaskStatus, expanded: boolean): void {
    const next = new Set(this.expandedStages());
    if (expanded) next.add(status);
    else next.delete(status);
    this.expandedStages.set(next);
  }

  protected toggleDoneFold(): void {
    const next = !this.doneOpen();
    this.doneOpen.set(next);
    this.prefs?.setBoardDone(next);
  }

  /** Escape closes the board like every other part of the Work panel; an open list inside it takes the key first. */
  protected onEscape(event: Event): void {
    if (event.target instanceof Element && event.target.closest('[aria-expanded="true"][aria-haspopup]')) return;
    event.stopPropagation();
    this.closed.emit();
  }

  protected async submitNewTask(event: Event): Promise<void> {
    event.preventDefault();
    const raw = this.titleDraft().trim();
    if (!raw || this.busy() || this.titleTooLong() || this.disabled()) return;

    const pasted = this.pastedIssue();
    const assignee = this.assigneeDraft() || null;
    // Like a message from the composer, a new task goes in the topic the room shows.
    const topic = this.activeTopic();
    const change: TaskChange = {
      ...(pasted ? { title: issueLabel(pasted), issue: pasted } : { title: raw }),
      assigneeId: assignee,
      ...(topic !== null ? { topicTag: topic } : {}),
    };

    this.boardError.set(null);
    this.busy.set(true);
    try {
      this.taskCreated.emit(change);
      if (this.autoPersist() && this.boardStore) {
        await this.boardStore.changeTask(change);
      }
      this.titleDraft.set('');
      this.assigneeDraft.set('');
      // A new task goes last, which a cut list would leave out: the person sees what they just added.
      if ((this.columns().find(col => col.status === 'todo')?.total ?? 0) >= STAGE_PREVIEW) this.setStageExpanded('todo', true);
    } catch (err) {
      this.boardError.set(this.paneCopy.errorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }

  protected async onTaskUpdated(ev: TaskUpdateEvent): Promise<void> {
    this.boardError.set(null);
    this.busy.set(true);
    try {
      this.taskUpdated.emit(ev);
      if (this.autoPersist() && this.boardStore) {
        await this.boardStore.changeTask(ev.change, ev.task);
      }
    } catch (err) {
      this.boardError.set(this.paneCopy.errorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }

  /**
   * A topic picked on a card, the way This work sets one: the task's own tag changes, and where a curator moved the task,
   * the room's topic record moves with it so the pick is what the room shows.
   */
  protected async onTopicChanged(ev: TaskTopicEvent): Promise<void> {
    if ((this.topicOf(ev.task) ?? null) === ev.topicTag) return;
    const curated = this.topics?.hasOverlay('task', ev.task.id) ?? false;
    if (this.activeTopic() !== null) {
      this.movedHere.update(ids => new Set(ids).add(ev.task.id));
    }
    this.boardError.set(null);
    this.busy.set(true);
    try {
      if ((ev.task.topicTag ?? null) !== ev.topicTag) {
        const change: TaskChange = { topicTag: ev.topicTag };
        this.taskUpdated.emit({ task: ev.task, change });
        if (this.autoPersist() && this.boardStore) {
          await this.boardStore.changeTask(change, ev.task);
        }
      }
      if (curated && this.topics) {
        await this.topics.assignTopic('task', ev.task.id, ev.topicTag);
      }
    } catch (err) {
      this.boardError.set(this.paneCopy.errorMessage(err, this.t().thisWork.topicFailed));
    } finally {
      this.busy.set(false);
    }
  }

  private topicOf(task: Task): string | undefined {
    return this.topics ? this.topics.effectiveTopic('task', task.id, task.topicTag) : task.topicTag;
  }

  protected async onTaskRemoved(task: Task): Promise<void> {
    this.boardError.set(null);
    this.busy.set(true);
    try {
      this.taskRemoved.emit(task);
      if (this.autoPersist() && this.boardStore) {
        await this.boardStore.changeTask({}, task, true);
      }
    } catch (err) {
      this.boardError.set(this.paneCopy.errorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }
}
