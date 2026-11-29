import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import type { Task } from '@domain/collab';
import type { TaskBody, TaskChange } from '@domain/browser/board';
import { DataBridge } from '../../data-plane/data-bridge';
import { DATA_PLANE } from '../../data-plane/data-plane';
import type { BoardView, DataEvent } from '../../data-plane/protocol.model';
import { ROOM_ID } from './room-context';

@Injectable()
export class BoardStore {
  private readonly plane = inject(DATA_PLANE);
  private readonly bridge = inject(DataBridge);
  private readonly destroyRef = inject(DestroyRef);
  private roomId = inject(ROOM_ID, { optional: true }) ?? '';

  private rev = 0;

  private readonly _tasks = signal<readonly Task[]>([]);
  private readonly _ops = signal<readonly TaskBody[]>([]);

  readonly tasks = this._tasks.asReadonly();
  readonly ops = this._ops.asReadonly();
  readonly openCount = computed(() => this._tasks().filter(t => t.status !== 'done').length);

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
      if (event.t === 'board' && (!this.roomId || event.roomId === this.roomId)) {
        this.apply(event.rev, event.value);
      }
    }
  }

  apply(rev: number, value: BoardView): void {
    if (rev <= this.rev) return;
    this.rev = rev;
    this._tasks.set(value.tasks);
    this._ops.set(value.ops);
  }

  changeTask(change: TaskChange, current?: Task, removed?: boolean): Promise<void> {
    return this.plane.session(this.roomId, { kind: 'changeTask', change, current, removed });
  }
}
