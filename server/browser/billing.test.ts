import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { join as joinPath } from 'node:path';
import { ACCOUNT_ROOM_ID, deviceId, type PlanLimits, type RoomStatus } from '../../src/browser/protocol';
import { testDirectory } from '../test-directory';
import { ACCOUNT_PURGED, AccountService, type AccountConfig } from './account';
import { BillingService, billingCli, billingConfig, ENTITLEMENT_CHANGED, FETCH_RETRY_MS, FREE_LIMITS, INLINE_FETCH_MS, ownedRooms, roomOwner, workspacePeople } from './billing';
import { browserHandler } from './http';
import { BrowserLobby } from './lobby';
import { roomsCli } from './rooms';
import { CURRENT_SCHEMA_VERSION, listRooms, openAdmission } from './store';
import { admitPerson, client, currentProtocolHeader, testOrigin as origin, type TestClient } from './test-client';

// Two issuers with keys of their own: the identity service (sign-in, deletions) and a stand-in for billing.
const rsa = () => crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const billingKey = await rsa(), identityKey = await rsa();
const billingJwk = await crypto.subtle.exportKey('jwk', billingKey.publicKey);
const identityJwk = { ...(await crypto.subtle.exportKey('jwk', identityKey.publicKey)), kid: 'i1', alg: 'RS256', use: 'sig' };
const TOKEN = 'read-token-for-meshrooms-0123456789';
const DAY = 86_400_000, HOUR = 3_600_000;

/** The test's clock, shared by the services and the stand-in issuers. */
const clock = { at: Date.now() };
const now = () => clock.at;
const seconds = () => Math.floor(clock.at / 1000);

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
async function sign(header: Record<string, unknown>, claims: Record<string, unknown>, key: CryptoKey) {
  const input = `${b64(header)}.${b64(claims)}`;
  return `${input}.${Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(input))).toString('base64url')}`;
}
const forge = (token: string) => `${token.split('.').slice(0, 2).join('.')}.${Buffer.from('forged').toString('base64url')}`;

const PLAN_LIMITS: Record<string, PlanLimits> = {
  free: { ...FREE_LIMITS },
  solo: { people_per_room: 10, owned_rooms: 20, room_idle_days: null, machines_per_person: 8, hosted_storage_gb: 5, workspace_people: null },
  workspace: { people_per_room: null, owned_rooms: null, room_idle_days: null, machines_per_person: 8, hosted_storage_gb: 50, workspace_people: 5 },
};
type Ent = { plan?: string; status?: string; version?: number; limits?: Partial<PlanLimits>; grace_until?: number | null; product?: string };
/** A statement as billing signs one, valid 72 hours from now. */
function statement(account: string, ent: Ent = {}, claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}, key = billingKey.privateKey) {
  const plan = ent.plan ?? 'free';
  return sign({ alg: 'RS256', typ: 'entitlement+jwt', kid: 'b1', ...header }, {
    iss: billingIssuer, aud: 'meshrooms', sub: account, iat: seconds(), exp: seconds() + 72 * 3600, jti: crypto.randomUUID(),
    ent: { product: ent.product ?? 'meshrooms', plan, status: ent.status ?? (plan === 'free' ? 'none' : 'active'), period_end: null, grace_until: ent.grace_until ?? null,
      limits: { ...PLAN_LIMITS[plan], ...ent.limits }, catalog: 'meshrooms@2026-12-02', version: ent.version ?? 1 },
    ...claims,
  }, key);
}

// The stand-in billing service: its keys (and the same key listed for encryption, and without use or alg, neither of
// which may verify), and the read API answering what each test sets.
const answers = new Map<string, () => Promise<Response>>();
const fetched: string[] = [];
/** Answers every read before `answers` does, while a test sets it. */
const hooks: { read?: (account: string) => Promise<Response | undefined> | Response | undefined } = {};
const billing = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch: async (request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.pathname === '/.well-known/jwks.json') return Response.json({ keys: [
      { ...billingJwk, kid: 'b1', use: 'sig', alg: 'RS256' }, { ...billingJwk, kid: 'b-enc', use: 'enc', alg: 'RS256' }, { ...billingJwk, kid: 'b-bare' },
    ] });
    const read = /^\/v1\/entitlements\/([^/]+)$/.exec(url.pathname);
    if (read && request.method === 'GET') {
      if (request.headers.get('authorization') !== `Bearer ${TOKEN}` || url.searchParams.get('product') !== 'meshrooms') return new Response('forbidden', { status: 403 });
      const account = decodeURIComponent(read[1]);
      fetched.push(account);
      const hooked = await hooks.read?.(account);
      if (hooked) return hooked;
      const answer = answers.get(account);
      return answer ? answer() : Response.json({ entitlement: await statement(account), refresh_after: seconds() + 12 * 3600 });
    }
    return new Response('not found', { status: 404 });
  },
});
const billingIssuer = `http://127.0.0.1:${billing.port}`;
/** Billing answers `account` with a statement minted when asked (so at the clock of that moment). */
const serve = (account: string, ent: Ent) => answers.set(account, async () => Response.json({ entitlement: await statement(account, ent), refresh_after: seconds() + 12 * 3600 }));
const serveToken = (account: string, token: string) => answers.set(account, async () => Response.json({ entitlement: token, refresh_after: seconds() + 12 * 3600 }));
const billingDown = (account: string) => answers.set(account, async () => new Response('unavailable', { status: 503 }));

// The stand-in identity service, for signing in (discovery, keys, and a token endpoint that checks PKCE).
const codes = new Map<string, { challenge: string; redirectUri: string; idToken: string }>();
const idp = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch: async (request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.pathname === '/.well-known/openid-configuration') return Response.json({ issuer: identityIssuer, authorization_endpoint: `${identityIssuer}/auth`, token_endpoint: `${identityIssuer}/token`, jwks_uri: `${identityIssuer}/jwks` });
    if (url.pathname === '/jwks') return Response.json({ keys: [identityJwk] });
    if (url.pathname === '/token' && request.method === 'POST') {
      const form = new URLSearchParams(await request.text());
      const grant = codes.get(form.get('code') ?? '');
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (!grant || grant.challenge !== challenge || grant.redirectUri !== form.get('redirect_uri')) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      return Response.json({ id_token: grant.idToken, token_type: 'Bearer' });
    }
    return new Response('not found', { status: 404 });
  },
});
const identityIssuer = `http://127.0.0.1:${idp.port}`;
const accountConfig: AccountConfig = { issuer: identityIssuer, clientId: 'meshrooms' };
afterAll(() => { billing.stop(true); idp.stop(true); });

const cleanups: (() => void)[] = [];
beforeEach(() => { clock.at = Date.now(); });
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  answers.clear(); fetched.length = 0; codes.clear(); delete hooks.read;
});

/** A room service with sign-in and billing on (enforcing unless told otherwise), on one admission database. */
function newPath() {
  const dir = testDirectory('browser-billing');
  cleanups.push(dir.cleanup);
  return joinPath(dir.path, 'admission.sqlite');
}
function service(options: { enforce?: boolean; billing?: boolean; path?: string } = {}) {
  const path = options.path ?? newPath();
  const lobby = new BrowserLobby(path, { origin, invites: 'off', now });
  const events: Record<string, unknown>[] = [];
  const log = (event: Record<string, unknown>) => { events.push(event); };
  const open = () => new BillingService(path, { issuer: billingIssuer, token: TOKEN, enforce: options.enforce ?? true }, accountConfig, { now, log });
  const plans = options.billing === false ? undefined : open();
  const account = new AccountService(path, accountConfig, { now, log, billing: plans });
  if (plans) lobby.useBilling(plans);
  const db = new Database(path);
  cleanups.push(() => { db.close(); account.close(); plans?.close(); lobby.close(); });
  const handle = browserHandler(lobby, origin, joinPath(path, '..', 'dist'), { account, billing: plans, log: () => {}, now });
  const call = (path: string, init: RequestInit = {}) => handle(new Request(`${origin}${path}`, init), '127.0.0.1');
  /** Another billing service on the same database, as after a restart. */
  const reopen = () => { const again = open(); cleanups.push(() => again.close()); return again; };
  return { path, lobby, billing: plans!, account, db, events, call, reopen };
}
type Service = ReturnType<typeof service>;

