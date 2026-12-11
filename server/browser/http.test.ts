import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testDirectory } from '../test-directory';
import { BrowserLobby } from './lobby';
import { browserHandler } from './http';
import { RelayService } from './relay';
import { currentProtocolHeader, client, testOrigin as origin } from './test-client';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function makeDist(indexHtml = '<!doctype html><html><head><title>Meshrooms</title></head><body><mr-root ngCspNonce="__MESHROOMS_CSP_NONCE__"></mr-root></body></html>') {
  const dir = testDirectory('browser-http');
  cleanups.push(dir.cleanup);
  const dist = join(dir.path, 'dist');
  mkdirSync(join(dist, 'assets'), { recursive: true });
  writeFileSync(join(dist, 'index.html'), indexHtml);
  writeFileSync(join(dist, 'assets', 'main-abc123.js'), 'console.log("main");');
  writeFileSync(join(dist, 'assets', 'styles-def456.css'), 'body { margin: 0; }');
  return { root: dir.path, dist };
}

test('hosted index.html injects a unique 16-byte CSP style nonce per response without ETag or Last-Modified, on /rooms, /devices, and /r/:id', async () => {
  const { dist } = makeDist();
  const relayOrigin = 'wss://relay.example';
  const lobby = new BrowserLobby(':memory:', { origin, relayUrl: `${relayOrigin}/api/relay/v1`, relayEnabled: true });
  cleanups.push(() => lobby.close());
  const handle = browserHandler(lobby, origin, dist, { log: () => {} });

  const room = crypto.randomUUID();
  const nonces = new Set<string>();
  for (const path of ['/rooms', '/devices', `/r/${room}`]) {
    const res = await handle(new Request(`${origin}${path}`));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('etag')).toBeNull();
    expect(res.headers.get('last-modified')).toBeNull();
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const csp = res.headers.get('content-security-policy')!;
    const match = /style-src 'self' 'nonce-([^']+)'/.exec(csp);
    expect(match).not.toBeNull();
    const nonce = match![1];
    expect(Buffer.from(nonce, 'base64').length).toBe(16);
    // Pinned whole: its own origin, blob: (bytes this browser already holds, read for agent cards), its socket and the relay. Nothing wider.
    expect(/(?:^|; )(connect-src [^;]*)/.exec(csp)?.[1]).toBe(`connect-src 'self' blob: ${origin.replace(/^http/, 'ws')} ${relayOrigin}`);
    // Pinned: without it a sandboxed card could navigate its own frame to another site (web/e2e/specs/room/card-navigation.spec.ts).
    expect(/(?:^|; )(frame-src [^;]*)/.exec(csp)?.[1]).toBe(`frame-src ${origin}/artifact-frame`);
    nonces.add(nonce);
    const html = await res.text();
    expect(html).toContain(`ngCspNonce="${nonce}"`);
    expect(html).not.toContain('__MESHROOMS_CSP_NONCE__');
  }
  expect(nonces.size).toBe(3);

  // HEAD requests also emit the nonce CSP without validators.
  const head = await handle(new Request(`${origin}/devices`, { method: 'HEAD' }));
  expect(head.status).toBe(200);
  expect(head.headers.get('cache-control')).toBe('no-store');
  expect(head.headers.get('etag')).toBeNull();
  expect(head.headers.get('last-modified')).toBeNull();
  expect(head.headers.get('content-security-policy')).toMatch(/style-src 'self' 'nonce-[^']+'/);
  expect(await head.text()).toBe('');
});

