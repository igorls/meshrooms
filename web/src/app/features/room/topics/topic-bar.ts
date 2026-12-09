import { Component, ElementRef, Injector, afterNextRender, computed, inject, signal, viewChild } from '@angular/core';
import { Copy } from '../../../platform/i18n/copy';
import { LayoutState } from '../../../platform/layout-state';
import { TopicStore } from '../../../state/room/topic-store';
import { Button } from '../../../ui/button/button';
import { ChipStrip } from '../../../ui/chip-strip/chip-strip';
import { Icon } from '../../../ui/icon/icon';
import { Tooltip } from '../../../ui/tooltip/tooltip';
import { TopicAdd } from './topic-add';
import { TopicBadge } from './topic-badge';
import { topicLabel } from './topic-path';

/**
 * Above the conversation: which topic it shows, how much is in it, and the way back to the whole room. On a phone,
 * where the rail is out of sight, it is also where topics are picked, one chip each, and where a new one is named.
 */
@Component({
  selector: 'mr-topic-bar',
  imports: [Button, ChipStrip, Icon, TopicAdd, TopicBadge, Tooltip],
  templateUrl: './topic-bar.html',
  styleUrl: './topic-bar.css',
})
export class TopicBar {
  private readonly copy = inject(Copy);
  protected readonly layout = inject(LayoutState);
  protected readonly store = inject(TopicStore);
  protected readonly text = this.copy.select('room');
  private readonly injector = inject(Injector);
  private readonly addButton = viewChild<ElementRef<HTMLButtonElement>>('addButton');

  /** Naming a new topic: the field stands where the chips were until it is added or let go. */
  protected readonly adding = signal(false);

  protected readonly active = this.store.activeTopic;
  /** On a phone the row is always there: a room with no topics yet shows only the way to name one. */
  protected readonly showChips = this.layout.compact;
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

  /** As in the rail: the new topic is kept here until something is tagged with it, and shown at once. */
  protected onAdded(path: string): void {
    const added = this.store.addDraftTopic(path);
    if (!added) return;
    this.store.setActiveTopic(added);
    this.closeAdd(true);
  }

  protected closeAdd(refocus: boolean): void {
    this.adding.set(false);
    if (refocus) afterNextRender(() => this.addButton()?.nativeElement.focus(), { injector: this.injector });
  }
}
