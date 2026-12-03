import { DestroyRef, Injectable, Signal, WritableSignal, computed, inject, signal } from '@angular/core';
import type { TimelineZoom } from '@domain/browser/work-stream';
import { DataBridge } from '../../data-plane/data-bridge';
import { DATA_PLANE } from '../../data-plane/data-plane';
import type {
  DataEvent,
  FindMatch,
  TimelineOp,
  TimelineRowView,
  TimelineView,
  TimelineWindow,
} from '../../data-plane/protocol.model';
import { PrefsStore } from '../prefs/prefs-store';
import { ROOM_ID } from './room-context';

function sameWindow(a: TimelineWindow, b: TimelineWindow): boolean {
  return a.hasOlder === b.hasOlder && a.hasNewer === b.hasNewer && a.newerUnread === b.newerUnread;
}

export interface TimelineDeltaInput {
  readonly rev?: number;
  readonly ops: readonly TimelineOp[];
  readonly window: TimelineWindow;
}

@Injectable()
export class TimelineStore {
  private readonly plane = inject(DATA_PLANE);
  private readonly bridge = inject(DataBridge);
  private readonly prefs = inject(PrefsStore, { optional: true });
  private readonly destroyRef = inject(DestroyRef);
  private roomId = inject(ROOM_ID, { optional: true }) ?? '';

  private readonly rows = new Map<string, WritableSignal<TimelineRowView>>();
  private readonly _keys = signal<readonly string[]>([]);
  private readonly _window = signal<TimelineWindow>(
    { hasOlder: false, hasNewer: false, newerUnread: 0 },
    { equal: sameWindow }
  );
  private readonly _loadingOlder = signal(false);
  private readonly _focusedKey = signal<string | null>(null);
  private readonly _highlightKey = signal<string | null>(null);
  private readonly _interactingKey = signal<string | null>(null);
  private readonly _firstUnreadKey = signal<string | null>(null);
  private readonly _expandedStacks = signal<readonly string[]>([]);
  private readonly _expandedFolds = signal<readonly string[]>([]);
  private readonly _findQuery = signal('');
  private readonly _findMatches = signal<readonly FindMatch[]>([]);
  private readonly _findIndex = signal(0);

  private appliedRev = 0;
  private viewerId: string | undefined;

  readonly keys = this._keys.asReadonly();
  readonly window = this._window.asReadonly();
  readonly atLiveEnd = computed(() => !this._window().hasNewer);
  readonly loadingOlder = this._loadingOlder.asReadonly();
  readonly focusedKey = this._focusedKey.asReadonly();
  readonly highlightKey = this._highlightKey.asReadonly();
  readonly firstUnreadKey = this._firstUnreadKey.asReadonly();
  readonly expandedStacks = this._expandedStacks.asReadonly();
  readonly expandedFolds = this._expandedFolds.asReadonly();
  readonly findQuery = this._findQuery.asReadonly();
  readonly findMatches = this._findMatches.asReadonly();
  readonly findIndex = this._findIndex.asReadonly();

  readonly activeFindMatch = computed<FindMatch | null>(() => {
    const matches = this._findMatches();
    if (matches.length === 0) return null;
    const idx = Math.max(0, Math.min(this._findIndex(), matches.length - 1));
    return matches[idx] ?? null;
  });

  readonly indexOf = computed(() => {
    const list = this._keys();
    const map = new Map<string, number>();
    for (let i = 0; i < list.length; i++) {
      map.set(list[i], i);
    }
    return map;
  });

  constructor() {
    this.destroyRef.onDestroy(
      this.bridge.registerSink({
        applyEvents: events => { this.applyEvents(events); },
      })
    );
  }

  setRoomId(roomId: string): void {
    this.roomId = roomId;
  }

  private topic: string | null = null;

  setViewerId(viewerId: string | undefined): void {
    this.viewerId = viewerId;
  }

  currentView(): TimelineView {
    const interacting = new Set<string>();
    const focused = this._focusedKey();
    const highlighted = this._highlightKey();
    const active = this._interactingKey();
    if (focused) interacting.add(focused);
    if (highlighted) interacting.add(highlighted);
    if (active) interacting.add(active);
    return {
      zoom: this.prefs?.timelineZoom() ?? 'focused',
      expandedStacks: this._expandedStacks(),
      expandedFolds: this._expandedFolds(),
      ...(this.viewerId ? { viewerId: this.viewerId } : {}),
      ...(interacting.size > 0 ? { interactingKeys: [...interacting] } : {}),
      ...(this.topic ? { topic: this.topic } : {}),
    };
  }

