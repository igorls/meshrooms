import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import type { CurationTargetKind, CurationUndoScope } from '@domain/browser/topic-curation';
import {
  normalizeTopicTag,
  parseTopicTag,
  topicAncestors,
  topicMatchesFilter,
} from '@domain/browser/work-topics';
import { DataBridge } from '../../data-plane/data-bridge';
import { DATA_PLANE } from '../../data-plane/data-plane';
import type {
  DataEvent,
  SinceYouWereAwaySummary,
  TopicCountsView,
  TopicCuratedView,
  TopicTreeNodeView,
  TopicsSnapshot,
} from '../../data-plane/protocol.model';
import { ROOM_ID } from './room-context';

const EMPTY_TOPICS_SNAPSHOT: TopicsSnapshot = {
  roots: [],
  flat: [],
  counts: {
    totalTopics: 0,
    taggedItems: 0,
    untaggedItems: 0,
    activeFilter: null,
    activeMatchCount: 0,
  },
};

const EMPTY_AWAY_SUMMARY: SinceYouWereAwaySummary = {
  visible: false,
  sinceAt: 0,
  awayDurationMs: 0,
  unreadMessages: 0,
  directMentions: 0,
  newOutcomes: 0,
  pendingDecisions: 0,
  taskUpdates: 0,
  activeTopics: [],
  highlights: [],
};

interface MutableMergedNode {
  readonly path: string;
  readonly slug: string;
  readonly parentPath: string | null;
  readonly depth: number;
  readonly directCount: number;
  readonly totalCount: number;
  readonly unreadCount: number;
  readonly openWorkCount: number;
  readonly lastActivityAt: number;
  readonly children: MutableMergedNode[];
}

function compareMergedNodes(a: TopicTreeNodeView, b: TopicTreeNodeView): number {
  const aOpen = a.openWorkCount > 0 ? 0 : 1;
  const bOpen = b.openWorkCount > 0 ? 0 : 1;
  if (aOpen !== bOpen) return aOpen - bOpen;
  if (a.lastActivityAt !== b.lastActivityAt) return b.lastActivityAt - a.lastActivityAt;
  return a.slug.localeCompare(b.slug);
}

function mergeDraftTopics(
  base: TopicsSnapshot,
  drafts: readonly string[],
  activeFilter: string | null
): TopicsSnapshot {
  if (drafts.length === 0) {
    if (base.counts.activeFilter === activeFilter) return base;
    const matchCount =
      activeFilter === null
        ? base.counts.taggedItems + base.counts.untaggedItems
        : (base.flat.find(n => n.path === activeFilter)?.totalCount ?? 0);
    return {
      roots: base.roots,
      flat: base.flat,
      counts: {
        ...base.counts,
        activeFilter,
        activeMatchCount: matchCount,
      },
    };
  }

  const byPath = new Map<string, MutableMergedNode>();
  const ensure = (
    path: string,
    seed?: Pick<
      TopicTreeNodeView,
      'directCount' | 'totalCount' | 'unreadCount' | 'openWorkCount' | 'lastActivityAt'
    >
  ): MutableMergedNode => {
    const existing = byPath.get(path);
    if (existing) return existing;
    const parsed = parseTopicTag(path);
    if (!parsed) throw new Error(`Invalid topic path: ${path}`);
    const node: MutableMergedNode = {
      path: parsed.path,
      slug: parsed.slug,
      parentPath: parsed.parentPath,
      depth: parsed.depth,
      directCount: seed?.directCount ?? 0,
      totalCount: seed?.totalCount ?? 0,
      unreadCount: seed?.unreadCount ?? 0,
      openWorkCount: seed?.openWorkCount ?? 0,
      lastActivityAt: seed?.lastActivityAt ?? 0,
      children: [],
    };
    byPath.set(parsed.path, node);
    if (parsed.parentPath) {
      const parent = ensure(parsed.parentPath);
      if (!parent.children.includes(node)) parent.children.push(node);
    }
    return node;
  };

  for (const n of base.flat) {
    ensure(n.path, n);
  }
  for (const draft of drafts) {
    ensure(draft);
    for (const anc of topicAncestors(draft)) ensure(anc);
  }

  const freeze = (node: MutableMergedNode): TopicTreeNodeView => ({
    path: node.path,
    slug: node.slug,
    parentPath: node.parentPath,
    depth: node.depth,
    directCount: node.directCount,
    totalCount: node.totalCount,
    unreadCount: node.unreadCount,
    openWorkCount: node.openWorkCount,
    lastActivityAt: node.lastActivityAt,
    children: node.children.map(freeze).sort(compareMergedNodes),
  });

  const roots: TopicTreeNodeView[] = [];
  for (const node of byPath.values()) {
    if (node.parentPath === null) roots.push(freeze(node));
  }
  roots.sort(compareMergedNodes);

  const flat: TopicTreeNodeView[] = [];
  const walk = (list: readonly TopicTreeNodeView[]) => {
    for (const n of list) {
      flat.push(n);
      if (n.children.length > 0) walk(n.children);
    }
  };
  walk(roots);

  const activeMatchCount =
    activeFilter === null
      ? base.counts.taggedItems + base.counts.untaggedItems
      : (byPath.get(activeFilter)?.totalCount ?? 0);

  const counts: TopicCountsView = {
    totalTopics: flat.length,
    taggedItems: base.counts.taggedItems,
    untaggedItems: base.counts.untaggedItems,
    activeFilter,
    activeMatchCount,
  };

  return { roots, flat, counts };
}

