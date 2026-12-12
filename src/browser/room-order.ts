/**
 * Personal sidebar room organization: pinned rooms, sort mode (`recent`, `unread`, `alpha`, `custom`),
 * and manual drag-to-reorder sequence. Stored locally per browser/app and optionally mirrored inside the
 * encrypted BentoKit Account vault so pins and custom order follow the person across devices.
 */

export const ROOM_ORDER_KEY = 'meshrooms:room-order';
export const ROOM_SORT_MODES = ['recent', 'unread', 'alpha', 'custom'] as const;
export type RoomSortMode = (typeof ROOM_SORT_MODES)[number];

export interface RoomOrderPrefs {
  readonly sort: RoomSortMode;
  readonly pinned: readonly string[];
  readonly customOrder: readonly string[];
  readonly updatedAt: number;
}

export interface RoomSortMeta {
  readonly lastAt?: number;
  readonly unread?: number;
  readonly attention?: boolean;
}

const MAX_ROOM_IDS = 256;
const MAX_ID_LEN = 64;

export const DEFAULT_ROOM_ORDER: RoomOrderPrefs = {
  sort: 'recent',
  pinned: [],
  customOrder: [],
  updatedAt: 0,
};

type StorageRead = Pick<Storage, 'getItem'>;
type StorageWrite = Pick<Storage, 'setItem' | 'removeItem'>;

const localStore = (): (StorageRead & StorageWrite) | undefined => {
  try { return globalThis.localStorage; } catch { return undefined; }
};

export function isRoomSortMode(value: unknown): value is RoomSortMode {
  return typeof value === 'string' && (ROOM_SORT_MODES as readonly string[]).includes(value);
}

function cleanIdList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !item || item.length > MAX_ID_LEN || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= MAX_ROOM_IDS) break;
  }
  return out;
}

/** Validates any untrusted JSON/vault value into a clean `RoomOrderPrefs`. */
export function sanitizeRoomOrder(value: unknown): RoomOrderPrefs {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return DEFAULT_ROOM_ORDER;
  const raw = value as Record<string, unknown>;
  const sort: RoomSortMode = isRoomSortMode(raw.sort) ? raw.sort : 'recent';
  const pinned = cleanIdList(raw.pinned);
  const customOrder = cleanIdList(raw.customOrder);
  const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt >= 0
    ? Math.floor(raw.updatedAt)
    : 0;
  return { sort, pinned, customOrder, updatedAt };
}

export function isDefaultRoomOrder(prefs: RoomOrderPrefs): boolean {
  return prefs.sort === 'recent' && prefs.pinned.length === 0 && prefs.customOrder.length === 0;
}

export function parseRoomOrder(raw: string | null | undefined): RoomOrderPrefs {
  if (!raw) return DEFAULT_ROOM_ORDER;
  try { return sanitizeRoomOrder(JSON.parse(raw)); } catch { return DEFAULT_ROOM_ORDER; }
}

export function serializeRoomOrder(prefs: RoomOrderPrefs): string {
  return JSON.stringify(sanitizeRoomOrder(prefs));
}

export function readRoomOrder(storage: StorageRead | undefined = localStore()): RoomOrderPrefs {
  try { return parseRoomOrder(storage?.getItem(ROOM_ORDER_KEY)); } catch { return DEFAULT_ROOM_ORDER; }
}

export function saveRoomOrder(prefs: RoomOrderPrefs, storage: StorageWrite | undefined = localStore()): void {
  try {
    const clean = sanitizeRoomOrder(prefs);
    if (isDefaultRoomOrder(clean) && clean.updatedAt === 0) storage?.removeItem(ROOM_ORDER_KEY);
    else storage?.setItem(ROOM_ORDER_KEY, JSON.stringify(clean));
  } catch { /* Storage unavailable. */ }
}

export function withRoomSortMode(prefs: RoomOrderPrefs, sort: RoomSortMode, now = Date.now()): RoomOrderPrefs {
  if (!isRoomSortMode(sort) || prefs.sort === sort) return prefs;
  return { ...prefs, sort, updatedAt: now };
}

export function withToggledPin(prefs: RoomOrderPrefs, roomId: string, now = Date.now()): RoomOrderPrefs {
  if (!roomId || roomId.length > MAX_ID_LEN) return prefs;
  const exists = prefs.pinned.includes(roomId);
  const pinned = exists
    ? prefs.pinned.filter(id => id !== roomId)
    : [roomId, ...prefs.pinned].slice(0, MAX_ROOM_IDS);
  return { ...prefs, pinned, updatedAt: now };
}

function moveItem(list: readonly string[], from: number, to: number): string[] {
  if (from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) return [...list];
  const next = [...list];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next;
}

