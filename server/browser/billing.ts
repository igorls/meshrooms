import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import type { PlanLimits, PlanName, PlanStatus, RoomPlan } from '../../src/browser/protocol';
import { AccountError, isAccountId, type AccountAnswer, type AccountBilling, type AccountConfig } from './account';
import { betaPerson } from './invites';
import { decodeJwt, FETCH_TIMEOUT_MS, JSON_MAX_BYTES, readText, SigningKeys, type Jwt } from './jwt';
import { admissionPath, dataDirectory, ensureBillingColumns, ensureBillingTables, hasBillingTables, letRoomsGo, openAdmission } from './store';

/**
 * Paid plans, billed through BentoKit's billing service (docs/flows/bentokit-billing.md).
 *
 * A room is owned by the BentoKit Account of the person who created it, once that account has a paid plan with room for
 * it (`owned_rooms`). Its limits come from that account's signed entitlement statement: fetched from billing's read API,
 * checked offline against billing's own keys, and kept at the highest `version` seen. The room service only counts what
 * it can see: rooms per account, people per room and per account, and devices per person.
 *
 * Limits gate new rooms and new admissions only: nobody already in a room is removed. While billing is set, a plan that
 * keeps rooms keeps them from idle removal, and a lapsed plan's rooms count idle days only from when it ended.
 * Enforcement (the refusals) is its own setting, off by default.
 */

/** The event billing pushes when an account's plan for a product changes. It carries no plan: the statement is fetched. */
export const ENTITLEMENT_CHANGED = 'https://schemas.bentokit.ai/secevent/entitlement-changed';
const PLANS: readonly PlanName[] = ['free', 'solo', 'workspace', 'enterprise'];
const STATUSES: readonly PlanStatus[] = ['none', 'active', 'trialing', 'past_due', 'canceled'];
const LIMIT_KEYS = ['people_per_room', 'owned_rooms', 'room_idle_days', 'machines_per_person', 'hosted_storage_gb', 'workspace_people'] as const;
/** The free plan's limits: an account without a plan, a room no account owns, and anything without a valid statement. */
export const FREE_LIMITS: Readonly<PlanLimits> = Object.freeze({ people_per_room: 5, owned_rooms: null, room_idle_days: 30, machines_per_person: 2, hosted_storage_gb: 0, workspace_people: null });
const DAY = 86_400_000;
/** A statement is refetched at the read API's `refresh_after` (12 hours by default), never sooner than a minute. */
const MIN_REFRESH_MS = 60_000, DEFAULT_REFRESH_MS = 12 * 3_600_000;
/** Clock skew allowed on a statement's or a notice's `iat` and `nbf`. */
const SKEW_MS = 5 * 60_000;
/**
 * A statement fetched while a room is created or someone admitted waits at most INLINE_FETCH_MS, even when another
 * fetch for the account is running; after a failed fetch, that account waits FETCH_RETRY_MS before another inline one,
 * so an outage at billing never slows every admission.
 */
export const INLINE_FETCH_MS = 3_000, FETCH_RETRY_MS = 60_000;
/** The largest statement taken. */
const STATEMENT_MAX_CHARS = 16_384;
/** How often due statements are refetched (main.ts), and how many accounts one pass refetches. */
export const REFRESH_INTERVAL_MS = 5 * 60_000;
const REFRESH_BATCH = 50;
/** A pass skips an account whose fetches keep failing: 5 minutes after its first failure, doubling up to 6 hours. */
const BACKOFF_MS = 5 * 60_000, MAX_BACKOFF_MS = 6 * 3_600_000;
/** Billing's rate limit (429) pauses every pass for its `Retry-After`, from a minute to an hour. */
const MIN_PAUSE_MS = 60_000, MAX_PAUSE_MS = 3_600_000;
/** A room its plan keeps has its activity moved up when it is older than this (the hourly sweep, keepRoomsActive). */
export const KEEP_ACTIVE_MS = DAY;
/** The distinct-people count shown in a room's status is reused for this long. */
const WORKSPACE_CACHE_MS = 15_000;

export type BillingConfig = { issuer: string; token: string; enforce: boolean };
/** The latest verified statement held for an account. Times are epoch ms. */
export type Statement = {
  account: string; version: number; plan: PlanName; status: PlanStatus; limits: PlanLimits;
  periodEnd: number | null; graceUntil: number | null; issuedAt: number; expiresAt: number; refreshAfter: number;
  /** Free idle counting for the account's rooms starts no earlier than this: when a plan that kept them was last replaced. */
  idleFloor: number;
};
/** A refusal the lobby turns into its error. */
export type Refusal = { status: number; message: string; code: string };
/** The parts of a room billing reads. */
export type BillingRoom = { id: string; members: { id: string; role?: 'human' | 'agent' }[]; devices: { id: string; memberId: string }[] };
/** What the lobby asks of billing. The database calls run inside the lobby's own transactions, on its connection. */
export interface RoomBilling {
  readonly enforced: boolean;
  /** Before a command that may create a room or admit someone: fetches a statement the service doesn't hold. Never throws. */
  prepare(action: string, roomId: string, device: string): Promise<void>;
  /**
   * At room creation: refuses one past `owned_rooms` (when enforced), and records the room's creator person, its owner
   * (when the creator's account has a paid plan with room for it), and who its creator is for counting people.
   */
  createRoom(db: Database, room: { id: string; memberId: string; device: string }, person: string, now: number): Refusal | undefined;
  /** Before admitting a request: refuses one past `people_per_room`, `workspace_people` or `machines_per_person`. */
  admission(db: Database, room: BillingRoom, request: { kind: string; linkedMemberId?: string; device: { id: string } }, now: number): Refusal | undefined;
  /** A person member joined `roomId` with `device`: who they are when people are counted. */
  memberJoined(db: Database, roomId: string, memberId: string, device: string): void;
  /** When an idle room may be removed (epoch ms), or undefined while its owner's plan keeps it. */
  idleDeadline(db: Database, roomId: string, lastActive: number, now: number, idleMs: number): number | undefined;
  /** The room's plan, as an admitted device's status shows it. */
  status(db: Database, room: BillingRoom, device: string, now: number): RoomPlan;
}

/**
 * `MESHROOMS_BILLING_ISSUER` (billing's origin) and `MESHROOMS_BILLING_TOKEN` (its read token for this product) turn
 * billing on; `MESHROOMS_BILLING_ENFORCE=1` enforces the limits. Plans belong to BentoKit Accounts, so sign-in must be on.
 */
