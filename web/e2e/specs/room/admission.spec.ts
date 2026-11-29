import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { LobbyPage } from '../../pages/lobby.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';

test.describe('M1 host join request admission & decline @F3 @F12 @mobile', () => {
  test('host sees fingerprint key, declines one guest, and admits another guest into the room', async ({ people, coordinator }) => {
    const host = await people.create('Host');
    const guest1 = await people.create('Guest One');
    const guest2 = await people.create('Guest Two');

    const hostGuards = await attachGuards(host.page, coordinator.origin);
    const guest1Guards = await attachGuards(guest1.page, coordinator.origin);
    const guest2Guards = await attachGuards(guest2.page, coordinator.origin);

    const hostHome = new RoomsHomePage(host.page);
    const hostRoom = new RoomPageObject(host.page);
    await hostHome.goto(coordinator.origin);
    const roomId = await hostHome.createRoom('Host', 'Admission Studio');
    await expect(hostRoom.title()).toHaveText('Admission Studio');

    // Guest 1 asks -> host declines
    const lobby1 = new LobbyPage(guest1.page);
    await guest1.page.goto(`${coordinator.origin}/r/${roomId}`);
    await lobby1.requestJoin('Visitor One');
    await expect(hostRoom.requestRow('Visitor One')).toBeVisible({ timeout: 15_000 });
    await expect(hostRoom.requestRow('Visitor One')).toContainText(/Key [A-Za-z0-9-]+/);

    await hostRoom.declineButton('Visitor One').click();
    await expect(lobby1.host()).toContainText('The host declined your request', { timeout: 15_000 });

    // Guest 2 asks -> host admits -> Guest 2 enters admitted room
    const lobby2 = new LobbyPage(guest2.page);
    const room2 = new RoomPageObject(guest2.page);
    await guest2.page.goto(`${coordinator.origin}/r/${roomId}`);
    await lobby2.requestJoin('Visitor Two');
    await expect(hostRoom.requestRow('Visitor Two')).toBeVisible({ timeout: 15_000 });

    await expectAccessible(host.page);
    await hostRoom.admitButton('Visitor Two').click();

    await expect(room2.title()).toHaveText('Admission Studio', { timeout: 15_000 });
    await expect(hostRoom.subtitle()).toContainText('2 people');

    await hostGuards.assertClean();
    await guest1Guards.assertClean();
    await guest2Guards.assertClean();
  });
});
