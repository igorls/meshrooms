/**
 * Back up the browser coordinator's admission SQLite, and the relay's relay.sqlite beside it, while they run.
 *
 *   bun backup-admission.ts backup [--db <file>] [--relay-db <file>] [--out <dir>] [--keep-days 14] [--keep-min 3]
 *   bun backup-admission.ts verify <backup.sqlite>
 *
 * The relay database (undelivered envelopes for up to 72 hours, devices' sealed state, agents' wake registrations) is
 * found next to the admission database unless --relay-db names it. When it isn't there (the relay is off), only the
 * admission database is copied. Each gets its own verified copy and its own rotation (admission-*, relay-*).
 *
 * `VACUUM INTO` copies one consistent read snapshot (including committed pages still in the WAL)
 * into a new standalone database, without blocking the coordinator's writers in WAL mode. It uses
 * the same SQLite library as the coordinator (bun:sqlite), so the host needs no sqlite3 package.
 * The copy is written under a temporary name, checked with `PRAGMA integrity_check`, flushed and
 * only then renamed into place, so a listed backup is always a complete, verified file. The time of
 * the last run where every copy verified goes to last-backup.json next to the database, where the
 * coordinator's health endpoint reads it (MESHROOMS_BACKUP_MAX_AGE_HOURS). A relay copy that fails
 * leaves that record stale, so the health check and the off-site probe notice it.
 */
import { Database } from 'bun:sqlite';
import { chmodSync, chownSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const PREFIX = 'admission-';
const NAME = /^admission-(\d{8}T\d{6}Z)\.sqlite$/;
const RELAY_PREFIX = 'relay-';
const RELAY_NAME = /^relay-(\d{8}T\d{6}Z)\.sqlite$/;
/** The relay's own tables (server/browser/relay.ts). wake_registrations (wake-connector.ts) is there once wakes are on. */
export const RELAY_TABLES = ['relay_inbox', 'relay_sealed_state'] as const;
const RELAY_OPTIONAL_TABLES = ['wake_registrations'] as const;
export const TABLES = ['rooms', 'receipts', 'avatars', 'room_activity', 'closed_rooms', 'service_state', 'creation_invites', 'beta_admissions'] as const;
/** Tables introduced by ordered `PRAGMA user_version` schema migrations (server/browser/store.ts). */
export const VERSIONED_TABLES = [
  { minVersion: 1, table: 'room_devices' },
  { minVersion: 2, table: 'retired_devices' },
  { minVersion: 2, table: 'beta_revocations' },
  { minVersion: 3, table: 'room_rosters' },
] as const;
/**
 * Additive tables created on schema v3 without bumping `PRAGMA user_version` (rollback-safe): the room audit log, paid
 * plans' tables (server/browser/billing.ts), and sign-in's account links (only where sign-in is on).
 */
export const OPTIONAL_TABLES = ['room_audit_log', 'room_audit_anchors', 'room_owners', 'billing_statements', 'billing_people', 'account_links'] as const;
const DAY = 86_400_000;
/** Must match BACKUP_STATUS_FILE in server/browser/backup-status.ts (a test checks both sides). */
export const STATUS_FILE = 'last-backup.json';

type Options = { db: string; relayDb?: string; out: string; keepDays: number; keepMin: number; now: Date };

const log = (message: string, fields: Record<string, unknown> = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), message, ...fields }));
const stamp = (date: Date) => date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
const parseStamp = (value: string) => new Date(`${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}T${value.slice(9, 11)}:${value.slice(11, 13)}:${value.slice(13, 15)}Z`);

