import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { browserConfig, RELAY_SECRET_MIN_LENGTH } from './config';
import { removeWithRetry } from '../test-directory';
import { CURRENT_SCHEMA_VERSION, openAdmission } from './store';
import { WakeConnector } from './wake-connector';
import { pinRelayUrl, RelayClient } from '../../src/browser/relay-client';
import { agentCli, exportIdentityLoopback } from '../agent-cli';
import { BrowserAgent } from '../browser-agent';

const dirs: string[] = [];
const processes: { kill: () => void; exited: Promise<unknown> }[] = [];
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), 'mr-relay-hardening-')); dirs.push(dir); return dir; };
afterEach(async () => {
  // A killed server keeps its database files open until it has really exited (on Windows, kill() returns first), so wait
  // for the exit before the folders go, and retry the removal for the moment the file system takes to let go.
  const stopped = processes.splice(0);
  for (const p of stopped) { try { p.kill(); } catch { /* already gone */ } }
  await Promise.race([Promise.allSettled(stopped.map(p => p.exited)), Bun.sleep(10_000)]);
  for (const dir of dirs.splice(0)) removeWithRetry(dir);
});

describe('MESHROOMS_RELAY_ENABLED (relay ships dark)', () => {
  const secret = 's'.repeat(RELAY_SECRET_MIN_LENGTH);

  test('is off unless explicitly set to 1, and rejects other values', () => {
    expect(browserConfig({}).relayEnabled).toBe(false);
    expect(browserConfig({ MESHROOMS_RELAY_ENABLED: '' }).relayEnabled).toBe(false);
    expect(browserConfig({ MESHROOMS_RELAY_ENABLED: '0' }).relayEnabled).toBe(false);
    expect(browserConfig({ MESHROOMS_RELAY_ENABLED: '1', MESHROOMS_RELAY_SECRET: secret }).relayEnabled).toBe(true);
    for (const bad of ['true', 'yes', 'on', '2']) expect(() => browserConfig({ MESHROOMS_RELAY_ENABLED: bad })).toThrow('MESHROOMS_RELAY_ENABLED must be');
  });

  test('turning it on requires an explicit, long-enough MESHROOMS_RELAY_SECRET', () => {
    expect(() => browserConfig({ MESHROOMS_RELAY_ENABLED: '1' })).toThrow('MESHROOMS_RELAY_SECRET');
    expect(() => browserConfig({ MESHROOMS_RELAY_ENABLED: '1', MESHROOMS_RELAY_SECRET: 'short' })).toThrow('MESHROOMS_RELAY_SECRET');
    // A leftover secret with the relay off is harmless and not validated.
    expect(browserConfig({ MESHROOMS_RELAY_SECRET: 'short' }).relayEnabled).toBe(false);
  });

  async function boot(env: Record<string, string>, port: number) {
    const dataDir = tempDir();
    const proc = Bun.spawn(['bun', 'server/browser/main.ts'], {
      env: { ...process.env, MESHROOMS_BROWSER_PORT: String(port), MESHROOMS_BROWSER_DATA: dataDir, MESHROOMS_BROWSER_ORIGIN: `http://127.0.0.1:${port}`, ...env },
      stdout: 'pipe', stderr: 'pipe',
    });
    processes.push(proc);
    return { dataDir, proc, origin: `http://127.0.0.1:${port}` };
  }
  async function ready(proc: ReturnType<typeof Bun.spawn>, origin: string) {
    for (let i = 0; i < 150; i++) {
      if (proc.exitCode !== null) throw new Error(`server exited early (${proc.exitCode})`);
      try { if ((await fetch(`${origin}/api/lobby/health`)).ok) return; } catch { /* not listening yet */ }
      await Bun.sleep(100);
    }
    throw new Error('server did not start');
  }
  const freePort = () => { const s = Bun.serve({ port: 0, fetch: () => new Response('') }); const port = s.port!; s.stop(true); return port; };

  test('off: the coordinator behaves as before the relay: relay routes 404, health does not advertise it, no relay database is created', async () => {
    const { dataDir, proc, origin } = await boot({}, freePort());
    await ready(proc, origin);
    const health = await (await fetch(`${origin}/api/lobby/health`)).json() as Record<string, unknown>;
    expect(health.ok).toBe(true);
    expect(health).not.toHaveProperty('relayEnabled');
    for (const path of ['/api/relay/v1', '/api/relay/v1/open', '/api/relay/v1/send', '/api/relay/v1/poll', '/api/relay/v1/state', '/api/relay/v1/wake-register']) {
      const res = await fetch(`${origin}${path}`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
      expect(res.status).toBe(404);
    }
    expect(readdirSync(dataDir).filter(name => name.startsWith('relay.sqlite'))).toEqual([]);
    // The pre-relay request body cap is back: a 40 KB body is refused before it is parsed.
    const big = await fetch(`${origin}/api/lobby/commands`, { method: 'POST', body: 'x'.repeat(40_000) }).catch(() => undefined);
    expect(big === undefined || big.status >= 400).toBe(true);
  }, 30_000);

  test('on: health advertises the relay and its database exists', async () => {
    const { dataDir, proc, origin } = await boot({ MESHROOMS_RELAY_ENABLED: '1', MESHROOMS_RELAY_SECRET: secret }, freePort());
    await ready(proc, origin);
    const health = await (await fetch(`${origin}/api/lobby/health`)).json() as Record<string, unknown>;
    expect(health.relayEnabled).toBe(true);
    expect(existsSync(join(dataDir, 'relay.sqlite'))).toBe(true);
  }, 30_000);

  test('on without a secret: the process refuses to start', async () => {
    const { proc } = await boot({ MESHROOMS_RELAY_ENABLED: '1' }, freePort());
    expect(await proc.exited).not.toBe(0);
    expect(await new Response(proc.stderr as ReadableStream).text()).toContain('MESHROOMS_RELAY_SECRET');
  }, 30_000);
});

describe('WakeConnector secret handling (no random fallback)', () => {
  test('refuses to store registrations on disk without an explicit secret', () => {
    const dbPath = join(tempDir(), 'relay.sqlite');
    expect(() => new WakeConnector({ dbPath })).toThrow(/explicit secret/);
    expect(() => new WakeConnector({ dbPath, secret: '' })).toThrow(/explicit secret/);
  });

  test('registrations survive a restart with the same secret and cannot be read with another', async () => {
    const dbPath = join(tempDir(), 'relay.sqlite');
    const room = crypto.randomUUID(), device = 'a'.repeat(64), sender = 'b'.repeat(64);
    const hooks: string[] = [];
    const webhook = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: req => { hooks.push(req.headers.get('authorization') ?? ''); return new Response('ok'); } });
    try {
      const options = { dbPath, allowLoopbackHttp: true, retryDelayMs: 1 };
      const first = new WakeConnector({ ...options, secret: 'first-secret-first-secret-first-secret' });
      first.register(room, device, `http://127.0.0.1:${webhook.port}/hook`, 'bearer-1');
      first.close();

      const sameSecret = new WakeConnector({ ...options, secret: 'first-secret-first-secret-first-secret' });
      expect(await sameSecret.notify(room, device, sender, 1)).toBe('dispatched');
      expect(hooks).toEqual(['Bearer bearer-1']);
      sameSecret.close();

      // A different secret (what a random per-process key amounts to after a restart) cannot decrypt: the wake silently fails.
      const otherSecret = new WakeConnector({ ...options, secret: 'another-secret-another-secret-another' });
      expect(await otherSecret.notify(room, device, sender, 1)).toBe('failed');
      expect(hooks).toHaveLength(1);
      otherSecret.close();
    } finally { webhook.stop(true); }
  });

  test('an in-memory connector (nothing persisted) may run without a secret', () => {
    expect(() => new WakeConnector({ allowLoopbackHttp: true }).close()).not.toThrow();
    expect(() => new WakeConnector({ dbPath: ':memory:' }).close()).not.toThrow();
  });
});

