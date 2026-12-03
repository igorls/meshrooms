import { Component, computed, inject, output, signal } from '@angular/core';
import type { AwayHighlightKind, AwayHighlightView } from '../../../data-plane/protocol.model';
import { Copy } from '../../../platform/i18n/copy';
import { TopicStore } from '../../../state/room/topic-store';
import { Button } from '../../../ui/button/button';
import { Icon } from '../../../ui/icon/icon';
import type { IconName } from '../../../ui/icon/icons';
import { TimeAgo } from '../../../ui/time-ago/time-ago';
import { TopicBadge } from './topic-badge';
import { topicLabel } from './topic-path';
import { Tooltip } from '../../../ui/tooltip/tooltip';

interface AwayFact {
  readonly key: string;
  readonly label: string;
  readonly tone: 'accent' | 'warn' | 'outcome' | 'plain';
}

const KIND_ICON: Readonly<Record<AwayHighlightKind, IconName>> = {
  decision: 'vote',
  outcome: 'check',
  task: 'pin',
  mention: 'at',
  thread: 'reply',
};

/**
 * Your own catch-up, worked out on this device: how long you were gone, what changed while you were, and the few
 * things worth opening first. Dismissed, it stays away until you are away again.
 */
@Component({
  selector: 'mr-away-strip',
  imports: [Button, Icon, TimeAgo, TopicBadge, Tooltip],
  templateUrl: './away-strip.html',
  styleUrl: './away-strip.css',
})
export class AwayStrip {
  private readonly copy = inject(Copy);
  protected readonly store = inject(TopicStore);
  protected readonly text = this.copy.select('room');

  readonly openMessage = output<string>();
  readonly openThread = output<string>();
  readonly openDecision = output<string>();
  readonly openTask = output<string>();

  protected readonly expanded = signal(false);
  protected readonly summary = this.store.awaySummary;
  protected readonly kindIcon = KIND_ICON;

  protected readonly duration = computed(() => {
    const a = this.text().away;
    const minutes = Math.max(1, Math.round(this.summary().awayDurationMs / 60_000));
    if (minutes < 60) return this.copy.format(a.minutes, { n: minutes });
    const hours = Math.round(minutes / 60);
    if (hours < 48) return this.copy.format(a.hours, { n: hours });
    return this.copy.plural(a.days, Math.round(hours / 24));
  });

  protected readonly facts = computed<readonly AwayFact[]>(() => {
    const a = this.text().away;
    const s = this.summary();
    const out: AwayFact[] = [];
    if (s.pendingDecisions > 0) out.push({ key: 'decisions', label: this.copy.plural(a.decisions, s.pendingDecisions), tone: 'warn' });
    if (s.directMentions > 0) out.push({ key: 'mentions', label: this.copy.plural(a.mentions, s.directMentions), tone: 'accent' });
    if (s.newOutcomes > 0) out.push({ key: 'outcomes', label: this.copy.plural(a.outcomes, s.newOutcomes), tone: 'outcome' });
    if (s.taskUpdates > 0) out.push({ key: 'tasks', label: this.copy.plural(a.tasks, s.taskUpdates), tone: 'plain' });
    if (s.unreadMessages > 0) out.push({ key: 'messages', label: this.copy.plural(a.messages, s.unreadMessages), tone: 'plain' });
    return out;
  });

  protected readonly topicsLine = computed(() => {
    const topics = this.summary().activeTopics;
    if (topics.length === 0) return null;
    return this.copy.format(this.text().away.topics, { topics: topics.slice(0, 3).map(topicLabel).join(', ') });
  });

  protected readonly highlights = computed(() => this.summary().highlights.slice(0, 6));

  protected toggle(): void {
    this.expanded.update(v => !v);
  }

  protected open(item: AwayHighlightView): void {
    switch (item.kind) {
      case 'decision':
        this.openDecision.emit(item.id);
        return;
      case 'task':
        this.openTask.emit(item.id);
        return;
      case 'thread':
        if (item.threadId) this.openThread.emit(item.threadId);
        return;
      default:
        if (item.messageId) this.openMessage.emit(item.messageId);
    }
  }
}
