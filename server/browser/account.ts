import { Database } from 'bun:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { ACCOUNT_ROOM_ID, browserProtocol, deviceId, verify, type AccountAction, type SignedCommand } from '../../src/browser/protocol';
import { isValidVaultSlot, VAULT_MAX_BYTES, VAULT_MAX_SLOTS, type VaultSlot } from '../../src/browser/account-vault';
import type { SignedRoster } from '../../src/browser/relay-crypto';
import { admitBetaDevice, betaDevices, betaPerson, BETA_DEVICES_PER_PERSON } from './invites';
import { decodeJwt, FETCH_TIMEOUT_MS, getJson, readText, SigningKeys, type Jwt } from './jwt';
import {
  clearAccountDevices, deleteAccountVault, ensureAccountVaultTables, getAccountVault, hasBillingTables,
  listAccountDevices, listAccountHumanRoomMemberships, putAccountVault, recordAccountDevice, releaseAccount,
  removeAccountDevice,
} from './store';

/**
 * Signing in with the BentoKit Account (docs/flows/bentokit-account.md). A device links the account to the person it
 * belongs to; a person who lost every device gets their room-creation access back by signing in again; a deleted
 * account's link is forgotten. The service keeps the account id only: never an email, a name or a token.
 */

/** The OpenID RISC event the identity service sends when an account is deleted. */
export const ACCOUNT_PURGED = 'https://schemas.openid.net/secevent/risc/event-type/account-purged';
/** A sign-in that hasn't come back by then is dropped; its device starts again. */
export const LOGIN_TTL_MS = 10 * 60_000;
/**
 * Sign-ins one device, one address (an IPv4 address or IPv6 /64) and the whole service may have open at once. A key
 * costs nothing to make, so past each limit the oldest open sign-in goes: a flood from many addresses can make someone
 * sign in again, never lock everyone out.
 */
export const LOGINS_PER_DEVICE = 3, LOGINS_PER_ADDRESS = 20, MAX_LOGINS = 10_000;
/** How long an event's `jti` is remembered, so a replayed event changes nothing; and the clock skew allowed on `iat`. */
export const EVENT_MEMORY_MS = 30 * 86_400_000, EVENT_SKEW_MS = 5 * 60_000;
/** The largest event body taken (a single JWT), largest standard signed command, and largest vault-put command. */
export const EVENT_MAX_BYTES = 16_384, COMMAND_MAX_BYTES = 8_192, ACCOUNT_VAULT_COMMAND_MAX_BYTES = 96 * 1024;
export { FORCED_KEYS_MIN_MS } from './jwt';
const CACHE_MS = 3_600_000;
const ACTIONS = new Set<AccountAction>([
  'account-login', 'account-complete', 'account-status', 'account-unlink', 'account-keep-room',
  'account-vault-get', 'account-vault-put', 'account-rooms-admit',
]);

export type AccountAdmitRoomResult = {
  roomId: string;
  memberId: string;
  title: string;
  alreadyInRoom?: boolean;
  roster?: SignedRoster | null;
};

export type AccountRoomAdmitter = (
  device: { id: string; publicKey: string; label?: string; enc?: string; encVersion?: number; encSig?: string; cap?: unknown },
  memberships: readonly { roomId: string; memberId: string }[],
) => Promise<AccountAdmitRoomResult[]>;

export type AccountConfig = { issuer: string; clientId: string };
/** What the HTTP layer sends back: JSON, a redirect for a browser's navigation, or a desktop handoff page. */
export type AccountAnswer =
  | { status: number; body: Record<string, unknown> }
  | { status: 303; location: string }
  | { status: 200; html: string };
export type AccountOptions = { now?: () => number; fetch?: typeof fetch; log?: (event: Record<string, string | number | undefined>) => void;
  /** Tests lower these (LOGINS_PER_ADDRESS, MAX_LOGINS). */ loginsPerAddress?: number; maxLogins?: number;
  /** Paid plans (billing.ts): its notices come to the same receiver, and links and deletions reach its rooms. */ billing?: AccountBilling;
  /** Admits an account-linked device into rooms where the account holds human membership (`account-rooms-admit`). */ admitRooms?: AccountRoomAdmitter };

/**
 * What billing (billing.ts) hooks into sign-in. The database calls run inside sign-in's own transactions on the
 * admission database, so a link or a deletion and what it means for rooms commit together.
 */
export interface AccountBilling {
  /** Billing's issuer: a security event from it is billing's to handle, with billing's own keys. */
  readonly issuer: string;
  /** A person just linked `account`: rooms the person created without an account become the account's, as its plan allows. */
  adopt(db: Database, person: string, account: string, at: number): void;
  /** `account` was deleted (its rooms and statement are already released): billing drops what it holds in memory. */
  forget(account: string): void;
  /** A sign-in finished with `account`: its statement is fetched in the background. */
  signedIn(account: string): void;
  /** A security event from billing's issuer, `typ` and `alg` already checked. Throws AccountError to refuse it. */
  notice(token: Jwt): Promise<AccountAnswer>;
  /** The owner picks a room to keep on its paid plan, inside sign-in's transaction. Throws AccountError to refuse it. */
  keepRoom(db: Database, account: string, roomId: string, at: number): Record<string, unknown>;
}