export function billingConfig(env: Record<string, string | undefined>, account: AccountConfig | undefined): BillingConfig | undefined {
  const issuer = env.MESHROOMS_BILLING_ISSUER?.trim(), flag = env.MESHROOMS_BILLING_ENFORCE?.trim();
  if (flag !== undefined && flag !== '' && flag !== '0' && flag !== '1') throw new Error('MESHROOMS_BILLING_ENFORCE must be "1" or "0".');
  if (!issuer) {
    if (flag === '1') throw new Error('MESHROOMS_BILLING_ENFORCE=1 needs MESHROOMS_BILLING_ISSUER: the limits come from the billing service\'s statements.');
    return undefined;
  }
  let url: URL | undefined;
  try { url = new URL(issuer); } catch { url = undefined; }
  const loopback = url && ['127.0.0.1', 'localhost'].includes(url.hostname);
  if (!url || url.origin !== issuer || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) {
    throw new Error('MESHROOMS_BILLING_ISSUER must be the billing service origin, like https://billing.example.com (http only on loopback).');
  }
  if (!account) throw new Error('MESHROOMS_BILLING_ISSUER needs MESHROOMS_ACCOUNT_ISSUER: plans belong to BentoKit Accounts.');
  if (issuer === account.issuer) throw new Error('MESHROOMS_BILLING_ISSUER must be the billing service, not the identity service: each signs with keys of its own.');
  const token = env.MESHROOMS_BILLING_TOKEN?.trim();
  if (!token || !/^[A-Za-z0-9._~+/-]{16,512}=*$/.test(token)) throw new Error('MESHROOMS_BILLING_TOKEN must be the billing service\'s read token for this product (16 to 512 characters, no spaces).');
  return { issuer, token, enforce: flag === '1' };
}

type StatementRow = { account: string; version: number; plan: PlanName; status: PlanStatus; limits: string; period_end: number | null; grace_until: number | null;
  issued_at: number; expires_at: number; refresh_after: number; idle_floor: number };

/** The statement held for `account`, if any (valid or not). */
export function statementOf(db: Database, account: string): Statement | undefined {
  const row = db.query('SELECT * FROM billing_statements WHERE account=?').get(account) as StatementRow | null;
  return row ? { account: row.account, version: row.version, plan: row.plan, status: row.status, limits: JSON.parse(row.limits) as PlanLimits,
    periodEnd: row.period_end, graceUntil: row.grace_until, issuedAt: row.issued_at, expiresAt: row.expires_at, refreshAfter: row.refresh_after, idleFloor: row.idle_floor } : undefined;
}

/** Until when a statement keeps its account's rooms from idle removal: 0 for a plan that removes idle rooms. */
function exemptUntil(s: Statement): number {
  if (s.limits.room_idle_days !== null) return 0;
  return s.status === 'past_due' && s.graceUntil !== null ? Math.min(s.graceUntil, s.expiresAt) : s.expiresAt;
}

type EffectivePlan = { plan: PlanName; status: PlanStatus; limits: PlanLimits; fromStatement: boolean; lapsed: boolean };
/**
 * The plan that applies now. Without a statement, once it expired, or once a past-due payment's grace period ended,
 * that is `free` (`lapsed` when the statement was for another plan).
 */
export function effectivePlan(s: Statement | undefined, now: number): EffectivePlan {
  if (!s) return { plan: 'free', status: 'none', limits: FREE_LIMITS, fromStatement: false, lapsed: false };
  const expired = now >= s.expiresAt, pastGrace = s.status === 'past_due' && s.graceUntil !== null && now >= s.graceUntil;
  if (expired || pastGrace) return { plan: 'free', status: expired ? 'none' : s.status, limits: FREE_LIMITS, fromStatement: false, lapsed: s.plan !== 'free' };
  return { plan: s.plan, status: s.status, limits: s.limits, fromStatement: true, lapsed: false };
}
/** Whether a plan takes rooms: a valid statement for a paid plan. A free account owns none: a paid plan adopts them. */
const takesRooms = (plan: EffectivePlan) => plan.fromStatement && plan.plan !== 'free';

/** The person a device belongs to: its beta person, or the device itself (as account.ts has it). */
const personOf = (db: Database, device: string) => betaPerson(db, device) ?? device;
/** The account linked to a person (account.ts). */
const accountOfPerson = (db: Database, person: string) =>
  (db.query('SELECT account FROM account_links WHERE person=?').get(person) as { account: string } | null)?.account;
/** The person an account is linked to. */
const personOfAccount = (db: Database, account: string) =>
  (db.query('SELECT person FROM account_links WHERE account=?').get(account) as { person: string } | null)?.person;
/** The account linked to the person `device` belongs to. */
export const linkedAccount = (db: Database, device: string) => accountOfPerson(db, personOf(db, device));
/** The account that owns a room, if one does. */
export const roomOwner = (db: Database, roomId: string) =>
  (db.query('SELECT account FROM room_owners WHERE room_id=? AND account IS NOT NULL').get(roomId) as { account: string } | null)?.account;
/** Rooms an account owns now. */
export const ownedRooms = (db: Database, account: string) =>
  (db.query('SELECT COUNT(*) AS n FROM room_owners o JOIN rooms r ON r.id = o.room_id WHERE o.account=?').get(account) as { n: number }).n;
/** People in a room: human members with a device in it. Agents never count. */
const peopleIn = (room: BillingRoom) => room.members.filter(m => (m.role ?? 'human') === 'human' && room.devices.some(d => d.memberId === m.id)).length;

/**
 * The distinct people across an account's rooms: human members with a device there. Each member is the device it was
 * admitted with (`billing_people`) while that device is still one of its own, so one person in several rooms from the
 * same browser counts once. A member whose first device has left counts as a person of its own: the device can't come
 * back as "someone already here" while another device holds its old place. Agents never count. `includes` says whether
 * a device is now one of these people.
 */
