import { afterAll, afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ACCOUNT_ROOM_ID, base64, browserProtocol, deviceId, encode, type AccountAction, type Command, type RoomStatus } from '../../src/browser/protocol';
import {
  VAULT_MIN_PBKDF2_ITERATIONS,
  generateAccountDelegationKey,
  generateVaultMasterKey,
  sealVault,
  unsealVault,
  unwrapVmkWithPassphrase,
  withAdkSigner,
  wrapVmkWithPassphrase,
  zeroizeAdkPrivateJwk,
  zeroizeBytes,
  type EncryptedVaultBlob,
  type PassphraseVaultSlot,
} from '../../src/browser/account-vault';
import {
  DEVICE_CAPABILITY_LEVEL,
  hashRosterBody,
  signEncBinding,
  signRoster,
  type RosterBody,
  type RosterEntry,
  type SignedRoster,
} from '../../src/browser/relay-crypto';
import { acceptDelegations } from '../../src/browser/roster-check';
import { signAdkDelegatedEntry, signDeviceCapability, signMemberAdk, verifyRoster } from '../../src/browser/roster-crypto';
import { nextHostRoster } from '../../src/browser/roster-publish';
import { TrustedDevices } from '../../src/browser/roster-trust';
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
    client_id: 'meshrooms', redirect_uri: `${origin}/api/account/callback`, response_type: 'code', scope: 'openid email profile', prompt: 'login', code_challenge_method: 'S256',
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

test('account vault CRUD enforces auth, optimistic concurrency, 64 KB cap, and purge cleanup', async () => {
  const svc = service();
  const alice = await device(svc);

  // Unlinked device is refused
  expect(await alice.send('account-vault-get')).toMatchObject({ status: 403, body: { code: 'account-not-linked' } });
  expect(await alice.send('account-vault-put', { expectedVersion: 0, ciphertext: 'x', iv: '123456789012', adkPublicKey: 'A'.repeat(88), slots: [] }))
    .toMatchObject({ status: 403, body: { code: 'account-not-linked' } });

  await signIn(svc, alice, 'acc_vault_alice');
  expect(await alice.send('account-status')).toMatchObject({ status: 200, body: { linked: true } });
  expect(await alice.send('account-vault-get')).toMatchObject({ status: 200, body: { vault: null } });

  const { adkPublicKey, adkPrivateJwk } = await generateAccountDelegationKey();
  const vmk = generateVaultMasterKey();
  const slot = await wrapVmkWithPassphrase(vmk, 'strong-recovery-passphrase', { iterations: VAULT_MIN_PBKDF2_ITERATIONS });
  const blob1 = await sealVault({ v: 1, adkPublicKey, adkPrivateJwk, rooms: [{ id: '11111111-1111-4111-8111-111111111111', title: 'Alpha' }] }, vmk, [slot], 1);

  // Version mismatch on initial create (expectedVersion 1 instead of 0)
  expect(await alice.send('account-vault-put', {
    expectedVersion: 1, ciphertext: blob1.ciphertext, iv: blob1.iv, adkPublicKey: blob1.adkPublicKey, slots: blob1.slots,
  })).toMatchObject({ status: 409, body: { code: 'vault-version-conflict' } });

  // Create vault v1
  const put1 = await alice.send('account-vault-put', {
    expectedVersion: 0, ciphertext: blob1.ciphertext, iv: blob1.iv, adkPublicKey: blob1.adkPublicKey, slots: blob1.slots,
  });
  expect(put1.status).toBe(200);
  expect(put1.body.version).toBe(1);
  expect(await alice.send('account-status')).toMatchObject({ status: 200, body: { linked: true, hasVault: true, vaultVersion: 1 } });

  // Fetch and decrypt vault
  const got1 = await alice.send('account-vault-get');
  expect(got1.status).toBe(200);
  const fetched = got1.body.vault as EncryptedVaultBlob;
  expect(fetched.version).toBe(1);
  const vmk2 = await unwrapVmkWithPassphrase(fetched.slots[0] as typeof slot, 'strong-recovery-passphrase');
  const opened = await unsealVault(fetched, vmk2);
  expect(opened.rooms).toEqual([{ id: '11111111-1111-4111-8111-111111111111', title: 'Alpha' }]);

  // Stale expectedVersion 0 conflicts with current v1
  expect(await alice.send('account-vault-put', {
    expectedVersion: 0, ciphertext: blob1.ciphertext, iv: blob1.iv, adkPublicKey: blob1.adkPublicKey, slots: blob1.slots,
  })).toMatchObject({ status: 409, body: { code: 'vault-version-conflict' } });

  // Oversized ciphertext (> 64 KB) is refused with 413
  expect(await alice.send('account-vault-put', {
    expectedVersion: 1, ciphertext: 'A'.repeat(70_000), iv: blob1.iv, adkPublicKey: blob1.adkPublicKey, slots: blob1.slots,
  })).toMatchObject({ status: 413, body: { code: 'vault-too-large' } });

  // Valid update to v2
  const blob2 = await sealVault({ v: 1, adkPublicKey, adkPrivateJwk, rooms: [{ id: '11111111-1111-4111-8111-111111111111', title: 'Alpha' }, { id: '22222222-2222-4222-8222-222222222222', title: 'Beta' }] }, vmk, [slot], 2);
  expect(await alice.send('account-vault-put', {
    expectedVersion: 1, ciphertext: blob2.ciphertext, iv: blob2.iv, adkPublicKey: blob2.adkPublicKey, slots: blob2.slots,
  })).toMatchObject({ status: 200, body: { version: 2 } });

  // Account purge deletes the vault too
  expect((await pushEvent(svc, await purged('acc_vault_alice'))).status).toBe(202);
  await signIn(svc, alice, 'acc_vault_alice');
  expect(await alice.send('account-vault-get')).toMatchObject({ status: 200, body: { vault: null } });
});

