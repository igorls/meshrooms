import type { RoomOpenTarget } from '../../state/rooms/rooms-store';
import type { IconName } from '../../ui/icon/icons';

/** What kind of thing waits for the person; it picks the row's icon and its accent. */
export type InboxItemKind =
  'mention' | 'reply' | 'needs-input' | 'decision' | 'task' | 'join' | 'for-you';

/** One row of the panel. A row in the open room acts in place; a row for another room is a link into it. */
export interface InboxItem {
  readonly author?: string;
  readonly authorId?: string;
  readonly at?: number;
  readonly messageId?: string;
  readonly subject?: string;
  readonly body?: string;
  readonly choices?: readonly {label: string; n: number}[];
  readonly ballot?: import('@domain/browser/decisions').Decision;
  readonly key: string;
  readonly kind: InboxItemKind;
  readonly icon: IconName;
  readonly title: string;
  readonly detail: string | null;
  /** When it happened, as a clock time; null when the panel does not know. */
  readonly time: string | null;
  /** The open room's rows: what pressing one does. Null for a row that links to its room. */
  readonly run: (() => void) | null;
  /** A row for another room: the seen marks pressing it sets, and what its room shows first. */
  readonly marks: readonly string[];
  readonly target: RoomOpenTarget | null;
}

/** A room's rows under one topic; `topic` is null for rows with none. */
export interface InboxSection {
  readonly topic: string | null;
  readonly items: readonly InboxItem[];
}

export interface InboxRoom {
  readonly id: string;
  readonly title: string;
  readonly tone: number;
  /** The room on the page: its rows are listed one by one and can be cleared. */
  readonly current: boolean;
  readonly count: number;
  /** Another room's seen marks, for Clear; the open room clears through its own store. */
  readonly marks: readonly string[];
  readonly sections: readonly InboxSection[];
}

/**
 * A message's opening words as the bell shows them: plain text. An excerpt is the start of a markdown message, cut
 * short, so its marks (bold, code, headings, links) are taken out, including one the cut left open.
 */
export function plainExcerpt(text: string | null | undefined): string | null {
  if (!text) return null;
  const plain = text
    .replace(/```[a-z0-9]*\n?/gi, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return plain || null;
}