/** Flush a file (or, on POSIX, a directory entry) to disk. Windows cannot open directories for fsync. */
function fsyncPath(path: string, directory = false) {
  if (directory && process.platform === 'win32') return;
  const fd = openSync(path, directory ? 'r' : 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Integrity-check a database file and count its rows. Throws if it is not a healthy admission copy. */
export function verify(file: string) {
  const db = new Database(file, { readonly: true });
  try {
    const integrity = db.query('PRAGMA integrity_check').all().map(row => Object.values(row as object)[0]);
    if (integrity.length !== 1 || integrity[0] !== 'ok') throw new Error(`integrity_check failed for ${file}: ${integrity.slice(0, 5).join('; ')}`);
    const schemaVersion = (db.query('PRAGMA user_version').get() as { user_version: number }).user_version;
    const present = new Set(db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => (row as { name: string }).name));
    const counts: Record<string, number> = {};
    for (const table of TABLES) {
      if (!present.has(table)) throw new Error(`${file} has no ${table} table; it is not an admission database`);
      counts[table] = (db.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
    }
    for (const { minVersion, table } of VERSIONED_TABLES) {
      if (schemaVersion >= minVersion && !present.has(table)) {
        throw new Error(`${file} has no ${table} table; it is not a valid schema v${schemaVersion} admission database`);
      }
      if (present.has(table)) counts[table] = (db.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
    }
    const hasAuditLog = present.has('room_audit_log');
    const hasAuditAnchors = present.has('room_audit_anchors');
    if (hasAuditLog !== hasAuditAnchors) {
      throw new Error(`${file} has ${hasAuditLog ? 'room_audit_log without room_audit_anchors' : 'room_audit_anchors without room_audit_log'}; audit table pair is incomplete`);
    }
    for (const table of OPTIONAL_TABLES) {
      if (present.has(table)) counts[table] = (db.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
    }
    return { integrity: 'ok', schemaVersion, counts, bytes: statSync(file).size };
  } finally { db.close(); }
}

/** Integrity-check a relay database file and count its rows. Throws if it is not a healthy relay copy. */
export function verifyRelay(file: string) {
  const db = new Database(file, { readonly: true });
  try {
    const integrity = db.query('PRAGMA integrity_check').all().map(row => Object.values(row as object)[0]);
    if (integrity.length !== 1 || integrity[0] !== 'ok') throw new Error(`integrity_check failed for ${file}: ${integrity.slice(0, 5).join('; ')}`);
    const present = new Set(db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => (row as { name: string }).name));
    const counts: Record<string, number> = {};
    for (const table of [...RELAY_TABLES, ...RELAY_OPTIONAL_TABLES]) {
      if (!present.has(table)) {
        if ((RELAY_TABLES as readonly string[]).includes(table)) throw new Error(`${file} has no ${table} table; it is not a relay database`);
        continue;
      }
      counts[table] = (db.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
    }
    return { integrity: 'ok', counts, bytes: statSync(file).size };
  } finally { db.close(); }
}

/** Which check a backup file needs, by its name: relay copies are relay-*.sqlite (or the live relay.sqlite). */
export const verifyAny = (file: string) => (/^relay[-.]/.test(basename(file)) ? verifyRelay(file) : verify(file));

/**
 * A root process opening a WAL database can create its -wal/-shm files. SQLite gives such files the
 * database owner when it runs as root, but the service must never find root-owned sidecars, so check
 * and repair explicitly rather than rely on it.
 */
function repairSidecarOwnership(db: string) {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) return;
  const owner = statSync(db);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const file = db + suffix;
    if (!existsSync(file)) continue;
    const stat = statSync(file);
    if (stat.uid === owner.uid && stat.gid === owner.gid) continue;
    chownSync(file, owner.uid, owner.gid);
    log('repaired sidecar ownership', { file, uid: owner.uid, gid: owner.gid });
  }
}

/**
 * Record the last verified backup where the coordinator can read it (see server/browser/backup-status.ts): a small
 * JSON file in the admission data directory, owned like the database, mode 0600, replaced atomically.
 */
export function writeStatus(db: string, status: { at: number; file: string; bytes: number; relayFile?: string; relayBytes?: number }) {
  const dir = dirname(db);
  const file = join(dir, STATUS_FILE);
  const temporary = join(dir, `.${STATUS_FILE}.tmp`);
  writeFileSync(temporary, `${JSON.stringify(status)}
`, { mode: 0o600 });
  chmodSync(temporary, 0o600);
  if (typeof process.getuid === 'function' && process.getuid() === 0) { const owner = statSync(db); chownSync(temporary, owner.uid, owner.gid); }
  fsyncPath(temporary);
  renameSync(temporary, file);
  fsyncPath(dir, true);
}

/** A crash or a full disk can leave a .partial copy behind. It is never a valid backup; clear old ones first. */
export function sweepPartials(out: string, now: Date, olderThanMs = 3_600_000) {
  const removed: string[] = [];
  for (const name of readdirSync(out)) {
    if (!(name.startsWith(PREFIX) || name.startsWith(RELAY_PREFIX)) || !name.endsWith('.sqlite.partial')) continue;
    if (now.getTime() - statSync(join(out, name)).mtimeMs >= olderThanMs) { rmSync(join(out, name), { force: true }); removed.push(name); }
  }
  if (removed.length) log('removed stale partial copies', { removed });
  return removed;
}

/** Copy one live WAL database to `<out>/<prefix><stamp>.sqlite`, checked before it is renamed into place. */
function copyVerified(db: string, out: string, prefix: string, now: Date, check: (file: string) => { bytes: number }) {
  const final = join(out, `${prefix}${stamp(now)}.sqlite`);
  const partial = `${final}.partial`;
  if (existsSync(final)) throw new Error(`${final} already exists`);
  rmSync(partial, { force: true });
  const started = Date.now();
  try {
    const source = new Database(db, { readonly: true });
    try {
      source.exec('PRAGMA busy_timeout = 10000');
      source.query('VACUUM INTO ?').run(partial);
    } finally {
      source.close();
      repairSidecarOwnership(db);
    }
    chmodSync(partial, 0o600);
    const checked = check(partial);
    fsyncPath(partial);
    renameSync(partial, final);
    fsyncPath(out, true);
    log('backup complete', { file: final, ms: Date.now() - started, ...checked });
    return { final, bytes: checked.bytes };
  } catch (error) {
    // Includes a failed VACUUM INTO (for example ENOSPC): never leave the partial copy to fill the disk further.
    rmSync(partial, { force: true });
    throw error;
  }
}

export function backup(options: Options) {
  const db = resolve(options.db);
  const out = resolve(options.out);
  if (!existsSync(db)) throw new Error(`No admission database at ${db}`);
  // A relay database named on the command line must be there; the default one is only there when the relay is on.
  const relayDb = resolve(options.relayDb ?? join(dirname(db), 'relay.sqlite'));
  if (options.relayDb && !existsSync(relayDb)) throw new Error(`No relay database at ${relayDb}`);
  mkdirSync(out, { recursive: true, mode: 0o700 });
  chmodSync(out, 0o700);
  sweepPartials(out, options.now);
  const admission = copyVerified(db, out, PREFIX, options.now, verify);
  const relay = existsSync(relayDb) ? copyVerified(relayDb, out, RELAY_PREFIX, options.now, verifyRelay) : undefined;
  if (!relay) log('no relay database; only the admission database was copied', { relayDb });
  // Written only once every copy verified, so a failing relay copy leaves the health check's record stale.
  writeStatus(db, {
    at: options.now.getTime(), file: basename(admission.final), bytes: admission.bytes,
    ...(relay && { relayFile: basename(relay.final), relayBytes: relay.bytes }),
  });
  rotate(out, options);
  expirePreMigrationCopies(db, options);
  return admission.final;
}

/**
 * The room service keeps a full copy of the admission database before each schema migration, next to it
 * (`<db>.pre-v<N>-from-v<M>.bak`, server/browser/store.ts), and never touches it again. Once a run has verified a
 * backup, those copies are deleted when they are older than keepDays, like the daily ones: a migration can still be
 * rolled back for that long, and data deleted from rooms leaves every copy within the same time.
 */
export function expirePreMigrationCopies(db: string, { keepDays, now }: Pick<Options, 'keepDays' | 'now'>) {
  const dir = dirname(resolve(db));
  const name = new RegExp(`^${basename(db).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.pre-v\\d+-from-v\\d+\\.bak$`);
  const removed: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (!name.test(entry)) continue;
    const path = join(dir, entry);
    if (now.getTime() - statSync(path).mtimeMs <= keepDays * DAY) continue;
    rmSync(path, { force: true });
    removed.push(entry);
  }
  if (removed.length) log('removed pre-migration copies past the retention', { removed, keepDays });
  return removed;
}

/** Delete verified backups older than keepDays, always keeping the newest keepMin of each kind. */
export function rotate(out: string, options: Pick<Options, 'keepDays' | 'keepMin' | 'now'>) {
  return [...rotateKind(out, NAME, options), ...rotateKind(out, RELAY_NAME, options)];
}

function rotateKind(out: string, NAME: RegExp, { keepDays, keepMin, now }: Pick<Options, 'keepDays' | 'keepMin' | 'now'>) {
  const backups = readdirSync(out).map(name => ({ name, match: NAME.exec(name) })).filter(entry => entry.match)
    .map(entry => ({ name: entry.name, at: parseStamp(entry.match![1]).getTime() })).sort((a, b) => b.at - a.at);
  const removed: string[] = [];
  for (const [index, entry] of backups.entries()) {
    if (index < keepMin || now.getTime() - entry.at <= keepDays * DAY) continue;
    rmSync(join(out, entry.name)); removed.push(entry.name);
  }
  log('rotation complete', { kept: backups.length - removed.filter(name => NAME.test(name)).length, removed });
  return removed;
}

function parse(argv: string[]) {
  const [command = 'backup', ...rest] = argv;
  const options: Options = { db: '/var/lib/meshrooms-browser/admission.sqlite', out: '/var/backups/meshrooms-browser', keepDays: 14, keepMin: 3, now: new Date() };
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    const value = () => { const next = rest[++i]; if (next === undefined) throw new Error(`${flag} needs a value`); return next; };
    if (flag === '--db') options.db = value();
    else if (flag === '--relay-db') options.relayDb = value();
    else if (flag === '--out') options.out = value();
    else if (flag === '--keep-days') options.keepDays = Number(value());
    else if (flag === '--keep-min') options.keepMin = Number(value());
    else if (flag === '--now') options.now = new Date(value());
    else if (flag.startsWith('--')) throw new Error(`Unknown option ${flag}`);
    else positional.push(flag);
  }
  if (!(options.keepDays > 0) || !(options.keepMin >= 1) || Number.isNaN(options.now.getTime())) throw new Error('Invalid --keep-days, --keep-min or --now');
  return { command, options, positional };
}

if (import.meta.main) {
  try {
    const { command, options, positional } = parse(process.argv.slice(2));
    if (command === 'backup') backup(options);
    else if (command === 'verify' && positional.length === 1) log('verified', { file: resolve(positional[0]), ...verifyAny(positional[0]) });
    else throw new Error('Usage: backup-admission.ts backup [--db file] [--relay-db file] [--out dir] [--keep-days 14] [--keep-min 3] | verify <file>');
  } catch (error) {
    console.error(JSON.stringify({ at: new Date().toISOString(), message: 'backup failed', error: (error as Error).message }));
    process.exit(1);
  }
}
