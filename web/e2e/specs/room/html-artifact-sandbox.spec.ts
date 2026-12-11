import { createSocket } from 'node:dgram';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect, test } from '@playwright/test';
import {
  ARTIFACT_FRAME_HEADERS,
  ARTIFACT_FRAME_HTML,
  ARTIFACT_FRAME_PATH,
  isRefusedFramedRequest,
} from '../../../../src/browser/artifact-frame';
import { buildArtifactSrcdoc } from '../../../src/app/features/room/documents/html-artifact/html-artifact-csp';

/**
 * End-to-end security & positive-control tests for sandboxed HTML documents (#415).
 *
 * Covers:
 * 1. Exact-shell `frame-src` + server 403 `Sec-Fetch-Dest` enforcement against own-origin and outside-host navigation.
 * 2. Page-history tampering (`history.go(-2)`, `history.pushState`, `location.hash`) and `/artifact-frame?…` query loop
 *    immediate takedown in `buildArtifactSrcdoc`.
 * 3. Positive controls pinning that WebRTC STUN UDP packets and `preconnect` (with background networking enabled) ARE
 *    observable, so no future test can falsely claim "zero network" while blind to these channels.
 */
const HOSTED_POLICY =
  "default-src 'self'; script-src 'self'; worker-src 'self'; manifest-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data: blob:; connect-src 'self' blob:; frame-src FRAME; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

const NONCE = 'a415'.repeat(16);
const REPORT = `function report(p){ try { parent.postMessage({ probe: p }, '*'); } catch (e) {} }`;

let outsideServer: Server;
let pageServer: Server;
let outsideOrigin = '';
let pageOrigin = '';
let outsideRequests: string[] = [];
let outsideConnections = 0;
let sameOrigin: string[] = [];
let refusedShellQueries: string[] = [];
let served: { policy: string | null; srcdoc: string } = { policy: null, srcdoc: '' };

const listen = (server: Server) =>
  new Promise<number>(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as AddressInfo).port);
    });
  });

test.beforeAll(async () => {
  outsideServer = createServer((req, res) => {
    outsideRequests.push(`${req.method ?? ''} ${req.url ?? ''}`);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    res.end('<!DOCTYPE html><title>outside</title>outside');
  });
  outsideServer.on('connection', () => {
    outsideConnections++;
  });
  outsideOrigin = `http://127.0.0.1:${String(await listen(outsideServer))}`;

  pageServer = createServer((req, res) => {
    const rawUrl = req.url ?? '/';
    const parsed = new URL(rawUrl, 'http://127.0.0.1');
    const path = parsed.pathname;

    const webReq = new Request(parsed.toString(), {
      method: req.method ?? 'GET',
      headers: Object.entries(req.headers).flatMap(([k, v]) =>
        typeof v === 'string' ? [[k, v] as [string, string]] : [],
      ),
    });

    if (isRefusedFramedRequest(webReq, parsed)) {
      if (path === ARTIFACT_FRAME_PATH) {
        refusedShellQueries.push(`${req.method ?? ''} ${rawUrl}`);
      } else {
        sameOrigin.push(`${req.method ?? ''} ${rawUrl}`);
      }
      res.writeHead(403, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
        'X-Frame-Options': 'DENY',
      });
      res.end(JSON.stringify({ error: 'This address does not load in a frame.' }));
      return;
    }

    if (path === ARTIFACT_FRAME_PATH) {
      res.writeHead(200, ARTIFACT_FRAME_HEADERS);
      res.end(ARTIFACT_FRAME_HTML);
      return;
    }

    if (path === '/start') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('<!DOCTYPE html><title>start</title><a id="go" href="/guarded">room</a>');
      return;
    }

    if (path === '/plain-preconnect') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`<!DOCTYPE html><head><link rel="preconnect" href="${outsideOrigin}"></head><body>plain</body>`);
      return;
    }

    if (path === '/plain-webrtc') {
      const stunPort = parsed.searchParams.get('port') ?? '0';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(
        `<!DOCTYPE html><body><script>` +
          `const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:127.0.0.1:${stunPort}' }] });` +
          `pc.createDataChannel('probe');` +
          `pc.createOffer().then(o => pc.setLocalDescription(o));` +
          `</script></body>`,
      );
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
          `window.addEventListener('popstate',function(){takeDown();});` +
          `window.addEventListener('message',function(e){if(e.source!==f.contentWindow)return;var d=e.data;if(!d)return;` +
          `if(d.channel==='mr-artifact-v1'&&d.type==='host-ready'&&e.ports[0]){delivered=true;e.ports[0].postMessage({type:'render',srcdoc:SRC});return;}` +
          `if(d.channel==='mr-artifact-v1'&&d.type==='init'&&e.ports[0]&&!port){port=e.ports[0];` +
          `port.onmessage=function(ev){var m=ev.data;if(m&&(m.type==='unloading'||m.type==='history'))takeDown();};return;}` +
          `if(d.probe)window.__probes.push(d.probe);});` +
          `document.body.appendChild(f);f.src=${JSON.stringify(ARTIFACT_FRAME_PATH)};})();`,
      );
      return;
    }

    if (path === '/guarded') {
      const policy: Record<string, string> = served.policy ? { 'Content-Security-Policy': served.policy } : {};
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...policy });
      res.end(
        '<!DOCTYPE html><html><head><meta charset="utf-8"><title>guarded</title></head><body><script src="/guarded.js"></script></body></html>',
      );
      return;
    }

    if (path !== '/favicon.ico') {
      sameOrigin.push(`${req.method ?? ''} ${rawUrl}`);
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ok');
  });
  pageOrigin = `http://localhost:${String(await listen(pageServer))}`;
});

