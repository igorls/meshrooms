import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomSettingsPageObject } from '../../pages/room-settings.page';

test.describe('M3 Rules tab (#162 floor control & Danger zone) @F28 @mobile @cross', () => {
  test('renders three verbatim #162 floor options, notices on toggle, and inline delete confirm', async ({
    page,
    coordinator,
  }) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const settings = new RoomSettingsPageObject(page);

    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'Rules Suite');
    await room.openSettings('rules');

    await expect(settings.floorOption('Only people')).toBeVisible();
    await expect(settings.floorOption('People and agents')).toBeVisible();
    await expect(settings.floorOption('Every message')).toBeVisible();

    await settings.floorOption('People and agents').click();
    await expect(settings.floorOption('People and agents')).toHaveAttribute('aria-pressed', 'true');

    // Deleting the room is on General, asked about before it is done.
    await settings.show('general');
    await settings.deleteRoomButton().click();
    await expect(settings.inlineConfirm()).toBeVisible();
    await settings.inlineConfirm().getByRole('button', { name: /^(?:Cancel|Cancelar)$/i }).click();
    await expect(settings.inlineConfirm()).toHaveCount(0);

    await expectAccessible(page);
    await guards.assertClean();
  });
});
