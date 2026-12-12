import { DOCUMENT } from '@angular/common';
import { DestroyRef, Service, computed, inject, signal } from '@angular/core';
import {
  ROOM_ORDER_KEY,
  mergeRoomOrderPrefs,
  parseRoomOrder,
  readRoomOrder,
  saveRoomOrder,
  withReorderedRooms,
  withRoomSortMode,
  withToggledPin,
  type RoomOrderPrefs,
  type RoomSortMode,
} from '@domain/browser/room-order';

/**
 * Personal sidebar room organization: pinned rooms, sort mode (`recent`, `unread`, `alpha`, `custom`),
 * and manual drag order. Syncs across tabs via `localStorage` and merges with the encrypted BentoKit Account vault.
 */
@Service()
export class RoomOrderStore {
  private readonly _prefs = signal<RoomOrderPrefs>(readRoomOrder());

  readonly prefs = this._prefs.asReadonly();
  readonly sort = computed<RoomSortMode>(() => this._prefs().sort);
  readonly pinnedIds = computed<readonly string[]>(() => this._prefs().pinned);
  readonly pinnedSet = computed<ReadonlySet<string>>(() => new Set(this._prefs().pinned));

  constructor() {
    const win = inject(DOCUMENT).defaultView;
    if (!win) return;
    const heard = (event: StorageEvent): void => {
      if (event.key === ROOM_ORDER_KEY || event.key === null) {
        this._prefs.set(parseRoomOrder(event.newValue));
      }
    };
    const heardLocal = (event: Event): void => {
      const detail = (event as CustomEvent<RoomOrderPrefs | undefined>).detail;
      if (detail) this._prefs.set(detail);
      else this._prefs.set(readRoomOrder());
    };
    win.addEventListener('storage', heard);
    win.addEventListener(ROOM_ORDER_KEY, heardLocal);
    inject(DestroyRef).onDestroy(() => {
      win.removeEventListener('storage', heard);
      win.removeEventListener(ROOM_ORDER_KEY, heardLocal);
    });
  }

  private commit(next: RoomOrderPrefs): void {
    this._prefs.set(next);
    saveRoomOrder(next);
    if (typeof dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      dispatchEvent(new CustomEvent(`${ROOM_ORDER_KEY}:save`, { detail: next }));
    }
  }

  isPinned(roomId: string): boolean {
    return this.pinnedSet().has(roomId);
  }

  setSort(sort: RoomSortMode): void {
    const current = readRoomOrder();
    const next = withRoomSortMode(current, sort);
    if (next === current) return;
    this.commit(next);
  }

  togglePin(roomId: string): void {
    const current = readRoomOrder();
    const next = withToggledPin(current, roomId);
    if (next === current) return;
    this.commit(next);
  }

  reorder(visibleIds: readonly string[], fromIndex: number, toIndex: number, section: 'pinned' | 'unpinned'): void {
    const current = readRoomOrder();
    const next = withReorderedRooms(current, visibleIds, fromIndex, toIndex, section);
    if (next === current) return;
    this.commit(next);
  }

  /** Merges preferences restored from an unlocked BentoKit Account vault (newer timestamp wins). */
  applyFromVault(remote: RoomOrderPrefs | undefined): RoomOrderPrefs {
    const current = readRoomOrder();
    const merged = mergeRoomOrderPrefs(current, remote);
    if (merged !== current) {
      this.commit(merged);
    }
    return merged;
  }
}
