import { Component, computed, inject, input, output } from '@angular/core';
import type { TimelineRowView } from '../../../data-plane/protocol.model';
import { Copy } from '../../../platform/i18n/copy';
import { Icon } from '../../../ui/icon/icon';

export type FoldRowData = Extract<TimelineRowView, { readonly kind: 'fold' }>;

@Component({
  selector: 'mr-events-fold',
  imports: [Icon],
  templateUrl: './events-fold.html',
  styleUrl: './events-fold.css',
})
export class EventsFoldRow {
  private readonly copy = inject(Copy);
  protected readonly text = this.copy.select('room');

  readonly row = input.required<FoldRowData>();

  readonly toggled = output<string>();

  protected readonly countLabel = computed(() =>
    this.copy.plural(this.text().rows.foldCount, this.row().count)
  );
}
