import { DestroyRef, Injectable, Signal, WritableSignal, inject, signal } from '@angular/core';
import { DataBridge } from '../../../data-plane/data-bridge';
import { DATA_PLANE } from '../../../data-plane/data-plane';
import type { DataEvent } from '../../../data-plane/protocol.model';

@Injectable()
export class RoomAvatarUrls {
  private readonly plane = inject(DATA_PLANE);
  private readonly bridge = inject(DataBridge);
  private readonly destroyRef = inject(DestroyRef);

  private readonly entries = new Map<string, { url: WritableSignal<string | null>; refs: number }>();

  constructor() {
    this.destroyRef.onDestroy(
      this.bridge.registerSink({
        applyEvents: events => {
          this.applyEvents(events);
        },
      })
    );
  }

  urlSignal(roomId: string, memberId: string, hash: string | null | undefined): Signal<string | null> | null {
    if (!roomId || !memberId || !hash) return null;
    const key = `${roomId}:${memberId}:${hash}`;
    const existing = this.entries.get(key);
    if (existing) {
      return existing.url.asReadonly();
    }
    const res = this.plane.avatars.acquire(roomId, memberId, hash);
    const sig = signal<string | null>(res && res !== 'pending' ? res : null);
    this.entries.set(key, { url: sig, refs: 1 });
    return sig.asReadonly();
  }

  acquire(roomId: string, memberId: string, hash: string | null | undefined): Signal<string | null> | null {
    if (!roomId || !memberId || !hash) return null;
    const key = `${roomId}:${memberId}:${hash}`;
    const existing = this.entries.get(key);
    if (existing) {
      existing.refs++;
      return existing.url.asReadonly();
    }
    const res = this.plane.avatars.acquire(roomId, memberId, hash);
    const sig = signal<string | null>(res && res !== 'pending' ? res : null);
    this.entries.set(key, { url: sig, refs: 1 });
    return sig.asReadonly();
  }

  release(roomId: string, memberId: string, hash: string | null | undefined): void {
    if (!roomId || !memberId || !hash) return;
    const key = `${roomId}:${memberId}:${hash}`;
    const existing = this.entries.get(key);
    if (!existing) return;
    existing.refs = Math.max(0, existing.refs - 1);
    if (existing.refs === 0) {
      this.entries.delete(key);
      this.plane.avatars.release(roomId, memberId, hash);
    }
  }

  private applyEvents(events: readonly DataEvent[]): void {
    for (const event of events) {
      if (event.t !== 'avatars') continue;
      for (const ready of event.ready) {
        const key = `${event.roomId}:${ready.memberId}:${ready.hash}`;
        this.entries.get(key)?.url.set(ready.url);
      }
    }
  }
}
