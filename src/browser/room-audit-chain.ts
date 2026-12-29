/**
 * Pure, zero-dependency Layer 2 room audit hash-chain types, canonicalizer, and verifier.
 *
 * Works identically in browsers (WebCrypto SubtleCrypto) and Bun/Node. Server code builds the exact
 * same canonical preimage via `roomAuditHashPayload` / `canonicalAuditJson` so client-side
 * `verifyRoomAuditChain` independently validates server-returned entries against genesis or a
 * post-prune anchor `(anchorSeq, anchorHash)`.
 *
 * Trust & verification model (honest keyless-chain properties):
 * - Because the Layer 2 chain uses unkeyed SHA-256 with no server-external secret, stateless
 *   verification catches database corruption, partial edits, sequence gaps, and cross-room
 *   splicing, but CANNOT by itself detect a full rewrite + re-chain by an actor with direct write
 *   access to `admission.sqlite`.
 * - Detecting a retroactive rewrite by a database writer requires clients to pin a previously
 *   observed `(headSeq, headHash)` (passed via `anchor.pinnedHead`) or future host-signed
 *   checkpoints.
 *
 * Zero-plaintext invariant: server audit entries carry ONLY IDs, action verbs, timestamps,
 * non-plaintext enum/boolean/numeric metadata, and SHA-256 hashes — never message text, file names,
 * VFS paths/contents, task titles, decision questions, topic tags, display names, device labels,
 * pairing secrets, or raw invite tokens.
 */

export const ROOM_AUDIT_HASH_DOMAIN = 'meshrooms-audit-v1' as const;
export const ROOM_AUDIT_GENESIS_PREV_HASH = '' as const;
export const ROOM_AUDIT_DEFAULT_LIMIT = 100 as const;
export const ROOM_AUDIT_MIN_LIMIT = 1 as const;
export const ROOM_AUDIT_MAX_LIMIT = 200 as const;
export const MAX_ROOM_AUDIT_ENTRIES = 10_000 as const;

/** Durable actions persisted in `room_audit_log` (all authorized by admitted members or operator-minted tokens). */
export const DURABLE_ROOM_AUDIT_ACTIONS = [
  'room.create',
  'member.admit',
  'member.decline',
  'member.block',
  'member.remove',
  'device.link',
  'device.remove',
  'host.transfer',
  'admins.update',
  'settings.update',
  'role.opt_in',
  'role.lease.grant',
  'role.lease.release',
  'invite.agent_mint',
  'invite.agent_redeem',
  'roster.publish',
] as const;

/** Terminal lifecycle events emitted to in-process listeners right before `retireRoom()` wipes room audit rows. */
export const LIFECYCLE_ROOM_AUDIT_ACTIONS = ['room.close', 'room.expire'] as const;

export const ROOM_AUDIT_ACTIONS = [
  ...DURABLE_ROOM_AUDIT_ACTIONS,
  'member.request',
  ...LIFECYCLE_ROOM_AUDIT_ACTIONS,
] as const;

export type DurableRoomAuditAction = (typeof DURABLE_ROOM_AUDIT_ACTIONS)[number];
export type LifecycleRoomAuditAction = (typeof LIFECYCLE_ROOM_AUDIT_ACTIONS)[number];
export type RoomAuditAction = (typeof ROOM_AUDIT_ACTIONS)[number];

/** Whether an `audit-list` response contains the host-complete chain or a server-filtered member view. */
export type RoomAuditVisibility = 'host' | 'member';

/** Strictly non-plaintext metadata values stored alongside a server room audit entry. */
export type RoomAuditMetaValue = string | number | boolean | null;
export type RoomAuditMeta = Record<string, RoomAuditMetaValue>;

export type RoomAuditEntryInput = {
  seq: number;
  roomId: string;
  at: number;
  action: RoomAuditAction;
  actorMemberId: string | null;
  actorDeviceId: string;
  targetMemberId?: string;
  targetDeviceId?: string;
  meta: RoomAuditMeta;
  /** SHA-256 hex digest of `canonicalAuditJson(SignedCommand)`, or `''` for server-initiated events (`room.expire`). */
  cmdHash: string;
};

export type RoomAuditEntry = RoomAuditEntryInput & {
  prevHash: string;
  entryHash: string;
};

export type RoomAuditRedactedLink = {
  seq: number;
  prevHash: string;
  entryHash: string;
};

