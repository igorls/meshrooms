import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomSettingsPageObject } from '../../pages/room-settings.page';

test.describe('Room name: Room settings behind it, and the host renaming the room, told in the conversation @F1 @mobile', () => {
  test('the host renames the room in Room settings, which its name opens', async ({ page, coordinator }) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);

    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'Launch prep');
    await expect(room.title()).toHaveText('Launch prep');

    // The name opens Room settings on General, with the keyboard on its tab.
    await room.titleButton().click();
    const settings = new RoomSettingsPageObject(page);
    await expect(settings.pageOf('general')).toBeVisible();
    await expect(settings.tab('general')).toBeFocused();
    await expectAccessible(page);

    // An empty name is refused here, before asking the room service.
    const field = settings.nameInput();
    await expect(field).toHaveValue('Launch prep');
    await expect(settings.saveNameButton()).toBeDisabled();
    await field.fill('   ');
    await settings.saveNameButton().click();
    await expect(settings.root().getByRole('alert')).toHaveText('Enter a name.');

    await field.fill('Launch week');
    await page.keyboard.press('Enter');
    await expect(settings.saveNameButton()).toBeDisabled();
    await expect(room.title()).toHaveText('Launch week');
    await settings.close();
    await expect(room.titleButton()).toBeFocused();
    // The conversation says so where it happened: a divider, not a message.
    const divider = page.locator('mr-room-rename-line');
    await expect(divider).toContainText('You renamed the room from Launch prep to Launch week');
    await expect(page.locator('article[mrMessageRow]')).toHaveCount(0);

    // A reload asks the room service again: the new name is the room's.
    await page.reload();
    await expect(room.title()).toHaveText('Launch week');
    await expect(divider).toHaveCount(1);

    await guards.assertClean();
  });
});
