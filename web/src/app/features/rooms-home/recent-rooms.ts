import { NgTemplateOutlet } from '@angular/common';
import { Component, DestroyRef, ElementRef, afterNextRender, computed, inject, input, output } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { UnreadCount } from '@domain/browser/unread';
import { Copy } from '../../platform/i18n/copy';
import { RoomTones } from '../../state/prefs/room-tones';
import { Icon } from '../../ui/icon/icon';
import { RoomGlyph } from '../../ui/room-glyph/room-glyph';
import { RoomBadges, needsAttention } from '../shell/shell';

export interface RecentRoomRef {
  readonly id: string;
  readonly title: string;
}

/** One row, derived once per change so the template only reads values. */
interface RoomRow {
  readonly id: string;
  readonly title: string;
  readonly tone: number;
  readonly count: UnreadCount | undefined;
  readonly unread: boolean;
  readonly attention: boolean;
  /** The second line: join requests and mentions for rooms that need the person, else unread. Null keeps quiet rooms on one line. */
  readonly status: string | null;
}

@Component({
  selector: 'mr-recent-rooms',
  imports: [NgTemplateOutlet, RouterLink, Icon, RoomBadges, RoomGlyph],
  templateUrl: './recent-rooms.html',
  styleUrl: './recent-rooms.css',
})
export class RecentRooms {
  private readonly el = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly destroyRef = inject(DestroyRef);
  private readonly copy = inject(Copy);
  private readonly tones = inject(RoomTones);

  protected readonly text = this.copy.select('common');

  readonly rooms = input.required<readonly RecentRoomRef[]>();
  readonly counts = input<Readonly<Record<string, UnreadCount>>>({});
  readonly heading = input<string | null>(null);
  readonly ariaLabel = input<string | null>(null);

  /** The room to light up from outside: the one whose seat on the home map is under the pointer. */
  readonly lit = input<string | null>(null);

  /** The room under the pointer or the keyboard focus, or null once it leaves. */
  readonly hot = output<string | null>();

  protected readonly rows = computed<readonly RoomRow[]>(() => {
    const counts = this.counts();
    const t = this.text().shell;
    return this.rooms().map(room => {
      const count: UnreadCount | undefined = Object.hasOwn(counts, room.id) ? counts[room.id] : undefined;
      const waiting = count?.waiting?.length ?? 0;
      const mentions = count?.mentions ?? 0;
      const unread = count?.unread ?? 0;
      const parts: string[] = [];
      if (waiting > 0) parts.push(this.copy.plural(t.joinRequestCount, waiting));
      if (mentions > 0) parts.push(this.copy.plural(t.mentionCount, mentions));
      if (parts.length === 0 && unread > 0) parts.push(this.copy.plural(t.unreadCount, unread));
      return {
        id: room.id,
        title: room.title,
        tone: this.tones.tone(room.id),
        count,
        unread: unread > 0,
        attention: needsAttention(count),
        status: parts.length > 0 ? parts.join(' · ') : null,
      };
    });
  });

  protected readonly attentionRows = computed(() => this.rows().filter(row => row.attention));
  protected readonly otherRows = computed(() => this.rows().filter(row => !row.attention));
  /** Group labels sit one level under the list's own heading, or under the page's when it has none. */
  protected readonly groupLevel = computed(() => (this.heading() ? 3 : 2));

  constructor() {
    afterNextRender(() => {
      this.trackPointer();
    });
  }

  protected setHot(id: string | null): void {
    this.hot.emit(id);
  }

  /** A soft light in the room's tone follows the pointer across its row. Written to the row itself, outside change detection. */
  private trackPointer(): void {
    const host = this.el.nativeElement;
    const onMove = (event: PointerEvent): void => {
      if (event.pointerType === 'touch') return;
      const row = (event.target as Element | null)?.closest<HTMLElement>('.mr-recent-rooms__link');
      if (!row) return;
      const box = row.getBoundingClientRect();
      row.style.setProperty('--mx', `${(event.clientX - box.left).toFixed(1)}px`);
      row.style.setProperty('--my', `${(event.clientY - box.top).toFixed(1)}px`);
    };
    host.addEventListener('pointermove', onMove, { passive: true });
    this.destroyRef.onDestroy(() => {
      host.removeEventListener('pointermove', onMove);
    });
  }
}
