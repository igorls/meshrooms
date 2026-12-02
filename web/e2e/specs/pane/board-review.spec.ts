import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';
import { BoardPage } from '../../pages/board.page';

// The Review stage: finished work waiting on a reviewer sits between In progress and Done, the card's quick action
// accepts it, and the wide board lays the four stages side by side.
test.describe('Task board Review stage @F24 @mobile', () => {
  test('a task goes to review, shows in its own column, and is accepted into Done', async ({ page, coordinator }, testInfo) => {
    const isMobile = testInfo.project.name.includes('mobile');
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const board = new BoardPage(page);
    const column = (name: RegExp) => board.root().getByRole('region', { name });

    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'Review Board');
    await room.openTasks();
    await board.newTaskInput().fill('Ship the editor');
    await board.addTaskButton().click();
    const card = board.taskCard('Ship the editor');
    await expect(card).toBeVisible();

    // Start it, then hand it in through the status menu.
    await card.getByRole('button', { name: 'Start' }).click();
    await expect(column(/^In progress/)).toContainText('Ship the editor');
    await card.getByRole('button', { name: 'Ship the editor' }).click();
    await card.getByRole('combobox', { name: 'Status' }).click();
    await page.getByRole('option', { name: 'In review' }).click();
    await expect(column(/^In review/)).toContainText('Ship the editor');
    await expect(column(/^In progress/)).not.toContainText('Ship the editor');
    // (The conversation folds one person's quick changes into one line, so "moved to In review" is covered by the
    // timeline's own tests, with changes minutes apart.)
    await expectAccessible(page);

    // The quick action on a card in review accepts it.
    const accept = card.getByRole('button', { name: 'Accept' });
    await expect(accept).toBeVisible();
    await accept.click();
    await expect(column(/^In review/)).not.toContainText('Ship the editor');
    // Done may be folded on a narrow board; its heading still counts the task.
    await expect(column(/^Done 1$/)).toBeVisible();

    if (!isMobile) {
      // Wide enough, the board shows the four stages side by side.
      await page.setViewportSize({ width: 1150, height: 800 });
      await expect(board.root()).toHaveClass(/\bis-wide\b/);
      const columns = board.root().locator('.mr-task-board__column');
      await expect(columns).toHaveCount(4);
      const tops = await columns.evaluateAll(els => els.map(el => Math.round(el.getBoundingClientRect().top)));
      expect(new Set(tops).size).toBe(1);
    }
  });
});
