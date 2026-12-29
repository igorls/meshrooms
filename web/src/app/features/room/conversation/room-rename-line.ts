import { Component, computed, inject, input } from '@angular/core';
import type { TimelineRowView } from '../../../data-plane/protocol.model';
import { Copy } from '../../../platform/i18n/copy';
import { TimeAgo } from '../../../ui/time-ago/time-ago';

export type RoomRenameLineData = Extract<TimelineRowView, { readonly kind: 'room-rename-line' | 'history-line' | 'host-line' }>;

/**
 * Something the host did to the whole room: it renamed it, shared its earlier history, or handed it to another person. A
 * divider across the conversation where it happened, not a message in it.
 */
@Component({
  selector: 'mr-room-rename-line',
  imports: [TimeAgo],
  templateUrl: './room-rename-line.html',
  styleUrl: './room-rename-line.css',
})
export class RoomRenameLine {
  private readonly copy = inject(Copy);
  protected readonly text = this.copy.select('room');

  readonly row = input.required<RoomRenameLineData>();

  protected readonly description = computed(() => {
    const r = this.row();
    const rows = this.text().rows;
    if (r.kind === 'history-line') {
      if (r.history === 'opened') return rows.historyOpened;
      if (r.sharedIsSelf) return rows.historySharedSelf;
      return r.sharedName ? this.copy.format(rows.historySharedOther, { name: r.sharedName }) : rows.historySharedFormer;
    }
    if (r.kind === 'host-line') {
      const name = r.hostName ?? rows.formerMemberLower;
      if (r.by?.isSelf) return this.copy.format(rows.hostMadeBySelf, { name });
      if (r.by) {
        const actor = r.by.name ?? rows.formerMember;
        return r.hostIsSelf ? this.copy.format(rows.hostMadeSelf, { actor }) : this.copy.format(rows.hostMadeOther, { actor, name });
      }
      return r.hostIsSelf ? rows.hostIsSelf : this.copy.format(rows.hostIsOther, { name: r.hostName ?? rows.formerMember });
    }
    if (r.byIsSelf) return this.copy.format(rows.roomRenameBySelf, { from: r.from, to: r.to });
    const actor = r.byKnown && r.byName ? r.byName : rows.formerMember;
    return this.copy.format(rows.roomRenameByOther, { actor, from: r.from, to: r.to });
  });
}
