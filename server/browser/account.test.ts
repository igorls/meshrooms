import { afterAll, afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ACCOUNT_ROOM_ID, base64, browserProtocol, deviceId, encode, type AccountAction, type Command } from '../../src/browser/protocol';
import { testDirectory } from '../test-directory';
import { ACCOUNT_PURGED, AccountService, LOGIN_TTL_MS, accountConfig } from './account';
import { browserHandler } from './http';
import { admitBetaDevice, betaPerson, revokeBetaPerson } from './invites';
import { BrowserLobby } from './lobby';
import { client, testOrigin as origin } from './test-client';

// A stand-in for the identity service: discovery, keys, and a token endpoint that checks PKCE.
const rsa = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const publicJwk = { ...(await crypto.subtle.exportKey('jwk', rsa.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
const codes = new Map<string, { challenge: string; redirectUri: string; idToken: string }>();
let keyFetches = 0;
const idp = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch: async (request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.pathname === '/.well-known/openid-configuration') return Response.json({ issuer, authorization_endpoint: `${issuer}/auth`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks` });
    // The same key also listed for encryption and for another algorithm: neither may verify a signature.
    if (url.pathname === '/jwks') { keyFetches++; return Response.json({ keys: [publicJwk, { ...publicJwk, kid: 'k-enc', use: 'enc' }, { ...publicJwk, kid: 'k-es', alg: 'ES256' }] }); }
    if (url.pathname === '/token' && request.method === 'POST') {
      const form = new URLSearchParams(await request.text());
      const grant = codes.get(form.get('code') ?? '');
      codes.delete(form.get('code') ?? '');
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (!grant || grant.challenge !== challenge || grant.redirectUri !== form.get('redirect_uri') || form.get('client_id') !== 'meshrooms') return Response.json({ error: 'invalid_grant' }, { status: 400 });
      return Response.json({ id_token: grant.idToken, token_type: 'Bearer' });
    }
    return new Response('not found', { status: 404 });
  },
});
const issuer: string = `http://127.0.0.1:${idp.port}`;
afterAll(() => idp.stop(true));

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
async function jwt(header: Record<string, unknown>, claims: Record<string, unknown>) {
  const input = `${b64(header)}.${b64(claims)}`;
  return `${input}.${Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', rsa.privateKey, new TextEncoder().encode(input))).toString('base64url')}`;
}
const forge = (token: string) => `${token.split('.').slice(0, 2).join('.')}.${Buffer.from('forged').toString('base64url')}`;

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

/** A room service with sign-in on, its admission database, and a clock the test moves. */
function service(options: { account?: boolean; loginsPerAddress?: number; maxLogins?: number } = {}) {
  const dir = testDirectory('browser-account');
  cleanups.push(dir.cleanup);
  const dist = join(dir.path, 'dist');
  mkdirSync(join(dist, 'assets'), { recursive: true });
  writeFileSync(join(dist, 'index.html'), '<!doctype html><title>Meshrooms</title>');
  const path = join(dir.path, 'admission.sqlite');
  const clock = { at: Date.now() };
  const now = () => clock.at;
  const lobby = new BrowserLobby(path, { origin, invites: 'required', now });
  const events: Record<string, unknown>[] = [];
  const account = options.account === false ? undefined : new AccountService(path, { issuer, clientId: 'meshrooms' }, { now, log: event => events.push(event), loginsPerAddress: options.loginsPerAddress, maxLogins: options.maxLogins });
  const db = new Database(path);
  cleanups.push(() => { db.close(); account?.close(); lobby.close(); });
  const handle = browserHandler(lobby, origin, dist, { account, log: () => {}, now });
  const call = (path: string, init: RequestInit = {}, address = '127.0.0.1') => handle(new Request(`${origin}${path}`, init), address);
  return { lobby, account, db, clock, now, events, handle, call };
}
type Service = ReturnType<typeof service>;

async function device(svc: Service, address = '127.0.0.1') {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const publicKey = base64(await crypto.subtle.exportKey('raw', keys.publicKey));
  const id = await deviceId(publicKey);
  const signed = async (action: AccountAction, payload: Record<string, unknown> = {}, overrides: Partial<Command> = {}) => {
    const command: Command = { protocol: browserProtocol, origin, action, roomId: ACCOUNT_ROOM_ID, payload, id: crypto.randomUUID(), at: svc.now(), ...overrides };
    return { command, publicKey, signature: base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, encode(command))) };
  };
  const send = async (action: AccountAction, payload: Record<string, unknown> = {}, headers: Record<string, string> = {}) => {
    const response = await svc.call('/api/account', { method: 'POST', headers: { origin, 'content-type': 'application/json', ...headers }, body: JSON.stringify(await signed(action, payload)) }, address);
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  return { id, signed, send };
}
type Device = Awaited<ReturnType<typeof device>>;

/** Starts a sign-in on `starter`, lets the identity service answer with `claims`, and returns the page's callback. */
async function authorize(svc: Service, starter: Device, claims: (nonce: string) => Record<string, unknown>, header: Record<string, unknown> = { alg: 'RS256', kid: 'k1' }) {
  const started = await starter.send('account-login');
  expect(started.status).toBe(200);
  const url = new URL(started.body.url as string);
  const nonce = url.searchParams.get('nonce')!;
  const code = crypto.randomUUID();
  codes.set(code, { challenge: url.searchParams.get('code_challenge')!, redirectUri: url.searchParams.get('redirect_uri')!, idToken: await jwt(header, claims(nonce)) });
  const back = await svc.call(`/api/account/callback?code=${code}&state=${url.searchParams.get('state')}`);
  expect(back.status).toBe(303);
  const fragment = new URLSearchParams(back.headers.get('location')!.split('#')[1]);
  return { url, state: fragment.get('account-state')!, code: fragment.get('account-code')! };
}
const idClaims = (sub: string, extra: Record<string, unknown> = {}) => (nonce: string) =>
  ({ iss: issuer, aud: 'meshrooms', sub, nonce, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300, email: 'leo@example.test', name: 'Leo', ...extra });
async function signIn(svc: Service, who: Device, sub: string, extra: Record<string, unknown> = {}) {
  const { state, code } = await authorize(svc, who, idClaims(sub, extra));
  return who.send('account-complete', { state, code });
}
const accountOf = (svc: Service, person: string) => (svc.db.query('SELECT account FROM account_links WHERE person=?').get(person) as { account: string } | null)?.account;

test('a sign-in links the account to the device and keeps only its id', async () => {
  const svc = service();
  const leo = await device(svc);
  const started = await leo.send('account-login');
  const url = new URL(started.body.url as string);
  expect(`${url.origin}${url.pathname}`).toBe(`${issuer}/auth`);
  expect(Object.fromEntries([...url.searchParams].filter(([key]) => !['state', 'nonce', 'code_challenge'].includes(key)))).toEqual({
    client_id: 'meshrooms', redirect_uri: `${origin}/api/account/callback`, response_type: 'code', scope: 'openid email profile', code_challenge_method: 'S256',
  });
  expect((await leo.send('account-status')).body).toEqual({ linked: false });

  const answer = await signIn(svc, leo, 'acc_leo');
  expect(answer).toEqual({ status: 200, body: { linked: true, recovered: false, email: 'leo@example.test', name: 'Leo' } });
  expect((await leo.send('account-status')).body).toEqual({ linked: true });
  expect(accountOf(svc, leo.id)).toBe('acc_leo');
  // Nothing but the id is stored: no email, no name, no token.
  const dump = JSON.stringify(svc.db.query("SELECT * FROM account_links").all()) + JSON.stringify(svc.db.query("SELECT * FROM account_logins").all());
  expect(dump).not.toContain('leo@example.test');
  expect(dump).not.toContain('Leo"');
  expect(svc.events.map(e => [e.action, e.status])).toEqual([['account-login', 200], ['account-status', 200], ['account-login', 200], ['account-complete', 200], ['account-status', 200]]);
  expect(JSON.stringify(svc.events)).not.toContain('acc_leo');

  expect((await leo.send('account-unlink')).body).toEqual({ linked: false });
  expect((await leo.send('account-status')).body).toEqual({ linked: false });
});

test('only the device that started a sign-in can finish it, once', async () => {
  const svc = service();
  const sender = await device(svc), victim = await device(svc);
  // A sign-in link the sender passes on: the victim's page can't link the victim's account to the sender.
  const { state, code } = await authorize(svc, sender, idClaims('acc_victim'));
  expect(await victim.send('account-complete', { state, code })).toMatchObject({ status: 403, body: { code: 'account-login-other-device' } });
  expect(await sender.send('account-complete', { state, code })).toMatchObject({ status: 410, body: { code: 'account-login-expired' } });
  expect(accountOf(svc, sender.id)).toBeUndefined();
  expect(accountOf(svc, victim.id)).toBeUndefined();
});

test('a sign-in expires after ten minutes', async () => {
  const svc = service();
  const leo = await device(svc);
  const { state, code } = await authorize(svc, leo, idClaims('acc_leo'));
  svc.clock.at += LOGIN_TTL_MS + 1;
  expect(await leo.send('account-complete', { state, code })).toMatchObject({ status: 410, body: { code: 'account-login-expired' } });
});

test('an id_token for another sign-in, another app or another key links nothing', async () => {
  const svc = service();
  const leo = await device(svc);
  for (const claims of [
    (nonce: string) => ({ ...idClaims('acc_leo')(nonce), nonce: 'other' }),
    (nonce: string) => ({ ...idClaims('acc_leo')(nonce), aud: 'rp-bentokit' }),
    (nonce: string) => ({ ...idClaims('acc_leo')(nonce), iss: 'https://accounts.example.test' }),
    (nonce: string) => ({ ...idClaims('acc_leo')(nonce), exp: Math.floor(Date.now() / 1000) - 60 }),
  ]) {
    const { state, code } = await authorize(svc, leo, claims);
    expect(await leo.send('account-complete', { state, code })).toMatchObject({ status: 502, body: { code: 'account-invalid-token' } });
  }
  const unknownKey = await authorize(svc, leo, idClaims('acc_leo'), { alg: 'RS256', kid: 'nope' });
  expect(await leo.send('account-complete', unknownKey)).toMatchObject({ status: 502, body: { code: 'account-invalid-token' } });
  expect(accountOf(svc, leo.id)).toBeUndefined();
});

test('signing in on a new device brings back room creation, and never moves a device admitted as someone else', async () => {
  const svc = service();
  const laptop = await device(svc);
  admitBetaDevice(svc.db, laptop.id, laptop.id);
  await signIn(svc, laptop, 'acc_leo');
  expect(accountOf(svc, laptop.id)).toBe('acc_leo');

  // The laptop's data is gone: a fresh browser has no admission until it signs in.
  const fresh = await device(svc);
  expect(betaPerson(svc.db, fresh.id)).toBeUndefined();
  expect((await signIn(svc, fresh, 'acc_leo')).body).toMatchObject({ linked: true, recovered: true });
  expect(betaPerson(svc.db, fresh.id)).toBe(laptop.id);
  expect((await fresh.send('account-status')).body).toEqual({ linked: true });

  // Someone admitted under their own invite can't take Leo's person by signing in with Leo's account.
  const other = await device(svc);
  admitBetaDevice(svc.db, other.id, other.id);
  expect(await signIn(svc, other, 'acc_leo')).toMatchObject({ status: 409, body: { code: 'account-linked-elsewhere' } });
  expect(betaPerson(svc.db, other.id)).toBe(other.id);

  // And a person already signed in with one account can't take a second.
  expect(await signIn(svc, fresh, 'acc_someone_else')).toMatchObject({ status: 409, body: { code: 'account-other-linked' } });
});

test('a person the operator revoked gets nothing back by signing in', async () => {
  const svc = service();
  const laptop = await device(svc);
  admitBetaDevice(svc.db, laptop.id, laptop.id);
  await signIn(svc, laptop, 'acc_leo');
  revokeBetaPerson(svc.db, laptop.id);
  const fresh = await device(svc);
  expect((await signIn(svc, fresh, 'acc_leo')).body).toMatchObject({ linked: true, recovered: false });
  expect(betaPerson(svc.db, fresh.id)).toBeUndefined();
});

test('an account first linked to a device without room creation moves to the next device that signs in', async () => {
  const svc = service();
  const first = await device(svc), second = await device(svc);
  await signIn(svc, first, 'acc_leo');
  expect((await signIn(svc, second, 'acc_leo')).body).toMatchObject({ linked: true, recovered: false });
  expect(accountOf(svc, first.id)).toBeUndefined();
  expect(accountOf(svc, second.id)).toBe('acc_leo');
});

test('the callback returns the code to the page in the fragment, and an error as one', async () => {
  const svc = service();
  const state = 'a'.repeat(43);
  expect((await svc.call(`/api/account/callback?code=abc&state=${state}`)).headers.get('location')).toBe(`/rooms#account-state=${state}&account-code=abc`);
  expect((await svc.call('/api/account/callback?error=access_denied&state=x')).headers.get('location')).toBe('/rooms#account-error=access_denied');
  expect((await svc.call('/api/account/callback?error=%3Cscript%3E')).headers.get('location')).toBe('/rooms#account-error=server_error');
  expect((await svc.call('/api/account/callback?code=abc&state=short')).headers.get('location')).toBe('/rooms#account-error=invalid_request');
  expect((await svc.call('/api/account/logged-out')).headers.get('location')).toBe('/rooms');
});

test('account commands come from this origin, signed, for the account endpoint only', async () => {
  const svc = service();
  const leo = await device(svc);
  expect(await leo.send('account-status', {}, { origin: 'https://evil.example' })).toMatchObject({ status: 403 });
  const post = async (body: unknown) => (await svc.call('/api/account', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body) })).status;
  expect(await post(await leo.signed('account-status', {}, { roomId: crypto.randomUUID() }))).toBe(400);
  expect(await post(await leo.signed('account-status', {}, { at: svc.now() - 120_000 }))).toBe(400);
  expect(await post({ ...(await leo.signed('account-status')), signature: base64(new Uint8Array(64).buffer) })).toBe(401);
  // A room command can't use the account endpoint's id, nor the reverse.
  const room = await client(svc.lobby, svc.now);
  await expect(svc.lobby.execute(await room.signed('creation-status', ACCOUNT_ROOM_ID))).rejects.toThrow('This request has expired or is invalid');
});

test('health says whether sign-in is on, and without it every account path is 404', async () => {
  const on = service(), off = service({ account: false });
  expect((await (await on.call('/api/lobby/health')).json() as { accountSignIn?: boolean }).accountSignIn).toBe(true);
  expect((await (await off.call('/api/lobby/health')).json() as { accountSignIn?: boolean }).accountSignIn).toBeUndefined();
  for (const path of ['/api/account', '/api/account/callback', '/api/account/events']) expect((await off.call(path)).status).toBe(404);
});

const purged = (sub: string, claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}) => jwt(
  { alg: 'RS256', kid: 'k1', typ: 'secevent+jwt', ...header },
  { iss: issuer, aud: 'meshrooms', iat: Math.floor(Date.now() / 1000), jti: crypto.randomUUID(), sub_id: { format: 'iss_sub', iss: issuer, sub }, events: { [ACCOUNT_PURGED]: {} }, ...claims },
);
const pushEvent = async (svc: Service, token: string, type = 'application/secevent+jwt') => {
  const response = await svc.call('/api/account/events', { method: 'POST', headers: { 'content-type': type }, body: token });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
};

test('a deleted account is forgotten, once or twice', async () => {
  const svc = service();
  const leo = await device(svc), mia = await device(svc);
  await signIn(svc, leo, 'acc_leo');
  await signIn(svc, mia, 'acc_mia');
  expect(await pushEvent(svc, await purged('acc_leo'))).toEqual({ status: 202, body: {} });
  expect(accountOf(svc, leo.id)).toBeUndefined();
  expect(accountOf(svc, mia.id)).toBe('acc_mia');
  expect((await pushEvent(svc, await purged('acc_leo'))).status).toBe(202);
  expect((await pushEvent(svc, await purged('acc_never_here'))).status).toBe(202);
  // Another event type is accepted and changes nothing.
  expect((await pushEvent(svc, await purged('acc_mia', { events: { 'https://example.test/other': {} } }))).status).toBe(202);
  expect(accountOf(svc, mia.id)).toBe('acc_mia');
});

test('events that are not this service\'s are refused without retries', async () => {
  const svc = service();
  const leo = await device(svc);
  await signIn(svc, leo, 'acc_leo');
  const refusal = async (token: string, type?: string) => { const { status, body } = await pushEvent(svc, token, type); return [status, body.err]; };
  expect(await refusal(await purged('acc_leo', { aud: 'rp-bentokit' }))).toEqual([400, 'invalid_audience']);
  expect(await refusal(await purged('acc_leo', { iss: 'https://evil.example.test' }))).toEqual([400, 'invalid_issuer']);
  expect(await refusal(await purged('acc_leo', {}, { typ: undefined }))).toEqual([400, 'invalid_request']);
  expect(await refusal(forge(await purged('acc_leo')))).toEqual([400, 'authentication_failed']);
  expect(await refusal(await purged('acc_leo', { sub_id: { format: 'email', email: 'leo@example.test' } }))).toEqual([400, 'invalid_request']);
  expect(await refusal(await purged('acc_leo'), 'application/json')).toEqual([400, 'invalid_request']);
  expect(await refusal('not.a.jwt.at.all')).toEqual([400, 'invalid_request']);
  expect((await svc.call('/api/account/events')).status).toBe(405);
  expect(accountOf(svc, leo.id)).toBe('acc_leo');
});

test('forged events never turn into requests for keys', async () => {
  const svc = service();
  expect((await pushEvent(svc, await purged('acc_none'))).status).toBe(202); // the keys are cached from here on
  const before = keyFetches;
  const forged = forge(await purged('acc_leo'));
  for (let i = 0; i < 5; i++) await pushEvent(svc, forged);
  expect(keyFetches).toBe(before);
  // An unknown kid may be a rotation: one refetch, then none for a minute.
  const unknown = forge(await purged('acc_leo', {}, { kid: 'rotated' }));
  for (let i = 0; i < 5; i++) expect((await pushEvent(svc, unknown)).status).toBe(400);
  expect(keyFetches - before).toBe(1);
});

test('the issuer is an origin, HTTPS except on loopback', () => {
  expect(accountConfig({})).toBeUndefined();
  expect(accountConfig({ MESHROOMS_ACCOUNT_ISSUER: 'https://accounts.example.com' })).toEqual({ issuer: 'https://accounts.example.com', clientId: 'meshrooms' });
  expect(accountConfig({ MESHROOMS_ACCOUNT_ISSUER: 'http://127.0.0.1:9700', MESHROOMS_ACCOUNT_CLIENT_ID: 'meshrooms-dev' })).toEqual({ issuer: 'http://127.0.0.1:9700', clientId: 'meshrooms-dev' });
  for (const bad of ['http://accounts.example.com', 'https://accounts.example.com/', 'https://accounts.example.com/oidc', 'accounts.example.com']) {
    expect(() => accountConfig({ MESHROOMS_ACCOUNT_ISSUER: bad })).toThrow(/MESHROOMS_ACCOUNT_ISSUER/);
  }
  expect(() => accountConfig({ MESHROOMS_ACCOUNT_ISSUER: 'https://accounts.example.com', MESHROOMS_ACCOUNT_CLIENT_ID: 'a b' })).toThrow(/MESHROOMS_ACCOUNT_CLIENT_ID/);
});

test('only signing keys verify: the same key listed for encryption or another algorithm does not', async () => {
  const svc = service();
  const leo = await device(svc);
  for (const kid of ['k-enc', 'k-es']) {
    const answer = await authorize(svc, leo, idClaims('acc_leo'), { alg: 'RS256', kid });
    expect(await leo.send('account-complete', answer)).toMatchObject({ status: 502, body: { code: 'account-invalid-token' } });
    expect((await pushEvent(svc, await purged('acc_leo', {}, { kid }))).body.err).toBe('authentication_failed');
  }
  expect(accountOf(svc, leo.id)).toBeUndefined();
});

test('an event is acted on once: a replay changes nothing', async () => {
  const svc = service();
  const leo = await device(svc);
  await signIn(svc, leo, 'acc_leo');
  const token = await purged('acc_leo');
  expect((await pushEvent(svc, token)).status).toBe(202);
  expect(accountOf(svc, leo.id)).toBeUndefined();
  // The same account signs in again (in a test; a deleted account never comes back): the old event can't undo that.
  await signIn(svc, leo, 'acc_leo');
  expect((await pushEvent(svc, token)).status).toBe(202);
  expect(accountOf(svc, leo.id)).toBe('acc_leo');
  expect(svc.events.filter(e => e.event === 'account-event').map(e => e.type)).toEqual(['account-purged', 'repeat']);
});

test('an event dated in the future, or not dated, is refused; a late one is honoured', async () => {
  const svc = service();
  const leo = await device(svc);
  await signIn(svc, leo, 'acc_leo');
  const now = Math.floor(svc.now() / 1000);
  expect(await pushEvent(svc, await purged('acc_leo', { iat: now + 600 }))).toMatchObject({ status: 400, body: { err: 'invalid_request' } });
  expect(await pushEvent(svc, await purged('acc_leo', { iat: undefined }))).toMatchObject({ status: 400, body: { err: 'invalid_request' } });
  expect(accountOf(svc, leo.id)).toBe('acc_leo');
  // The identity service retried for three days while this service was down: the deletion still applies.
  expect((await pushEvent(svc, await purged('acc_leo', { iat: now - 3 * 86_400 }))).status).toBe(202);
  expect(accountOf(svc, leo.id)).toBeUndefined();
});

test('sign-ins past a network limit or the service limit replace the oldest, and nobody is refused', async () => {
  const svc = service({ loginsPerAddress: 3, maxLogins: 5 });
  const open = (address?: string) => (svc.db.query(address ? 'SELECT COUNT(*) AS n FROM account_logins WHERE address=?' : 'SELECT COUNT(*) AS n FROM account_logins').get(...(address ? [address] : [])) as { n: number }).n;
  const start = async (address: string) => {
    const who = await device(svc, address);
    const answer = await who.send('account-login');
    expect(answer.status).toBe(200);
    return { who, state: new URL(answer.body.url as string).searchParams.get('state')! };
  };
  const first = await start('127.0.0.1');
  for (let i = 0; i < 3; i++) await start('127.0.0.1');
  expect(open('127.0.0.1')).toBe(3);
  // The first sign-in from this network was replaced by its fourth.
  expect(await first.who.send('account-complete', { state: first.state, code: 'x' })).toMatchObject({ status: 410, body: { code: 'account-login-expired' } });
  for (let i = 0; i < 3; i++) await start('203.0.113.7');
  expect(open()).toBe(5);
  expect(open('203.0.113.7')).toBe(3);
});

test('a database from the first release gains the address column, and its open sign-ins stay', () => {
  const dir = testDirectory('browser-account-upgrade');
  cleanups.push(dir.cleanup);
  const path = join(dir.path, 'admission.sqlite');
  const old = new Database(path);
  old.exec('CREATE TABLE account_logins (state TEXT PRIMARY KEY, device TEXT NOT NULL, origin TEXT NOT NULL, nonce TEXT NOT NULL, verifier TEXT NOT NULL, created_at INTEGER NOT NULL)');
  old.query('INSERT INTO account_logins VALUES (?,?,?,?,?,?)').run('s', 'd', origin, 'n', 'v', Date.now());
  old.close();
  const account = new AccountService(path, { issuer, clientId: 'meshrooms' });
  account.close();
  const db = new Database(path);
  cleanups.push(() => db.close());
  expect(db.query('SELECT state, address FROM account_logins').all()).toEqual([{ state: 's', address: '' }]);
});
