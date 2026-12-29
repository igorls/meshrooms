/**
 * Peer-to-peer message history replication (`docs/flows/history-replication.md`).
 *
 * Pure protocol logic shared by browsers (`peers.ts`), agent bridges (`server/browser-agent.ts`),
 * and future WormDB-backed native nodes:
 * - Each new message carries a signed `visibility` (`'members' | 'room'`), a per-author-device `seq`,
 *   and (for `'members'` messages) a signed `audienceUntil`: the newest member join time of the author's verified roster
 *   (host-signed admission times, `audienceRoster` naming the roster), or in a room with no roster the newest
 *   `member.joinedAt` the room service reports.
 * - Peers exchange `history-have` version vectors + coalesced sparse sequence ranges on connect and serve
 *   only entries the requester is authorized to see, newest first in bounded chunks.
 * - Equivocation (two distinct message IDs for one `(deviceId, seq)`) and cross-device ID collisions are
 *   preserved and surfaced as evidence rather than hidden; missing sequence numbers are exposed as O(N) ranges.
 */
import type { AttachmentRef } from './files';
import type { MessageCard } from './card';
import type { DirectOffer } from './direct';
import { MAX_STORED_MESSAGES } from './history';
import type { MessageVisibility, RoomStatus } from './protocol';
import type { SignedRoster } from './relay-crypto';
import type { RosterServeRule } from './history-roster';
import { isRetracted, type RetractBody } from './retractions';

/** Data channel messages over 20,000 chars are dropped; keep history packets comfortably below both that and the 32 KB relay cap. */
export const HISTORY_CHUNK_CHARS = 15_000;
/** Maximum history entries returned for a single `history-have` request (newest first). */
export const MAX_HISTORY_PER_RESPONSE = 64;
/** Maximum convergence rounds per peer per connection (> MAX_STORED_MESSAGES / MAX_HISTORY_PER_RESPONSE, leaving headroom for retries). */
export const MAX_HISTORY_ROUNDS = 120;
/** Maximum accepted per-device sequence number so huge forged values (e.g. 1e9) are rejected at the boundary. */
export const MAX_MESSAGE_SEQ = 10_000_000;
/** Maximum forward sequence jump allowed above the highest seq already held for a device. */
export const MAX_SEQ_JUMP = 50_000;
/** Maximum author-device entries accepted in a peer's `history-have` vector. */
export const MAX_VECTOR_ENTRIES = 256;
/** Maximum coalesced `[start, end]` sparse sequence ranges listed per author device in `history-have`. */
export const MAX_SPARSE_RANGES_PER_DEVICE = 64;
/** Maximum 16-hex conflict evidence digests advertised in `history-have`. */
export const MAX_CONFLICT_IDS = 128;
/** Maximum 16-hex legacy (seq-less) message digests advertised in `history-have`. */
export const MAX_LEGACY_IDS = 512;
/** Per-peer token bucket on `serveHistory` (`history-have` requests), ignoring the request digest; throttled requests receive a bounded `retryAfterMs` hint. */
export const HISTORY_SERVE_PER_MINUTE = 60;
export const HISTORY_SERVE_BURST = 24;
/**
 * Per-peer entry-counted token bucket on incoming `history` packets before signature verification.
 * Counting entries (rather than 15 KB wire chunks) ensures a 64-entry round of long 3–4 KB agent messages
 * costs the same 64 tokens as a single-chunk round, while still strictly bounding signature-verification CPU.
 */
export const HISTORY_ACCEPT_ENTRIES_PER_MINUTE = 3840;
export const HISTORY_ACCEPT_ENTRIES_BURST = 2048;
export const HISTORY_ACCEPT_PER_MINUTE = HISTORY_ACCEPT_ENTRIES_PER_MINUTE;
export const HISTORY_ACCEPT_BURST = HISTORY_ACCEPT_ENTRIES_BURST;
/** How long before an unanswered relay `history-have` may be retried for the same peer in a session. */
export const RELAY_HISTORY_RETRY_MS = 60_000;
/** Requester-side timeout before retrying an unanswered in-flight history round (covers silent rate-limit drops, lost packets, and full send queues). */
export const HISTORY_ROUND_TIMEOUT_MS = 5_000;
/** Maximum consecutive silent round timeouts per peer before pausing until reconnect. */
export const MAX_HISTORY_ROUND_TIMEOUTS = 6;

const MAX_TIME = 8_640_000_000_000_000;
const MAX_RETRY_AFTER_MS = 600_000;

/** Inclusive sequence range `[start, end]` with `1 <= start <= end <= MAX_MESSAGE_SEQ`. */
export type SeqRange = [number, number];

/**
 * Stateless server-side pagination cursor ordered strictly by the serving peer's own receipt clock
 * plus immutable identity (`receivedAt`, `deviceId`, `seq`, `id`), never by author-chosen `at`.
 */
export type HistoryCursor = {
  /** Serving peer's `receivedAt ?? 0`. */
  r: number;
  /** Author `deviceId`. */
  d: string;
  /** Author `seq ?? 0`. */
  s: number;
  /** Message `id`. */
  i: string;
};

export type HistoryMessageBody = {
  kind: 'message';
  roomId: string;
  id: string;
  deviceId: string;
  memberId: string;
  text: string;
  at: number;
  replyTo?: string;
  attachments?: AttachmentRef[];
  /** Direct files offered (docs/flows/direct-files.md). */
  offers?: DirectOffer[];
  /** An agent card (card.ts): served on exactly as signed, and read only through `messageCard`. */
  card?: MessageCard;
  visibility?: MessageVisibility;
  seq?: number;
  /**
   * For `'members'` messages: the newest join time known to the author at send time. With `audienceRoster`, the newest
   * join time that verified roster records (a value of the roster's admission sequence, see rosterAudienceUntil); without it (rooms with no
   * roster, and messages signed before rosters carried admission times), the newest `member.joinedAt` the room service
   * reported (its clock).
   */
  audienceUntil?: number;
  /**
   * The version of the verified roster `audienceUntil` was taken from. Its presence says `audienceUntil` is a value of
   * the roster's admission sequence, compared only with roster join times; in a room with a roster, a members-only message without it is served to another member only
   * if the roster shows that member admitted by the time the message was written (mayServeMessage).
   */
  audienceRoster?: number;
  threadId?: string;
  surface?: string;
  topicTag?: string;
};

export type HistoryEntryPacket = {
  body: HistoryMessageBody;
  signature: string;
};

/**
 * Stored message shape shared across browser IndexedDB and agent JSON stores.
 * `receivedAt` and `replicated` sit outside `packet` (never signed): `receivedAt` records this peer's
 * own receipt clock when the message arrived live; `replicated` marks an entry learned through history
 * replication so `'members'` entries are never re-served across members using a later clock.
 */
