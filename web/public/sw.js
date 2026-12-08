/**
 * Meshrooms Service Worker (E2EE-safe, deploy-safe).
 *
 * Security & privacy invariants:
 * - NEVER caches /api/*, /agent/*, /artifact-frame, /meshguard-web/*, /desktop/*, WebSockets, or non-GET requests.
 * - NEVER stores room URLs (/r/<uuid>), room state, keys, or user data in Cache Storage.
 * - Navigation requests (/rooms, /r/*, /devices) use network-first with a canonical /rooms app-shell fallback
 *   (preserving the matched CSP style nonce header + body attribute together).
 * - Content-hashed /assets/* use bounded cache-first; /icons/*.png use stale-while-revalidate.
 * - Update activation is user-controlled via { type: 'SKIP_WAITING' } so lazy chunks never break mid-session.
 * - Notifications are shown by the page through this worker's registration (platform/notifier.ts); nothing is pushed
 *   here. A click focuses a Meshrooms tab (the one already on that room first) and tells it where to go, or opens one.
 *   Only this app's own routes are ever opened: the path a notification carries is checked against APP_ROUTE_RE.
 */

const CACHE_PREFIX = 'meshrooms-pwa-';
const CACHE_VERSION = 'v1';
const SHELL_CACHE = `${CACHE_PREFIX}shell-${CACHE_VERSION}`;
const ASSET_CACHE = `${CACHE_PREFIX}assets-${CACHE_VERSION}`;
const SHELL_URL = '/rooms';
const MAX_ASSET_ENTRIES = 120;

const APP_ROUTE_RE = /^\/(?:rooms|devices|r\/[a-f0-9-]{36})$/;
const IMMUTABLE_ASSET_RE = /^\/assets\/[A-Za-z0-9._-]{1,200}$/;
const ICON_ASSET_RE = /^\/icons\/[A-Za-z0-9._-]{1,200}\.png$/;

function isBypassedPath(pathname) {
  return (
    pathname === '/api' ||
    pathname.startsWith('/api/') ||
    pathname === '/agent' ||
    pathname.startsWith('/agent/') ||
    pathname === '/artifact-frame' ||
    pathname.startsWith('/artifact-frame/') ||
    pathname.startsWith('/meshguard-web/') ||
    pathname.startsWith('/desktop/')
  );
}

async function trimCache(cache, maxEntries) {
  const keys = await cache.keys();
  const excess = keys.length - maxEntries;
  if (excess <= 0) return;
  for (let i = 0; i < excess; i++) {
    await cache.delete(keys[i]);
  }
}

async function networkFirstShell(request) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const response = await fetch(request);
    if (response && response.ok && response.type === 'basic') {
      await cache.put(SHELL_URL, response.clone());
      return response;
    }
    if (response && (response.status < 502 || response.status > 504)) {
      return response;
    }
    const cached = await cache.match(SHELL_URL);
    return cached || response;
  } catch (err) {
    const cached = await cache.match(SHELL_URL);
    if (cached) return cached;
    throw err;
  }
}

async function cacheFirstAsset(request) {
  const cache = await caches.open(ASSET_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response && response.ok && response.type === 'basic') {
    await cache.put(request, response.clone());
    await trimCache(cache, MAX_ASSET_ENTRIES);
  }
  return response;
}

async function staleWhileRevalidateIcon(request, event) {
  const cache = await caches.open(ASSET_CACHE);
  const cached = await cache.match(request);
  const networkPromise = fetch(request)
    .then(async (response) => {
      if (response && response.ok && response.type === 'basic') {
        await cache.put(request, response.clone());
      }
      return response;
    })
    .catch(() => undefined);

  if (event && typeof event.waitUntil === 'function') {
    event.waitUntil(networkPromise);
  }

  if (cached) {
    return cached;
  }
  const response = await networkPromise;
  if (response) return response;
  return fetch(request);
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) =>
        fetch(SHELL_URL, { credentials: 'same-origin' })
          .then((response) => {
            if (response && response.ok && response.type === 'basic') {
              return cache.put(SHELL_URL, response);
            }
            return undefined;
          })
          .catch(() => undefined)
      )
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter(
              (key) =>
                key.startsWith(CACHE_PREFIX) &&
                key !== SHELL_CACHE &&
                key !== ASSET_CACHE
            )
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('notificationclick', (event) => {
  const data = event.notification.data || {};
  const path = typeof data.path === 'string' && APP_ROUTE_RE.test(data.path) ? data.path : SHELL_URL;
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      const here = clients.filter((client) => new URL(client.url).origin === self.location.origin);
      const client = here.find((c) => new URL(c.url).pathname === path) || here.find((c) => c.focused) || here[0];
      if (!client) return self.clients.openWindow(path);
      client.postMessage({ type: 'NOTIFICATION_OPEN', path, target: data.target ?? null });
      return client.focus().catch(() => undefined);
    })
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  if (request.headers.get('upgrade')) return;
  if (isBypassedPath(url.pathname)) return;

  if (request.mode === 'navigate' && APP_ROUTE_RE.test(url.pathname)) {
    event.respondWith(networkFirstShell(request));
    return;
  }

  if (IMMUTABLE_ASSET_RE.test(url.pathname)) {
    event.respondWith(cacheFirstAsset(request));
    return;
  }

  if (ICON_ASSET_RE.test(url.pathname)) {
    event.respondWith(staleWhileRevalidateIcon(request, event));
  }
});