const person = (svc: Service) => client(svc.lobby, now);
const idOf = async (who: TestClient) => deviceId((await who.signed('status', crypto.randomUUID())).publicKey);
/** Links `account` to the person of `who` (a device of its own, with invites off), as a sign-in does. */
const link = async (svc: Service, who: TestClient, account: string) => {
  svc.db.query('INSERT INTO account_links (person, account, linked_at) VALUES (?,?,?)').run(await idOf(who), account, now());
};
async function create(who: TestClient, room = crypto.randomUUID()) {
  await who.send('create', room, { title: 'Room', name: 'Host', label: 'Laptop' });
  return room;
}
/** `who` asks to join `room` as a person and the host decides: the lobby's answer, or its refusal. */
async function join(host: TestClient, room: string, who: TestClient, name: string) {
  await who.send('request', room, { name, label: 'Laptop', kind: 'person' });
  const request = (await host.status(room)).requests!.find(r => r.name === name)!;
  return host.send('decide', room, { requestId: request.id, admit: true });
}
/** A new device of `member`'s, confirmed by them with its device code. */
async function addDevice(svc: Service, member: TestClient, room: string, given?: TestClient) {
  const device = given ?? await person(svc);
  await device.send('request', room, { name: 'Phone', label: 'Phone', kind: 'companion' });
  const code = (await device.send('status', room, { session: device.session }) as RoomStatus).request!.code!;
  await member.send('link', room, { code });
  return device;
}
async function addAgent(svc: Service, operator: TestClient, room: string, name: string) {
  const { token } = await operator.send('agent-invite', room, { name }) as { token: string };
  const agent = await person(svc);
  await agent.send('agent-redeem', room, { token, label: 'Agent' });
  return agent;
}
const refusal = (code: string) => ({ status: 402, code });

