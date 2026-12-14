import { messagePreview } from '../../../ui/markdown/message-preview';
import type { MapChapter, RoomMapEntry } from '@domain/browser/room-map';

export * from '@domain/browser/room-map';

export function chapterCopy(chapter: MapChapter) {
  const { entry, conclusion } = chapter;
  const lead = messagePreview(entry.text);
  // Keep the title and excerpt attributable to the source. A file with no caption uses its actual name.
  const code =
    !lead.title &&
    entry.text
      .match(/^\x60\x60\x60[^\n]*\n([^\n]+)/m)?.[1]
      .trim()
      .slice(0, 96);
  const title = lead.title || entry.filename || entry.topic || code || '';
  const result = conclusion && conclusion !== entry ? messagePreview(conclusion.text) : null;
  const report = result && [result.title, result.excerpt].filter(Boolean).join(' ');
  return { title, excerpt: report || lead.excerpt };
}

/** Limit DOM cost regardless of the age of the room. Keep chronological neighbours in view. */
export function contextFor(entries: readonly RoomMapEntry[], key: string | null) {
  const i = key ? entries.findIndex((m) => m.key === key) : -1;
  if (i < 0) return null;
  const start = Math.max(i - 16, 0),
    end = Math.min(entries.length, i + 17);
  return {
    rows: entries.slice(start, end),
    before: entries[start - 1]?.key,
    after: entries[end]?.key,
  };
}
