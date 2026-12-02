import { Component, computed, inject } from '@angular/core';
import { Copy } from '../../../platform/i18n/copy';
import { LayoutState } from '../../../platform/layout-state';
import { TopicStore } from '../../../state/room/topic-store';
import { Button } from '../../../ui/button/button';
import { ChipStrip } from '../../../ui/chip-strip/chip-strip';
import { Icon } from '../../../ui/icon/icon';
import { TopicBadge } from './topic-badge';
import { topicLabel } from './topic-path';

/**
 * Above the conversation: which topic it shows, how much is in it, and the way back to the whole room. On a phone,
 * where the rail is out of sight, it is also where topics are picked: one chip each.
 */
@Component({
  selector: 'mr-topic-bar',
  imports: [Button, ChipStrip, Icon, TopicBadge],
  templateUrl: './topic-bar.html',
  styleUrl: './topic-bar.css',
})
export class TopicBar {
  private readonly copy = inject(Copy);
  protected readonly layout = inject(LayoutState);
  protected readonly store = inject(TopicStore);
  protected readonly text = this.copy.select('room');

  protected readonly active = this.store.activeTopic;
  protected readonly showChips = computed(() => this.layout.compact() && this.store.flat().length > 0);
  protected readonly items = computed(() =>
    this.copy.plural(this.text().topics.items, this.store.counts().activeMatchCount)
  );
  protected readonly chips = computed(() =>
    this.store.flat().map(node => ({
      path: node.path,
      label: topicLabel(node.path),
      active: node.path === this.active(),
      unread: node.unreadCount,
    }))
  );
}
