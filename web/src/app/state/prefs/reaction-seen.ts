import { DOCUMENT } from '@angular/common';
import { Service, inject } from '@angular/core';
import { REACTION_EMOJI, type ReactionEmoji } from '@domain/browser/reactions';
import { STORAGE_PREFIXES } from './storage-names';

/**
 * Which reactions this device has already shown landing, per room, so each one plays once: when its message is
 * first on screen, however long after it arrived.
 *
 * A room's record starts when the room is first shown here, and every reaction on a message from before that counts
 * as seen, so history never plays. Reactions on later messages are unseen until marked. The record is bounded: past
 * `MAX_SEEN` it forgets the oldest messages and moves `since` up to them, which counts their reactions as seen.
 */
interface SeenRecord {
  /** Reactions on messages sent up to this time count as seen. */
  since: number;
  /** Seen reactions on later messages, each with its message's time. */
  seen: [key: string, at: number][];
}

const MAX_SEEN = 400;
const DROP = 100;

@Service()
export class ReactionSeen {
  private readonly storage = storageOf(inject(DOCUMENT));
  private readonly rooms = new Map<string, { record: SeenRecord; keys: Set<string> }>();

  /** Whether `memberId`'s reaction has yet to be shown landing. `messageAt` is when its message was sent. */
  isUnseen(roomId: string, messageId: string, messageAt: number, emoji: ReactionEmoji, memberId: string): boolean {
    if (!roomId) return false;
    const room = this.room(roomId);
    return messageAt > room.record.since && !room.keys.has(keyOf(messageId, emoji, memberId));
  }

  mark(roomId: string, messageId: string, messageAt: number, emoji: ReactionEmoji, memberIds: readonly string[]): void {
    if (!roomId || memberIds.length === 0) return;
    const room = this.room(roomId);
    if (messageAt <= room.record.since) return;
    let changed = false;
    for (const memberId of memberIds) {
      const key = keyOf(messageId, emoji, memberId);
      if (room.keys.has(key)) continue;
      room.keys.add(key);
      room.record.seen.push([key, messageAt]);
      changed = true;
    }
    if (!changed) return;
    if (room.record.seen.length > MAX_SEEN) {
      const byAge = [...room.record.seen].sort((a, b) => a[1] - b[1]);
      room.record.since = byAge[DROP - 1][1];
      room.record.seen = room.record.seen.filter(([, at]) => at > room.record.since);
      room.keys = new Set(room.record.seen.map(([key]) => key));
    }
    this.save(roomId, room.record);
  }

  private room(roomId: string) {
    let room = this.rooms.get(roomId);
    if (!room) {
      const stored = this.load(roomId);
      const record = stored ?? { since: Date.now(), seen: [] };
      room = { record, keys: new Set(record.seen.map(([key]) => key)) };
      this.rooms.set(roomId, room);
      if (!stored) this.save(roomId, record);
    }
    return room;
  }

  private load(roomId: string): SeenRecord | undefined {
    try {
      const raw = this.storage?.getItem(STORAGE_PREFIXES.reactionsSeen + roomId);
      const value: unknown = raw ? JSON.parse(raw) : undefined;
      if (!value || typeof value !== 'object') return undefined;
      const { since, seen } = value as Partial<SeenRecord>;
      if (typeof since !== 'number' || !Array.isArray(seen)) return undefined;
      return {
        since,
        seen: seen.filter(
          (entry): entry is [string, number] =>
            Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'number'
        ),
      };
    } catch {
      return undefined;
    }
  }

  private save(roomId: string, record: SeenRecord): void {
    try {
      this.storage?.setItem(STORAGE_PREFIXES.reactionsSeen + roomId, JSON.stringify(record));
    } catch {
      // Storage is full or refused: the record lives for this page only.
    }
  }
}

function storageOf(doc: Document): Storage | undefined {
  try {
    return doc.defaultView?.localStorage;
  } catch {
    return undefined;
  }
}

/** Ids are random, so their first 18 characters tell reactions apart within a room. */
function keyOf(messageId: string, emoji: ReactionEmoji, memberId: string): string {
  return `${messageId.slice(0, 18)}${String(REACTION_EMOJI.indexOf(emoji))}${memberId.slice(0, 18)}`;
}
