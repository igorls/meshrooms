import { DOCUMENT } from '@angular/common';
import { DestroyRef, Service, inject, signal } from '@angular/core';
import {
  ROOM_TONES,
  ROOM_TONES_KEY,
  parseChosenTones,
  readChosenTones,
  roomTone,
  saveChosenTones,
  withChosenTone,
  type ChosenTones,
} from '@domain/browser/room-tone';

/**
 * The colour each room is drawn in. A room's own tone comes from its id; a person can choose another, which is kept on
 * this browser and followed by every tab. Reading `tone()` inside a computed or a template follows later choices.
 */
@Service()
export class RoomTones {
  private readonly _chosen = signal<ChosenTones>(readChosenTones());

  /** Every tone there is, in the order the picker offers them. */
  readonly all: readonly number[] = Array.from({ length: ROOM_TONES }, (_, tone) => tone);

  constructor() {
    const win = inject(DOCUMENT).defaultView;
    if (!win) return;
    const heard = (event: StorageEvent): void => {
      // A null key is the whole storage being cleared.
      if (event.key === ROOM_TONES_KEY || event.key === null) this._chosen.set(parseChosenTones(event.newValue));
    };
    win.addEventListener('storage', heard);
    inject(DestroyRef).onDestroy(() => {
      win.removeEventListener('storage', heard);
    });
  }

  /** The tone to draw this room in: the person's choice, else the room's own. */
  tone(roomId: string): number {
    const chosen = this._chosen();
    return Object.hasOwn(chosen, roomId) ? chosen[roomId] : roomTone(roomId);
  }

  /** Whether the person chose this room's colour, so there is a choice to undo. */
  isChosen(roomId: string): boolean {
    return Object.hasOwn(this._chosen(), roomId);
  }

  /** Takes a colour for this room, or with `null` goes back to the room's own. */
  choose(roomId: string, tone: number | null): void {
    if (!roomId) return;
    // Another tab may have chosen since this one last heard: build on what is stored, not on what was read at start.
    const next = withChosenTone(readChosenTones(), roomId, tone);
    this._chosen.set(next);
    saveChosenTones(next);
  }
}
