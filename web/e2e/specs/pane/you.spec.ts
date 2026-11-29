import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomDetailsPage } from '../../pages/room-details.page';

test.describe('M3 You tab (mr-locale-picker, mr-theme-picker, preserveContent, devices) @F26 @F29 @mobile @i18n @cross', () => {
  test('renders custom pickers without native <select> and preserves code disclosure across tab switches', async ({
    page,
    coordinator,
  }) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const details = new RoomDetailsPage(page);

    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'You Suite');
    await room.openDetails();
    await details.tab('You').click();

    await expect(page.locator('select')).toHaveCount(0);
    await expect(details.root().locator('mr-locale-picker')).toBeVisible();
    await expect(details.root().locator('mr-theme-picker')).toBeVisible();

    // Expand add-device disclosure, enter code, switch tabs, and verify preserveContent keeps value
    await details.root().locator('.mr-you-tab__disclosure summary').first().click();
    await details.deviceCodeInput().fill('0123456789abcdef');
    await details.tab('Members').click();
    await details.tab('You').click();
    await expect(details.deviceCodeInput()).toHaveValue('0123456789abcdef');

    await expectAccessible(page);
    await guards.assertClean();
  });
});
