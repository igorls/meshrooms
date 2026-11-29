import { expect, test } from '../../fixtures/test';
import { attachGuards } from '../../fixtures/guards';
import { LobbyPage } from '../../pages/lobby.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';
import { ShellPage } from '../../pages/shell.page';

test.describe('M1 shell banners @F3 @F6', () => {
  test('surfaces background join-alert banner and allows opening or dismissing it', async ({ people, coordinator }) => {
    const host = await people.create('Host');
    const guest = await people.create('Guest');

    const hostGuards = await attachGuards(host.page, coordinator.origin);
    const guestGuards = await attachGuards(guest.page, coordinator.origin);

    const hostHome = new RoomsHomePage(host.page);
    const hostRoom = new RoomPageObject(host.page);
    const hostShell = new ShellPage(host.page);

    await hostHome.goto(coordinator.origin);
    const roomA = await hostHome.createRoom('Host', 'Room Alpha');
    await expect(hostRoom.title()).toHaveText('Room Alpha', { timeout: 15_000 });
    await expect(hostShell.roomLink('Room Alpha')).toBeVisible({ timeout: 15_000 });

    await hostHome.goto(coordinator.origin);
    await hostHome.createRoom('Host', 'Room Beta');
    await expect(hostRoom.title()).toHaveText('Room Beta', { timeout: 15_000 });

    const guestLobby = new LobbyPage(guest.page);
    await guest.page.goto(`${coordinator.origin}/r/${roomA}`);
    await guestLobby.requestJoin('Guest');

    await expect(hostShell.joinAlertBanner()).toBeVisible({ timeout: 15_000 });
    await expect(hostShell.joinAlertBanner()).toContainText('Guest asked to join Room Alpha');
    await expect(hostShell.joinAlertBanner().getByRole('link', { name: 'Open room' })).toHaveAttribute('href', `/r/${roomA}`);

    await hostShell.joinAlertBanner().getByRole('button', { name: 'Dismiss' }).click();
    await expect(hostShell.joinAlertBanner()).toBeHidden();

    await hostGuards.assertClean();
    await guestGuards.assertClean();
  });
});