test.afterAll(async () => {
  await new Promise(resolve => outsideServer.close(resolve));
  await new Promise(resolve => pageServer.close(resolve));
});

test.describe('HTML artifact sandbox isolation & positive controls (#415) @documents', () => {
  test('blocks own-origin API navigation, outside navigation, and /artifact-frame?… loops with immediate takedown', async ({
    page,
  }) => {
    const cases = [
      {
        name: 'own-origin API location assignment',
        html: `<script>${REPORT} report('ran'); setTimeout(function(){ location.href = '${pageOrigin}/api/lobby/health?stolen=1'; }, 60);</script>`,
      },
      {
        name: 'outside host location assignment',
        html: `<script>${REPORT} report('ran'); setTimeout(function(){ location.href = '${outsideOrigin}/exfil'; }, 60);</script>`,
      },
      {
        name: 'programmatic non-fragment link click',
        html: `<a id="go" href="${pageOrigin}/rooms?x=1">go</a><script>${REPORT} report('ran'); setTimeout(function(){ document.getElementById('go').click(); }, 60);</script>`,
      },
      {
        name: '/artifact-frame?leak=1 query loop',
        html: `<script>${REPORT} report('ran'); var n=0; setInterval(function(){ location.href = '/artifact-frame?leak=' + (++n); }, 15);</script>`,
      },
    ];

    for (const c of cases) {
      outsideRequests = [];
      sameOrigin = [];
      refusedShellQueries = [];
      served = {
        policy: HOSTED_POLICY.replace('FRAME', pageOrigin + ARTIFACT_FRAME_PATH),
        srcdoc: buildArtifactSrcdoc({
          html: c.html,
          initNonce: NONCE,
          documentPath: 'dash/report.html',
          scopePrefix: 'dash/',
          theme: 'light',
        }),
      };

      await page.goto(`${pageOrigin}/guarded`);
      await expect
        .poll(() => page.evaluate(() => (window as unknown as { __takenDown: boolean }).__takenDown), {
          message: c.name,
        })
        .toBe(true);
      await page.waitForTimeout(300);
      expect(outsideRequests, c.name).toEqual([]);
      expect(sameOrigin, c.name).toEqual([]);
      expect(refusedShellQueries.length, c.name).toBeLessThanOrEqual(1);
    }
  });

  test('blocks history.go(-2), history.pushState, and location.hash tampering so Back leaves the room in one step', async ({
    page,
  }) => {
    for (const payload of [
      `history.go(-2);`,
      `for (var i = 0; i < 15; i++) { history.pushState({ i: i }, ''); }`,
      `for (var i = 0; i < 15; i++) { location.hash = '#h' + i; }`,
    ]) {
      served = {
        policy: HOSTED_POLICY.replace('FRAME', pageOrigin + ARTIFACT_FRAME_PATH),
        srcdoc: buildArtifactSrcdoc({
          html: `<script>${REPORT} report('ran'); setTimeout(function(){ ${payload} }, 60);</script>`,
          initNonce: NONCE,
          documentPath: 'dash/report.html',
          scopePrefix: 'dash/',
          theme: 'light',
        }),
      };

      await page.goto(`${pageOrigin}/start`);
      await page.click('#go');
      await expect
        .poll(() => page.evaluate(() => (window as unknown as { __takenDown: boolean }).__takenDown))
        .toBe(true);
      await page.waitForTimeout(200);
      await page.goBack();
      await expect.poll(() => new URL(page.url()).pathname).toBe('/start');
    }
  });

  test('positive control: WebRTC STUN UDP packets are observable from a plain page', async ({ page }) => {
    const udp = createSocket('udp4');
    let packets = 0;
    udp.on('message', () => {
      packets++;
    });
    const udpPort = await new Promise<number>(resolve => {
      udp.bind(0, '127.0.0.1', () => {
        resolve((udp.address() as AddressInfo).port);
      });
    });

    try {
      await page.goto(`${pageOrigin}/plain-webrtc?port=${String(udpPort)}`);
      await expect.poll(() => packets, { timeout: 5000 }).toBeGreaterThan(0);
    } finally {
      await new Promise<void>(resolve => udp.close(() => resolve()));
    }
  });

  test('positive control: link rel=preconnect opens a TCP connection in Chromium when background networking is enabled', async ({
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', 'Chromium persistent-profile background networking control');
    outsideConnections = 0;
    const profileDir = mkdtempSync(join(tmpdir(), 'mr-preconnect-control-'));
    const context = await chromium.launchPersistentContext(profileDir, {
      headless: true,
      channel: 'chromium',
      ignoreDefaultArgs: ['--disable-background-networking', '--enable-automation'],
    });
    try {
      const page = await context.newPage();
      await page.goto(`${pageOrigin}/plain-preconnect`);
      await expect.poll(() => outsideConnections, { timeout: 5000 }).toBeGreaterThan(0);
    } finally {
      await context.close();
      rmSync(profileDir, { recursive: true, force: true });
    }
  });
});