export function workspacePeople(db: Database, account: string): { count: number; includes(device: string): boolean } {
  const people = peopleOf(db, 'o.account = ?', account);
  return { count: people.size, includes: (device: string) => people.has(device) };
}
/** Who the human members of the rooms `where` picks are (`o` is room_owners): the devices they were admitted with. */
function peopleOf(db: Database, where: string, value: string): Set<string> {
  const rows = db.query(`SELECT DISTINCT d.room_id AS room, d.member_id AS member, (SELECT p.device_id FROM billing_people p
      WHERE p.room_id = d.room_id AND p.member_id = d.member_id AND EXISTS (SELECT 1 FROM room_devices x
        WHERE x.room_id = p.room_id AND x.member_id = p.member_id AND x.device_id = p.device_id AND x.retired = 0)) AS identity
    FROM room_owners o JOIN room_devices d ON d.room_id = o.room_id
    WHERE ${where} AND d.is_human = 1 AND d.retired = 0`).all(value) as { room: string; member: string; identity: string | null }[];
  return new Set(rows.map(row => row.identity ?? `member:${row.room}:${row.member}`));
}

/**
 * Gives `account` the rooms waiting for it, oldest first: the ones it let go itself, and the ones its linked person
 * created that no account has let go. As many as its plan's `owned_rooms` leaves room for, and each only if its people
 * fit in the plan's `workspace_people` with those already there. The rest keep waiting, on free limits, for an
 * upgrade. Returns how many it took.
 */
export function adoptRooms(db: Database, account: string, now: number): number {
  const person = personOfAccount(db, account) ?? null;
  const plan = effectivePlan(statementOf(db, account), now);
  if (!takesRooms(plan)) return 0;
  let room = plan.limits.owned_rooms === null ? Number.MAX_SAFE_INTEGER : Math.max(0, plan.limits.owned_rooms - ownedRooms(db, account));
  if (!room) return 0;
  const seats = plan.limits.workspace_people, people = seats === null ? undefined : peopleOf(db, 'o.account = ?', account);
  const waiting = db.query(`SELECT o.room_id FROM room_owners o JOIN rooms r ON r.id = o.room_id WHERE o.account IS NULL
    AND (o.claim_account = ? OR (o.claim_account IS NULL AND o.person = ?)) ORDER BY o.since, o.room_id`).all(account, person) as { room_id: string }[];
  const take = db.query('UPDATE room_owners SET account = ?, since = ?, claim_account = NULL WHERE room_id = ?');
  let taken = 0;
  for (const { room_id } of waiting) {
    if (!room) break;
    if (people) {
      const theirs = peopleOf(db, 'o.room_id = ?', room_id);
      if (new Set([...people, ...theirs]).size > seats!) continue;
      for (const one of theirs) people.add(one);
    }
    take.run(account, now, room_id);
    taken++; room--;
  }
  return taken;
}

/** An account's rooms in keep order: the ones its plan keeps first (picked by the owner, then the oldest taken). */
const roomsInKeepOrder = (db: Database, account: string) => (db.query(`SELECT o.room_id FROM room_owners o JOIN rooms r ON r.id = o.room_id
  WHERE o.account = ? ORDER BY o.since, o.room_id`).all(account) as { room_id: string }[]).map(row => row.room_id);

/**
 * `account` lets rooms go back to waiting, on free limits: they stay claimed by that account, so only its upgrade or
 * its owner's pick takes them back. Their idle days count from now, once per use (letRoomsGo).
 */
function release(db: Database, account: string, roomIds: string[], now: number) {
  letRoomsGo(db, roomIds, now);
  const free = db.query('UPDATE room_owners SET account = NULL, claim_account = ?, since = ? WHERE room_id = ?');
  for (const id of roomIds) free.run(account, now, id);
}

/**
 * A plan with fewer rooms than its account owns (a downgrade): the rooms past its `owned_rooms`, last in keep order,
 * go back to waiting. Nobody is removed from them, they get free limits, and their idle days count from now. An
 * upgrade, or the owner picking one (keepRoom), takes them back. Returns how many it let go.
 */
export function trimRooms(db: Database, account: string, now: number): number {
  const plan = effectivePlan(statementOf(db, account), now);
  if (!takesRooms(plan) || plan.limits.owned_rooms === null) return 0;
  const extra = roomsInKeepOrder(db, account).slice(plan.limits.owned_rooms);
  if (extra.length) release(db, account, extra, now);
  return extra.length;
}

/**
 * When an idle room may be removed (epoch ms), or undefined while its owner's plan keeps it. `lastActive` is its
 * activity. A room let go by a plan and not opened since counts from when it was first let go, not from an activity
 * moved up meanwhile. A lapsed plan's rooms start counting only once it ended: after the grace period, or when its
 * last statement expired. The plan's own `room_idle_days` sets the period, the service's (`idleMs`) otherwise.
 */
export function idleDeadlineOf(db: Database, roomId: string, lastActive: number, now: number, idleMs: number): number | undefined {
  const row = db.query('SELECT account, released_at FROM room_owners WHERE room_id=?').get(roomId) as { account: string | null; released_at: number | null } | null;
  const since = row?.released_at ?? lastActive;
  const s = row?.account ? statementOf(db, row.account) : undefined;
  if (!s) return since + idleMs;
  const exempt = exemptUntil(s);
  if (exempt > now) return undefined;
  const plan = effectivePlan(s, now);
  const period = plan.fromStatement && plan.limits.room_idle_days !== null ? plan.limits.room_idle_days * DAY : idleMs;
  return Math.max(since, s.idleFloor, exempt) + period;
}

/**
 * Moves a room to `account`, or to no account (`null`): an explicit ownership transfer, the only way ownership moves
 * (a host transfer doesn't). The room's claim moves with it: it becomes the person of the account it moved to (nobody's,
 * when that account is linked to no one here), so if that account lets it go later, the room's earlier creator can't
 * adopt or pick it back. A room moved to no account counts idle days from now, and no sign-in adopts it again. Returns
 * false for a room that doesn't exist.
 */
export function transferRoomOwnership(db: Database, roomId: string, account: string | null, at = Date.now()): boolean {
  return db.transaction(() => {
    if (!db.query('SELECT 1 FROM rooms WHERE id=?').get(roomId)) return false;
    if (account === null) {
      letRoomsGo(db, [roomId], at);
      db.query("UPDATE room_owners SET account = NULL, claim_account = NULL, person = '', since = ? WHERE room_id = ?").run(at, roomId);
    } else {
      const person = hasLinks(db) ? personOfAccount(db, account) ?? '' : '';
      db.query(`INSERT INTO room_owners (room_id, person, account, since) VALUES (?, ?, ?, ?)
        ON CONFLICT(room_id) DO UPDATE SET person = excluded.person, account = excluded.account, since = excluded.since, claim_account = NULL`).run(roomId, person, account, at);
    }
    return true;
  }).immediate();
}
/** Whether sign-in's links are in this database (the operator's commands open it without sign-in). */
const hasLinks = (db: Database) => !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='account_links'").get();

