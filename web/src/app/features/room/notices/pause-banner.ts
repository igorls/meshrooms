import { Component, computed, inject } from '@angular/core';
import { AGENT_ROOM_LIMIT } from '@domain/collab';
import { Copy } from '../../../platform/i18n/copy';
import { RoomStore } from '../../../state/room/room-store';
import { TimelineStore } from '../../../state/room/timeline-store';
import { Notice } from '../../../ui/notice/notice';

@Component({
  selector: 'mr-pause-banner',
  imports: [Notice],
  templateUrl: './pause-banner.html',
  styleUrl: './pause-banner.css',
})
export class PauseBanner {
  private readonly copy = inject(Copy);
  private readonly roomStore = inject(RoomStore);
  private readonly timelineStore = inject(TimelineStore);

  protected readonly text = this.copy.select('room');

  protected readonly roomPaused = computed(() => {
    if (this.roomStore.settings().floor !== 'people-and-agents') return false;
    const members = this.roomStore.members();
    if (members.length === 0) return false;

    const memberRole = new Map<string, 'human' | 'agent'>();
    for (const m of members) {
      memberRole.set(m.id, m.role ?? 'human');
    }

    const keys = this.timelineStore.keys();
    let hops = 0;

    for (let i = keys.length - 1; i >= 0; i--) {
      const row = this.timelineStore.maybeRow(keys[i])?.();
      if (!row) continue;

      if (row.kind === 'stack') {
        if (!row.expanded) {
          hops += row.messageCount;
          if (hops >= AGENT_ROOM_LIMIT) return true;
        }
        continue;
      }

      if (row.kind !== 'message') continue;

      const role = memberRole.get(row.memberId);
      if (role === 'human') {
        if (row.retracted) continue;
        const mentionsAgent = row.segments.some(
          seg =>
            seg.kind === 'mention' &&
            (seg.isBroadcast || (seg.memberId !== undefined && memberRole.get(seg.memberId) !== 'human'))
        );
        const repliesToAgent =
          row.replyTo !== null &&
          row.replyTo.resolved &&
          row.replyTo.authorMemberId !== null &&
          memberRole.get(row.replyTo.authorMemberId) !== 'human';
        if (mentionsAgent || repliesToAgent) {
          return false;
        }
        continue;
      }

      hops += 1;
      if (hops >= AGENT_ROOM_LIMIT) {
        return true;
      }
    }

    return false;
  });

  protected readonly bannerText = computed(() =>
    this.copy.format(this.text().notices.roomPaused, { limit: AGENT_ROOM_LIMIT })
  );
}