test('hosted /assets/* uses immutable caching and keeps the full CSP (including connect-src) unchanged', async () => {
  const { dist } = makeDist();
  const relayOrigin = 'wss://relay.example';
  const lobby = new BrowserLobby(':memory:', { origin, relayUrl: `${relayOrigin}/api/relay/v1`, relayEnabled: true });
  cleanups.push(() => lobby.close());
  const handle = browserHandler(lobby, origin, dist, { log: () => {} });

  const js = await handle(new Request(`${origin}/assets/main-abc123.js`));
  expect(js.status).toBe(200);
  expect(js.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
  const csp = js.headers.get('content-security-policy')!;
  expect(csp).toContain("style-src 'self';");
  expect(csp).not.toContain('nonce-');
  // Pinned whole: its own origin, blob: (bytes this browser already holds, read for agent cards), its socket and the relay. Nothing wider.
  expect(/(?:^|; )(connect-src [^;]*)/.exec(csp)?.[1]).toBe(`connect-src 'self' blob: ${origin.replace(/^http/, 'ws')} ${relayOrigin}`);
  // Pinned: without it a sandboxed card could navigate its own frame to another site (web/e2e/specs/room/card-navigation.spec.ts).
  expect(/(?:^|; )(frame-src [^;]*)/.exec(csp)?.[1]).toBe(`frame-src ${origin}/artifact-frame`);
  expect(await js.text()).toBe('console.log("main");');

  const css = await handle(new Request(`${origin}/assets/styles-def456.css`));
  expect(css.status).toBe(200);
  expect(css.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
});

test('Decision D5: /assets/* falls back to MESHROOMS_ASSET_FALLBACK_DIR on misses without falling back for index.html or escapes', async () => {
  const { root, dist } = makeDist();
  const pool = join(root, 'asset-pool');
  mkdirSync(pool, { recursive: true });
  writeFileSync(join(pool, 'old-chunk-999.js'), 'console.log("from-pool");');
  writeFileSync(join(pool, 'main-abc123.js'), 'console.log("stale-pool");');
  writeFileSync(join(pool, 'index.html'), '<html>from-pool</html>');

  const lobby = new BrowserLobby(':memory:', { origin });
  cleanups.push(() => lobby.close());

  // Option-configured fallback dir.
  const handle = browserHandler(lobby, origin, dist, { assetFallbackDir: pool, log: () => {} });
  const fallback = await handle(new Request(`${origin}/assets/old-chunk-999.js`));
  expect(fallback.status).toBe(200);
  expect(fallback.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
  expect(fallback.headers.get('content-security-policy')).toContain("style-src 'self';");
  expect(await fallback.text()).toBe('console.log("from-pool");');

  // Live release asset takes precedence over the fallback pool.
  const current = await handle(new Request(`${origin}/assets/main-abc123.js`));
  expect(current.status).toBe(200);
  expect(await current.text()).toBe('console.log("main");');

  // Missing asset everywhere -> 404 with code; invalid paths -> 404.
  const missing = await handle(new Request(`${origin}/assets/never-existed.js`));
  expect(missing.status).toBe(404);
  expect(await missing.json()).toMatchObject({ code: 'ui-not-built' });
  expect((await handle(new Request(`${origin}/assets/..`))).status).toBe(404);

  // Route index.html never falls back to the asset pool when missing from distDir.
  const emptyDist = join(root, 'empty-dist');
  mkdirSync(emptyDist, { recursive: true });
  const emptyHandle = browserHandler(lobby, origin, emptyDist, { assetFallbackDir: pool, log: () => {} });
  expect((await emptyHandle(new Request(`${origin}/rooms`))).status).toBe(404);

  // Also works via MESHROOMS_ASSET_FALLBACK_DIR env var when option is omitted.
  const prevEnv = process.env.MESHROOMS_ASSET_FALLBACK_DIR;
  process.env.MESHROOMS_ASSET_FALLBACK_DIR = pool;
  cleanups.push(() => {
    if (prevEnv === undefined) delete process.env.MESHROOMS_ASSET_FALLBACK_DIR;
    else process.env.MESHROOMS_ASSET_FALLBACK_DIR = prevEnv;
  });
  const envHandle = browserHandler(lobby, origin, dist, { log: () => {} });
  const envRes = await envHandle(new Request(`${origin}/assets/old-chunk-999.js`));
  expect(envRes.status).toBe(200);
  expect(await envRes.text()).toBe('console.log("from-pool");');
});

test('Decision D7: all coordinator HTTP JSON error responses carry a stable machine-readable code', async () => {
  const { dist } = makeDist();
  const lobby = new BrowserLobby(':memory:', { origin, invites: 'required' });
  const relay = new RelayService({ lobby });
  cleanups.push(() => { relay.close(); lobby.close(); });

  const assertError = async (res: Response, expectedStatus: number, expectedCode?: string) => {
    expect(res.status).toBe(expectedStatus);
    const body = await res.json() as { error?: unknown; code?: unknown };
    expect(typeof body.error).toBe('string');
    expect((body.error as string).length).toBeGreaterThan(0);
    expect(typeof body.code).toBe('string');
    expect(body.code).toMatch(/^[a-z0-9-]+$/);
    if (expectedCode) expect(body.code).toBe(expectedCode);
    return body;
  };

  const handle = browserHandler(lobby, origin, dist, { apiLimit: 50, createLimit: 1, relay, log: () => {} });
  await assertError(await handle(new Request(`${origin}/rooms`, { headers: { Host: 'wrong.example' } })), 403, 'unexpected-host');
  await assertError(await handle(new Request(`${origin}/rooms`, { headers: { Origin: 'https://wrong.example' } })), 403, 'unexpected-origin');
  await assertError(await handle(new Request(`${origin}/api/lobby`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'text/plain' }, body: '{}' })), 403, 'forbidden-request');
  await assertError(await handle(new Request(`${origin}/api/lobby`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...currentProtocolHeader } })), 400, 'body-required');
  await assertError(await handle(new Request(`${origin}/api/lobby`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...currentProtocolHeader }, body: 'bad-json' })), 400, 'invalid-json');
  await assertError(await handle(new Request(`${origin}/api/lobby`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...currentProtocolHeader }, body: ' '.repeat(25_000) })), 413, 'request-too-large');
  await assertError(await handle(new Request(`${origin}/api/lobby`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...currentProtocolHeader }, body: JSON.stringify({ command: { origin: 'https://other.example' } }) })), 400, 'invalid-request');
  await assertError(await handle(new Request(`${origin}/api/lobby/unknown`)), 404, 'not-found');
  await assertError(await handle(new Request(`${origin}/api/lobby/rooms/${crypto.randomUUID()}`)), 404, 'room-not-found');
  await assertError(await handle(new Request(`${origin}/api/relay/v1`)), 426, 'upgrade-required');
  await assertError(await handle(new Request(`${origin}/api/control/v1`)), 404, 'not-found');
  await assertError(await handle(new Request(`${origin}/api/relay/v1/open`, { method: 'GET' })), 405, 'method-not-allowed');
  await assertError(await handle(new Request(`${origin}/agent/meshrooms-agent.js`)), 404, 'agent-bridge-unavailable');
  await assertError(await handle(new Request(`${origin}/rooms`, { method: 'DELETE' })), 405, 'method-not-allowed');
  await assertError(await handle(new Request(`${origin}/nonexistent`)), 404, 'not-found');

  // Relay disabled -> relay-disabled; LobbyError without explicit code gets mapped.
  const noRelay = browserHandler(lobby, origin, dist, { apiLimit: 2, log: () => {} });
  await assertError(await noRelay(new Request(`${origin}/api/relay/v1`)), 404, 'relay-disabled');
  const host = await client(lobby);
  const badCreate = await host.signed('create', crypto.randomUUID(), { title: 'Test', name: 'Alex', label: 'Desktop' });
  await assertError(await noRelay(new Request(`${origin}/api/lobby`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...currentProtocolHeader }, body: JSON.stringify(badCreate) })), 403, 'invite-required');
  // Exhaust apiLimit=2 (badCreate used 1, next lookup uses 2) -> 3rd request hits rate-limited.
  await assertError(await noRelay(new Request(`${origin}/api/lobby/rooms/${crypto.randomUUID()}`)), 404, 'room-not-found');
  await assertError(await noRelay(new Request(`${origin}/api/lobby/rooms/${crypto.randomUUID()}`)), 429, 'rate-limited');

  // Unexpected error -> 500 internal-error.
  const broken = browserHandler({ ...lobby, inviteRequired: false, execute: async () => { throw new Error('boom'); } } as unknown as BrowserLobby, origin, dist, { log: () => {} });
  await assertError(await broken(new Request(`${origin}/api/lobby`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...currentProtocolHeader }, body: JSON.stringify(badCreate) })), 500, 'internal-error');
});