export type RoomAuditAnchor = {
  seq: number;
  hash: string;
  /** Optional room ID assertion: when provided, every entry must match it. */
  roomId?: string;
  /**
   * Optional previously observed head `(seq, hash)` pinned by the client. When `pinnedHead.seq` is
   * above `anchor.seq`, the returned entries MUST reach at least `pinnedHead.seq` and include that
   * exact `(seq, entryHash)` — catching retroactive rewrites, deleted pinned rows, and truncated
   * histories. When `pinnedHead.seq === anchor.seq`, `anchor.hash` must match `pinnedHead.hash`.
   */
  pinnedHead?: { seq: number; hash: string };
  /**
   * Hash-only bridge links (`{ seq, prevHash, entryHash }`, zero action/actor/metadata content) for
   * server-omitted host-only or other-operator rows in a `visibility: 'member'` response. Allows
   * non-host members to verify full chain continuity and detect un-rechained deletions without
   * exposing redacted entries.
   */
  redactedLinks?: readonly RoomAuditRedactedLink[];
  /**
   * Allow unbridged sequence gaps where the server omitted host-only or other-operator entries in a
   * `visibility: 'member'` response when `redactedLinks` are not provided. Defaults to `false`
   * (strict contiguous chain verification). Note: without `redactedLinks`, unbridged gap mode
   * verifies per-row integrity and `pinnedHead` (if supplied), not deletions of unpinned rows.
   */
  allowRedactedGaps?: boolean;
};

export type RoomAuditListResult = {
  roomId: string;
  visibility: RoomAuditVisibility;
  entries: RoomAuditEntry[];
  /** Hash-only bridge links for omitted rows strictly between `afterSeq` and the last returned entry (`visibility: 'member'` only). */
  redactedLinks?: RoomAuditRedactedLink[];
  headSeq: number;
  headHash: string;
  anchorSeq: number;
  anchorHash: string;
};

export type VerifyRoomAuditChainResult =
  | {
      ok: true;
      verifiedCount: number;
      headSeq: number;
      headHash: string;
      anchorSeq: number;
      anchorHash: string;
    }
  | {
      ok: false;
      reason: string;
      failedSeq?: number;
      failedIndex?: number;
    };

const HEX_64 = /^[a-f0-9]{64}$/;
const ACTION_SET: ReadonlySet<string> = new Set(ROOM_AUDIT_ACTIONS);
const textEncoder = new TextEncoder();

export function isRoomAuditAction(value: unknown): value is RoomAuditAction {
  return typeof value === 'string' && ACTION_SET.has(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Validates that `meta` is a plain object containing only flat scalar non-undefined values. */
export function isValidRoomAuditMeta(value: unknown): value is RoomAuditMeta {
  if (!isPlainObject(value)) return false;
  for (const v of Object.values(value)) {
    if (v === null || typeof v === 'string' || typeof v === 'boolean') continue;
    if (typeof v === 'number' && Number.isFinite(v)) continue;
    return false;
  }
  return true;
}

/** Deeply canonicalizes a JSON-compatible value with lexicographically sorted object keys and undefined properties omitted. */
export function canonicalizeAuditValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map(item => canonicalizeAuditValue(item)) as unknown as T;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonicalizeAuditValue(v);
    }
    return out as T;
  }
  return value;
}

/** Deterministic canonical JSON string used for both `cmdHash` and `entryHash` preimages. */
export function canonicalAuditJson(value: unknown): string {
  return JSON.stringify(canonicalizeAuditValue(value));
}

