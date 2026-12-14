import { Service, inject, signal } from '@angular/core';
import { DATA_PLANE } from '../../data-plane/data-plane';
import type { TimelineView } from '../../data-plane/protocol.model';
import { RoomsStore } from './rooms-store';

@Service()
export class RoomSessions {
  private readonly plane = inject(DATA_PLANE);
  private readonly rooms = inject(RoomsStore);

  private readonly _currentRoomId = signal<string | null>(null);
  private readonly _opening = signal(false);
  private readonly _openError = signal<unknown>(null);

  readonly currentRoomId = this._currentRoomId.asReadonly();
  readonly opening = this._opening.asReadonly();
  readonly openError = this._openError.asReadonly();

  private pendingClose: Promise<void> | undefined;

  async open(roomId: string, view: TimelineView): Promise<void> {
    while (this.pendingClose) {
      await this.pendingClose;
    }

    const previousId = this._currentRoomId();
    if (previousId && previousId !== roomId) {
      await this.close(previousId);
    }

    this._opening.set(true);
    this._openError.set(null);
    this._currentRoomId.set(roomId);
    this.rooms.setOpenRoom(roomId, false);
    this.plane.setForeground?.(roomId);

    try {
      await this.plane.open(roomId, view);
    } catch (error) {
      if (this._currentRoomId() === roomId) {
        this._openError.set(error);
      }
      throw error;
    } finally {
      if (this._currentRoomId() === roomId) {
        this._opening.set(false);
      }
    }
  }

  async close(roomId: string, nextForeground = ''): Promise<void> {
    if (this.pendingClose) {
      await this.pendingClose;
    }
    if (!nextForeground) this.plane.clearParked?.();
    if (nextForeground && this._currentRoomId() === roomId && this.plane.park?.(roomId, nextForeground)) {
      this._currentRoomId.set(null);
      this._opening.set(false);
      this.rooms.setOpenRoom(null, false);
      this.plane.setForeground?.(nextForeground);
      return;
    }
    const closing = (async () => {
      try {
        await this.plane.close(roomId);
      } finally {
        this.plane.leave(roomId);
        if (this._currentRoomId() === roomId) {
          this._currentRoomId.set(null);
          this._opening.set(false);
          this.rooms.setOpenRoom(null, false);
          this.plane.setForeground?.(nextForeground);
        }
      }
    })();
    this.pendingClose = closing;
    try {
      await closing;
    } finally {
      if (this.pendingClose === closing) {
        this.pendingClose = undefined;
      }
    }
  }
}
