import { expect, test } from '../../fixtures/test';
import { attachGuards } from '../../fixtures/guards';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';
import { ShellPage } from '../../pages/shell.page';

test.describe('M1 SPA room switching @F2 @cross', () => {
  test('switches between rooms via rail routerLink without full page reload', async ({ page, coordinator }) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const shell = new ShellPage(page);

    await home.goto(coordinator.origin);
    const roomA = await home.createRoom('Ada', 'Room One');
    await expect(room.title()).toHaveText('Room One');

    await home.goto(coordinator.origin);
    const roomB = await home.createRoom('Ada', 'Room Two');
    await expect(room.title()).toHaveText('Room Two');

    const navLabels = page.locator('#browser-room-nav a[href^="/r/"] .mr-room-nav__label');
    await expect(navLabels).toHaveText(['Room Two', 'Room One']);

    // Mark JS heap marker to verify SPA navigation preserves window without full reload
    await page.evaluate(() => {
      (window as unknown as { __spaMarker?: string }).__spaMarker = 'alive';
    });

    await shell.roomLink('Room One').click();
    await page.waitForURL(new RegExp(`/r/${roomA}$`));
    await expect(room.title()).toHaveText('Room One');
    await expect(shell.roomLink('Room One')).toHaveAttribute('aria-current', 'page');
    await expect(navLabels).toHaveText(['Room Two', 'Room One']);
    expect(
      await page.evaluate(() => (window as unknown as { __spaMarker?: string }).__spaMarker)
    ).toBe('alive');

    await shell.roomLink('Room Two').click();
    await page.waitForURL(new RegExp(`/r/${roomB}$`));
    await expect(room.title()).toHaveText('Room Two');
    await expect(shell.roomLink('Room Two')).toHaveAttribute('aria-current', 'page');
    await expect(navLabels).toHaveText(['Room Two', 'Room One']);

    await guards.assertClean();
  });
});
