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

    // One question at a time: an empty answer is refused where it is asked, without leaving /rooms
    await expect(page.getByLabel('What’s your name?')).toBeFocused();
    await expect(home.createButton()).toHaveText('Continue');
    await home.createButton().click();
    await expect(home.nameInput()).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByText('Enter your name', { exact: true })).toBeVisible();
    await home.nameInput().fill('Ada');
    await home.nameInput().press('Enter');
    await expect(page.getByLabel('Name your room')).toBeFocused();
    await expect(home.createButton()).toHaveText('Create room');
    await home.createButton().click();
    await expect(home.titleInput()).toHaveAttribute('aria-invalid', 'true');
    await expect(page).toHaveURL(/\/rooms$/);
    // Back keeps the answer already given
    await home.backButton().click();
    await expect(home.nameInput()).toHaveValue('Ada');
    // The map follows the answers: the person's seat takes their initial
    const mesh = page.locator('mr-home-mesh');
    await expect(mesh.locator('.mr-home-mesh__seat.is-you')).toContainText('A');

    await home.nameInput().press('Enter');
    await home.titleInput().fill('Analytical Engine');
    // ... and the room's seat takes its letters and the tone the room keeps in the rail
    const seat = mesh.locator('.mr-home-mesh__seat.is-seat');
    await expect(seat).toContainText('AE');
    const tone = await seat.getAttribute('data-tone');
    expect(tone).toMatch(/^[0-5]$/);

    const roomId = await home.createRoom('Ada Lovelace', 'Analytical Engine', { keepInvite: true });
    await expect(room.title()).toHaveText('Analytical Engine');
    await expect(shell.roomLink('Analytical Engine').locator('.mr-room-nav__mono')).toHaveAttribute('data-tone', tone!);
    // A first room is a room of one: the way to bring someone in opens by itself, once
    const invite = page.locator('dialog[mrDialog]').filter({ has: page.locator('mr-invite-dialog') });
    await expect(invite).toBeVisible();
    await invite.locator('button.mr-btn--close').click();
    await expect(invite).toBeHidden();
    await page.reload();
    await expect(room.title()).toHaveText('Analytical Engine');
    await expect(invite).toBeHidden();
    await expect(shell.selfCard()).toContainText('Room host');
    await expect(shell.roomLink('Analytical Engine')).toHaveAttribute('aria-current', 'page');

    // Navigate back to /rooms -> the rooms lead the page, and the desktop app is offered now that there is one
    await page.locator('.mr-shell__brand').click();
    await page.waitForURL(/\/rooms$/);
    await expect(home.recentRoomLink('Analytical Engine')).toHaveAttribute('href', `/r/${roomId}`);
    await expect(home.heading()).toHaveText('Your rooms');
    await expect(home.desktopNudge()).toBeVisible();
    await page.locator('[data-desktop-app-dismiss]').click();
    await expect(home.desktopNudge()).toHaveCount(0);
    await page.reload();
    await expect(home.recentRoomLink('Analytical Engine')).toBeVisible();
    await expect(home.desktopNudge()).toHaveCount(0);

    await expectAccessible(page);
    await guards.assertClean();
  });
});
