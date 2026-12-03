import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { adminApiTokenHashes, adminHandler, adminOrigin } from './admin';
import { admitBetaDevice } from './invites';
import { openAdmission } from './store';

const origin = 'https://meshrooms.example.ts.net:8443';
const token = 'control-plane-token-0123456789abcdef', next = 'control-plane-token-next-0123456789';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function api(hashes: string[] = [hash(token)]) {
  const db = openAdmission(':memory:'), log: Record<string, unknown>[] = [];
  let now = Date.now();
  const handle = adminHandler(db, { origin, apiTokenHashes: hashes, now: () => now, log: e => log.push(e as Record<string, unknown>) });
  const call = (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string>; address?: string } = {}) => handle(new Request(origin + path, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers: { host: new URL(origin).host, authorization: `Bearer ${token}`, ...(init.body === undefined ? {} : { 'content-type': 'application/json' }), ...init.headers },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  }), init.address ?? '127.0.0.1');
  return { db, log, call, advance: (ms: number) => { now += ms; } };
}

describe('the admin API', () => {
  test('only Tailscale Serve on this host reaches it, at its own Tailnet origin', async () => {
    expect(() => adminOrigin('https://meshrooms.wormdb.dev')).toThrow('Tailnet');
    expect(() => adminOrigin('http://machine.example.ts.net')).toThrow('Tailnet');
    const s = api();
    try {
      expect((await s.call('/api/state', { address: '100.64.1.2' })).status).toBe(403);
      expect((await s.call('/api/state', { headers: { host: 'meshrooms.wormdb.dev' } })).status).toBe(403);
      expect((await s.call('/api/state')).status).toBe(200);
    } finally { s.db.close(); }
  });

  test('a bearer works on the four routes, and the audit names the API and the operator', async () => {
    const s = api();
    try {
      admitBetaDevice(s.db, 'a'.repeat(64), 'a'.repeat(64), 1000);
      const operator = { 'x-operator': 'ops@example.com\u0007\n' };
      const minted = await s.call('/api/invites', { body: { uses: 2, days: 7, note: '<script>plain text</script>' }, headers: operator });
      expect(minted.status).toBe(201);
      const invite = await minted.json();
      expect(invite.code).toBeString();
      expect((await s.call('/api/invites', { body: { uses: 0, days: 7 } })).status).toBe(400);
      const stateResponse = await s.call('/api/state');
      expect(stateResponse.headers.get('cache-control')).toBe('no-store');
      const state = await stateResponse.json();
      expect(state.csrf).toBeUndefined();
      expect(state.invites).toHaveLength(1);
      expect(state.invites[0].remaining).toBe(2);
      expect(state.people).toHaveLength(1);
      expect(JSON.stringify(state)).not.toContain(invite.code);
      expect((await s.call(`/api/invites/${invite.id}/revoke`, { body: {}, headers: operator })).status).toBe(200);
      expect((await s.call(`/api/invites/${invite.id}/revoke`, { body: {} })).status).toBe(404);
      expect((await s.call('/api/people/revoke', { body: { person: 'a'.repeat(64) }, headers: operator })).status).toBe(200);
      expect((await s.call('/api/people/revoke', { body: { person: 'not a person!' } })).status).toBe(400);
      expect(s.log).toContainEqual(expect.objectContaining({ event: 'admin-invite-minted', id: invite.id, via: 'api', operator: 'ops@example.com' }));
      expect(s.log).toContainEqual(expect.objectContaining({ event: 'admin-invite-revoked', via: 'api', operator: 'ops@example.com' }));
      expect(s.log).toContainEqual(expect.objectContaining({ action: 'revoke-person', via: 'api', operator: 'ops@example.com' }));
      expect(JSON.stringify(s.log)).not.toContain(invite.code);
      expect(JSON.stringify(s.log)).not.toContain(token);
    } finally { s.db.close(); }
  });

  test('there is no panel: no page, sign-in, sign-out or session, and a browser is refused', async () => {
    const s = api();
    try {
      for (const path of ['/', '/admin.js', '/admin.css']) expect((await s.call(path)).status).toBe(404);
      const login = await s.call('/api/login', { body: { password: 'anything' } });
      expect(login.status).toBe(404);
      expect(login.headers.get('set-cookie')).toBeNull();
      expect((await s.call('/api/logout', { body: {} })).status).toBe(404);
      expect((await s.call('/api/state', { headers: { origin } })).status).toBe(403);
      expect((await s.call('/api/state', { headers: { 'sec-fetch-site': 'same-origin' } })).status).toBe(403);
      expect((await s.call('/api/state', { headers: { cookie: '__Host-meshrooms-admin=x' } })).status).toBe(403);
      expect((await s.call('/api/state', { method: 'DELETE' })).status).toBe(404);
    } finally { s.db.close(); }
  });

  test('a bearer is refused when wrong, short or rotated out; two tokens work at once', async () => {
    const rotated = api([hash(next)]);
    try {
      expect((await rotated.call('/api/state')).status).toBe(401);
      expect((await rotated.call('/api/state', { headers: { authorization: `Bearer ${next}` } })).status).toBe(200);
    } finally { rotated.db.close(); }
    const both = api([hash(token), hash(next)]);
    try {
      expect((await both.call('/api/state')).status).toBe(200);
      expect((await both.call('/api/state', { headers: { authorization: `Bearer ${next}` } })).status).toBe(200);
    } finally { both.db.close(); }
    const s = api();
    try {
      expect((await s.call('/api/state', { headers: { authorization: 'Bearer short' } })).status).toBe(401);
      expect((await s.call('/api/state', { headers: { authorization: 'Basic abc' } })).status).toBe(401);
      expect(s.log).toContainEqual(expect.objectContaining({ event: 'admin-api-refused', via: 'api' }));
    } finally { s.db.close(); }
  });

  test('failed bearers are rate-limited for a minute, and the service needs a valid hash to start', async () => {
    const s = api();
    try {
      for (let i = 0; i < 10; i++) expect((await s.call('/api/state', { headers: { authorization: `Bearer wrong-token-${i}-0123456789` } })).status).toBe(401);
      expect((await s.call('/api/state')).status).toBe(429);
      s.advance(61_000);
      expect((await s.call('/api/state')).status).toBe(200);
    } finally { s.db.close(); }
    const db = openAdmission(':memory:');
    try { expect(() => adminHandler(db, { origin, apiTokenHashes: [] })).toThrow('MESHROOMS_ADMIN_API_TOKEN_SHA256'); }
    finally { db.close(); }
    expect(adminApiTokenHashes(undefined)).toEqual([]);
    expect(adminApiTokenHashes(` ${hash('a').toUpperCase()} , ${hash('b')} `)).toEqual([hash('a'), hash('b')]);
    expect(() => adminApiTokenHashes('not-hex')).toThrow('MESHROOMS_ADMIN_API_TOKEN_SHA256');
    expect(() => adminApiTokenHashes([hash('a'), hash('b'), hash('c')].join(','))).toThrow('at most two');
  });
});
