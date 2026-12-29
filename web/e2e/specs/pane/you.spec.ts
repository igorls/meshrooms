import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomSettingsPageObject } from '../../pages/room-settings.page';

test.describe('Room settings: You in this room (picture, devices) @F26 @F29 @mobile @i18n @cross', () => {
  test('adds a device by its code, without a native <select>, and leaves language and appearance to the app’s Settings', async ({
    page,
    coordinator,
  }) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const settings = new RoomSettingsPageObject(page);

    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'You Suite');
    await room.openSettings('you');

    await expect(page.locator('select')).toHaveCount(0);
    await expect(settings.root().locator('mr-locale-picker, mr-theme-picker')).toHaveCount(0);

    // Expand add-device disclosure, enter code, switch tabs, and verify preserveContent keeps value
    await settings.root().locator('.mr-you-tab__disclosure summary').first().click();
    await settings.deviceCodeInput().fill('0123456789abcdef');
    await settings.show('members');
    await settings.show('you');
    await expect(settings.deviceCodeInput()).toHaveValue('0123456789abcdef');

    await expectAccessible(page);
    await guards.assertClean();
  });
});
