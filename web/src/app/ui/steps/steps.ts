import { Component, inject, input } from '@angular/core';
import { Visibility } from '../../platform/visibility';
import { Icon } from '../icon/icon';
import type { StepItem } from './steps.model';

export type { StepItem, StepStatus } from './steps.model';

@Component({
  selector: 'ol[mrSteps]',
  imports: [Icon],
  templateUrl: './steps.html',
  styleUrl: './steps.css',
  host: {
    'aria-live': 'polite',
    class: 'mr-steps',
    '[class.mr-steps--paused]': 'visibility.hidden()',
    '[attr.aria-label]': 'ariaLabel()',
  },
})
export class Steps {
  protected readonly visibility = inject(Visibility);

  readonly steps = input.required<readonly StepItem[]>();
  readonly ariaLabel = input<string | null>(null);
}