export class AccountError extends Error { constructor(public status: number, message: string, public code: string) { super(message); } }
const fail = (status: number, message: string, code: string): never => { throw new AccountError(status, message, code); };

/** `MESHROOMS_ACCOUNT_ISSUER` turns sign-in on; without it the account routes answer 404. */
export function accountConfig(env: Record<string, string | undefined>): AccountConfig | undefined {
  const issuer = env.MESHROOMS_ACCOUNT_ISSUER?.trim();
  if (!issuer) return undefined;
  let url: URL | undefined;
  try { url = new URL(issuer); } catch { url = undefined; }
  const loopback = url && ['127.0.0.1', 'localhost'].includes(url.hostname);
  if (!url || url.origin !== issuer || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) {
    throw new Error('MESHROOMS_ACCOUNT_ISSUER must be the identity service origin, like https://accounts.example.com (http only on loopback).');
  }
  const clientId = env.MESHROOMS_ACCOUNT_CLIENT_ID?.trim() || 'meshrooms';
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(clientId)) throw new Error('MESHROOMS_ACCOUNT_CLIENT_ID must be a client id of letters, digits, dots, dashes or underscores.');
  return { issuer, clientId };
}

type Discovery = { authorization_endpoint: string; token_endpoint: string; jwks_uri: string };
type PendingLogin = { device: string; origin: string; nonce: string; verifier: string; created_at: number };

const b64url = (bytes: Buffer | Uint8Array) => Buffer.from(bytes).toString('base64url');
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
export const isAccountId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);

const escapeAttr = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const MESHROOMS_MARK_SVG = '<svg class="mark" viewBox="-4 0 208 208" aria-hidden="true"><defs><path id="m" d="M-29 0 C-29 -35 29 -35 29 0 Q29 5 10 3 L10 25 Q0 30 -10 25 L-10 3 Q-29 5 -29 0Z"/><path id="b" d="M-29 0 C-29 -35 29 -35 29 0 Q29 5 10 3 L10 14 Q0 18 -10 14 L-10 3 Q-29 5 -29 0Z"/><mask id="k1" maskUnits="userSpaceOnUse" x="-40" y="-40" width="280" height="280"><rect x="-40" y="-40" width="280" height="280" fill="#fff"/><use href="#b" transform="translate(100 61) rotate(10) scale(1.70)" fill="none" stroke="#000" stroke-width="4.5" stroke-linejoin="round"/><use href="#b" transform="translate(64 95) rotate(-15) scale(1.70)" fill="none" stroke="#000" stroke-width="4.5" stroke-linejoin="round"/><use href="#b" transform="translate(136 95) rotate(15) scale(1.70)" fill="none" stroke="#000" stroke-width="4.5" stroke-linejoin="round"/><use href="#m" transform="translate(100 125) rotate(2) scale(1.70)" fill="none" stroke="#000" stroke-width="4.5" stroke-linejoin="round"/></mask><mask id="k2" maskUnits="userSpaceOnUse" x="-40" y="-40" width="280" height="280"><rect x="-40" y="-40" width="280" height="280" fill="#fff"/><use href="#b" transform="translate(64 95) rotate(-15) scale(1.70)" fill="none" stroke="#000" stroke-width="4.5" stroke-linejoin="round"/><use href="#b" transform="translate(136 95) rotate(15) scale(1.70)" fill="none" stroke="#000" stroke-width="4.5" stroke-linejoin="round"/><use href="#m" transform="translate(100 125) rotate(2) scale(1.70)" fill="none" stroke="#000" stroke-width="4.5" stroke-linejoin="round"/></mask><mask id="k3" maskUnits="userSpaceOnUse" x="-40" y="-40" width="280" height="280"><rect x="-40" y="-40" width="280" height="280" fill="#fff"/><use href="#b" transform="translate(136 95) rotate(15) scale(1.70)" fill="none" stroke="#000" stroke-width="4.5" stroke-linejoin="round"/><use href="#m" transform="translate(100 125) rotate(2) scale(1.70)" fill="none" stroke="#000" stroke-width="4.5" stroke-linejoin="round"/></mask><mask id="k4" maskUnits="userSpaceOnUse" x="-40" y="-40" width="280" height="280"><rect x="-40" y="-40" width="280" height="280" fill="#fff"/><use href="#m" transform="translate(100 125) rotate(2) scale(1.70)" fill="none" stroke="#000" stroke-width="4.5" stroke-linejoin="round"/></mask></defs><g mask="url(#k1)"><g transform="translate(100 61) rotate(10) scale(1.70)"><use href="#b" fill="#FF5268"/><path d="M-26 -2 C-26 -22 -5 -29 12 -22 C-5 -19 -13 -9 -12 2 Q-22 3 -26 -2Z" fill="#fff" opacity=".18"/><path d="M-7 4 Q0 6 7 4 L7 13 Q0 16 -7 13Z" fill="#000" opacity=".18"/></g></g><g mask="url(#k2)"><g transform="translate(64 95) rotate(-15) scale(1.70)"><use href="#b" fill="#FFB52E"/><path d="M-26 -2 C-26 -22 -5 -29 12 -22 C-5 -19 -13 -9 -12 2 Q-22 3 -26 -2Z" fill="#fff" opacity=".18"/><path d="M-7 4 Q0 6 7 4 L7 13 Q0 16 -7 13Z" fill="#000" opacity=".18"/></g></g><g mask="url(#k3)"><g transform="translate(136 95) rotate(15) scale(1.70)"><use href="#b" fill="#00C7A5"/><path d="M-26 -2 C-26 -22 -5 -29 12 -22 C-5 -19 -13 -9 -12 2 Q-22 3 -26 -2Z" fill="#fff" opacity=".18"/><path d="M-7 4 Q0 6 7 4 L7 13 Q0 16 -7 13Z" fill="#000" opacity=".18"/></g></g><g mask="url(#k4)"><g transform="translate(100 125) rotate(2) scale(1.70)"><use href="#m" fill="#2657D7"/><path d="M-26 -2 C-26 -22 -5 -29 12 -22 C-5 -19 -13 -9 -12 2 Q-22 3 -26 -2Z" fill="#fff" opacity=".18"/><path d="M-7 4 Q0 6 7 4 L7 23 Q0 27 -7 23Z" fill="#000" opacity=".18"/></g></g></svg>';
function desktopCallbackHtml(target: string, failed = false): string {
  const safe = escapeAttr(target);
  const heading = failed ? 'Could not finish sign-in' : 'Signed in — opening Meshrooms';
  const lead = failed
    ? 'Return to the Meshrooms desktop app to see what went wrong and try again.'
    : 'Your BentoKit Account is ready. Click below if the desktop app did not come to the front.';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark light"><meta http-equiv="refresh" content="0;url=${safe}"><title>Opening Meshrooms…</title><style nonce="__MESHROOMS_CSP_NONCE__">:root{color-scheme:dark light;--bg:#f6f8fb;--card:#ffffff;--border:rgba(15,23,42,.1);--ink:#0f172a;--muted:#526077;--accent:#2563eb;--accent-h:#1d4ed8;--shadow:0 20px 50px rgba(15,23,42,.08);--glow:rgba(37,99,235,.09)}@media(prefers-color-scheme:dark){:root{--bg:#0b111e;--card:#131b2c;--border:rgba(148,163,184,.16);--ink:#f1f5f9;--muted:#94a3b8;--accent:#3b82f6;--accent-h:#2563eb;--shadow:0 24px 60px rgba(0,0,0,.45);--glow:rgba(59,130,246,.14)}}*{box-sizing:border-box}html,body{margin:0;min-height:100%}body{display:grid;place-items:center;padding:24px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Inter,sans-serif;background:radial-gradient(600px 320px at 50% 0%,var(--glow),transparent 70%),var(--bg);color:var(--ink);-webkit-font-smoothing:antialiased}main{width:100%;max-width:420px;padding:32px 28px 28px;border-radius:16px;background:var(--card);border:1px solid var(--border);box-shadow:var(--shadow);text-align:center}.brand{display:inline-flex;align-items:center;gap:10px;margin-bottom:20px;font-weight:700;font-size:15px;letter-spacing:-.01em;color:var(--ink)}.mark{width:34px;height:34px;display:block}h1{margin:0 0 8px;font-size:20px;font-weight:700;letter-spacing:-.02em;line-height:1.25}p{margin:0;font-size:14px;line-height:1.55;color:var(--muted)}.cta{display:inline-flex;align-items:center;justify-content:center;gap:8px;margin-top:22px;padding:10px 20px;border-radius:10px;background:var(--accent);color:#fff;font-size:14px;font-weight:600;text-decoration:none;transition:background .15s ease}.cta:hover{background:var(--accent-h)}.hint{margin-top:16px;font-size:12.5px;opacity:.85}</style></head><body><main><div class="brand">${MESHROOMS_MARK_SVG}<span>Meshrooms</span></div><h1>${heading}</h1><p>${lead}</p><a class="cta" href="${safe}">Open Meshrooms</a><p class="hint">You can close this tab once the app opens.</p></main></body></html>`;
}