export type HistoryStoredMessage = {
  packet: HistoryEntryPacket;
  targets: string[];
  receipts: string[];
  retracted?: true;
  receivedAt?: number;
  replicated?: true;
  /** Verified second signed packet under the same `(deviceId, id)` with a distinct body (ID equivocation evidence). */
  conflict?: HistoryEntryPacket;
};

export type HistoryHavePacket = {
  kind: 'history-have';
  roomId: string;
  /** Highest contiguous `seq` held per author device (stops before any gap or equivocation). */
  vector: Record<string, number>;
  /** Coalesced `[start, end]` sequence ranges strictly above `vector[dev]` (excluding equivocating seqs). */
  haveSeqs?: Record<string, SeqRange[]>;
  /** 16-hex digests of already-held equivocating messages so peers forward unknown conflicting evidence without infinite resends. */
  conflictIds?: string[];
  /** 16-hex `(deviceId, id)` -> 16-hex `(deviceId, signedBody)` digests rotated across retained live messages so split peers detect same-ID body equivocation. */
  bodyHashes?: Record<string, string>;
  /** True when the requester still has older retained `bodyHashes` slices to rotate through in this sync pass. */
  moreHashes?: true;
  /** 16-hex `(deviceId, id)` digests of held legacy (seq-less) messages, used only between devices qualifying for `'members'`. */
  legacyIds?: string[];
  /** Server-side pagination cursor echoed from the previous round's `nextCursor` so progress never depends on summary caps or author clocks. */
  cursor?: HistoryCursor;
  /** Optimization hint set only when the requester's 5,000-message window is full (no half-cap skew): entries with `at < windowFullAt` would be immediately evicted. */
  windowFullAt?: number;
};

export type HistoryPacket = {
  kind: 'history';
  roomId: string;
  entries: HistoryEntryPacket[];
  /** True on the final chunk of a round when the serving peer still has more allowed entries after this batch. */
  more?: boolean;
  /** Pagination cursor of the last entry in this round (sent alongside `more: true`). */
  nextCursor?: HistoryCursor;
  /** True on the final chunk of the final round when no further entries remain. */
  done?: true;
  /** Sent with empty `entries` when the serving peer's rate limiter is full, telling the requester when to retry instead of stalling silently. */
  retryAfterMs?: number;
};

export type HistoryAnalysis = {
  vector: Record<string, number>;
  haveSeqs: Record<string, SeqRange[]>;
  /** Author devices for which two distinct message IDs share one `(deviceId, seq)`. */
  equivocatingDevices: Set<string>;
  /** Specific `(deviceId, id)` keys participating in a `(deviceId, seq)` collision. */
  equivocatingMessageKeys: Set<string>;
  /** Message IDs participating in a `(deviceId, seq)` collision. */
  equivocatingMessageIds: Set<string>;
  /** Message IDs signed by more than one distinct device (ID squatting / collision evidence). */
  collidingMessageIds: Set<string>;
  /** Lowest conflicting `seq` per equivocating device. */
  firstConflictSeq: Map<string, number>;
  /** All missing sequence ranges (`[start, end]`) per author device starting from seq 1 (protocol/sync view). */
  gapsByDevice: Map<string, SeqRange[]>;
  /** Interior missing sequence ranges strictly between the lowest and highest held seq per device (excludes leading late-joiner/evicted prefixes). */
  interiorGapsByDevice: Map<string, SeqRange[]>;
  /** Interior missing sequence ranges not accounted for by known retractions (UI warning view). */
  unexplainedGapsByDevice: Map<string, SeqRange[]>;
  hasGaps: boolean;
  hasVisibleGaps: boolean;
};

const DEVICE_HEX = /^[a-f0-9]{64}$/;
const UUID_HEX = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const DIGEST_HEX = /^[a-f0-9]{16}$/;
const MASK64 = 0xffffffffffffffffn;
// FNV-1a 64's offset basis (0xcbf29ce484222325) as 32-bit halves; its prime is 0x100000001b3.
const FNV_OFFSET_HI = 0xcbf29ce4, FNV_OFFSET_LO = 0x84222325;

/** Composite storage & deduplication key `(deviceId, id)` so one member can never squat on another member's message ID. */
export const messageKey = (deviceId: string, id: string): string => `${deviceId}:${id}`;

/**
 * Deterministic 64-bit (16-hex) digest keyed by BOTH `deviceId` and `id` (FNV-1a 64-bit + SplitMix64 finalizer).
 * Because `deviceId` is bound to the signer's public key, an attacker cannot choose a message `id` to shadow another
 * device's legacy message or conflict evidence.
 */
export function entryDigest(deviceId: string, id: string): string {
  const input = `${deviceId}\0${id}`;
  // FNV-1a over 32-bit halves (`hi`, `lo`): a BigInt step per character made this the busiest code in a runner, since
  // every history exchange digests every held message. The prime is 2^40 + 0x1b3: h * prime = h * 0x1b3 + (lo << 40),
  // and each partial product stays below 2^53, so it is exact (tested against the BigInt form it replaced).
  let hi = FNV_OFFSET_HI, lo = FNV_OFFSET_LO;
  for (let i = 0; i < input.length; i++) {
    lo ^= input.charCodeAt(i);
    const low = (lo >>> 0) * 0x1b3;
    hi = (hi * 0x1b3 + Math.floor(low / 0x1_0000_0000) + ((lo << 8) >>> 0)) >>> 0;
    lo = low >>> 0;
  }
  let h = (BigInt(hi) << 32n) | BigInt(lo >>> 0);
  h = ((h ^ (h >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK64;
  h = ((h ^ (h >> 27n)) * 0x94d049bb133111ebn) & MASK64;
  h = (h ^ (h >> 31n)) & MASK64;
  return h.toString(16).padStart(16, '0');
}

export const validMessageVisibility = (value: unknown): value is MessageVisibility | undefined =>
  value === undefined || value === 'members' || value === 'room';

export const validMessageSeq = (value: unknown): value is number | undefined =>
  value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= MAX_MESSAGE_SEQ);

export const validAudienceUntil = (value: unknown): value is number | undefined =>
  value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_TIME);

/** `audienceRoster`: absent, or a roster version, and then only beside the `audienceUntil` it names the clock of. */
export const validAudienceRoster = (value: unknown, audienceUntil: unknown): value is number | undefined =>
  value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && audienceUntil !== undefined);

/** Whether a message body's history fields (visibility, seq, audience) are well formed. */
export const validHistoryFields = (b: { visibility?: unknown; seq?: unknown; audienceUntil?: unknown; audienceRoster?: unknown }): boolean =>
  validMessageVisibility(b.visibility) && validMessageSeq(b.seq) && validAudienceUntil(b.audienceUntil) && validAudienceRoster(b.audienceRoster, b.audienceUntil);

