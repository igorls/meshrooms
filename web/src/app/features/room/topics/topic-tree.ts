import { Component, ElementRef, Injector, afterNextRender, computed, inject, input, signal, viewChild } from '@angular/core';
import type { TopicTreeNodeView } from '../../../data-plane/protocol.model';
import { Copy } from '../../../platform/i18n/copy';
import { TopicStore } from '../../../state/room/topic-store';
import { Icon } from '../../../ui/icon/icon';
import { TopicAdd } from './topic-add';
import { topicLabel, topicWithin } from './topic-path';
import { Tooltip } from '../../../ui/tooltip/tooltip';

interface TreeRow {
  readonly path: string;
  readonly slug: string;
  readonly depth: number;
  readonly hasChildren: boolean;
  readonly expanded: boolean;
  readonly active: boolean;
  /** The shown topic sits inside this one, which is folded. */
  readonly holdsActive: boolean;
  readonly fresh: boolean;
  readonly unread: number;
  readonly open: number;
  readonly countNote: string | null;
  readonly toggleLabel: string;
}

/**
 * The open room's topics, under its row in the rail: a tree of nested tags. Pressing a topic shows only its work, and
 * what you send goes there; pressing it again shows the whole room.
 */
@Component({
  selector: 'mr-topic-tree',
  imports: [Icon, TopicAdd, Tooltip],
  templateUrl: './topic-tree.html',
  styleUrl: './topic-tree.css',
})
export class TopicTree {
  private readonly copy = inject(Copy);
  private readonly injector = inject(Injector);
  protected readonly store = inject(TopicStore);
  protected readonly text = this.copy.select('room');

  readonly roomTitle = input<string>('');

  private readonly addButton = viewChild<ElementRef<HTMLButtonElement>>('addButton');

  protected readonly adding = signal(false);
  protected readonly collapsed = signal(false);
  private readonly folded = signal<ReadonlySet<string>>(new Set());
  private readonly freshPath = signal<string | null>(null);

  protected readonly label = computed(() =>
    this.copy.format(this.text().topics.railLabel, { room: this.roomTitle() })
  );

  protected readonly rows = computed<readonly TreeRow[]>(() => {
    const t = this.text().topics;
    const folded = this.folded();
    const active = this.store.activeTopic();
    const fresh = this.freshPath();
    const out: TreeRow[] = [];
    const walk = (nodes: readonly TopicTreeNodeView[]) => {
      for (const node of nodes) {
        const hasChildren = node.children.length > 0;
        const expanded = hasChildren && !folded.has(node.path);
        out.push({
          path: node.path,
          slug: node.slug,
          depth: node.depth,
          hasChildren,
          expanded,
          active: active === node.path,
          holdsActive: !expanded && active !== null && active !== node.path && topicWithin(active, node.path),
          fresh: fresh === node.path,
          unread: node.unreadCount,
          open: node.openWorkCount,
          countNote:
            node.unreadCount > 0
              ? this.copy.plural(t.unread, node.unreadCount)
              : node.openWorkCount > 0
                ? this.copy.plural(t.openWork, node.openWorkCount)
                : null,
          toggleLabel: this.copy.format(expanded ? t.collapse : t.expand, { topic: topicLabel(node.path) }),
        });
        if (expanded) walk(node.children);
      }
    };
    walk(this.store.roots());
    return out;
  });

  protected toggleFold(path: string): void {
    this.folded.update(current => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  protected onAdded(path: string): void {
    const added = this.store.addDraftTopic(path);
    if (!added) return;
    // Unfold the way down to it, show it, and mark it so the eye finds where it landed.
    this.folded.update(current => new Set([...current].filter(p => !topicWithin(added, p))));
    this.store.setActiveTopic(added);
    this.freshPath.set(added);
    this.closeAdd(true);
  }

  protected closeAdd(refocus: boolean): void {
    this.adding.set(false);
    if (refocus) afterNextRender(() => this.addButton()?.nativeElement.focus(), { injector: this.injector });
  }

  protected onRowAnimationEnd(event: AnimationEvent, path: string): void {
    if (event.animationName.endsWith('mr-topic-fresh') && this.freshPath() === path) this.freshPath.set(null);
  }
}
