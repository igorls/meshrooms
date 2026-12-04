import { Component, computed, inject, input } from '@angular/core';
import type { TimelineRowView } from '../../../data-plane/protocol.model';
import { Copy } from '../../../platform/i18n/copy';
import { TimeAgo } from '../../../ui/time-ago/time-ago';

export type RoomRenameLineData = Extract<TimelineRowView, { readonly kind: 'room-rename-line' }>;

/** The host renamed the room: a divider across the conversation where it happened, not a message in it. */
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
    if (r.byIsSelf) return this.copy.format(rows.roomRenameBySelf, { from: r.from, to: r.to });
    const actor = r.byKnown && r.byName ? r.byName : rows.formerMember;
    return this.copy.format(rows.roomRenameByOther, { actor, from: r.from, to: r.to });
  });
}