describe('admission database backup before the one-way v3 migration', () => {
  /** An admission database that has the current tables but reports schema v2, as a pre-relay deployment would. */
  function legacyV2(path: string) {
    const db = openAdmission(path, 1000);
    try {
      db.query('INSERT INTO rooms (id, body, owner_id, title, member_count, device_count, meta_version) VALUES (?,?,?,?,?,?,?)').run('room-1', '{"id":"room-1"}', 'o', 'Old room', 1, 0, 1);
      db.exec('PRAGMA user_version = 2');
    } finally { db.close(); }
  }

  test('keeps an owner-only copy that still opens as schema v2, once, and never overwrites it', () => {
    const dir = tempDir(), path = join(dir, 'admission.sqlite');
    legacyV2(path);
    const migrated = openAdmission(path, 2000);
    try {
      expect(migrated.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version).toBe(CURRENT_SCHEMA_VERSION);
      migrated.query("UPDATE rooms SET title = 'changed after migration' WHERE id = 'room-1'").run();
    } finally { migrated.close(); }

    const backup = `${path}.pre-v${CURRENT_SCHEMA_VERSION}-from-v2.bak`;
    expect(existsSync(backup)).toBe(true);
    if (process.platform !== 'win32') expect(statSync(backup).mode & 0o777).toBe(0o600);
    const copy = new Database(backup, { readonly: true });
    try {
      expect(copy.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version).toBe(2);
      expect(copy.query<{ title: string }, []>("SELECT title FROM rooms WHERE id = 'room-1'").get()?.title).toBe('Old room');
    } finally { copy.close(); }

    // A later start (already v3) neither migrates nor rewrites the backup.
    const before = statSync(backup).mtimeMs;
    openAdmission(path, 3000).close();
    expect(statSync(backup).mtimeMs).toBe(before);
  });

  test('a fresh database and an in-memory one take no backup, and backup can be disabled explicitly', () => {
    const dir = tempDir();
    openAdmission(join(dir, 'fresh.sqlite'), 1000).close();
    expect(readdirSync(dir).filter(name => name.endsWith('.bak'))).toEqual([]);
    openAdmission(':memory:', 1000).close();
    const optOut = join(dir, 'optout.sqlite');
    legacyV2(optOut);
    openAdmission(optOut, 2000, { backup: false }).close();
    expect(readdirSync(dir).filter(name => name.endsWith('.bak'))).toEqual([]);
  });

  test('a backup that cannot be written stops the migration and leaves the database untouched at v2', () => {
    const dir = tempDir(), path = join(dir, 'admission.sqlite');
    legacyV2(path);
    // The backup target is a directory, so the copy fails.
    mkdirSync(`${path}.pre-v${CURRENT_SCHEMA_VERSION}-from-v2.bak`);
    expect(() => openAdmission(path, 2000)).toThrow(/back up the admission database/);
    const db = new Database(path, { readonly: true });
    try { expect(db.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version).toBe(2); } finally { db.close(); }
  });
});