/**
 * Reorders visible rooms inside either the `pinned` section (preserving the current sort mode)
 * or the `unpinned` section (saving `customOrder` and switching `sort` to `'custom'`).
 */
export function withReorderedRooms(
  prefs: RoomOrderPrefs,
  visibleSectionIds: readonly string[],
  fromIndex: number,
  toIndex: number,
  section: 'pinned' | 'unpinned',
  now = Date.now(),
): RoomOrderPrefs {
  if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= visibleSectionIds.length || toIndex >= visibleSectionIds.length) {
    return prefs;
  }
  const reordered = moveItem(visibleSectionIds, fromIndex, toIndex);
  const visibleSet = new Set(reordered);
  if (section === 'pinned') {
    const rest = prefs.pinned.filter(id => !visibleSet.has(id));
    return { ...prefs, pinned: [...reordered, ...rest].slice(0, MAX_ROOM_IDS), updatedAt: now };
  }
  const rest = prefs.customOrder.filter(id => !visibleSet.has(id));
  return {
    ...prefs,
    sort: 'custom',
    customOrder: [...reordered, ...rest].slice(0, MAX_ROOM_IDS),
    updatedAt: now,
  };
}

/** Merges local and vault room-order preferences: newer timestamp wins; remote wins over untouched local defaults. */
export function mergeRoomOrderPrefs(local: RoomOrderPrefs, remote: RoomOrderPrefs | undefined): RoomOrderPrefs {
  if (!remote) return local;
  const cleanRemote = sanitizeRoomOrder(remote);
  if (isDefaultRoomOrder(local) && local.updatedAt === 0 && !isDefaultRoomOrder(cleanRemote)) {
    return cleanRemote;
  }
  if (cleanRemote.updatedAt > local.updatedAt) {
    return cleanRemote;
  }
  return local;
}

/**
 * Splits `rooms` into ordered `pinned` and `unpinned` lists according to `prefs` and live room activity metadata.
 */
export function sortRoomList<T extends { readonly id: string; readonly title: string }>(
  rooms: readonly T[],
  prefs: RoomOrderPrefs,
  meta: Readonly<Record<string, RoomSortMeta>> = {},
): { readonly pinned: readonly T[]; readonly unpinned: readonly T[] } {
  const pinnedIndex = new Map<string, number>();
  prefs.pinned.forEach((id, i) => pinnedIndex.set(id, i));

  const customIndex = new Map<string, number>();
  prefs.customOrder.forEach((id, i) => customIndex.set(id, i));

  const originalIndex = new Map<string, number>();
  rooms.forEach((room, i) => originalIndex.set(room.id, i));

  const pinned: T[] = [];
  const unpinned: T[] = [];
  for (const room of rooms) {
    if (pinnedIndex.has(room.id)) pinned.push(room);
    else unpinned.push(room);
  }

  pinned.sort((a, b) => (pinnedIndex.get(a.id) ?? 0) - (pinnedIndex.get(b.id) ?? 0));

  const lastAtOf = (id: string) => meta[id]?.lastAt ?? 0;
  const unreadOf = (id: string) => meta[id]?.unread ?? 0;
  const attentionOf = (id: string) => (meta[id]?.attention ? 1 : 0);
  const origOf = (id: string) => originalIndex.get(id) ?? 0;

  unpinned.sort((a, b) => {
    switch (prefs.sort) {
      case 'recent': {
        const diff = lastAtOf(b.id) - lastAtOf(a.id);
        return diff !== 0 ? diff : origOf(a.id) - origOf(b.id);
      }
      case 'unread': {
        const att = attentionOf(b.id) - attentionOf(a.id);
        if (att !== 0) return att;
        const hasUnread = (unreadOf(b.id) > 0 ? 1 : 0) - (unreadOf(a.id) > 0 ? 1 : 0);
        if (hasUnread !== 0) return hasUnread;
        const rec = lastAtOf(b.id) - lastAtOf(a.id);
        return rec !== 0 ? rec : origOf(a.id) - origOf(b.id);
      }
      case 'alpha': {
        const cmp = a.title.localeCompare(b.title, undefined, { sensitivity: 'base' });
        return cmp !== 0 ? cmp : origOf(a.id) - origOf(b.id);
      }
      case 'custom': {
        const ai = customIndex.get(a.id);
        const bi = customIndex.get(b.id);
        if (ai !== undefined && bi !== undefined) return ai - bi;
        if (ai !== undefined) return -1;
        if (bi !== undefined) return 1;
        const rec = lastAtOf(b.id) - lastAtOf(a.id);
        return rec !== 0 ? rec : origOf(a.id) - origOf(b.id);
      }
    }
  });

  return { pinned, unpinned };
}
