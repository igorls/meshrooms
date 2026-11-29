import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { expectNoHorizontalOverflow } from '../../fixtures/layout';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';
import { SidePanePage } from '../../pages/side-pane.page';
import { RoomDetailsPage } from '../../pages/room-details.page';

test.describe('M3 Room details & #161 members roster @F25 @F26 @mobile @i18n @cross', () => {
  test('displays 4 tabs without count badges, fits 344px width cleanly, supports Arrow navigation & Escape focus return', async ({
    page,
    coordinator,
  }, testInfo) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const pane = new SidePanePage(page);
    const details = new RoomDetailsPage(page);

    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'Details Roster Suite');

    await room.openDetails();
    await expect(pane.root()).toBeVisible();

    const tabs = details.tabList().getByRole('tab');
    await expect(tabs).toHaveCount(4);

    // No numeric count badges on the 4 tab buttons themselves
    for (const label of await tabs.allInnerTexts()) {
      expect(label).not.toMatch(/\d/);
    }

    // Keyboard walk across the 4 tabs
    await details.tab('Members').focus();
    await page.keyboard.press('ArrowRight');
    await expect(details.tab('Shared')).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('ArrowRight');
    await expect(details.tab('Rules')).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('ArrowRight');
    await expect(details.tab('You')).toHaveAttribute('aria-selected', 'true');
    await details.tab('Members').click();

    await expect(details.personRows()).toHaveCount(1);
    await expect(details.personRows().first()).toContainText('Ada');

    if (!testInfo.project.name.includes('mobile')) {
      const box = await pane.root().boundingBox();
      expect(box?.width).toBeCloseTo(344, 1);
    } else {
      await expectNoHorizontalOverflow(page);
    }

    await expectAccessible(page);

    // Escape returns focus to the Room details toggle button on desktop
    await page.keyboard.press('Escape');
    await expect(pane.root()).toBeHidden();
    if (!testInfo.project.name.includes('mobile')) {
      await expect(room.detailsToggle()).toBeFocused();
    }
    await guards.assertClean();
  });
});
