import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import type { ActivityRecord } from '@domain/browser/activity';
import type { PeerPath } from '@domain/browser/peers';
import { DataBridge } from '../../data-plane/data-bridge';
import { DATA_PLANE } from '../../data-plane/data-plane';
import type { DataEvent, PresenceDelta } from '../../data-plane/protocol.model';
import { ROOM_ID } from './room-context';

@Injectable()
export class PresenceStore {
  private readonly plane = inject(DATA_PLANE);
  private readonly bridge = inject(DataBridge);
  private readonly destroyRef = inject(DestroyRef);
  private roomId = inject(ROOM_ID, { optional: true }) ?? '';

  private rev = 0;

  private readonly _activity = signal<Readonly<Record<string, ActivityRecord>>>({});
  private readonly _connected = signal<readonly string[]>([]);
  private readonly _paths = signal<Readonly<Record<string, PeerPath>> | null>(null);

  readonly activity = this._activity.asReadonly();
  readonly connected = this._connected.asReadonly();
  readonly paths = this._paths.asReadonly();
  readonly connectedCount = computed(() => this._connected().length);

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

  applyEvents(events: readonly DataEvent[]): void {
    for (const event of events) {
      if (event.t === 'presence' && (!this.roomId || event.roomId === this.roomId)) {
        this.apply(event.rev, event.value);
      }
    }
  }

  apply(rev: number, value: PresenceDelta): void {
    if (rev <= this.rev) return;
    this.rev = rev;
    this._activity.set(value.activity);
    this._connected.set(value.connected);
  }

  async refreshPaths(): Promise<Readonly<Record<string, PeerPath>> | null> {
    if (!this.roomId || !this.plane.paths) {
      this._paths.set(null);
      return null;
    }
    const result = await this.plane.paths(this.roomId);
    this._paths.set(result);
    return result;
  }
}
