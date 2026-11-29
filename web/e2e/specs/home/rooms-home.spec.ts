import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { startDaemon } from '../../fixtures/daemon';
import { attachGuards } from '../../fixtures/guards';
import { expectNoHorizontalOverflow, expectTouchTargets } from '../../fixtures/layout';
import { RoomsHomePage } from '../../pages/rooms-home.page';

test.describe('M1 home page @F1 @F12 @mobile @cross', () => {
  test('renders hosted landing in light and dark modes with zero accessibility or overflow issues', async ({ page, coordinator }, testInfo) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);

    await home.goto(coordinator.origin);
    await expect(home.heading()).toHaveText('Start a room');
    await expect(home.phoneCodeSummary()).toBeVisible();
    expect(await page.locator('select').count()).toBe(0);

    await expectAccessible(page);
    await expectNoHorizontalOverflow(page);
    if (testInfo.project.name.includes('mobile')) {
      await expectTouchTargets(page);
    }

    // Switch to dark mode and verify axe cleanly
    await home.themeCombobox().click();
    await page.getByRole('option', { name: 'Dark' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expectAccessible(page);

    // Reset theme back to System
    await home.themeCombobox().click();
    await page.getByRole('option', { name: 'System' }).click();

    await guards.assertClean();
  });

  test('shows invalid phone pairing notice for malformed #pair= fragment', async ({ page, coordinator }) => {
    const guards = await attachGuards(page, coordinator.origin);
    await page.goto(`${coordinator.origin}/rooms#pair=bad`);
    await expect(page.getByRole('heading', { name: 'This code can’t be used' })).toBeVisible();
    expect(new URL(page.url()).hash).toBe('');
    await guards.assertClean();
  });

  test('renders local mode entry and #create-room disclosure via daemon', async ({ page }) => {
    const daemon = await startDaemon();
    try {
      const guards = await attachGuards(page, daemon.origin);
      await page.goto(daemon.ticketUrl);
      await page.waitForURL(/\/rooms$/);

      const home = new RoomsHomePage(page);
      await expect(home.heading()).toBeVisible();
      await expect(home.nameInput()).toBeVisible();
      await guards.assertClean();
    } finally {
      await daemon.stop();
    }
  });
});
