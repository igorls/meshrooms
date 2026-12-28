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

    // Sample every frame, including the opening state before the new room is admitted.
    // Both the Inbox and the current topic tree used to move the links under the pointer.
    await expect(page.locator('mr-topic-tree')).toBeVisible();
    const positions = await page.evaluateHandle(() => {
      const history: number[][] = [];
      let frame = 0;
      const sample = () => {
        const links = document.querySelectorAll('#browser-room-nav a[href^="/r/"]');
        history.push(Array.from(links, link => Math.round(link.getBoundingClientRect().top)));
        frame = requestAnimationFrame(sample);
      };
      sample();
      return () => {
        cancelAnimationFrame(frame);
        return [...new Set(history.map(row => JSON.stringify(row)))];
      };
    });

    // Mark JS heap marker to verify SPA navigation preserves window without full reload
    await page.evaluate(() => {
      (window as unknown as { __spaMarker?: string }).__spaMarker = 'alive';
    });

    await shell.roomLink('Room One').click();
    await page.waitForURL(new RegExp(`/r/${roomA}$`));
    await expect(room.title()).toHaveText('Room One');
    await expect(shell.roomLink('Room One')).toHaveAttribute('aria-current', 'page');
    await expect(navLabels).toHaveText(['Room Two', 'Room One']);
    await expect(page.locator('mr-topic-tree')).toBeVisible();
    expect(await positions.evaluate(stop => stop())).toHaveLength(1);
    await positions.dispose();
    expect(
      await page.evaluate(() => (window as unknown as { __spaMarker?: string }).__spaMarker)
    ).toBe('alive');

    // Force a scrolling rail even with just two rooms. Navigation remounts the
    // shell, but the next room must still be under the pointer after it opens.
    await page.setViewportSize({ width: 1280, height: 540 });
    const rail = page.locator('mr-room-nav');
    await expect.poll(() => rail.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(100);
    await rail.evaluate(el => { el.scrollTop = 160; });
    const before = await rail.evaluate(el => el.scrollTop);
    expect(before).toBeGreaterThan(0);
    await shell.roomLink('Room Two').click();
    await page.waitForURL(new RegExp(`/r/${roomB}$`));
    await expect(room.title()).toHaveText('Room Two');
    await expect(shell.roomLink('Room Two')).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('mr-topic-tree')).toBeVisible();
    await expect.poll(() => rail.evaluate(el => el.scrollTop), { timeout: 1000 }).toBe(before);
    await expect(navLabels).toHaveText(['Room Two', 'Room One']);

    await guards.assertClean();
  });
});
