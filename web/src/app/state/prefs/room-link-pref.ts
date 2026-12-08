import { STORAGE_KEYS } from './storage-names';

/**
 * What this tab keeps of the room links it was opened from, by room (sessionStorage, STORAGE_KEYS.roomLink): the link's
 * secret (`k`, src/browser/join-proof.ts) and host pin (`h`), which the address bar loses at once (boot/entry-context.ts
 * clears them), so that a reload before *Ask to join* still sends the proof the host checks. Per tab, never sent to the
 * room service, and dropped (forgetRoomLink) once the join completes or the request is cancelled. Read back only in the
 * shapes a link carries (entry-context.ts checks them).
 */
export type RoomLink = { readonly k?: string; readonly h?: string };

function tabStorage(): Storage | null {
  try {
    return sessionStorage;
  } catch {
    return null;
  }
}

function readAll(storage: Storage | null): [string, RoomLink][] {
  try {
    const value: unknown = JSON.parse(storage?.getItem(STORAGE_KEYS.roomLink) ?? '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
    return Object.entries(value as Record<string, unknown>).flatMap(([room, link]) => {
      if (!link || typeof link !== 'object') return [];
      const { k, h } = link as Record<string, unknown>;
      return [[room, { ...(typeof k === 'string' ? { k } : {}), ...(typeof h === 'string' ? { h } : {}) }]];
    });
  } catch {
    return [];
  }
}

function saveAll(storage: Storage | null, links: [string, RoomLink][]): void {
  try {
    if (links.length) storage?.setItem(STORAGE_KEYS.roomLink, JSON.stringify(Object.fromEntries(links)));
    else storage?.removeItem(STORAGE_KEYS.roomLink);
  } catch {
    // Kept for this page only: a reload then asks without the link.
  }
}

/** What this tab kept of a room's link, if anything. */
export function readRoomLink(roomId: string, storage: Storage | null = tabStorage()): RoomLink | undefined {
  return readAll(storage).find(([room]) => room === roomId)?.[1];
}

/** Keeps a room's link for this tab, in place of what was kept for it. */
export function keepRoomLink(roomId: string, link: RoomLink, storage: Storage | null = tabStorage()): void {
  saveAll(storage, [...readAll(storage).filter(([room]) => room !== roomId), [roomId, link]]);
}

/** Drops what this tab kept of a room's link: its join completed, or its request was cancelled. */
export function forgetRoomLink(roomId: string, storage: Storage | null = tabStorage()): void {
  const links = readAll(storage);
  if (links.some(([room]) => room === roomId)) saveAll(storage, links.filter(([room]) => room !== roomId));
}
