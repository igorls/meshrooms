import type { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import type { SignedRoster } from '../../src/browser/relay-crypto';
import { idleDays } from './config';
import { idleDeadlineOf } from './billing';
import { betaPerson } from './invites';
import {
  admissionPath,
  appendRoomAuditEntry,
  computeCommandHashSync,
  dataDirectory,
  getRoomRoster,
  getRoomSummary,
  hasBillingTables,
  listRooms,
  openAdmission,
  retireRoom,
  saveRoom,
  type StoredRoomProjection,
} from './store';

/**
 * Operator room tools. Safe while the service runs: it reads rooms from SQLite for every request and keeps no room cache,
 * so a retired room answers "removed" on its next request, and SQLite serialises this write with the service's own.
 */
const usage = `Usage (run as the service account, with MESHROOMS_BROWSER_DATA set to the service's data directory):
  bun run server/browser/rooms.ts list
  bun run server/browser/rooms.ts retire <room uuid>
  bun run server/browser/rooms.ts reconcile-host [--all | <room uuid>] [--apply]`;

const ROOM_UUID = /^[a-f0-9-]{36}$/;

export type ReconcileHostItem = {
  roomId: string;
  title: string;
  status: 'ok' | 'would-reconcile' | 'reconciled' | 'skipped';
  dbOwnerId: string | null;
  rosterHostMemberId: string | null;
  rosterHostDeviceId: string | null;
  rosterVersion: number | null;
  auditSeq?: number;
  reason?: string;
};

type StoredRoomRow = { id: string; body: string; owner_id: string | null };

function hasDeviceHostDrift(db: Database, roomId: string, expectedOwnerId: string): boolean {
  const rows = db.query(
    'SELECT member_id, is_host FROM room_devices WHERE room_id = ?',
  ).all(roomId) as { member_id: string; is_host: number }[];
  return rows.some(r => (r.member_id === expectedOwnerId ? 1 : 0) !== r.is_host);
}

/**
 * Audits `rooms.owner_id` / `rooms.body.ownerId` / `room_devices.is_host` against the cryptographic host in
 * `room_rosters`. Dry-run by default (`apply: false`). With `apply: true`, reconciles each drifted room inside a
 * single `BEGIN IMMEDIATE` transaction calling `saveRoom(db, room, true)` and appending a hash-chained `host.transfer`
 * audit entry via `appendRoomAuditEntry` without ever modifying `room_rosters`, `room_roster_history`, `room_owners`,
 * or deleting audit rows.
 */
export function reconcileRoomHosts(
  db: Database,
  options: { roomId?: string; apply?: boolean; now?: number } = {},
): ReconcileHostItem[] {
  const apply = options.apply === true;
  const now = options.now ?? Date.now();
  const hasRostersTable = !!db.query(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'room_rosters' LIMIT 1",
  ).get();
  if (!hasRostersTable) return [];

  const targetRows = options.roomId
    ? (db.query('SELECT id, body, owner_id FROM rooms WHERE id = ?').all(options.roomId) as StoredRoomRow[])
    : (db.query(
      'SELECT r.id, r.body, r.owner_id FROM rooms r INNER JOIN room_rosters rr ON rr.room_id = r.id ORDER BY r.id',
    ).all() as StoredRoomRow[]);

  if (options.roomId && !targetRows.length) {
    throw new Error(`No room ${options.roomId}.`);
  }

  const results: ReconcileHostItem[] = [];
  for (const row of targetRows) {
    const inspectRoom = (currentRow: StoredRoomRow): {
      room: StoredRoomProjection & Record<string, unknown>;
      roster: SignedRoster | null;
      rosterHostDeviceId: string | null;
      rosterHostMemberId: string | null;
      drifted: boolean;
      skipReason?: string;
    } => {
      const room = JSON.parse(currentRow.body) as StoredRoomProjection & Record<string, unknown>;
      const roster = getRoomRoster<SignedRoster>(db, currentRow.id);
      if (!roster) {
        return { room, roster: null, rosterHostDeviceId: null, rosterHostMemberId: null, drifted: false, skipReason: 'no stored roster' };
      }
      const hostDeviceId = roster.body?.host ?? null;
      const hostEntry = hostDeviceId ? roster.body.devices?.find(d => d.id === hostDeviceId) : undefined;
      const hostMemberId = hostEntry?.memberId ?? null;
      if (!hostDeviceId || !hostEntry || !hostMemberId) {
        return { room, roster, rosterHostDeviceId: hostDeviceId, rosterHostMemberId: hostMemberId, drifted: false, skipReason: 'roster host device missing from roster devices' };
      }
      const drifted = room.ownerId !== hostMemberId
        || currentRow.owner_id !== hostMemberId
        || hasDeviceHostDrift(db, currentRow.id, hostMemberId);
      if (!drifted) {
        return { room, roster, rosterHostDeviceId: hostDeviceId, rosterHostMemberId: hostMemberId, drifted: false };
      }
      const member = room.members.find(m => m.id === hostMemberId);
      if (!member || (member.role ?? 'human') !== 'human') {
        return { room, roster, rosterHostDeviceId: hostDeviceId, rosterHostMemberId: hostMemberId, drifted: true, skipReason: 'roster host member is not an active human member in rooms.body' };
      }
      if (!room.devices.some(d => d.memberId === hostMemberId)) {
        return { room, roster, rosterHostDeviceId: hostDeviceId, rosterHostMemberId: hostMemberId, drifted: true, skipReason: 'roster host member has no active devices in rooms.body' };
      }
      return { room, roster, rosterHostDeviceId: hostDeviceId, rosterHostMemberId: hostMemberId, drifted: true };
    };

    const initial = inspectRoom(row);
    if (!initial.roster) {
      results.push({
        roomId: row.id,
        title: initial.room.title ?? '',
        status: 'skipped',
        dbOwnerId: row.owner_id ?? initial.room.ownerId ?? null,
        rosterHostMemberId: null,
        rosterHostDeviceId: null,
        rosterVersion: null,
        reason: initial.skipReason,
      });
      continue;
    }
    if (!initial.drifted && !initial.skipReason) {
      results.push({
        roomId: row.id,
        title: initial.room.title ?? '',
        status: 'ok',
        dbOwnerId: row.owner_id ?? initial.room.ownerId ?? null,
        rosterHostMemberId: initial.rosterHostMemberId,
        rosterHostDeviceId: initial.rosterHostDeviceId,
        rosterVersion: initial.roster.body.version,
      });
      continue;
    }
    if (initial.skipReason) {
      results.push({
        roomId: row.id,
        title: initial.room.title ?? '',
        status: 'skipped',
        dbOwnerId: row.owner_id ?? initial.room.ownerId ?? null,
        rosterHostMemberId: initial.rosterHostMemberId,
        rosterHostDeviceId: initial.rosterHostDeviceId,
        rosterVersion: initial.roster.body.version,
        reason: initial.skipReason,
      });
      continue;
    }
    if (!apply) {
      results.push({
        roomId: row.id,
        title: initial.room.title ?? '',
        status: 'would-reconcile',
        dbOwnerId: row.owner_id ?? initial.room.ownerId ?? null,
        rosterHostMemberId: initial.rosterHostMemberId,
        rosterHostDeviceId: initial.rosterHostDeviceId,
        rosterVersion: initial.roster.body.version,
      });
      continue;
    }

    const applied = db.transaction((): ReconcileHostItem => {
      const freshRow = db.query('SELECT id, body, owner_id FROM rooms WHERE id = ?').get(row.id) as StoredRoomRow | null;
      if (!freshRow) {
        return {
          roomId: row.id,
          title: initial.room.title ?? '',
          status: 'skipped',
          dbOwnerId: null,
          rosterHostMemberId: initial.rosterHostMemberId,
          rosterHostDeviceId: initial.rosterHostDeviceId,
          rosterVersion: initial.roster?.body.version ?? null,
          reason: 'room removed before apply',
        };
      }
      const checked = inspectRoom(freshRow);
      if (!checked.roster || !checked.drifted || checked.skipReason) {
        return {
          roomId: row.id,
          title: checked.room.title ?? '',
          status: checked.skipReason ? 'skipped' : 'ok',
          dbOwnerId: freshRow.owner_id ?? checked.room.ownerId ?? null,
          rosterHostMemberId: checked.rosterHostMemberId,
          rosterHostDeviceId: checked.rosterHostDeviceId,
          rosterVersion: checked.roster?.body.version ?? null,
          ...(checked.skipReason ? { reason: checked.skipReason } : {}),
        };
      }
      const previousHostMemberId = checked.room.ownerId;
      const targetMemberId = checked.rosterHostMemberId!;
      const targetDeviceId = checked.rosterHostDeviceId!;
      checked.room.ownerId = targetMemberId;
      if (Array.isArray(checked.room.admins)) {
        const filtered = (checked.room.admins as unknown[]).filter((a): a is string => typeof a === 'string' && a !== targetMemberId);
        if (filtered.length) checked.room.admins = filtered;
        else delete checked.room.admins;
      }
      const restoredOwnerPerson = checked.room.devices
        .filter(d => d.memberId === targetMemberId)
        .map(d => betaPerson(db, d.id))
        .find(Boolean);
      if (restoredOwnerPerson) {
        checked.room.ownerPerson = restoredOwnerPerson;
      } else {
        const billingOwnerPerson = hasBillingTables(db)
          ? (db.query('SELECT person FROM room_owners WHERE room_id = ?').get(row.id) as { person?: string | null } | null)?.person ?? undefined
          : undefined;
        const previousOwnerPerson = previousHostMemberId && previousHostMemberId !== targetMemberId
          ? checked.room.devices
            .filter(d => d.memberId === previousHostMemberId)
            .map(d => betaPerson(db, d.id))
            .find(Boolean)
          : undefined;
        if (billingOwnerPerson) {
          checked.room.ownerPerson = billingOwnerPerson;
        } else if (previousOwnerPerson && checked.room.ownerPerson === previousOwnerPerson) {
          delete checked.room.ownerPerson;
        }
      }
      saveRoom(db, checked.room, true);
      const auditEntry = appendRoomAuditEntry(db, {
        roomId: row.id,
        at: now,
        action: 'host.transfer',
        actorMemberId: targetMemberId,
        actorDeviceId: targetDeviceId,
        targetMemberId,
        meta: {
          previousHostMemberId,
          reconciledFromRoster: true,
          rosterVersion: checked.roster.body.version,
          hostDeviceId: targetDeviceId,
        },
        cmdHash: computeCommandHashSync({
          operatorReconcileHost: {
            roomId: row.id,
            previousHostMemberId,
            rosterHostMemberId: targetMemberId,
            rosterHostDeviceId: targetDeviceId,
            rosterVersion: checked.roster.body.version,
            at: now,
          },
        }),
      });
      return {
        roomId: row.id,
        title: checked.room.title ?? '',
        status: 'reconciled',
        dbOwnerId: previousHostMemberId,
        rosterHostMemberId: targetMemberId,
        rosterHostDeviceId: targetDeviceId,
        rosterVersion: checked.roster.body.version,
        auditSeq: auditEntry.seq,
      };
    }).immediate();
    results.push(applied);
  }
  return results;
}

export function roomsCli(args: string[], db: Database, options: { idleDays: number; print?: (line: string) => void; now?: number }) {
  const print = options.print ?? console.log, [command, id] = args;
  if (command === 'list') {
    const now = options.now ?? Date.now(), idleMs = options.idleDays * 86_400_000, plans = hasBillingTables(db);
    const rooms = listRooms(db, now);
    if (!rooms.length) { print('No rooms.'); return; }
    print(['id', 'title', 'members', 'devices', 'last active', 'expires'].join('\t'));
    for (const r of rooms) {
      const active = r.lastActiveAt === null ? 'unknown' : new Date(r.lastActiveAt).toISOString();
      // The sweep's own rule: a room a paid plan keeps has no removal date, and a plan's idle days are its own
      // (billing.ts, idleDeadlineOf; docs/flows/bentokit-billing.md).
      const from = r.idleSince ?? r.lastActiveAt;
      const deadline = from === null ? null : plans ? idleDeadlineOf(db, r.id, from, now, idleMs) : from + idleMs;
      const expires = deadline === null ? 'unknown' : deadline === undefined ? 'kept by plan' : new Date(deadline).toISOString();
      print([r.id, JSON.stringify(r.title), r.members, r.devices, active, expires].join('\t'));
    }
    return;
  }
  if (command === 'retire' && id) {
    if (!ROOM_UUID.test(id)) throw new Error('Give the exact room UUID from `rooms list`.');
    const room = getRoomSummary(db, id);
    if (!room || !retireRoom(db, id, 'retired', options.now)) throw new Error(`No room ${id}.`);
    print(`Retired ${id} (${JSON.stringify(room.title)}, ${room.members} member${room.members === 1 ? '' : 's'}). Its link now says it was removed.`);
    return;
  }
  if (command === 'reconcile-host') {
    let all = false;
    let apply = false;
    let roomId: string | undefined;
    for (const arg of args.slice(1)) {
      if (arg === '--all') all = true;
      else if (arg === '--apply') apply = true;
      else if (!roomId && ROOM_UUID.test(arg)) roomId = arg;
      else throw new Error(usage);
    }
    if ((all && roomId) || (!all && !roomId)) throw new Error(usage);
    const items = reconcileRoomHosts(db, { ...(roomId ? { roomId } : {}), apply, now: options.now });
    if (!items.length) {
      print('No rostered rooms found.');
      return;
    }
    const drifted = items.filter(i => i.status === 'would-reconcile' || i.status === 'reconciled');
    print(['room', 'status', 'db_owner', 'roster_host_member', 'roster_version', 'note'].join('\t'));
    for (const item of items) {
      const note = item.auditSeq !== undefined
        ? `audit seq ${item.auditSeq}`
        : item.reason ?? '';
      print([
        item.roomId,
        item.status,
        item.dbOwnerId ?? 'none',
        item.rosterHostMemberId ?? 'none',
        item.rosterVersion !== null ? `v${item.rosterVersion}` : 'none',
        note,
      ].join('\t'));
    }
    if (!apply && drifted.length > 0) {
      print(`Dry run: ${drifted.length} room${drifted.length === 1 ? '' : 's'} drifted. Re-run with --apply to reconcile.`);
    }
    return;
  }
  throw new Error(usage);
}

if (import.meta.main) {
  try {
    const path = admissionPath(dataDirectory());
    if (!existsSync(path)) throw new Error(`No admission database at ${path}. Set MESHROOMS_BROWSER_DATA to the service's data directory.`);
    const db = openAdmission(path);
    try { roomsCli(process.argv.slice(2), db, { idleDays: idleDays(process.env) }); } finally { db.close(); }
  } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
