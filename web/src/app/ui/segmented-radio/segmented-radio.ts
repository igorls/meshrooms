import { Component, computed, input, model } from '@angular/core';
import type { SegmentedRadioOption } from './segmented-radio.model';

export type { SegmentedRadioOption } from './segmented-radio.model';

interface SegmentedRadioItem<T> {
  readonly option: SegmentedRadioOption<T>;
  readonly key: string;
  readonly checked: boolean;
}

@Component({
  selector: 'mr-segmented-radio',
  templateUrl: './segmented-radio.html',
  styleUrl: './segmented-radio.css',
})
export class SegmentedRadio<T = string> {
  readonly value = model.required<T>();
  readonly options = input.required<readonly SegmentedRadioOption<T>[]>();
  readonly name = input.required<string>();
  readonly ariaLabel = input<string | null>(null);

  protected readonly items = computed<readonly SegmentedRadioItem<T>[]>(() => {
    const current = this.value();
    return this.options().map((option, index) => ({
      option,
      key: typeof option.value === 'string' ? option.value : String(index),
      checked: option.value === current,
    }));
  });

  protected select(next: T): void {
    this.value.set(next);
  }
}
