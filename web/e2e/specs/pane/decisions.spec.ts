import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';
import { DecisionsPage } from '../../pages/decisions.page';

test.describe('M3 Decisions panel & cards @F18 @F30 @mobile @i18n @cross', () => {
  test('opens Decisions panel with SVG close button and closes via Escape returning focus', async ({
    page,
    coordinator,
  }, testInfo) => {
    const isMobile = testInfo.project.name.includes('mobile');
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const decisions = new DecisionsPage(page);

    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'Decisions Suite');
    await room.openDecisions();

    await expect(decisions.panel()).toBeVisible();
    // A phone's panel is left through the row of room views, so it draws no close button of its own.
    if (!isMobile) {
      await expect(decisions.closeButton().locator('svg')).toHaveCount(1);
    }

    await expectAccessible(page);

    await page.keyboard.press('Escape');
    await expect(decisions.panel()).toBeHidden();
    if (!isMobile) {
      await expect(room.decisionsToggle()).toBeFocused();
    }
    await guards.assertClean();
  });
});
