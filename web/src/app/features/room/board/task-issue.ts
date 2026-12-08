import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { issueLinkFrom, newIssueUrl } from '@domain/browser/board';
import type { Task } from '@domain/collab';
import { Button } from '../../../ui/button/button';
import { Select } from '../../../ui/select/select';
import type { SelectOption } from '../../../ui/select/select.model';
import { PaneCopy } from '../side-pane/shared/shared';
import { IssueChip } from './issue-chip';

@Component({
  selector: 'mr-task-issue',
  imports: [Button, Select, IssueChip],
  templateUrl: './task-issue.html',
  styleUrl: './task-issue.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TaskIssue {
  private readonly paneCopy = inject(PaneCopy);
  private readonly injector = inject(Injector);
  protected readonly t = this.paneCopy.text;

  readonly task = input.required<Task>();
  readonly repositories = input<readonly string[]>([]);
  readonly disabled = input<boolean>(false);
  readonly linkChanged = output<string | null>();

  private readonly draftInput = viewChild<ElementRef<HTMLInputElement>>('draftInput');

  protected readonly selectedRepo = linkedSignal({
    source: this.repositories,
    computation: repos => repos[0] ?? '',
  });
  protected readonly draft = signal('');
  protected readonly opened = signal(false);

  protected readonly targetRepo = computed(() => {
    const repos = this.repositories();
    const sel = this.selectedRepo();
    return repos.includes(sel) ? sel : repos[0];
  });

  protected readonly repoOptions = computed<readonly SelectOption[]>(() =>
    this.repositories().map(r => ({ value: r, label: r }))
  );

  protected readonly pastedIssue = computed(() => issueLinkFrom(this.draft()));

  protected readonly inputId = computed(() => `mr-task-issue-input-${this.task().id}`);

  protected onRepoSelect(next: string | null): void {
    if (next) this.selectedRepo.set(next);
  }

  protected openOnGithub(): void {
    const repo = this.targetRepo();
    if (!repo) return;
    const url = newIssueUrl(repo, this.task().title, this.task().notes);
    globalThis.open(url, '_blank', 'noopener,noreferrer');
    this.opened.set(true);
    afterNextRender(() => {
      this.draftInput()?.nativeElement.focus({ preventScroll: true });
    }, { injector: this.injector });
  }

  protected submitLink(event: Event): void {
    event.preventDefault();
    const link = this.pastedIssue();
    if (!link || this.disabled()) return;
    this.linkChanged.emit(link);
    this.draft.set('');
    this.opened.set(false);
  }
}
