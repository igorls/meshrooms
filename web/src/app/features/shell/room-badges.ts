import { Component, computed, inject, input } from '@angular/core';
import { badgeText, type UnreadCount } from '@domain/browser/unread';
import { Copy } from '../../platform/i18n/copy';
import { Icon } from '../../ui/icon/icon';

@Component({
  selector: 'mr-room-badges',
  imports: [Icon],
  templateUrl: './room-badges.html',
  styleUrl: './room-badges.css',
  host: {
    class: 'mr-room-badges',
    '[class.mr-room-badges--inline]': 'inline()',
  },
})
export class RoomBadges {
  private readonly copy = inject(Copy);
  protected readonly text = this.copy.select('common');

  readonly count = input<UnreadCount | undefined>(undefined);
  readonly inline = input<boolean>(false);

  protected readonly unread = computed(() => this.count()?.unread ?? 0);
  protected readonly mentions = computed(() => this.count()?.mentions ?? 0);
  protected readonly waiting = computed(() => this.count()?.waiting?.length ?? 0);

  protected readonly unreadDisplay = computed(() => {
    const n = this.unread();
    return n > 0 ? badgeText(n) : '';
  });

  protected readonly srUnreadLabel = computed(() => {
    const unread = this.unread();
    if (unread <= 0) return '';
    const t = this.text().shell;
    const base = this.copy.plural(t.unreadCount, unread);
    const mentions = this.mentions();
    if (mentions <= 0) return base;
    return `${base}, ${this.copy.plural(t.mentionCount, mentions)}`;
  });

  protected readonly srWaitingLabel = computed(() => {
    const waiting = this.waiting();
    if (waiting <= 0) return '';
    return this.copy.plural(this.text().shell.waitingCount, waiting);
  });
}