/** Rejects forged `seq` jumps far above the highest seq already held for that device. */
export function withinSeqJump(seq: number | undefined, maxHeld: number): boolean {
  if (seq === undefined) return true;
  if (!validMessageSeq(seq)) return false;
  return maxHeld <= 0 || seq <= maxHeld + MAX_SEQ_JUMP;
}

/** Highest held `seq` per author device across `messages`. */
export function maxSeqByDevice(messages: readonly Pick<HistoryStoredMessage, 'packet'>[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const m of messages) {
    const b = m.packet.body;
    if (typeof b.seq === 'number' && Number.isSafeInteger(b.seq) && b.seq >= 1) {
      const prev = out.get(b.deviceId) ?? 0;
      if (b.seq > prev) out.set(b.deviceId, b.seq);
    }
  }
  return out;
}

/** Highest held `seq` for a single author device across `messages` (0 when none held). */
export function maxSeqForDevice(messages: readonly Pick<HistoryStoredMessage, 'packet'>[], deviceId: string): number {
  let max = 0;
  for (const m of messages) {
    const b = m.packet.body;
    if (b.deviceId === deviceId && typeof b.seq === 'number' && Number.isSafeInteger(b.seq) && b.seq > max) max = b.seq;
  }
  return max;
}

/** Per-peer exact-millisecond token bucket (used for `serveHistory` and `acceptHistory` rate limiting, independent of request digests). */
export class PeerRateLimiter {
  private readonly unit = 60_000;
  private buckets = new Map<string, { tokens: number; at: number; reported: number; retryHintAt: number }>();
  constructor(
    private now: () => number = () => Date.now(),
    private perMinute = HISTORY_SERVE_PER_MINUTE,
    private burst = HISTORY_SERVE_BURST,
    private maxBuckets = 512,
  ) {}
  private bucket(peer: string) {
    const at = this.now();
    let b = this.buckets.get(peer);
    if (b) {
      this.buckets.delete(peer);
      b.tokens = Math.min(this.burst * this.unit, b.tokens + Math.max(0, at - b.at) * this.perMinute);
      b.at = at;
    } else {
      b = { tokens: this.burst * this.unit, at, reported: -Infinity, retryHintAt: -Infinity };
    }
    this.buckets.set(peer, b);
    if (this.buckets.size > this.maxBuckets) this.buckets.delete(this.buckets.keys().next().value!);
    return b;
  }
  take(peer: string, cost = 1): boolean {
    const needed = Math.max(1, cost) * this.unit;
    const b = this.bucket(peer);
    if (b.tokens < needed) return false;
    b.tokens -= needed;
    return true;
  }
  /** Milliseconds until `cost` tokens will be available for `peer`. */
  retryAfterMs(peer: string, cost = 1): number {
    const needed = Math.max(1, cost) * this.unit;
    const b = this.bucket(peer);
    if (b.tokens >= needed) return 0;
    return Math.max(250, Math.min(MAX_RETRY_AFTER_MS, Math.ceil((needed - b.tokens) / Math.max(1, this.perMinute))));
  }
  /** Bounds `retryAfterMs` hints to at most one per `minIntervalMs` per peer so floods cannot amplify traffic. */
  maySendRetryHint(peer: string, minIntervalMs = 1000): boolean {
    const b = this.bucket(peer);
    const at = this.now();
    if (at - b.retryHintAt < minIntervalMs) return false;
    b.retryHintAt = at;
    return true;
  }
  report(peer: string): boolean {
    const b = this.bucket(peer);
    const at = this.now();
    if (at - b.reported < 60_000) return false;
    b.reported = at;
    return true;
  }
}

export function isHistoryCursor(value: unknown): value is HistoryCursor {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const c = value as Record<string, unknown>;
  return typeof c.r === 'number' && Number.isSafeInteger(c.r) && c.r >= 0 && c.r <= MAX_TIME
    && typeof c.d === 'string' && DEVICE_HEX.test(c.d)
    && typeof c.s === 'number' && Number.isSafeInteger(c.s) && c.s >= 0 && c.s <= MAX_MESSAGE_SEQ
    && typeof c.i === 'string' && UUID_HEX.test(c.i);
}

export function isHistoryHavePacket(value: unknown, roomId: string): value is HistoryHavePacket {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  if (p.kind !== 'history-have' || p.roomId !== roomId) return false;
  if (!p.vector || typeof p.vector !== 'object' || Array.isArray(p.vector)) return false;
  const vecEntries = Object.entries(p.vector as Record<string, unknown>);
  if (vecEntries.length > MAX_VECTOR_ENTRIES) return false;
  for (const [dev, seq] of vecEntries) {
    if (!DEVICE_HEX.test(dev) || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0 || seq > MAX_MESSAGE_SEQ) return false;
  }
  if (p.haveSeqs !== undefined) {
    if (!p.haveSeqs || typeof p.haveSeqs !== 'object' || Array.isArray(p.haveSeqs)) return false;
    const sparseEntries = Object.entries(p.haveSeqs as Record<string, unknown>);
    if (sparseEntries.length > MAX_VECTOR_ENTRIES) return false;
    for (const [dev, list] of sparseEntries) {
      if (!DEVICE_HEX.test(dev) || !Array.isArray(list) || list.length > MAX_SPARSE_RANGES_PER_DEVICE) return false;
      for (const range of list) {
        if (!Array.isArray(range) || range.length !== 2) return false;
        const [lo, hi] = range;
        if (typeof lo !== 'number' || typeof hi !== 'number' || !Number.isSafeInteger(lo) || !Number.isSafeInteger(hi)) return false;
        if (lo < 1 || hi < lo || hi > MAX_MESSAGE_SEQ) return false;
      }
    }
  }
  if (p.conflictIds !== undefined) {
    if (!Array.isArray(p.conflictIds) || p.conflictIds.length > MAX_CONFLICT_IDS) return false;
    for (const id of p.conflictIds) if (typeof id !== 'string' || !DIGEST_HEX.test(id)) return false;
  }
  if (p.bodyHashes !== undefined) {
    if (!p.bodyHashes || typeof p.bodyHashes !== 'object' || Array.isArray(p.bodyHashes)) return false;
    const es = Object.entries(p.bodyHashes as Record<string, unknown>);
    if (es.length > MAX_CONFLICT_IDS || es.some(([k, v]) => !DIGEST_HEX.test(k) || typeof v !== 'string' || !DIGEST_HEX.test(v))) return false;
  }
  if (p.legacyIds !== undefined) {
    if (!Array.isArray(p.legacyIds) || p.legacyIds.length > MAX_LEGACY_IDS) return false;
    for (const id of p.legacyIds) if (typeof id !== 'string' || !DIGEST_HEX.test(id)) return false;
  }
  if (p.cursor !== undefined && !isHistoryCursor(p.cursor)) return false;
  if (p.moreHashes !== undefined && p.moreHashes !== true) return false;
  if (p.windowFullAt !== undefined && (typeof p.windowFullAt !== 'number' || !Number.isSafeInteger(p.windowFullAt) || p.windowFullAt < 0 || p.windowFullAt > MAX_TIME)) return false;
  return true;
}

