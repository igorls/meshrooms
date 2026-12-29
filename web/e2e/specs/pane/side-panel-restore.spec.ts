import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';
import { SidePanePage } from '../../pages/side-pane.page';
import { BoardPage } from '../../pages/board.page';

test.describe('M3 side panel restore & ?work= deep link @F22 @F23 @F24 @mobile', () => {
  test('restores the saved Work panel at 1440px, skips restore at 900px, and honors ?work= without overwriting storage (D16)', async ({
    page,
    coordinator,
  }, testInfo) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const pane = new SidePanePage(page);
    const board = new BoardPage(page);

    await home.goto(coordinator.origin);
    const roomId = await home.createRoom('Ada', 'Restore Suite');
    await expect(room.title()).toHaveText('Restore Suite');

    if (testInfo.project.name.includes('mobile')) {
      // Narrow viewport: side panel does not auto-open on restore even if saved in storage
      await page.evaluate(() => localStorage.setItem('meshrooms:side-panel', 'tasks'));
      await page.reload();
      await expect(room.title()).toHaveText('Restore Suite');
      await expect(room.sidePanel()).toHaveCount(0);
      await guards.assertClean();
      return;
    }

    const saved = () => page.evaluate(() => localStorage.getItem('meshrooms:side-panel'));

    // Nothing saved yet: a wide window opens the room with the Work panel on its first page
    await expect(pane.home()).toBeVisible();

    // A section survives a reload at 1440px
    await room.openTasks();
    await expect(board.root()).toBeVisible();
    await expect.poll(saved).toBe('tasks');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.reload();
    await expect(board.root()).toBeVisible();

    // At 900px (<= 1150px), reload does not auto-open the side panel
    await page.setViewportSize({ width: 900, height: 900 });
    await page.reload();
    await expect(room.title()).toHaveText('Restore Suite');
    await expect(room.sidePanel()).toHaveCount(0);
    expect(await saved()).toBe('tasks');

    // Closed stays closed
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.reload();
    await room.closePanel();
    await expect.poll(saved).toBe('closed');
    await page.reload();
    await expect(room.workToggle()).toHaveAttribute('aria-expanded', 'false');
    await expect(room.sidePanel()).toHaveCount(0);

    // What earlier versions kept (Room details is a dialog now) opens the first page and is not overwritten
    await page.evaluate(() => localStorage.setItem('meshrooms:side-panel', 'details:rules'));
    await page.reload();
    await expect(pane.home()).toBeVisible();
    expect(await saved()).toBe('details:rules');

    // D16: ?work= deep link opens that task in the panel without overwriting meshrooms:side-panel
    await page.goto(`${coordinator.origin}/r/${roomId}?work=task:demo-42`);
    await expect(pane.root()).toBeVisible();
    await expect(page.locator('mr-this-work')).toBeVisible();
    expect(await saved()).toBe('details:rules');

    await expectAccessible(page);
    await guards.assertClean();
  });
});
