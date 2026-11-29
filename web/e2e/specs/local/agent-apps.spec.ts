import { expectAccessible } from '../../fixtures/a11y';
import { startDaemon } from '../../fixtures/daemon';
import { attachGuards } from '../../fixtures/guards';
import { expect, test } from '../../fixtures/test';
import { LocalAgentsPageObject } from '../../pages/local.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';

test.describe('Local agent apps footer handoff @F34', () => {
  test('offers Manage agent apps entry from local agents section', async ({ page, coordinator }) => {
    const daemon = await startDaemon({ roomService: coordinator.origin });
    const guards = await attachGuards(page, daemon.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const local = new LocalAgentsPageObject(page);

    try {
      await page.goto(daemon.ticketUrl);
      await home.createRoom('Alice', 'Agent Apps Handoff');

      await room.openDetails();
      const appsLink = local.root().locator('a[href="/agent-apps"]');
      await expect(appsLink).toBeVisible();
      await expectAccessible(page);
    } finally {
      await guards.assertClean();
      await daemon.stop();
    }
  });
});