export function isHistoryPacket(value: unknown, roomId: string): value is HistoryPacket {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  if (p.kind !== 'history' || p.roomId !== roomId) return false;
  if (!Array.isArray(p.entries) || p.entries.length > MAX_HISTORY_PER_RESPONSE) return false;
  if (p.more !== undefined && typeof p.more !== 'boolean') return false;
  if (p.nextCursor !== undefined && !isHistoryCursor(p.nextCursor)) return false;
  if (p.done !== undefined && p.done !== true) return false;
  if (p.retryAfterMs !== undefined && (typeof p.retryAfterMs !== 'number' || !Number.isSafeInteger(p.retryAfterMs) || p.retryAfterMs < 0 || p.retryAfterMs > MAX_RETRY_AFTER_MS)) return false;
  return true;
}

/** Next strictly increasing sequence number for `deviceId`, accounting for held messages (including stubs) and any persisted floor. */
export function nextAuthorSeq(
  messages: readonly Pick<HistoryStoredMessage, 'packet'>[],
  deviceId: string,
  persistedLastSeq = 0,
): number {
  let max = Number.isSafeInteger(persistedLastSeq) && persistedLastSeq > 0 ? persistedLastSeq : 0;
  for (const m of messages) {
    const b = m.packet.body;
    if (b.deviceId === deviceId && typeof b.seq === 'number' && Number.isSafeInteger(b.seq) && b.seq > max) {
      max = b.seq;
    }
  }
  return max + 1;
}

/** Checks whether `seq` falls inside any `[start, end]` range in `ranges`. */
export function inSeqRanges(ranges: readonly SeqRange[] | undefined, seq: number): boolean {
  if (!ranges?.length) return false;
  for (const [lo, hi] of ranges) {
    if (seq >= lo && seq <= hi) return true;
  }
  return false;
}

/**
 * Maps each bare message `id` to its canonical (first-seen) composite `messageKey(deviceId, id)`.
 * Prefers earliest local `receivedAt` (missing = 0, pre-existing local record), then non-replicated over
 * replicated, then live over retracted, then earliest array index so later cross-device ID collisions never
 * hijack `replyTo`, reactions, or agent cursors.
 */
export function canonicalMessageKeys(
  messages: readonly Pick<HistoryStoredMessage, 'packet' | 'receivedAt' | 'replicated' | 'retracted'>[],
): Map<string, string> {
  type Best = { key: string; receivedAt: number; replicated: number; retracted: number; index: number };
  const bestById = new Map<string, Best>();
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const b = m.packet.body;
    const cand: Best = {
      key: messageKey(b.deviceId, b.id),
      receivedAt: m.receivedAt ?? 0,
      replicated: m.replicated ? 1 : 0,
      retracted: isRetracted(m) ? 1 : 0,
      index: i,
    };
    const prev = bestById.get(b.id);
    if (!prev
      || cand.receivedAt < prev.receivedAt
      || (cand.receivedAt === prev.receivedAt && cand.replicated < prev.replicated)
      || (cand.receivedAt === prev.receivedAt && cand.replicated === prev.replicated && cand.retracted < prev.retracted)) {
      bestById.set(b.id, cand);
    }
  }
  const out = new Map<string, string>();
  for (const [id, best] of bestById) out.set(id, best.key);
  return out;
}

/** Resolves a listen cursor (`<id>` or `<deviceId>:<id>`) against stored messages using first-seen canonical semantics. */
export function storedCursorIndex(
  messages: readonly Pick<HistoryStoredMessage, 'packet' | 'receivedAt' | 'replicated' | 'retracted'>[],
  cursor: string,
): number {
  const sep = cursor.indexOf(':');
  if (sep > 0) {
    const dev = cursor.slice(0, sep), id = cursor.slice(sep + 1);
    const exact = messages.findIndex(m => m.packet.body.deviceId === dev && m.packet.body.id === id);
    if (exact >= 0) return exact;
  }
  const canonical = canonicalMessageKeys(messages).get(cursor);
  if (canonical) {
    const idx = messages.findIndex(m => messageKey(m.packet.body.deviceId, m.packet.body.id) === canonical);
    if (idx >= 0) return idx;
  }
  return messages.findIndex(m => m.packet.body.id === cursor);
}

/** Subtracts a set of known-explained individual sequence numbers from a list of inclusive `[lo, hi]` ranges. */
function subtractSeqs(ranges: readonly SeqRange[], explained: ReadonlySet<number>, unresolvedCredit: { count: number }): SeqRange[] {
  const out: SeqRange[] = [];
  for (const [lo, hi] of ranges) {
    // Only expand small spans for exact retraction subtraction; huge spans still keep O(1) range form.
    if (hi - lo > 256) {
      out.push([lo, hi]);
      continue;
    }
    let start: number | undefined;
    for (let s = lo; s <= hi; s++) {
      let skip = explained.has(s);
      if (!skip && unresolvedCredit.count > 0) {
        unresolvedCredit.count--;
        skip = true;
      }
      if (skip) {
        if (start !== undefined) { out.push([start, s - 1]); start = undefined; }
      } else if (start === undefined) {
        start = s;
      }
    }
    if (start !== undefined) out.push([start, hi]);
  }
  return out;
}

/**
 * Summarises a room's held messages into a per-author-device version vector + coalesced sparse ranges in O(N log N)
 * time and O(N) space (never iterating `1..maxSeq`), detects `(deviceId, seq)` equivocation and cross-device ID
 * collisions, and distinguishes protocol sync gaps (`gapsByDevice`) from unexplained interior gaps (`unexplainedGapsByDevice`).
 */
const bodyDigest = (b: HistoryMessageBody): string => entryDigest(b.deviceId, JSON.stringify(b));

