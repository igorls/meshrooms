import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { expectNoHorizontalOverflow } from '../../fixtures/layout';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';
import { SidePanePage } from '../../pages/side-pane.page';
import { RoomDetailsPage } from '../../pages/room-details.page';
import { ComposerPage } from '../../pages/composer.page';

test.describe('M3 Room details & #161 members roster @F25 @F26 @mobile @i18n @cross', () => {
  test('displays 4 tabs without count badges, fits the shared side panel width cleanly, supports Arrow navigation & Escape focus return', async ({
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
      // Beside the conversation, room details takes the side panels' shared width (the default, 380px, here).
      const box = await pane.root().boundingBox();
      expect(box?.width).toBeCloseTo(380, 1);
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

  test('a long Shared tab scrolls inside the docked pane, never the page', async ({ page, coordinator }, testInfo) => {
    test.skip(testInfo.project.name.includes('mobile'), 'The pane docks beside the room only on wide screens');
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const details = new RoomDetailsPage(page);
    const composer = new ComposerPage(page);
    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'Docked Scroll Room');

    // Enough shared files to push the repository form, and its visually hidden label, past the window's edge.
    for (const round of [1, 2, 3]) {
      await composer.fileInput().setInputFiles(
        [1, 2, 3, 4].map(n => ({ name: `notes-${round}-${n}.txt`, mimeType: 'text/plain', buffer: Buffer.from(`notes ${round} ${n}`) }))
      );
      await expect(composer.sendButton()).toBeEnabled({ timeout: 10_000 });
      await composer.sendButton().click();
      await expect(composer.pendingFiles()).toHaveCount(0, { timeout: 10_000 });
    }

    await room.openDetails();
    await details.tab('Shared').click();
    await expect(page.locator('.mr-shared-tab__file')).toHaveCount(12);
    const sizes = await page.evaluate(() => ({ page: document.scrollingElement?.scrollHeight ?? 0, window: innerHeight }));
    expect(sizes.page, 'the page stretches past the window').toBeLessThanOrEqual(sizes.window);
  });
});
