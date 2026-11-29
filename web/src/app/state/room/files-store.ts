import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import type { FileView } from '@domain/browser/peers';
import { DataBridge } from '../../data-plane/data-bridge';
import { DATA_PLANE } from '../../data-plane/data-plane';
import type { DataEvent, FilesDelta } from '../../data-plane/protocol.model';
import { ROOM_ID } from './room-context';

@Injectable()
export class FilesStore {
  private readonly plane = inject(DATA_PLANE);
  private readonly bridge = inject(DataBridge);
  private readonly destroyRef = inject(DestroyRef);
  private roomId = inject(ROOM_ID, { optional: true }) ?? '';

  private rev = 0;

  private readonly _files = signal<Readonly<Record<string, FileView>>>({});
  private readonly _evicted = signal<ReadonlySet<string>>(new Set());

  readonly files = this._files.asReadonly();
  readonly evicted = this._evicted.asReadonly();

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
      if (event.t === 'files' && (!this.roomId || event.roomId === this.roomId)) {
        this.apply(event.rev, event.value);
      }
    }
  }

  apply(rev: number, value: FilesDelta): void {
    if (rev <= this.rev) return;
    this.rev = rev;
    this._files.set(value.files);
    this._evicted.set(new Set(value.evicted));
  }

  requestFile(sha: string): Promise<void> {
    return this.plane.session(this.roomId, { kind: 'requestFile', sha });
  }

  isEvicted(sha: string): boolean {
    return this._evicted().has(sha);
  }
}
