import { Component, computed, inject, input, output } from '@angular/core';
import { MAX_TIME } from '@domain/browser/board';
import type { ThreadSummaryView } from '../../../data-plane/protocol.model';
import { Copy } from '../../../platform/i18n/copy';
import { Icon } from '../../../ui/icon/icon';
import { TimeAgo } from '../../../ui/time-ago/time-ago';

@Component({
  selector: 'mr-thread-pill',
  imports: [Icon, TimeAgo],
  templateUrl: './thread-pill.html',
  styleUrl: './thread-pill.css',
})
export class ThreadPill {
  private readonly copy = inject(Copy);
  protected readonly text = this.copy.select('room');

  readonly summary = input.required<ThreadSummaryView>();
  readonly openThread = output<string>();

  protected readonly replyLabel = computed(() =>
    this.copy.plural(this.text().rows.threadReplies, this.summary().count)
  );

  protected readonly ariaLabel = computed(() =>
    this.copy.format(this.text().rows.threadOpenAria, { count: this.replyLabel() })
  );

  protected readonly clampedLastAt = computed(() => Math.min(this.summary().lastAt, MAX_TIME));
}