/** A token's parts, or a 400 for one that isn't a JWT. */
export function decodeToken(token: string): Jwt {
  return decodeJwt(token) ?? fail(400, 'The token is malformed.', 'invalid_request');
}

export class AccountService {
  private readonly db: Database;
  private readonly now: () => number;
  private readonly fetch: typeof fetch;
  private readonly log: (event: Record<string, string | number | undefined>) => void;
  private discovery?: { value: Discovery; at: number };
  private readonly keys: SigningKeys;
  private readonly loginsPerAddress: number;
  private readonly maxLogins: number;
  private readonly billing?: AccountBilling;
  private readonly admitRooms?: AccountRoomAdmitter;

  /** `path`: the admission database, where the links live next to beta admission (and its backups). */
  constructor(path: string, readonly config: AccountConfig, options: AccountOptions = {}) {
    this.now = options.now ?? Date.now;
    this.fetch = options.fetch ?? fetch;
    this.log = options.log ?? (() => {});
    this.loginsPerAddress = options.loginsPerAddress ?? LOGINS_PER_ADDRESS;
    this.maxLogins = options.maxLogins ?? MAX_LOGINS;
    this.billing = options.billing;
    this.admitRooms = options.admitRooms;
    this.keys = new SigningKeys(async () => (await this.endpoints()).jwks_uri, { fetch: this.fetch, now: this.now });
    this.db = new Database(path, { create: true });
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;');
    // Created here rather than by a schema migration: a server from before sign-in opens the same database unchanged.
    this.db.exec(`CREATE TABLE IF NOT EXISTS account_links (person TEXT PRIMARY KEY, account TEXT NOT NULL UNIQUE, linked_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS account_logins (state TEXT PRIMARY KEY, device TEXT NOT NULL, origin TEXT NOT NULL, nonce TEXT NOT NULL, verifier TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS account_logins_device ON account_logins(device);
      CREATE INDEX IF NOT EXISTS account_logins_created ON account_logins(created_at);
      CREATE TABLE IF NOT EXISTS account_events_seen (jti TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS account_events_seen_at ON account_events_seen(at);`);
    // Added after the first release: a database from it gains the column, and that release still inserts (default '').
    const columns = this.db.query('PRAGMA table_info(account_logins)').all() as { name: string }[];
    if (!columns.some(column => column.name === 'address')) this.db.exec("ALTER TABLE account_logins ADD COLUMN address TEXT NOT NULL DEFAULT ''");
    if (!columns.some(column => column.name === 'desktop')) this.db.exec('ALTER TABLE account_logins ADD COLUMN desktop INTEGER NOT NULL DEFAULT 0');
    this.db.exec('CREATE INDEX IF NOT EXISTS account_logins_address ON account_logins(address)');
    ensureAccountVaultTables(this.db);
  }

