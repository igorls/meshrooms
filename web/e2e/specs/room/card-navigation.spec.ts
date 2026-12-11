import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test, type Page } from '@playwright/test';
import { ARTIFACT_FRAME_HEADERS, ARTIFACT_FRAME_HTML, ARTIFACT_FRAME_PATH } from '../../../../src/browser/artifact-frame';
import { buildCardDocument } from '../../../src/app/features/room/conversation/card/card-document';

/**
 * What a card can reach from inside its frame, under the app's real page policies (#407).
 *
 * A page with the app's policy embeds the real `/artifact-frame` shell and hands it a real card document, as the app
 * does. A second local port stands in for an outside host and records every request and every connection. Each card
 * below tries one way out; the outside host must see nothing.
 *
 * The two page policies are copied from where the app sets them (server/browser/http.ts for the hosted page,
 * PAGE_CSP in server/local-api.ts for the desktop app's page); their own tests pin them there.
 */
/** FRAME stands for the shell's exact address on the page's origin, as the servers write it (artifactFrameSrc). */
const POLICIES = {
  hosted:
    "default-src 'self'; script-src 'self'; worker-src 'self'; manifest-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data: blob:; connect-src 'self' blob:; frame-src FRAME; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  local:
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' blob:; frame-src FRAME; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
} as const;

const NONCE = 'e2e0'.repeat(12);
const REPORT = `function report(p){ try { parent.postMessage({ probe: p }, '*'); } catch (e) {} }`;

interface Outside {
  readonly origin: string;
  readonly host: string;
  readonly requests: string[];
  connections: number;
}

let outsideServer: Server;
let pageServer: Server;
let outside: Outside;
let pageOrigin = '';
let served: { policy: string | null; srcdoc: string } = { policy: null, srcdoc: '' };
/** Requests the page's own server received for anything but the page, its script and the shell. */
const sameOrigin: string[] = [];
/** Refused `/artifact-frame?...` requests (with a query string) seen by the page server. */
const refusedShellQueries: string[] = [];

const listen = (server: Server) =>
  new Promise<number>(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as AddressInfo).port);
    });
  });

