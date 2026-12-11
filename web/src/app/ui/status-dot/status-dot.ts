import { Directive, computed, input } from '@angular/core';

export type StatusDotState = 'online' | 'idle' | 'working' | 'relay' | 'offline';

@Directive({
  selector: 'span[mrStatusDot]',
  host: {
    'aria-hidden': 'true',
    '[class]': 'hostClass()',
  },
})
export class StatusDot {
  readonly state = input<StatusDotState>('offline');
  readonly quiet = input<boolean>(false);

  protected readonly hostClass = computed(() =>
    this.quiet()
      ? `mr-status-dot mr-status-dot--${this.state()} mr-status-dot--quiet`
      : `mr-status-dot mr-status-dot--${this.state()}`
  );
}