test('account-rooms-admit admits a second device signed into the same BentoKit Account', async () => {
  const dir = testDirectory('browser-account-admit');
  cleanups.push(dir.cleanup);
  const path = join(dir.path, 'admission.sqlite');
  const dist = join(dir.path, 'dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, 'index.html'), '<!doctype html>');
  const now = () => Date.now();
  const lobby = new BrowserLobby(path, { origin, relayEnabled: true, now });
  cleanups.push(() => lobby.close());
  const account = new AccountService(path, { issuer, clientId: 'meshrooms' }, {
    now,
    admitRooms: (dev, memberships) => lobby.admitAccountRooms(dev, memberships),
  });
  cleanups.push(() => account.close());
  const db = new Database(path);
  cleanups.push(() => db.close());
  const handle = browserHandler(lobby, origin, dist, { account, log: () => {}, now });
  const call = (p: string, init: RequestInit = {}, address = '127.0.0.1') => handle(new Request(`${origin}${p}`, init), address);
  const svc: Service = { lobby, account, db, clock: { at: Date.now() }, now, events: [], handle, call };

  const laptop = await device(svc);
  const phone = await device(svc);

  // Laptop creates a room and links its BentoKit Account
  const roomId = crypto.randomUUID();
  const createCmd = await laptop.signed('account-status', { title: 'Synced Room', name: 'Alice', label: 'Laptop' }, {
    action: 'create',
    roomId,
  });
  await lobby.execute(createCmd);
  expect(lobby.isAdmittedDevice(roomId, laptop.id)).toBe(true);
  expect(lobby.isAdmittedDevice(roomId, phone.id)).toBe(false);

  await signIn(svc, laptop, 'acc_sync_user');
  // Phone signs in with the same BentoKit Account and requests room admission
  await signIn(svc, phone, 'acc_sync_user');
  const admitted = await phone.send('account-rooms-admit', { label: 'iPhone' });
  expect(admitted.status).toBe(200);
  const list = admitted.body.admitted as { roomId: string; memberId: string; title: string }[];
  expect(list.length).toBe(1);
  expect(list[0]).toMatchObject({ roomId, title: 'Synced Room' });
  expect(lobby.isAdmittedDevice(roomId, phone.id)).toBe(true);
});

test('full server round-trip: laptop registers ADK in roster, phone admits via account and self-certifies via ADK', async () => {
  const dir = testDirectory('browser-account-adk-e2e');
  cleanups.push(dir.cleanup);
  const path = join(dir.path, 'admission.sqlite');
  const dist = join(dir.path, 'dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, 'index.html'), '<!doctype html>');
  const now = () => Date.now();
  const lobby = new BrowserLobby(path, { origin, relayEnabled: true, now });
  cleanups.push(() => lobby.close());
  const account = new AccountService(path, { issuer, clientId: 'meshrooms' }, {
    now,
    admitRooms: (dev, memberships) => lobby.admitAccountRooms(dev, memberships),
  });
  cleanups.push(() => account.close());
  const db = new Database(path);
  cleanups.push(() => db.close());
  const handle = browserHandler(lobby, origin, dist, { account, log: () => {}, now });
  const call = (p: string, init: RequestInit = {}, address = '127.0.0.1') => handle(new Request(`${origin}${p}`, init), address);
  const svc: Service = { lobby, account, db, clock: { at: Date.now() }, now, events: [], handle, call };

  const makeFullDevice = async () => {
    const signKeys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const encKeys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
    const publicKey = base64(await crypto.subtle.exportKey('raw', signKeys.publicKey));
    const encPublicKey = base64(await crypto.subtle.exportKey('raw', encKeys.publicKey));
    const id = await deviceId(publicKey);
    const signFn = async (value: unknown) => base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signKeys.privateKey, encode(value)));
    const signed = async (action: AccountAction, payload: Record<string, unknown> = {}, overrides: Partial<Command> = {}) => {
      const command: Command = { protocol: browserProtocol, origin, action, roomId: ACCOUNT_ROOM_ID, payload, id: crypto.randomUUID(), at: svc.now(), ...overrides };
      return { command, publicKey, signature: await signFn(command) };
    };
    const send = async (action: AccountAction, payload: Record<string, unknown> = {}, headers: Record<string, string> = {}) => {
      const response = await svc.call('/api/account', { method: 'POST', headers: { origin, 'content-type': 'application/json', ...headers }, body: JSON.stringify(await signed(action, payload)) }, '127.0.0.1');
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    };
    const encForRoom = async (rId: string) => {
      const encSig = await signEncBinding(signFn, { room: rId, deviceId: id, enc: encPublicKey, encVersion: 1 });
      const cap = await signDeviceCapability(signFn, { room: rId, deviceId: id, enc: encPublicKey, encVersion: 1, level: DEVICE_CAPABILITY_LEVEL, at: svc.now() });
      return { enc: encPublicKey, encVersion: 1, encSig, cap };
    };
    return { id, publicKey, signFn, signed, send, encForRoom };
  };

  const laptop = await makeFullDevice();
  const phone = await makeFullDevice();
  const roomId = crypto.randomUUID();
  const laptopEnc = await laptop.encForRoom(roomId);

  // 1. Laptop creates room and signs in with BentoKit Account
  await lobby.execute(await laptop.signed('account-status', { title: 'Vault Room', name: 'Alice', label: 'Laptop', ...laptopEnc }, { action: 'create', roomId }));
  const status1 = await lobby.execute(await laptop.signed('account-status', { session: crypto.randomUUID() }, { action: 'status', roomId })) as { memberId: string };
  const memberId = status1.memberId;

  // 2. Laptop generates ADK, registers it via `profile`, and publishes signed roster containing `memberAdks`
  const { adkPublicKey, adkPrivateJwk } = await generateAccountDelegationKey();
  const memberAdk = await signMemberAdk(laptop.signFn, roomId, memberId, adkPublicKey, laptop.id);
  await lobby.execute(await laptop.signed('account-status', { adk: adkPublicKey, adkSig: memberAdk.sig }, { action: 'profile', roomId }));

  const body: RosterBody = {
    v: 1,
    room: roomId,
    version: 1,
    prev: '',
    at: svc.now(),
    host: laptop.id,
    devices: [{
      id: laptop.id,
      sign: laptop.publicKey,
      enc: laptopEnc.enc,
      encVersion: 1,
      encSig: laptopEnc.encSig,
      memberId,
      role: 'human',
      cap: laptopEnc.cap,
    }],
    removed: [],
    memberAdks: [memberAdk],
  };
  const roster = await signRoster(body, laptop.signFn);
  await lobby.execute(await laptop.signed('account-status', { roster }, { action: 'roster-publish', roomId }));

  await signIn(svc, laptop, 'acc_adk_e2e');

  // 3. Phone signs in with same BentoKit Account, gets admitted to room, and self-certifies using ADK from vault
  await signIn(svc, phone, 'acc_adk_e2e');
  const phoneEnc = await phone.encForRoom(roomId);
  const admitRes = await phone.send('account-rooms-admit', { label: 'Phone', ...phoneEnc });
  expect(admitRes.status).toBe(200);
  const admittedRooms = admitRes.body.admitted as { roomId: string; memberId: string; roster: SignedRoster }[];
  expect(admittedRooms.length).toBe(1);
  const serverRoster = admittedRooms[0]!.roster;
  const rosterHash = await hashRosterBody(serverRoster.body);

  const phoneEntryBase: Omit<RosterEntry, 'cert'> = {
    id: phone.id,
    sign: phone.publicKey,
    enc: phoneEnc.enc,
    encVersion: 1,
    encSig: phoneEnc.encSig,
    memberId,
    role: 'human',
  };
  const cert = await withAdkSigner(adkPrivateJwk, adkSign =>
    signAdkDelegatedEntry(adkSign, roomId, phoneEntryBase, adkPublicKey, { version: serverRoster.body.version, hash: rosterHash }),
  );
  const delegatedEntry: RosterEntry = { ...phoneEntryBase, cert };
  await lobby.execute(await phone.signed('account-status', { entry: delegatedEntry }, { action: 'roster-delegate', roomId }));

  // 4. Status returns the ADK delegation, and peers accept it against the verified roster
  const statusAfter = await lobby.execute(await laptop.signed('account-status', { session: crypto.randomUUID() }, { action: 'status', roomId })) as {
    roster: SignedRoster; delegations?: RosterEntry[]; devices: { id: string; publicKey: string; memberId: string; cap?: unknown }[]; members: { id: string; role?: 'human' | 'agent' }[];
  };
  expect(statusAfter.delegations?.length).toBe(1);
  const accepted = await acceptDelegations({
    roomId,
    roster: statusAfter.roster,
    candidates: statusAfter.delegations,
    devices: statusAfter.devices,
    members: statusAfter.members,
  });
  expect(accepted.rejected).toEqual([]);
  expect(accepted.entries.map(e => e.id)).toEqual([phone.id]);

  // 5. Laptop creates a second room AFTER vault setup; phone calling account-rooms-admit without roomIds
  // discovers and is admitted to BOTH rooms (including the room created after initial vault sealing).
  const room2Id = crypto.randomUUID();
  const laptopEnc2 = await laptop.encForRoom(room2Id);
  await lobby.execute(await laptop.signed('account-status', { title: 'Post-Vault Room', name: 'Alice', label: 'Laptop', ...laptopEnc2 }, { action: 'create', roomId: room2Id }));
  const admitAllRes = await phone.send('account-rooms-admit', { label: 'Phone' });
  expect(admitAllRes.status).toBe(200);
  const allAdmittedIds = (admitAllRes.body.admitted as { roomId: string }[]).map(r => r.roomId).sort();
  expect(allAdmittedIds).toEqual([roomId, room2Id].sort());
});

