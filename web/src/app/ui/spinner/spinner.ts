import { Directive, inject } from '@angular/core';
import { Visibility } from '../../platform/visibility';

@Directive({
  selector: 'span[mrSpinner]',
  host: {
    'aria-hidden': 'true',
    class: 'mr-spinner',
    '[class.mr-spinner--paused]': 'visibility.hidden()',
  },
})
export class Spinner {
  protected readonly visibility = inject(Visibility);
}