/** Signs `who` in with `sub` at the stand-in identity service, through the account routes. */
async function signIn(svc: Service, who: TestClient, sub: string) {
  const post = async (action: 'account-login' | 'account-complete', payload: Record<string, unknown> = {}) => {
    const response = await svc.call('/api/account', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(await who.signed(action, ACCOUNT_ROOM_ID, payload)) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const url = new URL((await post('account-login')).body.url as string);
  const code = crypto.randomUUID();
  codes.set(code, { challenge: url.searchParams.get('code_challenge')!, redirectUri: url.searchParams.get('redirect_uri')!, idToken: await sign({ alg: 'RS256', kid: 'i1' },
    { iss: identityIssuer, aud: 'meshrooms', sub, nonce: url.searchParams.get('nonce'), iat: seconds(), exp: seconds() + 300 }, identityKey.privateKey) });
  const back = await svc.call(`/api/account/callback?code=${code}&state=${url.searchParams.get('state')}`);
  const fragment = new URLSearchParams(back.headers.get('location')!.split('#')[1]);
  return post('account-complete', { state: fragment.get('account-state'), code: fragment.get('account-code') });
}

/** A signed account command from `who`: its status and answer. */
async function accountCommand(svc: Service, who: TestClient, action: 'account-unlink' | 'account-keep-room', payload: Record<string, unknown> = {}) {
  const response = await svc.call('/api/account', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(await who.signed(action, ACCOUNT_ROOM_ID, payload)) });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}
/** Signs `who` out: the account's link goes, and the rooms it owns stay its own. */
async function signOut(svc: Service, who: TestClient) {
  expect((await accountCommand(svc, who, 'account-unlink')).status).toBe(200);
}
const purgeOf = (account: string) => sign({ alg: 'RS256', typ: 'secevent+jwt', kid: 'i1' }, { iss: identityIssuer, aud: 'meshrooms', iat: seconds(), jti: crypto.randomUUID(),
  sub_id: { format: 'iss_sub', iss: identityIssuer, sub: account }, events: { [ACCOUNT_PURGED]: {} } }, identityKey.privateKey);

/** A security event as billing (default) or the identity service pushes it. */
function notice(account: string, version: number, options: { claims?: Record<string, unknown>; header?: Record<string, unknown>; key?: CryptoKey; events?: Record<string, unknown> } = {}) {
  return sign({ alg: 'RS256', typ: 'secevent+jwt', kid: 'b1', ...options.header }, {
    iss: billingIssuer, aud: 'meshrooms', iat: seconds(), jti: crypto.randomUUID(), sub_id: { format: 'iss_sub', iss: identityIssuer, sub: account },
    events: options.events ?? { [ENTITLEMENT_CHANGED]: { product: 'meshrooms', version } }, ...options.claims,
  }, options.key ?? billingKey.privateKey);
}
const fromIdentity = { header: { kid: 'i1' }, claims: { iss: identityIssuer }, key: identityKey.privateKey };
async function push(svc: Service, token: string) {
  const response = await svc.call('/api/account/events', { method: 'POST', headers: { 'content-type': 'application/secevent+jwt' }, body: token });
  return { status: response.status, err: (await response.json() as { err?: string }).err };
}
async function until(condition: () => unknown) {
  for (let i = 0; i < 200 && !condition(); i++) await Bun.sleep(5);
  expect(condition()).toBeTruthy();
}

test('billing is set by its issuer and read token, needs sign-in, and enforcing is a switch of its own, off by default', () => {
  const env = { MESHROOMS_BILLING_ISSUER: 'https://billing.example.com', MESHROOMS_BILLING_TOKEN: TOKEN };
  const account = { issuer: 'https://accounts.example.com', clientId: 'meshrooms' };
  expect(billingConfig({}, account)).toBeUndefined();
  expect(billingConfig(env, account)).toEqual({ issuer: 'https://billing.example.com', token: TOKEN, enforce: false });
  expect(billingConfig({ ...env, MESHROOMS_BILLING_ENFORCE: '0' }, account)?.enforce).toBe(false);
  expect(billingConfig({ ...env, MESHROOMS_BILLING_ENFORCE: '1' }, account)?.enforce).toBe(true);
  expect(billingConfig({ MESHROOMS_BILLING_ISSUER: 'http://127.0.0.1:9800', MESHROOMS_BILLING_TOKEN: TOKEN }, account)?.issuer).toBe('http://127.0.0.1:9800');
  expect(() => billingConfig(env, undefined)).toThrow(/MESHROOMS_ACCOUNT_ISSUER/);
  expect(() => billingConfig({ ...env, MESHROOMS_BILLING_ISSUER: 'https://accounts.example.com' }, account)).toThrow(/not the identity service/);
  for (const bad of ['http://billing.example.com', 'https://billing.example.com/', 'https://billing.example.com/v1', 'billing.example.com']) {
    expect(() => billingConfig({ ...env, MESHROOMS_BILLING_ISSUER: bad }, account)).toThrow(/MESHROOMS_BILLING_ISSUER/);
  }
  for (const token of [undefined, '', 'short', 'has spaces in the token here']) {
    expect(() => billingConfig({ ...env, MESHROOMS_BILLING_TOKEN: token }, account)).toThrow(/MESHROOMS_BILLING_TOKEN/);
  }
  expect(() => billingConfig({ ...env, MESHROOMS_BILLING_ENFORCE: 'yes' }, account)).toThrow(/MESHROOMS_BILLING_ENFORCE/);
  expect(() => billingConfig({ MESHROOMS_BILLING_ENFORCE: '1' }, account)).toThrow(/needs MESHROOMS_BILLING_ISSUER/);
});

test('a statement counts only as billing\'s entitlement for this product and this account, signed with billing\'s signing key', async () => {
  const svc = service();
  const solo = { plan: 'solo' };
  const cases: [string, string, Promise<string> | string][] = [
    ['forged signature', 'signature', forge(await statement('acc_ana', solo))],
    ['a security event token', 'typ', statement('acc_ana', solo, {}, { typ: 'secevent+jwt' })],
    ['no typ', 'typ', statement('acc_ana', solo, {}, { typ: undefined })],
    ['a plain JWT', 'typ', statement('acc_ana', solo, {}, { typ: 'JWT' })],
    ['another product', 'aud', statement('acc_ana', solo, { aud: 'hosted' })],
    ['two products', 'aud', statement('acc_ana', solo, { aud: ['meshrooms', 'hosted'] })],
    ['the identity service as issuer', 'iss', statement('acc_ana', solo, { iss: identityIssuer })],
    ['the identity service\'s key', 'signature', statement('acc_ana', solo, {}, { kid: 'i1' }, identityKey.privateKey)],
    ['billing\'s key listed for encryption', 'signature', statement('acc_ana', solo, {}, { kid: 'b-enc' })],
    ['billing\'s key listed without use or alg', 'signature', statement('acc_ana', solo, {}, { kid: 'b-bare' })],
    ['another account', 'sub', statement('acc_other', solo)],
    ['expired', 'expired', statement('acc_ana', solo, { iat: seconds() - 80 * 3600, exp: seconds() - 8 * 3600 })],
    ['another product\'s entitlement', 'entitlement', statement('acc_ana', { ...solo, product: 'hosted' })],
    ['an unknown plan', 'entitlement', statement('acc_ana', { plan: 'solo', status: 'paused' })],
    ['not valid before tomorrow', 'nbf', statement('acc_ana', solo, { nbf: seconds() + 24 * 3600 })],
    ['a limit missing', 'entitlement', statement('acc_ana', { ...solo, limits: { people_per_room: undefined } as unknown as PlanLimits })],
  ];
  const outcomes: [string, string][] = [];
  for (const [label, , token] of cases) {
    serveToken('acc_ana', await token);
    const accepted = await svc.billing.refresh('acc_ana').then(() => true, () => false);
    const reason = svc.events.filter(e => e.event === 'billing-fetch').at(-1)?.reason as string;
    outcomes.push([label, accepted || svc.billing.statement('acc_ana') ? 'accepted' : reason]);
  }
  expect(outcomes).toEqual(cases.map(([label, reason]) => [label, reason]));
  serve('acc_ana', solo);
  expect((await svc.billing.refresh('acc_ana')).plan).toBe('solo');
  // The read token went with every request, and nothing about the account reached the log.
  expect(JSON.stringify(svc.events)).not.toContain('acc_ana');
});

test('the highest version is kept across a restart: an older statement never takes a change back', async () => {
  const svc = service();
  serve('acc_ana', { plan: 'workspace', version: 5 });
  await svc.billing.refresh('acc_ana');
  serve('acc_ana', { plan: 'solo', version: 4 });
  expect(await svc.billing.refresh('acc_ana')).toMatchObject({ plan: 'workspace', version: 5 });
  // A new service on the same database, as after a restart: what it holds is read back from the database.
  const restarted = svc.reopen();
  serve('acc_ana', { plan: 'free', version: 3 });
  expect(await restarted.refresh('acc_ana')).toMatchObject({ plan: 'workspace', version: 5 });
  // The same version signed again later (billing's 12-hour refresh) extends it; an earlier copy doesn't shorten it.
  const before = restarted.statement('acc_ana')!.expiresAt;
  clock.at += HOUR;
  serve('acc_ana', { plan: 'workspace', version: 5 });
  expect((await restarted.refresh('acc_ana')).expiresAt).toBe(before + HOUR);
  serve('acc_ana', { plan: 'solo', version: 6 });
  expect(await restarted.refresh('acc_ana')).toMatchObject({ plan: 'solo', version: 6 });
});

test('a change notice fetches the statement; a version already held, or an account unknown here, fetches nothing', async () => {
  const svc = service();
  await link(svc, await person(svc), 'acc_ana');
  serve('acc_ana', { plan: 'solo', version: 2 });
  expect(await push(svc, await notice('acc_ana', 2))).toEqual({ status: 202, err: undefined });
  expect(fetched).toEqual(['acc_ana']);
  expect(svc.billing.statement('acc_ana')?.plan).toBe('solo');
  // Replayed, or older: skipped without a fetch.
  expect((await push(svc, await notice('acc_ana', 2))).status).toBe(202);
  expect((await push(svc, await notice('acc_ana', 1))).status).toBe(202);
  expect(fetched).toEqual(['acc_ana']);
  serve('acc_ana', { plan: 'workspace', version: 3 });
  expect((await push(svc, await notice('acc_ana', 3))).status).toBe(202);
  expect(svc.billing.statement('acc_ana')?.plan).toBe('workspace');
  // Billing can't answer now: 503, so it sends the notice again.
  billingDown('acc_ana');
  expect(await push(svc, await notice('acc_ana', 4))).toEqual({ status: 503, err: 'temporarily_unavailable' });
  expect(svc.billing.statement('acc_ana')?.version).toBe(3);
  // An account that is neither linked here nor owns a room: nothing is fetched or kept.
  fetched.length = 0;
  expect((await push(svc, await notice('acc_stranger', 1))).status).toBe(202);
  expect(fetched).toEqual([]);
  expect(svc.billing.statement('acc_stranger')).toBeUndefined();
  expect(svc.events.filter(e => e.event === 'billing-notice').map(e => e.type)).toEqual(['changed', 'held', 'held', 'changed', 'unknown']);
});

test('each issuer is trusted with its own keys, for its own event only', async () => {
  const svc = service();
  const ana = await person(svc);
  await signIn(svc, ana, 'acc_ana');
  await until(() => svc.billing.statement('acc_ana'));
  fetched.length = 0;
  const linked = () => svc.db.query('SELECT account FROM account_links').all();
  // Billing can't delete an account, and the identity service can't change a plan.
  expect((await push(svc, await notice('acc_ana', 0, { events: { [ACCOUNT_PURGED]: {} } }))).status).toBe(202);
  expect(linked()).toEqual([{ account: 'acc_ana' }]);
  expect((await push(svc, await notice('acc_ana', 9, fromIdentity))).status).toBe(202);
  expect(fetched).toEqual([]);
  // A key of one issuer never verifies the other's events.
  expect(await push(svc, await notice('acc_ana', 9, { header: { kid: 'i1' }, key: identityKey.privateKey }))).toEqual({ status: 400, err: 'authentication_failed' });
  expect(await push(svc, await notice('acc_ana', 0, { claims: { iss: identityIssuer }, events: { [ACCOUNT_PURGED]: {} } }))).toEqual({ status: 400, err: 'authentication_failed' });
  expect(await push(svc, forge(await notice('acc_ana', 9)))).toEqual({ status: 400, err: 'authentication_failed' });
  expect(await push(svc, await notice('acc_ana', 9, { header: { kid: 'b-enc' } }))).toEqual({ status: 400, err: 'authentication_failed' });
  // A statement is not a notice, and a notice is for this product, about an account of the identity service.
  expect(await push(svc, await statement('acc_ana', { plan: 'solo', version: 9 }))).toEqual({ status: 400, err: 'invalid_request' });
  expect(await push(svc, await notice('acc_ana', 9, { claims: { aud: 'hosted' } }))).toEqual({ status: 400, err: 'invalid_audience' });
  expect(await push(svc, await notice('acc_ana', 9, { claims: { sub_id: { format: 'iss_sub', iss: billingIssuer, sub: 'acc_ana' } } }))).toEqual({ status: 400, err: 'invalid_request' });
  expect(await push(svc, await notice('acc_ana', 9, { events: { [ENTITLEMENT_CHANGED]: { product: 'hosted', version: 9 } } }))).toEqual({ status: 400, err: 'invalid_request' });
  expect(await push(svc, await notice('acc_ana', 9, { claims: { iat: seconds() + 3600 } }))).toEqual({ status: 400, err: 'invalid_request' });
  expect(fetched).toEqual([]);
  expect(linked()).toEqual([{ account: 'acc_ana' }]);
});

test('a room belongs to its creator\'s account: a host transfer leaves it there, an ownership transfer moves it', async () => {
  const svc = service({ enforce: false });
  const ana = await person(svc), bo = await person(svc);
  await link(svc, ana, 'acc_ana');
  await link(svc, bo, 'acc_bo');
  serve('acc_ana', { plan: 'solo' });
  await svc.billing.refresh('acc_ana');
  const room = await create(ana);
  expect(roomOwner(svc.db, room)).toBe('acc_ana');
  await join(ana, room, bo, 'Bo');
  await ana.send('transfer-host', room, { memberId: (await bo.status(room)).memberId });
  expect((await bo.status(room)).ownerId).toBe((await bo.status(room)).memberId);
  expect(roomOwner(svc.db, room)).toBe('acc_ana');
  // Only the owning account's devices see what "Upgrade" needs.
  expect((await ana.status(room)).plan?.owner).toEqual({ account: 'acc_ana', billing: billingIssuer, product: 'meshrooms', plan: 'solo', status: 'active', ownedRooms: 1 });
  expect((await bo.status(room)).plan).toMatchObject({ owned: true, people: 2 });
  expect((await bo.status(room)).plan?.owner).toBeUndefined();
  // The operator's transfer is the explicit one.
  const lines: string[] = [];
  billingCli(['transfer-owner', room, 'acc_bo'], svc.db, line => lines.push(line));
  billingCli(['owner', room], svc.db, line => lines.push(line));
  expect(lines).toEqual([`Room ${room} is now owned by acc_bo.`, 'acc_bo']);
  expect((await bo.status(room)).plan?.owner?.account).toBe('acc_bo');
  billingCli(['transfer-owner', room, 'none'], svc.db, () => {});
  expect(roomOwner(svc.db, room)).toBeUndefined();
  expect(() => billingCli(['transfer-owner', crypto.randomUUID(), 'acc_bo'], svc.db, () => {})).toThrow(/No room/);
  expect(() => billingCli(['transfer-owner', room, 'not an account'], svc.db, () => {})).toThrow(/Usage/);
  // Closing a room forgets its owner.
  billingCli(['transfer-owner', room, 'acc_ana'], svc.db, () => {});
  await bo.send('close', room);
  expect(svc.db.query('SELECT COUNT(*) AS n FROM room_owners WHERE room_id=?').get(room)).toEqual({ n: 0 });
});

test('rooms made before signing in go to the account their creator links, and are let go when it is deleted', async () => {
  const svc = service({ enforce: false });
  const ana = await person(svc), bo = await person(svc);
  const mine = await create(ana), theirs = await create(bo);
  expect(roomOwner(svc.db, mine)).toBeUndefined();
  serve('acc_ana', { plan: 'solo' });
  expect((await signIn(svc, ana, 'acc_ana')).status).toBe(200);
  // The statement the sign-in fetched brings the room in.
  await until(() => roomOwner(svc.db, mine) === 'acc_ana');
  expect(roomOwner(svc.db, theirs)).toBeUndefined();
  expect((await ana.status(mine)).plan).toMatchObject({ plan: 'solo', owned: true, owner: { account: 'acc_ana' } });
  // The identity service deletes the account: the link, the rooms' ownership and the statement go.
  expect((await push(svc, await purgeOf('acc_ana'))).status).toBe(202);
  expect(roomOwner(svc.db, mine)).toBeUndefined();
  expect(svc.billing.statement('acc_ana')).toBeUndefined();
  expect((await ana.status(mine)).plan).toMatchObject({ plan: 'free', owned: false });
});

test('owned_rooms caps the rooms an account creates; a room without an account has no such cap', async () => {
  const svc = service();
  const ana = await person(svc), bo = await person(svc);
  await link(svc, ana, 'acc_ana');
  serve('acc_ana', { plan: 'solo', limits: { owned_rooms: 2 } });
  await create(ana);
  // The service had no statement for the account: the first creation fetched it.
  expect(fetched).toEqual(['acc_ana']);
  await create(ana);
  await expect(create(ana)).rejects.toMatchObject(refusal('plan-owned-rooms'));
  serve('acc_ana', { plan: 'workspace', version: 2 });
  await push(svc, await notice('acc_ana', 2));
  await create(ana);
  for (let i = 0; i < 3; i++) await create(bo);
  expect(svc.db.query('SELECT COUNT(*) AS n FROM room_owners WHERE account IS NULL').get()).toEqual({ n: 3 });
});

test('a creation the plan refuses gives back the address\'s hourly creation, so an upgrade can be used at once', async () => {
  const svc = service();
  const ana = await person(svc);
  await link(svc, ana, 'acc_ana');
  serve('acc_ana', { plan: 'solo', limits: { owned_rooms: 1 } });
  const createOverHttp = async () => {
    const body = JSON.stringify(await ana.signed('create', crypto.randomUUID(), { title: 'Room', name: 'Host', label: 'Laptop' }));
    const response = await svc.call('/api/lobby', { method: 'POST', headers: { origin, ...currentProtocolHeader, 'content-type': 'application/json' }, body });
    return [response.status, (await response.json() as { code?: string }).code];
  };
  expect((await createOverHttp())[0]).toBe(200);
  // The address may create six rooms an hour: eight refusals by the plan use none of them.
  for (let i = 0; i < 8; i++) expect(await createOverHttp()).toEqual([402, 'plan-owned-rooms']);
  serve('acc_ana', { plan: 'workspace', version: 2 });
  await svc.billing.refresh('acc_ana');
  expect((await createOverHttp())[0]).toBe(200);
});

test('people_per_room refuses the next person, never an agent; the request keeps waiting', async () => {
  const svc = service();
  const ana = await person(svc);
  await link(svc, ana, 'acc_ana');
  serve('acc_ana', { plan: 'solo', limits: { people_per_room: 3 } });
  const room = await create(ana);
  await admitPerson(svc.lobby, ana, room, 'Bo', now);
  await admitPerson(svc.lobby, ana, room, 'Cy', now);
  const dee = await person(svc);
  await expect(join(ana, room, dee, 'Dee')).rejects.toMatchObject(refusal('plan-people-per-room'));
  expect((await ana.status(room)).requests?.map(r => r.name)).toEqual(['Dee']);
  await addAgent(svc, ana, room, 'Helper');
  const status = await ana.status(room);
  expect(status.members?.length).toBe(4);
  expect(status.plan).toMatchObject({ enforced: true, plan: 'solo', people: 3, limits: { people_per_room: 3 } });
});

test('machines_per_person refuses a person\'s next device', async () => {
  const svc = service();
  // No account owns this room: the free plan's two devices per person apply.
  const ana = await person(svc);
  const room = await create(ana);
  await addDevice(svc, ana, room);
  await expect(addDevice(svc, ana, room)).rejects.toMatchObject(refusal('plan-machines-per-person'));
  expect((await ana.status(room)).devices?.length).toBe(2);
});

test('workspace_people counts each person once across the owner\'s rooms; agents never count', async () => {
  const svc = service();
  const ana = await person(svc), bo = await person(svc), cy = await person(svc), dee = await person(svc);
  await link(svc, ana, 'acc_ana');
  serve('acc_ana', { plan: 'workspace', limits: { workspace_people: 3 } });
  const first = await create(ana), second = await create(ana);
  await join(ana, first, bo, 'Bo');
  // Bo is already one of the account's people: joining its other room takes no new place.
  await join(ana, second, bo, 'Bo');
  await addAgent(svc, ana, first, 'Helper');
  await join(ana, second, cy, 'Cy');
  await expect(join(ana, first, dee, 'Dee')).rejects.toMatchObject(refusal('plan-workspace-people'));
  expect((await ana.status(first)).plan).toMatchObject({ plan: 'workspace', people: 2, owner: { account: 'acc_ana', ownedRooms: 2, workspacePeople: 3 } });
  // A room someone else owns is not part of it.
  const eve = await person(svc);
  const elsewhere = await create(eve);
  await join(eve, elsewhere, dee, 'Dee');
});

test('an expired statement, or none, means free limits', async () => {
  const svc = service();
  const ana = await person(svc);
  await link(svc, ana, 'acc_ana');
  serve('acc_ana', { plan: 'solo' });
  const room = await create(ana);
  for (const name of ['Bo', 'Cy', 'Dee', 'Eve', 'Fay']) await admitPerson(svc.lobby, ana, room, name, now);
  // Billing can't be reached for longer than a statement lasts.
  billingDown('acc_ana');
  clock.at += 73 * HOUR;
  await expect(join(ana, room, await person(svc), 'Gil')).rejects.toMatchObject(refusal('plan-people-per-room'));
  expect((await ana.status(room)).plan).toMatchObject({ plan: 'free', people: 6, limits: FREE_LIMITS, owner: { plan: 'free', lapsed: true } });
  // Back: the next admission fetches the statement again (after the retry wait).
  serve('acc_ana', { plan: 'solo', version: 2 });
  clock.at += FETCH_RETRY_MS;
  await join(ana, room, await person(svc), 'Hal');
  expect((await ana.status(room)).plan).toMatchObject({ plan: 'solo', people: 7 });
});

test('a downgrade evicts nobody: the room refuses the next person until it is under the new limit', async () => {
  const svc = service();
  const ana = await person(svc);
  await link(svc, ana, 'acc_ana');
  serve('acc_ana', { plan: 'solo' });
  const room = await create(ana);
  const people: TestClient[] = [];
  for (const name of ['Bo', 'Cy', 'Dee', 'Eve', 'Fay', 'Gil']) people.push(await admitPerson(svc.lobby, ana, room, name, now));
  await addDevice(svc, ana, room);
  await addDevice(svc, ana, room);
  serve('acc_ana', { plan: 'free', version: 2 });
  expect((await push(svc, await notice('acc_ana', 2))).status).toBe(202);
  const status = await ana.status(room);
  expect(status.members?.length).toBe(7);
  expect(status.devices?.filter(d => d.memberId === status.memberId).length).toBe(3);
  expect(status.plan).toMatchObject({ plan: 'free', people: 7, limits: { people_per_room: 5, machines_per_person: 2 } });
  await expect(join(ana, room, await person(svc), 'Hal')).rejects.toMatchObject(refusal('plan-people-per-room'));
  await expect(addDevice(svc, ana, room)).rejects.toMatchObject(refusal('plan-machines-per-person'));
  for (const who of people.slice(0, 3)) await who.send('remove', room, { memberId: (await who.status(room)).memberId });
  await join(ana, room, await person(svc), 'Ivy');
  await expect(join(ana, room, await person(svc), 'Jo')).rejects.toMatchObject(refusal('plan-people-per-room'));
});

test('a past-due plan keeps its limits until grace_until, and its idle rooms start counting only then', async () => {
  const svc = service();
  const ana = await person(svc), bo = await person(svc);
  await link(svc, ana, 'acc_ana');
  serve('acc_ana', { plan: 'solo' });
  const kept = await create(ana), free = await create(bo);
  expect((await ana.status(kept)).expiresAt).toBeUndefined();
  // A paid room is never idle; a room no account owns goes after the service's 30 days, as before.
  clock.at += 40 * DAY;
  await svc.billing.refresh('acc_ana');
  expect(svc.lobby.sweep()).toBe(1);
  await expect(bo.status(free)).rejects.toMatchObject({ status: 410 });
  // A payment fails: the plan holds for 14 days.
  const graceUntil = clock.at + 14 * DAY;
  serve('acc_ana', { plan: 'solo', status: 'past_due', version: 2, grace_until: Math.floor(graceUntil / 1000) });
  await svc.billing.refresh('acc_ana');
  const status = (await ana.status(kept)).plan!;
  expect(status).toMatchObject({ plan: 'solo', limits: { people_per_room: 10 }, owner: { status: 'past_due' } });
  expect(Math.abs(status.owner!.graceUntil! - graceUntil)).toBeLessThan(1000);
  clock.at += 10 * DAY;
  await svc.billing.refresh('acc_ana');
  expect(svc.lobby.sweep()).toBe(0);
  // Past the grace period, free limits apply, and the room's idle days count from there, not from its last use.
  clock.at = graceUntil + DAY;
  await svc.billing.refresh('acc_ana');
  expect(svc.lobby.sweep()).toBe(0);
  clock.at = graceUntil + 29 * DAY;
  await svc.billing.refresh('acc_ana');
  expect(svc.lobby.sweep()).toBe(0);
  clock.at = graceUntil + 31 * DAY;
  await svc.billing.refresh('acc_ana');
  expect(svc.lobby.sweep()).toBe(1);
});

test('a lapse without a grace period counts idle days from when the last statement expired', async () => {
  const svc = service();
  const ana = await person(svc);
  await link(svc, ana, 'acc_ana');
  serve('acc_ana', { plan: 'solo' });
  const room = await create(ana);
  const expiresAt = svc.billing.statement('acc_ana')!.expiresAt;
  billingDown('acc_ana');
  clock.at = expiresAt + 29 * DAY;
  expect(svc.lobby.sweep()).toBe(0);
  clock.at = expiresAt + 31 * DAY;
  expect(svc.lobby.sweep()).toBe(1);
  expect(svc.db.query('SELECT reason FROM closed_rooms WHERE id=?').get(room)).toEqual({ reason: 'expired' });
});

test('with enforcement off nothing is refused; ownership, the plan shown and its idle rule still apply', async () => {
  const svc = service({ enforce: false });
  const ana = await person(svc);
  await link(svc, ana, 'acc_ana');
  serve('acc_ana', { plan: 'solo', limits: { owned_rooms: 1, people_per_room: 2, machines_per_person: 1 } });
  const room = await create(ana);
  clock.at += 1000;
  const extra = await create(ana);
  // Off, a creation or an admission never waits on billing, and nothing is refused.
  expect(fetched).toEqual([]);
  for (const name of ['Bo', 'Cy', 'Dee']) await admitPerson(svc.lobby, ana, room, name, now);
  await addDevice(svc, ana, room);
  // The statement arrives: the plan takes the oldest room, as many as it has room for. The other waits for an upgrade.
  await svc.billing.refresh('acc_ana');
  expect([roomOwner(svc.db, room), roomOwner(svc.db, extra) ?? null]).toEqual(['acc_ana', null]);
  const status = await ana.status(room);
  expect(status.plan).toMatchObject({ enforced: false, plan: 'solo', people: 4, owner: { account: 'acc_ana', ownedRooms: 1 } });
  // The plan keeps its room from idle removal; the room waiting goes after the service's 30 days.
  expect(status.expiresAt).toBeUndefined();
  expect((await ana.status(extra)).expiresAt).toBe(now() + 30 * DAY);
  clock.at += 31 * DAY;
  await svc.billing.refresh('acc_ana');
  expect(svc.lobby.sweep()).toBe(1);
  expect(roomOwner(svc.db, room)).toBe('acc_ana');
  expect((await (await svc.call('/api/lobby/health')).json() as { billing?: string }).billing).toBe('shown');
});

test('without billing a room shows no plan, and health says nothing of it', async () => {
  const off = service({ billing: false }), on = service();
  const ana = await person(off);
  const room = await create(ana);
  for (const name of ['Bo', 'Cy', 'Dee', 'Eve', 'Fay']) await admitPerson(off.lobby, ana, room, name, now);
  await addDevice(off, ana, room);
  await addDevice(off, ana, room);
  expect((await ana.status(room)).plan).toBeUndefined();
  expect((await (await off.call('/api/lobby/health')).json() as { billing?: string }).billing).toBeUndefined();
  expect((await (await on.call('/api/lobby/health')).json() as { billing?: string }).billing).toBe('enforced');
  // Billing's notices are refused as from an unknown issuer.
  expect(await push(off, await notice('acc_ana', 1))).toEqual({ status: 400, err: 'invalid_issuer' });
});

test('due statements are refetched for the accounts that own rooms, and unused ones are dropped', async () => {
  const svc = service({ enforce: false });
  const ana = await person(svc), bo = await person(svc);
  await link(svc, ana, 'acc_ana');
  await link(svc, bo, 'acc_bo');
  await create(ana);
  expect(await svc.billing.refreshDue()).toBe(1);
  expect(fetched).toEqual(['acc_ana']);
  expect(await svc.billing.refreshDue()).toBe(0);
  clock.at += 12 * HOUR;
  expect(await svc.billing.refreshDue()).toBe(1);
  expect(fetched).toEqual(['acc_ana', 'acc_ana']);
  // Bo signed in but owns no room: his statement stays until he is unlinked, and isn't refetched meanwhile.
  await svc.billing.refresh('acc_bo');
  svc.db.query('DELETE FROM account_links WHERE account=?').run('acc_bo');
  await svc.billing.refreshDue();
  expect(svc.billing.statement('acc_bo')).toBeUndefined();
  expect(fetched.filter(account => account === 'acc_bo')).toEqual(['acc_bo']);
});

test('billing\'s tables are additive: the schema version stays, and ownership left by an older release is swept', () => {
  const dir = testDirectory('browser-billing-store');
  cleanups.push(dir.cleanup);
  const path = joinPath(dir.path, 'admission.sqlite');
  const first = openAdmission(path);
  const tables = () => (first.query("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('room_owners','billing_statements','billing_people') ORDER BY name").all() as { name: string }[]).map(t => t.name);
  expect(tables()).toEqual(['billing_people', 'billing_statements', 'room_owners']);
  expect(first.query('PRAGMA user_version').get()).toEqual({ user_version: CURRENT_SCHEMA_VERSION });
  // A database from before billing (the previous release's) gains them on start, still at the same version.
  first.exec('DROP TABLE room_owners; DROP TABLE billing_statements; DROP TABLE billing_people;');
  // A room an older release removed without knowing room_owners leaves its row behind.
  first.close();
  const second = openAdmission(path);
  expect(second.query('PRAGMA user_version').get()).toEqual({ user_version: CURRENT_SCHEMA_VERSION });
  second.query("INSERT INTO room_owners (room_id, person, account, since) VALUES ('gone', 'p', 'acc_ana', 1)").run();
  second.query("INSERT INTO billing_people (room_id, member_id, device_id) VALUES ('gone', 'm', 'd')").run();
  second.close();
  const third = openAdmission(path);
  expect(third.query('SELECT COUNT(*) AS n FROM room_owners').get()).toEqual({ n: 0 });
  expect(third.query('SELECT COUNT(*) AS n FROM billing_people').get()).toEqual({ n: 0 });
  third.close();
});

// Regression tests for the review of the first version: each scenario below once let a limit or a room slip.

test('a companion link seats nobody: each member counts as the device they were admitted with', async () => {
  const svc = service();
  const olivia = await person(svc), alice = await person(svc);
  await link(svc, olivia, 'acc_ws');
  serve('acc_ws', { plan: 'workspace', limits: { workspace_people: 2 } });
  const staging = await create(olivia), team = await create(olivia);
  await join(olivia, staging, alice, 'Alice');
  // The owner confirms a newcomer's device as one of her own in one room: in another, it is still a new person.
  const newcomer = await person(svc);
  await addDevice(svc, olivia, staging, newcomer);
  await expect(join(olivia, team, newcomer, 'Bob')).rejects.toMatchObject(refusal('plan-workspace-people'));
  // Taking that device back out changes nothing either.
  await olivia.send('remove', staging, { deviceId: await idOf(newcomer) });
  await expect(join(olivia, team, newcomer, 'Bob')).rejects.toMatchObject(refusal('plan-workspace-people'));
  expect(workspacePeople(svc.db, 'acc_ws').count).toBe(2);
  // The same person, from the same browser, takes no second place.
  await join(olivia, team, alice, 'Alice');
  // A member whose first device left is a person of their own: Alice links a stranger's device as her own in the
  // staging room, then leaves it with hers. That makes one place more (3 of 2), and while the rooms are over, nobody
  // joins: not a newcomer, and not Alice's device either.
  const stranger = await person(svc);
  await addDevice(svc, alice, staging, stranger);
  await alice.send('remove', staging, { deviceId: await idOf(alice) });
  expect(workspacePeople(svc.db, 'acc_ws').count).toBe(3);
  await expect(join(olivia, team, await person(svc), 'Cy')).rejects.toMatchObject(refusal('plan-workspace-people'));
  await expect(join(olivia, staging, alice, 'Alice again')).rejects.toMatchObject(refusal('plan-workspace-people'));
});

test('a first device can\'t leave a stranger in its place and come back as the same person', async () => {
  const svc = service();
  const olivia = await person(svc), alice = await person(svc);
  await link(svc, olivia, 'acc_ws');
  serve('acc_ws', { plan: 'workspace', limits: { workspace_people: 2 } });
  const room = await create(olivia);
  await join(olivia, room, alice, 'Alice');
  // Alice links a stranger's device as her own, and her own device leaves: the stranger holds her place.
  const stranger = await person(svc);
  await addDevice(svc, alice, room, stranger);
  await alice.send('remove', room, { deviceId: await idOf(alice) });
  expect(workspacePeople(svc.db, 'acc_ws').count).toBe(2);
  // Her device asks again as a new person: it is nobody's now, so it is someone new, past the plan.
  await expect(join(olivia, room, alice, 'Alice again')).rejects.toMatchObject(refusal('plan-workspace-people'));
  expect((await olivia.status(room)).plan?.people).toBe(2);
});

test('a plan adopts rooms only up to owned_rooms; the rest keep free limits until it has room', async () => {
  const svc = service();
  const ana = await person(svc);
  serve('acc_ana', { plan: 'solo', limits: { owned_rooms: 1 } });
  const rooms: string[] = [];
  for (let i = 0; i < 3; i++) { rooms.push(await create(ana)); clock.at += 1000; }
  expect((await signIn(svc, ana, 'acc_ana')).status).toBe(200);
  await until(() => roomOwner(svc.db, rooms[0]) === 'acc_ana');
  expect(rooms.map(room => roomOwner(svc.db, room) ?? null)).toEqual(['acc_ana', null, null]);
  // A room left waiting keeps the free plan's 5 people.
  for (const name of ['Bo', 'Cy', 'Dee', 'Eve']) await admitPerson(svc.lobby, ana, rooms[2], name, now);
  await expect(join(ana, rooms[2], await person(svc), 'Fay')).rejects.toMatchObject(refusal('plan-people-per-room'));
  await expect(create(ana)).rejects.toMatchObject(refusal('plan-owned-rooms'));
  // Signing out, creating rooms and signing in again adopts nothing past the plan.
  await signOut(svc, ana);
  for (let i = 0; i < 2; i++) { rooms.push(await create(ana)); clock.at += 1000; }
  expect((await signIn(svc, ana, 'acc_ana')).status).toBe(200);
  await svc.billing.refresh('acc_ana');
  expect(ownedRooms(svc.db, 'acc_ana')).toBe(1);
  // An upgrade takes the rooms waiting, oldest first, as many as it has room for.
  serve('acc_ana', { plan: 'solo', version: 2, limits: { owned_rooms: 3 } });
  expect((await push(svc, await notice('acc_ana', 2))).status).toBe(202);
  expect(rooms.map(room => roomOwner(svc.db, room) ?? null)).toEqual(['acc_ana', 'acc_ana', 'acc_ana', null, null]);
});

test('rooms from before billing are adopted when their creator signs in', async () => {
  const path = newPath();
  // The rooms the service holds today: created with billing unset (or by the previous release).
  const before = new BrowserLobby(path, { origin, invites: 'off', now });
  let current = before;
  const ana = await client({ execute: (...args: Parameters<BrowserLobby['execute']>) => current.execute(...args) } as unknown as BrowserLobby, now);
  const room = await create(ana);
  before.close();
  const svc = service({ path });
  current = svc.lobby;
  serve('acc_ana', { plan: 'solo' });
  expect((await signIn(svc, ana, 'acc_ana')).status).toBe(200);
  await until(() => roomOwner(svc.db, room) === 'acc_ana');
  for (const name of ['Bo', 'Cy', 'Dee', 'Eve', 'Fay', 'Gil']) await admitPerson(svc.lobby, ana, room, name, now);
  expect((await ana.status(room)).plan).toMatchObject({ plan: 'solo', people: 7 });
});

test('a room a plan keeps stays whatever reads its activity next: enforcement off, billing unset, or an older release', async () => {
  const svc = service();
  const ana = await person(svc);
  await link(svc, ana, 'acc_ana');
  serve('acc_ana', { plan: 'solo' });
  const createdAt = now();
  const room = await create(ana);
  clock.at += 40 * DAY;
  await svc.billing.refresh('acc_ana');
  expect(svc.lobby.sweep()).toBe(0);
  // The sweep moved its activity up; the operator's listing still shows its last real use.
  expect(svc.db.query('SELECT at FROM room_activity WHERE id=?').get(room)).toEqual({ at: now() });
  expect(listRooms(svc.db).find(r => r.id === room)?.lastActiveAt).toBe(createdAt);
  // Enforcement switched off: the plan still keeps it.
  const shown = service({ enforce: false, path: svc.path });
  clock.at += 40 * DAY;
  await shown.billing.refresh('acc_ana');
  expect(shown.lobby.sweep()).toBe(0);
  // Billing unset, like a release from before billing: it reads the activity only, and gives the room a whole idle period.
  const plain = new BrowserLobby(svc.path, { origin, invites: 'off', now });
  cleanups.push(() => plain.close());
  clock.at += 29 * DAY;
  expect(plain.sweep()).toBe(0);
  clock.at += 2 * DAY;
  expect(plain.sweep()).toBe(1);
});

test('a room its use touches shows its real use again', async () => {
  const svc = service();
  const ana = await person(svc);
  await link(svc, ana, 'acc_ana');
  serve('acc_ana', { plan: 'solo' });
  const room = await create(ana);
  clock.at += 40 * DAY;
  await svc.billing.refresh('acc_ana');
  svc.lobby.sweep();
  clock.at += 2 * HOUR;
  await ana.status(room);
  expect(listRooms(svc.db).find(r => r.id === room)?.lastActiveAt).toBe(now());
});

test('a room that stops being owned counts its idle days from then: a deleted account, or a transfer to no one', async () => {
  const svc = service();
  const ana = await person(svc), bo = await person(svc);
  serve('acc_ana', { plan: 'solo' });
  serve('acc_bo', { plan: 'solo' });
  expect((await signIn(svc, ana, 'acc_ana')).status).toBe(200);
  expect((await signIn(svc, bo, 'acc_bo')).status).toBe(200);
  const deleted = await create(ana), moved = await create(bo);
  expect([roomOwner(svc.db, deleted), roomOwner(svc.db, moved)]).toEqual(['acc_ana', 'acc_bo']);
  // Both kept idle for 40 days, then let go, six hours after the last sweep.
  clock.at += 40 * DAY;
  await svc.billing.refresh('acc_ana');
  await svc.billing.refresh('acc_bo');
  expect(svc.lobby.sweep()).toBe(0);
  clock.at += 6 * HOUR;
  expect((await push(svc, await purgeOf('acc_ana'))).status).toBe(202);
  billingCli(['transfer-owner', moved, 'none'], svc.db, () => {}, now());
  expect(svc.lobby.sweep()).toBe(0);
  clock.at += 29 * DAY;
  expect(svc.lobby.sweep()).toBe(0);
  clock.at += 2 * DAY;
  expect(svc.lobby.sweep()).toBe(2);
});

test('a deleted account gives up its rooms and statement even while billing is unset', async () => {
  const svc = service({ enforce: false });
  const ana = await person(svc);
  serve('acc_ana', { plan: 'solo' });
  expect((await signIn(svc, ana, 'acc_ana')).status).toBe(200);
  await svc.billing.refresh('acc_ana');
  const room = await create(ana);
  expect(roomOwner(svc.db, room)).toBe('acc_ana');
  // Billing turned off; sign-in stays on.
  const plain = new AccountService(svc.path, accountConfig, { now });
  cleanups.push(() => plain.close());
  const handle = browserHandler(svc.lobby, origin, joinPath(svc.path, '..', 'dist'), { account: plain, log: () => {}, now });
  const response = await handle(new Request(`${origin}/api/account/events`, { method: 'POST', headers: { 'content-type': 'application/secevent+jwt' }, body: await purgeOf('acc_ana') }), '127.0.0.1');
  expect(response.status).toBe(202);
  expect(svc.db.query("SELECT COUNT(*) AS n FROM room_owners WHERE account='acc_ana'").get()).toEqual({ n: 0 });
  expect(svc.db.query("SELECT COUNT(*) AS n FROM billing_statements WHERE account='acc_ana'").get()).toEqual({ n: 0 });
});

for (const enforce of [true, false]) {
  test(`members see the plan and its limits; only the owner sees the account and its payment state (enforce ${enforce})`, async () => {
    const svc = service({ enforce });
    const ana = await person(svc), guest = await person(svc);
    await link(svc, ana, 'acc_ana');
    serve('acc_ana', { plan: 'solo', status: 'past_due', grace_until: Math.floor((clock.at + 14 * DAY) / 1000) });
    await svc.billing.refresh('acc_ana');
    const room = await create(ana);
    await join(ana, room, guest, 'Guest');
    expect((await guest.status(room)).plan).toEqual({ enforced: enforce, plan: 'solo', limits: PLAN_LIMITS.solo, owned: true, people: 2 });
    expect((await ana.status(room)).plan?.owner).toMatchObject({ account: 'acc_ana', status: 'past_due', graceUntil: expect.any(Number) });
  });
}

test('billing\'s answer is read only up to a bound, never whole', async () => {
  const svc = service();
  let sent = 0;
  const chunk = new TextEncoder().encode('a'.repeat(64 * 1024));
  hooks.read = () => new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent === 0) { controller.enqueue(new TextEncoder().encode('{"entitlement":"')); sent = 1; return; }
      if (sent > 64 * 1024 * 1024) { controller.close(); return; }
      sent += chunk.length; controller.enqueue(chunk);
    },
  }, { highWaterMark: 0 }), { headers: { 'content-type': 'application/json' } });
  await expect(svc.billing.refresh('acc_big')).rejects.toThrow('billing: malformed');
  // The service reads 64 KiB and drops the request. `sent` also counts what the stand-in pushed into the socket's
  // buffers meanwhile (under a megabyte here), never the 64 MiB on offer.
  expect(sent).toBeLessThan(8 * 1024 * 1024);
});

