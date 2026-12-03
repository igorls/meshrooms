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
    // Connecting a phone is offered on a phone only, and nothing can need a person who has no rooms yet.
    if (testInfo.project.name.includes('mobile')) {
      await expect(home.phoneCodeSummary()).toBeVisible();
    } else {
      await expect(home.phoneCodeSummary()).toBeHidden();
    }
    await expect(page.locator('mr-inbox')).toHaveCount(0);
    // The page asks one thing: the first question of a new room.
    await expect(page.getByLabel('What’s your name?')).toBeVisible();
    await expect(page.locator('mr-rooms-home').getByRole('button', { name: 'Continue' })).toBeVisible();
    await expect(home.titleInput()).toHaveCount(0);
    expect(await page.locator('select').count()).toBe(0);

    await expectAccessible(page);
    await expectNoHorizontalOverflow(page);
    if (testInfo.project.name.includes('mobile')) {
      await expectTouchTargets(page);
    }

    // Language and appearance are in Settings, not on the page. Switch to dark mode there and verify axe cleanly.
    await expect(page.locator('mr-rooms-home mr-theme-picker')).toHaveCount(0);
    await home.settingsButton().click();
    await expect(page.locator('mr-settings-dialog')).toBeVisible();
    await home.themeCombobox().click();
    await page.getByRole('option', { name: 'Dark' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expectAccessible(page);

    // Reset theme back to System
    await home.themeCombobox().click();
    await page.getByRole('option', { name: 'System' }).click();
    await page.locator('mr-settings-dialog').getByRole('button', { name: 'Close' }).click();
    await expect(page.locator('mr-settings-dialog')).toBeHidden();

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
