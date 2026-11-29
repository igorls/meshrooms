import { Directive, input } from '@angular/core';

@Directive({
  selector: 'span[mrDecisionShare]',
  host: {
    '[style.--share]': 'mrDecisionShare()',
  },
})
export class DecisionShare {
  readonly mrDecisionShare = input.required<number>();
}
