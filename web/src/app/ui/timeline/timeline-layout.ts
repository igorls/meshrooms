import { Directive, computed, input } from '@angular/core';

@Directive({
  selector: 'div[mrTimelineInner]',
  host: {
    '[style.height.px]': 'mrTimelineInner()',
  },
})
export class TimelineInner {
  readonly mrTimelineInner = input.required<number>();
}

@Directive({
  selector: 'div[mrTimelineItem]',
  host: {
    '[style.transform]': 'transform()',
  },
})
export class TimelineItem {
  readonly mrTimelineItem = input.required<number>();
  protected readonly transform = computed(() => `translateY(${String(this.mrTimelineItem())}px)`);
}
