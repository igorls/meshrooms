import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';
import { ShellPage } from '../../pages/shell.page';

test.describe('M1 room creation @F1 @F2 @F5', () => {
  test('validates empty fields, creates a room, enters as Room host, and lists recent room on /rooms', async ({ page, coordinator }) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const shell = new ShellPage(page);

    await home.goto(coordinator.origin);
    await expect(home.heading()).toHaveText('Start a room');

    // Submit empty -> validation errors appear inside mr-field without leaving /rooms
    await home.createButton().click();
    await expect(home.nameInput()).toHaveAttribute('aria-invalid', 'true');
    await expect(home.titleInput()).toHaveAttribute('aria-invalid', 'true');

    const roomId = await home.createRoom('Ada Lovelace', 'Analytical Engine');
    await expect(room.title()).toHaveText('Analytical Engine');
    await expect(shell.selfCard()).toContainText('Room host');
    await expect(shell.roomLink('Analytical Engine')).toHaveAttribute('aria-current', 'page');

    // Navigate back to /rooms -> recent rooms & Desktop app section appear
    await page.locator('.mr-shell__brand').click();
    await page.waitForURL(/\/rooms$/);
    await expect(home.recentRoomLink('Analytical Engine')).toHaveAttribute('href', `/r/${roomId}`);
    await expect(page.locator('#desktop-app')).toBeVisible();

    await expectAccessible(page);
    await guards.assertClean();
  });
});