  /** Shows one topic, and the topics inside it, or the whole room again with null. */
  setTopic(topic: string | null): void {
    if (this.topic === topic) return;
    this.topic = topic;
    if (this.roomId) {
      this.plane.setView(this.roomId, this.currentView());
    }
  }

  setZoom(zoom: TimelineZoom): void {
    this.prefs?.setTimelineZoom(zoom);
    if (this.roomId) {
      this.plane.setView(this.roomId, { ...this.currentView(), zoom });
    }
  }

  row(key: string): Signal<TimelineRowView> {
    const sig = this.rows.get(key);
    if (!sig) {
      throw new Error(`Unknown timeline row key: ${key}`);
    }
    return sig.asReadonly();
  }

  maybeRow(key: string): Signal<TimelineRowView> | undefined {
    return this.rows.get(key)?.asReadonly();
  }

  applyEvents(events: readonly DataEvent[]): void {
    for (const event of events) {
      if (event.t === 'timeline.delta' && (!this.roomId || event.roomId === this.roomId)) {
        this.apply({ rev: event.rev, ops: event.ops, window: event.window });
      }
    }
  }

  /** Called by DataBridge once per frame, or after direct page() requests. */
  apply(delta: TimelineDeltaInput): void {
    if (delta.rev !== undefined) {
      if (delta.rev <= this.appliedRev) return;
      this.appliedRev = delta.rev;
    }

    let structuralChanged = false;
    let unreadTouched = false;
    let nextKeys = [...this._keys()];
    const autoExpandedStackIds: string[] = [];

    for (const op of delta.ops) {
      switch (op.op) {
        case 'patch': {
          const sig = this.rows.get(op.key);
          if (sig) {
            const merged: Record<string, unknown> = { ...sig() };
            for (const [k, v] of Object.entries(op.fields as Record<string, unknown>)) {
              if (v === undefined) {
                Reflect.deleteProperty(merged, k);
              } else {
                merged[k] = v;
              }
            }
            sig.set(merged as TimelineRowView);
            if (op.key === 'unread-divider') unreadTouched = true;
          }
          break;
        }
        case 'insert': {
          const insertedKeys: string[] = [];
          for (const row of op.rows) {
            const existing = this.rows.get(row.key);
            if (existing) {
              existing.set(row);
            } else {
              this.rows.set(row.key, signal(row));
            }
            if (row.kind === 'stack' && row.autoExpanded) {
              autoExpandedStackIds.push(row.stackId);
            }
            insertedKeys.push(row.key);
          }
          if (insertedKeys.length > 0) {
            const insertedSet = new Set(insertedKeys);
            const filtered = nextKeys.filter(k => !insertedSet.has(k));
            if (op.after === null) {
              nextKeys = [...insertedKeys, ...filtered];
            } else {
              const afterIdx = filtered.indexOf(op.after);
              if (afterIdx < 0) {
                nextKeys = [...filtered, ...insertedKeys];
              } else {
                nextKeys = [
                  ...filtered.slice(0, afterIdx + 1),
                  ...insertedKeys,
                  ...filtered.slice(afterIdx + 1),
                ];
              }
            }
            structuralChanged = true;
            unreadTouched = true;
          }
          break;
        }
        case 'remove': {
          if (this.rows.has(op.key)) {
            this.rows.delete(op.key);
            nextKeys = nextKeys.filter(k => k !== op.key);
            structuralChanged = true;
            if (op.key === 'unread-divider') unreadTouched = true;
          }
          break;
        }
        case 'trim': {
          const count = Math.min(op.count, nextKeys.length);
          if (count > 0) {
            const removed = op.from === 'start' ? nextKeys.slice(0, count) : nextKeys.slice(nextKeys.length - count);
            for (const key of removed) {
              this.rows.delete(key);
            }
            nextKeys = op.from === 'start' ? nextKeys.slice(count) : nextKeys.slice(0, nextKeys.length - count);
            structuralChanged = true;
            unreadTouched = true;
          }
          break;
        }
        case 'reset': {
          this.rows.clear();
          nextKeys = [];
          for (const row of op.rows) {
            this.rows.set(row.key, signal(row));
            nextKeys.push(row.key);
            if (row.kind === 'stack' && row.autoExpanded) {
              autoExpandedStackIds.push(row.stackId);
            }
          }
          structuralChanged = true;
          unreadTouched = true;
          break;
        }
      }
    }

    if (autoExpandedStackIds.length > 0) {
      const currentStacks = this._expandedStacks();
      const missing = autoExpandedStackIds.filter(id => !currentStacks.includes(id));
      if (missing.length > 0) {
        this._expandedStacks.set([...currentStacks, ...missing]);
      }
    }

    if (structuralChanged) {
      this._keys.set(nextKeys);
    }

    this._window.set(delta.window);

    if (unreadTouched) {
      const divider = this.rows.get('unread-divider')?.();
      this._firstUnreadKey.set(divider?.kind === 'unread-divider' ? divider.firstUnreadKey : null);
    }
  }

