import { Component, computed, inject, input, output } from '@angular/core';
import type { NewcomerMode } from '@domain/browser/protocol';
import { Formatters } from '../../../platform/i18n/formatters';
import { PaneCopy } from '../side-pane/shared/shared';

interface NewcomersOptionView {
  readonly value: NewcomerMode;
  readonly label: string;
  readonly detail: string;
}

/** What new members can see of the room's past (roster-newcomers.ts): the host's choice, one of three. */
@Component({
  selector: 'mr-newcomers-control',
  templateUrl: './newcomers-control.html',
  styleUrl: './newcomers-control.css',
})
export class NewcomersControl {
  private readonly paneCopy = inject(PaneCopy);
  private readonly formatters = inject(Formatters);
  protected readonly t = this.paneCopy.text;

  readonly mode = input.required<NewcomerMode>();
  /** When the setting in force was turned on; rooms that turned it on long ago do not have it. */
  readonly since = input<number | undefined>(undefined);
  /** The choice the host made that its signed device list does not carry yet. */
  readonly asked = input<NewcomerMode | undefined>(undefined);
  readonly disabled = input<boolean>(false);
  readonly disabledNote = input<string | null>(null);

  readonly chosen = output<NewcomerMode>();

  protected readonly shown = computed(() => this.asked() ?? this.mode());

  protected readonly options = computed<readonly NewcomersOptionView[]>(() => {
    const r = this.t().roomSettings.rules;
    return [
      { value: 'after', label: r.newcomersAfterLabel, detail: r.newcomersAfterDetail },
      { value: 'all', label: r.newcomersAllLabel, detail: r.newcomersAllDetail },
      { value: 'since', label: this.sinceLabel(), detail: r.newcomersSinceDetail },
    ];
  });

  private sinceLabel(): string {
    const r = this.t().roomSettings.rules;
    if (this.mode() !== 'since') return r.newcomersSinceNowLabel;
    const since = this.since();
    return since === undefined
      ? r.newcomersSinceUnknownLabel
      : this.paneCopy.format(r.newcomersSinceLabel, { date: this.formatters.dayAndTime(since) });
  }

  protected select(value: NewcomerMode): void {
    if (this.disabled() || value === this.shown()) return;
    this.chosen.emit(value);
  }
}
