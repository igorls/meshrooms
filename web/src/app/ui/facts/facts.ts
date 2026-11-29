import { Directive } from '@angular/core';

@Directive({
  selector: 'dl[mrFacts]',
  host: {
    class: 'mr-facts',
  },
})
export class Facts {}