/** Why a statement or a fetch was refused, for the log (never an account or a token). */
class BillingError extends Error {
  constructor(readonly reason: string, readonly retryAfterMs?: number) { super(`billing: ${reason}`); }
  /** Billing couldn't be reached, answered with a server error or its rate limit: the pass stops, and the next tries again. */
  get stopsPass() { return this.reason === 'unreachable' || this.reason === 'keys' || /^status-(5|429)/.test(this.reason); }
}
const fail = (status: number, message: string, code: string): never => { throw new AccountError(status, message, code); };
const limitValue = (value: unknown) => value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
const epochOrNull = (value: unknown) => value === undefined || value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
/** A `Retry-After` (seconds, or an HTTP date) as a pause, between a minute and an hour. */
function retryAfter(value: string | null, now: number): number {
  const seconds = Number(value);
  const wanted = value !== null && value.trim() !== '' && Number.isFinite(seconds) ? seconds * 1000 : value ? Date.parse(value) - now : NaN;
  return Number.isFinite(wanted) ? Math.min(MAX_PAUSE_MS, Math.max(MIN_PAUSE_MS, wanted)) : MIN_PAUSE_MS;
}

export type BillingOptions = { now?: () => number; fetch?: typeof fetch; log?: (event: Record<string, string | number | undefined>) => void };

export class BillingService implements RoomBilling, AccountBilling {
  readonly issuer: string;
  /** This product at billing: the client id the identity service knows it by (`meshrooms`), and every statement's `aud`. */
  readonly product: string;
  readonly enforced: boolean;
  private readonly db: Database;
  private readonly now: () => number;
  private readonly fetch: typeof fetch;
  private readonly log: (event: Record<string, string | number | undefined>) => void;
  private readonly keys: SigningKeys;
  private readonly inflight = new Map<string, Promise<Statement>>();
  /** Accounts whose last fetch failed: when, and how many times in a row. In memory: a restart retries them at once. */
  private readonly failures = new Map<string, { at: number; count: number }>();
  /** Billing asked to slow down (429): no pass before then. */
  private pausedUntil = 0;
  private readonly workspaceCache = new Map<string, { at: number; count: number }>();
  private refreshing = false;

  /** `path`: the admission database, where rooms, links and statements live together (and its backups carry them). */
  constructor(path: string, private readonly config: BillingConfig, private readonly account: AccountConfig, options: BillingOptions = {}) {
    this.issuer = config.issuer;
    this.product = account.clientId;
    this.enforced = config.enforce;
    this.now = options.now ?? Date.now;
    this.fetch = options.fetch ?? fetch;
    this.log = options.log ?? (() => {});
    this.db = new Database(path, { create: true });
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;');
    if (!hasBillingTables(this.db)) this.db.transaction(() => ensureBillingTables(this.db)).immediate();
    ensureBillingColumns(this.db);
    this.backfill(this.now());
    // Billing's own keys, never the identity service's: a statement or notice signed by one never passes for the other.
    this.keys = new SigningKeys(async () => `${this.issuer}/.well-known/jwks.json`, { fetch: this.fetch, now: this.now, strict: true });
  }

  close() { this.db.close(); }

  /** The statement held for `account`, valid or not. */
  statement(account: string) { return statementOf(this.db, account); }