test('a pass stops at billing\'s rate limit and waits it out', async () => {
  const svc = service({ enforce: false });
  const own = (account: string) => svc.db.query('INSERT INTO room_owners (room_id, person, account, since) VALUES (?,?,?,?)').run(crypto.randomUUID(), crypto.randomUUID(), account, now());
  for (let i = 0; i < 60; i++) own(`acc_${String(i).padStart(2, '0')}`);
  hooks.read = () => new Response('slow down', { status: 429, headers: { 'retry-after': '120' } });
  await svc.billing.refreshDue();
  expect(fetched.length).toBe(1);
  await svc.billing.refreshDue();
  expect(fetched.length).toBe(1);
  clock.at += 121_000;
  await svc.billing.refreshDue();
  expect(fetched.length).toBe(2);
});

test('accounts whose fetches keep failing wait longer, and never hold the others back', async () => {
  const svc = service({ enforce: false });
  const own = (account: string) => svc.db.query('INSERT INTO room_owners (room_id, person, account, since) VALUES (?,?,?,?)').run(crypto.randomUUID(), crypto.randomUUID(), account, now());
  own('acc_good');
  serve('acc_good', { plan: 'solo' });
  await svc.billing.refresh('acc_good');
  const before = svc.billing.statement('acc_good')!;
  for (let i = 0; i < 50; i++) own(`acc_bad_${String(i).padStart(2, '0')}`);
  hooks.read = account => account.startsWith('acc_bad_') ? new Response('bad request', { status: 400 }) : undefined;
  let badFetches = 0;
  for (let hour = 0; hour < 24; hour++) {
    clock.at += HOUR;
    fetched.length = 0;
    await svc.billing.refreshDue();
    badFetches += fetched.filter(account => account.startsWith('acc_bad_')).length;
  }
  // Refreshed at its refresh_after, 12 hours in, and again 12 hours later.
  expect(svc.billing.statement('acc_good')!.issuedAt).toBeGreaterThan(before.issuedAt);
  // Each bad account was retried with growing waits (5 min, then doubling), not every hour.
  expect(badFetches).toBeLessThan(50 * 10);
});

