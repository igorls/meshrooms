/** A room's own tone, from its id. What is drawn takes the person's choice first: read `RoomTones.tone()` for that. */
export { ROOM_TONES, roomTone } from '@domain/browser/room-tone';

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
