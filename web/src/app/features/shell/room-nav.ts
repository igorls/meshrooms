import { NgTemplateOutlet } from '@angular/common';
import { Component, computed, inject, input, output, type TemplateRef } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { UnreadCount } from '@domain/browser/unread';
import { Copy } from '../../platform/i18n/copy';
import { DraftStore } from '../../state/prefs/draft-store';
import { Icon } from '../../ui/icon/icon';
import { RoomBadges } from './room-badges';
import { roomMonogram, roomTone } from './room-monogram';

export interface NavRoomItem {
  readonly id: string;
  readonly title: string;
}

/** One rail row, derived once per change so the template only reads values. */
export interface NavRoomEntry {
  readonly id: string;
  readonly title: string;
  readonly mono: string;
  readonly tone: number;
  readonly count: UnreadCount | undefined;
  readonly isOpen: boolean;
  readonly unread: boolean;
  readonly attention: boolean;
  readonly draft: boolean;
  /** The second line: join requests and mentions for rooms that need you, else unread. Null keeps quiet rooms on one line. */
  readonly status: string | null;
  /** Tooltip while the rail is collapsed (the label is visually hidden then). */
  readonly hint: string | null;
}

/** Whether a room needs the person: someone mentioned them, or someone waits for the host to let them in. */
export function needsAttention(count: UnreadCount | undefined): boolean {
  return (count?.mentions ?? 0) > 0 || (count?.waiting?.length ?? 0) > 0;
}

@Component({
  selector: 'mr-room-nav',
  imports: [NgTemplateOutlet, RouterLink, Icon, RoomBadges],
  templateUrl: './room-nav.html',
  styleUrl: './room-nav.css',
  host: {
    class: 'mr-room-nav',
    '[class.is-collapsed]': 'collapsed()',
  },
})
export class RoomNav {
  private readonly copy = inject(Copy);
  private readonly drafts = inject(DraftStore);

  protected readonly text = this.copy.select('common');
  protected readonly fullPageRooms =
    (globalThis as { MR_FULL_PAGE_ROOMS?: boolean }).MR_FULL_PAGE_ROOMS === true;

  readonly rooms = input.required<readonly NavRoomItem[]>();
  readonly openRoomId = input<string | null>(null);
  readonly deviceId = input<string>('');
  readonly counts = input<Readonly<Record<string, UnreadCount>>>({});
  readonly collapsed = input<boolean>(false);
  /** The quick switcher's shortcut as shown (⌘K or Ctrl+K), and as `aria-keyshortcuts` names it. */
  readonly shortcutLabel = input<string>('');
  readonly shortcutKeys = input<string>('');
  /** Drawn under the open room's row while the rail is wide: that room's own part of the rail. */
  readonly roomRail = input<TemplateRef<unknown> | null>(null);

  readonly jumpRequested = output();
  /** Create a room was pressed: the shell opens its dialog. */
  readonly createRequested = output();

  protected readonly entries = computed<readonly NavRoomEntry[]>(() => {
    const openId = this.openRoomId();
    const counts = this.counts();
    const dev = this.deviceId();
    const collapsed = this.collapsed();
    const t = this.text().shell;
    return this.rooms().map(room => {
      const isOpen = room.id === openId;
      const count = isOpen ? undefined : counts[room.id];
      const draft = Boolean(dev && !isOpen && this.drafts.has(dev, room.id));
      const waiting = count?.waiting?.length ?? 0;
      const mentions = count?.mentions ?? 0;
      const unread = count?.unread ?? 0;
      const parts: string[] = [];
      if (waiting > 0) parts.push(this.copy.plural(t.joinRequestCount, waiting));
      if (mentions > 0) parts.push(this.copy.format(t.mentionShort, { n: mentions }));
      if (parts.length === 0 && unread > 0) parts.push(this.copy.plural(t.unreadCount, unread));
      return {
        id: room.id,
        title: room.title,
        mono: roomMonogram(room.title),
        tone: roomTone(room.id),
        count,
        isOpen,
        unread: unread > 0,
        attention: needsAttention(count),
        draft,
        status: parts.length > 0 ? parts.join(' \u00b7 ') : null,
        hint: collapsed ? this.collapsedHint(room.title, count) : null,
      };
    });
  });

  protected readonly attentionRooms = computed(() => this.entries().filter(e => e.attention));
  protected readonly otherRooms = computed(() => this.entries().filter(e => !e.attention));

  protected requestJump(): void {
    this.jumpRequested.emit();
  }

  protected requestCreate(): void {
    this.createRequested.emit();
  }

  private collapsedHint(title: string, count: UnreadCount | undefined): string {
    const t = this.text().shell;
    const parts: string[] = [];
    if (count && count.unread > 0) parts.push(this.copy.plural(t.unreadCount, count.unread));
    if (count?.waiting && count.waiting.length > 0) parts.push(this.copy.plural(t.waitingCount, count.waiting.length));
    return parts.length > 0 ? `${title} \u00b7 ${parts.join(', ')}` : title;
  }
}
