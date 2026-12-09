import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { closeSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  backup, childCommand, FREE_SPACE_MARGIN, RELAY_EXCLUDED_TABLES, requireFreeSpace, requireOwner, rotate, runChild, STATUS_FILE, verify, verifyAny,
  verifyRelay, verifyRelayCopy,
} from '../deploy/backup/backup-admission';
import { BACKUP_STATUS_FILE, backupFreshness } from '../server/browser/backup-status';
import { BrowserLobby } from '../server/browser/lobby';
import { RelayService } from '../server/browser/relay';
import { WakeConnector } from '../server/browser/wake-connector';
import { CURRENT_SCHEMA_VERSION } from '../server/browser/store';

test('backs up a live WAL admission database into a verified standalone copy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'meshrooms-backup-'));
  const db = join(dir, 'data', 'admission.sqlite');
  const out = join(dir, 'backups');
  mkdirSync(join(dir, 'data'));
  const lobby = new BrowserLobby(db, { origin: 'http://127.0.0.1:4320' });
  // A second writer keeps the committed rows in the WAL, as with a running coordinator.
  const writer = new Database(db);
  try {
    writer.exec('PRAGMA wal_autocheckpoint = 0');
    writer.query('INSERT INTO rooms (id, body) VALUES (?, ?)').run('room-1', '{}');
    const file = await backup({ db, out, keepDays: 14, keepMin: 3, now: new Date('2026-09-29T03:15:00Z') });
    expect(file.endsWith('admission-20260929T031500Z.sqlite')).toBe(true);
    const checked = verify(file);
    expect(checked.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(checked.counts).toEqual({
      rooms: 1, receipts: 0, avatars: 0, room_activity: 0, closed_rooms: 0, service_state: 1, creation_invites: 0, beta_admissions: 0,
      room_devices: 0, retired_devices: 0, beta_revocations: 0, room_rosters: 0, room_audit_log: 0, room_audit_anchors: 0,
      room_owners: 0, billing_statements: 0, billing_people: 0,
    });
    expect(readdirSync(out).filter(name => name.endsWith('.partial'))).toEqual([]);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    // The copy is standalone: no WAL of its own.
    expect(existsSync(`${file}-wal`)).toBe(false);
    // The coordinator reads the success time from the data directory.
    expect(STATUS_FILE).toBe(BACKUP_STATUS_FILE);
    const status = JSON.parse(readFileSync(join(dir, 'data', STATUS_FILE), 'utf8'));
    expect(status).toMatchObject({ at: Date.parse('2026-09-29T03:15:00Z'), file: 'admission-20260929T031500Z.sqlite' });
    if (process.platform !== 'win32') expect(statSync(join(dir, 'data', STATUS_FILE)).mode & 0o777).toBe(0o600);
    expect(backupFreshness(join(dir, 'data'), 26, () => Date.parse('2026-09-30T03:00:00Z'))()).toBe(true);
    expect(backupFreshness(join(dir, 'data'), 26, () => Date.parse('2026-09-30T06:00:00Z'))()).toBe(false);
    await expect(backup({ db, out, keepDays: 14, keepMin: 3, now: new Date('2026-09-29T03:15:00Z') })).rejects.toThrow(/already exists/);
  } finally { writer.close(); lobby.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('refuses a file that is not a healthy admission database', () => {
  const dir = mkdtempSync(join(tmpdir(), 'meshrooms-backup-'));
  try {
    const other = join(dir, 'other.sqlite');
    const db = new Database(other); db.exec('CREATE TABLE unrelated (a)'); db.close();
    expect(() => verify(other)).toThrow(/no rooms table/);
    const incomplete = join(dir, 'incomplete.sqlite');
    const partial = new Database(incomplete);
    partial.exec('CREATE TABLE rooms (id TEXT PRIMARY KEY, body TEXT NOT NULL); CREATE TABLE receipts (id TEXT); CREATE TABLE avatars (id TEXT);');
    partial.close();
    expect(() => verify(incomplete)).toThrow(/no room_activity table/);
    const junk = join(dir, 'junk.sqlite');
    writeFileSync(junk, 'SQLite format 3\0' + 'x'.repeat(200));
    expect(() => verify(junk)).toThrow();
    // A schema v2 backup missing migrated tables (`room_devices` or `retired_devices`) is refused.
    const missingRetired = join(dir, 'missing-retired.sqlite');
    const lobby = new BrowserLobby(missingRetired, { origin: 'http://127.0.0.1:4320' });
    lobby.close();
    const edit = new Database(missingRetired);
    edit.exec('DROP TABLE retired_devices');
    edit.close();
    expect(() => verify(missingRetired)).toThrow(/no retired_devices table/);
    const missingRoomDevices = join(dir, 'missing-room-devices.sqlite');
    const lobby2 = new BrowserLobby(missingRoomDevices, { origin: 'http://127.0.0.1:4320' });
    lobby2.close();
    const edit2 = new Database(missingRoomDevices);
    edit2.exec('DROP TABLE room_devices');
    edit2.close();
    expect(() => verify(missingRoomDevices)).toThrow(/no room_devices table/);
    // A backup with only half of the optional room audit table pair is refused.
    const missingAuditAnchors = join(dir, 'missing-audit-anchors.sqlite');
    const lobby3 = new BrowserLobby(missingAuditAnchors, { origin: 'http://127.0.0.1:4320' });
    lobby3.close();
    const edit3 = new Database(missingAuditAnchors);
    edit3.exec('DROP TABLE room_audit_anchors');
    edit3.close();
    expect(() => verify(missingAuditAnchors)).toThrow(/room_audit_log without room_audit_anchors/);
    // Pre-migration v0 backups (all base tables, user_version=0) still pass pre-deploy backup verification.
    const legacyV0 = join(dir, 'legacy-v0.sqlite');
    const v0 = new Database(legacyV0);
    v0.exec('CREATE TABLE rooms (id TEXT PRIMARY KEY, body TEXT NOT NULL); CREATE TABLE receipts (id TEXT); CREATE TABLE avatars (id TEXT); CREATE TABLE room_activity (id TEXT); CREATE TABLE closed_rooms (id TEXT); CREATE TABLE service_state (key TEXT); CREATE TABLE creation_invites (id TEXT); CREATE TABLE beta_admissions (device TEXT);');
    v0.close();
    expect(verify(legacyV0).schemaVersion).toBe(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('rotation keeps 14 days and never fewer than the newest three', () => {
  const dir = mkdtempSync(join(tmpdir(), 'meshrooms-backup-'));
  try {
    const names = ['20260901T031500Z', '20260902T031500Z', '20260903T031500Z', '20260904T031500Z', '20260920T031500Z'].map(at => `admission-${at}.sqlite`);
    for (const name of [...names, 'unrelated.txt']) writeFileSync(join(dir, name), '');
    // Only one backup is inside the window; the two newest old ones are kept as the minimum.
    expect(rotate(dir, { keepDays: 14, keepMin: 3, now: new Date('2026-09-29T04:00:00Z') }).sort()).toEqual([names[0], names[1]]);
    expect(readdirSync(dir).sort()).toEqual([names[2], names[3], names[4], 'unrelated.txt'].sort());
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a failed backup leaves no partial copy and no success record, and stale partials are swept', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'meshrooms-backup-'));
  try {
    const out = join(dir, 'backups');
    mkdirSync(out);
    const stale = join(out, 'admission-20260101T000000Z.sqlite.partial');
    writeFileSync(stale, 'left by a crash');
    utimesSync(stale, new Date('2026-09-29T00:00:00Z'), new Date('2026-09-29T00:00:00Z'));
    const junk = join(dir, 'admission.sqlite');
    writeFileSync(junk, 'SQLite format 3\0' + 'x'.repeat(200));
    await expect(backup({ db: junk, out, keepDays: 14, keepMin: 3, now: new Date('2026-09-29T03:15:00Z') })).rejects.toThrow();
    expect(readdirSync(out)).toEqual([]);
    expect(existsSync(join(dir, STATUS_FILE))).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const inbox = (db: Database, frame: string) => db.query(
  'INSERT INTO relay_inbox (room_id, recipient_id, sender_id, frame_id, envelope_json, bytes, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
).run('room-1', 'device-b', 'device-a', frame, '{"sealed":"..."}', 16, 1, 9_999_999_999_999);

test('backs up a live relay database beside the admission one, without its envelopes and wake registrations, and the copy restores into a working relay', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'meshrooms-backup-'));
  const data = join(dir, 'data');
  const out = join(dir, 'backups');
  mkdirSync(data);
  const relayDb = join(data, 'relay.sqlite');
  const secret = 'relay-secret-'.padEnd(40, 'x');
  const lobby = new BrowserLobby(join(data, 'admission.sqlite'), { origin: 'http://127.0.0.1:4320' });
  const wakes = new WakeConnector({ dbPath: relayDb, secret, hostAllowlist: ['hooks.example.com'] });
  const relay = new RelayService({ lobby, wakeConnector: wakes, dbPath: relayDb });
  // Like the running coordinator: the relay's rows are still in its WAL when the copy is taken.
  const writer = new Database(relayDb);
  try {
    writer.exec('PRAGMA wal_autocheckpoint = 0');
    inbox(writer, 'frame-1');
    writer.query('UPDATE relay_inbox SET envelope_json = ?').run('{"sealed":"undelivered-envelope-marker"}');
    inbox(writer, 'frame-2');
    writer.query('INSERT INTO relay_sealed_state (room_id, device_id, state, bytes, updated_at) VALUES (?, ?, ?, ?, ?)').run('room-1', 'device-b', 'c2VhbGVk', 8, 1);
    const { inboxId } = wakes.register('room-1', 'device-b', 'https://hooks.example.com/routine/wake-url-marker', 'wake-bearer-key-marker', undefined, 'operator');
    const wakeRow = writer.query('SELECT ct FROM wake_registrations').get() as { ct: Uint8Array };
    const seq = (writer.query("SELECT seq FROM sqlite_sequence WHERE name = 'relay_inbox'").get() as { seq: number }).seq;
    expect(seq).toBe(2);

    await backup({ db: join(data, 'admission.sqlite'), out, keepDays: 14, keepMin: 3, now: new Date('2026-12-01T03:15:00Z') });
    expect(readdirSync(out).sort()).toEqual(['admission-20261201T031500Z.sqlite', 'relay-20261201T031500Z.sqlite']);
    const copy = join(out, 'relay-20261201T031500Z.sqlite');
    // The tables are there and empty; devices' sealed state is kept.
    expect(verifyRelay(copy).counts).toEqual({ relay_inbox: 0, relay_sealed_state: 1, wake_registrations: 0 });
    expect(verifyRelayCopy(copy).excluded).toEqual([...RELAY_EXCLUDED_TABLES]);
    // Nothing of the left-out rows is still in the file's free pages.
    const bytes = readFileSync(copy);
    expect(bytes.includes('undelivered-envelope-marker')).toBe(false);
    expect(bytes.includes(inboxId)).toBe(false);
    expect(bytes.includes(Buffer.from(wakeRow.ct))).toBe(false);
    expect(existsSync(`${copy}-wal`)).toBe(false);
    if (process.platform !== 'win32') expect(statSync(copy).mode & 0o777).toBe(0o600);
    // The live database is untouched.
    expect((writer.query('SELECT COUNT(*) AS n FROM relay_inbox').get() as { n: number }).n).toBe(2);
    expect(wakes.hasRegistration('room-1', 'device-b')).toBe(true);
    // Root refuses a relay copy that still holds them.
    expect(() => verifyRelayCopy(relayDb)).toThrow(/still holds 2 rows of relay_inbox/);
    // The health check's record names both copies.
    expect(JSON.parse(readFileSync(join(data, STATUS_FILE), 'utf8'))).toMatchObject({
      at: Date.parse('2026-12-01T03:15:00Z'), file: 'admission-20261201T031500Z.sqlite', relayFile: 'relay-20261201T031500Z.sqlite',
    });

    // Restore drill: the copy, alone in a clean folder, opens as a relay with its wake connector, as main.ts runs them.
    const restored = join(dir, 'restored');
    mkdirSync(restored);
    const restoredDb = join(restored, 'relay.sqlite');
    writeFileSync(restoredDb, readFileSync(copy));
    const lobby2 = new BrowserLobby(join(restored, 'admission.sqlite'), { origin: 'http://127.0.0.1:4320' });
    const wakes2 = new WakeConnector({ dbPath: restoredDb, secret, hostAllowlist: ['hooks.example.com'] });
    const relay2 = new RelayService({ lobby: lobby2, wakeConnector: wakes2, dbPath: restoredDb });
    try {
      // No wake fires until the operator registers again; the stored "who may wake" went with the registration.
      expect(wakes2.hasRegistration('room-1', 'device-b')).toBe(false);
      expect(wakes2.wakeFrom('room-1', 'device-b')).toBeUndefined();
      expect(await wakes2.notify('room-1', 'device-b', 'device-a', 1)).toBe('unregistered');
      expect(wakes2.register('room-1', 'device-b', 'https://hooks.example.com/routine/again', 'new-key', undefined, 'operator').wakeFrom).toBe('operator');
      expect(wakes2.hasRegistration('room-1', 'device-b')).toBe(true);
    } finally { relay2.close(); wakes2.close(); lobby2.close(); }
    const check = new Database(restoredDb);
    try {
      expect(check.query('SELECT state FROM relay_sealed_state').all()).toEqual([{ state: 'c2VhbGVk' }]);
      expect(check.query('SELECT frame_id FROM relay_inbox').all()).toEqual([]);
      // The inbox's cursor sequence survives, so a new envelope's cursor is above every one a client has seen.
      inbox(check, 'frame-3');
      expect(check.query('SELECT cursor FROM relay_inbox').all()).toEqual([{ cursor: seq + 1 }]);
    } finally { check.close(); }
  } finally { writer.close(); relay.close(); wakes.close(); lobby.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a relay copy that fails leaves the health record stale, and a named relay database must exist', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'meshrooms-backup-'));
  const data = join(dir, 'data');
  const out = join(dir, 'backups');
  mkdirSync(data);
  const lobby = new BrowserLobby(join(data, 'admission.sqlite'), { origin: 'http://127.0.0.1:4320' });
  try {
    writeFileSync(join(data, 'relay.sqlite'), 'SQLite format 3\0' + 'x'.repeat(200));
    const now = new Date('2026-12-01T03:15:00Z');
    await expect(backup({ db: join(data, 'admission.sqlite'), out, keepDays: 14, keepMin: 3, now })).rejects.toThrow();
    // The admission copy is kept (it verified), but no success is recorded and no relay partial is left.
    expect(readdirSync(out)).toEqual(['admission-20261201T031500Z.sqlite']);
    expect(existsSync(join(data, STATUS_FILE))).toBe(false);
    await expect(backup({ db: join(data, 'admission.sqlite'), relayDb: join(data, 'missing.sqlite'), out, keepDays: 14, keepMin: 3, now: new Date('2026-12-02T03:15:00Z') }))
      .rejects.toThrow(/No relay database/);
  } finally { lobby.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('admission and relay copies rotate apart, each keeping its own newest three', () => {
  const dir = mkdtempSync(join(tmpdir(), 'meshrooms-backup-'));
  try {
    const at = ['20260901T031500Z', '20260902T031500Z', '20260903T031500Z', '20260904T031500Z'];
    for (const kind of ['admission', 'relay']) for (const stamp of at) writeFileSync(join(dir, `${kind}-${stamp}.sqlite`), '');
    expect(rotate(dir, { keepDays: 14, keepMin: 3, now: new Date('2026-09-29T04:00:00Z') }).sort())
      .toEqual(['admission-20260901T031500Z.sqlite', 'relay-20260901T031500Z.sqlite']);
    expect(readdirSync(dir).filter(name => name.startsWith('relay-')).length).toBe(3);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the relay check refuses other databases, and verify picks the check by file name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'meshrooms-backup-'));
  try {
    const other = join(dir, 'relay-20261201T031500Z.sqlite');
    const db = new Database(other); db.exec('CREATE TABLE relay_inbox (a)'); db.close();
    expect(() => verifyRelay(other)).toThrow(/no relay_sealed_state table/);
    expect(() => verifyAny(other)).toThrow(/no relay_sealed_state table/);
    const admissionLike = join(dir, 'admission-20261201T031500Z.sqlite');
    const a = new Database(admissionLike); a.exec('CREATE TABLE unrelated (a)'); a.close();
    expect(() => verifyAny(admissionLike)).toThrow(/no rooms table/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a verified run deletes pre-migration copies past the retention, and a failed run deletes nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'meshrooms-backup-'));
  const data = join(dir, 'data');
  const out = join(dir, 'backups');
  mkdirSync(data);
  const db = join(data, 'admission.sqlite');
  const lobby = new BrowserLobby(db, { origin: 'http://127.0.0.1:4320' });
  const now = new Date('2026-12-01T03:15:00Z');
  const daysAgo = (n: number) => new Date(now.getTime() - n * 86_400_000);
  const copy = (name: string, age: number) => {
    const path = join(data, name);
    writeFileSync(path, 'SQLite format 3\0' + 'x'.repeat(64));
    utimesSync(path, daysAgo(age), daysAgo(age));
    return path;
  };
  try {
    const old = copy('admission.sqlite.pre-v3-from-v2.bak', 20);
    const recent = copy('admission.sqlite.pre-v4-from-v3.bak', 2);
    const unrelated = copy('notes.bak', 20);
    const otherDb = copy('relay.sqlite.pre-v3-from-v2.bak', 20);

    // A run that fails to verify a copy deletes nothing.
    writeFileSync(join(data, 'relay.sqlite'), 'SQLite format 3\0' + 'x'.repeat(200));
    await expect(backup({ db, out, keepDays: 14, keepMin: 3, now })).rejects.toThrow();
    expect(existsSync(old)).toBe(true);
    rmSync(join(data, 'relay.sqlite'));

    // A verified run deletes only this database's pre-migration copies older than keepDays.
    await backup({ db, out, keepDays: 14, keepMin: 3, now: new Date(now.getTime() + 60_000) });
    expect(existsSync(old)).toBe(false);
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(unrelated)).toBe(true);
    expect(existsSync(otherDb)).toBe(true);
  } finally { lobby.close(); rmSync(dir, { recursive: true, force: true }); }
});

// The service account owns the data folder and can plant anything there. These cases plant what an attacker would:
// the backup must refuse (or step around) each one without touching what the planted name points at.
const symlinksWork = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'meshrooms-backup-link-'));
  try { writeFileSync(join(dir, 'target'), ''); symlinkSync(join(dir, 'target'), join(dir, 'link')); return true; } catch { return false; } finally { rmSync(dir, { recursive: true, force: true }); }
})();
if (!symlinksWork) console.warn('backup-admission: this system cannot create symlinks (on Windows that needs Developer Mode or admin); the planted-symlink tests are skipped');
const withSymlinks = test.skipIf(!symlinksWork);

/** A data folder with a live admission database, a backup folder, and a file outside both that nothing may touch. */
function plantedSetup() {
  const dir = mkdtempSync(join(tmpdir(), 'meshrooms-backup-planted-'));
  const data = join(dir, 'data');
  const out = join(dir, 'backups');
  mkdirSync(data);
  const db = join(data, 'admission.sqlite');
  const lobby = new BrowserLobby(db, { origin: 'http://127.0.0.1:4320' });
  const outside = join(dir, 'outside-target');
  writeFileSync(outside, 'root-owned contents');
  const old = new Date('2026-01-01T00:00:00Z');
  utimesSync(outside, old, old);
  const untouched = () => {
    expect(readFileSync(outside, 'utf8')).toBe('root-owned contents');
    expect(statSync(outside).mtimeMs).toBe(old.getTime());
  };
  const options = (at = '2026-12-01T03:15:00Z') => ({ db, out, keepDays: 14, keepMin: 3, now: new Date(at) });
  const cleanup = () => { lobby.close(); rmSync(dir, { recursive: true, force: true }); };
  return { dir, data, out, db, lobby, outside, untouched, options, cleanup };
}

withSymlinks('refuses a live database that is a symlink: to a file outside, to a directory, or dangling', async () => {
  const s = plantedSetup();
  try {
    const other = join(s.dir, 'elsewhere.sqlite');
    new BrowserLobby(other, { origin: 'http://127.0.0.1:4320' }).close();
    const fake = join(s.data, 'fake.sqlite');
    for (const [target, type] of [[other, 'file'], [s.dir, 'dir'], [join(s.dir, 'missing'), 'file']] as const) {
      rmSync(fake, { force: true, recursive: true });
      symlinkSync(target, fake, type === 'dir' && process.platform === 'win32' ? 'junction' : type);
      await expect(backup({ ...s.options(), db: fake })).rejects.toThrow(/refusing .*fake\.sqlite: it is a symlink/);
      expect(readdirSync(s.out)).toEqual([]);
    }
    expect(existsSync(join(s.data, STATUS_FILE))).toBe(false);
  } finally { s.cleanup(); }
});

withSymlinks('refuses a planted SQLite sidecar symlink and leaves its target alone', async () => {
  const s = plantedSetup();
  try {
    symlinkSync(s.outside, `${s.db}-journal`);
    await expect(backup(s.options())).rejects.toThrow(/refusing .*admission\.sqlite-journal: it is a symlink/);
    s.untouched();
    expect(readdirSync(s.out)).toEqual([]);
    expect(existsSync(join(s.data, STATUS_FILE))).toBe(false);
  } finally { s.cleanup(); }
});

withSymlinks('a planted status file or temporary status file symlink is replaced, never written through', async () => {
  const s = plantedSetup();
  try {
    symlinkSync(s.outside, join(s.data, `.${STATUS_FILE}.tmp`));
    symlinkSync(s.outside, join(s.data, STATUS_FILE));
    await backup(s.options());
    s.untouched();
    expect(existsSync(join(s.data, `.${STATUS_FILE}.tmp`))).toBe(false);
    expect(lstatSync(join(s.data, STATUS_FILE)).isFile()).toBe(true);
    expect(JSON.parse(readFileSync(join(s.data, STATUS_FILE), 'utf8'))).toMatchObject({ file: 'admission-20261201T031500Z.sqlite' });
  } finally { s.cleanup(); }
});

withSymlinks('refuses a backup folder, partial copy or listed backup swapped for a symlink', async () => {
  const s = plantedSetup();
  try {
    // The destination folder itself.
    const elsewhere = join(s.dir, 'elsewhere');
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, s.out, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(backup(s.options())).rejects.toThrow(/refusing backup folder .*: it is a symlink/);
    expect(readdirSync(elsewhere)).toEqual([]);
    rmSync(s.out, { recursive: true, force: true });
    mkdirSync(s.out);

    // The partial copy's name, planted before the run.
    const partial = join(s.out, 'admission-20261201T031500Z.sqlite.partial');
    symlinkSync(s.outside, partial);
    await expect(backup(s.options())).rejects.toThrow(/refusing .*\.sqlite\.partial: it is a symlink/);
    s.untouched();
    rmSync(partial);

    // A name rotation would delete.
    symlinkSync(s.outside, join(s.out, 'admission-20260101T031500Z.sqlite'));
    await expect(backup(s.options())).rejects.toThrow(/refusing .*admission-20260101T031500Z\.sqlite: it is a symlink/);
    s.untouched();
    expect(existsSync(join(s.data, STATUS_FILE))).toBe(false); // the free-space estimate reads the listed copies first
  } finally { s.cleanup(); }
});

withSymlinks('a pre-migration copy name planted as a symlink stops the run before anything is deleted or recorded', async () => {
  const s = plantedSetup();
  try {
    const planted = join(s.data, 'admission.sqlite.pre-v3-from-v2.bak');
    symlinkSync(s.outside, planted);
    await expect(backup(s.options())).rejects.toThrow(/refusing .*pre-v3-from-v2\.bak: it is a symlink/);
    s.untouched();
    expect(lstatSync(planted).isSymbolicLink()).toBe(true);
    expect(existsSync(join(s.data, STATUS_FILE))).toBe(false);
  } finally { s.cleanup(); }
});

test('refuses a live database with a second hard link', async () => {
  const s = plantedSetup();
  try {
    linkSync(s.db, join(s.dir, 'second-name.sqlite'));
    await expect(backup(s.options())).rejects.toThrow(/refusing .*admission\.sqlite: it has 2 hard links/);
    expect(readdirSync(s.out)).toEqual([]);
  } finally { s.cleanup(); }
});

test('the normal case still writes a regular, verified copy and a regular status file', async () => {
  const s = plantedSetup();
  try {
    const file = await backup(s.options());
    expect(lstatSync(file).isFile()).toBe(true);
    expect(lstatSync(join(s.data, STATUS_FILE)).isFile()).toBe(true);
    expect(verify(file).integrity).toBe('ok');
    s.untouched();
  } finally { s.cleanup(); }
});

test('a data-folder file owned by another account is refused with the one command that gives it back', () => {
  expect(() => requireOwner('/var/lib/m/admission.sqlite-wal', { uid: 0 }, 999, 'meshrooms')).toThrow(
    'refusing /var/lib/m/admission.sqlite-wal: owned by uid 0, not by this account (999). If it is a regular file with one link left by a root run, give it back as root with: chown -h meshrooms: /var/lib/m/admission.sqlite-wal',
  );
  expect(() => requireOwner('/var/lib/m/admission.sqlite', { uid: 999 }, 999, 'meshrooms')).not.toThrow();
  // Windows has no uids: nothing to compare.
  expect(() => requireOwner('/var/lib/m/admission.sqlite', { uid: 0 }, undefined)).not.toThrow();
});

test('a failed write into the backup copy reports that error once the child has finished, without signalling it', async () => {
  // As root the child runs as another account that root (no CAP_KILL) cannot signal: the parent drains it instead.
  const s = plantedSetup();
  writeFileSync(join(s.dir, 'read-only'), '');
  const fd = openSync(join(s.dir, 'read-only'), 'r'); // every write into it fails
  try {
    await expect(runChild(['snapshot', '--db', s.db], undefined, fd)).rejects.toMatchObject({ code: expect.stringMatching(/^E[A-Z]+$/) });
  } finally { closeSync(fd); s.cleanup(); }
});

test('as root, the data-side steps run as the service account through setpriv; root itself is refused', () => {
  const as = { bun: '/opt/meshrooms/bin/bun', script: '/opt/meshrooms/current/deploy/backup/backup-admission.ts' };
  expect(childCommand(['snapshot', '--db', '/x'], { ...as, asUid: 0, runAs: 'meshrooms' })).toEqual([
    'setpriv', '--reuid=meshrooms', '--regid=meshrooms', '--init-groups', '--inh-caps=-all', '--', as.bun, as.script, 'snapshot', '--db', '/x',
  ]);
  expect(childCommand(['snapshot'], { ...as, asUid: 1000, runAs: 'meshrooms' })).toEqual([as.bun, as.script, 'snapshot']);
  for (const runAs of [undefined, '', 'root', '--reuid=0', 'a b']) {
    expect(() => childCommand(['snapshot'], { ...as, asUid: 0, runAs })).toThrow(/needs --run-as/);
  }
});

test('the nightly unit and the script it runs are one pair the deploy installs together, and both sides of a release switch run that pair', () => {
  const root = join(import.meta.dir, '..');
  const unit = readFileSync(join(root, 'deploy/systemd/meshrooms-backup.service'), 'utf8');
  const deploy = readFileSync(join(root, 'scripts/deploy-browser-remote.sh'), 'utf8');
  const script = readFileSync(join(root, 'deploy/backup/backup-admission.ts'), 'utf8');
  // The unit runs its own installed copy, never the release behind the current symlink, which activation and rollback switch.
  const execStart = unit.split('\n').find(line => line.startsWith('ExecStart='))!;
  expect(execStart).toStartWith('ExecStart=/opt/meshrooms/bin/bun /opt/meshrooms/backup/backup-admission.ts backup --run-as meshrooms ');
  expect(unit).not.toContain('/opt/meshrooms/current/deploy/backup');
  expect(unit).toContain('CapabilityBoundingSet=CAP_SETUID CAP_SETGID');
  expect(unit).toMatch(/^AmbientCapabilities=CAP_SETUID$/m);
  expect(deploy).toContain('BACKUP_HOME=$ROOT/backup\nBACKUP_SCRIPT=$BACKUP_HOME/backup-admission.ts');
  expect(deploy).toContain('BACKUP_PAIR=("$BACKUP_UNIT_FILE" "$BACKUP_TIMER_FILE" "$BACKUP_SCRIPT")');
  for (const source of ['deploy/systemd/meshrooms-backup.service', 'deploy/systemd/meshrooms-backup.timer', 'deploy/backup/backup-admission.ts']) {
    expect(deploy).toContain(`echo "$release/${source}"`);
  }
  // A lone copy of the script runs: it imports only built-in modules.
  expect([...script.matchAll(/from '([^']+)'/g)].map(match => match[1]).filter(name => !/^(bun|node):/.test(name))).toEqual([]);
  // Activation installs the pair and runs the nightly service itself as its pre-deploy backup before anything is
  // switched, putting the previous pair back if that fails; rollback runs the nightly service again.
  const activate = deploy.slice(deploy.indexOf('cmd_activate() {'), deploy.indexOf('newest_record() {'));
  const snapshot = activate.indexOf('snapshot_backup_pair "$saved" || die');
  const install = activate.indexOf('install_backup_pair');
  const run = activate.indexOf('run_nightly_backup');
  expect(snapshot).toBeGreaterThan(0);
  expect(install).toBeGreaterThan(snapshot);
  expect(run).toBeGreaterThan(install);
  expect(activate.indexOf('restore_backup_pair "$saved"', run)).toBeGreaterThan(run);
  expect(activate.indexOf('point "$APP_LINK" "$release"')).toBeGreaterThan(run);
  const rollback = deploy.slice(deploy.indexOf('cmd_rollback() {'), deploy.indexOf('cmd_prune() {'));
  expect(rollback.indexOf('run_nightly_backup')).toBeGreaterThan(rollback.indexOf('restore "$app" "$site" "$revision"'));
  expect(deploy).toContain('systemctl start "$BACKUP_SERVICE" && [[ $(systemctl show -p Result --value "$BACKUP_SERVICE") == success ]]');
  expect(deploy).not.toContain('warn_drift "$BACKUP_UNIT_FILE"');
});

test('a copy needs room for the temporary snapshot and the backup copy at once', () => {
  const s = plantedSetup();
  try {
    mkdirSync(s.out);
    writeFileSync(join(s.out, 'admission-20261101T031500Z.sqlite'), Buffer.alloc(10));
    writeFileSync(join(s.out, 'admission-20261130T031500Z.sqlite'), Buffer.alloc(100 * 1024 * 1024)); // the newest sets the estimate
    const MiB = 1024 * 1024;
    const copy = Math.ceil(100 * MiB * 1.25);
    const admission = /^admission-\d{8}T\d{6}Z\.sqlite$/;
    // One filesystem: both copies together.
    expect(requireFreeSpace(s.out, admission, { stage: '/stage', device: () => 1, free: () => 2 * copy + FREE_SPACE_MARGIN }))
      .toEqual([{ dir: s.out, bytes: 2 * copy + FREE_SPACE_MARGIN }]);
    expect(() => requireFreeSpace(s.out, admission, { stage: '/stage', device: () => 1, free: () => 100 * MiB }))
      .toThrow(/^not enough free space in .*backups: 100 MiB free, about 314 MiB needed \(the temporary snapshot and the backup copy of a database like admission-20261130T031500Z\.sqlite, 100 MiB, plus 64 MiB\)/);
    // Two filesystems: each needs one copy.
    expect(() => requireFreeSpace(s.out, admission, { stage: '/stage', device: dir => (dir === '/stage' ? 2 : 1), free: dir => (dir === '/stage' ? copy : 10 * copy) }))
      .toThrow(/^not enough free space in \/stage: /);
    expect(requireFreeSpace(s.out, admission, { stage: '/stage', device: dir => (dir === '/stage' ? 2 : 1), free: () => copy + FREE_SPACE_MARGIN })).toHaveLength(2);
    // No earlier relay copy: nothing to estimate from.
    expect(requireFreeSpace(s.out, /^relay-\d{8}T\d{6}Z\.sqlite$/, { free: () => 0 })).toBeUndefined();
  } finally { s.cleanup(); }
});

// The deploy script's backup-pair functions and activation block, run for real by bash against a temporary root with
// the system commands stubbed: a snapshot that fails part-way, an install that fails, and a failed nightly run.
function findBash(): string | undefined {
  if (process.platform !== 'win32') return 'bash';
  // On Windows, `bash` on PATH may be WSL's; use the one that ships with Git for Windows.
  const execPath = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
  const found = resolve(execPath, '../../../bin/bash.exe');
  return existsSync(found) ? found : undefined;
}
const bash = findBash();
const withBash = test.skipIf(!bash);

type PairState = { unit: string | null; timer: string | null; script: string | null };

function pairHarness(before: PairState) {
  const dir = mkdtempSync(join(tmpdir(), 'meshrooms-pair-')).replace(/\\/g, '/');
  const paths = { unit: `${dir}/etc/meshrooms-backup.service`, timer: `${dir}/etc/meshrooms-backup.timer`, script: `${dir}/backup/backup-admission.ts` };
  mkdirSync(`${dir}/etc`);
  mkdirSync(`${dir}/backup`);
  mkdirSync(`${dir}/release/deploy/systemd`, { recursive: true });
  mkdirSync(`${dir}/release/deploy/backup`, { recursive: true });
  writeFileSync(`${dir}/release/deploy/systemd/meshrooms-backup.service`, 'new unit');
  writeFileSync(`${dir}/release/deploy/systemd/meshrooms-backup.timer`, 'new timer');
  writeFileSync(`${dir}/release/deploy/backup/backup-admission.ts`, 'new script');
  writeFileSync(`${dir}/admission.sqlite`, '');
  for (const key of ['unit', 'timer', 'script'] as const) if (before[key] !== null) writeFileSync(paths[key], before[key]!);
  const deploy = readFileSync(join(import.meta.dir, 'deploy-browser-remote.sh'), 'utf8');
  const functions = deploy.slice(deploy.indexOf('BACKUP_PAIR=('), deploy.indexOf('cmd_activate() {'));
  const start = deploy.indexOf('  local saved\n');
  const end = deploy.indexOf('  rm -rf -- "$saved"\n', start) + '  rm -rf -- "$saved"\n'.length;
  const prelude = [
    'set -Eeuo pipefail',
    'log() { printf "%s\\n" "$*" >&2; }',
    'die() { log "ERROR: $*"; exit 1; }',
    `BACKUP_UNIT_FILE=${paths.unit}; BACKUP_TIMER_FILE=${paths.timer}; BACKUP_HOME=${dir}/backup; BACKUP_SCRIPT=${paths.script}`,
    `BACKUP_SERVICE=meshrooms-backup.service; DATA_DB=${dir}/admission.sqlite; release=${dir}/release; sha=0123456789ab`,
    `mktemp() { command mktemp -d "${dir}/snapshot.XXXXXX"; }`,
    'cp() { if [[ -n ${FAIL_CP:-} && ${@: -1} == *"$FAIL_CP" ]]; then return 1; fi; command cp "$@"; }',
    'install() { if [[ $1 == -d ]]; then mkdir -p "${@: -1}"; return; fi; if [[ -n ${FAIL_INSTALL:-} && ${@: -1} == *"$FAIL_INSTALL" ]]; then return 1; fi; command cp "${@: -2:1}" "${@: -1}"; }',
    'systemctl() { case $1 in start) return ${NIGHTLY_RC:-0} ;; show) if [[ ${NIGHTLY_RC:-0} == 0 ]]; then echo success; else echo exit-code; fi ;; esac; return 0; }',
    'journalctl() { echo "(journal)"; }',
  ].join('\n');
  const run = (command: string, env: Record<string, string> = {}) => {
    const result = spawnSync(bash!, ['-c', `${prelude}\n${functions}\nactivate_pair() {\n${deploy.slice(start, end)}}\n${command}`], { encoding: 'utf8', env: { ...process.env, ...env } });
    return { status: result.status, stderr: result.stderr };
  };
  const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : null);
  const state = (): PairState => ({ unit: read(paths.unit), timer: read(paths.timer), script: read(paths.script) });
  const leftovers = () => [...readdirSync(`${dir}/etc`), ...readdirSync(`${dir}/backup`)].filter(name => /\.(new|restore)$/.test(name));
  const snapshots = () => readdirSync(dir).filter(name => name.startsWith('snapshot.'));
  return { dir, run, state, leftovers, snapshots, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const installed: PairState = { unit: 'old unit', timer: 'old timer', script: 'old script' };

withBash('activation: a snapshot that fails on its second file stops the deploy and leaves every live file alone', () => {
  const h = pairHarness(installed);
  try {
    const { status, stderr } = h.run('activate_pair', { FAIL_CP: '/meshrooms-backup.timer' });
    expect(status).toBe(1);
    expect(stderr).toContain('could not save the installed nightly backup files');
    expect(h.state()).toEqual(installed);
    expect(h.leftovers()).toEqual([]);
  } finally { h.cleanup(); }
});

withBash('activation: an install that fails after a complete snapshot puts back exactly what was there, removing what was not', () => {
  const before = { unit: 'old unit', timer: 'old timer', script: null };
  const h = pairHarness(before);
  try {
    const { status, stderr } = h.run('activate_pair', { FAIL_INSTALL: 'backup-admission.ts.new' });
    expect(status).toBe(1);
    expect(stderr).toContain('the previous ones are back');
    expect(h.state()).toEqual(before);
    expect(h.leftovers()).toEqual([]);
  } finally { h.cleanup(); }
});

withBash('activation: a failed nightly run rolls the pair back to exactly the previous files', () => {
  const before = { unit: 'old unit', timer: null, script: 'old script' };
  const h = pairHarness(before);
  try {
    const { status, stderr } = h.run('activate_pair', { NIGHTLY_RC: '1' });
    expect(status).toBe(1);
    expect(stderr).toContain('the previous backup files are back');
    expect(h.state()).toEqual(before);
    expect(h.leftovers()).toEqual([]);
  } finally { h.cleanup(); }
});

withBash('activation: a working pair stays installed and its snapshot is removed; an incomplete snapshot is never restored', () => {
  const h = pairHarness({ unit: null, timer: null, script: null });
  try {
    expect(h.run('activate_pair').status).toBe(0);
    expect(h.state()).toEqual({ unit: 'new unit', timer: 'new timer', script: 'new script' });
    expect(h.snapshots()).toEqual([]);
    // A snapshot without its completion mark (its manifest says nothing existed) must not remove the live files.
    const { status, stderr } = h.run(`saved=$(mktemp); printf 'absent %s\\n' "$BACKUP_UNIT_FILE" > "$saved/manifest"; restore_backup_pair "$saved"`);
    expect(status).toBe(1);
    expect(stderr).toContain('no complete snapshot');
    expect(h.state()).toEqual({ unit: 'new unit', timer: 'new timer', script: 'new script' });
  } finally { h.cleanup(); }
});
