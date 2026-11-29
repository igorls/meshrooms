import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';
import { SidePanePage } from '../../pages/side-pane.page';
import { RoomDetailsPage } from '../../pages/room-details.page';

test.describe('M3 side panel restore & ?work= deep link @F22 @F23 @F24 @mobile', () => {
  test('restores saved #165/#181 state at 1440px, skips restore at 900px, and honors ?work= without overwriting storage (D16)', async ({
    page,
    coordinator,
  }, testInfo) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const pane = new SidePanePage(page);
    const details = new RoomDetailsPage(page);

    await home.goto(coordinator.origin);
    const roomId = await home.createRoom('Ada', 'Restore Suite');
    await expect(room.title()).toHaveText('Restore Suite');

    if (testInfo.project.name.includes('mobile')) {
      // Narrow viewport: side panel does not auto-open on restore even if saved in storage
      await page.evaluate(() => localStorage.setItem('meshrooms:side-panel', 'details:you'));
      await page.reload();
      await expect(pane.root()).toBeHidden();
      await guards.assertClean();
      return;
    }

    // Open Room details -> You -> verify storage persisted and survives reload at 1440px
    await room.detailsToggle().click();
    await expect(pane.root()).toBeVisible();
    await details.tab('You').click();
    await expect(details.tab('You')).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => page.evaluate(() => localStorage.getItem('meshrooms:side-panel'))).toBe('details:you');

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.reload();
    await expect(pane.root()).toBeVisible();
    await expect(details.tab('You')).toHaveAttribute('aria-selected', 'true');

    // At 900px (<= 1150px), reload does not auto-open the side panel
    await page.setViewportSize({ width: 900, height: 900 });
    await page.reload();
    await expect(pane.root()).toBeHidden();
    expect(await page.evaluate(() => localStorage.getItem('meshrooms:side-panel'))).toBe('details:you');

    // Unknown value (future canvas build rollback safety) restores nothing and does not overwrite
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => localStorage.setItem('meshrooms:side-panel', 'canvas:0000-uuid'));
    await page.reload();
    await expect(pane.root()).toBeHidden();
    expect(await page.evaluate(() => localStorage.getItem('meshrooms:side-panel'))).toBe(
      'canvas:0000-uuid'
    );

    // D16: ?work= deep link opens work pane without overwriting meshrooms:side-panel
    await page.evaluate(() => localStorage.setItem('meshrooms:side-panel', 'details:rules'));
    await page.goto(`${coordinator.origin}/r/${roomId}?work=task:demo-42`);
    await expect(pane.root()).toBeVisible();
    await expect(pane.workPanel()).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('meshrooms:side-panel'))).toBe(
      'details:rules'
    );

    await expectAccessible(page);
    await guards.assertClean();
  });
});