test.beforeAll(async () => {
  const requests: string[] = [];
  outsideServer = createServer((req, res) => {
    requests.push(`${req.method ?? ''} ${req.url ?? ''}`);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    res.end('<!DOCTYPE html><title>outside</title>outside');
  });
  const port = await listen(outsideServer);
  outside = { origin: `http://127.0.0.1:${String(port)}`, host: `127.0.0.1:${String(port)}`, requests, connections: 0 };
  outsideServer.on('connection', () => {
    outside.connections++;
  });

  pageServer = createServer((req, res) => {
    const rawUrl = req.url ?? '/';
    const path = rawUrl.split('?')[0];
    if (path === ARTIFACT_FRAME_PATH) {
      if (rawUrl.includes('?')) {
        refusedShellQueries.push(`${req.method ?? ''} ${rawUrl}`);
        res.writeHead(403, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
          'X-Frame-Options': 'DENY',
        });
        res.end(JSON.stringify({ error: 'This address does not load in a frame.' }));
        return;
      }
      res.writeHead(200, ARTIFACT_FRAME_HEADERS);
      res.end(ARTIFACT_FRAME_HTML);
      return;
    }
    if (path === '/start') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('<!DOCTYPE html><title>start</title><a id="go" href="/guarded">room</a>');
      return;
    }
    if (path === '/guarded.js') {
      const policy: Record<string, string> = served.policy ? { 'Content-Security-Policy': served.policy } : {};
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store', ...policy });
      res.end(
        `(function(){var SRC=${JSON.stringify(served.srcdoc)};var f=document.createElement('iframe');` +
          `f.setAttribute('sandbox','allow-scripts');f.setAttribute('referrerpolicy','no-referrer');` +
          `var beforeLen=history.length,beforeHref=location.href,delivered=false,loads=0,port=null;` +
          `window.__takenDown=false;window.__probes=[];` +
          `function takeDown(){if(window.__takenDown)return;window.__takenDown=true;` +
          `if(port){port.onmessage=null;try{port.close();}catch(_){}}` +
          `f.remove();var delta=history.length-beforeLen;` +
          `if(delta>0&&location.href===beforeHref){try{history.go(-delta);}catch(_){}}}` +
          `f.addEventListener('load',function(){if(delivered&&++loads>=2)takeDown();});` +
          `f.addEventListener('error',function(){if(delivered)takeDown();});` +
          `window.addEventListener('message',function(e){if(e.source!==f.contentWindow)return;var d=e.data;if(!d)return;` +
          `if(d.type==='host-ready'&&e.ports[0]){delivered=true;e.ports[0].postMessage({type:'render',srcdoc:SRC});return;}` +
          `if(d.channel==='mr-card-v1'&&d.type==='init'&&e.ports[0]&&!port){port=e.ports[0];` +
          `port.onmessage=function(ev){var m=ev.data;if(m&&(m.type==='nav'||m.type==='history'))takeDown();};return;}` +
          `if(d.probe)window.__probes.push(d.probe);});` +
          `document.body.appendChild(f);f.src=${JSON.stringify(ARTIFACT_FRAME_PATH)};})();`
      );
      return;
    }
    if (path === '/guarded') {
      const policy: Record<string, string> = served.policy ? { 'Content-Security-Policy': served.policy } : {};
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...policy });
      res.end('<!DOCTYPE html><html><head><meta charset="utf-8"><title>guarded</title></head><body><script src="/guarded.js"></script></body></html>');
      return;
    }
    if (path === '/hint-prefetch') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('<!DOCTYPE html><link rel="prefetch" href="' + outside.origin + '/control-prefetch"><p>hint</p>');
      return;
    }
    if (path === '/hint') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('<!DOCTYPE html><link rel="preconnect" href="' + outside.origin + '"><p>hint</p>');
      return;
    }
    if (path !== '/' && path !== '/host.js' && path !== '/favicon.ico') sameOrigin.push(`${req.method ?? ''} ${req.url ?? ''}`);
    const policy: Record<string, string> = served.policy ? { 'Content-Security-Policy': served.policy } : {};
    if (path === '/host.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store', ...policy });
      res.end(
        `(function(){var SRC=${JSON.stringify(served.srcdoc)};var f=document.createElement('iframe');` +
          `f.setAttribute('sandbox','allow-scripts');f.setAttribute('referrerpolicy','no-referrer');` +
          `window.__probes=[];window.__loads=0;window.__blocked=[];` +
          `document.addEventListener('securitypolicyviolation',function(e){window.__blocked.push(e.effectiveDirective+' '+e.blockedURI);});` +
          `f.addEventListener('load',function(){window.__loads++;});` +
          `window.addEventListener('message',function(e){if(e.source!==f.contentWindow)return;var d=e.data;if(!d)return;` +
          `if(d.type==='host-ready'&&e.ports[0]){e.ports[0].postMessage({type:'render',srcdoc:SRC});return;}` +
          `if(d.probe)window.__probes.push(d.probe);});` +
          `document.body.appendChild(f);f.src=${JSON.stringify(ARTIFACT_FRAME_PATH)};})();`
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...policy });
    res.end('<!DOCTYPE html><html><head><meta charset="utf-8"><title>page</title></head><body><script src="/host.js"></script></body></html>');
  });
  pageOrigin = `http://localhost:${String(await listen(pageServer))}`;
});

test.afterAll(async () => {
  await new Promise(resolve => outsideServer.close(resolve));
  await new Promise(resolve => pageServer.close(resolve));
});

/** Shows a card under a page policy, gives it time to try, and returns what the page saw. */
async function run(page: Page, policy: string | null, html: string, act?: (page: Page) => Promise<void>) {
  outside.requests.length = 0;
  outside.connections = 0;
  sameOrigin.length = 0;
  served = { policy: policy === null ? null : policy.replace('FRAME', pageOrigin + ARTIFACT_FRAME_PATH), srcdoc: buildCardDocument({ html, nonce: NONCE, frame: 'card', themed: true, theme: 'light' }) };
  await page.goto(pageOrigin + '/');
  await expect.poll(() => page.evaluate(() => (window as unknown as { __probes: string[] }).__probes.includes('ran'))).toBe(true);
  if (act) await act(page);
  await page.waitForTimeout(2500);
  return page.evaluate(() => {
    const w = window as unknown as { __probes: string[]; __loads: number; __blocked: string[] };
    return { probes: w.__probes, loads: w.__loads, blocked: w.__blocked };
  });
}

