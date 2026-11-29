import { Component, computed, inject, input } from '@angular/core';
import type { TimelineRowView } from '../../../data-plane/protocol.model';
import { Clock } from '../../../platform/clock';
import { Copy } from '../../../platform/i18n/copy';
import { TimeAgo } from '../../../ui/time-ago/time-ago';

export type DayRow = Extract<TimelineRowView, { readonly kind: 'day' }>;

@Component({
  selector: 'mr-day-divider',
  imports: [TimeAgo],
  templateUrl: './day-divider.html',
  styleUrl: './day-divider.css',
})
export class DayDivider {
  private readonly clock = inject(Clock);
  private readonly copy = inject(Copy);

  protected readonly text = this.copy.select('room');

  readonly row = input.required<DayRow>();

  protected readonly isToday = computed(() => {
    const a = new Date(this.row().at);
    const b = new Date(this.clock.minute());
    return (
      a.getFullYear() === b.getFullYear() &&
      a.getMonth() === b.getMonth() &&
      a.getDate() === b.getDate()
    );
  });
}