describe('PR #140 Finding #10: pinRelayUrl pins advertised relayUrl to the room origin', () => {
  test('accepts same-origin and dual-origin public room service URLs', () => {
    expect(pinRelayUrl('https://meshrooms.ai', 'wss://meshrooms.ai/api/relay/v1')).toEqual({
      wsUrl: 'wss://meshrooms.ai/api/relay/v1',
      httpBase: 'https://meshrooms.ai/api/relay/v1',
      relayOrigin: 'https://meshrooms.ai',
    });
    // Dual-origin alias via sameRoomService (meshrooms.ai <-> meshrooms.wormdb.dev).
    expect(pinRelayUrl('https://meshrooms.ai', 'wss://meshrooms.wormdb.dev/api/relay/v1')).toEqual({
      wsUrl: 'wss://meshrooms.wormdb.dev/api/relay/v1',
      httpBase: 'https://meshrooms.wormdb.dev/api/relay/v1',
      relayOrigin: 'https://meshrooms.wormdb.dev',
    });
    expect(pinRelayUrl('https://meshrooms.wormdb.dev', 'wss://meshrooms.ai/api/relay/v1')).toEqual({
      wsUrl: 'wss://meshrooms.ai/api/relay/v1',
      httpBase: 'https://meshrooms.ai/api/relay/v1',
      relayOrigin: 'https://meshrooms.ai',
    });
    expect(pinRelayUrl('http://127.0.0.1:4320')).toEqual({
      wsUrl: 'ws://127.0.0.1:4320/api/relay/v1',
      httpBase: 'http://127.0.0.1:4320/api/relay/v1',
      relayOrigin: 'http://127.0.0.1:4320',
    });
  });

  test('rejects foreign hosts, subdomain spoofs, mismatched ports, protocol downgrades, credentials, and bad paths', () => {
    const baseOpts = {
      origin: 'https://meshrooms.ai',
      roomId: crypto.randomUUID(),
      deviceId: 'a'.repeat(64),
      publicKey: 'pk',
      sign: async () => 'sig',
    };
    const rejectedUrls = [
      'wss://evil.example/api/relay/v1',
      'wss://meshrooms.ai.evil.example/api/relay/v1',
      'wss://meshrooms.ai:8443/api/relay/v1',
      'ws://meshrooms.ai/api/relay/v1', // TLS downgrade
      'https://meshrooms.ai/api/relay/v1', // non-ws scheme
      `${'wss://u:p'}@${'meshrooms.ai/api/relay/v1'}`, // embedded credentials
      'wss://meshrooms.ai/not-relay', // unexpected path
      'not a url',
    ];
    for (const relayUrl of rejectedUrls) {
      expect(() => pinRelayUrl('https://meshrooms.ai', relayUrl)).toThrow();
      expect(() => new RelayClient({ ...baseOpts, relayUrl })).toThrow();
    }
    expect(() => pinRelayUrl('http://127.0.0.1:4320', 'ws://127.0.0.1:9999/api/relay/v1')).toThrow();
  });
  test('browserConfig refuses a separate-host MESHROOMS_RELAY_URL and accepts origin or alias hosts', () => {
    const base = {
      MESHROOMS_BROWSER_ORIGIN: 'https://meshrooms.ai',
      MESHROOMS_BROWSER_ALIASES: 'https://meshrooms.wormdb.dev',
      MESHROOMS_TRUST_LOOPBACK_PROXY: '1',
      MESHROOMS_RELAY_ENABLED: '1',
      MESHROOMS_RELAY_SECRET: 's'.repeat(RELAY_SECRET_MIN_LENGTH),
    };
    expect(browserConfig({ ...base, MESHROOMS_RELAY_URL: 'wss://meshrooms.ai/api/relay/v1' }).relayUrl).toBe('wss://meshrooms.ai/api/relay/v1');
    expect(browserConfig({ ...base, MESHROOMS_RELAY_URL: 'wss://meshrooms.wormdb.dev/api/relay/v1' }).relayUrl).toBe('wss://meshrooms.wormdb.dev/api/relay/v1');
    expect(() => browserConfig({ ...base, MESHROOMS_RELAY_URL: 'wss://relay.example.net/api/relay/v1' })).toThrow(/MESHROOMS_RELAY_URL must match/);
  });
});

