// bun scripts/desktop-artifact-smoke.ts
// Exercise the actual loopback response headers in Chromium, both directly and
// with the extra ancestor introduced by desktop/ui/index.html.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium, type Browser } from 'playwright';
import { startLocalApi } from '../server/local-api';
import { testDirectory } from '../server/test-directory';

const config = JSON.parse(readFileSync('desktop/src-tauri/tauri.conf.json', 'utf8'));
const dir = testDirectory('desktop-artifact');
const uiFiles = new Map([
  ['index.html', Buffer.from(`<!doctype html><head><script src="/assets/preview.js"></script></head>
    <iframe sandbox="allow-scripts" referrerpolicy="no-referrer" src="/artifact-frame"></iframe>`)],
  ['assets/preview.js', Buffer.from(`
    addEventListener('message', event => {
      if (event.source !== document.querySelector('iframe').contentWindow || event.origin !== 'null') return;
      if (event.data?.type === 'host-ready') {
        event.ports[0].postMessage({type: 'render', srcdoc: '<p>Landing page</p><script>parent.postMessage("rendered", "*")</script>'});
      } else if (event.data === 'rendered') document.body.dataset.ready = 'yes';
    });`)],
]);
const api = startLocalApi({ dir: dir.path, home: dir.path, port: 0, uiFiles, log: () => {} });
const origin = api.url;
let browser: Browser | undefined;
try {
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  // The synthetic outer document needs the loopback access the native webview already has.
  await page.context().grantPermissions(['local-network-access'], { origin: 'http://tauri.localhost' });
  page.on('console', msg => { if (msg.type() === 'error') console.error(msg.text()); });
  await page.route('http://tauri.localhost/**', route => route.fulfill({
    headers: { 'Content-Security-Policy': config.app.security.csp, 'Content-Type': 'text/html' },
    body: `<iframe referrerpolicy="origin" src="${origin}/"></iframe>`,
  }));
  for (const outer of [origin, 'http://tauri.localhost']) {
    await page.goto(outer);
    const room = outer === origin ? page : page.frameLocator('iframe');
    await room.locator('body[data-ready=yes]').waitFor();
    assert.equal(await room.frameLocator('iframe').locator('p').innerText(), 'Landing page');
    console.log(outer, 'sandboxed preview rendered');
  }
} finally {
  await browser?.close();
  api.stop();
  dir.cleanup();
}
