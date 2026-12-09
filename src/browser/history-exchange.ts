/**
 * History page selection, wire chunking, and arrival-order merge (`docs/flows/history-replication.md`).
 *
 * Loaded with `state-boundary.ts` and `op-choice.ts` when peer history exchange runs so initial room load only carries
 * lightweight history summary and integrity analysis (`history-sync.ts`).
 */
import {
  analyzeHistory, entryDigest, HISTORY_CHUNK_CHARS, inSeqRanges, MAX_HISTORY_PER_RESPONSE, MAX_MESSAGE_SEQ, messageKey,
  servePolicy, type HistoryAnalysis, type HistoryCursor, type HistoryEntryPacket, type HistoryHavePacket,
  type HistoryMessageBody, type HistoryPacket, type HistoryStoredMessage, type ServeOptions,
} from './history-sync';
import type { RoomStatus } from './protocol';
import type { SignedRoster } from './relay-crypto';
import { isRetracted } from './retractions';

const MAX_TIME = 8_640_000_000_000_000;
const bodyDigest = (b: HistoryMessageBody): string => entryDigest(b.deviceId, JSON.stringify(b));

function serveCursorOf(m: Pick<HistoryStoredMessage, 'packet' | 'receivedAt'>): HistoryCursor {
  const b = m.packet.body;
  const r = typeof m.receivedAt === 'number' && Number.isSafeInteger(m.receivedAt) && m.receivedAt >= 0 && m.receivedAt <= MAX_TIME ? m.receivedAt : 0;
  const s = typeof b.seq === 'number' && Number.isSafeInteger(b.seq) && b.seq >= 1 && b.seq <= MAX_MESSAGE_SEQ ? b.seq : 0;
  return { r, d: b.deviceId, s, i: b.id };
}

/**
 * Strict total order for serving history pages, newest-received first:
 * `(receivedAt desc, deviceId desc, seq desc, id desc)`.
 * Never depends on author-chosen `at`, so a malicious member signing far-future `at` values can never
 * jump to the front of every batch or stall pagination for other members.
 */
function compareServeCursor(a: HistoryCursor, b: HistoryCursor): number {
  if (a.r !== b.r) return b.r - a.r;
  if (a.d !== b.d) return b.d < a.d ? -1 : 1;
  if (a.s !== b.s) return b.s - a.s;
  if (a.i !== b.i) return b.i < a.i ? -1 : 1;
  return 0;
}

/**
 * Selects the next authorized page of messages that `requesterDeviceId` is missing according to `have`,
 * using the serving peer's deterministic `(receivedAt, deviceId, seq, id)` order and optional `have.cursor`
 * so progress is guaranteed even past sparse-range, conflict-digest, or legacy-digest summary caps.
 */
export function selectHistoryEntries(
  messages: readonly HistoryStoredMessage[],
  have: HistoryHavePacket,
  requesterDeviceId: string,
  status: Pick<RoomStatus, 'devices' | 'members'> | undefined,
  selfMemberId?: string,
  limit = MAX_HISTORY_PER_RESPONSE,
  verifiedRoster?: SignedRoster,
  /** `analyzeHistory(messages)` when the caller already holds it for this exact array (it is O(N log N)). */
  analysis: HistoryAnalysis = analyzeHistory(messages),
  options: ServeOptions = {},
): { entries: HistoryEntryPacket[]; more: boolean; nextCursor?: HistoryCursor } {
  const mayServe = servePolicy(requesterDeviceId, status, selfMemberId, verifiedRoster, options);
  const conflictHave = new Set(have.conflictIds ?? []);
  const legacyHave = new Set(have.legacyIds ?? []);
  const candidates: { packets: HistoryEntryPacket[]; cursor: HistoryCursor }[] = [];

  for (const m of messages) {
    if (!mayServe(m)) continue;
    const b = m.packet.body;
    const cursor = serveCursorOf(m);
    if (have.cursor && compareServeCursor(cursor, have.cursor) <= 0) continue;
    if (m.conflict) {
      const packets: HistoryEntryPacket[] = [];
      if (!conflictHave.has(bodyDigest(b))) packets.push(m.packet);
      const conflictEntry = { packet: m.conflict, receivedAt: m.receivedAt, replicated: m.replicated };
      if (mayServe(conflictEntry) && !conflictHave.has(bodyDigest(m.conflict.body))) packets.push(m.conflict);
      if (packets.length) candidates.push({ packets, cursor });
      continue;
    }
    const theirBody = have.bodyHashes?.[entryDigest(b.deviceId, b.id)];
    if (theirBody !== undefined && theirBody !== bodyDigest(b)) {
      candidates.push({ packets: [m.packet], cursor });
      continue;
    }
    if (have.windowFullAt !== undefined && b.at < have.windowFullAt) continue;
    if (typeof b.seq === 'number' && Number.isSafeInteger(b.seq) && b.seq >= 1) {
      const isConflict = analysis.equivocatingMessageKeys.has(messageKey(b.deviceId, b.id));
      if (isConflict) {
        if (conflictHave.has(entryDigest(b.deviceId, b.id))) continue;
        candidates.push({ packets: [m.packet], cursor });
        continue;
      }
      const theirContiguous = have.vector[b.deviceId] ?? 0;
      if (b.seq <= theirContiguous) continue;
      if (inSeqRanges(have.haveSeqs?.[b.deviceId], b.seq)) continue;
      candidates.push({ packets: [m.packet], cursor });
    } else {
      if (legacyHave.has(entryDigest(b.deviceId, b.id))) continue;
      candidates.push({ packets: [m.packet], cursor });
    }
  }

  candidates.sort((a, b) => compareServeCursor(a.cursor, b.cursor));

  const entries: HistoryEntryPacket[] = [];
  let lastIncluded: HistoryCursor | undefined;
  let idx = 0;
  for (; idx < candidates.length; idx++) {
    const c = candidates[idx];
    if (entries.length > 0 && entries.length + c.packets.length > limit) break;
    entries.push(...c.packets);
    lastIncluded = c.cursor;
    if (entries.length >= limit) { idx++; break; }
  }
  const more = idx < candidates.length;
  const nextCursor = more ? lastIncluded : undefined;
  return { entries, more, ...(nextCursor ? { nextCursor } : {}) };
}

