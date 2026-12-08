import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { expect, test } from '../../fixtures/test';
import { PhonePairingPageObject } from '../../pages/phone.page';
import { RoomDetailsPage } from '../../pages/room-details.page';
import { RoomPageObject } from '../../pages/room.page';
import { LobbyPage } from '../../pages/lobby.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';

test.describe('History pairing code flow @F31 @mobile', () => {
  test('opens disclosure and enables Approve my device once 16-char code is entered', async ({
    page,
    coordinator,
  }) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const details = new RoomDetailsPage(page);
    const pairing = new PhonePairingPageObject(page);

    try {
      await home.goto(coordinator.origin);
      await home.createRoom('Alice', 'History Pairing Suite');

      await room.openDetails();
      await details.tab('You').click();
      const history = pairing.historyPairingRoot();
      await history.locator('summary').click();

      const submitBtn = history.locator('button[type="submit"]');
      await expect(submitBtn).toBeDisabled();

      await history.locator('input').fill('0123456789abcdef');
      await expect(submitBtn).toBeEnabled();
      await expectAccessible(page);
    } finally {
      await guards.assertClean();
    }
  });

  test('with the host approving devices, the code form leaves its waiting text once the host admits the device', async ({
    people,
    relayCoordinator: coordinator,
  }) => {
    // The relay carries the host's signed rosters: without it a room has none, and nothing is listed by one.
    test.setTimeout(120_000);
    const host = await people.create('Host');
    const member = await people.create('Sam');
    const tablet = await people.create('Tablet');

    // The host turns on approval of new devices, and admits Sam.
    const hostHome = new RoomsHomePage(host.page);
    await hostHome.goto(coordinator.origin);
    const roomId = await hostHome.createRoom('Host', 'Approval Pairing');
    const hostRoom = new RoomPageObject(host.page);
    await expect(hostRoom.title()).toHaveText('Approval Pairing');
    await hostRoom.openDetails();
    await new RoomDetailsPage(host.page).tab('Rules').click();
    const approve = host.page.locator('label', { hasText: 'Approve new devices' });
    await approve.locator('strong').click();
    await expect(approve.locator('input')).toBeChecked();

    const memberLobby = new LobbyPage(member.page);
    await member.page.goto(`${coordinator.origin}/r/${roomId}`);
    await memberLobby.requestJoin('Sam');
    await hostRoom.admitButton('Sam').click();
    const memberRoom = new RoomPageObject(member.page);
    await expect(memberRoom.title()).toHaveText('Approval Pairing', { timeout: 20_000 });

    // Sam's tablet asks with a device code; Sam types it in the room's You tab.
    const tabletLobby = new LobbyPage(tablet.page);
    await tablet.page.goto(`${coordinator.origin}/r/${roomId}`);
    await tabletLobby.existingIdentityButton().click();
    await expect(tabletLobby.companionCode()).toBeVisible({ timeout: 15_000 });
    const code = ((await tabletLobby.companionCode().textContent()) ?? '').replace(/\s+/g, '');

    await memberRoom.openDetails();
    await new RoomDetailsPage(member.page).tab('You').click();
    const history = new PhonePairingPageObject(member.page).historyPairingRoot();
    await history.locator('summary').click();
    await history.locator('input').fill(code);
    await history.locator('button[type="submit"]').click();
    await expect(history).toContainText('Identity confirmed. The host can now admit your device.', { timeout: 20_000 });

    // The host admits it: the form follows the verified roster, with no reload.
    // The host sees it under Sam's name, as Sam's confirmed companion device, and admits it.
    await expect(hostRoom.requestRow('Sam')).toContainText('Confirmed companion device', { timeout: 20_000 });
    await hostRoom.admitButton('Sam').click();
    await expect(history).toContainText('Your device is approved.', { timeout: 30_000 });
    await expect(history).not.toContainText('Identity confirmed.');
  });
});