export function analyzeHistory(
  messages: readonly Pick<HistoryStoredMessage, 'packet' | 'conflict'>[],
  retractions?: readonly RetractBody[],
): HistoryAnalysis {
  const byDevice = new Map<string, Map<number, Set<string>>>();
  const memberByDevice = new Map<string, string>();
  const heldTargets = new Set<string>();
  const heldDeviceTargets = new Set<string>();
  const devicesById = new Map<string, Set<string>>();
  const equivocatingDevices = new Set<string>();
  const equivocatingMessageKeys = new Set<string>();
  const equivocatingMessageIds = new Set<string>();
  const conflictSeqsByDevice = new Map<string, Set<number>>();
  for (const m of messages) {
    const b = m.packet.body;
    heldTargets.add(`${b.memberId}\0${b.id}`);
    heldDeviceTargets.add(`${b.deviceId}\0${b.id}`);
    memberByDevice.set(b.deviceId, b.memberId);
    let idDevs = devicesById.get(b.id);
    if (!idDevs) { idDevs = new Set(); devicesById.set(b.id, idDevs); }
    idDevs.add(b.deviceId);
    if (m.conflict) {
      equivocatingDevices.add(b.deviceId);
      equivocatingMessageKeys.add(messageKey(b.deviceId, b.id));
      equivocatingMessageIds.add(b.id);
      for (const s of [b.seq, m.conflict.body.seq]) {
        if (typeof s === 'number' && Number.isSafeInteger(s) && s >= 1) {
          let set = conflictSeqsByDevice.get(b.deviceId);
          if (!set) { set = new Set(); conflictSeqsByDevice.set(b.deviceId, set); }
          set.add(s);
        }
      }
    }
    if (typeof b.seq !== 'number' || !Number.isSafeInteger(b.seq) || b.seq < 1) continue;
    let seqMap = byDevice.get(b.deviceId);
    if (!seqMap) { seqMap = new Map(); byDevice.set(b.deviceId, seqMap); }
    let ids = seqMap.get(b.seq);
    if (!ids) { ids = new Set(); seqMap.set(b.seq, ids); }
    ids.add(b.id);
  }

  const collidingMessageIds = new Set<string>();
  for (const [id, devs] of devicesById) {
    if (devs.size > 1) collidingMessageIds.add(id);
  }

  // Known retracted sequence numbers & unresolved retraction counts per member (to avoid false gap warnings for deleted messages).
  const retractedSeqsByDevice = new Map<string, Set<number>>();
  const retractedSeqsByMember = new Map<string, Set<number>>();
  const unresolvedByMember = new Map<string, { count: number }>();
  for (const op of retractions ?? []) {
    if (op.targetDeviceId ? heldDeviceTargets.has(`${op.targetDeviceId}\0${op.target}`) : heldTargets.has(`${op.memberId}\0${op.target}`)) continue;
    if (typeof op.seq === 'number' && Number.isSafeInteger(op.seq) && op.seq >= 1) {
      if (op.targetDeviceId) {
        let set = retractedSeqsByDevice.get(op.targetDeviceId);
        if (!set) { set = new Set(); retractedSeqsByDevice.set(op.targetDeviceId, set); }
        set.add(op.seq);
      } else {
        let set = retractedSeqsByMember.get(op.memberId);
        if (!set) { set = new Set(); retractedSeqsByMember.set(op.memberId, set); }
        set.add(op.seq);
      }
    } else {
      let credit = unresolvedByMember.get(op.memberId);
      if (!credit) { credit = { count: 0 }; unresolvedByMember.set(op.memberId, credit); }
      credit.count++;
    }
  }

  const vector: Record<string, number> = {};
  const haveSeqs: Record<string, SeqRange[]> = {};
  const firstConflictSeq = new Map<string, number>();
  const gapsByDevice = new Map<string, SeqRange[]>();
  const interiorGapsByDevice = new Map<string, SeqRange[]>();
  const unexplainedGapsByDevice = new Map<string, SeqRange[]>();

  for (const [dev, seqMap] of byDevice) {
    const sorted = [...seqMap.keys()].sort((a, b) => a - b);
    const conflictSeqs = conflictSeqsByDevice.get(dev);
    let firstConflict: number | undefined = conflictSeqs ? Math.min(...conflictSeqs) : undefined;
    for (const seq of sorted) {
      const ids = seqMap.get(seq)!;
      if (ids.size > 1) {
        equivocatingDevices.add(dev);
        for (const id of ids) {
          equivocatingMessageIds.add(id);
          equivocatingMessageKeys.add(messageKey(dev, id));
        }
        if (firstConflict === undefined || seq < firstConflict) firstConflict = seq;
      }
    }
    if (firstConflict !== undefined) firstConflictSeq.set(dev, firstConflict);

    // Advance contiguous vector strictly below any gap AND strictly below any equivocation.
    let contiguous = 0;
    for (const seq of sorted) {
      if (seq !== contiguous + 1) break;
      if (firstConflict !== undefined && seq >= firstConflict) break;
      contiguous = seq;
    }
    if (contiguous > 0) vector[dev] = contiguous;

    // Build gap ranges and coalesced sparse held ranges strictly in O(sorted.length).
    const gaps: SeqRange[] = [];
    const interiorGaps: SeqRange[] = [];
    const sparse: SeqRange[] = [];
    let expected = 1;
    for (let idx = 0; idx < sorted.length; idx++) {
      const seq = sorted[idx];
      if (seq > expected) {
        gaps.push([expected, seq - 1]);
        // Leading prefixes before `sorted[0]` are normal for late joiners (`members`-only history) and rolling-window eviction.
        if (idx > 0) interiorGaps.push([expected, seq - 1]);
      }
      expected = seq + 1;
      const ids = seqMap.get(seq)!;
      // Keep equivocating seqs out of `haveSeqs` so peers still forward unknown conflicting evidence.
      if (seq > contiguous && ids.size === 1 && !conflictSeqs?.has(seq)) {
        const last = sparse.at(-1);
        if (last && last[1] + 1 === seq) last[1] = seq;
        else sparse.push([seq, seq]);
      }
    }
    if (sparse.length) haveSeqs[dev] = sparse.slice(-MAX_SPARSE_RANGES_PER_DEVICE);
    if (gaps.length) gapsByDevice.set(dev, gaps);
    if (interiorGaps.length) {
      interiorGapsByDevice.set(dev, interiorGaps);
      const memberId = memberByDevice.get(dev);
      const explained = new Set<number>([
        ...(retractedSeqsByDevice.get(dev) ?? []),
        ...(memberId ? (retractedSeqsByMember.get(memberId) ?? []) : []),
      ]);
      const credit = (memberId ? unresolvedByMember.get(memberId) : undefined) ?? { count: 0 };
      const remaining = subtractSeqs(interiorGaps, explained, credit);
      if (remaining.length) unexplainedGapsByDevice.set(dev, remaining);
    }
  }

  return {
    vector,
    haveSeqs,
    equivocatingDevices,
    equivocatingMessageKeys,
    equivocatingMessageIds,
    collidingMessageIds,
    firstConflictSeq,
    gapsByDevice,
    interiorGapsByDevice,
    unexplainedGapsByDevice,
    hasGaps: gapsByDevice.size > 0,
    hasVisibleGaps: unexplainedGapsByDevice.size > 0,
  };
}