test('a creation waits at most INLINE_FETCH_MS behind a slower fetch already running', async () => {
  const svc = service();
  const ana = await person(svc);
  await link(svc, ana, 'acc_ana');
  serve('acc_ana', { plan: 'solo' });
  hooks.read = async () => { await Bun.sleep(INLINE_FETCH_MS + 2000); return undefined; };
  const background = svc.billing.refresh('acc_ana').catch(() => {});
  const started = performance.now();
  const room = await create(ana);
  expect(performance.now() - started).toBeLessThan(INLINE_FETCH_MS + 1000);
  // Created on free limits, the room is taken by the plan once its statement lands.
  expect(roomOwner(svc.db, room)).toBeUndefined();
  await background;
  expect(roomOwner(svc.db, room)).toBe('acc_ana');
}, 15_000);

test('a plan adopts a waiting room only if its people fit in workspace_people', async () => {
  const svc = service();
  const ana = await person(svc);
  // Made on the free plan: a room with 4 people besides Ana, and a room with Ana alone.
  const crowded = await create(ana);
  for (const name of ['Bo', 'Cy', 'Dee', 'Eve']) await admitPerson(svc.lobby, ana, crowded, name, now);
  clock.at += 1000;
  const quiet = await create(ana);
  serve('acc_ana', { plan: 'workspace', limits: { workspace_people: 3 } });
  expect((await signIn(svc, ana, 'acc_ana')).status).toBe(200);
  await until(() => roomOwner(svc.db, quiet) === 'acc_ana');
  // The crowded room would bring 5 people into a 3-person plan: it waits on free limits, and nobody leaves it.
  expect(roomOwner(svc.db, crowded)).toBeUndefined();
  expect(workspacePeople(svc.db, 'acc_ana').count).toBe(1);
  // More seats bring it in.
  serve('acc_ana', { plan: 'workspace', version: 2, limits: { workspace_people: 5 } });
  expect((await push(svc, await notice('acc_ana', 2))).status).toBe(202);
  expect(roomOwner(svc.db, crowded)).toBe('acc_ana');
  expect(workspacePeople(svc.db, 'acc_ana').count).toBe(5);
});

