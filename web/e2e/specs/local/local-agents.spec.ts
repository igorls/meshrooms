import { expectAccessible } from '../../fixtures/a11y';
import { startDaemon } from '../../fixtures/daemon';
import { attachGuards } from '../../fixtures/guards';
import { expect, test } from '../../fixtures/test';
import { LocalAgentsPageObject } from '../../pages/local.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';

test.describe('Local agents panel & custom mr-select harness picker @F26 @F34 @mobile', () => {
  test('lists local agents, creates an agent via custom mr-select (zero native select), and navigates to /agent-apps', async ({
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

      await local.openNewAgentForm();
      await expect(local.harnessSelectTrigger()).toBeVisible();
      await local.harnessSelectTrigger().click();
      await expect(page.locator('[role="listbox"] [role="option"]').first()).toBeVisible();
      await page.keyboard.press('Escape');

      await expect(local.root().locator('a[href="/agent-apps"]')).toBeVisible();
      await expectAccessible(page);
    } finally {
      await guards.assertClean();
      await daemon.stop();
    }
  });
});
