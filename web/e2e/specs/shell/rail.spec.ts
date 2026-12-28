import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { expectAtRest, expectNoHorizontalOverflow } from '../../fixtures/layout';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';
import { ShellPage } from '../../pages/shell.page';

test.describe('M1 shell rail & self card @F1 @F2 @mobile @cross', () => {
  test('toggles rail collapse on desktop, shows mobile rooms bar on narrow viewports, and exposes pickers', async ({ page, coordinator }, testInfo) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const shell = new ShellPage(page);

    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'Rail Room');
    await expect(room.title()).toHaveText('Rail Room');

    const isMobile = testInfo.project.name.includes('mobile');
    if (isMobile) {
      // Inside a room the phone gives the conversation the height: no rail, and no rooms bar either.
      await expect(shell.mobileRoomsBar()).toBeHidden();
      await expect(shell.roomNav()).toBeHidden();
      await expect(shell.selfCard()).toBeHidden();
      await expect(shell.railToggle()).toBeHidden();
      // The room header's back link leads to the rooms, where the bar is.
      await room.backToRoomsLink().click();
      await expect(shell.mobileRoomsBar()).toBeVisible();
    } else {
      await expect(shell.railToggle()).toHaveAttribute('aria-expanded', 'true');
      await shell.railToggle().click();
      await expect(shell.railToggle()).toHaveAttribute('aria-expanded', 'false');
      await expect(shell.host()).toHaveClass(/is-rail-collapsed/);

      // Collapse preference persists across reload
      await page.reload();
      await expect(room.title()).toHaveText('Rail Room');
      await expect(shell.host()).toHaveClass(/is-rail-collapsed/);
      await shell.railToggle().click();
      await expect(shell.railToggle()).toHaveAttribute('aria-expanded', 'true');

      // SelfCard settings dialog opens custom mr-select locale & theme pickers
      await shell.preferencesButton().click();
      await expect(page.locator('mr-settings-dialog')).toBeVisible();
      await expect(page.locator('mr-settings-dialog mr-locale-picker')).toBeVisible();
      await expect(page.locator('mr-settings-dialog mr-theme-picker')).toBeVisible();
      await page.mouse.move(0, 0);
      await page.keyboard.press('Escape');
      await expect(page.locator('mr-settings-dialog')).toBeHidden();
      // Test the actual tooltip. Its delayed opening can otherwise start during
      // the accessibility scan, which samples contrast midway through the fade.
      await shell.preferencesButton().hover();
      await expect(page.locator('.mr-tooltip', { hasText: 'Settings' })).toHaveCSS('opacity', '1');
    }

    await expectAtRest(page);
    await expectAccessible(page);
    await expectNoHorizontalOverflow(page);
    await guards.assertClean();
  });
});
