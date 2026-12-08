/**
 * Back up the browser coordinator's admission SQLite, and the relay's relay.sqlite beside it, while they run.
 *
 *   bun backup-admission.ts backup [--db <file>] [--relay-db <file>] [--out <dir>] [--keep-days 14] [--keep-min 3] [--run-as meshrooms]
 *   bun backup-admission.ts verify <backup.sqlite>
 *
 * The relay database (undelivered envelopes for up to 72 hours, devices' sealed state, agents' wake registrations) is
 * found next to the admission database unless --relay-db names it. When it isn't there (the relay is off), only the
 * admission database is copied. Each gets its own verified copy and its own rotation (admission-*, relay-*).
 * The relay copy keeps devices' sealed state but leaves out the undelivered envelopes and the wake registrations
 * (RELAY_EXCLUDED_TABLES): their tables are there and empty. Both are worth little in a restore (an envelope is
 * delivered or expired within 72 hours, and the sender's history still holds it; an operator registers a wake again)
 * and a stolen backup would otherwise carry them for the whole retention, wake bearer keys included.
 *
 * `VACUUM INTO` copies one consistent read snapshot (including committed pages still in the WAL)
 * into a new standalone database, without blocking the coordinator's writers in WAL mode. It uses
 * the same SQLite library as the coordinator (bun:sqlite), so the host needs no sqlite3 package.
 * The copy is written under a temporary name, checked with `PRAGMA integrity_check`, flushed and
 * only then renamed into place, so a listed backup is always a complete, verified file. The time of
 * the last run where every copy verified goes to last-backup.json next to the database, where the
 * coordinator's health endpoint reads it (MESHROOMS_BACKUP_MAX_AGE_HOURS). A relay copy that fails
 * leaves that record stale, so the health check and the off-site probe notice it.
 *
 * Privilege split. The service account owns the data folder and can plant anything in it (symlinks, hard links,
 * directories under the names SQLite or this script use), so root never touches that folder. Everything inside it
 * runs in a child process as the service account (`--run-as`, through setpriv): taking the snapshot, which it
 * streams to the parent on stdout, writing last-backup.json, and expiring pre-migration copies. The root parent only
 * creates files in the root-only backup folder, with O_EXCL and mode 0600 from the start, and checks every entry it
 * touches there with lstat. Run as any other user (tests, a manual run), the child runs as that same user.
 *
 * Internal commands, run by `backup` in the child (never as root):
 *   bun backup-admission.ts snapshot --db <file> [--relay]   VACUUM INTO a private temporary file and stream it to stdout
 *                                                            (exit 3: no such database); --relay empties RELAY_EXCLUDED_TABLES first
 *   bun backup-admission.ts finish --db <file> --status <json> --keep-days <n> --now <iso>
 */
