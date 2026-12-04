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
  signal,
  viewChild,
  viewChildren,
} from '@angular/core';
import { TODO_PREVIEW, workCount, type WorkList as DomainWorkList, type WorkRef } from '@domain/browser/work-pane';
import { formatDecisionKeyThreadId, formatTaskThreadId } from '@domain/browser/work-threads';
import { voteOptionIds, type Decision } from '@domain/browser/decisions';
import type { BrowserMember } from '@domain/browser/protocol';
import type { Task } from '@domain/collab';
import type { ThreadSummaryView } from '../../../data-plane/protocol.model';
import { Button } from '../../../ui/button/button';
import {
  PaneCopy,
  formatDecisionSummary,
  formatTimeLeft,
} from '../side-pane/shared/shared';
import { WorkGlyph } from './work-glyph';
import { WorkRow, type WorkRowItem } from './work-row';

interface WorkGroupSection {
  readonly id: 'doing' | 'review' | 'decisions' | 'todo' | 'done';
  readonly label: string;
  readonly totalCount: number;
  readonly rows: readonly WorkRowItem[];
  readonly hasMoreTodo: boolean;
}

@Component({
  selector: 'mr-work-list',
  imports: [Button, WorkGlyph, WorkRow],
  templateUrl: './work-list.html',
  styleUrl: './work-list.css',
})
export class WorkList {
  private readonly paneCopy = inject(PaneCopy);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  protected readonly t = this.paneCopy.text;

  readonly list = input.required<DomainWorkList>();
  readonly totalTasks = input<number>(0);
  readonly members = input<readonly BrowserMember[]>([]);
  readonly viewerId = input<string | undefined>(undefined);
  readonly viewerIsPerson = input<boolean>(false);
  readonly now = input<number>(Date.now());
  readonly threadSummaries = input<Readonly<Record<string, ThreadSummaryView>>>({});
  readonly returnTo = input<string | undefined>(undefined);
  readonly focusFirstTrigger = input<number>(0);

  readonly selectWork = output<WorkRef>();
  readonly openBoard = output();

  protected readonly allTodo = signal(false);

  private readonly rowComponents = viewChildren(WorkRow);
  private readonly emptyBtn = viewChild<ElementRef<HTMLButtonElement>>('emptyBtn');

  protected readonly hasWork = computed(() => workCount(this.list()) > 0);

  protected readonly emptyActionLabel = computed(() =>
    this.totalTasks() > 0 ? this.t().thisWork.openTaskBoard : this.t().thisWork.addTask
  );

  protected readonly todoToggleLabel = computed(() =>
    this.allTodo()
      ? this.t().thisWork.showFewerTodo
      : this.paneCopy.format(this.t().thisWork.showAllTodo, { n: this.list().todo.length })
  );

  protected readonly groups = computed<readonly WorkGroupSection[]>(() => {
    const l = this.list();
    const g = this.t().thisWork.groups;
    const todoVisible = this.allTodo() ? l.todo : l.todo.slice(0, TODO_PREVIEW);
    const sections: WorkGroupSection[] = [
      {
        id: 'doing',
        label: g.doing,
        totalCount: l.doing.length,
        rows: l.doing.map(task => this.toTaskRow(task)),
        hasMoreTodo: false,
      },
      {
        id: 'review',
        label: g.review,
        totalCount: l.review.length,
        rows: l.review.map(task => this.toTaskRow(task)),
        hasMoreTodo: false,
      },
      {
        id: 'decisions',
        label: g.decisions,
        totalCount: l.decisions.length,
        rows: l.decisions.map(decision => this.toDecisionRow(decision)),
        hasMoreTodo: false,
      },
      {
        id: 'todo',
        label: g.todo,
        totalCount: l.todo.length,
        rows: todoVisible.map(task => this.toTaskRow(task)),
        hasMoreTodo: l.todo.length > TODO_PREVIEW,
      },
      {
        id: 'done',
        label: g.done,
        totalCount: l.done.length,
        rows: l.done.map(task => this.toTaskRow(task)),
        hasMoreTodo: false,
      },
    ];
    return sections.filter(s => s.totalCount > 0);
  });