test('a downgrade lets go of the rooms past its owned_rooms: they keep everyone, on free limits, until picked or upgraded', async () => {
  const svc = service();
  const ana = await person(svc);
  await link(svc, ana, 'acc_ana');
  serve('acc_ana', { plan: 'workspace', limits: { workspace_people: null } });
  const rooms: string[] = [];
  for (let i = 0; i < 3; i++) { rooms.push(await create(ana)); clock.at += 1000; }
  for (const room of rooms) for (const name of ['Bo', 'Cy', 'Dee', 'Eve', 'Fay']) await admitPerson(svc.lobby, ana, room, name, now);
  // Down to Solo with 2 rooms: the room taken last goes back to waiting. Nobody leaves it.
  clock.at += 40 * DAY;
  await svc.billing.refresh('acc_ana');
  expect(svc.lobby.sweep()).toBe(0);
  serve('acc_ana', { plan: 'solo', version: 2, limits: { owned_rooms: 2 } });
  expect((await push(svc, await notice('acc_ana', 2))).status).toBe(202);
  expect(rooms.map(room => roomOwner(svc.db, room) ?? null)).toEqual(['acc_ana', 'acc_ana', null]);
  const extra = await ana.status(rooms[2]);
  expect(extra.members?.length).toBe(6);
  expect(extra.plan).toMatchObject({ plan: 'free', owned: false, people: 6, owner: { account: 'acc_ana', plan: 'solo' } });
  await expect(join(ana, rooms[2], await person(svc), 'Gil')).rejects.toMatchObject(refusal('plan-people-per-room'));
  // The owner picks it: it is taken, and the room last in keep order makes way.
  const picked = await accountCommand(svc, ana, 'account-keep-room', { roomId: rooms[2] });
  expect(picked).toEqual({ status: 200, body: { kept: true, released: rooms[1] } });
  expect(rooms.map(room => roomOwner(svc.db, room) ?? null)).toEqual(['acc_ana', null, 'acc_ana']);
  // The room let go counts its idle days from then, and goes after 30 of them; the plan's rooms stay.
  clock.at += 29 * DAY;
  await svc.billing.refresh('acc_ana');
  expect(svc.lobby.sweep()).toBe(0);
  clock.at += 2 * DAY;
  await svc.billing.refresh('acc_ana');
  expect(svc.lobby.sweep()).toBe(1);
  await expect(ana.status(rooms[1])).rejects.toMatchObject({ status: 410 });
  // A further downgrade keeps the picked room first.
  serve('acc_ana', { plan: 'solo', version: 3, limits: { owned_rooms: 1 } });
  expect((await push(svc, await notice('acc_ana', 3))).status).toBe(202);
  expect([roomOwner(svc.db, rooms[0]) ?? null, roomOwner(svc.db, rooms[2]) ?? null]).toEqual([null, 'acc_ana']);
  // Only the owner picks, and only rooms that are the account's or its person's.
  const bo = await person(svc);
  const theirs = await create(bo);
  expect((await accountCommand(svc, ana, 'account-keep-room', { roomId: theirs })).body.code).toBe('room-not-yours');
  expect((await accountCommand(svc, bo, 'account-keep-room', { roomId: rooms[2] })).body.code).toBe('account-not-linked');
});