import { Database, constants as sqlite } from 'bun:sqlite';
import {
  chmodSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync,
  renameSync, rmSync, statfsSync, statSync, writeSync, type Stats,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

const PREFIX = 'admission-';
const NAME = /^admission-(\d{8}T\d{6}Z)\.sqlite$/;
const RELAY_PREFIX = 'relay-';
const RELAY_NAME = /^relay-(\d{8}T\d{6}Z)\.sqlite$/;
/** The relay's own tables (server/browser/relay.ts). wake_registrations (wake-connector.ts) is there once wakes are on. */
export const RELAY_TABLES = ['relay_inbox', 'relay_sealed_state'] as const;
const RELAY_OPTIONAL_TABLES = ['wake_registrations'] as const;
/**
 * Relay tables a backup carries empty: undelivered envelopes (ciphertext waiting for offline devices) and wake
 * registrations (webhook URLs and bearer keys, sealed under a key derived from MESHROOMS_RELAY_SECRET on the same host).
 */
export const RELAY_EXCLUDED_TABLES = ['relay_inbox', 'wake_registrations'] as const;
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
/** The snapshot child's exit code when the database is not there (the default relay.sqlite is optional). */
export const EXIT_ABSENT = 3;
/** Refuses to follow a symlink in the last path component. Windows has no such flag; there the lstat checks stand alone. */
const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const CREATE_NEW = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW;

type Options = { db: string; relayDb?: string; out: string; keepDays: number; keepMin: number; now: Date; runAs?: string };
type Status = { at: number; file: string; bytes: number; relayFile?: string; relayBytes?: number };

let logTo: 'stdout' | 'stderr' = 'stdout';
const log = (message: string, fields: Record<string, unknown> = {}) => {
  const line = JSON.stringify({ at: new Date().toISOString(), message, ...fields });
  if (logTo === 'stderr') console.error(line); else console.log(line);
};
const stamp = (date: Date) => date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
const parseStamp = (value: string) => new Date(`${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}T${value.slice(9, 11)}:${value.slice(11, 13)}:${value.slice(13, 15)}Z`);
const uid = () => (typeof process.getuid === 'function' ? process.getuid() : undefined);

/** Flush a directory entry to disk. Windows cannot open directories for fsync. */
function fsyncDirectory(path: string) {
  if (process.platform === 'win32') return;
  const fd = openSync(path, constants.O_RDONLY | O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** lstat that returns undefined for a missing path and never follows a symlink. */
function lstatIfPresent(path: string): Stats | undefined {
  try { return lstatSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

const kind = (stat: Stats) => (stat.isSymbolicLink() ? 'a symlink' : stat.isDirectory() ? 'a directory' : 'not a regular file');

/** Throw unless `path` is a plain file: not a symlink, a directory, a device or a FIFO. */
export function requireRegularFile(path: string, stat: Stats) {
  if (!stat.isFile()) throw new Error(`refusing ${path}: it is ${kind(stat)}`);
}

/**
 * The live database, checked by the account that owns it before SQLite opens it: a regular file with one link,
 * owned by this account, and SQLite's sidecar files (if any) regular files owned by this account too.
 */
export function checkLiveDatabase(db: string) {
  const stat = lstatIfPresent(db);
  if (!stat) return undefined;
  requireRegularFile(db, stat);
  if (stat.nlink !== 1) throw new Error(`refusing ${db}: it has ${stat.nlink} hard links`);
  const me = uid();
  requireOwner(db, stat, me);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const sidecar = lstatIfPresent(db + suffix);
    if (!sidecar) continue;
    requireRegularFile(db + suffix, sidecar);
    requireOwner(db + suffix, sidecar, me);
  }
  return stat;
}

/** This account's name for the remedy in requireOwner's message; the uid when the name cannot be read. */
function accountName(me: number) {
  try {
    const entry = readFileSync('/etc/passwd', 'utf8').split('\n').map(line => line.split(':')).find(fields => fields[2] === String(me));
    if (entry?.[0]) return entry[0];
  } catch { /* no /etc/passwd */ }
  return String(me);
}

/**
 * Throw unless a regular file in the data folder is owned by this account. A file left there by a root tool (an
 * older backup run's SQLite sidecar, say) is not this account's to take back, so the message names it and the
 * command a person with root runs once: `chown -h` changes the name itself and never follows a symlink.
 */
export function requireOwner(path: string, stat: Pick<Stats, 'uid'>, me: number | undefined, account = me === undefined ? '' : accountName(me)) {
  if (me === undefined || stat.uid === me) return;
  throw new Error(`refusing ${path}: owned by uid ${stat.uid}, not by this account (${me}). If it is a regular file with one link left by a root run, give it back as root with: chown -h ${account}: ${path}`);
}

/** Integrity-check a database file and count its rows. Throws if it is not a healthy admission copy. */
export function verify(file: string) {
  const db = new Database(file, { readonly: true });
  try {
    db.exec('PRAGMA trusted_schema = OFF');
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
    db.exec('PRAGMA trusted_schema = OFF');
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

/** verifyRelay, and refuse a copy that still holds rows of RELAY_EXCLUDED_TABLES. Root checks every relay copy with it. */
export function verifyRelayCopy(file: string) {
  const checked = verifyRelay(file);
  for (const table of RELAY_EXCLUDED_TABLES) {
    if (checked.counts[table]) throw new Error(`${file} still holds ${checked.counts[table]} rows of ${table}; a relay backup leaves them out`);
  }
  return { ...checked, excluded: [...RELAY_EXCLUDED_TABLES] };
}

/**
 * Empty RELAY_EXCLUDED_TABLES in a private snapshot (never the live database), then rebuild the file so their rows'
 * bytes are not left in free pages. The tables, their indexes and the inbox's cursor sequence stay, so a restored
 * relay starts as it would with nothing waiting, and new envelopes get cursors above every one in the backup.
 */
export function stripRelayCopy(copy: string) {
  const db = new Database(copy);
  try {
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA secure_delete = ON');
    const present = new Set(db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => (row as { name: string }).name));
    db.transaction(() => {
      for (const table of RELAY_EXCLUDED_TABLES) if (present.has(table)) db.exec(`DELETE FROM ${table}`);
    })();
    db.exec('VACUUM');
  } finally { db.close(); }
}

/** Create `path` as a new file (never through an existing name or symlink), write `body`, flush it, close it. */
function writeNewFile(path: string, body: string | Uint8Array) {
  const fd = openSync(path, CREATE_NEW, 0o600);
  try {
    const bytes = typeof body === 'string' ? Buffer.from(body) : body;
    for (let at = 0; at < bytes.length;) at += writeSync(fd, bytes, at, bytes.length - at);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

/**
 * Record the last verified backup where the coordinator can read it (see server/browser/backup-status.ts): a small
 * JSON file in the admission data directory, mode 0600, replaced atomically. It runs as the service account (the
 * `finish` child), so the file is owned like the database without any chown. A planted temporary name is unlinked,
 * never followed, and the new one is created exclusively; rename replaces the name and never follows a symlink.
 */
export function writeStatus(db: string, status: Status) {
  const dir = dirname(db);
  const file = join(dir, STATUS_FILE);
  const temporary = join(dir, `.${STATUS_FILE}.tmp`);
  rmSync(temporary, { force: true });
  writeNewFile(temporary, `${JSON.stringify(status)}\n`);
  renameSync(temporary, file);
  fsyncDirectory(dir);
}

/** A backup folder entry this script manages must be a regular file; anything else means someone else was here. */
function managedEntry(out: string, name: string) {
  const path = join(out, name);
  const stat = lstatSync(path);
  requireRegularFile(path, stat);
  return { path, stat };
}

/** A crash or a full disk can leave a .partial copy behind. It is never a valid backup; clear old ones first. */
export function sweepPartials(out: string, now: Date, olderThanMs = 3_600_000) {
  const removed: string[] = [];
  for (const name of readdirSync(out)) {
    if (!(name.startsWith(PREFIX) || name.startsWith(RELAY_PREFIX)) || !name.endsWith('.sqlite.partial')) continue;
    const { path, stat } = managedEntry(out, name);
    if (now.getTime() - stat.mtimeMs >= olderThanMs) { rmSync(path); removed.push(name); }
  }
  if (removed.length) log('removed stale partial copies', { removed });
  return removed;
}

/** Room kept free beyond the copies themselves, so a backup never takes a filesystem's last bytes. */
export const FREE_SPACE_MARGIN = 64 * 1024 * 1024;

/**
 * While one copy is taken, two full copies exist at once: the service account's snapshot in its temporary folder
 * and root's copy in the backup folder. Before each copy, check there is room for both (1.25 times the newest
 * earlier copy of that kind each, plus FREE_SPACE_MARGIN), summed when both folders are on one filesystem. With no
 * earlier copy there is nothing to estimate from; a full disk then still fails cleanly, without a partial file.
 */
export function requireFreeSpace(out: string, kind: RegExp, { stage = tmpdir(), free = (dir: string) => { const s = statfsSync(dir); return s.bavail * s.bsize; }, device = (dir: string) => statSync(dir).dev } = {}) {
  let last: { name: string; size: number } | undefined;
  for (const name of readdirSync(out).filter(name => kind.test(name)).sort()) last = { name, size: managedEntry(out, name).stat.size };
  if (!last) return undefined;
  const copy = Math.ceil(last.size * 1.25);
  const needs = device(stage) === device(out) ? [{ dir: out, bytes: 2 * copy + FREE_SPACE_MARGIN }]
    : [{ dir: stage, bytes: copy + FREE_SPACE_MARGIN }, { dir: out, bytes: copy + FREE_SPACE_MARGIN }];
  const mib = (bytes: number) => `${Math.ceil(bytes / 1048576)} MiB`;
  for (const { dir, bytes } of needs) {
    const available = free(dir);
    if (available < bytes) {
      throw new Error(`not enough free space in ${dir}: ${mib(available)} free, about ${mib(bytes)} needed (the temporary snapshot${needs.length === 1 ? ' and the backup copy' : ''} of a database like ${last.name}, ${mib(last.size)}, plus ${mib(FREE_SPACE_MARGIN)}); free space there and run it again`);
    }
  }
  return needs;
}

/**
 * The backup folder: created 0700 if missing, and refused unless it is a real directory (not a symlink) owned by the
 * user running the backup. Its parent is root's, so nobody else can swap it between this check and the writes.
 */
export function prepareBackupFolder(out: string) {
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const stat = lstatSync(out);
  if (!stat.isDirectory()) throw new Error(`refusing backup folder ${out}: it is ${kind(stat)}`);
  const me = uid();
  if (me !== undefined && stat.uid !== me) throw new Error(`refusing backup folder ${out}: owned by uid ${stat.uid}, not ${me}`);
  chmodSync(out, 0o700);
}

/**
 * The command that runs one data-side step. As root it drops to the service account with setpriv (real, effective
 * and saved ids, that account's groups, no inheritable capabilities); as anyone else it runs as that same user.
 */
export function childCommand(args: string[], { asUid = uid(), runAs, bun = process.execPath, script = import.meta.path }: { asUid?: number; runAs?: string; bun?: string; script?: string } = {}) {
  const command = [bun, script, ...args];
  if (asUid !== 0) return command;
  if (!runAs || !/^[a-z_][a-z0-9_-]*$/.test(runAs) || runAs === 'root') {
    throw new Error(`running as root needs --run-as <service account> (not root), got ${JSON.stringify(runAs ?? '')}`);
  }
  return ['setpriv', `--reuid=${runAs}`, `--regid=${runAs}`, '--init-groups', '--inh-caps=-all', '--', ...command];
}

function childEnvironment(asRoot: boolean) {
  const env: Record<string, string> = asRoot
    ? Object.fromEntries(Object.entries({ PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, LANG: 'C.UTF-8' }).filter(([, value]) => value !== undefined)) as Record<string, string>
    : { ...process.env } as Record<string, string>;
  // The child's account cannot write root's cache, and nothing it caches should outlive the run.
  env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = '0';
  return env;
}

/**
 * The last error the child reported on stderr, to explain its failure without repeating anything else. When it
 * logged none (setpriv itself refused, for example an unknown account), its last line.
 */
function childError(stderr: string) {
  const lines = stderr.trim().split('\n').filter(Boolean);
  for (const line of [...lines].reverse()) {
    try { const parsed = JSON.parse(line) as { error?: unknown }; if (typeof parsed.error === 'string') return parsed.error; } catch { /* not a log line */ }
  }
  return lines.at(-1)?.slice(0, 300);
}

/** Run one data-side step as the service account. Its stdout goes to `stdoutFd` when given; its log is passed on. */
export async function runChild(args: string[], runAs: string | undefined, stdoutFd?: number) {
  const asRoot = uid() === 0;
  const child = Bun.spawn(childCommand(args, { runAs }), {
    cwd: asRoot ? '/' : undefined, env: childEnvironment(asRoot), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
  });
  const stderr = new Response(child.stderr).text();
  // A failed write (for example a full backup disk) stops the copy but not the reading: as root the child runs as
  // another account, which root without CAP_KILL cannot signal, so it is drained until it exits rather than left
  // blocked on a pipe nobody reads. The write's own error is what the run reports.
  let failed: { error: unknown } | undefined;
  for await (const chunk of child.stdout) {
    if (stdoutFd === undefined || failed) continue;
    try {
      for (let at = 0; at < chunk.length;) at += writeSync(stdoutFd, chunk, at, chunk.length - at);
    } catch (error) { failed = { error }; }
  }
  const code = await child.exited;
  const text = await stderr;
  if (text) process.stderr.write(text.endsWith('\n') ? text : `${text}\n`);
  if (failed) throw failed.error;
  return { code, error: childError(text) };
}

/**
 * Copy one live WAL database to `<out>/<prefix><stamp>.sqlite`, checked before it is renamed into place. The service
 * account takes the snapshot and streams it; root writes it into a file it created itself. Returns undefined when an
 * optional database is not there.
 */
async function copyVerified(db: string, out: string, prefix: string, now: Date, check: (file: string) => { bytes: number }, { label, optional, runAs }: { label: string; optional: boolean; runAs?: string }) {
  const final = join(out, `${prefix}${stamp(now)}.sqlite`);
  const partial = `${final}.partial`;
  if (lstatIfPresent(final)) throw new Error(`${final} already exists`);
  const left = lstatIfPresent(partial);
  if (left) { requireRegularFile(partial, left); rmSync(partial); }
  requireFreeSpace(out, prefix === RELAY_PREFIX ? RELAY_NAME : NAME);
  const started = Date.now();
  const fd = openSync(partial, CREATE_NEW, 0o600);
  let open = true;
  try {
    const { code, error } = await runChild(['snapshot', '--db', db, ...(prefix === RELAY_PREFIX ? ['--relay'] : [])], runAs, fd);
    if (code === EXIT_ABSENT) {
      if (!optional) throw new Error(`No ${label} database at ${db}`);
      closeSync(fd); open = false; rmSync(partial);
      return undefined;
    }
    if (code !== 0) throw new Error(`the snapshot of ${db} failed (exit ${code})${error ? `: ${error}` : ''}`);
    fchmodSync(fd, 0o600);
    fsyncSync(fd);
    if (fstatSync(fd).size === 0) throw new Error(`the snapshot of ${db} was empty`);
    closeSync(fd); open = false;
    const checked = check(partial);
    renameSync(partial, final);
    fsyncDirectory(out);
    log('backup complete', { file: final, ms: Date.now() - started, ...checked });
    return { final, bytes: checked.bytes };
  } catch (error) {
    // Includes a failed VACUUM INTO (for example ENOSPC): never leave the partial copy to fill the disk further.
    if (open) closeSync(fd);
    rmSync(partial, { force: true });
    throw error;
  }
}

export async function backup(options: Options) {
  const db = resolve(options.db);
  const out = resolve(options.out);
  if (uid() === 0) childCommand([], { runAs: options.runAs }); // fail before writing anything when --run-as is unusable
  // A relay database named on the command line must be there; the default one is only there when the relay is on.
  const relayDb = resolve(options.relayDb ?? join(dirname(db), 'relay.sqlite'));
  prepareBackupFolder(out);
  sweepPartials(out, options.now);
  const admission = (await copyVerified(db, out, PREFIX, options.now, verify, { label: 'admission', optional: false, runAs: options.runAs }))!;
  const relay = await copyVerified(relayDb, out, RELAY_PREFIX, options.now, verifyRelayCopy, { label: 'relay', optional: !options.relayDb, runAs: options.runAs });
  if (!relay) log('no relay database; only the admission database was copied', { relayDb });
  // Written only once every copy verified, so a failing relay copy leaves the health check's record stale.
  const status: Status = {
    at: options.now.getTime(), file: basename(admission.final), bytes: admission.bytes,
    ...(relay && { relayFile: basename(relay.final), relayBytes: relay.bytes }),
  };
  const finished = await runChild(['finish', '--db', db, '--status', JSON.stringify(status), '--keep-days', String(options.keepDays), '--now', options.now.toISOString()], options.runAs);
  if (finished.code !== 0) throw new Error(`recording the backup next to ${db} failed (exit ${finished.code})${finished.error ? `: ${finished.error}` : ''}`);
  rotate(out, options);
  return admission.final;
}

/**
 * The service account's side of a copy: check the live database, `VACUUM INTO` a file in a private temporary folder,
 * for the relay database empty the tables a backup leaves out (in that copy only), and stream it to stdout. Returns
 * false when the database is not there.
 */
export async function snapshot(db: string, { relay = false }: { relay?: boolean } = {}) {
  if (uid() === 0) throw new Error('snapshot never runs as root; the backup command runs it as --run-as');
  if (!checkLiveDatabase(db)) return false;
  const stage = mkdtempSync(join(tmpdir(), 'meshrooms-snapshot-'));
  try {
    const copy = join(stage, 'copy.sqlite');
    // NOFOLLOW refuses a symlink swapped in after the check above (SQLite's Unix VFS; Windows ignores it).
    const source = new Database(db, sqlite.SQLITE_OPEN_READONLY | sqlite.SQLITE_OPEN_NOFOLLOW);
    try {
      source.exec('PRAGMA busy_timeout = 10000');
      source.query('VACUUM INTO ?').run(copy);
    } finally { source.close(); }
    if (relay) stripRelayCopy(copy);
    await Bun.write(Bun.stdout, Bun.file(copy));
    return true;
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

/** The service account's side of a verified run: expire old pre-migration copies, then record the run's time. */
export function finish(db: string, status: Status, options: Pick<Options, 'keepDays' | 'now'>) {
  if (uid() === 0) throw new Error('finish never runs as root; the backup command runs it as --run-as');
  if (!Number.isSafeInteger(status.at) || typeof status.file !== 'string' || !NAME.test(status.file) || !Number.isSafeInteger(status.bytes)) {
    throw new Error('finish needs a status with at, file and bytes');
  }
  expirePreMigrationCopies(db, options);
  writeStatus(db, status);
}

/**
 * The room service keeps a full copy of the admission database before each schema migration, next to it
 * (`<db>.pre-v<N>-from-v<M>.bak`, server/browser/store.ts), and never touches it again. Once a run has verified a
 * backup, those copies are deleted when they are older than keepDays, like the daily ones: a migration can still be
 * rolled back for that long, and data deleted from rooms leaves every copy within the same time. Runs as the service
 * account; anything under such a name that is not a regular file stops the run.
 */
export function expirePreMigrationCopies(db: string, { keepDays, now }: Pick<Options, 'keepDays' | 'now'>) {
  const dir = dirname(resolve(db));
  const name = new RegExp(`^${basename(db).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.pre-v\\d+-from-v\\d+\\.bak$`);
  const removed: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (!name.test(entry)) continue;
    const { path, stat } = managedEntry(dir, entry);
    if (now.getTime() - stat.mtimeMs <= keepDays * DAY) continue;
    rmSync(path);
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
    .map(entry => ({ name: entry.name, path: managedEntry(out, entry.name).path, at: parseStamp(entry.match![1]).getTime() })).sort((a, b) => b.at - a.at);
  const removed: string[] = [];
  for (const [index, entry] of backups.entries()) {
    if (index < keepMin || now.getTime() - entry.at <= keepDays * DAY) continue;
    rmSync(entry.path); removed.push(entry.name);
  }
  log('rotation complete', { kept: backups.length - removed.filter(name => NAME.test(name)).length, removed });
  return removed;
}

function parse(argv: string[]) {
  const [command = 'backup', ...rest] = argv;
  const options: Options = { db: '/var/lib/meshrooms-browser/admission.sqlite', out: '/var/backups/meshrooms-browser', keepDays: 14, keepMin: 3, now: new Date(), runAs: 'meshrooms' };
  const positional: string[] = [];
  let status: string | undefined;
  let relay = false;
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    const value = () => { const next = rest[++i]; if (next === undefined) throw new Error(`${flag} needs a value`); return next; };
    if (flag === '--db') options.db = value();
    else if (flag === '--relay-db') options.relayDb = value();
    else if (flag === '--out') options.out = value();
    else if (flag === '--keep-days') options.keepDays = Number(value());
    else if (flag === '--keep-min') options.keepMin = Number(value());
    else if (flag === '--now') options.now = new Date(value());
    else if (flag === '--run-as') options.runAs = value();
    else if (flag === '--status' && command === 'finish') status = value();
    else if (flag === '--relay' && command === 'snapshot') relay = true;
    else if (flag.startsWith('--')) throw new Error(`Unknown option ${flag}`);
    else positional.push(flag);
  }
  if (!(options.keepDays > 0) || !(options.keepMin >= 1) || Number.isNaN(options.now.getTime())) throw new Error('Invalid --keep-days, --keep-min or --now');
  return { command, options, positional, status, relay };
}

if (import.meta.main) {
  try {
    const { command, options, positional, status, relay } = parse(process.argv.slice(2));
    if (command === 'backup') await backup(options);
    else if (command === 'verify' && positional.length === 1) log('verified', { file: resolve(positional[0]), ...verifyAny(positional[0]) });
    else if (command === 'snapshot') {
      // stdout carries the copy itself, so this side logs to stderr only.
      logTo = 'stderr';
      if (!(await snapshot(resolve(options.db), { relay }))) process.exit(EXIT_ABSENT);
    } else if (command === 'finish' && status) {
      logTo = 'stderr';
      finish(resolve(options.db), JSON.parse(status) as Status, options);
    } else throw new Error('Usage: backup-admission.ts backup [--db file] [--relay-db file] [--out dir] [--keep-days 14] [--keep-min 3] [--run-as user] | verify <file>');
  } catch (error) {
    console.error(JSON.stringify({ at: new Date().toISOString(), message: 'backup failed', error: (error as Error).message }));
    process.exit(1);
  }
}
