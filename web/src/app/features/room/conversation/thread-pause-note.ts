import { Component, computed, inject, input } from '@angular/core';
import type { TimelineRowView } from '../../../data-plane/protocol.model';
import { Copy } from '../../../platform/i18n/copy';

export type ThreadPauseNoteRowData = Extract<TimelineRowView, { readonly kind: 'thread-pause-note' }>;

@Component({
  selector: 'mr-thread-pause-note',
  templateUrl: './thread-pause-note.html',
  styleUrl: './thread-pause-note.css',
})
export class ThreadPauseNoteRow {
  private readonly copy = inject(Copy);
  protected readonly text = this.copy.select('room');

  readonly row = input.required<ThreadPauseNoteRowData>();

  protected readonly noteText = computed(() =>
    this.copy.format(this.text().rows.threadPauseNote, { limit: this.row().limit })
  );
}