/** Per-peer rotating cursor over retained `bodyHashes` slices (`MAX_CONFLICT_IDS` entries per `history-have`). */
export type BodyHashScan = {
  offset: number;
  checked?: Set<string>;
  active?: Record<string, string>;
  lastKeys?: string[];
  uncheckedTotal?: number;
  total?: number;
};

const MIN_BODY_HASHES = 32;

/** Advances `scan` past the completed `bodyHashes` slice; returns `true` when unread entries remain in the current pass. */
export function stepBodyHashScan(scan: BodyHashScan | undefined): boolean {
  if (!scan) return false;
  const keys = scan.lastKeys, remainingBefore = scan.uncheckedTotal ?? 0;
  scan.active = undefined;
  scan.lastKeys = undefined;
  scan.uncheckedTotal = 0;
  if (!scan.total) return false;
  const sent = keys?.length ?? 0;
  if (sent > 0) {
    scan.checked ??= new Set();
    for (const k of keys!) scan.checked.add(k);
    scan.offset = (scan.offset + sent) % scan.total;
  }
  return sent > 0 && remainingBefore > sent;
}

/** Builds a bounded `history-have` summary packet guaranteed to fit under `HISTORY_CHUNK_CHARS`. */
export function buildHistoryHave(
  roomId: string,
  messages: readonly Pick<HistoryStoredMessage, 'packet' | 'conflict' | 'retracted'>[],
  options: { cursor?: HistoryCursor; maxStored?: number; analysis?: HistoryAnalysis; bodyHashOffset?: number; scan?: BodyHashScan } = {},
): HistoryHavePacket {
  const analysis = options.analysis ?? analyzeHistory(messages);
  const vector: Record<string, number> = Object.fromEntries(
    Object.entries(analysis.vector).filter(([, s]) => s <= MAX_MESSAGE_SEQ).slice(0, MAX_VECTOR_ENTRIES),
  );
  const sparseEntries = Object.entries(analysis.haveSeqs)
    .map(([dev, ranges]) => [dev, ranges.filter(([lo, hi]) => hi <= MAX_MESSAGE_SEQ)] as const)
    .filter(([, ranges]) => ranges.length > 0)
    .slice(0, MAX_VECTOR_ENTRIES);
  const haveSeqs: Record<string, SeqRange[]> | undefined = sparseEntries.length
    ? Object.fromEntries(sparseEntries.map(([dev, ranges]) => [dev, ranges.map(([lo, hi]): SeqRange => [lo, hi])]))
    : undefined;

  const legacySeen = new Set<string>();
  const legacyIds: string[] = [];
  for (let i = messages.length - 1; i >= 0 && legacyIds.length < MAX_LEGACY_IDS; i--) {
    const b = messages[i].packet.body;
    if (b.seq !== undefined) continue;
    const digest = entryDigest(b.deviceId, b.id);
    if (legacySeen.has(digest)) continue;
    legacySeen.add(digest);
    legacyIds.push(digest);
  }

  const conflictSeen = new Set<string>(), conflictIds: string[] = [], eligible: [string, HistoryMessageBody][] = [], eligibleSeen = new Set<string>();
  const pushConflict = (d: string) => { if (!conflictSeen.has(d) && conflictIds.length < MAX_CONFLICT_IDS) { conflictSeen.add(d); conflictIds.push(d); } };
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i], b = m.packet.body, isEq = analysis.equivocatingMessageKeys.has(messageKey(b.deviceId, b.id));
    if (isEq) {
      if (conflictIds.length < MAX_CONFLICT_IDS) {
        if (m.conflict) { pushConflict(bodyDigest(b)); pushConflict(bodyDigest(m.conflict.body)); }
        else pushConflict(entryDigest(b.deviceId, b.id));
      }
    } else if (!isRetracted(m)) {
      const k = entryDigest(b.deviceId, b.id);
      if (!eligibleSeen.has(k)) { eligibleSeen.add(k); eligible.push([k, b]); }
    }
  }
  const totalEligible = eligible.length, scan = options.scan;
  let bodyHashes: Record<string, string> = {};
  let take = 0, uncheckedCount = 0;
  if (options.cursor && scan?.active) {
    bodyHashes = { ...scan.active };
    take = Object.keys(bodyHashes).length;
    uncheckedCount = scan.uncheckedTotal ?? 0;
  } else {
    if (scan) scan.checked ??= new Set();
    const rawOffset = options.bodyHashOffset ?? scan?.offset ?? 0;
    const start = totalEligible ? ((Math.trunc(rawOffset) % totalEligible) + totalEligible) % totalEligible : 0;
    for (let n = 0; n < totalEligible; n++) {
      const [k, b] = eligible[(start + n) % totalEligible]!;
      if (scan?.checked) {
        if (scan.checked.has(k)) continue;
        uncheckedCount++;
        if (take < MAX_CONFLICT_IDS) { bodyHashes[k] = bodyDigest(b); take++; }
      } else if (take < MAX_CONFLICT_IDS) {
        bodyHashes[k] = bodyDigest(b);
        take++;
      } else break;
    }
    if (scan && uncheckedCount === 0 && totalEligible > 0) {
      take = Math.min(MAX_CONFLICT_IDS, totalEligible);
      for (let n = 0; n < take; n++) {
        const [k, b] = eligible[(start + n) % totalEligible]!;
        bodyHashes[k] = bodyDigest(b);
      }
    }
  }

  // When our rolling window is full and no single member holds >= half (where windowMessages would evict by half-cap
  // instead of oldest-first), advertise our oldest `at` so peers don't waste rounds resending immediately-evicted history.
  const maxStored = options.maxStored ?? MAX_STORED_MESSAGES;
  let windowFullAt: number | undefined;
  if (messages.length >= maxStored && maxStored > 0) {
    const perMember = new Map<string, number>();
    let minAt = Infinity;
    let skewed = false;
    for (const m of messages) {
      const b = m.packet.body;
      const count = (perMember.get(b.memberId) ?? 0) + 1;
      perMember.set(b.memberId, count);
      if (count >= maxStored / 2) skewed = true;
      if (b.at < minAt) minAt = b.at;
    }
    if (!skewed && Number.isSafeInteger(minAt) && minAt >= 0 && minAt <= MAX_TIME) windowFullAt = minAt;
  }

  const packet: HistoryHavePacket = {
    kind: 'history-have',
    roomId,
    vector,
    ...(haveSeqs ? { haveSeqs } : {}),
    ...(conflictIds.length ? { conflictIds } : {}),
    ...(take ? { bodyHashes } : {}),
    ...(!options.cursor && scan && uncheckedCount > 0 ? { moreHashes: true } : {}),
    ...(legacyIds.length ? { legacyIds } : {}),
    ...(options.cursor ? { cursor: options.cursor } : {}),
    ...(windowFullAt !== undefined ? { windowFullAt } : {}),
  };

  // Enforce `HISTORY_CHUNK_CHARS` across summary fields while preserving at least `MIN_BODY_HASHES` digest room
  // (plus 160 chars of cursor headroom on page 1 so paginated follow-ups keep the active slice intact) before trimming sparse summaries.
  const firstPassCap = HISTORY_CHUNK_CHARS - (options.cursor ? 0 : 160);
  while (packet.bodyHashes && Object.keys(packet.bodyHashes).length > MIN_BODY_HASHES && JSON.stringify(packet).length > firstPassCap) {
    const keys = Object.keys(packet.bodyHashes), keep = Math.max(MIN_BODY_HASHES, keys.length >> 1);
    packet.bodyHashes = Object.fromEntries(keys.slice(0, keep).map(k => [k, packet.bodyHashes![k]]));
  }
  while (packet.legacyIds?.length && JSON.stringify(packet).length > HISTORY_CHUNK_CHARS) {
    packet.legacyIds = packet.legacyIds.slice(0, Math.floor(packet.legacyIds.length / 2));
    if (!packet.legacyIds.length) delete packet.legacyIds;
  }
  while (packet.conflictIds?.length && JSON.stringify(packet).length > HISTORY_CHUNK_CHARS) {
    packet.conflictIds = packet.conflictIds.slice(0, Math.floor(packet.conflictIds.length / 2));
    if (!packet.conflictIds.length) delete packet.conflictIds;
  }
  while (packet.haveSeqs && JSON.stringify(packet).length > HISTORY_CHUNK_CHARS) {
    const entries = Object.entries(packet.haveSeqs);
    if (!entries.length) { delete packet.haveSeqs; break; }
    entries.sort((a, b) => b[1].length - a[1].length);
    const [dev, ranges] = entries[0];
    if (ranges.length > 1) {
      packet.haveSeqs[dev] = ranges.slice(-Math.floor(ranges.length / 2));
    } else {
      delete packet.haveSeqs[dev];
      if (!Object.keys(packet.haveSeqs).length) delete packet.haveSeqs;
    }
  }
  while (packet.bodyHashes && JSON.stringify(packet).length > HISTORY_CHUNK_CHARS) {
    const keys = Object.keys(packet.bodyHashes), keep = keys.length >> 1;
    if (!keep) delete packet.bodyHashes;
    else packet.bodyHashes = Object.fromEntries(keys.slice(0, keep).map(k => [k, packet.bodyHashes![k]]));
  }
  while (Object.keys(packet.vector).length > 0 && JSON.stringify(packet).length > HISTORY_CHUNK_CHARS) {
    const keys = Object.keys(packet.vector);
    const keep = Math.floor(keys.length / 2);
    packet.vector = Object.fromEntries(keys.slice(0, keep).map(k => [k, packet.vector[k]]));
  }
  const sentKeys = packet.bodyHashes ? Object.keys(packet.bodyHashes) : [];
  if (scan) {
    scan.total = Math.max(scan.total ?? 0, totalEligible);
    if (options.cursor && scan.active) {
      if (scan.lastKeys && sentKeys.length < scan.lastKeys.length) {
        const survived = new Set(sentKeys);
        scan.lastKeys = scan.lastKeys.filter(k => survived.has(k));
      }
    } else {
      scan.active = packet.bodyHashes;
      scan.lastKeys = sentKeys;
      scan.uncheckedTotal = uncheckedCount;
    }
    if (!packet.moreHashes || !sentKeys.length || uncheckedCount <= sentKeys.length) delete packet.moreHashes;
  }
  return packet;
}

