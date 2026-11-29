import { expect, test } from '../../fixtures/test';
import { attachGuards } from '../../fixtures/guards';
import { LobbyPage } from '../../pages/lobby.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';
import { ShellPage } from '../../pages/shell.page';

test.describe('M1 background rooms badges @F6', () => {
  test('renders waiting badge on background room link in rail when join request arrives', async ({ people, coordinator }) => {
    const host = await people.create('Host');
    const guest = await people.create('Guest');

    const hostGuards = await attachGuards(host.page, coordinator.origin);
    const guestGuards = await attachGuards(guest.page, coordinator.origin);

    const hostHome = new RoomsHomePage(host.page);
    const hostRoom = new RoomPageObject(host.page);
    const hostShell = new ShellPage(host.page);

    await hostHome.goto(coordinator.origin);
    const roomA = await hostHome.createRoom('Host', 'Background Alpha');
    await expect(hostRoom.title()).toHaveText('Background Alpha');

    await hostHome.goto(coordinator.origin);
    await hostHome.createRoom('Host', 'Active Beta');
    await expect(hostRoom.title()).toHaveText('Active Beta');

    const guestLobby = new LobbyPage(guest.page);
    await guest.page.goto(`${coordinator.origin}/r/${roomA}`);
    await guestLobby.requestJoin('Guest');

    await expect(hostShell.roomLink('Background Alpha')).toContainText('1 waiting to join', {
      timeout: 15_000,
    });

    await hostGuards.assertClean();
    await guestGuards.assertClean();
  });
});
