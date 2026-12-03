import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backup, rotate, STATUS_FILE, verify, verifyAny, verifyRelay } from '../deploy/backup/backup-admission';
import { BACKUP_STATUS_FILE, backupFreshness } from '../server/browser/backup-status';
import { BrowserLobby } from '../server/browser/lobby';
import { RelayService } from '../server/browser/relay';
import { CURRENT_SCHEMA_VERSION } from '../server/browser/store';

test('backs up a live WAL admission database into a verified standalone copy', () => {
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
    const file = backup({ db, out, keepDays: 14, keepMin: 3, now: new Date('2026-09-29T03:15:00Z') });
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
    expect(() => backup({ db, out, keepDays: 14, keepMin: 3, now: new Date('2026-09-29T03:15:00Z') })).toThrow(/already exists/);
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

test('a failed backup leaves no partial copy and no success record, and stale partials are swept', () => {
  const dir = mkdtempSync(join(tmpdir(), 'meshrooms-backup-'));
  try {
    const out = join(dir, 'backups');
    mkdirSync(out);
    const stale = join(out, 'admission-20260101T000000Z.sqlite.partial');
    writeFileSync(stale, 'left by a crash');
    utimesSync(stale, new Date('2026-09-29T00:00:00Z'), new Date('2026-09-29T00:00:00Z'));
    const junk = join(dir, 'admission.sqlite');
    writeFileSync(junk, 'SQLite format 3\0' + 'x'.repeat(200));
    expect(() => backup({ db: junk, out, keepDays: 14, keepMin: 3, now: new Date('2026-09-29T03:15:00Z') })).toThrow();
    expect(readdirSync(out)).toEqual([]);
    expect(existsSync(join(dir, STATUS_FILE))).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const inbox = (db: Database, frame: string) => db.query(
  'INSERT INTO relay_inbox (room_id, recipient_id, sender_id, frame_id, envelope_json, bytes, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
).run('room-1', 'device-b', 'device-a', frame, '{"sealed":"..."}', 16, 1, 9_999_999_999_999);

test('backs up a live relay database beside the admission one, and the copy restores into a working relay', () => {
  const dir = mkdtempSync(join(tmpdir(), 'meshrooms-backup-'));
  const data = join(dir, 'data');
  const out = join(dir, 'backups');
  mkdirSync(data);
  const lobby = new BrowserLobby(join(data, 'admission.sqlite'), { origin: 'http://127.0.0.1:4320' });
  const relay = new RelayService({ lobby, dbPath: join(data, 'relay.sqlite') });
  // Like the running coordinator: the relay's rows are still in its WAL when the copy is taken.
  const writer = new Database(join(data, 'relay.sqlite'));
  try {
    writer.exec('PRAGMA wal_autocheckpoint = 0');
    inbox(writer, 'frame-1');
    backup({ db: join(data, 'admission.sqlite'), out, keepDays: 14, keepMin: 3, now: new Date('2026-12-01T03:15:00Z') });
    expect(readdirSync(out).sort()).toEqual(['admission-20261201T031500Z.sqlite', 'relay-20261201T031500Z.sqlite']);
    const copy = join(out, 'relay-20261201T031500Z.sqlite');
    expect(verifyRelay(copy).counts).toMatchObject({ relay_inbox: 1, relay_sealed_state: 0 });
    expect(existsSync(`${copy}-wal`)).toBe(false);
    if (process.platform !== 'win32') expect(statSync(copy).mode & 0o777).toBe(0o600);
    // The health check's record names both copies.
    expect(JSON.parse(readFileSync(join(data, STATUS_FILE), 'utf8'))).toMatchObject({
      at: Date.parse('2026-12-01T03:15:00Z'), file: 'admission-20261201T031500Z.sqlite', relayFile: 'relay-20261201T031500Z.sqlite',
    });

    // Restore drill: the copy, alone in a clean folder, opens as a relay and still holds the undelivered envelope.
    const restored = join(dir, 'restored');
    mkdirSync(restored);
    writeFileSync(join(restored, 'relay.sqlite'), readFileSync(copy));
    const lobby2 = new BrowserLobby(join(restored, 'admission.sqlite'), { origin: 'http://127.0.0.1:4320' });
    const relay2 = new RelayService({ lobby: lobby2, dbPath: join(restored, 'relay.sqlite') });
    relay2.close(); lobby2.close();
    const check = new Database(join(restored, 'relay.sqlite'), { readonly: true });
    try { expect(check.query('SELECT frame_id FROM relay_inbox').all()).toEqual([{ frame_id: 'frame-1' }]); } finally { check.close(); }
  } finally { writer.close(); relay.close(); lobby.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a relay copy that fails leaves the health record stale, and a named relay database must exist', () => {
  const dir = mkdtempSync(join(tmpdir(), 'meshrooms-backup-'));
  const data = join(dir, 'data');
  const out = join(dir, 'backups');
  mkdirSync(data);
  const lobby = new BrowserLobby(join(data, 'admission.sqlite'), { origin: 'http://127.0.0.1:4320' });
  try {
    writeFileSync(join(data, 'relay.sqlite'), 'SQLite format 3\0' + 'x'.repeat(200));
    const now = new Date('2026-12-01T03:15:00Z');
    expect(() => backup({ db: join(data, 'admission.sqlite'), out, keepDays: 14, keepMin: 3, now })).toThrow();
    // The admission copy is kept (it verified), but no success is recorded and no relay partial is left.
    expect(readdirSync(out)).toEqual(['admission-20261201T031500Z.sqlite']);
    expect(existsSync(join(data, STATUS_FILE))).toBe(false);
    expect(() => backup({ db: join(data, 'admission.sqlite'), relayDb: join(data, 'missing.sqlite'), out, keepDays: 14, keepMin: 3, now: new Date('2026-12-02T03:15:00Z') }))
      .toThrow(/No relay database/);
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

test('a verified run deletes pre-migration copies past the retention, and a failed run deletes nothing', () => {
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
    expect(() => backup({ db, out, keepDays: 14, keepMin: 3, now })).toThrow();
    expect(existsSync(old)).toBe(true);
    rmSync(join(data, 'relay.sqlite'));

    // A verified run deletes only this database's pre-migration copies older than keepDays.
    backup({ db, out, keepDays: 14, keepMin: 3, now: new Date(now.getTime() + 60_000) });
    expect(existsSync(old)).toBe(false);
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(unrelated)).toBe(true);
    expect(existsSync(otherDb)).toBe(true);
  } finally { lobby.close(); rmSync(dir, { recursive: true, force: true }); }
});