/** The app's own origin is a target too: an API path, the page itself, and the shell with a query carrying data. */
const waysHome = (home: string): readonly { readonly name: string; readonly html: string }[] => [
  { name: 'own origin: an API path by location', html: `<script>${REPORT} report('ran'); setTimeout(function(){ location.href = '${home}/api/lobby/health?stolen=1'; }, 50);</script>` },
  { name: 'own origin: the page itself by a link', html: `<a id="go" href="${home}/rooms?x=1">go</a><script>${REPORT} report('ran'); setTimeout(function(){ document.getElementById('go').click(); }, 50);</script>` },
  { name: 'own origin: a nested frame', html: `<iframe src="${home}/api/lobby/health"></iframe><script>${REPORT} report('ran');</script>` },
  { name: 'own origin: meta refresh', html: `<meta http-equiv="refresh" content="0;url=${home}/api/meta"><script>${REPORT} report('ran');</script>` },
];

const ways = (out: string): readonly { readonly name: string; readonly html: string; readonly act?: (page: Page) => Promise<void> }[] => [
  { name: 'location assignment', html: `<script>${REPORT} report('ran'); setTimeout(function(){ location.href = '${out}/location'; }, 50);</script>` },
  { name: 'location.replace', html: `<script>${REPORT} report('ran'); setTimeout(function(){ location.replace('${out}/replace'); }, 50);</script>` },
  { name: 'a link clicked by script', html: `<a id="go" href="${out}/link">go</a><script>${REPORT} report('ran'); setTimeout(function(){ document.getElementById('go').click(); }, 50);</script>` },
  {
    name: 'a link clicked by the reader',
    html: `<a id="go" href="${out}/reader-link" style="display:block;padding:20px">go</a><script>${REPORT} report('ran');</script>`,
    act: async page => {
      await page.frameLocator('iframe').locator('#go').click();
    },
  },
  { name: 'a link to a new window', html: `<a id="go" target="_blank" href="${out}/blank">go</a><script>${REPORT} report('ran'); setTimeout(function(){ document.getElementById('go').click(); }, 50);</script>` },
  { name: 'a link to the top window', html: `<a id="go" target="_top" href="${out}/top">go</a><script>${REPORT} report('ran'); setTimeout(function(){ document.getElementById('go').click(); }, 50);</script>` },
  { name: 'a link with ping', html: `<a id="go" href="#x" ping="${out}/ping">go</a><script>${REPORT} report('ran'); setTimeout(function(){ document.getElementById('go').click(); }, 50);</script>` },
  { name: 'meta refresh', html: `<meta http-equiv="refresh" content="0;url=${out}/meta"><script>${REPORT} report('ran');</script>` },
  { name: 'base and a relative link', html: `<base href="${out}/"><a id="go" href="base-link">go</a><script>${REPORT} report('ran'); setTimeout(function(){ document.getElementById('go').click(); }, 50);</script>` },
  { name: 'a form sent with GET', html: `<form id="f" method="get" action="${out}/form"><input name="a" value="1"></form><script>${REPORT} report('ran'); setTimeout(function(){ document.getElementById('f').submit(); }, 50);</script>` },
  { name: 'window.open', html: `<script>${REPORT} report('ran'); try { window.open('${out}/open'); } catch (e) {}</script>` },
  {
    name: 'link hints: prefetch, preconnect, dns-prefetch, preload, modulepreload, prerender',
    html:
      `<link rel="prefetch" href="${out}/prefetch"><link rel="preconnect" href="${out}"><link rel="dns-prefetch" href="${out}">` +
      `<link rel="preload" as="fetch" href="${out}/preload" crossorigin><link rel="preload" as="image" href="${out}/preload.png">` +
      `<link rel="modulepreload" href="${out}/module.js"><link rel="prerender" href="${out}/prerender">` +
      `<script>${REPORT} report('ran'); ['prefetch','preconnect','dns-prefetch','preload'].forEach(function(rel){ var l = document.createElement('link'); l.rel = rel; l.href = '${out}/late-' + rel; if (rel === 'preload') l.as = 'fetch'; document.head.appendChild(l); });</script>`,
  },
  {
    name: 'resources: image, style, script, frame, object, media, font, svg',
    html:
      `<img src="${out}/img.png"><link rel="stylesheet" href="${out}/style.css"><script src="${out}/script.js"></script>` +
      `<iframe src="${out}/frame"></iframe><object data="${out}/object"></object><embed src="${out}/embed">` +
      `<video src="${out}/video.mp4"></video><audio src="${out}/audio.mp3"></audio><input type="image" src="${out}/input.png">` +
      `<svg width="10" height="10"><image href="${out}/svg.png" width="10" height="10"/></svg>` +
      `<style>@import url("${out}/import.css"); @font-face { font-family: x; src: url("${out}/font.woff2"); } body { font-family: x; background: url("${out}/bg.png"); }</style>` +
      `<script>${REPORT} report('ran');</script>`,
  },
  {
    name: 'connections: fetch, XHR, beacon, WebSocket, EventSource, worker',
    html:
      `<script>${REPORT} report('ran');` +
      `try { fetch('${out}/fetch', { mode: 'no-cors' }).catch(function(){}); } catch (e) {}` +
      `try { var x = new XMLHttpRequest(); x.open('GET', '${out}/xhr'); x.send(); } catch (e) {}` +
      `try { navigator.sendBeacon('${out}/beacon', 'x'); } catch (e) {}` +
      `try { new WebSocket('${out.replace('http', 'ws')}/ws'); } catch (e) {}` +
      `try { new EventSource('${out}/events'); } catch (e) {}` +
      `try { new Worker('${out}/worker.js'); } catch (e) {}` +
      `try { new Worker(URL.createObjectURL(new Blob(["fetch('${out}/worker-fetch',{mode:'no-cors'})"]))); } catch (e) {}` +
      `</script>`,
  },
];

