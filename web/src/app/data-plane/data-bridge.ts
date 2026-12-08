import { DestroyRef, Service, effect, inject } from '@angular/core';
import { Visibility } from '../platform/visibility';
import { DATA_PLANE } from './data-plane';
import type { DataEvent, TimelineOp, TimelineWindow } from './protocol.model';

export interface DataEventSink {
  applyEvents(events: readonly DataEvent[], context: { readonly hidden: boolean }): void;
  onResetNeeded?(roomId: string): void;
  /**
   * Every event as it arrives, also the ones the stores only get once the tab is visible again: for what watches
   * without drawing anything, such as what tells the person outside the page (state/notify), whose whole point is the
   * hidden tab. A sink that only watches leaves `applyEvents` empty.
   */
  peek?(events: readonly DataEvent[]): void;
}

const MAX_HELD_TIMELINE_OPS = 500;
const HIDDEN_FLUSH_MS = 1000;

interface HeldTimeline {
  ops: TimelineOp[];
  opCount: number;
  window: TimelineWindow;
  rev: number;
}

@Service()
export class DataBridge {
  private readonly plane = inject(DATA_PLANE);
  private readonly visibility = inject(Visibility);
  private readonly destroyRef = inject(DestroyRef);

  private readonly sinks = new Set<DataEventSink>();
  private queue: DataEvent[] = [];
  private heldOther = new Map<string, DataEvent>();
  private heldTimeline = new Map<string, HeldTimeline>();
  private resetNeeded = new Set<string>();
  private frame = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    this.destroyRef.onDestroy(
      this.plane.events(batch => {
        this.queue.push(...batch);
        this.schedule();
      })
    );

    effect(() => {
      const isVisible = this.visibility.visible();
      this.plane.setVisibility(isVisible ? 'visible' : 'hidden');
      if (isVisible) {
        this.flushVisible();
      }
    });

    this.destroyRef.onDestroy(() => {
      if (this.frame !== 0) {
        cancelAnimationFrame(this.frame);
        this.frame = 0;
      }
      if (this.timer !== undefined) {
        clearTimeout(this.timer);
        this.timer = undefined;
      }
    });
  }

  registerSink(sink: DataEventSink): () => void {
    this.sinks.add(sink);
    return () => {
      this.sinks.delete(sink);
    };
  }

  private schedule(): void {
    if (this.timer !== undefined) return;
    // rAF is paused in hidden tabs, and a tab can hide while a frame is pending.
    // Always arm a 1 s timer next to the frame; whichever fires first flushes.
    this.timer = setTimeout(() => {
      this.flush();
    }, HIDDEN_FLUSH_MS);
    if (this.visibility.visible()) {
      this.frame = requestAnimationFrame(() => {
        this.flush();
      });
    }
  }

  private flushVisible(): void {
    const roomsToReset = [...this.resetNeeded];
    this.resetNeeded.clear();
    if (this.queue.length > 0 || this.heldOther.size > 0 || this.heldTimeline.size > 0) {
      this.flush();
    }
    for (const roomId of roomsToReset) {
      for (const sink of this.sinks) {
        sink.onResetNeeded?.(roomId);
      }
      void this.plane.page(roomId, { newest: true }).catch(() => undefined);
    }
  }

  private flush(): void {
    if (this.frame !== 0) {
      cancelAnimationFrame(this.frame);
      this.frame = 0;
    }
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }

    const batch = this.queue;
    this.queue = [];
    const hidden = !this.visibility.visible();
    if (batch.length > 0) {
      for (const sink of [...this.sinks]) sink.peek?.(batch);
    }

    if (hidden) {
      const immediate: DataEvent[] = [];
      for (const event of batch) {
        if (this.isImmediateWhileHidden(event)) {
          immediate.push(event);
        } else {
          this.holdWhileHidden(event);
        }
      }
      if (immediate.length > 0) {
        this.dispatch(immediate, true);
      }
      return;
    }

    const merged: DataEvent[] = [
      ...this.heldOther.values(),
      ...this.drainHeldTimeline(),
      ...batch,
    ];
    this.heldOther.clear();
    if (merged.length > 0) {
      this.dispatch(merged, false);
    }
  }

  private isImmediateWhileHidden(event: DataEvent): boolean {
    switch (event.t) {
      case 'counts':
      // What each room needs of the person: the bell, the app's badge and the notifications go by it while hidden too.
      case 'digests':
      case 'recent':
      case 'network':
      case 'room.closed':
      case 'room.lost':
      case 'protocol.mismatch':
      case 'rtc.signal':
      case 'announce':
      case 'operator.requests':
        return true;
      default:
        return false;
    }
  }

  private holdWhileHidden(event: DataEvent): void {
    if (event.t === 'timeline.delta') {
      if (this.resetNeeded.has(event.roomId)) return;
      const existing = this.heldTimeline.get(event.roomId);
      const nextCount = (existing?.opCount ?? 0) + Math.max(1, event.ops.length);
      if (nextCount > MAX_HELD_TIMELINE_OPS) {
        this.heldTimeline.delete(event.roomId);
        this.resetNeeded.add(event.roomId);
        return;
      }
      if (!existing) {
        this.heldTimeline.set(event.roomId, {
          ops: [...event.ops],
          opCount: nextCount,
          window: event.window,
          rev: event.rev,
        });
      } else {
        this.compactTimelineOps(existing.ops, event.ops);
        existing.opCount = nextCount;
        existing.window = event.window;
        existing.rev = event.rev;
      }
      return;
    }

    if ('roomId' in event) {
      const key = `${event.roomId}:${event.t}`;
      if (event.t === 'room.status') {
        const prev = this.heldOther.get(key);
        if (prev && prev.t === 'room.status') {
          this.heldOther.set(key, {
            ...event,
            parts: { ...prev.parts, ...event.parts },
          });
          return;
        }
      }
      this.heldOther.set(key, event);
    }
  }

  private compactTimelineOps(target: TimelineOp[], incoming: readonly TimelineOp[]): void {
    for (const op of incoming) {
      if (op.op === 'reset') {
        target.length = 0;
        target.push(op);
        continue;
      }
      if (op.op === 'patch') {
        const prevIdx = target.findIndex(item => item.op === 'patch' && item.key === op.key);
        if (prevIdx >= 0) {
          const prev = target[prevIdx] as Extract<TimelineOp, { op: 'patch' }>;
          target[prevIdx] = {
            op: 'patch',
            key: op.key,
            fields: { ...prev.fields, ...op.fields },
          };
          continue;
        }
      }
      target.push(op);
    }
  }

  private drainHeldTimeline(): DataEvent[] {
    const out: DataEvent[] = [];
    for (const [roomId, held] of this.heldTimeline) {
      out.push({
        t: 'timeline.delta',
        roomId,
        rev: held.rev,
        ops: held.ops,
        window: held.window,
      });
    }
    this.heldTimeline.clear();
    return out;
  }

  private dispatch(events: readonly DataEvent[], hidden: boolean): void {
    for (const sink of [...this.sinks]) {
      sink.applyEvents(events, { hidden });
    }
  }
}