  close() { this.db.close(); }

  /**
   * Every route under /api/account. `origin` is the address the request came to: sign-ins return to it. `address` is
   * the client's quota key (http.ts addressKey), which bounds the sign-ins one network can hold open.
   */
  async handle(request: Request, url: URL, origin: string, address = 'local'): Promise<AccountAnswer> {
    try {
      if (url.pathname === '/api/account' && request.method === 'POST') return { status: 200, body: await this.command(request, origin, address) };
      if (url.pathname === '/api/account/callback' && request.method === 'GET') return this.callback(url);
      // The identity service sends people here after signing out there.
      if (url.pathname === '/api/account/logged-out' && request.method === 'GET') return { status: 303, location: '/rooms' };
      if (url.pathname === '/api/account/events') return await this.event(request);
      return { status: 404, body: { error: 'Not found.', code: 'not-found' } };
    } catch (error) {
      if (!(error instanceof AccountError)) throw error;
      // Event refusals use RFC 8935's shape, so the identity service can tell a bad token from an outage.
      if (url.pathname === '/api/account/events') return { status: error.status, body: { err: error.code, description: error.message } };
      return { status: error.status, body: { error: error.message, code: error.code } };
    }
  }

  /** The account linked to this device, if any. */
  linkedAccount(device: string): string | undefined {
    const direct = (this.db.query('SELECT account_id FROM account_devices WHERE device_id=? LIMIT 1').get(device) as { account_id: string } | null)?.account_id;
    if (direct) return direct;
    // Legacy compatibility: accounts linked before `account_devices` existed have no rows in `account_devices` yet.
    const byPerson = (this.db.query('SELECT account FROM account_links WHERE person=?').get(this.personOf(device)) as { account: string } | null)?.account;
    if (!byPerson) return undefined;
    return listAccountDevices(this.db, byPerson).length === 0 ? byPerson : undefined;
  }

  /** A device that was never admitted is a person of its own until an invite or a linked device makes it part of one. */
  private personOf(device: string) { return betaPerson(this.db, device) ?? device; }

  private async command(request: Request, origin: string, address: string): Promise<Record<string, unknown>> {
    if (request.headers.get('origin') !== origin || request.headers.get('content-type')?.split(';')[0] !== 'application/json') fail(403, 'Use the room application to sign in.', 'forbidden-request');
    const text = await readText(request, ACCOUNT_VAULT_COMMAND_MAX_BYTES);
    if (text === undefined) fail(413, 'Request too large.', 'request-too-large');
    let input: SignedCommand | undefined;
    try { input = JSON.parse(text!) as SignedCommand; } catch { fail(400, 'Invalid request.', 'invalid-json'); }
    const c = input?.command;
    if (!c || c.protocol !== browserProtocol || c.origin !== origin || c.roomId !== ACCOUNT_ROOM_ID || !ACTIONS.has(c.action as AccountAction)
      || typeof c.id !== 'string' || !/^[a-f0-9-]{36}$/.test(c.id) || !Number.isSafeInteger(c.at) || Math.abs(this.now() - c.at) > 60_000
      || !c.payload || typeof c.payload !== 'object' || Array.isArray(c.payload)) fail(400, 'This request has expired or is invalid. Try again.', 'invalid-request');
    if (c!.action !== 'account-vault-put' && Buffer.byteLength(text!, 'utf8') > COMMAND_MAX_BYTES) fail(413, 'Request too large.', 'request-too-large');
    if (typeof input!.publicKey !== 'string' || typeof input!.signature !== 'string' || !await verify(input!.publicKey, c, input!.signature)) fail(401, 'This device could not be authenticated.', 'auth-failed');
    const device = await deviceId(input!.publicKey);
    const action = c!.action as AccountAction;
    const started = performance.now();
    let status = 500;
    try {
      const answer = action === 'account-login' ? await this.login(device, origin, address, c!.payload)
        : action === 'account-complete' ? await this.complete(device, c!.payload)
        : action === 'account-unlink' ? this.unlink(device)
        : action === 'account-keep-room' ? this.keepRoom(device, c!.payload)
        : action === 'account-vault-get' ? this.vaultGet(device)
        : action === 'account-vault-put' ? this.vaultPut(device, c!.payload)
        : action === 'account-rooms-admit' ? await this.roomsAdmit(device, input!.publicKey, c!.payload)
        : this.status(device);
      status = 200;
      return answer;
    } catch (error) {
      if (error instanceof AccountError) status = error.status;
      throw error;
    } finally {
      // Never an account, a device or a token: the action and its outcome only.
      this.log({ event: 'account', action, status, ms: Math.round((performance.now() - started) * 10) / 10 });
    }
  }

