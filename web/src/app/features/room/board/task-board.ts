import {
  Component,
  DestroyRef,
  ElementRef,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import {
  issueFromTitle,
  issueLabel,
  issueLinkFrom,
  type TaskChange,
} from '@domain/browser/board';
import type { BrowserMember } from '@domain/browser/protocol';
import {
  TASK_STATUSES,
  groupTasks,
  matchesTaskFilter,
  type Task,
  type TaskFilter,
  type TaskStatus,
} from '@domain/collab';
import { WIDE_BOARD_PX } from '../../../platform/breakpoints';
import { PrefsStore } from '../../../state/prefs/prefs-store';
import { BoardStore } from '../../../state/room/board-store';
import { RoomStore } from '../../../state/room/room-store';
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
import { TaskCard, type TaskUpdateEvent } from './task-card';

const DONE_PREVIEW = 10;
const SEGMENTED_AGENT_LIMIT = 6;

interface ColumnView {
  readonly status: TaskStatus;
  readonly headingId: string;
  readonly label: string;
  readonly total: number;
  readonly items: readonly Task[];
  readonly folded: boolean;
  readonly canExpandAll: boolean;
  readonly emptyText: string;
}

@Component({
  selector: 'mr-task-board',
  imports: [Button, Icon, Notice, SegmentedToggle, Select, TaskCard],
  templateUrl: './task-board.html',
  styleUrl: './task-board.css',
  host: {
    class: 'mr-task-board',
    '[class.is-wide]': 'isWide()',
    '[hidden]': '!open()',
  },
})
export class TaskBoard {
  private readonly hostEl = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly destroyRef = inject(DestroyRef);
  private readonly paneCopy = inject(PaneCopy);
  private readonly prefs = inject(PrefsStore, { optional: true });
  private readonly boardStore = inject(BoardStore, { optional: true });
  private readonly roomStore = inject(RoomStore, { optional: true });

  protected readonly t = this.paneCopy.text;
  protected readonly common = this.paneCopy.common;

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
  protected readonly isWide = signal(false);

  protected readonly effectiveTasks = computed<readonly Task[]>(
    () => this.tasks() ?? this.boardStore?.tasks() ?? []
  );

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
    const rm = this.t().roomDetails.members;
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
    const list = this.effectiveTasks();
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
    const list = this.effectiveTasks();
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
    return '';
  });

  protected readonly columns = computed<readonly ColumnView[]>(() => {
    const b = this.t().board;
    const statuses = this.t().thisWork.statuses;
    const list = this.effectiveTasks();
    const active = this.activeFilter();
    const groups = groupTasks([...list], active, this.effectiveViewerId());
    const wide = this.isWide();
    const doneExpanded = this.doneOpen();
    const showAll = this.allDone();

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
      const shown = isDone && !showAll ? items.slice(0, DONE_PREVIEW) : items;
      return {
        status,
        headingId: `board-${status}`,
        label: statuses[status],
        total: items.length,
        items: shown,
        folded,
        canExpandAll: isDone && items.length > DONE_PREVIEW,
        emptyText: active === 'all' ? emptyMap[status] : b.emptyFiltered,
      };
    });
  });

  constructor() {
    afterNextRender(() => {
      const el = this.hostEl.nativeElement;
      const win = el.ownerDocument.defaultView as (Window & { ResizeObserver?: typeof ResizeObserver }) | null;
      if (!win?.ResizeObserver) return;
      const measure = () => {
        this.isWide.set(el.offsetWidth >= WIDE_BOARD_PX);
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
      if (task.status !== 'done') return;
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

  protected onAgentSelectChange(next: string | null): void {
    if (!next) {
      this.filter.set('all');
      return;
    }
    this.filter.set(next as TaskFilter);
  }

  protected toggleDoneFold(): void {
    const next = !this.doneOpen();
    this.doneOpen.set(next);
    this.prefs?.setBoardDone(next);
  }

  protected async submitNewTask(event: Event): Promise<void> {
    event.preventDefault();
    const raw = this.titleDraft().trim();
    if (!raw || this.busy() || this.titleTooLong() || this.disabled()) return;

    const pasted = this.pastedIssue();
    const assignee = this.assigneeDraft() || null;
    const change: TaskChange = pasted
      ? { title: issueLabel(pasted), issue: pasted, assigneeId: assignee }
      : { title: raw, assigneeId: assignee };

    this.boardError.set(null);
    this.busy.set(true);
    try {
      this.taskCreated.emit(change);
      if (this.autoPersist() && this.boardStore) {
        await this.boardStore.changeTask(change);
      }
      this.titleDraft.set('');
      this.assigneeDraft.set('');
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
