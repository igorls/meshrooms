import { Directive } from '@angular/core';

@Directive({
  selector: 'ol[mrHistoryRail]',
  host: {
    class: 'mr-history-rail',
  },
})
export class HistoryRail {}
