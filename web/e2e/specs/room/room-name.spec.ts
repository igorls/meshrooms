import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';

test.describe('Room name: its options, and the host renaming the room, told in the conversation @F1 @mobile', () => {
  test('the host renames the room from its name; the links open Room details on their tab', async ({ page, coordinator }) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);

    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'Launch prep');
    await expect(room.title()).toHaveText('Launch prep');

    // The name opens the room's options, with the keyboard on its first control.
    await room.titleButton().click();
    const options = room.roomOptions();
    await expect(options).toBeVisible();
    await expect(room.titleButton()).toHaveAttribute('aria-expanded', 'true');
    const rename = options.getByRole('button', { name: 'Rename Launch prep' });
    await expect(rename).toBeFocused();
    await expectAccessible(page);

    // An empty name is refused here, before asking the room service.
    await rename.click();
    const field = options.getByLabel('Room name');
    await expect(field).toBeFocused();
    await expect(field).toHaveValue('Launch prep');
    await field.fill('   ');
    await options.getByRole('button', { name: 'Save' }).click();
    await expect(options.getByRole('alert')).toHaveText('Enter a name.');

    // Escape in the field leaves the field, not the panel.
    await page.keyboard.press('Escape');
    await expect(options).toBeVisible();
    await expect(rename).toBeFocused();

    await rename.click();
    await field.fill('Launch week');
    await page.keyboard.press('Enter');
    await expect(options).toBeHidden();
    await expect(room.title()).toHaveText('Launch week');
    await expect(room.titleButton()).toBeFocused();
    // The conversation says so where it happened: a divider, not a message.
    const divider = page.locator('mr-room-rename-line');
    await expect(divider).toContainText('You renamed the room from Launch prep to Launch week');
    await expect(page.locator('article[mrMessageRow]')).toHaveCount(0);

    // The links open Room details on their own tab.
    await room.titleButton().click();
    await options.getByRole('button', { name: 'Room rules' }).click();
    await expect(options).toBeHidden();
    await expect(room.sidePanel()).toBeVisible();
    await expect(room.sidePanel().getByRole('tab', { name: 'Rules' })).toHaveAttribute('aria-selected', 'true');

    // A reload asks the room service again: the new name is the room's.
    await page.reload();
    await expect(room.title()).toHaveText('Launch week');
    await expect(divider).toHaveCount(1);

    await guards.assertClean();
  });
});
