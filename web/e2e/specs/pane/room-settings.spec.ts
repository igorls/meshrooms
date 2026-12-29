import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { expectNoHorizontalOverflow } from '../../fixtures/layout';
import { ComposerPage } from '../../pages/composer.page';
import { FilesPage } from '../../pages/files.page';
import { RoomPageObject } from '../../pages/room.page';
import { ROOM_SETTINGS_TABS, RoomSettingsPageObject } from '../../pages/room-settings.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';

test.describe('Room settings & #161 members roster @F25 @F26 @mobile @i18n @cross', () => {
  test('has five pages at one size, walked with the arrow keys, and gives the focus back to what opened it', async ({
    page,
    coordinator,
  }, testInfo) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const settings = new RoomSettingsPageObject(page);

    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'Settings Roster Suite');

    await room.openMembers();
    await expect(settings.tabList().getByRole('tab')).toHaveCount(5);
    await expect(settings.personRows()).toHaveCount(1);
    await expect(settings.personRows().first()).toContainText('Ada');

    await settings.tab('general').click();
    await settings.tab('general').focus();
    const box = await settings.root().boundingBox();
    for (const [i, tab] of ROOM_SETTINGS_TABS.entries()) {
      if (i > 0) await page.keyboard.press('ArrowRight');
      await expect(settings.tab(tab)).toHaveAttribute('aria-selected', 'true');
      await expect(settings.pageOf(tab)).toBeVisible();
      // The dialog does not change size from page to page.
      expect(Math.round((await settings.root().boundingBox())!.height)).toBe(Math.round(box!.height));
      await expectNoHorizontalOverflow(page);
      await expectAccessible(page);
    }

    await page.keyboard.press('Escape');
    await expect(settings.root()).toHaveCount(0);
    await expect(testInfo.project.name.includes('mobile') ? room.actionsMenuTrigger() : room.membersButton()).toBeFocused();
    await guards.assertClean();
  });

  test('a long list of files scrolls inside the docked Work panel, never the page', async ({ page, coordinator }, testInfo) => {
    test.skip(testInfo.project.name.includes('mobile'), 'The panel docks beside the room only on wide screens');
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const files = new FilesPage(page);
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

    await room.openFiles();
    // A few to start with, and the rest when asked.
    await expect(files.sharedFileRows()).toHaveCount(5);
    await files.moreFilesButton().click();
    await expect(files.sharedFileRows()).toHaveCount(12);
    const sizes = await page.evaluate(() => ({ page: document.scrollingElement?.scrollHeight ?? 0, window: innerHeight }));
    expect(sizes.page, 'the page stretches past the window').toBeLessThanOrEqual(sizes.window);
  });
});