test('GET and HEAD /artifact-frame serve the dedicated sandboxed HTML artifact host shell with independent HTTP CSP', async () => {
  const { dist } = makeDist();
  const lobby = new BrowserLobby(':memory:', { origin });
  cleanups.push(() => lobby.close());
  const handle = browserHandler(lobby, origin, dist, { log: () => {} });

  const res = await handle(new Request(`${origin}/artifact-frame`));
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
  expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN');
  expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  // Sent, but nothing rests on it: a framed document's own link hints still reach outside hosts (artifact-frame.ts).
  expect(res.headers.get('x-dns-prefetch-control')).toBe('off');
  // A framed document may load the shell and nothing else from this origin.
  for (const dest of ['iframe', 'frame', 'embed', 'object']) {
    expect((await handle(new Request(`${origin}/api/lobby/health`, { headers: { 'Sec-Fetch-Dest': dest } }))).status, dest).toBe(403);
    expect((await handle(new Request(`${origin}/`, { headers: { 'Sec-Fetch-Dest': dest } }))).status, dest).toBe(403);
    expect((await handle(new Request(`${origin}/artifact-frame?next=/api`, { headers: { 'Sec-Fetch-Dest': dest } }))).status, dest).toBe(403);
    // The page policy reads an escaped path as the shell's; the server does not.
    expect((await handle(new Request(`${origin}/artifact-fram%65`, { headers: { 'Sec-Fetch-Dest': dest } }))).status, dest).toBe(403);
    expect((await handle(new Request(`${origin}/artifact-frame`, { headers: { 'Sec-Fetch-Dest': dest } }))).status, dest).toBe(200);
  }

  const csp = res.headers.get('content-security-policy')!;
  expect(csp).toContain('sandbox allow-scripts');
  expect(csp).not.toContain('allow-same-origin');
  expect(csp).toContain("script-src 'unsafe-inline'");
  expect(csp).toContain("style-src 'unsafe-inline'");
  expect(csp).toContain("connect-src 'none'");
  expect(csp).toContain("frame-ancestors 'self'");
  const html = await res.text();
  expect(html).toContain('host-ready');
  expect(html).toContain('document.write');

  const head = await handle(new Request(`${origin}/artifact-frame`, { method: 'HEAD' }));
  expect(head.status).toBe(200);
  expect(head.headers.get('x-frame-options')).toBe('SAMEORIGIN');
  expect(head.headers.get('content-security-policy')).toBe(csp);
  expect(await head.text()).toBe('');
});

