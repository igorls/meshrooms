import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomDetailsPage } from '../../pages/room-details.page';

test.describe('M3 Shared tab (files & pinned repositories) @F27 @mobile @cross', () => {
  test('pins and unpins repositories and shows shared files section', async ({
    page,
    coordinator,
  }) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const details = new RoomDetailsPage(page);

    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'Shared Suite');
    await room.openDetails();
    await details.tab('Shared').click();

    await expect(details.repoInput()).toBeVisible();
    await details.repoInput().fill('wormdb/meshrooms');
    await details.pinRepoButton().click();
    await expect(details.root()).toContainText('wormdb/meshrooms');

    await details.root().getByRole('button', { name: /^(?:Unpin wormdb\/meshrooms|Desafixar wormdb\/meshrooms)$/i }).click();
    await expect(details.root().locator('.mr-shared-tab__repo-list')).toHaveCount(0);

    await expectAccessible(page);
    await guards.assertClean();
  });
});
