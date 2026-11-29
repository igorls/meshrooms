import { Component, computed, inject, input } from '@angular/core';
import type { TimelineRowView } from '../../../data-plane/protocol.model';
import { Copy } from '../../../platform/i18n/copy';

export type ClaimNoteRowData = Extract<TimelineRowView, { readonly kind: 'claim-note' }>;

@Component({
  selector: 'mr-claim-note',
  templateUrl: './claim-note.html',
  styleUrl: './claim-note.css',
})
export class ClaimNoteRow {
  private readonly copy = inject(Copy);
  protected readonly text = this.copy.select('room');

  readonly row = input.required<ClaimNoteRowData>();

  protected readonly agentDisplay = computed(() => {
    const r = this.row();
    return r.agentKnown && r.agentName ? r.agentName : this.text().rows.formerMember;
  });

  protected readonly prefixText = computed(() => {
    const tpl = this.text().rows.claimNote;
    const idx = tpl.indexOf('{agent}');
    return idx >= 0 ? tpl.slice(0, idx) : tpl;
  });

  protected readonly suffixText = computed(() => {
    const tpl = this.text().rows.claimNote;
    const idx = tpl.indexOf('{agent}');
    return idx >= 0 ? tpl.slice(idx + '{agent}'.length) : '';
  });
}
