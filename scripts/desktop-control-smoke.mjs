// Render the bundled enrolment (control.html), pairing (pair.html) and Remote control (remote.html) windows with a
// deterministic IPC fixture, and check what a person sees and when they can act: the address first, the app's own code
// to type in the browser, no trust offered at enrolment, confirming buttons that wait ARMING_MS after their step shows
// and after the window comes back into focus, and remote control's switch, off until turned on there. The checks
// themselves (words, arming, the allowlist, the switch) are the app's and the daemon's, and are tested there.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from 'playwright';

const ARMING_MS = 1500;
const files = new Set(['control.html', 'control.js', 'control.css', 'pair.html', 'pair.js', 'pair.css', 'remote.html', 'remote.js', 'remote.css', 'style.css', 'assets/manrope-latin.woff2']);
const server = createServer((request, response) => {
  const name = new URL(request.url, 'http://localhost').pathname.slice(1);
  if (!files.has(name)) { response.writeHead(404).end(); return; }
  response.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:");
  response.setHeader('Content-Type', name.endsWith('.css') ? 'text/css' : name.endsWith('.js') ? 'text/javascript' : name.endsWith('.woff2') ? 'font/woff2' : 'text/html');
  response.end(readFileSync(resolve('desktop/ui', name)));
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true });
const errors = [];
const wait = ms => new Promise(done => setTimeout(done, ms));
const disabled = (page, id) => page.locator(`#${id}`).isDisabled();
let checks = 0;
const check = async (what, actual, expected) => { assert.equal(await actual, expected, what); checks++; };