test('HTTP lobby error mapping handles room title validation, unchanged person name, and member-not-found', async () => {
  const { dist } = makeDist();
  const lobby = new BrowserLobby(':memory:', { origin });
  cleanups.push(() => lobby.close());
  const handle = browserHandler(lobby, origin, dist, { apiLimit: 50, log: () => {} });

  const post = async (signed: unknown) =>
    handle(new Request(`${origin}/api/lobby`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...currentProtocolHeader }, body: JSON.stringify(signed) }));

  const host = await client(lobby);
  const room = crypto.randomUUID();
  expect((await post(await host.signed('create', room, { title: 'Room', name: 'Alex', label: 'Desktop' }))).status).toBe(200);
  const status = await (await post(await host.signed('status', room, { session: host.session }))).json() as { memberId: string };

  const blankTitle = await post(await host.signed('settings', room, { title: '   ' }));
  expect(blankTitle.status).toBe(400);
  expect(await blankTitle.json()).toMatchObject({ code: 'invalid-name' });

  const sameName = await post(await host.signed('rename', room, { memberId: status.memberId, name: 'Alex' }));
  expect(sameName.status).toBe(400);
  expect(await sameName.json()).toMatchObject({ code: 'name-unchanged' });

  const missingMember = await post(await host.signed('rename', room, { memberId: crypto.randomUUID(), name: 'Other' }));
  expect(missingMember.status).toBe(404);
  expect(await missingMember.json()).toMatchObject({ code: 'member-not-found' });
});

