import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { issueLabel } from '@domain/browser/board';
import { Icon } from '../../../ui/icon/icon';
import { PaneCopy } from '../side-pane/shared/shared';
import { Tooltip } from '../../../ui/tooltip/tooltip';

@Component({
  selector: 'mr-issue-chip',
  imports: [Icon, Tooltip],
  templateUrl: './issue-chip.html',
  styleUrl: './issue-chip.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class IssueChip {
  private readonly paneCopy = inject(PaneCopy);
  protected readonly t = this.paneCopy.text;

  readonly link = input.required<string>();

  protected readonly isPull = computed(() => this.link().includes('/pull/'));
  protected readonly label = computed(() => issueLabel(this.link()));
}
