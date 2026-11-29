import { Component, computed, inject, input } from '@angular/core';
import type { TimelineRowView } from '../../../data-plane/protocol.model';
import { Copy } from '../../../platform/i18n/copy';

export type UnreadDividerRow = Extract<TimelineRowView, { readonly kind: 'unread-divider' }>;

@Component({
  selector: 'mr-unread-divider',
  templateUrl: './unread-divider.html',
  styleUrl: './unread-divider.css',
})
export class UnreadDivider {
  private readonly copy = inject(Copy);
  protected readonly text = this.copy.select('room');

  readonly row = input.required<UnreadDividerRow>();

  protected readonly label = computed(() =>
    this.copy.plural(this.text().rows.unreadDivider, this.row().unreadCount)
  );
}