test('hosted PWA assets (/manifest.webmanifest, /sw.js, /icons/*) and CSP headers are served safely', async () => {
  const { dist } = makeDist();
  mkdirSync(join(dist, 'icons'), { recursive: true });
  writeFileSync(join(dist, 'manifest.webmanifest'), JSON.stringify({ id: '/rooms', name: 'Meshrooms' }));
  writeFileSync(join(dist, 'sw.js'), 'self.addEventListener("install", () => {});');
  writeFileSync(join(dist, 'icons', 'icon-192.png'), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  const lobby = new BrowserLobby(':memory:', { origin });
  cleanups.push(() => lobby.close());
  const handle = browserHandler(lobby, origin, dist, { log: () => {} });

  // App HTML CSP permits worker-src 'self' and manifest-src 'self'.
  const page = await handle(new Request(`${origin}/rooms`));
  expect(page.status).toBe(200);
  const pageCsp = page.headers.get('content-security-policy')!;
  expect(pageCsp).toContain("worker-src 'self'");
  expect(pageCsp).toContain("manifest-src 'self'");

  // /manifest.webmanifest
  const manifest = await handle(new Request(`${origin}/manifest.webmanifest`));
  expect(manifest.status).toBe(200);
  expect(manifest.headers.get('content-type')).toBe('application/manifest+json; charset=utf-8');
  expect(manifest.headers.get('cache-control')).toBe('no-cache');
  expect(await manifest.json()).toEqual({ id: '/rooms', name: 'Meshrooms' });
  const manifestHead = await handle(new Request(`${origin}/manifest.webmanifest`, { method: 'HEAD' }));
  expect(manifestHead.status).toBe(200);
  expect(await manifestHead.text()).toBe('');

  // /sw.js
  const sw = await handle(new Request(`${origin}/sw.js`));
  expect(sw.status).toBe(200);
  expect(sw.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
  expect(sw.headers.get('cache-control')).toBe('no-cache');
  expect(sw.headers.get('service-worker-allowed')).toBe('/');
  expect(await sw.text()).toContain('install');
  const swHead = await handle(new Request(`${origin}/sw.js`, { method: 'HEAD' }));
  expect(swHead.status).toBe(200);
  expect(swHead.headers.get('service-worker-allowed')).toBe('/');
  expect(await swHead.text()).toBe('');

  // /icons/*
  const icon = await handle(new Request(`${origin}/icons/icon-192.png`));
  expect(icon.status).toBe(200);
  expect(icon.headers.get('content-type')).toBe('image/png');
  expect(icon.headers.get('cache-control')).toBe('public, max-age=86400');
  expect(new Uint8Array(await icon.arrayBuffer()).slice(0, 4)).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));

  // Missing or invalid icon paths
  expect((await handle(new Request(`${origin}/icons/missing.png`))).status).toBe(404);
  expect((await handle(new Request(`${origin}/icons/evil.js`))).status).toBe(404);
  expect((await handle(new Request(`${origin}/icons/..`))).status).toBe(404);
});

test('trailing slash on main app routes redirects (308) to the canonical path with query preserved', async () => {
  const { dist } = makeDist();
  const lobby = new BrowserLobby(':memory:', { origin });
  cleanups.push(() => lobby.close());
  const handle = browserHandler(lobby, origin, dist, { log: () => {} });

  const room = crypto.randomUUID();
  for (const [withSlash, canonical] of [
    ['/rooms/', '/rooms'],
    ['/devices/', '/devices'],
    [`/r/${room}/`, `/r/${room}`],
    ['/rooms/?tab=recent', '/rooms?tab=recent'],
    [`/r/${room}/?foo=bar`, `/r/${room}?foo=bar`],
  ] as const) {
    const res = await handle(new Request(`${origin}${withSlash}`));
    expect(res.status).toBe(308);
    expect(res.headers.get('location')).toBe(canonical);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(await res.text()).toBe('');
  }

  // HEAD also receives 308 with Location and empty body.
  const head = await handle(new Request(`${origin}/rooms/`, { method: 'HEAD' }));
  expect(head.status).toBe(308);
  expect(head.headers.get('location')).toBe('/rooms');
  expect(await head.text()).toBe('');

  // Non-app or malformed trailing-slash paths still return JSON 404, and host/method guards still apply.
  for (const bad of ['/rooms//', '/devices//', '/r/not-a-uuid/', '/unknown/']) {
    const res = await handle(new Request(`${origin}${bad}`));
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'not-found' });
  }
  const wrongHost = await handle(new Request(`${origin}/rooms/`, { headers: { Host: 'wrong.example' } }));
  expect(wrongHost.status).toBe(403);
  expect(await wrongHost.json()).toMatchObject({ code: 'unexpected-host' });
  const badMethod = await handle(new Request(`${origin}/rooms/`, { method: 'POST' }));
  expect(badMethod.status).toBe(405);
  expect(await badMethod.json()).toMatchObject({ code: 'method-not-allowed' });
});
