import { Component, computed, inject, input } from '@angular/core';
import type { TimelineRowView } from '../../../data-plane/protocol.model';
import { Copy } from '../../../platform/i18n/copy';
import { TimeAgo } from '../../../ui/time-ago/time-ago';

export type RenameLineRowData = Extract<TimelineRowView, { readonly kind: 'rename-line' }>;

@Component({
  selector: 'mr-rename-line',
  imports: [TimeAgo],
  templateUrl: './rename-line.html',
  styleUrl: './rename-line.css',
})
export class RenameLineRow {
  private readonly copy = inject(Copy);
  protected readonly text = this.copy.select('room');

  readonly row = input.required<RenameLineRowData>();

  protected readonly description = computed(() => {
    const r = this.row();
    const copy = this.text().rows;
    if (r.memberId === r.byId) {
      return r.byIsSelf
        ? this.copy.format(copy.renameSelfBySelf, { from: r.from, to: r.to })
        : this.copy.format(copy.renameSelfByOther, { from: r.from, to: r.to });
    }
    if (r.byIsSelf) {
      return this.copy.format(copy.renameBySelf, { from: r.from, to: r.to });
    }
    const actor = r.byKnown && r.byName ? r.byName : copy.formerMember;
    return this.copy.format(copy.renameByOther, { actor, from: r.from, to: r.to });
  });
}