test('two-device E2E: Device A creates Room 1 -> enables Account Sync -> creates Room 2 (auto-ADK) -> goes offline -> Device B unlocks vault and self-certifies in BOTH rooms', async () => {
  const dir = testDirectory('browser-account-two-device-e2e');
  cleanups.push(dir.cleanup);
  const path = join(dir.path, 'admission.sqlite');
  const dist = join(dir.path, 'dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, 'index.html'), '<!doctype html>');
  let clockAt = Date.now();
  const now = () => clockAt;
  const lobby = new BrowserLobby(path, { origin, relayEnabled: true, now });
  cleanups.push(() => lobby.close());
  const account = new AccountService(path, { issuer, clientId: 'meshrooms' }, {
    now,
    admitRooms: (dev, memberships) => lobby.admitAccountRooms(dev, memberships),
  });
  cleanups.push(() => account.close());
  const db = new Database(path);
  cleanups.push(() => db.close());
  const handle = browserHandler(lobby, origin, dist, { account, log: () => {}, now });
  const call = (p: string, init: RequestInit = {}, address = '127.0.0.1') => handle(new Request(`${origin}${p}`, init), address);
  const svc: Service = { lobby, account, db, clock: { at: clockAt }, now, events: [], handle, call };

  const makeDevice = async () => {
    const signKeys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const encKeys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
    const publicKey = base64(await crypto.subtle.exportKey('raw', signKeys.publicKey));
    const encPublicKey = base64(await crypto.subtle.exportKey('raw', encKeys.publicKey));
    const id = await deviceId(publicKey);
    const signFn = async (value: unknown) =>
      base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signKeys.privateKey, encode(value)));
    const signed = async (action: AccountAction, payload: Record<string, unknown> = {}, overrides: Partial<Command> = {}) => {
      const command: Command = { protocol: browserProtocol, origin, action, roomId: ACCOUNT_ROOM_ID, payload, id: crypto.randomUUID(), at: now(), ...overrides };
      return { command, publicKey, signature: await signFn(command) };
    };
    const roomCmd = (action: Command['action'], payload: Record<string, unknown>, roomId: string) =>
      signed('account-status', payload, { action, roomId });
    const sendAccount = async (action: AccountAction, payload: Record<string, unknown> = {}, headers: Record<string, string> = {}) => {
      const response = await svc.call('/api/account', {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json', ...headers },
        body: JSON.stringify(await signed(action, payload)),
      }, '127.0.0.1');
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    };
    const encForRoom = async (roomId: string) => {
      const encSig = await signEncBinding(signFn, { room: roomId, deviceId: id, enc: encPublicKey, encVersion: 1 });
      const cap = await signDeviceCapability(signFn, {
        room: roomId,
        deviceId: id,
        enc: encPublicKey,
        encVersion: 1,
        level: DEVICE_CAPABILITY_LEVEL,
        at: now(),
      });
      return { enc: encPublicKey, encVersion: 1, encSig, cap };
    };
    const publishHostRoster = async (roomId: string, current?: SignedRoster) => {
      const status = await lobby.execute(await roomCmd('status', { session: crypto.randomUUID() }, roomId)) as RoomStatus;
      const ownCap = (await encForRoom(roomId)).cap;
      const next = await nextHostRoster({
        roomId,
        deviceId: id,
        now: now(),
        status,
        current,
        refreshMs: 60_000,
        lastCheck: undefined,
        trust: () => new TrustedDevices(current),
        vouches: () => [],
        vouchHolds: () => true,
        savePinnedVouches: async () => {},
        encBindingCache: new Map(),
        stats: { encVerify: 0, canonicalCompare: 0 },
        ownCapability: async () => ownCap,
        signFn,
      });
      expect(next.roster).toBeDefined();
      await lobby.execute(await roomCmd('roster-publish', { roster: next.roster! }, roomId));
      return next.roster!;
    };
    return {
      id,
      publicKey,
      signFn,
      signed,
      roomCmd,
      send: sendAccount,
      encForRoom,
      publishHostRoster,
    };
  };

  const deviceA = await makeDevice();
  const deviceB = await makeDevice();

  // 1. Device A creates Room 1 (before Account Sync) and publishes Room 1 roster v1 (without ADK).
  const room1Id = crypto.randomUUID();
  const encA1 = await deviceA.encForRoom(room1Id);
  await lobby.execute(await deviceA.roomCmd('create', { title: 'Room One', name: 'Alice', label: 'Laptop A', ...encA1 }, room1Id));
  const room1RosterV1 = await deviceA.publishHostRoster(room1Id);
  expect(room1RosterV1.body.version).toBe(1);
  expect(room1RosterV1.body.memberAdks).toBeUndefined();

  // 2. Device A signs in with BentoKit and enables Account Sync (passphrase-wrapped encrypted vault).
  await signIn(svc, deviceA, 'acc_two_device_alice');
  const passphrase = 'correct-horse-battery-staple';
  const { adkPublicKey, adkPrivateJwk } = await generateAccountDelegationKey();
  const vmk = generateVaultMasterKey();
  const passSlot = await wrapVmkWithPassphrase(vmk, passphrase, { iterations: VAULT_MIN_PBKDF2_ITERATIONS });
  const sealedBlob = await sealVault(
    {
      v: 1,
      adkPublicKey,
      adkPrivateJwk,
      rooms: [{ id: room1Id, title: 'Room One' }],
    },
    vmk,
    [passSlot],
    1,
  );
  zeroizeAdkPrivateJwk(adkPrivateJwk);
  zeroizeBytes(vmk);

  const putRes = await deviceA.send('account-vault-put', {
    expectedVersion: 0,
    ciphertext: sealedBlob.ciphertext,
    iv: sealedBlob.iv,
    slots: sealedBlob.slots,
    adkPublicKey: sealedBlob.adkPublicKey,
  });
  expect(putRes.status).toBe(200);
  expect(putRes.body.version).toBe(1);

  // Device A caches the non-secret adkPublicKey locally and registers it in Room 1 -> publishes Room 1 roster v2.
  const cachedAdkOnDeviceA = sealedBlob.adkPublicKey;
  const st1 = await lobby.execute(await deviceA.roomCmd('status', { session: crypto.randomUUID() }, room1Id)) as RoomStatus;
  const adk1 = await signMemberAdk(deviceA.signFn, room1Id, st1.memberId!, cachedAdkOnDeviceA, deviceA.id);
  await lobby.execute(await deviceA.roomCmd('profile', { adk: cachedAdkOnDeviceA, adkSig: adk1.sig }, room1Id));
  clockAt += 1000;
  const room1RosterV2 = await deviceA.publishHostRoster(room1Id, room1RosterV1);
  expect(room1RosterV2.body.version).toBe(2);
  expect(room1RosterV2.body.memberAdks).toEqual([adk1]);

  // 3. Device A creates Room 2 AFTER enabling Account Sync: auto-registers ADK via cachedAdkOnDeviceA and publishes Room 2 roster v1.
  const room2Id = crypto.randomUUID();
  const encA2 = await deviceA.encForRoom(room2Id);
  await lobby.execute(await deviceA.roomCmd('create', { title: 'Room Two', name: 'Alice', label: 'Laptop A', ...encA2 }, room2Id));
  const st2 = await lobby.execute(await deviceA.roomCmd('status', { session: crypto.randomUUID() }, room2Id)) as RoomStatus;
  const adk2 = await signMemberAdk(deviceA.signFn, room2Id, st2.memberId!, cachedAdkOnDeviceA, deviceA.id);
  await lobby.execute(await deviceA.roomCmd('profile', { adk: cachedAdkOnDeviceA, adkSig: adk2.sig }, room2Id));
  clockAt += 1000;
  const room2RosterV1 = await deviceA.publishHostRoster(room2Id);
  expect(room2RosterV1.body.version).toBe(1);
  expect(room2RosterV1.body.memberAdks).toEqual([adk2]);

  // 4. Device A goes completely offline (no further calls from deviceA below this line).
  clockAt += 5000;

  // 5. Device B signs in with BentoKit on a fresh browser/phone, fetches vault, and unlocks with recovery passphrase.
  await signIn(svc, deviceB, 'acc_two_device_alice');
  const getRes = await deviceB.send('account-vault-get');
  expect(getRes.status).toBe(200);
  const fetchedVault = getRes.body.vault as EncryptedVaultBlob;
  expect(fetchedVault.adkPublicKey).toBe(adkPublicKey);

  const fetchedPassSlot = fetchedVault.slots.find((s): s is PassphraseVaultSlot => s.kind === 'passphrase')!;
  await expect(unwrapVmkWithPassphrase(fetchedPassSlot, 'wrong-passphrase')).rejects.toThrow();

  const unlockedVmk = await unwrapVmkWithPassphrase(fetchedPassSlot, passphrase);
  const payload = await unsealVault(fetchedVault, unlockedVmk);
  zeroizeBytes(unlockedVmk);

  // 6. Device B admits to ALL account rooms (discovers BOTH Room 1 and Room 2) and self-certifies via ADK in both!
  const admitRes = await deviceB.send('account-rooms-admit', { label: 'Phone B' });
  expect(admitRes.status).toBe(200);
  const admitted = admitRes.body.admitted as { roomId: string; memberId: string; title: string; roster: SignedRoster }[];
  expect(admitted.map(r => r.roomId).sort()).toEqual([room1Id, room2Id].sort());

  try {
    for (const item of admitted) {
      expect(lobby.isAdmittedDevice(item.roomId, deviceB.id)).toBe(true);
      expect(item.roster).toBeTruthy();
      expect(await verifyRoster(item.roster, { roomId: item.roomId })).toMatchObject({ ok: true });

      const encB = await deviceB.encForRoom(item.roomId);
      await lobby.execute(await deviceB.roomCmd('profile', { ...encB }, item.roomId));

      const rosterHash = await hashRosterBody(item.roster.body);
      const baseEntry: Omit<RosterEntry, 'cert'> = {
        id: deviceB.id,
        sign: deviceB.publicKey,
        enc: encB.enc,
        encVersion: encB.encVersion,
        encSig: encB.encSig,
        memberId: item.memberId,
        role: 'human',
      };
      const cert = await withAdkSigner(payload.adkPrivateJwk, adkSign =>
        signAdkDelegatedEntry(adkSign, item.roomId, baseEntry, payload.adkPublicKey, {
          version: item.roster.body.version,
          hash: rosterHash,
        }),
      );
      await lobby.execute(await deviceB.roomCmd('roster-delegate', { entry: { ...baseEntry, cert } }, item.roomId));
    }
  } finally {
    zeroizeAdkPrivateJwk(payload.adkPrivateJwk);
  }

  // 7. Verify BOTH Room 1 and Room 2 independently trust Device B via ADK delegation with Device A offline.
  for (const rId of [room1Id, room2Id]) {
    const statusB = await lobby.execute(await deviceB.roomCmd('status', { session: crypto.randomUUID() }, rId)) as RoomStatus;
    expect(statusB.roster).toBeDefined();
    expect(await verifyRoster(statusB.roster!, { roomId: rId })).toMatchObject({ ok: true });
    expect(statusB.delegations?.length).toBe(1);
    const accepted = await acceptDelegations({
      roomId: rId,
      roster: statusB.roster!,
      candidates: statusB.delegations,
      devices: statusB.devices,
      members: statusB.members,
    });
    expect(accepted.rejected).toEqual([]);
    expect(accepted.entries.map(e => e.id)).toEqual([deviceB.id]);
    const trust = new TrustedDevices(statusB.roster!, accepted.entries);
    expect(trust.has(deviceB.id)).toBe(true);
    expect(trust.isDelegated(deviceB.id)).toBe(true);
  }
});

test('desktop account callback returns styled handoff HTML with a matching CSP style nonce', async () => {
  const svc = service();
  const dev = await device(svc);
  const login = await dev.send('account-login', { desktop: true });
  expect(login.status).toBe(200);
  const state = new URL(login.body.url as string).searchParams.get('state')!;
  const res = await svc.call(`/api/account/callback?state=${encodeURIComponent(state)}&code=desktop_code_123`);
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toContain('text/html');
  const csp = res.headers.get('content-security-policy') ?? '';
  const match = /style-src 'self' 'nonce-([^']+)'/.exec(csp);
  expect(match).toBeTruthy();
  const html = await res.text();
  expect(html).not.toContain('__MESHROOMS_CSP_NONCE__');
  expect(html).toContain(`<style nonce="${match![1]}">`);
  expect(html).toContain(`meshrooms://account?state=${encodeURIComponent(state)}&amp;code=desktop_code_123`);
  expect(html).toContain('Open Meshrooms');
});