test('rooms from before billing are adopted oldest first', async () => {
  const path = newPath();
  const before = new BrowserLobby(path, { origin, invites: 'off', now });
  let current = before;
  const ana = await client({ execute: (...args: Parameters<BrowserLobby['execute']>) => current.execute(...args) } as unknown as BrowserLobby, now);
  // Made a day apart, with ids that sort the other way round.
  const ids = ['ffffffff-0000-4000-8000-000000000001', '88888888-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000003'] as const;
  for (const id of ids) { await create(ana, id); clock.at += DAY; }
  before.close();
  const svc = service({ path });
  current = svc.lobby;
  serve('acc_ana', { plan: 'solo', limits: { owned_rooms: 1 } });
  expect((await signIn(svc, ana, 'acc_ana')).status).toBe(200);
  await until(() => roomOwner(svc.db, ids[0]) === 'acc_ana');
  expect(ids.map(id => roomOwner(svc.db, id) ?? null)).toEqual(['acc_ana', null, null]);
});

test('the operator listing shows a kept room as kept, and its real use as soon as it is opened again', async () => {
  const svc = service();
  const ana = await person(svc);
  await link(svc, ana, 'acc_ana');
  serve('acc_ana', { plan: 'solo' });
  const room = await create(ana);
  clock.at += 40 * DAY;
  await svc.billing.refresh('acc_ana');
  expect(svc.lobby.sweep()).toBe(0);
  const lines: string[] = [];
  roomsCli(['list'], svc.db, { idleDays: 30, print: line => lines.push(line), now: now() });
  expect(lines.find(line => line.startsWith(room))?.split('\t')[5]).toBe('kept by plan');
  // A restart, then a member opens the room: its use is written over the moved-up activity at once.
  const restarted = service({ path: svc.path });
  clock.at += 10 * 60_000;
  await restarted.lobby.execute(await ana.signed('status', room, { session: ana.session }));
  expect(listRooms(restarted.db, now()).find(r => r.id === room)?.lastActiveAt).toBe(now());
});

