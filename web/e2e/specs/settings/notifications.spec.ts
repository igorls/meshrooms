import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { expectNoHorizontalOverflow, expectTouchTargets } from '../../fixtures/layout';
import { RoomsHomePage } from '../../pages/rooms-home.page';

test.describe('Settings, Notifications @mobile', () => {
  test('the hosted page offers this browser\'s notification settings, keeps a change, and never asks for permission by itself', async ({ page, coordinator }, testInfo) => {
    const guards = await attachGuards(page, coordinator.origin);
    // The browser is asked only from a press: record every request for permission.
    await page.addInitScript(() => {
      const w = window as unknown as { asked: number; Notification?: { requestPermission: () => Promise<string> } };
      w.asked = 0;
      if (w.Notification) {
        const ask = w.Notification.requestPermission.bind(w.Notification);
        w.Notification.requestPermission = () => {
          w.asked++;
          return ask();
        };
      }
    });
    const home = new RoomsHomePage(page);
    await home.goto(coordinator.origin);
    await home.settingsButton().click();
    const dialog = page.locator('mr-settings-dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('tab', { name: 'Notifications' }).click();
    const master = dialog.locator('[data-notify-master]');
    await expect(master).toBeVisible();
    await expect(dialog).toContainText('For this browser.');

    // What this browser can tell, each with a switch that is on to start with; nothing only the desktop app can tell.
    const kinds = dialog.locator('[data-notify-kind]');
    await expect(kinds).toHaveCount(10);
    await expect(dialog.locator('[data-notify-kind="approval"]')).toHaveCount(0);
    for (const kind of ['agent-request', 'join-request', 'mention', 'decision']) {
      await expect(dialog.locator(`[data-notify-kind="${kind}"] input`)).toBeChecked();
    }
    expect(await page.evaluate(() => (window as unknown as { asked: number }).asked)).toBe(0);
    await expectAccessible(page);
    await expectNoHorizontalOverflow(page);
    if (testInfo.project.name.includes('mobile')) {
      await expectTouchTargets(page);
    }

    // A switch turned off stays off after a reload; the rest are as they were.
    await dialog.locator('[data-notify-kind="reply"] strong').click();
    await expect(dialog.locator('[data-notify-kind="reply"] input')).not.toBeChecked();
    await dialog.locator('[data-notify-quiet] strong').click();
    await expect(dialog.locator('[data-notify-quiet-from]')).toHaveValue('22:00');
    await page.reload();
    await home.settingsButton().click();
    await dialog.getByRole('tab', { name: 'Notifications' }).click();
    await expect(dialog.locator('[data-notify-kind="reply"] input')).not.toBeChecked();
    await expect(dialog.locator('[data-notify-kind="mention"] input')).toBeChecked();
    await expect(dialog.locator('[data-notify-quiet] input')).toBeChecked();

    // Everything off: the kinds can't be changed while it is. General is one press away.
    await master.locator('strong').click();
    await expect(dialog.locator('[data-notify-kind="mention"] input')).toBeDisabled();
    await dialog.getByRole('tab', { name: 'General' }).click();
    await expect(page.locator('mr-theme-picker').first()).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { asked: number }).asked)).toBe(0);
    await guards.assertClean();
  });
});