/** Earliest admission time recorded for `memberId` in the room service's `status`. */
export function memberJoinedAt(
  status: Pick<RoomStatus, 'devices' | 'members'> | undefined,
  memberId: string,
): number | undefined {
  const member = status?.members?.find(m => m.id === memberId);
  if (member?.joinedAt !== undefined) return member.joinedAt;
  let earliest: number | undefined;
  for (const d of status?.devices ?? []) {
    if (d.memberId === memberId && typeof d.admittedAt === 'number' && d.admittedAt > 0) {
      if (earliest === undefined || d.admittedAt < earliest) earliest = d.admittedAt;
    }
  }
  return earliest;
}

/**
 * Newest `member.joinedAt` across all current room members in `status`.
 * In a room with no roster (or a roster without admission times), authors sign this as `audienceUntil` on `'members'`
 * messages so authorization compares two timestamps from the room service's own clock, immune to delayed delivery and
 * client clock skew (messageAudience). With a roster that carries admission times, rosterAudienceUntil is used instead.
 */
export function currentAudienceUntil(
  status: Pick<RoomStatus, 'devices' | 'members'> | undefined,
): number | undefined {
  let newest: number | undefined;
  for (const m of status?.members ?? []) {
    const j = memberJoinedAt(status, m.id);
    if (j !== undefined && (newest === undefined || j > newest)) newest = j;
  }
  return newest;
}

/**
 * Decides whether this peer may serve `entry` (or an attachment referenced by `entry`) to `requesterDeviceId`,
 * never trusting anything the requester claims.
 *
 * Rules:
 * - Retracted stubs are never served.
 * - When a host-signed `verifiedRoster` is available, `requesterDeviceId -> memberId` is verified against it: a device it
 *   does not list (one present only by a certificate included) is served nothing.
 * - `visibility: 'room'` entries are servable to any admitted device.
 * - Every entry is servable to a member the host let in with the room's earlier history, by the verified roster
 *   (MemberJoin.history, roster-newcomers.ts), whenever and for whomever it was signed.
 * - `'members'` (and legacy entries without `visibility`) are servable to:
 *   1. The author member's own devices (companion devices always see their own member's messages). With a roster that
 *      carries admission times, only if the member's recorded join time (rosterJoinedAt) is within the message's
 *      audience: `joined <= audienceUntil` when the author took it from its roster (`audienceRoster`), otherwise (a
 *      legacy message) `joined <= min(body.at, entry.receivedAt)`, `body.at` alone without a receipt time. A member
 *      keeps its recorded time when it replaces a device; a newcomer the room service lists under a departed member's
 *      id is not admitted as that member, and if a roster lists one under an id no roster recorded, it joined later.
 *   2. Same-member companion devices of this peer: with a roster, the member the roster lists this device under
 *      (`options.selfDeviceId`; `selfMemberId`, the room service's word, is not used), always (this device holds the
 *      entry as that member); without one, `selfMemberId` when `entry.replicated`.
 *   3. With a verified roster (this release's: its host signs every device's admission time), any other member with a
 *      roster join time (rosterJoinedAt), never for a replicated entry (the room service's `joinedAt` is not read):
 *      - When the author took `audienceUntil` from its roster (`audienceRoster` present): `joined <= audienceUntil`, two
 *        values of the roster's admission sequence, so no clock is compared (rosterAudienceUntil).
 *      - Otherwise (signed before rosters carried admission times, or by a peer from before them, so any `audienceUntil`
 *        is on the room service's clock and possibly inflated): that audience is ignored, and the member must have been
 *        admitted by the time the message was written, `joined <= min(body.at, entry.receivedAt)`. The author's signed
 *        `at` cannot be changed by the service; this device's own `receivedAt` caps an author clock running ahead. An
 *        entry without `receivedAt` goes to no other member. This legacy rule is the only one that compares a join time
 *        with a wall clock (host vs author and this device): a newcomer the host stamps within that skew after the
 *        message may get it, and one stamped after a host clock that ran ahead gets less.
 *   4. Without a verified roster, in a room that has had one (`options.rosterRequired`), or for a message whose audience
 *      was signed against a roster (`audienceRoster`): nobody.
 *   5. In a room that has never had a roster (the room service's clock throughout), any admitted member whose `joinedAt`
 *      qualifies:
 *      - When the author signed `audienceUntil`: `joinedAt <= body.audienceUntil`, no further than AUDIENCE_AHEAD_MS past
 *        the message's own time (same clock, immune to delayed delivery).
 *      - For older messages without `audienceUntil`: `joinedAt <= Math.min(entry.receivedAt ?? body.at, body.at)`
 *        (bounded by BOTH our receipt clock and the author's signed `at` so delayed delivery never leaks to later joiners).
 */
