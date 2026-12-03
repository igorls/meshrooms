import type { Database } from 'bun:sqlite';
import { createHash, timingSafeEqual } from 'node:crypto';
import { listBetaPeople, listInvites, mintInvite, revokeBetaPerson, revokeInvite } from './invites';
import { listRooms } from './store';

const sha = (value: string) => createHash('sha256').update(value).digest();
export function adminOrigin(value: string) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.ts.net') || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw new Error('MESHROOMS_ADMIN_ORIGIN must be an HTTPS Tailnet .ts.net origin.');
  return url.origin;
}

/**
 * `MESHROOMS_ADMIN_API_TOKEN_SHA256`: the SHA-256 (hex) of each token a server may call the admin API with, comma
 * separated, at most two so one can be replaced without downtime.
 */
export function adminApiTokenHashes(value: string | undefined): string[] {
  const hashes = (value ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  if (hashes.length > 2 || hashes.some(h => !/^[a-f0-9]{64}$/.test(h)))
    throw new Error('Set MESHROOMS_ADMIN_API_TOKEN_SHA256 to at most two SHA-256 hashes (hex), comma separated.');
  return hashes;
}

/**
 * The private admin API: separate loopback service, never mounted on the public coordinator or its Nginx routes.
 *
 * Its one client is a server: the BentoKit control plane's operator console, which is where people manage beta access.
 * It reaches this service only through Tailscale Serve on this host and sends `Authorization: Bearer <token>` with a
 * token whose hash is in `apiTokenHashes`. No browser is involved, so there is no page, cookie, CSRF or Origin; a
 * request that looks like a browser's is refused. `X-Operator` names who acts, for the audit log (it grants nothing).
 */
export function adminHandler(db: Database, options: { origin: string; apiTokenHashes: readonly string[]; now?: () => number; log?: (event: object) => void }) {
  const origin = adminOrigin(options.origin), host = new URL(origin).host;
  if (options.apiTokenHashes.length === 0) throw new Error('Set MESHROOMS_ADMIN_API_TOKEN_SHA256: the admin service has no other way in.');
  const now = options.now ?? Date.now;
  const apiTokens = options.apiTokenHashes.map(h => Buffer.from(h, 'hex'));
  /** Constant time across every configured hash. */
  const apiToken = (token: string) => { const digest = sha(token); let found = false; for (const h of apiTokens) if (timingSafeEqual(digest, h)) found = true; return found; };
  const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
  const json = (body: unknown, status = 200) => Response.json(body, { status, headers });
  type Actor = { operator?: string };
  const audit = (event: string, id: string | undefined, actor: Actor) => options.log?.({ time: new Date(now()).toISOString(), event, ...(id ? { id } : {}), via: 'api', ...actor });
  let failures = 0, windowAt = now();
  async function body(request: Request): Promise<Record<string, unknown>> {
    if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') throw new Error('Use JSON.');
    const reader = request.body?.getReader();
    if (!reader) throw new Error('Body required.');
    let size = 0; const chunks: Uint8Array[] = [];
    try { for (;;) { const part = await reader.read(); if (part.done) break; size += part.value.length; if (size > 4096) { await reader.cancel(); throw new Error('Request too large.'); } chunks.push(part.value); } }
    finally { reader.releaseLock(); }
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Use a JSON object.');
    return parsed;
  }
  async function operate(path: string, mutation: boolean, request: Request, actor: Actor): Promise<Response> {
    if (path === '/api/state' && !mutation) return json({ invites: listInvites(db), rooms: listRooms(db), people: listBetaPeople(db) });
    if (path === '/api/invites' && mutation) {
      const input = await body(request);
      if (typeof input.uses !== 'number' || typeof input.days !== 'number' || (input.note !== undefined && typeof input.note !== 'string')) return json({ error: 'Enter valid invite details.' }, 400);
      const invite = mintInvite(db, { uses: input.uses, days: input.days, note: input.note as string | undefined, now: now() });
      audit('admin-invite-minted', invite.id, actor); return json(invite, 201);
    }
    const revoke = /^\/api\/invites\/([a-f0-9]{8})\/revoke$/.exec(path);
    if (revoke && mutation) { const revoked = revokeInvite(db, revoke[1], now()); if (revoked) audit('admin-invite-revoked', revoke[1], actor); return json({ revoked }, revoked ? 200 : 404); }
    if (path === '/api/people/revoke' && mutation) {
      const input = await body(request);
      if (typeof input.person !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(input.person)) return json({ error: 'Enter a valid person ID.' }, 400);
      const removed = revokeBetaPerson(db, input.person);
      if (removed > 0) options.log?.({ time: new Date(now()).toISOString(), event: 'admin', action: 'revoke-person', person: input.person, removed, via: 'api', ...actor });
      return json({ revoked: removed > 0, removed }, removed > 0 ? 200 : 404);
    }
    return json({ error: 'Not found.' }, 404);
  }
  return async (request: Request, address: string): Promise<Response> => {
    // Tailscale Serve is the only network ingress. Even a Tailnet address cannot call this backend directly.
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address) || request.headers.get('host') !== host) return json({ error: 'Unavailable.' }, 403);
    // Anything a browser sends (Fetch Metadata, Origin, a cookie) marks a browser: refused, whatever else it carries.
    if (['sec-fetch-site', 'sec-fetch-mode', 'origin', 'cookie'].some(name => request.headers.has(name))) return json({ error: 'Manage beta access in the BentoKit control plane.' }, 403);
    const path = new URL(request.url).pathname;
    const mutation = request.method !== 'GET';
    if (mutation && request.method !== 'POST') return json({ error: 'Not found.' }, 404);
    if (now() - windowAt >= 60_000) { failures = 0; windowAt = now(); }
    if (failures >= 10) return json({ error: 'Too many failed attempts. Try again in a minute.' }, 429);
    const token = /^Bearer (\S{16,512})$/.exec(request.headers.get('authorization') ?? '')?.[1];
    if (!token || !apiToken(token)) { failures++; audit('admin-api-refused', undefined, {}); return json({ error: 'Unauthorized.' }, 401); }
    // Printable ASCII only, so the name can't forge or break a log line.
    const operator = (request.headers.get('x-operator') ?? '').replace(/[^\x20-\x7e]/g, '').trim().slice(0, 200);
    const actor: Actor = operator ? { operator } : {};
    try {
      return await operate(path, mutation, request, actor);
    } catch (error) {
      // Validation errors carry no credential or code; unexpected database failures stay out of the answer.
      if (error instanceof SyntaxError) return json({ error: 'Invalid JSON.' }, 400);
      const message = error instanceof Error ? error.message : '';
      if (/^(Give |Keep |Use |Body required|Request too large)/.test(message)) return json({ error: message }, 400);
      audit('admin-error', undefined, actor); return json({ error: 'The operation failed. Check the service log.' }, 500);
    }
  };
}
