import { Directive, TemplateRef, inject } from '@angular/core';

export interface TimelineRowContext<Row = unknown> {
  readonly $implicit: Row;
  readonly index: number;
  readonly key: string;
}

@Directive({
  selector: 'ng-template[mrTimelineRow]',
})
export class TimelineRowTemplate<Row = unknown> {
  readonly templateRef = inject<TemplateRef<TimelineRowContext<Row>>>(TemplateRef);
}
