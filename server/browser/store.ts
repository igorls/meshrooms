import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { chmodSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { FormerDevice } from '../../src/browser/protocol';
import {
  canonicalAuditJson,
  MAX_ROOM_AUDIT_ENTRIES,
  ROOM_AUDIT_DEFAULT_LIMIT,
  ROOM_AUDIT_GENESIS_PREV_HASH,
  ROOM_AUDIT_MAX_LIMIT,
  ROOM_AUDIT_MIN_LIMIT,
  roomAuditHashPayload,
  type RoomAuditAction,
  type RoomAuditEntry,
  type RoomAuditEntryInput,
  type RoomAuditListResult,
  type RoomAuditMeta,
  type RoomAuditRedactedLink,
} from '../../src/browser/room-audit-chain';
import { canonicalJson } from '../../src/browser/relay-crypto';

/** Where the coordinator and the operator commands find admission data. */
export const dataDirectory = (env: Record<string, string | undefined> = process.env) => resolve(env.MESHROOMS_BROWSER_DATA || '.local/browser-rooms');
export const admissionPath = (dir: string) => resolve(dir, 'admission.sqlite');
/** Dedicated SQLite store for encrypted relay ciphertext inbox, sealed agent state, and encrypted wake registrations (zero OAuth/account linkage). */
export const relayPath = (dir: string) => resolve(dir, 'relay.sqlite');

/**
 * Why a room is gone. The record is kept for good: its link keeps answering "closed", and because clients choose room
 * ids, nobody can create a new room under an old link that former members still have.
 */
export type ClosedReason = 'closed' | 'expired' | 'retired';

/** Schema version of the indexed metadata projection stored alongside `rooms.body`. */
export const ROOM_META_VERSION = 1;
/** Current SQLite `PRAGMA user_version` managed by `openAdmission()`. */
export const CURRENT_SCHEMA_VERSION = 3;
/** Maximum retired devices returned in `RoomStatus.formerDevices` per room (prioritizing revoked entries). */
export const MAX_FORMER_DEVICES = 2000;
/** Bounded cap on `RoomStatus.formerDevices` for rooms with newcomer history enabled so invite churn cannot bloat status polls unboundedly. */
export const MAX_HISTORY_FORMER_DEVICES = 4000;

/** Minimal room shape needed to keep indexed metadata columns and `room_devices` in sync with `rooms.body`. */
export type StoredRoomProjection = {
  id: string;
  title: string;
  ownerId: string;
  ownerPerson?: string;
  admins?: string[];
  members: { id: string; role?: 'human' | 'agent' }[];
  devices: { id: string; memberId: string; enc?: string; encVersion?: number; encSig?: string; wakeable?: true }[];
  retired?: FormerDevice[];
};

type RetiredDeviceRow = {
  device_id: string;
  public_key: string;
  member_id: string;
  role: string | null;
  retired_at: number | null;
  revoked: number;
};

function toFormerDevice(row: RetiredDeviceRow): FormerDevice {
  return {
    id: row.device_id,
    publicKey: row.public_key,
    memberId: row.member_id,
    ...(row.role === 'human' || row.role === 'agent' ? { role: row.role } : {}),
    ...(row.retired_at !== null ? { retiredAt: row.retired_at } : {}),
    ...(row.revoked ? { revoked: true as const } : {}),
  };
}

/**
 * Lists retired devices for a room from `retired_devices`, always bounded by `limit`
 * (default `MAX_FORMER_DEVICES`, or `MAX_HISTORY_FORMER_DEVICES` for rooms with history enabled)
 * while keeping revoked devices ahead of any churn past `limit`.
 */
export function listRetiredDevices(db: Database, roomId: string, limit: number = MAX_FORMER_DEVICES): FormerDevice[] {
  const rows = db.query(
    `SELECT device_id, public_key, member_id, role, retired_at, revoked
     FROM (
       SELECT device_id, public_key, member_id, role, retired_at, revoked, rowid
       FROM retired_devices
       WHERE room_id = ?
       ORDER BY revoked DESC, COALESCE(retired_at, 0) DESC, rowid DESC
       LIMIT ?
     )
     ORDER BY COALESCE(retired_at, 0) ASC, rowid ASC`,
  ).all(roomId, limit) as RetiredDeviceRow[];
  return rows.map(toFormerDevice);
}

/** Looks up one retired device in `retired_devices` by primary key `(room_id, device_id)`. */
export function getRetiredDevice(db: Database, roomId: string, deviceId: string): FormerDevice | undefined {
  const row = db.query(
    'SELECT device_id, public_key, member_id, role, retired_at, revoked FROM retired_devices WHERE room_id = ? AND device_id = ?'
  ).get(roomId, deviceId) as RetiredDeviceRow | null;
  return row ? toFormerDevice(row) : undefined;
}

/** Inserts or updates a retired device in `retired_devices`. */
export function upsertRetiredDevice(db: Database, roomId: string, device: FormerDevice) {
  db.query(
    'INSERT OR REPLACE INTO retired_devices (room_id, device_id, public_key, member_id, role, retired_at, revoked) VALUES (?,?,?,?,?,?,?)'
  ).run(roomId, device.id, device.publicKey, device.memberId, device.role ?? null, device.retiredAt ?? null, device.revoked ? 1 : 0);
}

/** Marks an existing retired device row as revoked. */
export function revokeRetiredDevice(db: Database, roomId: string, deviceId: string) {
  db.query('UPDATE retired_devices SET revoked = 1 WHERE room_id = ? AND device_id = ?').run(roomId, deviceId);
}

/** Removes a retired device row when that device is re-admitted into the same room, avoiding active/former conflicts. */
export function deleteRetiredDevice(db: Database, roomId: string, deviceId: string) {
  db.query('DELETE FROM retired_devices WHERE room_id = ? AND device_id = ?').run(roomId, deviceId);
}

/** Reads the latest persisted host-signed roster for a room, if any. */
export function getRoomRoster<T = unknown>(db: Database, roomId: string): T | null {
  const row = db.query('SELECT body FROM room_rosters WHERE room_id = ?').get(roomId) as { body: string } | null;
  return row ? JSON.parse(row.body) as T : null;
}

/** Persists the latest verified host-signed roster for a room. */
export function saveRoomRoster(db: Database, roomId: string, version: number, roster: unknown, updatedAt: number) {
  db.query('INSERT OR REPLACE INTO room_rosters (room_id, version, body, updated_at) VALUES (?,?,?,?)')
    .run(roomId, version, JSON.stringify(roster), updatedAt);
}

/**
 * How many roster versions back the service keeps for each room (`roster-chain`, src/browser/roster-trust.ts
 * catchUpRoster). A host's device re-signs an unchanged roster every five minutes while it is online, so this is about a
 * week of a host online without a break, and far more of an ordinary room. A device offline for longer finds its anchor
 * gone and stays at it (src/browser/peers.ts): it moves on only by re-anchoring with a link from the host opened afresh
 * (src/browser/roster-trust.ts reanchorRoster; on a bridge, the `reanchor` command or the desktop app's open of the link).
 */
export const ROSTER_HISTORY_KEEP = 2048;
type StoredRoster = { body: Record<string, unknown> & { version: number; prev: string; at: number }; signature: string; head?: string };
/** A refresh: the version, time, signature and head (src/browser/relay-crypto.ts SignedRoster.head; none on a legacy roster) of a re-signed roster. */
type Refresh = { version: number; at: number; signature: string; head?: string };
type StoredStep = StoredRoster | { refresh: Refresh };
/** One step of a `roster-chain` answer (src/browser/protocol.ts RosterChainStep). */
type ChainStep = { roster: StoredRoster } | { refresh: Refresh };
const rosterHashSync = (body: unknown) => createHash('sha256').update(canonicalJson(body), 'utf8').digest('hex');
/** A refresh rebuilt from the roster before it: the same body with a new version, time and previous-roster hash. */
const refreshed = (previous: StoredRoster, step: Refresh): StoredRoster =>
  ({ body: { ...previous.body, version: step.version, at: step.at, prev: rosterHashSync(previous.body) }, signature: step.signature, ...(step.head === undefined ? {} : { head: step.head }) });
const isRefresh = (step: StoredStep): step is { refresh: Refresh } => 'refresh' in step;

/** The roster kept under `version`, whole: a refresh is rebuilt from the nearest whole roster before it. */
function materializeRoster(db: Database, roomId: string, version: number): StoredRoster | undefined {
  const base = db.query("SELECT version, body FROM room_roster_history WHERE room_id = ? AND version <= ? AND body NOT LIKE '{\"refresh\"%' ORDER BY version DESC LIMIT 1")
    .get(roomId, version) as { version: number; body: string } | null;
  if (!base) return undefined;
  let roster = JSON.parse(base.body) as StoredRoster;
  if (base.version === version) return roster;
  const rows = db.query('SELECT version, body FROM room_roster_history WHERE room_id = ? AND version > ? AND version <= ? ORDER BY version').all(roomId, base.version, version) as { version: number; body: string }[];
  for (const row of rows) {
    const step = JSON.parse(row.body) as StoredStep;
    roster = isRefresh(step) ? refreshed(roster, step.refresh) : step;
  }
  return roster.body.version === version ? roster : undefined;
}

/**
 * Keeps a newly published roster for the devices that missed it (`roster-chain`). A roster that only re-signs the one
 * before it (a host's periodic refresh) is kept as its version, time and signature. The oldest kept roster is always
 * kept whole, so every kept version can be rebuilt; versions past ROSTER_HISTORY_KEEP go.
 */
export function saveRosterHistory(db: Database, roomId: string, roster: StoredRoster, previous: StoredRoster | null) {
  if (previous && !db.query('SELECT 1 FROM room_roster_history WHERE room_id = ? AND version = ?').get(roomId, previous.body.version)) {
    // A room whose roster predates this history starts it with that roster.
    db.query('INSERT OR REPLACE INTO room_roster_history (room_id, version, body) VALUES (?,?,?)').run(roomId, previous.body.version, JSON.stringify(previous));
  }
  const step = { version: roster.body.version, at: roster.body.at, signature: roster.signature, ...(roster.head === undefined ? {} : { head: roster.head }) };
  const repeat = !!previous
    && !('transfer' in roster && (roster as { transfer?: unknown }).transfer !== undefined)
    && previous.body.version + 1 === roster.body.version
    && canonicalJson(refreshed(previous, step).body) === canonicalJson(roster.body);
  db.query('INSERT OR REPLACE INTO room_roster_history (room_id, version, body) VALUES (?,?,?)')
    .run(roomId, roster.body.version, JSON.stringify(repeat ? { refresh: step } : roster));
  const oldest = roster.body.version - ROSTER_HISTORY_KEEP + 1;
  if (!db.query('SELECT 1 FROM room_roster_history WHERE room_id = ? AND version < ? LIMIT 1').get(roomId, oldest)) return;
  const first = materializeRoster(db, roomId, oldest);
  if (first) db.query('UPDATE room_roster_history SET body = ? WHERE room_id = ? AND version = ?').run(JSON.stringify(first), roomId, oldest);
  db.query('DELETE FROM room_roster_history WHERE room_id = ? AND version < ?').run(roomId, oldest);
}

/**
 * Finds the newest kept version in `room_roster_history` self-signed directly by the host
 * (`body.by === undefined && body.tv === undefined`). Used by `roster-chain { fromHost: true }` so newcomers joining
 * while the host is offline (including after a `tv: 1` cross-member transfer followed by admin publishes) can anchor on
 * a standalone-verifiable host roster and walk every subsequent transfer and admin step consecutively.
 */
export function findLastHostRosterVersion(db: Database, roomId: string): number | undefined {
  const fullRows = db.query(
    "SELECT version, body FROM room_roster_history WHERE room_id = ? AND body NOT LIKE '{\"refresh\"%' ORDER BY version DESC",
  ).all(roomId) as { version: number; body: string }[];
  let hostBaseVersion: number | undefined;
  for (const row of fullRows) {
    const parsed = JSON.parse(row.body) as StoredRoster;
    if (parsed.body?.by === undefined && parsed.body?.tv === undefined) {
      hostBaseVersion = row.version;
      break;
    }
  }
  if (hostBaseVersion === undefined) return undefined;
  const nextNonRefresh = db.query(
    "SELECT version FROM room_roster_history WHERE room_id = ? AND version > ? AND body NOT LIKE '{\"refresh\"%' ORDER BY version ASC LIMIT 1",
  ).get(roomId, hostBaseVersion) as { version: number } | null;
  if (nextNonRefresh) return nextNonRefresh.version - 1;
  const latest = db.query('SELECT MAX(version) AS v FROM room_roster_history WHERE room_id = ?').get(roomId) as { v: number | null } | null;
  return latest?.v ?? hostBaseVersion;
}

/**
 * The kept rosters after version `since` (and the one under `since` itself, whole, with `include`), in order: at most
 * `maxSteps`, and no more than `maxBytes` once the first is in. `complete`: the answer reaches the newest kept version.
 */
export function listRosterChain(db: Database, roomId: string, since: number, options: { include?: boolean; maxSteps: number; maxBytes: number }) {
  const steps: ChainStep[] = [];
  let bytes = 0;
  if (options.include) {
    const anchor = materializeRoster(db, roomId, since);
    if (anchor) { steps.push({ roster: anchor }); bytes += JSON.stringify(anchor).length; }
  }
  const rows = db.query('SELECT version, body FROM room_roster_history WHERE room_id = ? AND version > ? ORDER BY version LIMIT ?').all(roomId, since, options.maxSteps + 1) as { version: number; body: string }[];
  let complete = true;
  for (const [i, row] of rows.entries()) {
    if (i >= options.maxSteps || (steps.length && bytes + row.body.length > options.maxBytes)) { complete = false; break; }
    const step = JSON.parse(row.body) as StoredStep;
    steps.push(isRefresh(step) ? { refresh: step.refresh } : { roster: step });
    bytes += row.body.length;
  }
  return { steps, complete };
}

/**
 * Certificates room devices signed for devices the room's roster does not list yet (`roster-delegate`), one per device,
 * kept for the roster they were made against: a new roster drops them all (they no longer verify against it).
 */
export function saveRoomDelegation(db: Database, roomId: string, deviceId: string, entry: unknown, updatedAt: number) {
  db.query('INSERT OR REPLACE INTO room_delegations (room_id, device_id, body, updated_at) VALUES (?,?,?,?)')
    .run(roomId, deviceId, JSON.stringify(entry), updatedAt);
}

export function listRoomDelegations<T = unknown>(db: Database, roomId: string): T[] {
  return (db.query('SELECT body FROM room_delegations WHERE room_id = ? ORDER BY device_id').all(roomId) as { body: string }[]).map(r => JSON.parse(r.body) as T);
}

/** Drops the certificates of devices that are no longer in the room under the key and member they certify. */
export function pruneRoomDelegations(db: Database, roomId: string, devices: readonly { id: string; publicKey: string; memberId: string }[]) {
  for (const row of db.query('SELECT device_id, body FROM room_delegations WHERE room_id = ?').all(roomId) as { device_id: string; body: string }[]) {
    const entry = JSON.parse(row.body) as { sign?: unknown; memberId?: unknown };
    if (!devices.some(d => d.id === row.device_id && d.publicKey === entry.sign && d.memberId === entry.memberId)) {
      db.query('DELETE FROM room_delegations WHERE room_id = ? AND device_id = ?').run(roomId, row.device_id);
    }
  }
}

export function clearRoomDelegations(db: Database, roomId: string) {
  db.query('DELETE FROM room_delegations WHERE room_id = ?').run(roomId);
}

/** Synchronous SHA-256 of canonicalized SignedCommand for use inside SQLite write transactions. */
export function computeCommandHashSync(signedCommand: unknown): string {
  return createHash('sha256').update(canonicalAuditJson(signedCommand), 'utf8').digest('hex');
}

/** Synchronous SHA-256 of the domain-separated room audit entry payload, byte-identical to WebCrypto `computeRoomAuditEntryHash`. */
export function computeRoomAuditEntryHashSync(entry: RoomAuditEntryInput, prevHash: string): string {
  return createHash('sha256').update(roomAuditHashPayload(entry, prevHash), 'utf8').digest('hex');
}

type RoomAuditRow = {
  seq: number;
  room_id: string;
  at: number;
  action: string;
  actor_member_id: string | null;
  actor_device_id: string;
  target_member_id: string | null;
  target_device_id: string | null;
  meta_json: string;
  cmd_hash: string;
  prev_hash: string;
  entry_hash: string;
};

type RoomAuditAnchorRow = {
  anchor_seq: number;
  anchor_hash: string;
  head_seq: number;
  head_hash: string;
};

function toRoomAuditEntry(row: RoomAuditRow): RoomAuditEntry {
  return {
    seq: row.seq,
    roomId: row.room_id,
    at: row.at,
    action: row.action as RoomAuditAction,
    actorMemberId: row.actor_member_id,
    actorDeviceId: row.actor_device_id,
    ...(row.target_member_id !== null ? { targetMemberId: row.target_member_id } : {}),
    ...(row.target_device_id !== null ? { targetDeviceId: row.target_device_id } : {}),
    meta: JSON.parse(row.meta_json) as RoomAuditMeta,
    cmdHash: row.cmd_hash,
    prevHash: row.prev_hash,
    entryHash: row.entry_hash,
  };
}

/**
 * Actions that can be hidden from non-host members (bridged via hash-only `redactedLinks`).
 * Every persisted row of these actions MUST carry a real 64-hex `cmdHash` over a client-signed
 * command so `redactedLinks` hashes cannot be brute-forced against a small candidate set.
 */
const HIDEABLE_AUDIT_ACTIONS: ReadonlySet<RoomAuditAction> = new Set([
  'member.request',
  'member.decline',
  'member.block',
  'invite.agent_mint',
  'invite.agent_redeem',
  'device.link',
]);
const HEX_64_RE = /^[a-f0-9]{64}$/;

/**
 * Appends one hash-chained metadata-only audit entry for a room and enforces the per-room rolling cap
 * (default `MAX_ROOM_AUDIT_ENTRIES = 10_000`), advancing `(anchor_seq, anchor_hash)` before deleting
 * oldest pruned rows so the remaining chain stays cryptographically verifiable.
 *
 * Call inside the same `BEGIN IMMEDIATE` transaction as the room mutation for atomicity.
 */
export function appendRoomAuditEntry(
  db: Database,
  input: Omit<RoomAuditEntryInput, 'seq'>,
  maxEntries: number = MAX_ROOM_AUDIT_ENTRIES,
): RoomAuditEntry {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw new Error(`Invalid maxEntries (${maxEntries}); must be a positive integer.`);
  }
  if (HIDEABLE_AUDIT_ACTIONS.has(input.action) && !HEX_64_RE.test(input.cmdHash)) {
    throw new Error(`Hideable room audit action '${input.action}' requires a 64-hex cmdHash.`);
  }
  const existing = db.query(
    'SELECT anchor_seq, anchor_hash, head_seq, head_hash FROM room_audit_anchors WHERE room_id = ?',
  ).get(input.roomId) as RoomAuditAnchorRow | null;

  let anchorSeq = existing?.anchor_seq ?? 0;
  let anchorHash = existing?.anchor_hash ?? ROOM_AUDIT_GENESIS_PREV_HASH;
  let headSeq = existing?.head_seq ?? 0;
  let headHash = existing?.head_hash ?? ROOM_AUDIT_GENESIS_PREV_HASH;

  if (!existing) {
    const tail = db.query(
      'SELECT seq, entry_hash FROM room_audit_log WHERE room_id = ? ORDER BY seq DESC LIMIT 1',
    ).get(input.roomId) as { seq: number; entry_hash: string } | null;
    if (tail) {
      headSeq = tail.seq;
      headHash = tail.entry_hash;
    }
  }

  const seq = headSeq + 1;
  const prevHash = headHash;
  const metaJson = canonicalAuditJson(input.meta);
  const canonicalMeta = JSON.parse(metaJson) as RoomAuditMeta;
  const entryInput: RoomAuditEntryInput = {
    seq,
    roomId: input.roomId,
    at: input.at,
    action: input.action,
    actorMemberId: input.actorMemberId ?? null,
    actorDeviceId: input.actorDeviceId,
    ...(input.targetMemberId !== undefined ? { targetMemberId: input.targetMemberId } : {}),
    ...(input.targetDeviceId !== undefined ? { targetDeviceId: input.targetDeviceId } : {}),
    meta: canonicalMeta,
    cmdHash: input.cmdHash,
  };
  const entryHash = computeRoomAuditEntryHashSync(entryInput, prevHash);

  db.query(
    `INSERT INTO room_audit_log (
      room_id, seq, at, action, actor_member_id, actor_device_id,
      target_member_id, target_device_id, meta_json, cmd_hash, prev_hash, entry_hash
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    entryInput.roomId,
    entryInput.seq,
    entryInput.at,
    entryInput.action,
    entryInput.actorMemberId,
    entryInput.actorDeviceId,
    entryInput.targetMemberId ?? null,
    entryInput.targetDeviceId ?? null,
    metaJson,
    entryInput.cmdHash,
    prevHash,
    entryHash,
  );

  // Enforce rolling per-room cap while advancing (anchor_seq, anchor_hash) to the newest pruned row.
  const cutoffSeq = seq - maxEntries;
  if (cutoffSeq > anchorSeq) {
    const pivot = db.query(
      'SELECT seq, entry_hash FROM room_audit_log WHERE room_id = ? AND seq <= ? ORDER BY seq DESC LIMIT 1',
    ).get(input.roomId, cutoffSeq) as { seq: number; entry_hash: string } | null;
    if (pivot) {
      anchorSeq = pivot.seq;
      anchorHash = pivot.entry_hash;
      db.query('DELETE FROM room_audit_log WHERE room_id = ? AND seq <= ?').run(input.roomId, anchorSeq);
    }
  }

  db.query(
    'INSERT OR REPLACE INTO room_audit_anchors (room_id, anchor_seq, anchor_hash, head_seq, head_hash) VALUES (?,?,?,?,?)',
  ).run(input.roomId, anchorSeq, anchorHash, seq, entryHash);

  return { ...entryInput, prevHash, entryHash };
}

/**
 * Builds a chained terminal lifecycle event (`room.close` / `room.expire`) against the room's current
 * head without writing rows that `retireRoom()` would immediately delete in the same transaction.
 */
export function buildTerminalRoomAuditEvent(
  db: Database,
  input: Omit<RoomAuditEntryInput, 'seq'>,
): RoomAuditEntry {
  const existing = db.query(
    'SELECT head_seq, head_hash FROM room_audit_anchors WHERE room_id = ?',
  ).get(input.roomId) as { head_seq: number; head_hash: string } | null;

  let headSeq = existing?.head_seq ?? 0;
  let headHash = existing?.head_hash ?? ROOM_AUDIT_GENESIS_PREV_HASH;
  if (!existing) {
    const tail = db.query(
      'SELECT seq, entry_hash FROM room_audit_log WHERE room_id = ? ORDER BY seq DESC LIMIT 1',
    ).get(input.roomId) as { seq: number; entry_hash: string } | null;
    if (tail) {
      headSeq = tail.seq;
      headHash = tail.entry_hash;
    }
  }

  const seq = headSeq + 1;
  const prevHash = headHash;
  const canonicalMeta = JSON.parse(canonicalAuditJson(input.meta)) as RoomAuditMeta;
  const entryInput: RoomAuditEntryInput = {
    seq,
    roomId: input.roomId,
    at: input.at,
    action: input.action,
    actorMemberId: input.actorMemberId ?? null,
    actorDeviceId: input.actorDeviceId,
    ...(input.targetMemberId !== undefined ? { targetMemberId: input.targetMemberId } : {}),
    ...(input.targetDeviceId !== undefined ? { targetDeviceId: input.targetDeviceId } : {}),
    meta: canonicalMeta,
    cmdHash: input.cmdHash,
  };
  const entryHash = computeRoomAuditEntryHashSync(entryInput, prevHash);
  return { ...entryInput, prevHash, entryHash };
}

/**
 * Lists hash-chained metadata audit entries for `roomId` with `seq > afterSeq`, clamped to `1..200`.
 *
 * Visibility enforcement (server-side, never delegated to the client):
 * - Host (`viewer.isHost === true`, or omitted for internal callers): full contiguous room chain.
 * - Non-host admitted human (`viewer.isHost === false`): waiting-room rows (`member.request`,
 *   `member.decline`, `member.block`) are excluded; `invite.agent_mint`, pending unapproved
 *   `invite.agent_redeem`, and pending unapproved `device.link` (`admitted: false`) rows are
 *   returned only for the calling member's own invites/devices. Hash-only `redactedLinks`
 *   (`{ seq, prevHash, entryHash }`) bridge omitted rows between `afterSeq` and the last returned
 *   entry so members can still verify full chain continuity and catch un-rechained deletions.
 */
export function listRoomAuditEntries(
  db: Database,
  roomId: string,
  options: { afterSeq?: number; limit?: number; viewer?: { isHost: boolean; memberId: string } } = {},
): RoomAuditListResult {
  const afterSeq = options.afterSeq ?? 0;
  const rawLimit = options.limit ?? ROOM_AUDIT_DEFAULT_LIMIT;
  const limit = Math.max(ROOM_AUDIT_MIN_LIMIT, Math.min(ROOM_AUDIT_MAX_LIMIT, Math.trunc(rawLimit)));
  const isHost = options.viewer?.isHost ?? true;

  const anchor = db.query(
    'SELECT anchor_seq, anchor_hash, head_seq, head_hash FROM room_audit_anchors WHERE room_id = ?',
  ).get(roomId) as RoomAuditAnchorRow | null;

  if (isHost) {
    const rows = db.query(
      `SELECT seq, room_id, at, action, actor_member_id, actor_device_id,
              target_member_id, target_device_id, meta_json, cmd_hash, prev_hash, entry_hash
       FROM room_audit_log
       WHERE room_id = ? AND seq > ?
       ORDER BY seq ASC
       LIMIT ?`,
    ).all(roomId, afterSeq, limit) as RoomAuditRow[];

    return {
      roomId,
      visibility: 'host',
      entries: rows.map(toRoomAuditEntry),
      headSeq: anchor?.head_seq ?? 0,
      headHash: anchor?.head_hash ?? ROOM_AUDIT_GENESIS_PREV_HASH,
      anchorSeq: anchor?.anchor_seq ?? 0,
      anchorHash: anchor?.anchor_hash ?? ROOM_AUDIT_GENESIS_PREV_HASH,
    };
  }

  const memberId = options.viewer!.memberId;
  const visibilityFilter = `
    action NOT IN ('member.request', 'member.decline', 'member.block')
    AND (action != 'invite.agent_mint' OR actor_member_id = ?)
    AND (action != 'invite.agent_redeem' OR actor_member_id IS NOT NULL OR json_extract(meta_json, '$.operatorId') = ?)
    AND (action != 'device.link' OR json_extract(meta_json, '$.admitted') = 1 OR actor_member_id = ?)
  `;

  const visibleHead = db.query(
    `SELECT seq, entry_hash
     FROM room_audit_log
     WHERE room_id = ? AND (${visibilityFilter})
     ORDER BY seq DESC
     LIMIT 1`,
  ).get(roomId, memberId, memberId, memberId) as { seq: number; entry_hash: string } | null;

  const entries: RoomAuditEntry[] = [];
  const redactedLinks: RoomAuditRedactedLink[] = [];

  // Count both visible entries and hash-only redactedLinks toward `limit` so a single page never
  // exceeds `limit` items (<= 200), and never expose hidden tail rows past `visibleHead.seq`.
  if (visibleHead && afterSeq < visibleHead.seq) {
    const pageRows = db.query(
      `SELECT seq, room_id, at, action, actor_member_id, actor_device_id,
              target_member_id, target_device_id, meta_json, cmd_hash, prev_hash, entry_hash,
              (${visibilityFilter}) AS is_visible
       FROM room_audit_log
       WHERE room_id = ? AND seq > ? AND seq <= ?
       ORDER BY seq ASC
       LIMIT ?`,
    ).all(memberId, memberId, memberId, roomId, afterSeq, visibleHead.seq, limit) as (RoomAuditRow & { is_visible: number })[];

    for (const row of pageRows) {
      if (row.is_visible) {
        entries.push(toRoomAuditEntry(row));
      } else {
        redactedLinks.push({ seq: row.seq, prevHash: row.prev_hash, entryHash: row.entry_hash });
      }
    }
  }

  return {
    roomId,
    visibility: 'member',
    entries,
    redactedLinks,
    headSeq: visibleHead?.seq ?? 0,
    headHash: visibleHead?.entry_hash ?? ROOM_AUDIT_GENESIS_PREV_HASH,
    anchorSeq: anchor?.anchor_seq ?? 0,
    anchorHash: anchor?.anchor_hash ?? ROOM_AUDIT_GENESIS_PREV_HASH,
  };
}

function syncRoomDevices(
  db: Database,
  roomId: string,
  ownerId: string | null,
  members: { id: string; role?: 'human' | 'agent' }[],
  devices: { id: string; memberId: string; enc?: string; encVersion?: number; encSig?: string; wakeable?: true }[],
  retiredOverride?: { id: string; memberId: string; role?: 'human' | 'agent' }[],
  withRelayColumns = true,
) {
  db.query('DELETE FROM room_devices WHERE room_id=?').run(roomId);
  const humanMembers = new Set(members.filter(m => (m.role ?? 'human') === 'human').map(m => m.id));
  if (withRelayColumns) {
    const insert = db.query(
      'INSERT OR REPLACE INTO room_devices (room_id, device_id, member_id, is_human, is_host, retired, enc, enc_version, enc_sig, wakeable) VALUES (?,?,?,?,?,?,?,?,?,?)',
    );
    for (const d of devices) {
      if (!d || typeof d.id !== 'string' || typeof d.memberId !== 'string') continue;
      insert.run(
        roomId, d.id, d.memberId, humanMembers.has(d.memberId) ? 1 : 0, ownerId !== null && d.memberId === ownerId ? 1 : 0, 0,
        d.enc ?? null, d.encVersion ?? null, d.encSig ?? null, d.wakeable ? 1 : 0,
      );
    }
    const retired = retiredOverride ?? (db.query(
      'SELECT device_id AS id, member_id AS memberId, role FROM retired_devices WHERE room_id = ?',
    ).all(roomId) as { id: string; memberId: string; role: string | null }[]).map(r => ({
      id: r.id,
      memberId: r.memberId,
      ...(r.role === 'human' || r.role === 'agent' ? { role: r.role as 'human' | 'agent' } : {}),
    }));
    for (const d of retired) {
      if (!d || typeof d.id !== 'string' || typeof d.memberId !== 'string') continue;
      insert.run(roomId, d.id, d.memberId, (d.role ?? 'human') === 'human' ? 1 : 0, ownerId !== null && d.memberId === ownerId ? 1 : 0, 1, null, null, null, 0);
    }
    return;
  }
  const insert = db.query('INSERT OR REPLACE INTO room_devices (room_id, device_id, member_id, is_human, is_host, retired) VALUES (?,?,?,?,?,?)');
  for (const d of devices) {
    if (!d || typeof d.id !== 'string' || typeof d.memberId !== 'string') continue;
    insert.run(roomId, d.id, d.memberId, humanMembers.has(d.memberId) ? 1 : 0, ownerId !== null && d.memberId === ownerId ? 1 : 0, 0);
  }
  const retired = retiredOverride ?? (db.query(
    'SELECT device_id AS id, member_id AS memberId, role FROM retired_devices WHERE room_id = ?'
  ).all(roomId) as { id: string; memberId: string; role: string | null }[]).map(r => ({
    id: r.id,
    memberId: r.memberId,
    ...(r.role === 'human' || r.role === 'agent' ? { role: r.role as 'human' | 'agent' } : {}),
  }));
  for (const d of retired) {
    if (!d || typeof d.id !== 'string' || typeof d.memberId !== 'string') continue;
    insert.run(roomId, d.id, d.memberId, (d.role ?? 'human') === 'human' ? 1 : 0, ownerId !== null && d.memberId === ownerId ? 1 : 0, 1);
  }
}

/** Backfills indexed metadata columns and `room_devices` for one legacy room row without altering its stored JSON body. */
function indexRoomBody(db: Database, id: string, body: string) {
  const parsed = JSON.parse(body) as Partial<StoredRoomProjection>;
  const ownerId = typeof parsed.ownerId === 'string' ? parsed.ownerId : null;
  const ownerPerson = typeof parsed.ownerPerson === 'string' ? parsed.ownerPerson : null;
  const title = typeof parsed.title === 'string' ? parsed.title : '';
  const members = Array.isArray(parsed.members) ? parsed.members : [];
  const devices = Array.isArray(parsed.devices) ? parsed.devices : [];
  const retired = Array.isArray(parsed.retired) ? parsed.retired : [];
  db.query('UPDATE rooms SET owner_id=?, owner_person=?, title=?, member_count=?, device_count=?, meta_version=? WHERE id=?')
    .run(ownerId, ownerPerson, title, members.length, devices.length, ROOM_META_VERSION, id);
  syncRoomDevices(db, id, ownerId, members, devices, retired, false);
}

/** Persists a room and keeps its indexed metadata columns and (when membership/devices changed) `room_devices` in sync. */
export function saveRoom<T extends StoredRoomProjection>(db: Database, room: T, syncDevices = true) {
  const stored = room.retired !== undefined ? (({ retired: _retired, ...rest }) => rest)(room) : room;
  db.query(
    'INSERT OR REPLACE INTO rooms (id, body, owner_id, owner_person, title, member_count, device_count, meta_version) VALUES (?,?,?,?,?,?,?,?)'
  ).run(room.id, JSON.stringify(stored), room.ownerId, room.ownerPerson ?? null, room.title, room.members.length, room.devices.length, ROOM_META_VERSION);
  if (syncDevices) syncRoomDevices(db, room.id, room.ownerId, room.members, room.devices);
}

/** Version 0 -> 1: create base tables, add indexed `rooms` metadata columns, indexes, and backfill legacy rows. */
function migrateToV1(db: Database, now: number) {
  db.exec(`CREATE TABLE IF NOT EXISTS rooms (
      id TEXT PRIMARY KEY, body TEXT NOT NULL,
      owner_id TEXT, owner_person TEXT, title TEXT, member_count INTEGER, device_count INTEGER, meta_version INTEGER
    );
    CREATE TABLE IF NOT EXISTS room_devices (
      room_id TEXT NOT NULL, device_id TEXT NOT NULL, member_id TEXT NOT NULL,
      is_human INTEGER NOT NULL, is_host INTEGER NOT NULL, retired INTEGER NOT NULL,
      PRIMARY KEY (room_id, device_id, retired)
    );
    CREATE TABLE IF NOT EXISTS receipts (device TEXT, id TEXT, body TEXT, result TEXT, at INTEGER, PRIMARY KEY(device,id));
    CREATE TABLE IF NOT EXISTS avatars (room TEXT, member TEXT, hash TEXT, type TEXT, bytes BLOB, PRIMARY KEY(room,member));
    CREATE TABLE IF NOT EXISTS room_activity (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS closed_rooms (id TEXT PRIMARY KEY, reason TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS service_state (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS creation_invites (id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, uses INTEGER NOT NULL,
      remaining INTEGER NOT NULL, expires_at INTEGER NOT NULL, note TEXT NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER);
    CREATE TABLE IF NOT EXISTS beta_admissions (device TEXT PRIMARY KEY, person TEXT NOT NULL, admitted_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS beta_revocations (device TEXT PRIMARY KEY, person TEXT NOT NULL, revoked_at INTEGER NOT NULL);`);
  const columns = new Set((db.query('PRAGMA table_info(rooms)').all() as { name: string }[]).map(c => c.name));
  for (const [name, type] of [
    ['owner_id', 'TEXT'], ['owner_person', 'TEXT'], ['title', 'TEXT'],
    ['member_count', 'INTEGER'], ['device_count', 'INTEGER'], ['meta_version', 'INTEGER'],
  ] as const) {
    if (!columns.has(name)) db.exec(`ALTER TABLE rooms ADD COLUMN ${name} ${type}`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS beta_admissions_person ON beta_admissions(person);
    CREATE INDEX IF NOT EXISTS rooms_owner_person ON rooms(owner_person);
    CREATE INDEX IF NOT EXISTS rooms_unindexed ON rooms(id) WHERE meta_version IS NULL OR meta_version < 1;
    CREATE INDEX IF NOT EXISTS room_devices_device ON room_devices(device_id, retired, is_host);
    CREATE INDEX IF NOT EXISTS room_devices_member ON room_devices(room_id, member_id, retired);
    CREATE INDEX IF NOT EXISTS room_devices_active_host ON room_devices(is_host, is_human, retired);
    CREATE INDEX IF NOT EXISTS room_activity_at ON room_activity(at);
    CREATE INDEX IF NOT EXISTS receipts_at ON receipts(at);`);
  // Rooms from before idle expiry get a full idle window, and legacy rows are indexed once.
  const needsActivity = !!db.query('SELECT 1 FROM rooms r LEFT JOIN room_activity a ON a.id = r.id WHERE a.id IS NULL LIMIT 1').get();
  if (needsActivity) db.query('INSERT OR IGNORE INTO room_activity (id, at) SELECT id, ? FROM rooms').run(now);
  const rows = db.query('SELECT id, body FROM rooms WHERE meta_version IS NULL OR meta_version < ?').all(ROOM_META_VERSION) as { id: string; body: string }[];
  for (const row of rows) indexRoomBody(db, row.id, row.body);
  db.exec('PRAGMA user_version = 1');
}

/** Version 1 -> 2: create `retired_devices` (and ensure `beta_revocations`) and move legacy `room.retired` JSON entries out of `rooms.body`. */
function migrateToV2(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS beta_revocations (device TEXT PRIMARY KEY, person TEXT NOT NULL, revoked_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS retired_devices (
      room_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      public_key TEXT NOT NULL,
      member_id TEXT NOT NULL,
      role TEXT,
      retired_at INTEGER,
      revoked INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (room_id, device_id)
    );
    CREATE INDEX IF NOT EXISTS retired_devices_room ON retired_devices(room_id, retired_at);`);
  const insert = db.query(
    'INSERT OR IGNORE INTO retired_devices (room_id, device_id, public_key, member_id, role, retired_at, revoked) VALUES (?,?,?,?,?,?,?)'
  );
  const rows = db.query('SELECT id, body FROM rooms').all() as { id: string; body: string }[];
  for (const row of rows) {
    const parsed = JSON.parse(row.body) as Partial<StoredRoomProjection> & Record<string, unknown>;
    if (!Array.isArray(parsed.retired)) continue;
    const devices = Array.isArray(parsed.devices) ? parsed.devices : [];
    const members = Array.isArray(parsed.members) ? parsed.members : [];
    const ownerId = typeof parsed.ownerId === 'string' ? parsed.ownerId : null;
    const activeIds = new Set(devices.map(d => d?.id).filter((x): x is string => typeof x === 'string'));
    for (const d of parsed.retired) {
      if (!d || typeof d.id !== 'string' || typeof d.publicKey !== 'string' || typeof d.memberId !== 'string') continue;
      if (activeIds.has(d.id)) continue;
      const role = d.role === 'human' || d.role === 'agent' ? d.role : null;
      const retiredAt = typeof d.retiredAt === 'number' && Number.isSafeInteger(d.retiredAt) ? d.retiredAt : null;
      insert.run(row.id, d.id, d.publicKey, d.memberId, role, retiredAt, d.revoked ? 1 : 0);
    }
    delete parsed.retired;
    db.query('UPDATE rooms SET body = ? WHERE id = ?').run(JSON.stringify(parsed), row.id);
    syncRoomDevices(db, row.id, ownerId, members, devices, undefined, false);
  }
  db.exec('PRAGMA user_version = 2');
}

/** Version 2 -> 3: persist device encryption/wake columns on `room_devices` and add `room_rosters` for host-signed rosters. */
function migrateToV3(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS room_rosters (
    room_id TEXT PRIMARY KEY,
    version INTEGER NOT NULL,
    body TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );`);
  const columns = new Set((db.query('PRAGMA table_info(room_devices)').all() as { name: string }[]).map(c => c.name));
  for (const [name, type] of [
    ['enc', 'TEXT'],
    ['enc_version', 'INTEGER'],
    ['enc_sig', 'TEXT'],
    ['wakeable', 'INTEGER NOT NULL DEFAULT 0'],
  ] as const) {
    if (!columns.has(name)) db.exec(`ALTER TABLE room_devices ADD COLUMN ${name} ${type}`);
  }
  db.exec('PRAGMA user_version = 3');
}

/**
 * Additive schema extension on v3: creates `room_audit_log` and `room_audit_anchors` without bumping
 * `PRAGMA user_version` past 3, so `deploy-browser-remote.sh` automatic rollback to a previous v3
 * release stays 100% compatible with zero downtime and no manual backup restore.
 */
function ensureRoomAuditTables(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS room_audit_log (
    room_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    at INTEGER NOT NULL,
    action TEXT NOT NULL,
    actor_member_id TEXT,
    actor_device_id TEXT NOT NULL,
    target_member_id TEXT,
    target_device_id TEXT,
    meta_json TEXT NOT NULL,
    cmd_hash TEXT NOT NULL,
    prev_hash TEXT NOT NULL,
    entry_hash TEXT NOT NULL,
    PRIMARY KEY (room_id, seq)
  );
  CREATE TABLE IF NOT EXISTS room_audit_anchors (
    room_id TEXT PRIMARY KEY,
    anchor_seq INTEGER NOT NULL DEFAULT 0,
    anchor_hash TEXT NOT NULL DEFAULT '',
    head_seq INTEGER NOT NULL DEFAULT 0,
    head_hash TEXT NOT NULL DEFAULT ''
  );`);
}

/**
 * Additive on v3 like the audit log: `room_delegations` holds the certificates of `roster-delegate`. A previous v3 release
 * opens the database and ignores the table (and retires rooms without it: see sweepOrphanRoomDelegations).
 */
function ensureRoomDelegationTable(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS room_delegations (
    room_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    body TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (room_id, device_id)
  );`);
}

/**
 * Additive on v3 like `room_delegations`: `room_roster_history` keeps the rosters between versions (saveRosterHistory),
 * started with each room's current roster. A previous v3 release opens the database and ignores the table.
 */
function ensureRosterHistoryTable(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS room_roster_history (
    room_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (room_id, version)
  );`);
  db.exec('INSERT OR IGNORE INTO room_roster_history (room_id, version, body) SELECT room_id, version, body FROM room_rosters');
}

function hasRosterHistoryTable(db: Database): boolean {
  return !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'room_roster_history'").get();
}

function sweepOrphanRosterHistory(db: Database) {
  if (!db.query('SELECT 1 FROM room_roster_history WHERE NOT EXISTS (SELECT 1 FROM rooms WHERE rooms.id = room_roster_history.room_id) LIMIT 1').get()) return;
  db.transaction(() => {
    db.query('DELETE FROM room_roster_history WHERE NOT EXISTS (SELECT 1 FROM rooms WHERE rooms.id = room_roster_history.room_id)').run();
  }).immediate();
}

function hasRoomDelegationTable(db: Database): boolean {
  return !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'room_delegations'").get();
}

function sweepOrphanRoomDelegations(db: Database) {
  if (!db.query('SELECT 1 FROM room_delegations WHERE NOT EXISTS (SELECT 1 FROM rooms WHERE rooms.id = room_delegations.room_id) LIMIT 1').get()) return;
  db.transaction(() => {
    db.query('DELETE FROM room_delegations WHERE NOT EXISTS (SELECT 1 FROM rooms WHERE rooms.id = room_delegations.room_id)').run();
  }).immediate();
}

function hasRoomAuditTables(db: Database): boolean {
  const rows = db.query(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('room_audit_log', 'room_audit_anchors')",
  ).all() as { name: string }[];
  return rows.length === 2;
}

/**
 * If a previous v3 release retired a room while rolled back (before it knew about `room_audit_log`),
 * sweep any orphaned audit rows for rooms no longer in `rooms`. Performs zero writes when clean.
 */
function sweepOrphanRoomAuditRows(db: Database) {
  const hasOrphanLog = !!db.query(
    'SELECT 1 FROM room_audit_log WHERE NOT EXISTS (SELECT 1 FROM rooms WHERE rooms.id = room_audit_log.room_id) LIMIT 1',
  ).get();
  const hasOrphanAnchor = !!db.query(
    'SELECT 1 FROM room_audit_anchors WHERE NOT EXISTS (SELECT 1 FROM rooms WHERE rooms.id = room_audit_anchors.room_id) LIMIT 1',
  ).get();
  if (!hasOrphanLog && !hasOrphanAnchor) return;
  db.transaction(() => {
    if (hasOrphanLog) {
      db.query('DELETE FROM room_audit_log WHERE NOT EXISTS (SELECT 1 FROM rooms WHERE rooms.id = room_audit_log.room_id)').run();
    }
    if (hasOrphanAnchor) {
      db.query('DELETE FROM room_audit_anchors WHERE NOT EXISTS (SELECT 1 FROM rooms WHERE rooms.id = room_audit_anchors.room_id)').run();
    }
  }).immediate();
}

/**
 * Paid plans' tables (billing.ts), additive on schema v3 like the audit log: created with `CREATE TABLE IF NOT EXISTS` and
 * no `PRAGMA user_version` bump, so a previous v3 release still opens the database and simply ignores them.
 * - `room_owners`: the person who created each room and, while a paid plan takes it, the account that owns it. A room
 *   with no account is adoptable by `claim_account`, the account that let it go, or, when no account ever let it go, by
 *   the account its creator links. `used_at` keeps a room's last real use while the service holds its activity fresh
 *   for a plan that keeps it (keepRoomsActive), so the operator's listing stays true. `released_at` is when a room was
 *   first let go since it was last used: its idle days count from then, however often it is let go again.
 * - `billing_statements`: the latest verified entitlement statement per account, with its `version`, so a restart
 *   never takes an older one back. `idle_floor` is when free idle counting may start for the account's rooms (ms).
 * - `billing_people`: the device each human member was admitted with (or created the room with). It is who the member
 *   is when the people across an account's rooms are counted, and it never changes with the member's later devices.
 */
export function ensureBillingTables(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS room_owners (
    room_id TEXT PRIMARY KEY,
    person TEXT NOT NULL,
    account TEXT,
    since INTEGER NOT NULL,
    used_at INTEGER,
    released_at INTEGER,
    claim_account TEXT
  );
  CREATE INDEX IF NOT EXISTS room_owners_account ON room_owners(account);
  CREATE INDEX IF NOT EXISTS room_owners_claim ON room_owners(claim_account);
  CREATE INDEX IF NOT EXISTS room_owners_person ON room_owners(person);
  CREATE TABLE IF NOT EXISTS billing_statements (
    account TEXT PRIMARY KEY,
    version INTEGER NOT NULL,
    plan TEXT NOT NULL,
    status TEXT NOT NULL,
    limits TEXT NOT NULL,
    period_end INTEGER,
    grace_until INTEGER,
    issued_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    refresh_after INTEGER NOT NULL,
    idle_floor INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS billing_statements_refresh ON billing_statements(refresh_after);
  CREATE TABLE IF NOT EXISTS billing_people (
    room_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    PRIMARY KEY (room_id, member_id)
  );
  CREATE INDEX IF NOT EXISTS billing_people_device ON billing_people(device_id);`);
}

export const BILLING_TABLES = ['room_owners', 'billing_statements', 'billing_people'] as const;
export function hasBillingTables(db: Database): boolean {
  const rows = db.query(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${BILLING_TABLES.map(() => '?').join(',')})`,
  ).all(...BILLING_TABLES) as { name: string }[];
  return rows.length === BILLING_TABLES.length;
}

/** Columns added to `room_owners` after its first version; a database from that version gains them (reads only when it has them). */
export function ensureBillingColumns(db: Database) {
  const columns = new Set((db.query('PRAGMA table_info(room_owners)').all() as { name: string }[]).map(c => c.name));
  const missing = [['used_at', 'INTEGER'], ['released_at', 'INTEGER'], ['claim_account', 'TEXT']].filter(([name]) => !columns.has(name));
  if (!missing.length) return;
  db.transaction(() => {
    for (const [name, type] of missing) db.exec(`ALTER TABLE room_owners ADD COLUMN ${name} ${type}`);
    db.exec('CREATE INDEX IF NOT EXISTS room_owners_claim ON room_owners(claim_account)');
  }).immediate();
}

/** Billing rows of rooms a previous release removed (it doesn't know these tables). Performs zero writes when clean. */
function sweepOrphanBillingRows(db: Database) {
  const orphanOwner = !!db.query('SELECT 1 FROM room_owners WHERE NOT EXISTS (SELECT 1 FROM rooms WHERE rooms.id = room_owners.room_id) LIMIT 1').get();
  const orphanPerson = !!db.query('SELECT 1 FROM billing_people WHERE NOT EXISTS (SELECT 1 FROM rooms WHERE rooms.id = billing_people.room_id) LIMIT 1').get();
  if (!orphanOwner && !orphanPerson) return;
  db.transaction(() => {
    db.query('DELETE FROM room_owners WHERE NOT EXISTS (SELECT 1 FROM rooms WHERE rooms.id = room_owners.room_id)').run();
    db.query('DELETE FROM billing_people WHERE NOT EXISTS (SELECT 1 FROM rooms WHERE rooms.id = billing_people.room_id)').run();
  }).immediate();
}

/**
 * Moves rooms' activity up to `now`, keeping their last real use in `room_owners.used_at`. For rooms a plan keeps from
 * idle removal: any release, or this one with billing off, then sees them as recently used and gives them a whole idle
 * period. Also used when a room stops being owned, so its idle days count from then. Call inside a write transaction.
 */
export function keepRoomsActive(db: Database, roomIds: Iterable<string>, now: number) {
  const remember = db.query('UPDATE room_owners SET used_at = COALESCE(used_at, (SELECT at FROM room_activity WHERE id = ?)) WHERE room_id = ?');
  const bump = db.query('UPDATE room_activity SET at = ? WHERE id = ? AND at < ?');
  for (const id of roomIds) { remember.run(id, id); bump.run(now, id, now); }
}

/** A room was really used (room_activity written by its devices): its activity is its own again, and a later release starts afresh. */
export function roomUsed(db: Database, roomId: string) {
  db.query('UPDATE room_owners SET used_at = NULL, released_at = NULL WHERE room_id = ? AND (used_at IS NOT NULL OR released_at IS NOT NULL)').run(roomId);
}

/**
 * Rooms stop being kept by a plan (a downgrade's extras, a swap, a deleted account, a transfer to no one): their idle
 * days count from now. Only the first time since each was last used: a room let go again without being opened keeps
 * the deadline it had, so letting rooms go and taking them back never keeps them alive.
 */
export function letRoomsGo(db: Database, roomIds: Iterable<string>, now: number) {
  const first = db.query('SELECT 1 FROM room_owners WHERE room_id = ? AND released_at IS NULL');
  const mark = db.query('UPDATE room_owners SET released_at = ? WHERE room_id = ?');
  for (const id of roomIds) {
    if (!first.get(id)) continue;
    keepRoomsActive(db, [id], now);
    mark.run(now, id);
  }
}

/** Whether a room's activity is one keepRoomsActive moved up, not a real use (so a real use must be written over it). */
export function activityKept(db: Database, roomId: string): boolean {
  return !!db.query('SELECT 1 FROM room_owners WHERE room_id = ? AND used_at IS NOT NULL').get(roomId);
}

/**
 * A deleted account (`account-purged`): its rooms are owned by nobody from now (their idle days count from now, not
 * from their last use), and its statement goes. The creator person stays, so the person's next account can adopt them.
 */
export function releaseAccount(db: Database, account: string, now: number) {
  const rooms = (db.query('SELECT room_id FROM room_owners WHERE account = ?').all(account) as { room_id: string }[]).map(row => row.room_id);
  letRoomsGo(db, rooms, now);
  db.query('UPDATE room_owners SET account = NULL, since = ? WHERE account = ?').run(now, account);
  // Rooms it let go earlier fall back to their creator person too.
  db.query('UPDATE room_owners SET claim_account = NULL WHERE claim_account = ?').run(account);
  db.query('DELETE FROM billing_statements WHERE account = ?').run(account);
}

/**
 * Copies the admission database to `<path>.pre-v<target>-from-v<current>.bak` (owner-only) before a schema migration. An
 * existing backup is never overwritten, so the copy taken from the original schema survives repeated starts. A failed backup stops
 * the migration: starting without a way back is the worse outcome.
 */
function backupBeforeMigration(db: Database, path: string, from: number) {
  const target = `${resolve(path)}.pre-v${CURRENT_SCHEMA_VERSION}-from-v${from}.bak`;
  try { if (statSync(target).isFile()) return; } catch { /* no backup yet */ }
  try {
    db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
    chmodSync(target, 0o600);
  } catch (error) {
    db.close();
    throw new Error(`Could not back up the admission database before migrating it from schema ${from}: ${(error as Error).message}. Free space or fix permissions, or restore from your own backup and start again.`);
  }
}

/**
 * Opens the admission store and runs any pending `PRAGMA user_version` schema migrations atomically inside
 * `BEGIN IMMEDIATE`. Refuses to open a database whose schema version is newer than this server supports.
 * Already-migrated databases perform zero writes and zero room-body scans on open.
 */
export function openAdmission(path: string, now = Date.now(), options: { backup?: boolean } = {}): Database {
  const db = new Database(path, { create: true });
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;');
  const version = (db.query('PRAGMA user_version').get() as { user_version: number }).user_version;
  if (version > CURRENT_SCHEMA_VERSION) {
    db.close();
    throw new Error(`Admission database schema version ${version} is newer than this server supports (max ${CURRENT_SCHEMA_VERSION}); refusing to open to avoid downgrade.`);
  }
  if (version < CURRENT_SCHEMA_VERSION) {
    // Schema migrations are one-way: an older server refuses a newer user_version. Before upgrading a database that
    // already holds rooms, keep a consistent copy (taken through this connection, so it includes the WAL) next to it.
    if (version >= 1 && options.backup !== false && path !== ':memory:') backupBeforeMigration(db, path, version);
    db.transaction(() => {
      if (version < 1) migrateToV1(db, now);
      if (version < 2) migrateToV2(db);
      if (version < 3) migrateToV3(db);
      ensureRoomAuditTables(db);
    }).immediate();
  } else if (!hasRoomAuditTables(db)) {
    db.transaction(() => {
      ensureRoomAuditTables(db);
    }).immediate();
  } else {
    sweepOrphanRoomAuditRows(db);
  }
  if (!hasRoomDelegationTable(db)) db.transaction(() => ensureRoomDelegationTable(db)).immediate();
  else sweepOrphanRoomDelegations(db);
  if (!hasRosterHistoryTable(db)) db.transaction(() => ensureRosterHistoryTable(db)).immediate();
  else sweepOrphanRosterHistory(db);
  if (!hasBillingTables(db)) db.transaction(() => ensureBillingTables(db)).immediate();
  else { ensureBillingColumns(db); sweepOrphanBillingRows(db); }
  return db;
}

/** Deletes a room and everything the service keeps for it, leaving only the record that it closed. */
export function retireRoom(db: Database, id: string, reason: ClosedReason, now = Date.now()): boolean {
  return db.transaction(() => {
    if (!db.query('SELECT 1 FROM rooms WHERE id=?').get(id)) return false;
    db.query('DELETE FROM rooms WHERE id=?').run(id);
    db.query('DELETE FROM room_devices WHERE room_id=?').run(id);
    db.query('DELETE FROM retired_devices WHERE room_id=?').run(id);
    db.query('DELETE FROM room_rosters WHERE room_id=?').run(id);
    db.query('DELETE FROM room_delegations WHERE room_id=?').run(id);
    db.query('DELETE FROM room_roster_history WHERE room_id=?').run(id);
    db.query('DELETE FROM room_audit_log WHERE room_id=?').run(id);
    db.query('DELETE FROM room_audit_anchors WHERE room_id=?').run(id);
    db.query('DELETE FROM avatars WHERE room=?').run(id);
    db.query('DELETE FROM room_activity WHERE id=?').run(id);
    db.query('DELETE FROM room_owners WHERE room_id=?').run(id);
    db.query('DELETE FROM billing_people WHERE room_id=?').run(id);
    db.query('INSERT OR REPLACE INTO closed_rooms (id, reason, at) VALUES (?,?,?)').run(id, reason, now);
    return true;
  }).immediate();
}

/**
 * `lastActiveAt` is the room's last real use. `keptByPlan`: its owner's paid plan keeps it from idle removal now.
 * `idleSince`, when the service moved the room's activity up (keepRoomsActive), is where its idle period counts from.
 */
export type RoomSummary = { id: string; title: string; members: number; devices: number; lastActiveAt: number | null; idleSince?: number; keptByPlan?: true };
type RoomSummaryRow = { id: string; title: string | null; member_count: number | null; device_count: number | null; body: string | null; at: number | null; idle_at?: number | null; kept?: number | null };
function toRoomSummary(row: RoomSummaryRow): RoomSummary {
  const kept = { ...(row.idle_at != null && row.idle_at !== row.at ? { idleSince: row.idle_at } : {}), ...(row.kept ? { keptByPlan: true as const } : {}) };
  if (row.body !== null) {
    const room = JSON.parse(row.body) as { title?: string; members?: unknown[]; devices?: unknown[] };
    return { id: row.id, title: room.title ?? '', members: room.members?.length ?? 0, devices: room.devices?.length ?? 0, lastActiveAt: row.at, ...kept };
  }
  return { id: row.id, title: row.title ?? '', members: row.member_count ?? 0, devices: row.device_count ?? 0, lastActiveAt: row.at, ...kept };
}
/**
 * A room's last use: its activity, or the real use kept aside while a plan keeps the room active (keepRoomsActive). A
 * database a previous release opened may lack the billing tables until this release opens it.
 */
const lastUse = (db: Database, now: number) => hasBillingTables(db) ? {
  // Kept: an owner whose valid statement keeps rooms from idle removal (billing.ts, exemptUntil).
  at: `COALESCE(o.used_at, a.at) AS at, a.at AS idle_at, (o.account IS NOT NULL AND s.account IS NOT NULL AND json_extract(s.limits, '$.room_idle_days') IS NULL
    AND s.expires_at > ${Math.floor(now)} AND NOT (s.status = 'past_due' AND s.grace_until IS NOT NULL AND s.grace_until <= ${Math.floor(now)})) AS kept`,
  join: 'LEFT JOIN room_owners o ON o.room_id = r.id LEFT JOIN billing_statements s ON s.account = o.account',
} : { at: 'a.at', join: '' };
/** Rooms for the operator: no member names, keys or requests. Reads indexed columns without parsing room JSON. */
export function listRooms(db: Database, now = Date.now()): RoomSummary[] {
  const use = lastUse(db, now);
  const rows = db.query(
    `SELECT r.id, r.title, r.member_count, r.device_count, CASE WHEN r.meta_version >= ? THEN NULL ELSE r.body END AS body, ${use.at} FROM rooms r LEFT JOIN room_activity a ON a.id = r.id ${use.join} ORDER BY at`
  ).all(ROOM_META_VERSION) as RoomSummaryRow[];
  return rows.map(toRoomSummary);
}
/** Single-room summary lookup for operator commands without scanning every room. */
export function getRoomSummary(db: Database, id: string, now = Date.now()): RoomSummary | null {
  const use = lastUse(db, now);
  const row = db.query(
    `SELECT r.id, r.title, r.member_count, r.device_count, CASE WHEN r.meta_version >= ? THEN NULL ELSE r.body END AS body, ${use.at} FROM rooms r LEFT JOIN room_activity a ON a.id = r.id ${use.join} WHERE r.id = ?`
  ).get(ROOM_META_VERSION, id) as RoomSummaryRow | null;
  return row ? toRoomSummary(row) : null;
}

/** Opaque client-encrypted Account Vault row stored in `account_vaults`. */
export type StoredAccountVault = {
  accountId: string;
  version: number;
  ciphertext: string;
  iv: string;
  slotsJson: string;
  adkPublicKey: string;
  updatedAt: number;
};

/** Additive tables for Account Vault storage and account-linked devices (safe for older releases). */
export function ensureAccountVaultTables(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS account_vaults (
      account_id TEXT PRIMARY KEY,
      version INTEGER NOT NULL,
      ciphertext TEXT NOT NULL,
      iv TEXT NOT NULL,
      slots_json TEXT NOT NULL,
      adk_public_key TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS account_devices (
      account_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      linked_at INTEGER NOT NULL,
      PRIMARY KEY (account_id, device_id)
    );
    CREATE INDEX IF NOT EXISTS account_devices_device ON account_devices(device_id);`);
}

export function getAccountVault(db: Database, accountId: string): StoredAccountVault | null {
  const row = db.query(
    'SELECT account_id, version, ciphertext, iv, slots_json, adk_public_key, updated_at FROM account_vaults WHERE account_id=?'
  ).get(accountId) as {
    account_id: string; version: number; ciphertext: string; iv: string; slots_json: string; adk_public_key: string; updated_at: number;
  } | null;
  if (!row) return null;
  return {
    accountId: row.account_id,
    version: row.version,
    ciphertext: row.ciphertext,
    iv: row.iv,
    slotsJson: row.slots_json,
    adkPublicKey: row.adk_public_key,
    updatedAt: row.updated_at,
  };
}

/**
 * Atomically writes or updates an account's encrypted vault with optimistic concurrency (`expectedVersion`).
 * Returns `{ ok: true, version }` on success or `{ ok: false, currentVersion }` on version mismatch.
 */
export function putAccountVault(
  db: Database,
  input: { accountId: string; expectedVersion: number; ciphertext: string; iv: string; slotsJson: string; adkPublicKey: string; updatedAt: number },
): { ok: true; version: number } | { ok: false; currentVersion: number } {
  const existing = db.query('SELECT version FROM account_vaults WHERE account_id=?').get(input.accountId) as { version: number } | null;
  const currentVersion = existing?.version ?? 0;
  if (input.expectedVersion !== currentVersion) {
    return { ok: false, currentVersion };
  }
  const nextVersion = currentVersion + 1;
  db.query(
    `INSERT INTO account_vaults (account_id, version, ciphertext, iv, slots_json, adk_public_key, updated_at)
     VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(account_id) DO UPDATE SET
       version=excluded.version,
       ciphertext=excluded.ciphertext,
       iv=excluded.iv,
       slots_json=excluded.slots_json,
       adk_public_key=excluded.adk_public_key,
       updated_at=excluded.updated_at`
  ).run(input.accountId, nextVersion, input.ciphertext, input.iv, input.slotsJson, input.adkPublicKey, input.updatedAt);
  return { ok: true, version: nextVersion };
}

export function deleteAccountVault(db: Database, accountId: string): void {
  db.query('DELETE FROM account_vaults WHERE account_id=?').run(accountId);
}

export function recordAccountDevice(db: Database, accountId: string, deviceId: string, linkedAt: number): void {
  db.query(
    'INSERT INTO account_devices (account_id, device_id, linked_at) VALUES (?,?,?) ON CONFLICT(account_id, device_id) DO UPDATE SET linked_at=excluded.linked_at'
  ).run(accountId, deviceId, linkedAt);
}

export function listAccountDevices(db: Database, accountId: string): string[] {
  const rows = db.query('SELECT device_id FROM account_devices WHERE account_id=? ORDER BY linked_at ASC').all(accountId) as { device_id: string }[];
  return rows.map(r => r.device_id);
}

export function removeAccountDevice(db: Database, accountId: string, deviceId: string): void {
  db.query('DELETE FROM account_devices WHERE account_id=? AND device_id=?').run(accountId, deviceId);
}

export function clearAccountDevices(db: Database, accountId: string): void {
  db.query('DELETE FROM account_devices WHERE account_id=?').run(accountId);
}

/**
 * Returns distinct active human `(roomId, memberId)` pairs where any device in `deviceIds` is currently admitted
 * (`is_human = 1 AND retired = 0`), optionally restricted to `roomIds`.
 */
export function listAccountHumanRoomMemberships(
  db: Database,
  deviceIds: readonly string[],
  roomIds?: readonly string[],
): { roomId: string; memberId: string }[] {
  const uniqueDevices = [...new Set(deviceIds.filter(d => typeof d === 'string' && d.length > 0))];
  if (!uniqueDevices.length) return [];
  const hasTable = db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='room_devices' LIMIT 1").get();
  if (!hasTable) return [];
  const devPlaceholders = uniqueDevices.map(() => '?').join(',');
  if (roomIds && roomIds.length > 0) {
    const uniqueRooms = [...new Set(roomIds.filter(r => typeof r === 'string' && r.length > 0))];
    if (!uniqueRooms.length) return [];
    const roomPlaceholders = uniqueRooms.map(() => '?').join(',');
    const rows = db.query(
      `SELECT DISTINCT room_id, member_id FROM room_devices
       WHERE device_id IN (${devPlaceholders}) AND room_id IN (${roomPlaceholders}) AND is_human = 1 AND retired = 0`
    ).all(...uniqueDevices, ...uniqueRooms) as { room_id: string; member_id: string }[];
    return rows.map(r => ({ roomId: r.room_id, memberId: r.member_id }));
  }
  const rows = db.query(
    `SELECT DISTINCT room_id, member_id FROM room_devices
     WHERE device_id IN (${devPlaceholders}) AND is_human = 1 AND retired = 0`
  ).all(...uniqueDevices) as { room_id: string; member_id: string }[];
  return rows.map(r => ({ roomId: r.room_id, memberId: r.member_id }));
}
