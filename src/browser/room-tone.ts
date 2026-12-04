/**
 * A room's tone: which of the six cap colours stands for it in the room list and wherever else the room is drawn.
 *
 * Every room has one without anything being stored: it comes from the room's id, so the same room starts with the same
 * colour on every device. A person can choose another for themselves; only those choices are kept, on this browser,
 * and nobody else sees them.
 */

/** How many tones there are (`--color-rail-cap-0` to `-5`, and the monogram pair of each). */
export const ROOM_TONES = 6;

/** Chosen tones, kept in `localStorage` as `{ [roomId]: tone }`. An approved additive preference: never written on boot. */
export const ROOM_TONES_KEY = 'meshrooms:room-tones';

/** At most this many choices are kept; the oldest go first. */
const MAX_CHOICES = 300;

type StorageRead = Pick<Storage, 'getItem'>;
type StorageWrite = Pick<Storage, 'setItem' | 'removeItem'>;

const localStore = (): (StorageRead & StorageWrite) | undefined => {
  try { return globalThis.localStorage; } catch { return undefined; }
};

export function isRoomTone(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < ROOM_TONES;
}

/** The tone a room has when nobody chose one: stable for the room's id. FNV-1a over UTF-16 units. */
export function roomTone(roomId: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < roomId.length; i++) {
    hash ^= roomId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % ROOM_TONES;
}

export type ChosenTones = Readonly<Record<string, number>>;

/** Reads what was stored, keeping only entries that are a tone. Anything else reads as no choices. */
export function parseChosenTones(raw: string | null | undefined): ChosenTones {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [roomId, tone] of Object.entries(parsed)) {
      if (roomId && isRoomTone(tone)) out[roomId] = tone;
    }
    return out;
  } catch { return {}; }
}

export function serializeChosenTones(chosen: ChosenTones): string {
  return JSON.stringify(Object.fromEntries(Object.entries(chosen).slice(-MAX_CHOICES)));
}

/**
 * The choices after this room takes `tone`, the newest last. Choosing the room's own tone, or `null`, forgets the
 * choice: the room goes back to the colour its id gives it.
 */
export function withChosenTone(chosen: ChosenTones, roomId: string, tone: number | null): ChosenTones {
  const { [roomId]: _previous, ...rest } = chosen;
  if (tone === null || !isRoomTone(tone) || tone === roomTone(roomId)) return rest;
  return { ...rest, [roomId]: tone };
}

export function readChosenTones(storage: StorageRead | undefined = localStore()): ChosenTones {
  try { return parseChosenTones(storage?.getItem(ROOM_TONES_KEY)); } catch { return {}; }
}

export function saveChosenTones(chosen: ChosenTones, storage: StorageWrite | undefined = localStore()): void {
  try {
    if (Object.keys(chosen).length === 0) storage?.removeItem(ROOM_TONES_KEY);
    else storage?.setItem(ROOM_TONES_KEY, serializeChosenTones(chosen));
  } catch { /* Not remembered. */ }
}