/** Exact domain-separated UTF-8 hash preimage for a Layer 2 room audit entry. */
export function roomAuditHashPayload(entry: RoomAuditEntryInput, prevHash: string): string {
  return `${ROOM_AUDIT_HASH_DOMAIN}|${canonicalAuditJson({
    seq: entry.seq,
    roomId: entry.roomId,
    at: entry.at,
    action: entry.action,
    actorMemberId: entry.actorMemberId ?? null,
    actorDeviceId: entry.actorDeviceId,
    ...(entry.targetMemberId !== undefined ? { targetMemberId: entry.targetMemberId } : {}),
    ...(entry.targetDeviceId !== undefined ? { targetDeviceId: entry.targetDeviceId } : {}),
    meta: entry.meta,
    cmdHash: entry.cmdHash,
    prevHash,
  })}`;
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = textEncoder.encode(text) as Uint8Array<ArrayBuffer>;
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

/** Computes `SHA-256(canonicalAuditJson(signedCommand))` as lowercase 64-char hex. */
export async function computeCommandHash(signedCommand: unknown): Promise<string> {
  return sha256Hex(canonicalAuditJson(signedCommand));
}

/** Computes the domain-separated SHA-256 chain hash for a Layer 2 room audit entry. */
export async function computeRoomAuditEntryHash(entry: RoomAuditEntryInput, prevHash: string): Promise<string> {
  return sha256Hex(roomAuditHashPayload(entry, prevHash));
}

/**
 * Verifies a contiguous sequence of Layer 2 room audit entries against genesis (`seq=0, hash=''`)
 * or an explicit anchor `(anchor.seq, anchor.hash)` (such as the server's post-prune anchor or the
 * last verified entry of an earlier page).
 */
export async function verifyRoomAuditChain(
  entries: readonly RoomAuditEntry[],
  anchor?: RoomAuditAnchor,
): Promise<VerifyRoomAuditChainResult> {
  const anchorSeq = anchor?.seq ?? 0;
  const anchorHash = anchor?.hash ?? ROOM_AUDIT_GENESIS_PREV_HASH;
  const allowRedactedGaps = anchor?.allowRedactedGaps === true;
  const redactedLinks = anchor?.redactedLinks;
  const pinnedHead = anchor?.pinnedHead;

  if (!Number.isSafeInteger(anchorSeq) || anchorSeq < 0) {
    return { ok: false, reason: 'Invalid anchor sequence number' };
  }
  if (anchorSeq === 0 && anchorHash !== '') {
    return { ok: false, reason: 'Genesis anchor (seq 0) must have an empty hash' };
  }
  if (anchorSeq > 0 && !HEX_64.test(anchorHash)) {
    return { ok: false, reason: 'Non-genesis anchor must carry a 64-hex SHA-256 hash' };
  }
  if (anchor?.roomId !== undefined && (typeof anchor.roomId !== 'string' || anchor.roomId.length === 0)) {
    return { ok: false, reason: 'Invalid anchor roomId' };
  }
  if (redactedLinks !== undefined && !Array.isArray(redactedLinks)) {
    return { ok: false, reason: 'Invalid redactedLinks array' };
  }
  if (pinnedHead !== undefined) {
    if (!Number.isSafeInteger(pinnedHead.seq) || pinnedHead.seq < 1 || !HEX_64.test(pinnedHead.hash)) {
      return { ok: false, reason: 'Invalid pinnedHead anchor' };
    }
    if (anchorSeq === pinnedHead.seq && anchorHash !== pinnedHead.hash) {
      return { ok: false, reason: 'Pinned head mismatch at anchor', failedSeq: pinnedHead.seq };
    }
  }
  if (!Array.isArray(entries)) {
    return { ok: false, reason: 'Entries must be an array' };
  }
  if (entries.length === 0) {
    let expectedSeq = anchorSeq + 1;
    let expectedPrevHash = anchorHash;
    let pinnedMatched = pinnedHead !== undefined && anchorSeq === pinnedHead.seq && anchorHash === pinnedHead.hash;
    if (redactedLinks && redactedLinks.length > 0) {
      for (let r = 0; r < redactedLinks.length; r++) {
        const link = redactedLinks[r] as unknown;
        if (!isPlainObject(link)) {
          return { ok: false, reason: 'Malformed redacted link', failedSeq: expectedSeq };
        }
        if (link.seq !== expectedSeq) {
          return {
            ok: false,
            reason: `Redacted link sequence mismatch: expected ${expectedSeq}, got ${String(link.seq)}`,
            failedSeq: expectedSeq,
          };
        }
        if (link.prevHash !== expectedPrevHash) {
          return { ok: false, reason: 'Redacted link previous hash mismatch', failedSeq: expectedSeq };
        }
        if (typeof link.entryHash !== 'string' || !HEX_64.test(link.entryHash)) {
          return { ok: false, reason: 'Invalid redacted link entryHash format', failedSeq: expectedSeq };
        }
        if (pinnedHead && link.seq === pinnedHead.seq) {
          if (link.entryHash !== pinnedHead.hash) {
            return { ok: false, reason: 'Pinned head mismatch: redacted history was rewritten', failedSeq: expectedSeq };
          }
          pinnedMatched = true;
        }
        expectedSeq++;
        expectedPrevHash = link.entryHash;
      }
    }
    const headSeq = expectedSeq - 1;
    if (pinnedHead && pinnedHead.seq > anchorSeq) {
      if (headSeq < pinnedHead.seq) {
        return {
          ok: false,
          reason: `Pinned head seq ${pinnedHead.seq} exceeds returned head seq ${headSeq}: history was truncated or rolled back`,
          failedSeq: pinnedHead.seq,
        };
      }
      if (!pinnedMatched) {
        return {
          ok: false,
          reason: `Pinned head seq ${pinnedHead.seq} is missing from returned entries`,
          failedSeq: pinnedHead.seq,
        };
      }
    }
    return { ok: true, verifiedCount: 0, headSeq, headHash: expectedPrevHash, anchorSeq, anchorHash };
  }

  let expectedSeq = anchorSeq + 1;
  let expectedPrevHash = anchorHash;
  let expectedRoomId = anchor?.roomId;
  let redactedIndex = 0;
  let pinnedMatched = pinnedHead !== undefined && anchorSeq === pinnedHead.seq && anchorHash === pinnedHead.hash;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i] as unknown;
    if (!isPlainObject(entry)) {
      return { ok: false, reason: 'Malformed audit entry', failedIndex: i };
    }
    if (typeof entry.seq !== 'number' || !Number.isSafeInteger(entry.seq) || entry.seq < 1) {
      return { ok: false, reason: 'Invalid entry sequence number', failedIndex: i };
    }

    // Bridge over any explicitly supplied hash-only redacted links before checking entry.seq.
    if (redactedLinks && entry.seq > expectedSeq) {
      while (expectedSeq < entry.seq && redactedIndex < redactedLinks.length) {
        const link = redactedLinks[redactedIndex] as unknown;
        if (!isPlainObject(link)) {
          return { ok: false, reason: 'Malformed redacted link', failedSeq: expectedSeq, failedIndex: i };
        }
        if (link.seq !== expectedSeq) {
          return {
            ok: false,
            reason: `Redacted link sequence mismatch: expected ${expectedSeq}, got ${String(link.seq)}`,
            failedSeq: expectedSeq,
            failedIndex: i,
          };
        }
        if (link.prevHash !== expectedPrevHash) {
          return {
            ok: false,
            reason: 'Redacted link previous hash mismatch',
            failedSeq: expectedSeq,
            failedIndex: i,
          };
        }
        if (typeof link.entryHash !== 'string' || !HEX_64.test(link.entryHash)) {
          return {
            ok: false,
            reason: 'Invalid redacted link entryHash format',
            failedSeq: expectedSeq,
            failedIndex: i,
          };
        }
        if (pinnedHead && link.seq === pinnedHead.seq) {
          if (link.entryHash !== pinnedHead.hash) {
            return {
              ok: false,
              reason: 'Pinned head mismatch: redacted history was rewritten',
              failedSeq: expectedSeq,
              failedIndex: i,
            };
          }
          pinnedMatched = true;
        }
        expectedSeq++;
        expectedPrevHash = link.entryHash;
        redactedIndex++;
      }
    }

    const hasRedactedGap = allowRedactedGaps && !redactedLinks && entry.seq > expectedSeq;
    if (!hasRedactedGap && entry.seq !== expectedSeq) {
      return {
        ok: false,
        reason: `Sequence gap or mismatch: expected ${expectedSeq}, got ${entry.seq}`,
        failedSeq: entry.seq,
        failedIndex: i,
      };
    }
    if (typeof entry.roomId !== 'string' || entry.roomId.length === 0) {
      return { ok: false, reason: 'Invalid entry roomId', failedSeq: entry.seq, failedIndex: i };
    }
    if (expectedRoomId === undefined) {
      expectedRoomId = entry.roomId;
    } else if (entry.roomId !== expectedRoomId) {
      return { ok: false, reason: 'Cross-room entry mismatch', failedSeq: entry.seq, failedIndex: i };
    }
    if (typeof entry.at !== 'number' || !Number.isSafeInteger(entry.at) || entry.at < 0) {
      return { ok: false, reason: 'Invalid entry timestamp', failedSeq: entry.seq, failedIndex: i };
    }
    if (!isRoomAuditAction(entry.action)) {
      return { ok: false, reason: 'Unknown audit action', failedSeq: entry.seq, failedIndex: i };
    }
    if (entry.actorMemberId !== null && (typeof entry.actorMemberId !== 'string' || entry.actorMemberId.length === 0)) {
      return { ok: false, reason: 'Invalid actorMemberId', failedSeq: entry.seq, failedIndex: i };
    }
    if (typeof entry.actorDeviceId !== 'string' || entry.actorDeviceId.length === 0) {
      return { ok: false, reason: 'Invalid actorDeviceId', failedSeq: entry.seq, failedIndex: i };
    }
    if (entry.targetMemberId !== undefined && (typeof entry.targetMemberId !== 'string' || entry.targetMemberId.length === 0)) {
      return { ok: false, reason: 'Invalid targetMemberId', failedSeq: entry.seq, failedIndex: i };
    }
    if (entry.targetDeviceId !== undefined && (typeof entry.targetDeviceId !== 'string' || entry.targetDeviceId.length === 0)) {
      return { ok: false, reason: 'Invalid targetDeviceId', failedSeq: entry.seq, failedIndex: i };
    }
    if (!isValidRoomAuditMeta(entry.meta)) {
      return { ok: false, reason: 'Invalid entry meta object', failedSeq: entry.seq, failedIndex: i };
    }
    if (typeof entry.cmdHash !== 'string' || (entry.cmdHash !== '' && !HEX_64.test(entry.cmdHash))) {
      return { ok: false, reason: 'Invalid cmdHash', failedSeq: entry.seq, failedIndex: i };
    }
    if (hasRedactedGap) {
      if (typeof entry.prevHash !== 'string' || !HEX_64.test(entry.prevHash)) {
        return { ok: false, reason: 'Invalid prevHash after redacted gap', failedSeq: entry.seq, failedIndex: i };
      }
    } else if (entry.prevHash !== expectedPrevHash) {
      return { ok: false, reason: 'Previous hash link mismatch', failedSeq: entry.seq, failedIndex: i };
    }
    if (typeof entry.entryHash !== 'string' || !HEX_64.test(entry.entryHash)) {
      return { ok: false, reason: 'Invalid entryHash format', failedSeq: entry.seq, failedIndex: i };
    }

    const typed = entry as RoomAuditEntry;
    const prevForHash = hasRedactedGap ? typed.prevHash : expectedPrevHash;
    const expectedHash = await computeRoomAuditEntryHash(typed, prevForHash);
    if (typed.entryHash !== expectedHash) {
      return { ok: false, reason: 'Entry hash mismatch', failedSeq: typed.seq, failedIndex: i };
    }
    if (pinnedHead && typed.seq === pinnedHead.seq) {
      if (typed.entryHash !== pinnedHead.hash) {
        return {
          ok: false,
          reason: 'Pinned head mismatch: history was rewritten',
          failedSeq: typed.seq,
          failedIndex: i,
        };
      }
      pinnedMatched = true;
    }

    expectedSeq = typed.seq + 1;
    expectedPrevHash = typed.entryHash;
  }

  // Bridge any trailing redacted links at the end of a bounded member page.
  if (redactedLinks) {
    while (redactedIndex < redactedLinks.length) {
      const link = redactedLinks[redactedIndex] as unknown;
      if (!isPlainObject(link)) {
        return { ok: false, reason: 'Malformed redacted link', failedSeq: expectedSeq };
      }
      if (link.seq !== expectedSeq) {
        return {
          ok: false,
          reason: `Redacted link sequence mismatch: expected ${expectedSeq}, got ${String(link.seq)}`,
          failedSeq: expectedSeq,
        };
      }
      if (link.prevHash !== expectedPrevHash) {
        return { ok: false, reason: 'Redacted link previous hash mismatch', failedSeq: expectedSeq };
      }
      if (typeof link.entryHash !== 'string' || !HEX_64.test(link.entryHash)) {
        return { ok: false, reason: 'Invalid redacted link entryHash format', failedSeq: expectedSeq };
      }
      if (pinnedHead && link.seq === pinnedHead.seq) {
        if (link.entryHash !== pinnedHead.hash) {
          return { ok: false, reason: 'Pinned head mismatch: redacted history was rewritten', failedSeq: expectedSeq };
        }
        pinnedMatched = true;
      }
      expectedSeq++;
      expectedPrevHash = link.entryHash;
      redactedIndex++;
    }
  }

  const headSeq = expectedSeq - 1;
  if (pinnedHead && pinnedHead.seq > anchorSeq) {
    if (headSeq < pinnedHead.seq) {
      return {
        ok: false,
        reason: `Pinned head seq ${pinnedHead.seq} exceeds returned head seq ${headSeq}: history was truncated or rolled back`,
        failedSeq: pinnedHead.seq,
      };
    }
    if (!pinnedMatched) {
      return {
        ok: false,
        reason: `Pinned head seq ${pinnedHead.seq} is missing from returned entries`,
        failedSeq: pinnedHead.seq,
      };
    }
  }

  return {
    ok: true,
    verifiedCount: entries.length,
    headSeq,
    headHash: expectedPrevHash,
    anchorSeq,
    anchorHash,
  };
}
