/** How many restrained monogram tones the rail offers (`--color-rail-mono-0-*` … `--color-rail-mono-5-*`). */
export const ROOM_TONES = 6;

const LETTER = /[\p{L}\p{N}]/u;

/**
 * Two letters that tell rooms apart in the rail: the first letter of the first two words, or the first two letters of a
 * one-word title ("Core Team" → "CT", "Launch" → "LA"). Words without a letter or digit are skipped. An empty title is "#".
 */
export function roomMonogram(title: string): string {
  const words = title
    .trim()
    .split(/\s+/u)
    .map(word => Array.from(word).filter(ch => LETTER.test(ch)))
    .filter(chars => chars.length > 0);
  if (words.length === 0) return '#';
  const letters = words.length >= 2 ? [words[0][0], words[1][0]] : words[0].slice(0, 2);
  return letters.join('').toLocaleUpperCase();
}

/** A stable tone index (0…5) from the room id, so a room keeps its colour on every device. FNV-1a over UTF-16 units. */
export function roomTone(roomId: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < roomId.length; i++) {
    hash ^= roomId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % ROOM_TONES;
}

/** Folds case and accents so "sao" finds "São Paulo". */
function fold(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase();
}

/** Whether a room title matches a typed query: every word of the query appears in the title, in any order. */
export function matchesRoomQuery(title: string, query: string): boolean {
  const words = fold(query).split(/\s+/u).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = fold(title);
  return words.every(word => haystack.includes(word));
}
