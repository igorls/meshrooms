import { NgTemplateOutlet } from '@angular/common';
import { Component, computed, inject, input, output } from '@angular/core';
import { Copy } from '../../../platform/i18n/copy';
import { LayoutState } from '../../../platform/layout-state';
import { topicLabel, topicSegments } from './topic-path';
import { Tooltip } from '../../../ui/tooltip/tooltip';

/**
 * A topic as a small tag: `# room-ui › product`, the deepest level strongest. Pressing it shows only that topic, or
 * every topic again when it is the one shown.
 */
@Component({
  selector: 'mr-topic-badge',
  imports: [NgTemplateOutlet, Tooltip],
  templateUrl: './topic-badge.html',
  styleUrl: './topic-badge.css',
})
export class TopicBadge {
  private readonly copy = inject(Copy);
  private readonly layout = inject(LayoutState);
  protected readonly text = this.copy.select('room');

  readonly path = input.required<string>();
  /** A button that filters by the topic; otherwise a plain label. */
  readonly interactive = input(true);
  /** The topic is the one shown. */
  readonly active = input(false);
  readonly pick = output<string>();

  /** On touch the tag is too small to press well; the topic chips above the conversation do that instead. */
  protected readonly pressable = computed(() => this.interactive() && !this.layout.coarse());
  protected readonly segments = computed(() => topicSegments(this.path()));
  protected readonly label = computed(() => topicLabel(this.path()));
  protected readonly title = computed(() =>
    this.copy.format(this.text().topics.badgeTitle, { topic: this.label() })
  );

  protected onClick(event: MouseEvent): void {
    event.stopPropagation();
    this.pick.emit(this.path());
  }
}