  async loadOlder(): Promise<void> {
    if (!this.roomId || this._loadingOlder() || !this._window().hasOlder) return;
    this._loadingOlder.set(true);
    try {
      const res = await this.plane.page(this.roomId, { older: true });
      if (res.ops.length > 0 || !sameWindow(res.window, this._window())) {
        this.apply({ ops: res.ops, window: res.window });
      }
    } finally {
      this._loadingOlder.set(false);
    }
  }

  async jumpToLatest(): Promise<void> {
    if (!this.roomId) return;
    const res = await this.plane.page(this.roomId, { newest: true });
    this.apply({ ops: res.ops, window: res.window });
  }

  resolveRowKey(keyOrId: string): string | null {
    if (this.rows.has(keyOrId)) return keyOrId;
    for (const key of this._keys()) {
      const row = this.rows.get(key)?.();
      if (!row) continue;
      if (row.kind === 'message' && row.id === keyOrId) return key;
      if (row.kind === 'decision' && row.key === keyOrId) return key;
      if (row.kind === 'task-line' && row.eventId === keyOrId) return key;
    }
    return null;
  }

  async jumpTo(key: string): Promise<boolean> {
    if (!this.roomId) return false;
    let resolved = this.resolveRowKey(key);
    if (!resolved) {
      const res = await this.plane.page(this.roomId, { around: key });
      if (res.found === false) return false;
      if (res.expandedStacks) {
        this._expandedStacks.set(res.expandedStacks);
      }
      if (res.expandedFolds) {
        this._expandedFolds.set(res.expandedFolds);
      }
      this.apply({ ops: res.ops, window: res.window });
      resolved = this.resolveRowKey(key);
    }
    if (!resolved) return false;
    this._focusedKey.set(resolved);
    this._highlightKey.set(resolved);
    return this.rows.has(resolved);
  }

  setFocusedKey(key: string | null): void {
    this._focusedKey.set(key);
  }

  setInteractingKey(key: string | null): void {
    if (this._interactingKey() === key) return;
    this._interactingKey.set(key);
    if (this.roomId) {
      this.plane.setView(this.roomId, this.currentView());
    }
  }

  clearHighlight(): void {
    this._highlightKey.set(null);
  }

  toggleStack(stackId: string): void {
    const current = this._expandedStacks();
    const next = current.includes(stackId)
      ? current.filter(id => id !== stackId)
      : [...current, stackId];
    this._expandedStacks.set(next);
    if (this.roomId) {
      this.plane.setView(this.roomId, this.currentView());
    }
  }

  toggleFold(foldId: string): void {
    const current = this._expandedFolds();
    const next = current.includes(foldId)
      ? current.filter(id => id !== foldId)
      : [...current, foldId];
    this._expandedFolds.set(next);
    if (this.roomId) {
      this.plane.setView(this.roomId, this.currentView());
    }
  }

  async find(query: string): Promise<readonly FindMatch[]> {
    this._findQuery.set(query);
    if (!this.roomId || !query.trim() || !this.plane.searchLoaded) {
      this._findMatches.set([]);
      this._findIndex.set(0);
      return [];
    }
    const matches = await this.plane.searchLoaded(this.roomId, query);
    this._findMatches.set(matches);
    this._findIndex.set(matches.length > 0 ? matches.length - 1 : 0);
    const active = matches.at(-1);
    if (active) {
      await this.jumpTo(active.key);
    }
    return matches;
  }

  async nextMatch(): Promise<void> {
    const matches = this._findMatches();
    if (matches.length === 0) return;
    const next = (this._findIndex() + 1) % matches.length;
    this._findIndex.set(next);
    await this.jumpTo(matches[next].key);
  }

  async prevMatch(): Promise<void> {
    const matches = this._findMatches();
    if (matches.length === 0) return;
    const prev = (this._findIndex() - 1 + matches.length) % matches.length;
    this._findIndex.set(prev);
    await this.jumpTo(matches[prev].key);
  }

  clearFind(): void {
    this._findQuery.set('');
    this._findMatches.set([]);
    this._findIndex.set(0);
  }
}
