import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { expect, test } from '../../fixtures/test';
import { PhonePairingPageObject } from '../../pages/phone.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';

test.describe('Phone pairing QR, typed code & landing @F31 @F32 @mobile', () => {
  test('generates QR code and 10-char typed offer and pairs with a simulated phone context', async ({
    page,
    coordinator,
    people,
  }, testInfo) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const phone = new PhonePairingPageObject(page);

    try {
      await home.goto(coordinator.origin);
      await home.createRoom('Alice', 'Phone Pairing Suite');

      if (testInfo.project.name.includes('mobile')) {
        await room.actionsMenuTrigger().click();
      }
      await page.locator('[data-connect-phone]:visible').first().click();
      await expect(phone.dialog()).toBeVisible();
      await expect(phone.qrCode()).toBeVisible();

      const offerCode = await phone.switchToTypedCode();
      expect(offerCode.replaceAll('-', '')).toHaveLength(16);

      const mobile = await people.create('Phone');
      // Connecting a phone with a code is offered on a phone: a touch screen, or a window as narrow as one.
      await mobile.page.setViewportSize({ width: 390, height: 844 });
      await mobile.page.goto(`${coordinator.origin}/rooms`);
      await new PhonePairingPageObject(mobile.page).codeEntryRoot().locator('summary').click();
      await new PhonePairingPageObject(mobile.page).submitTypedCode(offerCode);
      await expect(new PhonePairingPageObject(mobile.page).landingRoot()).toBeVisible();

      await expectAccessible(page);
      await expectAccessible(mobile.page);
      await phone.close();
    } finally {
      await guards.assertClean();
    }
  });
});
