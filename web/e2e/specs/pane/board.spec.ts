import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';
import { BoardPage } from '../../pages/board.page';

test.describe('M3 Task board, mr-select filters, Done fold, and ResizeHandle @F24 @F30 @mobile @i18n @cross', () => {
  test('creates tasks, toggles meshrooms:board-done fold, and uses custom Aria mr-select controls without native <select>', async ({
    page,
    coordinator,
  }, testInfo) => {
    const isMobile = testInfo.project.name.includes('mobile');
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const board = new BoardPage(page);

    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'Board Suite');
    await room.openTasks();

    await expect(board.root()).toBeVisible();
    await expect(page.locator('select')).toHaveCount(0);

    await board.newTaskInput().fill('Ship angular M3 task board');
    await board.addTaskButton().click();
    await expect(board.taskCard('Ship angular M3 task board')).toBeVisible();

    // Toggle Done fold and verify storage persistence
    const beforeExpanded = await board.doneFold().getAttribute('aria-expanded');
    const nextExpanded = beforeExpanded === 'true' ? 'false' : 'true';
    await board.doneFold().click();
    await expect(board.doneFold()).toHaveAttribute('aria-expanded', nextExpanded);
    expect(await page.evaluate(() => localStorage.getItem('meshrooms:board-done'))).toBe(
      nextExpanded === 'true' ? 'open' : 'closed'
    );

    await expectAccessible(page);

    if (isMobile) {
      await room.closePanel();
    } else {
      await board.closeButton().click();
    }
    await expect(board.root()).toBeHidden();
    if (!isMobile) {
      await expect(room.workToggle()).toBeFocused();

      // Escape closes the board like every other section, but an open list inside it takes the key first.
      await room.openTasks();
      await board.root().getByRole('combobox').first().click();
      await expect(page.getByRole('listbox')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('listbox')).toBeHidden();
      await expect(board.root()).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(board.root()).toBeHidden();
      await expect(room.workToggle()).toBeFocused();
    }
    await guards.assertClean();
  });
});
