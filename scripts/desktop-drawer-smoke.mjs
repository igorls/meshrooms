// Use the actual shell CSP. A loopback fixture for the shell itself would hide a missing 'self'.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';

const config = JSON.parse(readFileSync('desktop/src-tauri/tauri.conf.json', 'utf8'));
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', msg => { if (/frame-src/.test(msg.text())) errors.push(msg.text()); });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'http://tauri.localhost' || !/^\/(assets\/)?[\w.-]+$/.test(url.pathname)) return route.abort();
    return route.fulfill({ path: 'desktop/ui' + url.pathname, headers: { 'Content-Security-Policy': config.app.security.csp } });
  });
  await page.addInitScript(() => {
    if (window !== top) return;
    const home = { running: true, drawerSeq: 0, rooms: [{ id: 'one', title: 'Example', syncPaused: true }] };
    const inventory = { auto: false, preview: 'a'.repeat(64), bridges: [
      { name: '<Example>', room: 'Orchard', id: '1'.repeat(64), device: '12345678', running: true, pid: 123 },
      { name: 'Finch', room: 'Tools', id: '2'.repeat(64), device: 'abcd1234', running: true, tracked: true, managed: true },
      { name: 'Unverified bridge', room: 'Room 87654321', issue: 'Waiting for a verified roster.' }
    ] };
    window.changes = [];
    window.hermesActions = [];
    let hermesState = {
      detected: true,
      enabled: true,
      approvalsWaiting: 0,
      sessions: { harness: 'hermes', sessionsAvailable: true, truncated: false, sessions: [
        { id: '20261228_060000_ab12cd', title: 'Prior Hermes work', folder: 'ops', lastActiveAt: null }
      ] },
      agents: []
    };
    window.enableHermesSmoke = () => {
      hermesState.agents = [{
        identityId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        name: 'HermesBot',
        model: null,
        roomId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        roomTitle: 'Orchard',
        memberId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        roomState: 'connected',
        state: 'unbound',
        bindingKind: null,
        session: null,
        approvalId: null,
        approvalKind: null,
        reason: null,
        error: null,
        canBind: true,
        canPause: false,
        canResume: false,
        canTurnOff: false,
        mention: { checkedAt: '2026-12-28T06:00:00.000Z', status: 'not-listening', handledCount: 0, lastMentionAt: null, lastHandledAt: null, lastWakeAt: null, lastExitCode: null }
      }];
    };
    window.addHolds = () => {
      inventory.bridges = ['renew', 'renew', 'join', 'verify'].map((kind, i) => ({
        id: String(i + 3).repeat(64), name: 'Unverified bridge', device: 'device-' + i, room: kind + ' room',
        issue: 'Host check needed', recovery: { kind, origin: 'https://meshrooms.ai', roomId: kind + '-room' },
      }));
    };
    window.__TAURI__ = { core: { invoke: async (cmd, args) => {
      if (cmd === 'home_view') return structuredClone(home);
      if (cmd === 'home_shell_url') return 'about:blank';
      if (cmd === 'home_bridges') {
        if (args.action === 'hermes-list') return structuredClone(hermesState);
        if (args.action === 'open-approvals') { window.hermesActions.push({ action: 'open-approvals' }); return { ok: true }; }
        if (args.action === 'hermes-bind') {
          window.hermesActions.push({ action: 'hermes-bind', payload: args.payload });
          if (hermesState.agents[0]) {
            hermesState.agents[0].state = 'awaiting-approval';
            hermesState.agents[0].canBind = false;
            hermesState.agents[0].approvalId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
            hermesState.agents[0].approvalKind = args.payload.mode === 'existing' ? 'bind-existing' : 'bind-new';
          }
          return { ok: true, approval: 'pending', state: 'awaiting-approval', agents: structuredClone(hermesState.agents) };
        }
        if (args.action === 'hermes-control') {
          window.hermesActions.push({ action: 'hermes-control', payload: args.payload });
          const agent = hermesState.agents[0];
          if (agent && args.payload.op === 'pause') { agent.state = 'paused'; agent.canPause = false; agent.canResume = true; agent.canTurnOff = true; }
          if (agent && args.payload.op === 'off') { agent.state = 'off'; agent.canPause = false; agent.canResume = false; agent.canTurnOff = false; agent.canBind = true; }
          if (agent && args.payload.op === 'check') { agent.mention.status = 'handled'; agent.mention.handledCount = 1; }
          return { ok: true, action: args.payload.op, agent: structuredClone(agent), mention: structuredClone(agent?.mention), agents: structuredClone(hermesState.agents) };
        }
        if (args.action === 'recover') {
          window.changes.push({ id: args.id, withLink: !!args.link });
          return { notice: 'Recovery started' };
        }
        if (args.action !== 'list') window.changes.push(args);
        if (args.action === 'restart') return { ...inventory, problem: 'Wait until this bridge is idle.' };
        if (args.action === 'manage-all') inventory.bridges[0].managed = true;
        if (args.action === 'release') inventory.bridges[0].managed = false;
        if (args.action === 'enable') inventory.auto = true;
        return structuredClone(inventory);
      }
      if (cmd === 'home_action') { home.drawerPanel = args.action; home.drawerSeq++; return; }
      if (cmd.endsWith('_close')) return;
      if (cmd.endsWith('_view')) return { loaded: true, browsers: [], connections: [], switchKnown: true, items: [], agents: [] };
      throw Error(cmd);
    } } };
  });
  await page.goto('http://tauri.localhost/index.html');
  await page.locator('#bar-machine').click();
  await page.locator('#bar-machine-label').filter({ hasText: '1 paused' }).waitFor();
  await page.locator('#rooms-list small').filter({ hasText: 'Sync paused' }).waitFor();
  for (const [panel, expected] of [['review', 'No agent'], ['approvals', 'Nothing waits'], ['remote', 'Remote control is off']]) {
    await page.locator('[data-action=' + panel + ']').click();
    await page.frameLocator('#drawer-subframe').locator('#lead').filter({ hasText: expected }).waitFor({ timeout: 2500 })
      .catch(() => assert.fail(panel + ' did not render. ' + errors.join('\n')));
    await page.locator('#drawer-back').click();
  }
  await page.locator('#bridges').click();
  const panel = page.frameLocator('#drawer-subframe');
  await panel.locator('#lead').filter({ hasText: '3 bridges' }).waitFor();
  assert.equal(await panel.locator('li').count(), 3);
  assert.equal(await panel.locator('li').filter({ hasText: 'Unverified' }).locator('button').count(), 0);
  await panel.locator('#search').fill('Orchard');
  assert.equal(await panel.locator('li').count(), 1);
  assert.equal(await panel.locator('strong').innerText(), '<Example>');
  await panel.locator('#search').clear();
  for (const [width, colorScheme] of [[1060, 'light'], [360, 'dark']]) {
    await page.setViewportSize({ width, height: 710 });
    await page.emulateMedia({ colorScheme });
    assert.ok(await panel.locator('html').evaluate(el => el.scrollWidth <= el.clientWidth));
    await page.locator('#shell-drawer').screenshot({ path: '.impeccable/review/desktop-bridges-' + colorScheme + '.png', animations: 'disabled' });
  }
  await panel.locator('#all').click();
  assert.deepEqual(await panel.locator('#preview div').allTextContents(), ['<Example> · Orchard · 12345678']);
  await page.keyboard.press('Escape');
  await panel.locator('#confirm').waitFor({ state: 'hidden' });
  assert.deepEqual(await page.evaluate(() => window.changes), []);
  const confirm = async control => {
    await control.click();
    await panel.locator('#accept').click();
    await panel.locator('#confirm').waitFor({ state: 'hidden' });
  };
  await confirm(panel.locator('#all'));
  await confirm(panel.getByRole('button', { name: 'Release <Example> in Orchard' }));
  await confirm(panel.getByRole('button', { name: 'Restart Finch in Tools' }));
  await panel.locator('#problem').filter({ hasText: 'idle' }).waitFor();
  await confirm(panel.locator('#automatic'));
  await panel.locator('#automatic:checked').waitFor();
  assert.deepEqual(await page.evaluate(() => window.changes), [
    { action: 'manage-all', id: 'a'.repeat(64) }, { action: 'release', id: '1'.repeat(64) },
    { action: 'restart', id: '2'.repeat(64) }, { action: 'enable', id: 'a'.repeat(64) }
  ]);
  await page.evaluate(() => window.addHolds());
  await panel.locator('#refresh').click();
  await panel.locator('#attention').click();
  await panel.locator('.recovery').first().waitFor();
  assert.equal(await panel.locator('.recovery').count(), 3);
  assert.equal(await panel.getByText('2 bridges', { exact: true }).count(), 1);
  assert.ok(await panel.locator('html').evaluate(el => el.scrollWidth <= el.clientWidth));
  await confirm(panel.getByRole('button', { name: /^Open in browser/ }));
  await panel.locator('#notice').waitFor();
  await panel.getByRole('button', { name: /^Join with link/ }).click();
  await panel.locator('#notice').waitFor({ state: 'hidden' });
  assert.ok(await panel.locator('#accept').isDisabled());
  await panel.locator('#room-link').fill('discard-me');
  await page.keyboard.press('Escape');
  await panel.locator('#confirm').waitFor({ state: 'hidden' });
  await panel.getByRole('button', { name: /^Verify host/ }).click();
  assert.equal(await panel.locator('#room-link').inputValue(), '');
  await panel.locator('#room-link').fill('test link');
  await panel.locator('#accept').click();
  await panel.locator('#confirm').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => window.changes.length === 6);
  await panel.locator('#notice').waitFor();
  assert.equal(await panel.locator('#room-link').inputValue(), '');
  assert.deepEqual(await page.evaluate(() => window.changes.slice(4)), [
    { id: '3'.repeat(64), withLink: false }, { id: '6'.repeat(64), withLink: true }
  ]);
  // Exercise Slice 2 Hermes automatic replies section under desktop CSP (default new room-only session,
  // existing-session transcript warning, Approvals routing, mention check, and overflow check at 360px).
  await page.evaluate(() => window.enableHermesSmoke());
  await panel.locator('#refresh').click();
  await panel.locator('#hermes-section').waitFor();
  await panel.locator('.hermes-badge').filter({ hasText: 'Not enabled' }).waitFor();
  await panel.getByRole('button', { name: 'Enable automatic replies for HermesBot' }).click();
  await panel.locator('#hermes-dialog').waitFor();
  assert.ok(await panel.locator('#hermes-mode-new').isChecked());
  await panel.locator('#hermes-mode-existing').check();
  await panel.locator('.hermes-warn').filter({ hasText: 'prior transcript' }).waitFor();
  await panel.locator('#hermes-mode-new').check();
  await panel.locator('#hermes-submit').click();
  await panel.locator('#hermes-dialog').waitFor({ state: 'hidden' });
  await panel.locator('.hermes-badge').filter({ hasText: 'Awaiting approval' }).waitFor();
  await panel.getByRole('button', { name: 'Check mention for HermesBot' }).click();
  await panel.locator('#notice').filter({ hasText: 'Mention handled' }).waitFor();
  await page.setViewportSize({ width: 360, height: 710 });
  assert.ok(await panel.locator('html').evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.deepEqual(await page.evaluate(() => window.hermesActions), [
    { action: 'hermes-bind', payload: { roomId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', identityId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', mode: 'new' } },
    { action: 'hermes-control', payload: { roomId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', identityId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', op: 'check' } }
  ]);
  await page.locator('#drawer-back').click();
  await page.route('**/bridges.html', r => r.fulfill({ status: 404, body: 'missing' }));
  await page.locator('#bridges').click();
  await page.locator('#panel-error').waitFor();
  assert.deepEqual(errors, []);
  console.log('All four bundled drawer panels, bridge controls and missing-panel fallback passed under desktop CSP');
} finally {
  await browser.close();
}