try {
  // The enrolment window.
  {
    const page = await browser.newPage({ viewport: { width: 480, height: 760 } });
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      const WORDS = 'attic fossil radar candy actor';
      window.fixture = { id: 'e1', stage: 'asking', origin: 'https://meshrooms.ai', name: 'Laptop browser', code: 'acorn actor adapt agent', armingMs: 1500 };
      window.calls = [];
      window.__TAURI__ = { core: { invoke: async (command, args) => {
        window.calls.push([command, args]);
        if (command === 'control_view') return structuredClone(window.fixture);
        // The right words answer slowly, so a late answer for earlier text can be checked.
        if (command === 'control_check') return args.typed.trim() === WORDS ? new Promise(r => setTimeout(() => r(true), 400)) : false;
        if (command === 'control_verify') {
          if (args.typed.trim() !== WORDS) throw 'Those aren’t the words.';
          Object.assign(window.fixture, { stage: 'reviewing', read: true, policyKnown: true, enabled: false, code: undefined,
            harnesses: [{ harness: 'claude', label: 'Claude Code', detected: true, allowed: false }] });
          return null;
        }
        if (command === 'control_confirm') { Object.assign(window.fixture, { stage: 'done' }); return null; }
        if (command === 'control_reject' || command === 'control_close') return null;
        throw new Error(`Unexpected command ${command}`);
      } } };
    });
    await page.goto(`${base}/control.html`);
    await page.locator('#ask').waitFor();
    let shown = Date.now();
    // The address is the window's main fact, before the lead; the code to type in the browser is the app's own.
    await check('origin shown', page.locator('#origin').textContent(), 'https://meshrooms.ai');
    await check('origin comes first', page.evaluate(() => !!($('origin').compareDocumentPosition($('lead')) & Node.DOCUMENT_POSITION_FOLLOWING)), true);
    await check('the app\'s code shown', page.locator('#code').textContent(), 'acorn actor adapt agent');
    // No trust at enrolment: no checkbox for it, anywhere in the window.
    await check('no trusted control', page.locator('#trusted').count(), 0);
    await check('no checkbox while asking', page.locator('#ask input[type=checkbox]').count(), 0);
    await check('Next starts disabled', disabled(page, 'next'), true);
    // A late "they match" for words since edited is dropped: Next stays off for the text as it is now.
    await page.locator('#words').fill('attic fossil radar candy actor');
    await page.locator('#words').fill('attic fossil radar candy');
    await wait(600);
    await check('a late match for earlier text is dropped', page.evaluate(() => matched), false);
    // The right words: Next still waits, and Enter does nothing.
    await page.locator('#words').fill('attic fossil radar candy actor');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    shown = Date.now();
    await wait(500);
    assert.ok(Date.now() - shown < ARMING_MS - 200, 'the early checks ran inside the arming delay');
    await check('Next waits after the step shows', disabled(page, 'next'), true);
    await page.locator('#words').press('Enter');
    await check('Enter before arming sent nothing yet', page.evaluate(() => window.calls.filter(([c]) => c === 'control_verify').length), 0);
    await check('Enter before arming sends nothing', page.evaluate(() => window.calls.filter(([c]) => c === 'control_verify').length), 0);
    await wait(ARMING_MS + 200);
    await check('Next ready once armed', disabled(page, 'next'), false);
    // Focus coming back re-arms: the click that raised the window can't press Next.
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await check('Next waits again after focus', disabled(page, 'next'), true);
    await wait(ARMING_MS + 200);
    await check('Next ready again', disabled(page, 'next'), false);
    await page.locator('#next').click();
    await page.locator('#review').waitFor();
    const reviewing = Date.now();
    // The choices: harnesses only, unticked as the policy says, still no trust; Let in waits.
    await check('no trusted control on review', page.locator('#trusted').count(), 0);
    await check('harness listed unticked', page.locator('#harnesses input[type=checkbox]').isChecked(), false);
    await check('Let in waits', disabled(page, 'enrol'), true);
    assert.ok(Date.now() - reviewing < ARMING_MS - 200, 'the review checks ran inside the arming delay');
    await page.locator('#enrol').click({ force: true });
    await check('a forced click before arming sends nothing', page.evaluate(() => window.calls.filter(([c]) => c === 'control_confirm').length), 0);
    await wait(ARMING_MS + 200);
    await check('Let in ready once armed', disabled(page, 'enrol'), false);
    await page.locator('#enrol').click();
    await page.waitForFunction(() => window.calls.some(([c]) => c === 'control_confirm'));
    const confirm = await page.evaluate(() => window.calls.find(([c]) => c === 'control_confirm')[1]);
    await check('confirm carries the harnesses and nothing about trust', JSON.stringify(confirm), JSON.stringify({ allow: [] }));
    await page.getByText('mark it trusted in this app’s Remote control window', { exact: false }).waitFor();
    checks++;
    await page.close();
  }

  // The pairing window lists the rooms before consent, then shows comparison words.
  {
    const page = await browser.newPage({ viewport: { width: 480, height: 760 } });
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      window.fixture = { id: 1, stage: 'reviewing', titled: false, name: 'Robin', origin: 'https://meshrooms.ai', roomCount: 1, armingMs: 1500 };
      window.calls = [];
      window.__TAURI__ = { core: { invoke: async (command, args) => {
        window.calls.push([command, args]);
        if (command === 'pair_view') return structuredClone(window.fixture);
        if (command === 'pair_confirm') { Object.assign(window.fixture, { stage: 'waiting', words: 'blue lamp green leaf' }); return null; }
        if (command === 'pair_reject' || command === 'pair_close') return null;
        throw new Error(`Unexpected command ${command}`);
      } } };
    });
    await page.goto(`${base}/pair.html`);
    await page.getByText('Reading the rooms', { exact: false }).waitFor();
    await check('Pair hidden until titles arrive', page.locator('#review').isHidden(), true);
    await page.evaluate(() => Object.assign(window.fixture, { titled: true, rooms: [{ title: 'Design room', known: true }] }));
    await page.locator('#review').waitFor();
    await check('Pair waits', disabled(page, 'pair'), true);
    await wait(ARMING_MS + 200);
    await check('first request ready', disabled(page, 'pair'), false);
    await page.evaluate(() => { window.fixture.id = 2; window.fixture.rooms[0].title = 'Second room'; });
    await page.getByText('Second room', { exact: false }).waitFor();
    await check('replacement link waits even for the same name and room count', disabled(page, 'pair'), true);
    await check('comparison hidden before consent', page.locator('#compare').isHidden(), true);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await wait(ARMING_MS + 200);
    await check('Pair ready once armed', disabled(page, 'pair'), false);
    await page.locator('#pair').click();
    await page.locator('#compare').waitFor();
    await check('waiting shows the comparison phrase', page.locator('#words').textContent(), 'blue lamp green leaf');
    await page.evaluate(() => { window.fixture.stage = 'done'; });
    await page.locator('#compare').waitFor({ state: 'hidden' });
    await check('old comparison is cleared', page.locator('#words').textContent(), '');
    await page.close();
  }
  // The Remote control window: off, it says so and shows only the switch; on, the harnesses and Turn off.
  {
    const page = await browser.newPage({ viewport: { width: 560, height: 560 } });
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      const browsers = [{ device: 'a'.repeat(64), name: 'Laptop browser', origin: 'https://meshrooms.ai', addedAt: 1, trusted: false, online: false }];
      const view = on => ({ loaded: true, stale: false, policyKnown: true, policyProblem: '', switchKnown: true, on, switchProblem: '', enabled: on,
        harnesses: [{ harness: 'claude', label: 'Claude Code', detected: true, allowed: on }], harnessesLoaded: true, browsers,
        connections: on ? [{ origin: 'https://meshrooms.ai', state: 'ready' }] : [], machineKnown: true, machineProblem: '', problem: null, busy: false });
      window.fixture = view(false);
      window.calls = [];
      window.__TAURI__ = { core: { invoke: async (command, args) => {
        window.calls.push([command, args]);
        if (command === 'remote_view') return structuredClone(window.fixture);
        if (command === 'remote_switch') { window.fixture = view(args.on); return null; }
        if (command === 'remote_close') return null;
        throw new Error(`Unexpected command ${command}`);
      } } };
    });
    await page.goto(`${base}/remote.html`);
    await page.waitForFunction(() => !document.getElementById('switch-form').hidden);
    await check('the switch shows off', page.locator('#switch').isChecked(), false);
    await check('off says so', page.locator('#lead').textContent(), "Remote control is off: no browser can reach this computer's agents, and no new one can be let in.");
    await check('the switch says what it allows', page.locator('#switch-form .note').textContent(),
      'On lets browsers you let in from a meshrooms://control link see this computer’s agent sessions and send prompts to the harnesses you allow below.');
    await check('no harnesses while off', page.locator('#settings').isHidden(), true);
    await check('no Turn off while off', page.locator('#off').isHidden(), true);
    // The browsers let in stay listed, to be removed.
    await check('browsers listed while off', page.locator('#browsers li').count(), 1);
    await page.locator('#switch').check();
    await page.waitForFunction(() => !document.getElementById('settings').hidden);
    await check('turned on through the switch command', page.evaluate(() => JSON.stringify(window.calls.filter(([c]) => c === 'remote_switch'))), JSON.stringify([['remote_switch', { on: true }]]));
    await check('on shows Turn off', page.locator('#off').isVisible(), true);
    await page.locator('#off').click();
    await page.waitForFunction(() => document.getElementById('settings').hidden);
    await check('Turn off is the switch, off', page.evaluate(() => JSON.stringify(window.calls.filter(([c]) => c === 'remote_switch').at(-1))), JSON.stringify(['remote_switch', { on: false }]));
    await check('the switch shows off again', page.locator('#switch').isChecked(), false);
    await page.close();
  }
  assert.deepEqual(errors, []);
  console.log(`desktop control smoke: ${checks} checks passed`);
} finally {
  await browser.close();
  server.close();
}
