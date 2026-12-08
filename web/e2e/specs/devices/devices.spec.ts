import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { startDaemon } from '../../fixtures/daemon';
import { attachGuards } from '../../fixtures/guards';
import { expectNoHorizontalOverflow } from '../../fixtures/layout';
import { AgentAppsPageObject } from '../../pages/agent-apps.page';
import { DevicesPageObject } from '../../pages/devices.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { ShellPage } from '../../pages/shell.page';

test.describe('Devices & Remote Control (/devices) @F1 @F6 @cross', () => {
  test('renders hosted /devices with deep link, enrolment dialog, custom mr-select, and light + dark accessibility', async ({ page, relayCoordinator }) => {
    const guards = await attachGuards(page, relayCoordinator.origin);
    const devices = new DevicesPageObject(page);
    await devices.goto(relayCoordinator.origin, { machine: 'dev-deep', session: 'sess-deep' });

    expect(await page.locator('select').count()).toBe(0);
    await expect(page).toHaveURL(/\/devices\?machine=dev-deep&session=sess-deep$/);
    await expect(devices.heading).toHaveText('Devices');
    await expect(page).toHaveTitle('Devices · Meshrooms');

    // Custom mr-select filter works without native <select>
    await devices.selectFilter('Online only');
    await expect(devices.filterCombobox).toContainText('Online only');
    await devices.selectFilter('All machines');
    await expect(devices.filterCombobox).toContainText('All machines');

    // Light mode accessibility
    await expectAccessible(page);

    // Enrol dialog opens via DialogService with a meshrooms://control link; its five words show only once the code the
    // Meshrooms app on the other computer shows is typed here.
    await devices.openEnrolDialog();
    await expect(devices.enrolWords).toHaveCount(0);
    await devices.enrolDialog.locator('input.mr-enrol__code').fill('acorn actor adapt agent');
    await devices.enrolDialog.getByRole('button', { name: 'Show the words' }).click();
    await expect(devices.enrolWords).toHaveCount(5);
    await expect(devices.enrolCopyInput).toHaveValue(/^meshrooms:\/\/control\?v=2/);

    await devices.enrolDialog.getByRole('button', { name: 'Done' }).click();
    await expect(devices.enrolDialog).toBeHidden();

    // Dark mode tokens apply cleanly (no legacy olive palette)
    await page.evaluate(async () => {
      document.documentElement.setAttribute('data-theme', 'dark');
      // Only the ones that end: the mesh's pulses go on for as long as a machine is online.
      await Promise.all(
        document
          .getAnimations()
          .filter(a => a.effect?.getComputedTiming().iterations !== Infinity)
          .map(a => a.finished.catch(() => undefined))
      );
    });
    const darkBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    // --color-page in src/styles/tokens.css: #111926 since the room redesign.
    expect(darkBg).toBe('rgb(17, 25, 38)');
    await expectAccessible(page);

    await guards.assertClean();
  });

  test('navigates from joined room shell rail / mobile bar to /devices @mobile', async ({ page, coordinator }, testInfo) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const shell = new ShellPage(page);
    const devices = new DevicesPageObject(page);

    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'Devices Link Room');
    await expect(room.title()).toHaveText('Devices Link Room');

    const isMobile = testInfo.project.name.includes('mobile');
    if (isMobile) {
      // Inside a room the phone gives the conversation the height and hides the rooms bar; the header leads back to it.
      await expect(shell.mobileRoomsBar()).toBeHidden();
      await room.backToRoomsLink().click();
      await expect(shell.mobileDevicesLink()).toBeVisible();
      await shell.mobileDevicesLink().click();
    } else {
      await expect(shell.devicesLink()).toBeVisible();
      await shell.devicesLink().click();
    }

    await expect(page).toHaveURL(/\/devices$/);
    await expect(devices.heading).toHaveText('Devices');
    await expectAccessible(page);
    await expectNoHorizontalOverflow(page);
    await guards.assertClean();
  });

  test('renders cleanly on mobile viewport without horizontal overflow @mobile', async ({ page, relayCoordinator }) => {
    const guards = await attachGuards(page, relayCoordinator.origin);
    const devices = new DevicesPageObject(page);
    await devices.goto(relayCoordinator.origin);

    await expectNoHorizontalOverflow(page);
    await devices.openEnrolDialog();
    await expectNoHorizontalOverflow(page);
    await expectAccessible(page);

    await guards.assertClean();
  });

  test('translates /devices into pt-BR without missing-key warnings @i18n-only', async ({ page, relayCoordinator }) => {
    const warnings: string[] = [];
    page.on('console', msg => {
      if (msg.text().includes('[i18n] missing')) warnings.push(msg.text());
    });

    const guards = await attachGuards(page, relayCoordinator.origin);
    const devices = new DevicesPageObject(page);
    await devices.goto(relayCoordinator.origin);

    await expect(devices.heading).toHaveText('Dispositivos');
    await expect(page).toHaveTitle('Dispositivos · Meshrooms');
    await devices.selectFilter('Apenas online');
    await expect(devices.filterCombobox).toContainText('Apenas online');

    await devices.openEnrolDialog();
    await expect(devices.enrolDialog.getByRole('heading', { name: 'Controlar uma máquina' })).toBeVisible();

    expect(warnings).toEqual([]);
    await guards.assertClean();
  });

  test("the desktop page keeps agent apps on their own page, and has Devices for the person's other computers", async ({ page }) => {
    const daemon = await startDaemon();
    try {
      const guards = await attachGuards(page, daemon.origin);
      const url = new URL(daemon.ticketUrl);
      await page.goto(`${daemon.origin}/agent-apps${url.hash}`);

      const apps = new AgentAppsPageObject(page);
      await expect(apps.heading).toHaveText('Agent apps');
      await expect(page).toHaveTitle('Agent apps · Meshrooms');
      await expect(apps.cards.first()).toBeVisible({ timeout: 20_000 });
      expect(await page.locator('select').count()).toBe(0);

      // An app's sessions stay folded until asked for
      const sessions = apps.sessionsFold(apps.cards.first());
      if ((await sessions.count()) > 0) {
        await sessions.locator('summary').click();
        await expect(sessions).toHaveAttribute('open', '');
      }

      // The desktop page controls the person's other computers too, through its person device
      await page.goto(`${daemon.origin}/devices`);
      await expect(page).toHaveURL(/\/devices$/);
      await expect(page.getByRole('heading', { level: 1, name: 'Devices' })).toBeVisible();
      await expect(page).toHaveTitle('Devices · Meshrooms');

      await expectAccessible(page);
      await expectNoHorizontalOverflow(page);
      await guards.assertClean();
    } finally {
      await daemon.stop();
    }
  });
});