test('an inline fetch waits out billing\'s rate limit like the pass does', async () => {
  const svc = service();
  const ana = await person(svc);
  await link(svc, ana, 'acc_ana');
  hooks.read = () => new Response('slow down', { status: 429, headers: { 'retry-after': '600' } });
  for (let i = 0; i < 5; i++) await create(ana);
  expect(fetched.length).toBe(1);
  expect(await svc.billing.refreshDue()).toBe(0);
  expect(fetched.length).toBe(1);
});

test("a room moved to another account isn't reclaimed by its creator when that account lets it go", async () => {
  const svc = service();
  const ana = await person(svc), bo = await person(svc);
  await link(svc, ana, 'acc_ana');
  await link(svc, bo, 'acc_bo');
  serve('acc_ana', { plan: 'solo' });
  serve('acc_bo', { plan: 'solo' });
  await svc.billing.refresh('acc_ana');
  await svc.billing.refresh('acc_bo');
  const room = await create(ana);
  // The operator moves Ana's room to Bo's account: the claim to it moves too.
  billingCli(['transfer-owner', room, 'acc_bo'], svc.db, () => {}, now());
  expect(svc.db.query('SELECT person, account FROM room_owners WHERE room_id=?').get(room)).toEqual({ person: await idOf(bo), account: 'acc_bo' });
  // Bo's plan shrinks to no rooms: the room goes back to waiting, as Bo's.
  serve('acc_bo', { plan: 'solo', version: 2, limits: { owned_rooms: 0 } });
  expect((await push(svc, await notice('acc_bo', 2))).status).toBe(202);
  expect(roomOwner(svc.db, room)).toBeUndefined();
  // Ana can neither pick it nor adopt it back; Bo can, once his plan has room.
  expect((await accountCommand(svc, ana, 'account-keep-room', { roomId: room })).body.code).toBe('room-not-yours');
  serve('acc_ana', { plan: 'solo', version: 2 });
  expect((await push(svc, await notice('acc_ana', 2))).status).toBe(202);
  expect(roomOwner(svc.db, room)).toBeUndefined();
  serve('acc_bo', { plan: 'solo', version: 3 });
  expect((await push(svc, await notice('acc_bo', 3))).status).toBe(202);
  expect(roomOwner(svc.db, room)).toBe('acc_bo');
});

test('swapping picks can\'t keep rooms nobody uses: a room let go again without use keeps its first deadline', async () => {
  const svc = service();
  const ana = await person(svc);
  await link(svc, ana, 'acc_ana');
  serve('acc_ana', { plan: 'workspace', limits: { workspace_people: null } });
  const kept = await create(ana);
  clock.at += 1000;
  const extra = await create(ana);
  // Down to one room: the second goes back to waiting, its 30 idle days counting from now.
  serve('acc_ana', { plan: 'solo', version: 2, limits: { owned_rooms: 1 } });
  expect((await push(svc, await notice('acc_ana', 2))).status).toBe(202);
  expect(roomOwner(svc.db, extra)).toBeUndefined();
  // Day 29: the owner picks it, and the other room is let go (for the first time: 30 days from now).
  clock.at += 29 * DAY;
  await svc.billing.refresh('acc_ana');
  expect((await accountCommand(svc, ana, 'account-keep-room', { roomId: extra })).body).toEqual({ kept: true, released: kept });
  expect(svc.lobby.sweep()).toBe(0);
  // Day 58: picking back again lets the second room go a second time with nobody having opened it: its deadline was
  // day 30, so it goes now.
  clock.at += 29 * DAY;
  await svc.billing.refresh('acc_ana');
  expect((await accountCommand(svc, ana, 'account-keep-room', { roomId: kept })).body).toEqual({ kept: true, released: extra });
  expect(svc.lobby.sweep()).toBe(1);
  await expect(ana.status(extra)).rejects.toMatchObject({ status: 410 });
});

test('a room opened between two lets-go gets a fresh 30 days the second time', async () => {
  const svc = service();
  const ana = await person(svc);
  await link(svc, ana, 'acc_ana');
  serve('acc_ana', { plan: 'workspace', limits: { workspace_people: null } });
  const kept = await create(ana);
  clock.at += 1000;
  const extra = await create(ana);
  serve('acc_ana', { plan: 'solo', version: 2, limits: { owned_rooms: 1 } });
  expect((await push(svc, await notice('acc_ana', 2))).status).toBe(202);
  clock.at += 29 * DAY;
  await svc.billing.refresh('acc_ana');
  await accountCommand(svc, ana, 'account-keep-room', { roomId: extra });
  // Someone opens the room before it is let go again.
  clock.at += 20 * DAY;
  await svc.billing.refresh('acc_ana');
  await ana.status(extra);
  clock.at += 9 * DAY;
  await svc.billing.refresh('acc_ana');
  await accountCommand(svc, ana, 'account-keep-room', { roomId: kept });
  expect(svc.lobby.sweep()).toBe(0);
  clock.at += 29 * DAY;
  await svc.billing.refresh('acc_ana');
  expect(svc.lobby.sweep()).toBe(0);
  clock.at += 2 * DAY;
  await svc.billing.refresh('acc_ana');
  expect(svc.lobby.sweep()).toBe(1);
});

test('a room let go stays the releasing account\'s: another account of its creator can\'t take it', async () => {
  const svc = service();
  const ana = await person(svc), bo = await person(svc);
  await link(svc, ana, 'acc_a');
  serve('acc_a', { plan: 'workspace', limits: { workspace_people: null } });
  const first = await create(ana);
  clock.at += 1000;
  const second = await create(ana);
  // Ana's browser moves to another account; account A is now Bo's.
  svc.db.query('DELETE FROM account_links').run();
  await link(svc, ana, 'acc_c');
  await link(svc, bo, 'acc_a');
  serve('acc_c', { plan: 'workspace', limits: { workspace_people: null } });
  await svc.billing.refresh('acc_c');
  // A downgrades: its second room waits for A, not for Ana's new account.
  serve('acc_a', { plan: 'solo', version: 2, limits: { owned_rooms: 1 } });
  expect((await push(svc, await notice('acc_a', 2))).status).toBe(202);
  serve('acc_c', { plan: 'workspace', version: 2, limits: { workspace_people: null } });
  expect((await push(svc, await notice('acc_c', 2))).status).toBe(202);
  expect([roomOwner(svc.db, first), roomOwner(svc.db, second) ?? null]).toEqual(['acc_a', null]);
  expect((await accountCommand(svc, ana, 'account-keep-room', { roomId: second })).body.code).toBe('room-not-yours');
  expect((await accountCommand(svc, bo, 'account-keep-room', { roomId: second })).body).toEqual({ kept: true, released: first });
});

test('a room moved to an account not signed in here is its own when that account lets it go and comes back', async () => {
  const svc = service();
  const ana = await person(svc), bo = await person(svc);
  await link(svc, ana, 'acc_ana');
  serve('acc_ana', { plan: 'solo' });
  await svc.billing.refresh('acc_ana');
  const room = await create(ana);
  // Moved to Bo's account before Bo ever signed in here.
  billingCli(['transfer-owner', room, 'acc_bo'], svc.db, () => {}, now());
  serve('acc_bo', { plan: 'solo', limits: { owned_rooms: 0 } });
  await svc.billing.refresh('acc_bo');
  expect(roomOwner(svc.db, room)).toBeUndefined();
  // Bo signs in and upgrades: the room he let go is his again.
  await link(svc, bo, 'acc_bo');
  serve('acc_bo', { plan: 'solo', version: 2 });
  expect((await push(svc, await notice('acc_bo', 2))).status).toBe(202);
  expect(roomOwner(svc.db, room)).toBe('acc_bo');
});

test('the operator listing counts a plan\'s own idle days', async () => {
  const svc = service();
  const ana = await person(svc);
  await link(svc, ana, 'acc_ana');
  serve('acc_ana', { plan: 'solo', limits: { room_idle_days: 90 } });
  const room = await create(ana);
  const lines: string[] = [];
  roomsCli(['list'], svc.db, { idleDays: 30, print: line => lines.push(line), now: now() });
  expect(lines.find(line => line.startsWith(room))?.split('\t')[5]).toBe(new Date(now() + 90 * DAY).toISOString());
  clock.at += 89 * DAY;
  await svc.billing.refresh('acc_ana');
  expect(svc.lobby.sweep()).toBe(0);
  clock.at += 2 * DAY;
  await svc.billing.refresh('acc_ana');
  expect(svc.lobby.sweep()).toBe(1);
});
