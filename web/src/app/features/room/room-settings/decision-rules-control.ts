import { Component, computed, inject, input, linkedSignal, output } from '@angular/core';
import { CLOSE_AFTER_HOURS, MAX_MIN_VOTES, type DecisionRules } from '@domain/browser/decision-rules';
import { Select } from '../../../ui/select/select';
import type { SelectOption } from '../../../ui/select/select.model';
import { PaneCopy } from '../side-pane/shared/shared';

export type DecisionRulesChoice = Pick<DecisionRules, 'minVotes' | 'closeAfterHours'>;

/** When the room's decisions close (decision-rules.ts): how many votes decide one, and how long it waits for them. */
@Component({
  selector: 'mr-decision-rules-control',
  imports: [Select],
  templateUrl: './decision-rules-control.html',
  styleUrl: './decision-rules-control.css',
})
export class DecisionRulesControl {
  private readonly paneCopy = inject(PaneCopy);
  protected readonly t = this.paneCopy.text;

  readonly rules = input<DecisionRules | undefined>(undefined);
  readonly disabled = input<boolean>(false);
  /** Counts the changes that could not be saved: each one puts the lists back to the rules in force. */
  readonly resetNonce = input<number>(0);
  readonly chosen = output<DecisionRulesChoice>();

  /** 0 stands for the rule being off: a majority, or no deadline. */
  private readonly inForce = computed(() => ({ rules: this.rules(), reset: this.resetNonce() }));
  protected readonly votes = linkedSignal<number>(() => this.inForce().rules?.minVotes ?? 0);
  protected readonly closeAfter = linkedSignal<number>(() => this.inForce().rules?.closeAfterHours ?? 0);

  protected readonly votesOptions = computed<readonly SelectOption<number>[]>(() => {
    const d = this.t().roomSettings.rules.decisions;
    return [
      { value: 0, label: d.majority },
      ...Array.from({ length: MAX_MIN_VOTES }, (_, i) => ({
        value: i + 1,
        label: this.paneCopy.plural(d.votes, i + 1),
      })),
    ];
  });

  protected readonly closeAfterOptions = computed<readonly SelectOption<number>[]>(() => {
    const d = this.t().roomSettings.rules.decisions;
    return [
      { value: 0, label: d.noDeadline },
      ...CLOSE_AFTER_HOURS.map(hours => ({ value: hours, label: closeAfterLabel(hours, this.paneCopy) })),
    ];
  });

  protected choose(votes: number, closeAfter: number): void {
    if (this.disabled() || (votes === this.votes() && closeAfter === this.closeAfter())) return;
    this.votes.set(votes);
    this.closeAfter.set(closeAfter);
    this.chosen.emit({
      ...(votes ? { minVotes: votes } : {}),
      ...(closeAfter ? { closeAfterHours: closeAfter } : {}),
    });
  }
}

/** "1 hour", "3 days": a deadline the host can choose. */
export function closeAfterLabel(hours: number, paneCopy: PaneCopy): string {
  const d = paneCopy.text().roomSettings.rules.decisions;
  return hours < 24 ? paneCopy.plural(d.hours, hours) : paneCopy.plural(d.days, hours / 24);
}
