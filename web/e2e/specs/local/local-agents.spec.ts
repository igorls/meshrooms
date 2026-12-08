import { expectAccessible } from '../../fixtures/a11y';
import { startDaemon } from '../../fixtures/daemon';
import { attachGuards } from '../../fixtures/guards';
import { expect, test } from '../../fixtures/test';
import { LocalAgentsPageObject } from '../../pages/local.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';

test.describe('Local agents panel & new-agent dialog @F26 @F34 @mobile', () => {
  test('lists local agents, opens the new-agent dialog with its agent app choices, and links to /agent-apps', async ({
    page,
    coordinator,
  }) => {
    test.setTimeout(60_000);
    const daemon = await startDaemon({ roomService: coordinator.origin });
    const guards = await attachGuards(page, daemon.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const local = new LocalAgentsPageObject(page);

    try {
      await page.goto(daemon.ticketUrl);
      await home.createRoom('Alice', 'Local Agents Suite');

      await room.openDetails();
      await expect(local.root()).toBeVisible();
      await expect(local.root().locator('select')).toHaveCount(0);

      await local.openNewAgentDialog();
      await expect(local.newAgentDialog()).toBeVisible();
      await expect(local.appChoices().first()).toBeVisible();
      await expectAccessible(page);
      await page.keyboard.press('Escape');
      await expect(local.newAgentDialog()).toHaveCount(0);

      await expect(local.root().locator('a[href="/agent-apps"]')).toBeVisible();
      await expectAccessible(page);
    } finally {
      await guards.assertClean();
      await daemon.stop();
    }
  });
});
