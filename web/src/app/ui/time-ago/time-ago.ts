import { Component, computed, inject, input } from '@angular/core';
import { Clock } from '../../platform/clock';
import { Copy } from '../../platform/i18n/copy';
import { Formatters } from '../../platform/i18n/formatters';

export type TimeAgoStyle = 'ago' | 'clock' | 'day';
export type TimeAgoCadence = 'minute' | 'halfMinute';

@Component({
  selector: 'time[mrTimeAgo]',
  template: `{{ label() }}`,
  styleUrl: './time-ago.css',
  host: {
    class: 'mr-time-ago mr-tabular',
    '[attr.datetime]': 'isoDatetime()',
    '[attr.title]': 'tooltip()',
  },
})
export class TimeAgo {
  private readonly clock = inject(Clock);
  private readonly copy = inject(Copy);
  private readonly formatters = inject(Formatters);
  private readonly common = this.copy.select('common');

  readonly at = input.required<number>();
  readonly format = input<TimeAgoStyle>('ago');
  readonly cadence = input<TimeAgoCadence>('minute');

  protected readonly isoDatetime = computed(() => new Date(this.at()).toISOString());
  protected readonly tooltip = computed(() => this.formatters.current().stamp.format(this.at()));

  protected readonly label = computed(() => {
    const at = this.at();
    const mode = this.format();
    const fmt = this.formatters.current();
    if (mode === 'clock') return fmt.time.format(at);
    if (mode === 'day') return fmt.day.format(at);

    const now = this.cadence() === 'halfMinute' ? this.clock.halfMinute() : this.clock.minute();
    const minutes = Math.floor(Math.max(0, now - at) / 60_000);
    const t = this.common();
    if (minutes < 1) return t.time.justNow;
    if (minutes < 60) return this.copy.plural(t.time.minutesAgo, minutes);
    if (minutes < 24 * 60) return this.copy.plural(t.time.hoursAgo, Math.floor(minutes / 60));
    return fmt.shortDate.format(at);
  });
}
