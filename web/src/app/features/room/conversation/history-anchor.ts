import { Component, inject, input, output } from '@angular/core';
import type { TimelineRowView } from '../../../data-plane/protocol.model';
import { Copy } from '../../../platform/i18n/copy';
import { Button } from '../../../ui/button/button';

export type HistoryAnchorRow = Extract<TimelineRowView, { readonly kind: 'history-anchor' }>;

@Component({
  selector: 'mr-history-anchor',
  imports: [Button],
  templateUrl: './history-anchor.html',
  styleUrl: './history-anchor.css',
})
export class HistoryAnchor {
  private readonly copy = inject(Copy);
  protected readonly text = this.copy.select('room');

  readonly row = input.required<HistoryAnchorRow>();
  readonly disabled = input<boolean>(false);

  readonly loadOlder = output();
}