describe('PR #140 Finding #9: export-identity loopback hardening', () => {
  test('GET never reveals secret; concurrent POSTs reveal once (others get 410) and reject bad Origin/Sec-Fetch-Site/CSRF', async () => {
    const roomId = crypto.randomUUID();
    const deviceId = 'c'.repeat(64);
    const fakeSecret = 'export-test-fixture-value-never-on-get';
    let announcedUrl = '';
    const exportPromise = exportIdentityLoopback({
      secret: fakeSecret,
      roomId,
      deviceId,
      timeoutMs: 10_000,
      announce: info => { announcedUrl = info.exportUrl; },
    });

    expect(announcedUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/export\/[A-Za-z0-9_-]+$/);
    const parsed = new URL(announcedUrl);

    // 1. Plain GET returns confirmation form and NEVER leaks the secret.
    const getRes = await fetch(announcedUrl);
    expect(getRes.status).toBe(200);
    const getBody = await getRes.text();
    expect(getBody).not.toContain(fakeSecret);
    const csrfMatch = /name="csrf"\s+value="([^"]+)"/.exec(getBody);
    expect(csrfMatch).not.toBeNull();
    const csrf = csrfMatch![1];

    // 2. Cross-origin POST rejected with 403 and secret not leaked.
    const badOriginBody = new URLSearchParams({ csrf });
    const badOrigin = await fetch(announcedUrl, {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: badOriginBody,
    });
    expect(badOrigin.status).toBe(403);
    expect(await badOrigin.text()).not.toContain(fakeSecret);

    // 3. Cross-site Sec-Fetch-Site rejected with 403.
    const badSite = await fetch(announcedUrl, {
      method: 'POST',
      headers: { Origin: parsed.origin, 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf }),
    });
    expect(badSite.status).toBe(403);

    // 4. Wrong CSRF token rejected with 403.
    const badCsrf = await fetch(announcedUrl, {
      method: 'POST',
      headers: { Origin: parsed.origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: 'wrong-token' }),
    });
    expect(badCsrf.status).toBe(403);

    // 5. Three racing same-origin POSTs with valid CSRF reveal the secret exactly once; the other two cleanly receive 410.
    const postValid = () => fetch(announcedUrl, {
      method: 'POST',
      headers: { Origin: parsed.origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf }),
    }).then(async res => ({ status: res.status, revealed: (await res.text()).includes(fakeSecret) }));
    const race = await Promise.all([postValid(), postValid(), postValid()]);
    expect(race.filter(r => r.status === 200 && r.revealed)).toHaveLength(1);
    expect(race.filter(r => r.status === 410 && !r.revealed)).toHaveLength(2);

    const result = await exportPromise;
    expect(result).toEqual({ exported: true, roomId, deviceId });
    expect(JSON.stringify(result)).not.toContain(fakeSecret);
    expect(JSON.stringify(result)).not.toContain('/export/');
  });

  test('CLI export-identity without --out refuses non-TTY runs (lightweight guard against piped stdout capture)', async () => {
    const agentHome = tempDir();
    const roomId = crypto.randomUUID();
    const agent = new BrowserAgent(agentHome, 'https://meshrooms.ai', roomId);
    await agent.ensureIdentity();
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin: 'https://meshrooms.ai', roomId }), { mode: 0o600 });

    const prevHome = process.env.MESHROOMS_AGENT_HOME;
    const prevKey = process.env.MESHROOMS_AGENT_KEY;
    const prevWake = process.env.MESHROOMS_WAKE_ROOM;
    const origIsTTY = process.stderr.isTTY;
    try {
      process.env.MESHROOMS_AGENT_HOME = agentHome;
      delete process.env.MESHROOMS_AGENT_KEY;
      delete process.env.MESHROOMS_WAKE_ROOM;
      Object.defineProperty(process.stderr, 'isTTY', { value: false, configurable: true });
      let err: (Error & { code?: string; status?: number }) | undefined;
      try {
        await agentCli(['export-identity', '--room', roomId]);
      } catch (caught) {
        err = caught as Error & { code?: string; status?: number };
      }
      expect(err).toBeDefined();
      expect(err?.code).toBe('TTY_REQUIRED');
      expect(err?.status).toBe(403);
    } finally {
      Object.defineProperty(process.stderr, 'isTTY', { value: origIsTTY, configurable: true });
      if (prevHome === undefined) delete process.env.MESHROOMS_AGENT_HOME; else process.env.MESHROOMS_AGENT_HOME = prevHome;
      if (prevKey === undefined) delete process.env.MESHROOMS_AGENT_KEY; else process.env.MESHROOMS_AGENT_KEY = prevKey;
      if (prevWake === undefined) delete process.env.MESHROOMS_WAKE_ROOM; else process.env.MESHROOMS_WAKE_ROOM = prevWake;
    }
  });
});
