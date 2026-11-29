import { Component, computed, input, linkedSignal } from '@angular/core';

export type CountTone = 'accent' | 'neutral' | 'warn' | 'mention';

@Component({
  selector: 'span[mrCount]',
  template: `{{ value() }}`,
  styleUrl: './count.css',
  host: {
    '[class]': 'hostClass()',
  },
})
export class Count {
  readonly value = input.required<number | string>();
  readonly tone = input<CountTone>('accent');

  private readonly bumpPhase = linkedSignal<number | string, 0 | 1 | 2>({
    source: this.value,
    computation: (_next, previous) => {
      if (!previous) return 0;
      if (previous.value === 1) return 2;
      return 1;
    },
  });

  protected readonly hostClass = computed(() => {
    const phase = this.bumpPhase();
    let bumpClass = '';
    if (phase === 1) bumpClass = ' mr-count--bump-a';
    else if (phase === 2) bumpClass = ' mr-count--bump-b';
    return `mr-count mr-count--${this.tone()} mr-tabular${bumpClass}`;
  });
}
