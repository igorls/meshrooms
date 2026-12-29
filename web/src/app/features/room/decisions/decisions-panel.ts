import { Component, computed, inject, input, output, signal } from '@angular/core';
import type { Decision } from '@domain/browser/decisions';
import { SidePanelStore } from '../../../state/prefs/side-panel-store';
import { DecisionsStore } from '../../../state/room/decisions-store';
import { Icon } from '../../../ui/icon/icon';
import { SidePanel } from '../../../ui/side-panel/side-panel';
import { PaneCopy, formatDecisionSummary } from '../side-pane/shared/shared';
import { WorkNav } from '../side-pane/work-nav';

interface DecisionRowView {
  readonly key: string;
  readonly question: string;
  readonly summary: string;
}

@Component({
  selector: 'mr-decision-list',
  imports: [Icon, SidePanel, WorkNav],
  templateUrl: './decisions-panel.html',
  styleUrl: './decisions-panel.css',
})
export class DecisionsPanel {
  private readonly paneCopy = inject(PaneCopy);
  private readonly decisionsStore = inject(DecisionsStore, { optional: true });

  protected readonly sidePanel = inject(SidePanelStore);
  protected readonly t = this.paneCopy.text;
  /** Closed decisions stay folded away: they only grow. */
  protected readonly closedOpen = signal(false);

  readonly decisions = input<readonly Decision[] | null>(null);
  readonly open = input<boolean>(true);

  readonly showDecision = output<string>();
  readonly closed = output();

  private readonly effectiveDecisions = computed(
    () => this.decisions() ?? this.decisionsStore?.decisions() ?? []
  );

  protected readonly openDecisions = computed<readonly DecisionRowView[]>(() =>
    this.effectiveDecisions()
      .filter(d => d.state === 'open')
      .map(d => ({
        key: d.key,
        question: d.question,
        summary: formatDecisionSummary(d, this.paneCopy),
      }))
  );

  protected readonly closedDecisions = computed<readonly DecisionRowView[]>(() =>
    this.effectiveDecisions()
      .filter(d => d.state !== 'open')
      .reverse()
      .map(d => ({
        key: d.key,
        question: d.question,
        summary: formatDecisionSummary(d, this.paneCopy),
      }))
  );

  protected select(key: string): void {
    this.showDecision.emit(key);
  }
}