  private lastReturnTo: string | undefined;
  private lastFirstTrigger = 0;

  constructor() {
    effect(() => {
      const target = this.returnTo();
      if (!target || target === this.lastReturnTo) return;
      this.lastReturnTo = target;
      afterNextRender(
        () => {
          const match = this.rowComponents().find(row => row.item().workKey === target);
          if (match) {
            match.focusButton();
          } else {
            this.focusFirst();
          }
        },
        { injector: this.injector }
      );
    });

    effect(() => {
      const trigger = this.focusFirstTrigger();
      if (trigger <= 0 || trigger === this.lastFirstTrigger) return;
      this.lastFirstTrigger = trigger;
      afterNextRender(
        () => {
          this.focusFirst();
        },
        { injector: this.injector }
      );
    });
  }

  focusFirst(): void {
    const firstRow = this.rowComponents().at(0);
    if (firstRow) {
      firstRow.focusButton();
      return;
    }
    const empty = this.emptyBtn()?.nativeElement;
    if (empty) {
      empty.focus();
      return;
    }
    const container = this.host.nativeElement;
    container.tabIndex = -1;
    container.focus();
  }

  protected toggleAllTodo(): void {
    this.allTodo.update(v => !v);
  }

  protected onRowPicked(workKey: string): void {
    if (workKey.startsWith('task:')) {
      this.selectWork.emit({ kind: 'task', id: workKey.slice('task:'.length) });
    } else if (workKey.startsWith('decision:')) {
      this.selectWork.emit({ kind: 'decision', key: workKey.slice('decision:'.length) });
    }
  }

  private toTaskRow(task: Task): WorkRowItem {
    const tw = this.t().thisWork;
    const metaLead = task.assigneeId ? this.nameOf(task.assigneeId) : tw.unassigned;
    const summary = this.threadSummary(formatTaskThreadId(task.id));
    return {
      workKey: `task:${task.id}`,
      glyph: task.status,
      title: task.title,
      metaLead,
      at: Date.parse(task.updatedAt) || 0,
      ...(summary && summary.count > 0
        ? { threadCount: summary.count, threadNeedsHuman: summary.needsHumanCount > 0 }
        : {}),
    };
  }

  private toDecisionRow(decision: Decision): WorkRowItem {
    const viewerId = this.viewerId();
    const needsYourVote =
      this.viewerIsPerson() &&
      !!viewerId &&
      !decision.votes.some(v => v.memberId === viewerId && voteOptionIds(v).length > 0);
    const summary = this.threadSummary(formatDecisionKeyThreadId(decision.key));
    return {
      workKey: `decision:${decision.key}`,
      glyph: 'decision',
      title: decision.question,
      metaLead: formatDecisionSummary(decision, this.paneCopy),
      at: null,
      ...(decision.closesAt !== null
        ? { metaSuffix: formatTimeLeft(decision.closesAt, this.now(), this.paneCopy) }
        : {}),
      ...(needsYourVote ? { tag: this.t().thisWork.yourVote } : {}),
      ...(summary && summary.count > 0
        ? { threadCount: summary.count, threadNeedsHuman: summary.needsHumanCount > 0 }
        : {}),
    };
  }

  private threadSummary(threadId: string): ThreadSummaryView | undefined {
    const map = this.threadSummaries();
    return Object.prototype.hasOwnProperty.call(map, threadId) ? map[threadId] : undefined;
  }

  private nameOf(memberId: string): string {
    const tw = this.t().thisWork;
    if (memberId === this.viewerId()) return tw.you;
    return this.members().find(m => m.id === memberId)?.name ?? tw.formerMember;
  }
}
