import { Component, computed, inject, signal } from '@angular/core';
import { AGENT_ROOM_LIMIT, loopGuardLimits } from '@domain/collab';
import { DATA_PLANE } from '../../../data-plane/data-plane';
import { Copy } from '../../../platform/i18n/copy';
import { ROOM_ID } from '../../../state/room/room-context';
import { RoomStore } from '../../../state/room/room-store';
import { TimelineStore } from '../../../state/room/timeline-store';
import { Button } from '../../../ui/button/button';
import { Notice } from '../../../ui/notice/notice';

@Component({
  selector: 'mr-pause-banner',
  imports: [Button, Notice],
  templateUrl: './pause-banner.html',
  styleUrl: './pause-banner.css',
})
export class PauseBanner {
  private readonly copy = inject(Copy);
  private readonly plane = inject(DATA_PLANE, { optional: true });
  private readonly roomId = inject(ROOM_ID, { optional: true }) ?? '';
  private readonly roomStore = inject(RoomStore);
  private readonly timelineStore = inject(TimelineStore);

  protected readonly text = this.copy.select('room');
  protected readonly resuming = signal(false);

  protected readonly roomLimit = computed(
    () => loopGuardLimits(this.roomStore.settings().agentLoopGuard).roomLimit
  );

  protected readonly roomPaused = computed(() => {
    const limit = this.roomLimit();
    if (this.roomStore.settings().floor !== 'people-and-agents' || !Number.isFinite(limit)) {
      return false;
    }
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
          if (hops >= limit) return true;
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
      if (hops >= limit) {
        return true;
      }
    }

    return false;
  });

  protected readonly canResume = computed(() => {
    if (!this.plane || !this.roomId || !this.roomStore.admitted() || this.roomStore.closed()) {
      return false;
    }
    const memberId = this.roomStore.memberId();
    const role = this.roomStore.members().find(m => m.id === memberId)?.role ?? 'human';
    return role === 'human';
  });

  protected readonly bannerText = computed(() => {
    const limit = this.roomLimit();
    return this.copy.format(this.text().notices.roomPaused, {
      limit: Number.isFinite(limit) ? limit : AGENT_ROOM_LIMIT,
    });
  });

  protected async resume(): Promise<void> {
    if (!this.plane || !this.roomId || this.resuming() || !this.canResume()) return;
    this.resuming.set(true);
    this.roomStore.setError(null);
    try {
      await this.plane.session(this.roomId, {
        kind: 'send',
        text: this.text().notices.resumeAgentsMessage,
      });
    } catch (error) {
      this.roomStore.setError(error);
    } finally {
      this.resuming.set(false);
    }
  }
}
