import { expect, test } from '../../fixtures/test';
import { AgentFactory } from '../../fixtures/agent';
import { attachGuards } from '../../fixtures/guards';
import { startStaticCspServer } from '../../fixtures/static-csp';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';
import { ShellPage } from '../../pages/shell.page';

test.describe('M1 deploy-skew & fallback routes @F12', () => {
  // Block the PWA service worker so page.route() intercepts missing-chunk 404s instead of sw.js's asset cache.
  test.use({ serviceWorkers: 'block' });

  test('surfaces Update available reload banner when a lazy route chunk is missing after deploy', async ({ page, coordinator }) => {
    const guards = await attachGuards(page, coordinator.origin, {
      allowStatuses: [/^404 \/assets\//],
      allowConsoleErrors: [
        /Failed to load resource.*404/i,
        /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed/i,
      ],
    });

    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const shell = new ShellPage(page);

    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'Deploy Skew Room');
    await expect(room.title()).toHaveText('Deploy Skew Room');
    await expect(shell.roomLink('Deploy Skew Room')).toBeVisible();

    // Fresh document load on /rooms so the lazy `room` chunk is not yet in ES module cache
    await home.goto(coordinator.origin);
    await expect(home.recentRoomLink('Deploy Skew Room')).toBeVisible();

    // Simulate a deploy skew where the lazy `room` route chunk is gone on the server
    await page.route('**/assets/chunk-*.js', async route => {
      await route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not found' });
    });

    await home.recentRoomLink('Deploy Skew Room').click();
    await expect(shell.upgradeBanner()).toBeVisible({ timeout: 10_000 });
    await expect(shell.upgradeBanner()).toContainText('Update available');
    await expect(shell.upgradeBanner().getByRole('button', { name: 'Reload page' })).toBeVisible();

    await page.unroute('**/assets/chunk-*.js');
    await guards.assertClean();
  });

  test('surfaces Update available reload banner when /devices lazy route chunk is missing after deploy', async ({ page, coordinator }) => {
    const guards = await attachGuards(page, coordinator.origin, {
      allowStatuses: [/^404 \/assets\//],
      allowConsoleErrors: [
        /Failed to load resource.*404/i,
        /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed/i,
      ],
    });

    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const shell = new ShellPage(page);

    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'Devices Skew Room');
    await expect(room.title()).toHaveText('Devices Skew Room');
    await expect(shell.devicesLink()).toBeVisible();

    await page.route('**/assets/chunk-*.js', async route => {
      await route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not found' });
    });

    await shell.devicesLink().click();
    await expect(shell.upgradeBanner()).toBeVisible({ timeout: 10_000 });
    await expect(shell.upgradeBanner()).toContainText('Update available');
    await expect(shell.upgradeBanner().getByRole('button', { name: 'Reload page' })).toBeVisible();

    await page.unroute('**/assets/chunk-*.js');
    await guards.assertClean();
  });

  for (const [idx, surface] of [
    { name: 'Room settings', trigger: 'settings' },
    { name: 'board (Tasks)', trigger: 'tasks' },
    { name: 'decisions', trigger: 'decisions' },
    { name: 'invite', trigger: 'invite' },
    { name: 'mesh', trigger: 'mesh' },
  ].entries()) {
    test(`surfaces Update available reload banner when deferred M3/M4 surface "${surface.name}" fails to load`, async ({
      page,
      coordinator,
    }) => {
      await page.setExtraHTTPHeaders({ 'X-Real-IP': `198.51.100.${20 + idx}` });
      const guards = await attachGuards(page, coordinator.origin, {
        allowStatuses: [/^404 \/(?:assets|i18n)\//],
        allowConsoleErrors: [
          /Failed to load resource.*404/i,
          /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed/i,
          /i18n/i,
        ],
      });

      const home = new RoomsHomePage(page);
      const room = new RoomPageObject(page);
      const shell = new ShellPage(page);
      const agents = new AgentFactory();

      try {
        await home.goto(coordinator.origin);
        await home.createRoom('Ada', `Skew ${surface.trigger}`);
        await expect(room.title()).toHaveText(`Skew ${surface.trigger}`);
        // A first room offers its invite dialog once, which loads that chunk: start again without it.
        if (surface.trigger === 'invite') {
          await page.reload();
          await expect(room.title()).toHaveText(`Skew ${surface.trigger}`);
        }

        if (surface.trigger === 'mesh') {
          await room.inviteButton().click();
          await page.getByRole('tab', { name: /AI agent/i }).click();
          await page.locator('mr-agent-invite button[type="submit"]').click();
          const codeEl = page.locator('mr-prompt-card .mr-prompt-card__code');
          await codeEl.waitFor({ state: 'visible' });
          const showFull = page.locator('mr-prompt-card').getByRole('button', { name: /Show full/i });
          if (await showFull.isVisible()) await showFull.click();
          await expect(codeEl).toContainText('#');
          const linkMatch = /https?:\/\/[^\s'"]+\/agent\/[a-f0-9-]+#[A-Za-z0-9_=&-]+/.exec(
            (await codeEl.textContent()) ?? ''
          );
          expect(linkMatch).toBeTruthy();
          const scripted = agents.create();
          await scripted.connect(linkMatch![0]);
          const admit = room.admitButton().first();
          if (await admit.isVisible().catch(() => false)) {
            await admit.click();
          }
          await expect(room.agentHere()).toBeVisible({ timeout: 15_000 });
          await page.locator('dialog[mrDialog] button.mr-btn--close').click().catch(() => undefined);
        }

        await page.route('**/assets/chunk-*.js', async route => {
          await route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not found' });
        });

        if (surface.trigger === 'settings') {
          // The dialog's code cannot arrive: only the press is made.
          await room.titleButton().click();
        } else if (surface.trigger === 'tasks') {
          await room.openTasks();
        } else if (surface.trigger === 'decisions') {
          await room.openDecisions();
        } else if (surface.trigger === 'invite') {
          await room.inviteButton().click();
        } else {
          await room.openMesh();
        }

        await expect(shell.upgradeBanner()).toBeVisible({ timeout: 10_000 });
        await expect(shell.upgradeBanner()).toContainText('Update available');
      } finally {
        agents.stopAll();
        await page.unroute('**/assets/chunk-*.js');
      }
      await guards.assertClean();
    });
  }

  test('renders retired notice on frozen hosted root / and NotFound on invalid room id', async ({ page }) => {
    const srv = await startStaticCspServer();
    try {
      const guards = await attachGuards(page, srv.origin);

      await page.goto(`${srv.origin}/`);
      await expect(page.getByRole('heading', { name: 'This legacy view has been retired' })).toBeVisible();

      await page.goto(`${srv.origin}/r/not-a-uuid`);
      await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();

      await guards.assertClean();
    } finally {
      await srv.close();
    }
  });
});
