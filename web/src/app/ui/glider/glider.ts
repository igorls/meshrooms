import { Directive, input } from '@angular/core';

@Directive({
  selector: '[mrGlider]',
  host: {
    class: 'mr-glider',
    'aria-hidden': 'true',
    '[style.--at]': 'index()',
    '[style.--count]': 'count()',
  },
})
export class Glider {
  readonly index = input.required<number>();
  readonly count = input.required<number>();
}