export function mayServeMessage(
  entry: Pick<HistoryStoredMessage, 'packet' | 'retracted' | 'receivedAt' | 'replicated'>,
  requesterDeviceId: string,
  status: Pick<RoomStatus, 'devices' | 'members'> | undefined,
  selfMemberId?: string,
  verifiedRoster?: SignedRoster,
  options: ServeOptions = {},
): boolean {
  return servePolicy(requesterDeviceId, status, selfMemberId, verifiedRoster, options)(entry);
}

/** What the serving device knows about itself beyond the room service's word (mayServeMessage). */
export type ServeOptions = {
  /**
   * The serving device's own id. With a verified roster, the serving device's own member is the one the roster lists
   * this device under (none if the roster does not list it), never `selfMemberId`, which is the room service's word.
   */
  selfDeviceId?: string;
  /**
   * The room has a host-signed roster (this device holds messages signed against one, or a host pin), though none is
   * verified now: members-only messages then go to no other member, rather than by the room service's join times.
   */
  rosterRequired?: boolean;
  /**
   * The rules for a room with a verified roster (history-roster.ts rosterServeRule). A browser loads them with its roster
   * checks, which it has always loaded before it holds a verified roster; without them, nothing is served.
   */
  rosterRule?: RosterServeRule;
};

/**
 * Whether a room the serving device sees without a verified roster has had one: it holds a message whose audience was
 * signed against a roster (`audienceRoster`), or a host pin. Derived from what the device keeps, so it persists.
 */
export function rosterSeen(messages: readonly Pick<HistoryStoredMessage, 'packet'>[], hostPin?: string): boolean {
  return !!hostPin || messages.some(m => m.packet.body.audienceRoster !== undefined);
}

/** How far ahead of a message's own signed time its `audienceUntil` may reach (the service's and the author's clocks). */
export const AUDIENCE_AHEAD_MS = 10 * 60_000;

/**
 * `mayServeMessage` with the requester resolved once: the roster/device lookup, the member and its `joinedAt` do not
 * depend on the entry, so a history page over N messages costs N cheap checks instead of N roster scans.
 */
export function servePolicy(
  requesterDeviceId: string,
  status: Pick<RoomStatus, 'devices' | 'members'> | undefined,
  selfMemberId?: string,
  verifiedRoster?: SignedRoster,
  options: ServeOptions = {},
): (entry: Pick<HistoryStoredMessage, 'packet' | 'retracted' | 'receivedAt' | 'replicated'>) => boolean {
  let requesterMemberId: string | undefined;
  if (verifiedRoster) {
    const rosterEntry = verifiedRoster.body.devices.find(d => d.id === requesterDeviceId);
    if (!rosterEntry) return () => false;
    requesterMemberId = rosterEntry.memberId;
  } else {
    const requesterDevice = status?.devices?.find(d => d.id === requesterDeviceId);
    if (!requesterDevice) return () => false;
    requesterMemberId = requesterDevice.memberId;
  }
  const requesterMember = status?.members?.find(m => m.id === requesterMemberId);
  if (!requesterMember) return () => false;
  // One rule for join times: with a verified roster, the time it records for the member governs and the room service's
  // `joinedAt` is not read (history-roster.ts rosterServeRule, loaded with the other roster checks; without them nothing
  // is served). A verified roster is one from this release (rosterUsable), whose host signs an admission time for every
  // device it lists; given one without times, the rule serves another member nothing. Only where no signed time exists,
  // a room with no roster, does the service's `joinedAt` count (and once a room has had a roster, rosterRequired serves
  // nobody without a verified one), so a floor from the kept rosters would have nothing left to bound here.
  if (verifiedRoster) {
    const rule = options.rosterRule?.(verifiedRoster, requesterMember.id, options.selfDeviceId);
    if (!rule) return () => false;
    return entry => !isRetracted(entry) && (entry.packet.body.visibility === 'room' || rule(entry));
  }
  let joinedResolved = false;
  let joined: number | undefined;
  const joinedAt = () => {
    if (!joinedResolved) {
      joined = memberJoinedAt(status, requesterMember.id);
      joinedResolved = true;
    }
    return joined;
  };

  return entry => {
    if (isRetracted(entry)) return false;
    const body = entry.packet.body;
    if (body.visibility === 'room') return true;

    // A room that has had a roster is served by the roster's rules only: without one verified now, which member a
    // device is would be the room service's word, so members-only messages go to nobody. Nor does an audience signed
    // against a roster (the host's clock) compare with the room service's join times.
    if (options.rosterRequired || body.audienceRoster !== undefined) return false;

    // A member's own messages are always visible to their companion devices.
    if (body.memberId === requesterMember.id) return true;

    // A `'members'` entry learned via history replication is only re-served to this peer's own companion devices,
    // never to a different member (preventing multi-hop leaks to late joiners).
    if (entry.replicated) return selfMemberId !== undefined && requesterMember.id === selfMemberId;

    const j = joinedAt();
    if (j === undefined) return false;
    if (body.audienceUntil !== undefined) {
      // An `audienceUntil` far past the message's own time (the service's newest `joinedAt` set ahead) reaches no further.
      return j <= Math.min(body.audienceUntil, body.at + AUDIENCE_AHEAD_MS);
    }
    const receiptTime = entry.receivedAt ?? body.at;
    return j <= Math.min(receiptTime, body.at);
  };
}