  /**
   * Rooms that exist from before billing was set (the beta's, or a previous release's) get their creator person, so the
   * account that person links can adopt them; and their human members get who they are for counting people (their
   * earliest device). Writes nothing when every room has both.
   */
  private backfill(now: number) {
    if (!this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='rooms'").get()) return;
    const unowned = this.db.query('SELECT id FROM rooms r WHERE NOT EXISTS (SELECT 1 FROM room_owners o WHERE o.room_id = r.id)').all() as { id: string }[];
    const uncounted = this.db.query(`SELECT DISTINCT d.room_id AS id FROM room_devices d WHERE d.is_human = 1 AND d.retired = 0
      AND NOT EXISTS (SELECT 1 FROM billing_people p WHERE p.room_id = d.room_id AND p.member_id = d.member_id)`).all() as { id: string }[];
    if (!unowned.length && !uncounted.length) return;
    type Body = { ownerId?: string; ownerPerson?: string; members?: { id: string; role?: string; joinedAt?: number }[]; devices?: { id: string; memberId: string; admittedAt?: number }[] };
    const read = (id: string) => {
      const row = this.db.query('SELECT body FROM rooms WHERE id=?').get(id) as { body: string } | null;
      return row ? JSON.parse(row.body) as Body : undefined;
    };
    const firstDevice = (room: Body, memberId: string) => (room.devices ?? []).filter(d => d.memberId === memberId)
      .sort((a, b) => (a.admittedAt ?? 0) - (b.admittedAt ?? 0) || a.id.localeCompare(b.id))[0]?.id;
    this.db.transaction(() => {
      const own = this.db.query('INSERT OR IGNORE INTO room_owners (room_id, person, account, since) VALUES (?,?,NULL,?)');
      const activity = this.db.query('SELECT at FROM room_activity WHERE id=?');
      for (const { id } of unowned) {
        const room = read(id);
        // The creator, as far as the room tells: its owner person (the host's beta person), or its host's first device.
        const host = room?.ownerId ? firstDevice(room, room.ownerId) : undefined;
        const person = room?.ownerPerson ?? (host ? personOf(this.db, host) : undefined);
        // When it was made, so a plan adopts the oldest first: its first member's or device's arrival, else its activity.
        const times = [...(room?.members ?? []).map(m => m.joinedAt), ...(room?.devices ?? []).map(d => d.admittedAt)]
          .filter((t): t is number => typeof t === 'number' && Number.isFinite(t));
        const made = times.length ? Math.min(...times) : (activity.get(id) as { at: number } | null)?.at ?? now;
        if (person) own.run(id, person, made);
      }
      const count = this.db.query('INSERT OR IGNORE INTO billing_people (room_id, member_id, device_id) VALUES (?,?,?)');
      for (const { id } of uncounted) {
        const room = read(id);
        for (const member of room?.members ?? []) {
          if ((member.role ?? 'human') !== 'human') continue;
          const device = firstDevice(room!, member.id);
          if (device) count.run(id, member.id, device);
        }
      }
    }).immediate();
  }

  /**
   * Fetches `account`'s statement from the read API, verifies it and keeps it unless an equal or newer one is held:
   * resolves to the statement held after. Rejects when billing can't be reached or its answer doesn't verify. One fetch
   * per account at a time.
   */
  refresh(account: string, timeoutMs = FETCH_TIMEOUT_MS): Promise<Statement> {
    const running = this.inflight.get(account);
    if (running) return running;
    const fetching = this.fetchStatement(account, timeoutMs).then(statement => {
      this.failures.delete(account);
      return statement;
    }, (error: unknown) => {
      if (error instanceof BillingError && error.retryAfterMs !== undefined) {
        // Billing's rate limit is the product's, not this account's: every pass waits, and no account is held back.
        this.pausedUntil = Math.max(this.pausedUntil, this.now() + error.retryAfterMs);
      } else {
        if (this.failures.size > 10_000) this.failures.clear();
        this.failures.set(account, { at: this.now(), count: (this.failures.get(account)?.count ?? 0) + 1 });
      }
      this.log({ event: 'billing-fetch', result: 'failed', reason: error instanceof BillingError ? error.reason : 'error' });
      throw error;
    }).finally(() => this.inflight.delete(account));
    this.inflight.set(account, fetching);
    return fetching;
  }

  /**
   * Refetches the statements that are due: of accounts that own rooms or have rooms waiting for them, held for none or
   * past `refresh_after`. Accounts that fail wait longer each time (BACKOFF_MS, doubling), and go after the others, so
   * they never hold the rest back. A pass stops when billing is down or rate-limits it.
   */
  async refreshDue(): Promise<number> {
    const now = this.now();
    if (this.refreshing || now < this.pausedUntil) return 0;
    this.refreshing = true;
    try {
      this.db.transaction(() => {
        // A statement of an account that owns no room and isn't linked here any more has no use.
        this.db.query(`DELETE FROM billing_statements WHERE account NOT IN (SELECT account FROM room_owners WHERE account IS NOT NULL)
          AND account NOT IN (SELECT claim_account FROM room_owners WHERE claim_account IS NOT NULL)
          AND account NOT IN (SELECT account FROM account_links)`).run();
        // Members who left are no longer anyone.
        this.db.query(`DELETE FROM billing_people WHERE NOT EXISTS (SELECT 1 FROM room_devices d
          WHERE d.room_id = billing_people.room_id AND d.member_id = billing_people.member_id AND d.retired = 0)`).run();
        // Rooms waiting for an account whose statement is already held (from before billing knew them, say).
        const waiting = this.db.query(`SELECT DISTINCT w.account FROM (
            SELECT l.account FROM account_links l JOIN room_owners o ON o.person = l.person AND o.account IS NULL AND o.claim_account IS NULL
            UNION SELECT claim_account FROM room_owners WHERE account IS NULL AND claim_account IS NOT NULL
          ) w JOIN billing_statements s ON s.account = w.account`).all() as { account: string }[];
        for (const { account } of waiting) adoptRooms(this.db, account, now);
      }).immediate();
      const due = this.db.query(`SELECT a.account, COALESCE(s.refresh_after, 0) AS at FROM (
          SELECT account FROM room_owners WHERE account IS NOT NULL
          UNION SELECT l.account FROM account_links l JOIN room_owners o ON o.person = l.person AND o.account IS NULL AND o.claim_account IS NULL
          UNION SELECT claim_account FROM room_owners WHERE account IS NULL AND claim_account IS NOT NULL
        ) a LEFT JOIN billing_statements s ON s.account = a.account
        WHERE s.account IS NULL OR s.refresh_after <= ?`).all(now) as { account: string; at: number }[];
      const failures = (account: string) => this.failures.get(account)?.count ?? 0;
      const ready = due.filter(({ account }) => {
        const failed = this.failures.get(account);
        return !failed || now < failed.at || now - failed.at >= Math.min(MAX_BACKOFF_MS, BACKOFF_MS * 2 ** (failed.count - 1));
      }).sort((a, b) => failures(a.account) - failures(b.account) || a.at - b.at).slice(0, REFRESH_BATCH);
      let fetched = 0;
      for (const { account } of ready) {
        try { await this.refresh(account); fetched++; }
        catch (error) { if (error instanceof BillingError && error.stopsPass) break; }
      }
      return fetched;
    } finally { this.refreshing = false; }
  }

  private async fetchStatement(account: string, timeoutMs: number): Promise<Statement> {
    if (!isAccountId(account)) throw new BillingError('account');
    const url = `${this.issuer}/v1/entitlements/${encodeURIComponent(account)}?product=${encodeURIComponent(this.product)}`;
    let text: string | undefined;
    const stop = new AbortController();
    try {
      const response = await this.fetch(url, { redirect: 'manual', signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), stop.signal]),
        headers: { accept: 'application/json', authorization: `Bearer ${this.config.token}` } });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new BillingError(`status-${response.status}`, response.status === 429 ? retryAfter(response.headers.get('retry-after'), this.now()) : undefined);
      }
      // Read only so far: past the limit, the request is dropped and the rest never read.
      text = await readText(response, JSON_MAX_BYTES);
      if (text === undefined) stop.abort();
    } catch (error) {
      if (error instanceof BillingError) throw error;
      throw new BillingError('unreachable');
    }
    let body: { entitlement?: unknown; refresh_after?: unknown } | null;
    try { body = text === undefined ? null : JSON.parse(text) as typeof body; } catch { body = null; }
    if (!body || typeof body.entitlement !== 'string' || body.entitlement.length > STATEMENT_MAX_CHARS) throw new BillingError('malformed');
    return this.store(await this.verify(body.entitlement, account), body.refresh_after);
  }

  /**
   * A statement for `account`, checked: `typ` entitlement+jwt (no other token passes for one), RS256 by billing's keys,
   * billing's `iss`, this product as the only `aud`, the account as `sub`, not expired, not before its `nbf`, and an
   * entitlement for this product.
   */
  private async verify(token: string, account: string): Promise<Omit<Statement, 'refreshAfter' | 'idleFloor'>> {
    const jwt = decodeJwt(token);
    if (!jwt) throw new BillingError('malformed');
    const { header, claims, parts } = jwt, now = this.now();
    if (header.typ !== 'entitlement+jwt') throw new BillingError('typ');
    if (header.alg !== 'RS256') throw new BillingError('alg');
    if (claims.iss !== this.issuer) throw new BillingError('iss');
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (audience.length !== 1 || audience[0] !== this.product) throw new BillingError('aud');
    if (claims.sub !== account) throw new BillingError('sub');
    if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp * 1000 <= now) throw new BillingError('expired');
    if (typeof claims.iat !== 'number' || !Number.isFinite(claims.iat) || claims.iat * 1000 > now + SKEW_MS || claims.iat >= claims.exp) throw new BillingError('iat');
    if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || !Number.isFinite(claims.nbf) || claims.nbf * 1000 > now + SKEW_MS)) throw new BillingError('nbf');
    let verified: boolean;
    try { verified = await this.keys.verify(parts, header.kid); } catch { throw new BillingError('keys'); }
    if (!verified) throw new BillingError('signature');
    const ent = claims.ent as Record<string, unknown> | undefined;
    const limits = ent?.limits as Record<string, unknown> | undefined;
    if (!ent || typeof ent !== 'object' || ent.product !== this.product || !PLANS.includes(ent.plan as PlanName) || !STATUSES.includes(ent.status as PlanStatus)
      || typeof ent.version !== 'number' || !Number.isSafeInteger(ent.version) || ent.version < 0 || !epochOrNull(ent.period_end) || !epochOrNull(ent.grace_until)
      || !limits || typeof limits !== 'object' || !LIMIT_KEYS.every(key => key in limits && limitValue(limits[key]))) throw new BillingError('entitlement');
    const ms = (value: unknown) => typeof value === 'number' ? Math.round(value * 1000) : null;
    return {
      account, version: ent.version, plan: ent.plan as PlanName, status: ent.status as PlanStatus,
      limits: Object.fromEntries(LIMIT_KEYS.map(key => [key, limits[key]])) as PlanLimits,
      periodEnd: ms(ent.period_end), graceUntil: ms(ent.grace_until), issuedAt: Math.round(claims.iat * 1000), expiresAt: Math.round(claims.exp * 1000),
    };
  }

  /**
   * Keeps a verified statement unless the one held is newer (a higher `version`), or the same version valid as long:
   * a replayed or late answer never takes a change back. Records when a plan that kept rooms from idle removal ended,
   * lets go of the rooms past a smaller plan's `owned_rooms`, and gives the account the rooms waiting for it that its
   * plan has room for.
   */
  private store(next: Omit<Statement, 'refreshAfter' | 'idleFloor'>, refreshAfterSeconds: unknown): Statement {
    const at = this.now();
    const wanted = typeof refreshAfterSeconds === 'number' && Number.isFinite(refreshAfterSeconds) ? refreshAfterSeconds * 1000 : at + DEFAULT_REFRESH_MS;
    const refreshAfter = Math.round(Math.min(Math.max(wanted, at + MIN_REFRESH_MS), next.expiresAt));
    const statement = this.db.transaction((): Statement => {
      const held = statementOf(this.db, next.account);
      let kept: Statement;
      if (held && (next.version < held.version || (next.version === held.version && next.expiresAt <= held.expiresAt))) {
        this.db.query('UPDATE billing_statements SET refresh_after = MAX(refresh_after, ?) WHERE account=?').run(refreshAfter, next.account);
        this.log({ event: 'billing-fetch', result: next.version < held.version ? 'older' : 'unchanged' });
        kept = { ...held, refreshAfter: Math.max(held.refreshAfter, refreshAfter) };
      } else {
        const idleFloor = Math.max(held?.idleFloor ?? 0, held ? Math.min(exemptUntil(held), at) : 0);
        this.db.query(`INSERT OR REPLACE INTO billing_statements (account, version, plan, status, limits, period_end, grace_until, issued_at, expires_at, refresh_after, idle_floor, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(next.account, next.version, next.plan, next.status, JSON.stringify(next.limits), next.periodEnd, next.graceUntil,
          next.issuedAt, next.expiresAt, refreshAfter, idleFloor, at);
        this.log({ event: 'billing-fetch', result: 'stored', plan: next.plan, status: next.status });
        kept = { ...next, refreshAfter, idleFloor };
      }
      // Rooms past a smaller plan's owned_rooms go back to waiting, then the plan takes what it has room for.
      trimRooms(this.db, next.account, at);
      adoptRooms(this.db, next.account, at);
      return kept;
    }).immediate();
    this.workspaceCache.delete(next.account);
    return statement;
  }

  // Sign-in (account.ts) --------------------------------------------------------------------------------------------

  adopt(db: Database, person: string, account: string, at: number) {
    const linked = personOfAccount(db, account);
    // A device that joined its account's person (a recovery, account.ts) brings the rooms it made as a person of its own.
    if (linked && linked !== person) db.query('UPDATE room_owners SET person = ? WHERE person = ? AND account IS NULL AND claim_account IS NULL').run(linked, person);
    // Without a valid statement yet, the rooms wait: the fetch that follows the sign-in adopts them, as its plan allows.
    adoptRooms(db, account, at);
    this.workspaceCache.delete(account);
  }

  /**
   * The owner picks `roomId` to keep on its paid plan. One it owns moves first in keep order, so a downgrade keeps it.
   * One of its person's rooms that is waiting is taken. At the plan's `owned_rooms`, the room last in keep order goes
   * back to waiting to make room, and the room must fit in `workspace_people`. Runs in sign-in's transaction.
   */
  keepRoom(db: Database, account: string, roomId: string, at: number): Record<string, unknown> {
    const row = db.query('SELECT o.person, o.account, o.claim_account FROM room_owners o JOIN rooms r ON r.id = o.room_id WHERE o.room_id = ?').get(roomId) as { person: string; account: string | null; claim_account: string | null } | null;
    const person = personOfAccount(db, account);
    // Its own, or one waiting for it: one it let go, or its person's that no account let go.
    const waiting = !!row && row.account === null && (row.claim_account === account || (row.claim_account === null && !!person && row.person === person));
    if (!row || (row.account !== account && !waiting)) fail(404, 'This room is not yours to keep on your plan.', 'room-not-yours');
    const plan = effectivePlan(statementOf(db, account), at);
    if (!takesRooms(plan)) fail(402, 'Your account has no paid plan to keep rooms on.', 'plan-required');
    const order = roomsInKeepOrder(db, account).filter(id => id !== roomId);
    let released: string | undefined;
    if (row!.account === null) {
      if (plan.limits.owned_rooms === 0) fail(402, 'Your plan includes no rooms.', 'plan-owned-rooms');
      if (plan.limits.owned_rooms !== null && order.length >= plan.limits.owned_rooms) release(db, account, [released = order.at(-1)!], at);
      const seats = plan.limits.workspace_people;
      if (seats !== null && new Set([...peopleOf(db, 'o.account = ?', account), ...peopleOf(db, 'o.room_id = ?', roomId)]).size > seats) {
        fail(402, `This room's people don't fit in the ${seats} people your plan includes. Add people first.`, 'plan-workspace-people');
      }
    }
    const first = (db.query('SELECT MIN(o.since) AS since FROM room_owners o JOIN rooms r ON r.id = o.room_id WHERE o.account = ? AND o.room_id != ?').get(account, roomId) as { since: number | null }).since;
    db.query('UPDATE room_owners SET account = ?, since = ?, claim_account = NULL WHERE room_id = ?').run(account, Math.min(first ?? at, at) - 1, roomId);
    this.workspaceCache.delete(account);
    return { kept: true, ...(released ? { released } : {}) };
  }

  forget(account: string) {
    this.workspaceCache.delete(account);
    this.failures.delete(account);
  }

  signedIn(account: string) { this.refresh(account).catch(() => { /* logged; refetched when needed */ }); }

  /**
   * A change notice (RFC 8417, pushed per RFC 8935), `typ` and `alg` already checked by the receiver. It carries no
   * plan, so a lost, late or replayed one costs one fetch at most: a version already held is skipped. 503 when the
   * statement can't be fetched now, so billing sends it again.
   */
  async notice({ header, claims, parts }: Jwt): Promise<AccountAnswer> {
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audience.includes(this.product)) fail(400, 'The event is for another app.', 'invalid_audience');
    let verified: boolean;
    try { verified = await this.keys.verify(parts, header.kid); }
    catch { return { status: 503, body: { err: 'temporarily_unavailable', description: 'The signing keys could not be fetched.' } }; }
    if (!verified) fail(400, 'The event signature does not verify.', 'authentication_failed');
    const subject = claims.sub_id as { format?: unknown; iss?: unknown; sub?: unknown } | undefined;
    if (subject?.format !== 'iss_sub' || subject.iss !== this.account.issuer || !isAccountId(subject.sub)) fail(400, 'The event names no account.', 'invalid_request');
    const events = claims.events as Record<string, unknown> | undefined;
    if (typeof claims.jti !== 'string' || !claims.jti || claims.jti.length > 256 || !events || typeof events !== 'object' || Array.isArray(events)) fail(400, 'The event lists no events.', 'invalid_request');
    if (typeof claims.iat !== 'number' || !Number.isFinite(claims.iat) || claims.iat * 1000 > this.now() + SKEW_MS) fail(400, 'The event has no issue time, or one in the future.', 'invalid_request');
    const answer = (type: string, status = 202): AccountAnswer => { this.log({ event: 'billing-notice', type, status }); return { status, body: {} }; };
    // Billing is trusted for plan changes only: any other event from it (an account deletion included) changes nothing.
    if (!Object.prototype.hasOwnProperty.call(events, ENTITLEMENT_CHANGED)) return answer('other');
    const change = events![ENTITLEMENT_CHANGED] as { product?: unknown; version?: unknown } | null;
    if (!change || typeof change !== 'object' || change.product !== this.product || typeof change.version !== 'number' || !Number.isSafeInteger(change.version) || change.version < 0) {
      fail(400, 'The change names no version of this product.', 'invalid_request');
    }
    const account = subject!.sub as string;
    // An account this service has nothing for: no statement is fetched or kept.
    const known = !!this.db.query('SELECT 1 FROM account_links WHERE account=? UNION ALL SELECT 1 FROM room_owners WHERE account=? OR claim_account=? LIMIT 1').get(account, account, account);
    if (!known) return answer('unknown');
    const held = statementOf(this.db, account);
    if (held && held.version >= (change!.version as number)) return answer('held');
    try { await this.refresh(account); }
    catch { return { status: 503, body: { err: 'temporarily_unavailable', description: 'The entitlement could not be fetched. Send the notice again later.' } }; }
    return answer('changed');
  }

  // Rooms (lobby.ts) ------------------------------------------------------------------------------------------------

  async prepare(action: string, roomId: string, device: string): Promise<void> {
    if (!this.enforced || !['create', 'decide', 'link'].includes(action)) return;
    let account: string | undefined;
    try { account = action === 'create' ? linkedAccount(this.db, device) : roomOwner(this.db, roomId); } catch { return; }
    if (!account) return;
    const held = statementOf(this.db, account), now = this.now(), failed = this.failures.get(account);
    // Billing's rate limit holds for these too: free limits apply until the pause ends.
    if ((held && held.expiresAt > now) || now < this.pausedUntil || (failed && now >= failed.at && now - failed.at < FETCH_RETRY_MS)) return;
    // Never longer than INLINE_FETCH_MS, even behind a slower fetch already running: free limits apply until it lands.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.refresh(account, INLINE_FETCH_MS).catch(() => { /* logged */ }),
      new Promise<void>(resolve => { timer = setTimeout(resolve, INLINE_FETCH_MS); }),
    ]).finally(() => clearTimeout(timer));
  }

  createRoom(db: Database, room: { id: string; memberId: string; device: string }, person: string, now: number): Refusal | undefined {
    const account = accountOfPerson(db, person);
    let owner: string | null = null;
    if (account) {
      const plan = effectivePlan(statementOf(db, account), now);
      const owned = plan.limits.owned_rooms === null ? 0 : ownedRooms(db, account);
      const full = plan.limits.owned_rooms !== null && owned >= plan.limits.owned_rooms;
      if (this.enforced && full) {
        return { status: 402, code: 'plan-owned-rooms', message: `Your plan includes ${plan.limits.owned_rooms} room${plan.limits.owned_rooms === 1 ? '' : 's'}, and your account owns ${owned}. Upgrade, or delete a room first.` };
      }
      // A room past the plan's rooms (with enforcement off), or made without a paid plan, waits for one with room for it.
      if (takesRooms(plan) && !full) owner = account;
    }
    db.query('INSERT OR REPLACE INTO room_owners (room_id, person, account, since, used_at) VALUES (?,?,?,?,NULL)').run(room.id, person, owner, now);
    this.memberJoined(db, room.id, room.memberId, room.device);
    if (owner) this.workspaceCache.delete(owner);
    return undefined;
  }

  memberJoined(db: Database, roomId: string, memberId: string, device: string) {
    db.query('INSERT OR REPLACE INTO billing_people (room_id, member_id, device_id) VALUES (?,?,?)').run(roomId, memberId, device);
  }

  admission(db: Database, room: BillingRoom, request: { kind: string; linkedMemberId?: string; device: { id: string } }, now: number): Refusal | undefined {
    if (!this.enforced || request.kind === 'agent') return undefined;
    const owner = roomOwner(db, room.id);
    const { limits } = effectivePlan(owner ? statementOf(db, owner) : undefined, now);
    if (request.linkedMemberId) {
      // Another device of someone already here.
      const devices = room.devices.filter(d => d.memberId === request.linkedMemberId).length;
      if (limits.machines_per_person !== null && devices >= limits.machines_per_person) {
        return { status: 402, code: 'plan-machines-per-person', message: `This room's plan allows ${limits.machines_per_person} device${limits.machines_per_person === 1 ? '' : 's'} per person. Remove one first, or the room's owner can upgrade.` };
      }
      return undefined;
    }
    const people = peopleIn(room);
    if (limits.people_per_room !== null && people >= limits.people_per_room) {
      return { status: 402, code: 'plan-people-per-room', message: `This room has ${people} people, and its plan allows ${limits.people_per_room}. Someone can leave first, or the room's owner can add people.` };
    }
    if (owner && limits.workspace_people !== null) {
      // A new member is someone new unless they join with the very device another member of these rooms holds as their
      // own; and while the rooms are over the plan's people (a downgrade, a member's first device gone), nobody joins.
      const workspace = workspacePeople(db, owner);
      const full = workspace.count > limits.workspace_people || (workspace.count === limits.workspace_people && !workspace.includes(request.device.id));
      if (full) {
        return { status: 402, code: 'plan-workspace-people', message: `The rooms of this room's owner already have the ${limits.workspace_people} people their plan includes. The owner can add people.` };
      }
    }
    if (owner) this.workspaceCache.delete(owner);
    return undefined;
  }

  idleDeadline(db: Database, roomId: string, lastActive: number, now: number, idleMs: number): number | undefined {
    return idleDeadlineOf(db, roomId, lastActive, now, idleMs);
  }

  status(db: Database, room: BillingRoom, device: string, now: number): RoomPlan {
    const row = db.query('SELECT person, account, claim_account FROM room_owners WHERE room_id=?').get(room.id) as { person: string; account: string | null; claim_account: string | null } | null;
    const owner = row?.account ?? undefined;
    const plan = effectivePlan(owner ? statementOf(db, owner) : undefined, now);
    // Every member sees the limits that apply and the plan they come from; the account and its payment state are the owner's.
    const result: RoomPlan = { enforced: this.enforced, plan: plan.plan, limits: { ...plan.limits }, owned: owner !== undefined, people: peopleIn(room) };
    const viewer = linkedAccount(db, device);
    // The owning account's devices; for a room no account owns, those of the account it waits for, whose upgrade or
    // pick would bring it in: the account that let it go, or its creator's.
    const mine = viewer !== undefined && (owner !== undefined ? viewer === owner
      : row?.claim_account ? viewer === row.claim_account : !!row?.person && row.person === personOf(db, device));
    if (mine) {
      const s = statementOf(db, viewer!), own = effectivePlan(s, now);
      result.owner = { account: viewer!, billing: this.issuer, product: this.product, plan: own.plan, status: own.status, ownedRooms: ownedRooms(db, viewer!) };
      if (s && own.fromStatement && s.status === 'past_due' && s.graceUntil !== null) result.owner.graceUntil = s.graceUntil;
      if (own.lapsed) result.owner.lapsed = true;
      if (own.limits.workspace_people !== null) result.owner.workspacePeople = this.workspaceCount(db, viewer!, now);
    }
    return result;
  }

  private workspaceCount(db: Database, account: string, now: number) {
    const cached = this.workspaceCache.get(account);
    if (cached && now >= cached.at && now - cached.at < WORKSPACE_CACHE_MS) return cached.count;
    const count = workspacePeople(db, account).count;
    if (this.workspaceCache.size > 10_000) this.workspaceCache.clear();
    this.workspaceCache.set(account, { at: now, count });
    return count;
  }
}

const usage = `Usage (run as the service account, with MESHROOMS_BROWSER_DATA set to the service's data directory):
  bun run server/browser/billing.ts owner <room-id>
  bun run server/browser/billing.ts transfer-owner <room-id> <account-id|none>
  bun run server/browser/billing.ts statement <account-id>`;

/** Operator commands: who owns a room, moving it to another account (the explicit transfer), and an account's statement. */
export function billingCli(args: string[], db: Database, print: (line: string) => void = console.log, now = Date.now()) {
  const [command, room, target] = args;
  const roomId = (value: string | undefined) => value && /^[a-f0-9-]{36}$/.test(value) ? value : undefined;
  if (command === 'owner' && roomId(room)) {
    if (!db.query('SELECT 1 FROM rooms WHERE id=?').get(room)) throw new Error(`No room ${room}.`);
    print(roomOwner(db, room) ?? 'No account owns this room.');
    return;
  }
  if (command === 'transfer-owner' && roomId(room) && (target === 'none' || isAccountId(target))) {
    if (!transferRoomOwnership(db, room, target === 'none' ? null : target!, now)) throw new Error(`No room ${room}.`);
    print(target === 'none' ? `Room ${room} is no longer owned by an account.` : `Room ${room} is now owned by ${target}.`);
    return;
  }
  if (command === 'statement' && isAccountId(room)) {
    const s = statementOf(db, room);
    if (!s) { print('No statement held for this account.'); return; }
    const plan = effectivePlan(s, now);
    print([`${s.plan} (${s.status})`, `version ${s.version}`, `expires ${new Date(s.expiresAt).toISOString()}`, `applies: ${plan.plan}${plan.lapsed ? ' (lapsed)' : ''}`].join('\t'));
    return;
  }
  throw new Error(usage);
}

if (import.meta.main) {
  try {
    const path = admissionPath(dataDirectory());
    if (!existsSync(path)) throw new Error(`No admission database at ${path}. Set MESHROOMS_BROWSER_DATA to the service's data directory.`);
    const db = openAdmission(path);
    try { billingCli(process.argv.slice(2), db); } finally { db.close(); }
  } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
