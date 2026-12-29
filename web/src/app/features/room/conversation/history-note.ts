import { Component, computed, inject, input } from '@angular/core';
import type { TimelineRowView } from '../../../data-plane/protocol.model';
import { Copy } from '../../../platform/i18n/copy';

export type HistoryNoteRowData = Extract<TimelineRowView, { readonly kind: 'history-note' }>;

@Component({
  selector: 'mr-history-note',
  templateUrl: './history-note.html',
  styleUrl: './history-note.css',
})
export class HistoryNoteRow {
  private readonly copy = inject(Copy);
  protected readonly text = this.copy.select('room');

  readonly row = input.required<HistoryNoteRowData>();

  /** Only what questions the messages themselves is an alert; what is missing or on its way is said quietly. */
  protected readonly isAlert = computed(() => {
    const kind = this.row().noteKind;
    return kind === 'equivocation' || kind === 'collision';
  });

  protected readonly noteText = computed(() => {
    const r = this.text().rows;
    switch (this.row().noteKind) {
      case 'gap':
        return r.historyGap;
      case 'equivocation':
        return r.historyEquivocation;
      case 'collision':
        return r.historyCollision;
      case 'unshared':
        return r.historyUnshared;
      case 'getting':
        return r.historyGetting;
      case 'waiting':
        return r.historyWaiting;
    }
  });
}
