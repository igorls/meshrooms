import { NgTemplateOutlet } from '@angular/common';
import { Component, computed, inject, input, output, type TemplateRef } from '@angular/core';
import { RouterLink } from '@angular/router';
import { TranslationService } from '@angular-translation-service/core';
import type { UnreadCount } from '@domain/browser/unread';
import { Copy } from '../../platform/i18n/copy';
import { DraftStore } from '../../state/prefs/draft-store';
import { RoomTones } from '../../state/prefs/room-tones';
import { Icon } from '../../ui/icon/icon';
import { RoomGlyph } from '../../ui/room-glyph/room-glyph';
import { Tooltip } from '../../ui/tooltip/tooltip';
import { RoomBadges } from './room-badges';
import { roomMonogram } from './room-monogram';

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
  /**
   * The row's tooltip: what its numbers mean, under the room's name. A collapsed rail shows the name for every room,
   * its label being hidden then. Null for a quiet room in the wide rail.
   */
  readonly tip: string | null;
}

/** Whether a room needs the person: someone mentioned them, or someone waits for the host to let them in. */
export function needsAttention(count: UnreadCount | undefined): boolean {
  return (count?.mentions ?? 0) > 0 || (count?.waiting?.length ?? 0) > 0;
}

@Component({
  selector: 'mr-room-nav',
  imports: [NgTemplateOutlet, RouterLink, Icon, RoomBadges, RoomGlyph, Tooltip],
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
  private readonly tones = inject(RoomTones);

  constructor() {
    void inject(TranslationService).ensureNamespaces(['inbox']);
  }

  protected readonly text = this.copy.select('common');
  /** What the rail's numbers mean, in sentences: copy that arrives with the shell, not with the first load. */
  protected readonly tips = this.copy.select('inbox');
  protected readonly fullPageRooms =
    (globalThis as { MR_FULL_PAGE_ROOMS?: boolean }).MR_FULL_PAGE_ROOMS === true;

  readonly rooms = input.required<readonly NavRoomItem[]>();
  readonly openRoomId = input<string | null>(null);
  readonly deviceId = input<string>('');
  readonly counts = input<Readonly<Record<string, UnreadCount>>>({});
  readonly collapsed = input<boolean>(false);
  /** The desktop app's page: its entry below the rooms is this computer's agent apps, not machines to control. */
  readonly isLocal = input<boolean>(false);
  /** The quick switcher's shortcut as shown (⌘K or Ctrl+K), and as `aria-keyshortcuts` names it. */
  readonly shortcutLabel = input<string>('');
  readonly shortcutKeys = input<string>('');
  /** Drawn under the open room's row while the rail is wide: that room's own part of the rail. */
  readonly roomRail = input<TemplateRef<unknown> | null>(null);
  /** Pending operator-only private requests across rooms. */
  readonly pendingRequests = input<number>(0);
  readonly highRiskRequests = input<boolean>(false);

  protected readonly toolsLabel = computed(() =>
    this.isLocal() ? this.text().nav.agentApps : this.text().nav.devices
  );

  protected readonly requestsTip = computed(() => {
    const count = this.pendingRequests();
    const t = this.text().shell;
    if (count > 0) {
      return `${t.requests}\n${this.copy.plural(t.requestsPending, count)}`;
    }
    return this.collapsed() ? t.requests : null;
  });

  readonly jumpRequested = output();
  /** Create a room was pressed: the shell opens its dialog. */
  readonly createRequested = output();
  /** Operator Requests inbox was pressed: the shell opens the lazy Requests inbox dialog. */
  readonly requestsRequested = output();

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
        tone: this.tones.tone(room.id),
        count,
        isOpen,
        unread: unread > 0,
        attention: needsAttention(count),
        draft,
        status: parts.length > 0 ? parts.join(' \u00b7 ') : null,
        tip: this.rowTip(room.title, count, collapsed),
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

  protected requestOperatorInbox(): void {
    this.requestsRequested.emit();
  }

  /** Whole sentences, so the badge's number and the status line are spelled out: "87 unread messages. 3 of them\u2026". */
  private rowTip(title: string, count: UnreadCount | undefined, collapsed: boolean): string | null {
    const tips = this.tips();
    const unread = count?.unread ?? 0;
    const mentions = count?.mentions ?? 0;
    const waiting = count?.waiting?.length ?? 0;
    const sentences: string[] = [];
    if (unread > 0) sentences.push(this.copy.plural(tips.unreadTip, unread));
    if (mentions > 0) sentences.push(this.copy.plural(tips.forYouTip, mentions));
    if (waiting > 0) sentences.push(this.copy.plural(tips.joinRequestTip, waiting));
    if (sentences.length === 0) return collapsed ? title : null;
    return `${title}\n${sentences.join(' ')}`;
  }
}
