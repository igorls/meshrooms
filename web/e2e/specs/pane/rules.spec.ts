import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomDetailsPage } from '../../pages/room-details.page';

test.describe('M3 Rules tab (#162 floor control & Danger zone) @F28 @mobile @cross', () => {
  test('renders three verbatim #162 floor options, notices on toggle, and inline delete confirm', async ({
    page,
    coordinator,
  }) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const details = new RoomDetailsPage(page);

    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'Rules Suite');
    await room.openDetails();
    await details.tab('Rules').click();

    await expect(details.floorOption('Only people')).toBeVisible();
    await expect(details.floorOption('People and agents')).toBeVisible();
    await expect(details.floorOption('Every message')).toBeVisible();

    await details.floorOption('People and agents').click();
    await expect(details.floorOption('People and agents')).toHaveAttribute('aria-pressed', 'true');

    await details.deleteRoomButton().click();
    await expect(details.inlineConfirm()).toBeVisible();
    await details.inlineConfirm().getByRole('button', { name: /^(?:Cancel|Cancelar)$/i }).click();
    await expect(details.inlineConfirm()).toHaveCount(0);

    await expectAccessible(page);
    await guards.assertClean();
  });
});