  /** Starts a sign-in for this device: the address to send the browser to. */
  private async login(device: string, origin: string, address: string, payload: Record<string, unknown> = {}) {
    const at = this.now();
    const discovery = await this.endpoints();
    const state = b64url(randomBytes(32)), nonce = b64url(randomBytes(24)), verifier = b64url(randomBytes(32));
    const desktop = payload.desktop === true ? 1 : 0;
    this.db.transaction(() => {
      this.db.query('DELETE FROM account_logins WHERE created_at < ?').run(at - LOGIN_TTL_MS);
      // A device or a network that starts again keeps only its latest few: a sign-in it abandoned is replaced, not piled up.
      const keepNewest = (column: 'device' | 'address', value: string, keep: number) => this.db
        .query(`DELETE FROM account_logins WHERE state IN (SELECT state FROM account_logins WHERE ${column}=? ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?)`).run(value, keep - 1);
      keepNewest('device', device, LOGINS_PER_DEVICE);
      keepNewest('address', address, this.loginsPerAddress);
      // The whole service: the oldest go, so a flood from many addresses never refuses everyone.
      this.db.query('DELETE FROM account_logins WHERE state IN (SELECT state FROM account_logins ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?)').run(this.maxLogins - 1);
      this.db.query('INSERT INTO account_logins (state, device, origin, nonce, verifier, created_at, address, desktop) VALUES (?,?,?,?,?,?,?,?)').run(sha256(state), device, origin, nonce, verifier, at, address, desktop);
    }).immediate();
    const target = new URL(discovery.authorization_endpoint);
    target.search = new URLSearchParams({
      client_id: this.config.clientId, redirect_uri: `${origin}/api/account/callback`, response_type: 'code', scope: 'openid email profile',
      prompt: 'login',
      state, nonce, code_challenge: b64url(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256',
    }).toString();
    return { url: target.toString() };
  }

  /**
   * The identity service sends the browser here. The code goes back to the page in the fragment, so it never reaches a
   * log again, and only the device that started this sign-in can use it (complete): a sign-in link sent to someone else
   * can't link their account to the sender.
   */
  private callback(url: URL): AccountAnswer {
    const state = url.searchParams.get('state') ?? '', code = url.searchParams.get('code') ?? '', error = url.searchParams.get('error');
    const isDesktop = /^[A-Za-z0-9_-]{43}$/.test(state)
      && (this.db.query('SELECT desktop FROM account_logins WHERE state=?').get(sha256(state)) as { desktop: number } | null)?.desktop === 1;
    if (isDesktop) {
      const hasCode = !error && /^[A-Za-z0-9_.~-]{1,512}$/.test(code);
      const params = error
        ? new URLSearchParams({ error: /^[a-z_]{1,40}$/.test(error) ? error : 'server_error' })
        : hasCode
          ? new URLSearchParams({ state, code })
          : new URLSearchParams({ error: 'invalid_request' });
      const target = `meshrooms://account?${params.toString()}`;
      return { status: 200, html: desktopCallbackHtml(target, !hasCode) };
    }
    const back = (params: Record<string, string>) => ({ status: 303 as const, location: `/rooms#${new URLSearchParams(params)}` });
    if (error) return back({ 'account-error': /^[a-z_]{1,40}$/.test(error) ? error : 'server_error' });
    if (!/^[A-Za-z0-9_-]{43}$/.test(state) || !/^[A-Za-z0-9_.~-]{1,512}$/.test(code)) return back({ 'account-error': 'invalid_request' });
    return back({ 'account-state': state, 'account-code': code });
  }

  /** Finishes a sign-in this device started: exchanges the code, checks the id_token and links its account. */
  private async complete(device: string, payload: Record<string, unknown>) {
    const state = typeof payload.state === 'string' ? payload.state : '', code = typeof payload.code === 'string' ? payload.code : '';
    if (!state || !code || code.length > 512) fail(400, 'This sign-in is incomplete. Sign in again.', 'invalid-request');
    const key = sha256(state);
    // Taken once, whoever sends it: a second try with the same state finds nothing.
    const pending = this.db.transaction(() => {
      const row = this.db.query('SELECT device, origin, nonce, verifier, created_at FROM account_logins WHERE state=?').get(key) as PendingLogin | null;
      if (row) this.db.query('DELETE FROM account_logins WHERE state=?').run(key);
      return row;
    }).immediate();
    if (!pending || this.now() - pending.created_at > LOGIN_TTL_MS) fail(410, 'This sign-in has expired. Sign in again.', 'account-login-expired');
    if (pending!.device !== device) fail(403, 'This sign-in was started on another device. Sign in again here.', 'account-login-other-device');
    const claims = await this.exchange(code, pending!);
    const account = claims.sub;
    const recovered = this.link(device, account);
    this.billing?.signedIn(account);
    return {
      linked: true, recovered,
      // For this page to show who is signed in; the service keeps neither.
      ...(typeof claims.email === 'string' ? { email: claims.email.slice(0, 254) } : {}),
      ...(typeof claims.name === 'string' ? { name: claims.name.slice(0, 120) } : {}),
    };
  }

  /**
   * Links `account` to this device's person. An account already linked to an admitted person brings that person's room
   * creation to a device that has none (a person who lost every device), and never to one admitted as someone else.
   * Returns whether it did.
   */
  private link(device: string, account: string): boolean {
    return this.db.transaction(() => {
      const person = this.personOf(device), at = this.now();
      const linked = (this.db.query('SELECT person FROM account_links WHERE account=?').get(account) as { person: string } | null)?.person;
      const mine = (this.db.query('SELECT account FROM account_links WHERE person=?').get(person) as { account: string } | null)?.account;
      if (linked === person) {
        recordAccountDevice(this.db, account, device, at);
        return false;
      }
      if (mine !== undefined) fail(409, 'This browser is already signed in with another BentoKit Account. Sign out first.', 'account-other-linked');
      if (linked !== undefined && betaDevices(this.db, linked).length > 0) {
        // The account's person can create rooms: this device joins them, if it is nobody else's yet.
        if (betaPerson(this.db, device) !== undefined) fail(409, 'This BentoKit Account is linked to another Meshrooms identity. Sign out there first, or use another account.', 'account-linked-elsewhere');
        if (this.db.query('SELECT 1 FROM beta_revocations WHERE person=? LIMIT 1').get(linked)) fail(403, 'Room creation for this account was turned off by the service operator.', 'account-revoked');
        if (!admitBetaDevice(this.db, device, linked, at)) fail(429, `This account already has ${BETA_DEVICES_PER_PERSON} devices that can create rooms.`, 'account-device-limit');
        // Rooms this device made while it was a person of its own go with it.
        this.billing?.adopt(this.db, person, account, at);
        recordAccountDevice(this.db, account, device, at);
        return true;
      }
      // The account's earlier link was a device that never got room creation: it moves here, while keeping its device record for room sync.
      if (linked !== undefined) {
        recordAccountDevice(this.db, account, linked, at);
        this.db.query('DELETE FROM account_links WHERE account=?').run(account);
      }
      this.db.query('INSERT INTO account_links (person, account, linked_at) VALUES (?,?,?)').run(person, account, at);
      recordAccountDevice(this.db, account, device, at);
      this.billing?.adopt(this.db, person, account, at);
      return false;
    }).immediate();
  }

  /** The owner, signed in on this device, picks a room to keep on the account's paid plan (billing.ts, keepRoom). */
  private keepRoom(device: string, payload: Record<string, unknown>) {
    if (!this.billing) fail(404, 'Paid plans are not on for this service.', 'billing-off');
    const roomId = payload.roomId;
    if (typeof roomId !== 'string' || !/^[a-f0-9-]{36}$/.test(roomId)) fail(400, 'Name the room to keep.', 'invalid-request');
    const account = this.linkedAccount(device) ?? fail(403, 'Sign in with the BentoKit Account that owns this room.', 'account-not-linked');
    return this.db.transaction(() => this.billing!.keepRoom(this.db, account, roomId as string, this.now())).immediate();
  }

  /** Status of this device's account link and whether an encrypted vault is stored for it. */
  private status(device: string): Record<string, unknown> {
    const account = this.linkedAccount(device);
    if (!account) return { linked: false };
    const vault = getAccountVault(this.db, account);
    return vault ? { linked: true, hasVault: true, vaultVersion: vault.version } : { linked: true };
  }

  /** Returns the opaque client-encrypted vault blob for this device's linked account, or null if none exists yet. */
  private vaultGet(device: string): Record<string, unknown> {
    const account = this.linkedAccount(device) ?? fail(403, 'Sign in with a BentoKit Account first.', 'account-not-linked');
    const row = getAccountVault(this.db, account);
    if (!row) return { vault: null };
    let slots: VaultSlot[] = [];
    try { slots = JSON.parse(row.slotsJson) as VaultSlot[]; } catch { slots = []; }
    return {
      vault: {
        version: row.version,
        ciphertext: row.ciphertext,
        iv: row.iv,
        slots,
        adkPublicKey: row.adkPublicKey,
        updatedAt: row.updatedAt,
      },
    };
  }

  /** Stores or updates the opaque client-encrypted vault blob with optimistic concurrency (`expectedVersion`). */
  private vaultPut(device: string, payload: Record<string, unknown>): Record<string, unknown> {
    const account = this.linkedAccount(device) ?? fail(403, 'Sign in with a BentoKit Account first.', 'account-not-linked');
    const expectedVersion = payload.expectedVersion;
    const ciphertext = payload.ciphertext;
    const iv = payload.iv;
    const adkPublicKey = payload.adkPublicKey;
    const slots = payload.slots;
    if (typeof expectedVersion !== 'number' || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
      fail(400, 'Invalid vault version.', 'invalid-request');
    }
    if (typeof ciphertext !== 'string' || !ciphertext || typeof iv !== 'string' || iv.length < 12 || iv.length > 32) {
      fail(400, 'Invalid vault ciphertext or IV.', 'invalid-request');
    }
    if (typeof adkPublicKey !== 'string' || adkPublicKey.length !== 88) {
      fail(400, 'Invalid account delegation public key.', 'invalid-request');
    }
    if (!Array.isArray(slots) || slots.length === 0 || slots.length > VAULT_MAX_SLOTS || !slots.every(isValidVaultSlot)) {
      fail(400, 'Invalid vault unlock slots.', 'invalid-request');
    }
    const slotsJson = JSON.stringify(slots);
    const totalBytes = Buffer.byteLength(ciphertext as string, 'utf8') + Buffer.byteLength(slotsJson, 'utf8');
    if (totalBytes > VAULT_MAX_BYTES) {
      fail(413, 'Encrypted vault exceeds the 64 KB size limit.', 'vault-too-large');
    }
    const at = this.now();
    const result = this.db.transaction(() => {
      recordAccountDevice(this.db, account, device, at);
      return putAccountVault(this.db, {
        accountId: account,
        expectedVersion: expectedVersion as number,
        ciphertext: ciphertext as string,
        iv: iv as string,
        slotsJson,
        adkPublicKey: adkPublicKey as string,
        updatedAt: at,
      });
    }).immediate();
    if (!result.ok) {
      return fail(409, `Vault was updated elsewhere (current version ${result.currentVersion}). Refresh and retry.`, 'vault-version-conflict');
    }
    return { version: result.version, updatedAt: at };
  }

  /**
   * Admits this account-linked device to rooms where the account already holds active human membership.
   * Server admission alone grants no E2EE trust: the device must still unlock its vault and self-certify via ADK.
   */
  private async roomsAdmit(device: string, publicKey: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const account = this.linkedAccount(device) ?? fail(403, 'Sign in with a BentoKit Account first.', 'account-not-linked');
    if (!this.admitRooms) return { admitted: [] };
    let roomIds: string[] | undefined;
    if (payload.roomIds !== undefined) {
      if (!Array.isArray(payload.roomIds) || payload.roomIds.length > 256 || !payload.roomIds.every(r => typeof r === 'string' && /^[a-f0-9-]{36}$/.test(r))) {
        fail(400, 'Invalid room list.', 'invalid-request');
      }
      roomIds = payload.roomIds as string[];
    }
    const person = this.personOf(device);
    const knownDevices = new Set<string>([
      device,
      ...listAccountDevices(this.db, account),
      ...betaDevices(this.db, person),
    ]);
    const memberships = listAccountHumanRoomMemberships(this.db, [...knownDevices], roomIds);
    if (!memberships.length) return { admitted: [] };
    const admitted = await this.admitRooms(
      {
        id: device,
        publicKey,
        ...(typeof payload.label === 'string' ? { label: payload.label } : {}),
        ...(typeof payload.enc === 'string' ? { enc: payload.enc } : {}),
        ...(typeof payload.encVersion === 'number' ? { encVersion: payload.encVersion } : {}),
        ...(typeof payload.encSig === 'string' ? { encSig: payload.encSig } : {}),
        ...(payload.cap !== undefined ? { cap: payload.cap } : {}),
      },
      memberships,
    );
    return { admitted };
  }

  /** Forgets this device's account link. Other signed-in devices stay linked; the person-level link is removed only when the last device signs out. */
  private unlink(device: string) {
    const account = this.linkedAccount(device);
    if (account) {
      removeAccountDevice(this.db, account, device);
      if (listAccountDevices(this.db, account).length === 0) {
        this.db.query('DELETE FROM account_links WHERE person=?').run(this.personOf(device));
      }
    } else {
      this.db.query('DELETE FROM account_links WHERE person=?').run(this.personOf(device));
    }
    return { linked: false };
  }

  /** The code for tokens, server to server (the identity service sends no CORS headers), and the verified id_token claims. */
  private async exchange(code: string, pending: PendingLogin): Promise<{ sub: string; email?: unknown; name?: unknown }> {
    const discovery = await this.endpoints();
    let tokens: { id_token?: unknown; error?: unknown };
    try {
      const response = await this.fetch(discovery.token_endpoint, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: `${pending.origin}/api/account/callback`, client_id: this.config.clientId, code_verifier: pending.verifier }),
      });
      tokens = await response.json() as typeof tokens;
      if (!response.ok) return fail(400, 'The BentoKit Account refused this sign-in. Sign in again.', 'account-login-refused');
    } catch (error) {
      if (error instanceof AccountError) throw error;
      return fail(502, 'The BentoKit Account could not be reached. Try again.', 'account-unreachable');
    }
    if (typeof tokens.id_token !== 'string') fail(502, 'The BentoKit Account sent no identity. Try again.', 'account-unreachable');
    const { header, claims, parts } = decodeToken(tokens.id_token as string);
    if (header.alg !== 'RS256') fail(502, 'The identity could not be verified.', 'account-invalid-token');
    if (claims.iss !== this.config.issuer) fail(502, 'The identity came from another issuer.', 'account-invalid-token');
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audience.includes(this.config.clientId) || (Array.isArray(claims.aud) && claims.azp !== this.config.clientId)) fail(502, 'The identity was issued to another app.', 'account-invalid-token');
    if (typeof claims.exp !== 'number' || claims.exp * 1000 < this.now()) fail(502, 'The identity has expired. Sign in again.', 'account-invalid-token');
    if (claims.nonce !== pending.nonce) fail(502, 'The identity belongs to another sign-in.', 'account-invalid-token');
    if (!await this.keys.verify(parts, header.kid)) fail(502, 'The identity could not be verified.', 'account-invalid-token');
    if (!isAccountId(claims.sub)) fail(502, 'The identity has no account.', 'account-invalid-token');
    return claims as { sub: string; email?: unknown; name?: unknown };
  }

  /**
   * A Security Event Token (RFC 8417) pushed by the identity service (RFC 8935): 202 once handled, 400 with `err` for
   * one that doesn't verify (not retried), anything else is retried by the sender. Billing, when it is on, pushes its
   * change notices here too, signed with its own keys: each issuer's events are checked against its own keys, and each
   * is acted on only for its own event type (`account-purged` from the identity service, `entitlement-changed` from billing).
   */
  private async event(request: Request): Promise<AccountAnswer> {
    if (request.method !== 'POST') return { status: 405, body: { err: 'invalid_request', description: 'Send a security event with POST.' } };
    if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/secevent+jwt') fail(400, 'Send a security event as application/secevent+jwt.', 'invalid_request');
    const token = await readText(request, EVENT_MAX_BYTES);
    if (token === undefined) fail(400, 'The security event is too large.', 'invalid_request');
    const decoded = decodeToken(token!.trim());
    const { header, claims, parts } = decoded;
    // An id_token, an entitlement statement, or anything else signed with the same keys, is not an event.
    if (header.typ !== 'secevent+jwt' || header.alg !== 'RS256') fail(400, 'This is not a security event token.', 'invalid_request');
    if (this.billing && claims.iss === this.billing.issuer) return this.billing.notice(decoded);
    if (claims.iss !== this.config.issuer) fail(400, 'The event came from another issuer.', 'invalid_issuer');
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audience.includes(this.config.clientId)) fail(400, 'The event is for another app.', 'invalid_audience');
    let verified: boolean;
    try { verified = await this.keys.verify(parts, header.kid); }
    catch { return { status: 503, body: { err: 'temporarily_unavailable', description: 'The signing keys could not be fetched.' } }; }
    if (!verified) fail(400, 'The event signature does not verify.', 'authentication_failed');
    const subject = claims.sub_id as { format?: unknown; iss?: unknown; sub?: unknown } | undefined;
    if (subject?.format !== 'iss_sub' || subject.iss !== this.config.issuer || !isAccountId(subject.sub)) fail(400, 'The event names no account.', 'invalid_request');
    const events = claims.events;
    if (typeof claims.jti !== 'string' || !claims.jti || claims.jti.length > 256 || !events || typeof events !== 'object' || Array.isArray(events)) fail(400, 'The event lists no events.', 'invalid_request');
    // Dated in the future is refused. An old one is still honoured: the identity service retries a deletion for as long
    // as it takes, so a late event is the normal case after an outage here.
    if (typeof claims.iat !== 'number' || !Number.isFinite(claims.iat) || claims.iat * 1000 > this.now() + EVENT_SKEW_MS) fail(400, 'The event has no issue time, or one in the future.', 'invalid_request');
    const purged = Object.prototype.hasOwnProperty.call(events, ACCOUNT_PURGED);
    // An event is acted on once (its `jti`, kept for a month), so a replay changes nothing whatever the event does.
    const fresh = this.db.transaction(() => {
      const at = this.now();
      this.db.query('DELETE FROM account_events_seen WHERE at < ?').run(at - EVENT_MEMORY_MS);
      if (this.db.query('INSERT OR IGNORE INTO account_events_seen (jti, at) VALUES (?,?)').run(claims.jti as string, at).changes === 0) return false;
      // A deleted account: forget the link, its rooms' ownership and its statement, whether or not billing is on now.
      // An account never linked here is accepted too.
      if (purged) {
        this.db.query('DELETE FROM account_links WHERE account=?').run(subject!.sub as string);
        deleteAccountVault(this.db, subject!.sub as string);
        clearAccountDevices(this.db, subject!.sub as string);
        if (hasBillingTables(this.db)) releaseAccount(this.db, subject!.sub as string, at);
      }
      return true;
    }).immediate();
    if (fresh && purged) this.billing?.forget(subject!.sub as string);
    this.log({ event: 'account-event', type: !fresh ? 'repeat' : purged ? 'account-purged' : 'other', status: 202 });
    return { status: 202, body: {} };
  }

  /** The identity service's endpoints, from its discovery document; each must be on the issuer's own origin. */
  private async endpoints(): Promise<Discovery> {
    if (this.discovery && this.now() - this.discovery.at < CACHE_MS) return this.discovery.value;
    try {
      const document = await getJson(this.fetch, `${this.config.issuer}/.well-known/openid-configuration`) as Record<string, unknown>;
      const own = (value: unknown) => typeof value === 'string' && new URL(value).origin === this.config.issuer;
      if (document.issuer !== this.config.issuer || !own(document.authorization_endpoint) || !own(document.token_endpoint) || !own(document.jwks_uri)) throw new Error('unexpected discovery document');
      this.discovery = { value: document as unknown as Discovery, at: this.now() };
    } catch {
      // A stale copy is better than none while the identity service has a moment.
      if (!this.discovery) fail(503, 'The BentoKit Account could not be reached. Try again shortly.', 'account-unreachable');
    }
    return this.discovery!.value;
  }
}
