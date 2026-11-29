import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { expect, test } from '../../fixtures/test';
import { PhonePairingPageObject } from '../../pages/phone.page';
import { RoomDetailsPage } from '../../pages/room-details.page';
import { RoomPageObject } from '../../pages/room.page';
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
});
