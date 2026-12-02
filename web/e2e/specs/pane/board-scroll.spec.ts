import { expect, test } from '../../fixtures/test';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';
import { BoardPage } from '../../pages/board.page';

// A long task list scrolls with the wheel or a finger in every layout of the board: beside the conversation, covering
// it as four columns (a laptop-sized window, here a short one), and on a phone. A wheel never scrolls a box whose
// overflow is clipped, so this fails where cards are cut off with nothing to scroll.
test.describe('Task board scrolling @F24 @mobile', () => {
  test('the last of many tasks can be scrolled into view', async ({ page, coordinator }, testInfo) => {
    test.setTimeout(120_000);
    const isMobile = testInfo.project.name.includes('mobile');
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const board = new BoardPage(page);

    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'Long Board');
    await room.openTasks();

    const count = 12;
    for (let i = 1; i <= count; i++) {
      await board.newTaskInput().fill(`Task ${i}: a title long enough to take two lines in a narrow column`);
      await board.addTaskButton().click();
      await expect(board.taskCards()).toHaveCount(i);
      await expect(board.newTaskInput()).toHaveValue('');
    }

    // At 1440 the board sits beside the conversation as one column; at 1150 it covers the room as four.
    const sizes = isMobile
      ? [{ width: 390, height: 844, wide: false }]
      : [{ width: 1440, height: 900, wide: false }, { width: 1150, height: 450, wide: true }];
    for (const size of sizes) {
      await page.setViewportSize(size);
      await expect(board.root()).toHaveClass(size.wide ? /\bis-wide\b/ : /^(?!.*\bis-wide\b)/);
      const first = board.taskCards().first();
      const last = board.taskCards().last();
      await expect(first).toBeVisible();
      await first.hover();
      await expect
        .poll(
          async () => {
            await page.mouse.wheel(0, 400);
            return last.evaluate(
              el =>
                new Promise<boolean>(resolve => {
                  const io = new IntersectionObserver(([entry]) => {
                    io.disconnect();
                    resolve(entry.intersectionRatio > 0.9);
                  });
                  io.observe(el);
                }),
            );
          },
          { message: `the last task scrolls fully into view at ${size.width}×${size.height}`, timeout: 10_000 },
        )
        .toBe(true);
      // Back to the top for the next size.
      await page.mouse.wheel(0, -20_000);
    }
  });
});