/** Splits history entries into wire chunks under `HISTORY_CHUNK_CHARS`, tagging the final chunk with `more`+`nextCursor` or `done: true`. */
export function historyChunks(
  roomId: string,
  entries: readonly HistoryEntryPacket[],
  more = false,
  nextCursor?: HistoryCursor,
): HistoryPacket[] {
  const chunks: HistoryPacket[] = [];
  let current: HistoryEntryPacket[] = [];
  let size = 0;
  for (const entry of entries) {
    const length = JSON.stringify(entry).length + 1;
    if (current.length && size + length > HISTORY_CHUNK_CHARS) {
      chunks.push({ kind: 'history', roomId, entries: current });
      current = [];
      size = 0;
    }
    current.push(entry);
    size += length;
  }
  if (current.length) {
    chunks.push({
      kind: 'history',
      roomId,
      entries: current,
      ...(more ? { more: true, ...(nextCursor ? { nextCursor } : {}) } : { done: true as const }),
    });
  }
  return chunks;
}

function compareHistoryOrder(a: Pick<HistoryStoredMessage, 'packet'>, b: Pick<HistoryStoredMessage, 'packet'>): number {
  const dt = a.packet.body.at - b.packet.body.at;
  if (dt !== 0) return dt;
  if (a.packet.body.deviceId === b.packet.body.deviceId) {
    const ds = (a.packet.body.seq ?? 0) - (b.packet.body.seq ?? 0);
    if (ds !== 0) return ds;
  }
  if (a.packet.body.id !== b.packet.body.id) return a.packet.body.id < b.packet.body.id ? -1 : 1;
  return a.packet.body.deviceId < b.packet.body.deviceId ? -1 : a.packet.body.deviceId > b.packet.body.deviceId ? 1 : 0;
}

/**
 * Merges newly accepted replicated history messages into `existing` WITHOUT reordering any two elements of `existing`.
 *
 * - Deduplicates by composite `(deviceId, id)` so an attacker cannot squat on another member's message ID.
 * - Preserves live arrival order (protecting positional agent cursors in `evaluateWake` and `windowMessages` eviction),
 *   inserting each sorted incoming entry right after the last existing entry that precedes it chronologically.
 * - Never inserts a cross-device ID collision copy ahead of an already-held message with the same bare `id`,
 *   preventing backdated colliding copies from rewinding cursors or hijacking bare-ID references.
 */
export function mergeHistoryMessages<T extends Pick<HistoryStoredMessage, 'packet' | 'retracted' | 'conflict'>>(
  existing: readonly T[],
  incoming: readonly T[],
): { messages: T[]; added: T[]; conflicted: boolean } {
  const heldByKey = new Map<string, T>();
  const lastExistingIndexById = new Map<string, number>();
  for (let i = 0; i < existing.length; i++) {
    const m = existing[i];
    heldByKey.set(messageKey(m.packet.body.deviceId, m.packet.body.id), m);
    lastExistingIndexById.set(m.packet.body.id, i);
  }
  const added: T[] = [];
  const conflicts = new Map<string, HistoryEntryPacket>();
  for (const m of incoming) {
    const k = messageKey(m.packet.body.deviceId, m.packet.body.id);
    const prev = heldByKey.get(k);
    if (prev) {
      if (!isRetracted(prev) && !isRetracted(m) && !prev.conflict && !conflicts.has(k)
        && JSON.stringify(prev.packet.body) !== JSON.stringify(m.packet.body)) {
        conflicts.set(k, m.packet);
      }
      continue;
    }
    heldByKey.set(k, m);
    added.push(m);
  }
  const withConflict = (m: T): T => {
    const c = conflicts.get(messageKey(m.packet.body.deviceId, m.packet.body.id));
    return c ? { ...m, conflict: c } : m;
  };
  if (!added.length) {
    return conflicts.size
      ? { messages: existing.map(withConflict), added: [], conflicted: true }
      : { messages: [...existing], added: [], conflicted: false };
  }
  added.sort(compareHistoryOrder);

  const buckets: T[][] = Array.from({ length: existing.length + 1 }, () => []);
  for (const item of added) {
    const minSlot = lastExistingIndexById.has(item.packet.body.id) ? lastExistingIndexById.get(item.packet.body.id)! + 1 : 0;
    let slot = minSlot;
    for (let i = existing.length - 1; i >= minSlot; i--) {
      if (compareHistoryOrder(existing[i], item) <= 0) {
        slot = i + 1;
        break;
      }
    }
    buckets[slot].push(withConflict(item));
  }
  const merged: T[] = [...buckets[0]];
  for (let i = 0; i < existing.length; i++) {
    merged.push(withConflict(existing[i]), ...buckets[i + 1]);
  }
  return { messages: merged, added: added.map(withConflict), conflicted: conflicts.size > 0 };
}
