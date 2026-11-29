import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { expectNoHorizontalOverflow, expectTouchTargets } from '../../fixtures/layout';
import { LobbyPage } from '../../pages/lobby.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';

test.describe('M1 lobby states @F3 @mobile', () => {
  test('shows ask-to-join, pending, cancel, companion code, host-offline, and newcomer disclosure', async ({ people, coordinator }, testInfo) => {
    test.setTimeout(60_000);
    const host = await people.create('Host');
    const guest = await people.create('Guest');

    const hostGuards = await attachGuards(host.page, coordinator.origin);
    const guestGuards = await attachGuards(guest.page, coordinator.origin);

    const hostHome = new RoomsHomePage(host.page);
    await hostHome.goto(coordinator.origin);
    const roomId = await hostHome.createRoom('Host', 'Lobby Check');
    const hostRoom = new RoomPageObject(host.page);
    await expect(hostRoom.title()).toHaveText('Lobby Check');

    const guestLobby = new LobbyPage(guest.page);
    await guest.page.goto(`${coordinator.origin}/r/${roomId}`);
    await expect(guestLobby.heading()).toHaveText('Lobby Check');
    await expect(guestLobby.host()).toContainText('This browser remembers your identity');
    await expect(guestLobby.askToJoinButton()).toBeEnabled();

    await expectAccessible(guest.page);
    await expectNoHorizontalOverflow(guest.page);
    if (testInfo.project.name.includes('mobile')) {
      await expectTouchTargets(guest.page);
    }

    // Ask to join -> pending -> cancel
    await guestLobby.requestJoin('Guest');
    await expect(guestLobby.subheading()).toHaveText('Waiting for approval');
    await guestLobby.cancelRequestButton().click();
    await expect(guestLobby.askToJoinButton()).toBeVisible();

    // Existing identity -> companion confirmation code
    await guestLobby.existingIdentityButton().click();
    await expect(guestLobby.subheading()).toHaveText('Confirm on your other device');
    await expect(guestLobby.companionCode()).toBeVisible();
    await guestLobby.cancelRequestButton().click();
    await expect(guestLobby.askToJoinButton()).toBeVisible();

    // Host closes browser context -> presence expires (25s) -> guest sees host offline notice
    await hostGuards.assertClean();
    await host.close();
    await expect(guestLobby.hostOfflineNotice()).toBeVisible({ timeout: 35_000 });

    await guestGuards.assertClean();
  });
});
