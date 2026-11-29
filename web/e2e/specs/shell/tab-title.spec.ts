import { expect, test } from '../../fixtures/test';
import { attachGuards } from '../../fixtures/guards';
import { LobbyPage } from '../../pages/lobby.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';

test.describe('M1 tab title @F2 @F6', () => {
  test('composes room title and background waiting count in document.title', async ({ people, coordinator }) => {
    const host = await people.create('Host');
    const guest = await people.create('Guest');

    const hostGuards = await attachGuards(host.page, coordinator.origin);
    const guestGuards = await attachGuards(guest.page, coordinator.origin);

    const hostHome = new RoomsHomePage(host.page);
    const hostRoom = new RoomPageObject(host.page);

    await hostHome.goto(coordinator.origin);
    const roomA = await hostHome.createRoom('Host', 'Room Alpha');
    await expect(hostRoom.title()).toHaveText('Room Alpha');
    await expect(host.page).toHaveTitle('Room Alpha · Meshrooms');

    // Open second room so Room Alpha becomes a background room
    await hostHome.goto(coordinator.origin);
    await hostHome.createRoom('Host', 'Room Beta');
    await expect(hostRoom.title()).toHaveText('Room Beta');
    await expect(host.page).toHaveTitle('Room Beta · Meshrooms');

    // Guest asks to join Room Alpha -> Host tab title reflects (1 waiting)
    const guestLobby = new LobbyPage(guest.page);
    await guest.page.goto(`${coordinator.origin}/r/${roomA}`);
    await guestLobby.requestJoin('Guest');
    await expect(guestLobby.subheading()).toHaveText('Waiting for approval');

    await expect(host.page).toHaveTitle('(1 waiting) Room Beta · Meshrooms', { timeout: 15_000 });

    await hostGuards.assertClean();
    await guestGuards.assertClean();
  });
});
