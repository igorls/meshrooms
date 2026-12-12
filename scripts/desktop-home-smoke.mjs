// Render the bundled status page with a deterministic IPC fixture. Native command authorization is tested in Rust.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from 'playwright';

const output = resolve('.impeccable/review'); mkdirSync(output, { recursive: true });
const files = new Set(['index.html', 'main.js', 'style.css', 'home.css', 'pair.css', 'notice.html', 'notice.js', 'assets/manrope-latin.woff2']);
const server = createServer((request, response) => {
  const name = new URL(request.url, 'http://localhost').pathname.slice(1) || 'index.html';
  if (!files.has(name)) { response.writeHead(404).end(); return; }
  response.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:");
  response.setHeader('Content-Type', name.endsWith('.css') ? 'text/css' : name.endsWith('.js') ? 'text/javascript' : name.endsWith('.woff2') ? 'font/woff2' : 'text/html');
  response.end(readFileSync(resolve('desktop/ui', name)));
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const browser = await chromium.launch({ headless: true });
const errors = [];
try {
  const page = await browser.newPage({ viewport: { width: 500, height: 720 }, colorScheme: 'light' });
  page.setDefaultTimeout(4000);
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    window.fixture = { running: null, detail: 'Checking the background service…', busy: false, loginOn: false, loginEnabled: true, approvals: 0 };
    window.actions = [];
    window.roomActions = [];
    window.__TAURI__ = { core: { invoke: async (command, args) => {
      if (command === 'home_view') { if (window.failRead) throw Error('Status could not be read.'); return structuredClone(window.fixture); }
      if (command === 'home_shell_url') {
        if (args.room) window.roomActions.push(args.room);
        return 'about:blank';
      }
      if (command !== 'home_action') throw new Error('Unexpected command');
      window.actions.push(args.action);
      if (args.action === 'start' || args.action === 'open' && window.fixture.running === false) Object.assign(window.fixture, { busy: true, activity: 'Starting the background connection…' });
      if (args.action === 'login') window.fixture.loginOn = !window.fixture.loginOn;
    } } };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  const update = async patch => {
    await page.evaluate(patch => { Object.assign(window.fixture, patch); document.dispatchEvent(new Event('visibilitychange')); }, patch);
  };
  await page.locator('#bar-machine').click();
  await page.getByText('Checking background service…', { exact: true }).waitFor();
  await page.getByRole('heading', { level: 1, name: 'On this computer', exact: true }).waitFor();
  assert.equal(await page.locator('#open').isEnabled(), false);
  await update({ running: false });
  await page.locator('#connection').filter({ hasText: 'Background service stopped' }).waitFor();
  await page.locator('#open').click();
  await page.getByText('Starting the background connection…', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Start service', exact: true }).isEnabled(), false);
  assert.deepEqual(await page.evaluate(() => window.actions), ['open']);
  const firstRoom = '00000000-0000-4000-8000-000000000001';
  const secondRoom = '00000000-0000-4000-8000-000000000002';
  const rooms = [{ id: firstRoom, title: 'Design room', state: 'joined', unread: 3, mentions: 1, waiting: 0 },
    { id: secondRoom, title: 'Research room', state: 'waiting', unread: 0, mentions: 0, waiting: 0 }];
  await update({ running: true, busy: false, activity: '', approvals: 2, rooms });
  await page.getByText('2 requests waiting for you', { exact: true }).waitFor();
  await page.locator('#open').click();
  await page.getByRole('button', { name: /^Review agents/ }).click();
  await page.getByRole('button', { name: /^Approvals/ }).click();
  await page.getByRole('button', { name: 'Open logs', exact: true }).click();
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await page.getByRole('checkbox', { name: /^Start at login/ }).check();
  await page.getByText('Meshrooms opens in the tray at login.', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.actions), ['open', 'open', 'review', 'approvals', 'logs', 'refresh', 'login']);
  const shortcut = page.getByRole('button', { name: /^Design room/ });
  await shortcut.click();
  assert.deepEqual(await page.evaluate(() => window.roomActions), [firstRoom]);
  await update({ navigateSeq: 1, targetRoom: secondRoom });
  await page.waitForFunction(() => window.roomActions.length === 2);
  assert.deepEqual(await page.evaluate(() => window.roomActions), [firstRoom, secondRoom]);
  await page.locator('#bar-machine').click();
  await shortcut.focus();
  await update({ rooms: [{ ...rooms[0], unread: 4 }, rooms[1]] });
  await page.getByText('4 unread · 1 mention', { exact: true }).waitFor();
  assert.equal(await shortcut.evaluate(button => button === document.activeElement), true, 'Room counts preserve shortcut focus.');
  assert.equal(await shortcut.evaluate(button => { const list = button.closest('ul').getBoundingClientRect(), row = button.getBoundingClientRect(); return Math.min(row.left - list.left, row.top - list.top, list.right - row.right) >= 0; }), true, 'The room shortcut fits within the drawer list.');
  await page.getByRole('button', { name: /^Research room.*Waiting for approval/ }).waitFor();
  const review = page.getByRole('button', { name: /^Review agents/ });
  await review.focus();
  await update({ approvals: 1 });
  await page.getByText('1 request waiting for you', { exact: true }).waitFor();
  // Remote control: unknown until the daemon says, then off (the default) or on.
  assert.equal(await page.locator('#remote-detail').textContent(), 'Browsers that can prompt your agents');
  await update({ remote: false });
  await page.getByText('Off: no browser can prompt agents', { exact: true }).waitFor();
  await update({ remote: true });
  await page.getByText('On: trusted browsers can prompt agents', { exact: true }).waitFor();
  assert.equal(await review.evaluate(button => button === document.activeElement), true, 'Status refresh preserves keyboard focus.');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await page.screenshot({ path: resolve(output, 'desktop-home-light.png'), fullPage: true });
  assert.equal(await page.evaluate(() => document.documentElement.scrollHeight > innerHeight), false, 'The normal status view fits its default window.');
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.screenshot({ path: resolve(output, 'desktop-home-dark.png') });
  await page.evaluate(() => { window.failRead = true; document.dispatchEvent(new Event('visibilitychange')); });
  await page.getByText('Status unavailable', { exact: true }).waitFor();
  assert.equal(await page.locator('#open').isEnabled(), false, 'A failed status read must not leave stale running controls enabled.');
  await page.evaluate(() => { window.failRead = false; document.dispatchEvent(new Event('visibilitychange')); });
  await page.getByText('Background service running', { exact: true }).waitFor();
  await update({ rooms: null, roomsProblem: 'Cannot read your rooms.' });
  await page.getByText('Cannot read your rooms.', { exact: true }).waitFor();
  assert.equal(await shortcut.count(), 0, 'Failed room reads do not keep stale shortcuts.');
  await update({ rooms, roomsProblem: null });
  const problem = '<img src=x onerror="window.untrusted=true"> The service did not start. ' + 'A long diagnostic. '.repeat(15);
  await update({ running: false, problem });
  await page.locator('#problem').waitFor();
  assert.equal(await page.locator('#problem').innerText(), problem.trim());
  assert.equal(await page.locator('#problem img').count(), 0);
  assert.equal(await page.evaluate(() => window.untrusted), undefined);
  await page.setViewportSize({ width: 400, height: 500 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await page.getByRole('button', { name: 'Start service', exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: resolve(output, 'desktop-home-recovery.png'), fullPage: true });
  assert.equal(await page.locator('.shell-captions').isVisible(), false, 'A native frame hides custom caption controls.');
  // Windows: the app draws the window's title bar (home.rs `frame`), and the page shows its drag strip and caption
  // buttons, which call `home_window` only, even while a service action runs. The window is 980 x 760 with no frame.
  const framed = await browser.newPage({ viewport: { width: 980, height: 760 }, colorScheme: 'dark' });
  framed.on('pageerror', error => errors.push(error.message));
  await framed.addInitScript(() => {
    window.__MESHROOMS_FRAME__ = 'custom';
    window.windowActions = [];
    window.__TAURI__ = { core: { invoke: async (command, args) => {
      if (command === 'home_view') return { running: true, detail: '', busy: true, activity: 'Starting the background connection…', loginOn: false, loginEnabled: true, approvals: 0, rooms: [] };
      if (command !== 'home_window') throw new Error('Unexpected command');
      window.windowActions.push(args.action);
    } } };
  });
  await framed.goto(`http://127.0.0.1:${server.address().port}`);
  await framed.locator('.shell-captions').waitFor();
  const bar = await framed.locator('.shell-bar').boundingBox();
  const close = framed.getByRole('button', { name: 'Close', exact: true });
  assert.deepEqual([bar.x, bar.width, bar.height], [0, 980, 38], 'The title bar spans the window.');
  assert.equal((await close.boundingBox()).x + (await close.boundingBox()).width, 980, 'Close sits in the top-right corner.');
  assert.equal(await close.isEnabled(), true, 'Caption buttons stay usable while a service action runs.');
  await framed.getByRole('button', { name: 'Minimize', exact: true }).click();
  await close.click();
  await framed.locator('.shell-brand strong').dispatchEvent('mousedown', { button: 0, detail: 1 });
  await framed.locator('.shell-bar').dispatchEvent('mousedown', { button: 0, detail: 1 });
  await framed.locator('#open').dispatchEvent('mousedown', { button: 0, detail: 1 });
  assert.deepEqual(await framed.evaluate(() => window.windowActions), ['minimize', 'close', 'drag', 'drag'], 'Only the title bar and brand drag the window.');
  assert.equal(await framed.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  assert.equal(await framed.evaluate(() => document.documentElement.scrollHeight > innerHeight), false, 'The framed status view fits its default window.');
  await framed.screenshot({ path: resolve(output, 'desktop-home-framed.png') });
  await framed.close();
  // Bundled link-notice window (`notice.html`): inert ?detail= text under strict CSP, no Tauri capability needed.
  const notice = await browser.newPage({ viewport: { width: 520, height: 280 }, colorScheme: 'light' });
  notice.on('pageerror', error => errors.push(error.message));
  const detail = '<img src=x onerror="window.untrusted=true"> Unsupported or invalid Meshrooms link. No action was taken.';
  await notice.goto(`http://127.0.0.1:${server.address().port}/notice.html?${new URLSearchParams({ detail })}`);
  await notice.getByRole('heading', { level: 1, name: 'Meshrooms', exact: true }).waitFor();
  assert.equal(await notice.locator('#detail').textContent(), detail);
  assert.equal(await notice.locator('#detail img').count(), 0);
  assert.equal(await notice.evaluate(() => window.untrusted), undefined);
  assert.equal(await notice.getByRole('button', { name: 'Close', exact: true }).isEnabled(), true);
  assert.equal(await notice.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await notice.goto(`http://127.0.0.1:${server.address().port}/notice.html`);
  assert.equal(await notice.locator('#detail').textContent(), 'No action was taken.');
  await notice.close();
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, scope: 'Bundled desktop UI with an IPC fixture', checks: ['unknown and stopped status', 'start and open recovery', 'failed status reads discard stale running state', 'start progress and disabled duplicate actions', 'fixed action routing', 'login state', 'approval counts', 'remote control state', 'focus retention', 'light and dark layout', 'small-window recovery', 'custom title bar on Windows', 'inert diagnostic text', 'inert notice window under CSP'] }));
} finally {
  await browser.close();
  server.close();
}