@Injectable()
export class TopicStore {
  private readonly plane = inject(DATA_PLANE, { optional: true });
  private readonly bridge = inject(DataBridge);
  private readonly destroyRef = inject(DestroyRef);
  private roomId = inject(ROOM_ID, { optional: true }) ?? '';

  private topicsRev = 0;
  private awayRev = 0;

  private readonly _baseSnapshot = signal<TopicsSnapshot>(EMPTY_TOPICS_SNAPSHOT);
  private readonly _draftTopics = signal<readonly string[]>([]);
  private readonly _activeTopic = signal<string | null>(null);
  private readonly _awaySummary = signal<SinceYouWereAwaySummary>(EMPTY_AWAY_SUMMARY);
  private readonly _dismissedAwaySinceAt = signal<number | null>(null);

  readonly snapshot = computed<TopicsSnapshot>(() =>
    mergeDraftTopics(this._baseSnapshot(), this._draftTopics(), this._activeTopic())
  );
  readonly roots = computed(() => this.snapshot().roots);
  readonly flat = computed(() => this.snapshot().flat);
  readonly counts = computed(() => this.snapshot().counts);
  readonly activeTopic = this._activeTopic.asReadonly();
  readonly awaySummary = this._awaySummary.asReadonly();
  readonly awayVisible = computed(() => {
    const s = this._awaySummary();
    return s.visible && this._dismissedAwaySinceAt() !== s.sinceAt;
  });

  constructor() {
    this.destroyRef.onDestroy(
      this.bridge.registerSink({
        applyEvents: events => {
          this.applyEvents(events);
        },
      })
    );
  }

  setRoomId(roomId: string): void {
    if (this.roomId === roomId) return;
    this.roomId = roomId;
    this.topicsRev = 0;
    this.awayRev = 0;
    this._baseSnapshot.set(EMPTY_TOPICS_SNAPSHOT);
    this._draftTopics.set([]);
    this._activeTopic.set(null);
    this._awaySummary.set(EMPTY_AWAY_SUMMARY);
    this._dismissedAwaySinceAt.set(null);
  }

  applyEvents(events: readonly DataEvent[]): void {
    for (const event of events) {
      if (event.t === 'topics.snapshot' && (!this.roomId || event.roomId === this.roomId)) {
        this.applyTopics(event.rev, event.value);
      } else if (event.t === 'away.snapshot' && (!this.roomId || event.roomId === this.roomId)) {
        this.applyAway(event.rev, event.value);
      }
    }
  }

  applyTopics(rev: number, value: TopicsSnapshot): void {
    if (rev <= this.topicsRev) return;
    this.topicsRev = rev;
    this._baseSnapshot.set(value);
    // Drop draft topics that are now materialized in the real snapshot.
    const drafts = this._draftTopics();
    if (drafts.length > 0 && value.flat.length > 0) {
      const present = new Set(value.flat.map(n => n.path));
      const remaining = drafts.filter(d => !present.has(d));
      if (remaining.length !== drafts.length) {
        this._draftTopics.set(remaining);
      }
    }
  }

  applyAway(rev: number, value: SinceYouWereAwaySummary): void {
    if (rev <= this.awayRev) return;
    this.awayRev = rev;
    this._awaySummary.set(value);
  }

  setActiveTopic(path: string | null): void {
    if (path === null) {
      this._activeTopic.set(null);
      return;
    }
    const normalized = normalizeTopicTag(path);
    this._activeTopic.set(normalized ?? null);
  }

  toggleTopic(path: string): void {
    const normalized = normalizeTopicTag(path);
    if (!normalized) return;
    this._activeTopic.set(this._activeTopic() === normalized ? null : normalized);
  }

  addDraftTopic(raw: string): string | null {
    const normalized = normalizeTopicTag(raw);
    if (!normalized) return null;
    const current = this._draftTopics();
    if (!current.includes(normalized)) {
      this._draftTopics.set([...current, normalized]);
    }
    return normalized;
  }

  matchesActiveTopic(tag: string | undefined): boolean {
    return topicMatchesFilter(tag, this._activeTopic());
  }

  effectiveTopic(
    kind: 'message' | 'task' | 'decision',
    id: string,
    rawTag: string | undefined
  ): string | undefined {
    const map = this._baseSnapshot().curatedByTarget;
    if (!map) return rawTag;
    const key = `${kind}:${id}`;
    return Object.prototype.hasOwnProperty.call(map, key) ? map[key].topicTag : rawTag;
  }

  curatedOf(
    kind: 'message' | 'task' | 'decision',
    id: string
  ): TopicCuratedView | undefined {
    const map = this._baseSnapshot().curatedByTarget;
    if (!map) return undefined;
    const key = `${kind}:${id}`;
    return Object.prototype.hasOwnProperty.call(map, key) ? map[key].curated : undefined;
  }

  hasOverlay(kind: 'message' | 'task' | 'decision', id: string): boolean {
    const map = this._baseSnapshot().curatedByTarget;
    if (!map) return false;
    return Object.prototype.hasOwnProperty.call(map, `${kind}:${id}`);
  }

  assignTopic(
    targetKind: CurationTargetKind,
    targetId: string,
    topicTag: string | null
  ): Promise<void> {
    if (!this.plane || !this.roomId) return Promise.resolve();
    return this.plane.session(this.roomId, {
      kind: 'assignTopic',
      targetKind,
      targetId,
      topicTag,
    });
  }

  undoTopic(scope: CurationUndoScope, key: string): Promise<void> {
    if (!this.plane || !this.roomId) return Promise.resolve();
    return this.plane.session(this.roomId, { kind: 'undoTopic', scope, key });
  }

  dismissAway(): void {
    this._dismissedAwaySinceAt.set(this._awaySummary().sinceAt);
  }
}
