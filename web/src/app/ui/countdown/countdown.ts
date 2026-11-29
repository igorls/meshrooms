import { Component, DestroyRef, computed, inject, input } from '@angular/core';
import { Clock } from '../../platform/clock';

@Component({
  selector: 'time[mrCountdown]',
  template: `{{ formatted() }}`,
  styleUrl: './countdown.css',
  host: {
    class: 'mr-countdown mr-tabular',
    '[class.is-low]': 'isLow()',
    '[attr.datetime]': 'isoDatetime()',
  },
})
export class Countdown {
  private readonly clock = inject(Clock);
  private readonly destroyRef = inject(DestroyRef);

  readonly until = input.required<number>();

  protected readonly remainingMs = computed(() => Math.max(0, this.until() - this.clock.second()));

  protected readonly formatted = computed(() => {
    const total = Math.max(0, Math.ceil(this.remainingMs() / 1000));
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    return `${String(minutes)}:${String(seconds).padStart(2, '0')}`;
  });

  protected readonly isLow = computed(() => this.remainingMs() < 30_000);
  protected readonly isoDatetime = computed(() => new Date(this.until()).toISOString());

  constructor() {
    const release = this.clock.acquireSecond();
    this.destroyRef.onDestroy(release);
  }
}