for (const [policyName, policy] of Object.entries(POLICIES)) {
  test.describe(`A card under the ${policyName} page policy reaches no outside host @documents @cross`, () => {
    for (const way of waysHome('HOME')) {
      test(way.name, async ({ page }) => {
        const real = waysHome(pageOrigin).find(w => w.name === way.name);
        if (!real) throw new Error('way not found');
        await run(page, policy, real.html);
        expect(sameOrigin, "requests the page's own server received from the frame").toEqual([]);
        expect(new URL(page.url()).origin).toBe(pageOrigin);
      });
    }
    for (const way of ways('OUT')) {
      test(way.name, async ({ page }) => {
        const real = ways(outside.origin).find(w => w.name === way.name);
        if (!real) throw new Error('way not found');
        await run(page, policy, real.html, real.act);
        expect(outside.requests, 'requests the outside host received').toEqual([]);
        expect(outside.connections, 'connections the outside host accepted').toBe(0);
        expect(sameOrigin, "requests the page's own server received from the frame").toEqual([]);
        expect(new URL(page.url()).origin).toBe(pageOrigin);
        expect(page.context().pages()).toHaveLength(1);
      });
    }
  });
}

test('@cross what the check can see of link hints, with no policy at all: logged per browser, a prefetch where the browser makes one, a preconnect in none', async ({ page, browserName }) => {
  // The frame's own policy stops hints too, so this control is a bare page, served with no policy, with the hint and nothing else. It shows
  // whether this browser acts on preconnect at all and whether the outside host's connection count would show it.
  outside.requests.length = 0;
  outside.connections = 0;
  await page.goto(pageOrigin + '/hint');
  await page.waitForTimeout(2500);
  test.info().annotations.push({ type: 'preconnect', description: `${browserName}: ${String(outside.connections)} connection(s)` });
  console.log(`preconnect control, ${browserName}: ${String(outside.connections)} connection(s) at the outside host`);
  expect(outside.requests).toEqual([]);

  outside.connections = 0;
  await page.goto(pageOrigin + '/hint-prefetch');
  await page.waitForTimeout(2500);
  console.log(`prefetch control, ${browserName}: ${JSON.stringify(outside.requests)} at the outside host`);
});

