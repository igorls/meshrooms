import { STORAGE_PREFIXES } from './storage-names';

/**
 * Forgetting card choices without loading the store that keeps them (#407).
 *
 * A reader leaving a room, and a device being removed from one, are noticed by code that is part of the first load;
 * CardTrust is not, and must not become so. This file is the little that the first load needs: it edits the room's
 * stored list by its key and tells the store, if it has been loaded, to let go of the same in memory.
 */
type Listener = (roomId: string, deviceIds: readonly string[] | null) => void;
const listeners = new Set<Listener>();

/** CardTrust calls this once. `deviceIds` is null when the whole room is forgotten. */
export function onCardChoicesForgotten(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The reader left the room, or it is gone: everything kept for it goes. */
export function forgetCardRoom(doc: Document, roomId: string): void {
  if (!roomId) return;
  try {
    const storage = doc.defaultView?.localStorage;
    storage?.removeItem(STORAGE_PREFIXES.cardsAlways + roomId);
    storage?.removeItem(STORAGE_PREFIXES.cardsUnasked + roomId);
  } catch {
    // Storage refused: nothing more to do.
  }
  try { doc.defaultView?.sessionStorage.removeItem(STORAGE_PREFIXES.cardsUnasked + roomId); } catch { /* Storage refused. */ }
  for (const listener of listeners) listener(roomId, null);
}

export function choiceFor(deviceId: string, admittedAt: number | undefined): string | undefined {
  if (!deviceId || deviceId.includes(':') || admittedAt === undefined || !Number.isSafeInteger(admittedAt) || admittedAt <= 0) return undefined;
  return deviceId + ':' + String(admittedAt);
}

/** A signed roster ended these admissions. A later grant for the same key belongs to its new admission. */
export function forgetCardAdmissions(doc: Document, roomId: string, admissions: readonly (readonly [string, number])[]): void {
  if (!roomId || admissions.length === 0) return;
  try {
    const storage = doc.defaultView?.localStorage;
    const key = STORAGE_PREFIXES.cardsAlways + roomId;
    const raw = storage?.getItem(key);
    if (raw) {
      const kept: unknown = JSON.parse(raw);
      if (Array.isArray(kept)) {
        const gone = new Set(admissions.map(([id, at]) => choiceFor(id, at)));
        const left = kept.filter(id => typeof id === 'string' && !gone.has(id));
        if (left.length !== kept.length) storage?.setItem(key, JSON.stringify(left));
      }
    }
  } catch {
    // Unreadable or refused: the store reads a damaged record as no choice.
  }
  for (const listener of listeners) listener(roomId, admissions.map(([id]) => id));
}