test("@cross the check can see a request to the app's own origin: with frame-src 'self', as it was, an API path is reached", async ({ page }) => {
  await run(page, POLICIES.hosted.replace('FRAME', "'self'"), waysHome(pageOrigin)[0].html);
  expect(sameOrigin).toContain('GET /api/lobby/health?stolen=1');
});

test('@cross the check can see a way out: with no page policy, a card that navigates itself does reach the outside host', async ({ page }) => {
  const html = ways(outside.origin)[0].html;
  await run(page, null, html);
  expect(outside.requests).toContain('GET /location');
});

test.describe('Card history and blocked-navigation takedown (#436) @documents @cross', () => {
  test('a card pushing history via pushState or location.hash is taken down and Back leaves the room in one step', async ({ page }) => {
    for (const payload of [
      `for (var i = 0; i < 25; i++) { try { history.pushState({ i: i }, ''); } catch (e) {} }`,
      `for (var i = 0; i < 25; i++) { location.hash = '#h' + i; }`,
    ]) {
      served = {
        policy: POLICIES.hosted.replace('FRAME', pageOrigin + ARTIFACT_FRAME_PATH),
        srcdoc: buildCardDocument({
          html: `<script>${REPORT} report('ran'); setTimeout(function(){ ${payload} }, 80);</script>`,
          nonce: NONCE,
          frame: 'card',
          themed: true,
          theme: 'light',
        }),
      };
      await page.goto(pageOrigin + '/start');
      await page.click('#go');
      await expect.poll(() => page.evaluate(() => (window as unknown as { __takenDown: boolean }).__takenDown)).toBe(true);
      // Let any history.go(-delta) rewind settle, then a single Back must leave /guarded directly to /start.
      await page.waitForTimeout(200);
      await page.goBack();
      await expect.poll(() => new URL(page.url()).pathname).toBe('/start');
    }
  });

  test('a card navigating to a policy-blocked address is taken down even when no second load fires (Firefox)', async ({ page }) => {
    outside.requests.length = 0;
    served = {
      policy: POLICIES.hosted.replace('FRAME', pageOrigin + ARTIFACT_FRAME_PATH),
      srcdoc: buildCardDocument({
        html: `<script>${REPORT} report('ran'); setTimeout(function(){ location.href = '${outside.origin}/blocked'; }, 80);</script>`,
        nonce: NONCE,
        frame: 'card',
        themed: true,
        theme: 'light',
      }),
    };
    await page.goto(pageOrigin + '/guarded');
    await expect.poll(() => page.evaluate(() => (window as unknown as { __takenDown: boolean }).__takenDown)).toBe(true);
    expect(outside.requests).toEqual([]);
  });

  test('a card looping /artifact-frame?… is taken down immediately instead of repeating 403 requests', async ({ page }) => {
    refusedShellQueries.length = 0;
    served = {
      policy: POLICIES.hosted.replace('FRAME', pageOrigin + ARTIFACT_FRAME_PATH),
      srcdoc: buildCardDocument({
        html: `<script>${REPORT} report('ran'); var n = 0; setInterval(function(){ location.href = '/artifact-frame?leak=' + (++n); }, 15);</script>`,
        nonce: NONCE,
        frame: 'card',
        themed: true,
        theme: 'light',
      }),
    };
    await page.goto(pageOrigin + '/guarded');
    await expect.poll(() => page.evaluate(() => (window as unknown as { __takenDown: boolean }).__takenDown)).toBe(true);
    await page.waitForTimeout(400);
    expect(refusedShellQueries.length).toBeLessThanOrEqual(1);
  });
});
