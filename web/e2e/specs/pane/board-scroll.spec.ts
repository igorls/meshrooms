import { expect, test } from '../../fixtures/test';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';
import { BoardPage } from '../../pages/board.page';
import { RoomDetailsPage } from '../../pages/room-details.page';

// A long task list scrolls with the wheel or a finger in every layout of the board: beside the conversation, covering
// it as four columns (a laptop-sized window, here a short one), and on a phone. A wheel never scrolls a box whose
// overflow is clipped, so this fails where cards are cut off with nothing to scroll.
test.describe('Task board scrolling @F24 @mobile', () => {
  test('the last of many tasks can be scrolled into view', async ({ page, coordinator }, testInfo) => {
    test.setTimeout(120_000);
    const isMobile = testInfo.project.name.includes('mobile');
    // The scroll is driven by the mouse wheel, which Playwright's mobile WebKit doesn't have; mobile Chromium covers the phone.
    test.skip(isMobile && testInfo.project.name.startsWith('webkit'), 'Playwright mobile WebKit has no mouse wheel.');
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
      const viewport = await page.evaluate(() => ({
        scrollHeight: document.documentElement.scrollHeight,
        innerHeight: window.innerHeight,
        scrollY: window.scrollY,
      }));
      expect(viewport.scrollHeight, `outer document must not exceed viewport at ${size.width}×${size.height}`).toBeLessThanOrEqual(
        viewport.innerHeight,
      );
      expect(viewport.scrollY, `outer window must not scroll at ${size.width}×${size.height}`).toBe(0);
      // Back to the top for the next size.
      await page.mouse.wheel(0, -20_000);
    }
  });

  test('many tasks with issue chips and tooltips never stretch or scroll the outer document', async ({
    page,
    coordinator,
  }, testInfo) => {
    test.setTimeout(120_000);
    test.skip(testInfo.project.name.includes('mobile'), 'Docked task board with hover tooltips is desktop-only.');
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const board = new BoardPage(page);
    const details = new RoomDetailsPage(page);

    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'Issue Chip Board');

    await room.openDetails();
    await details.tab('Shared').click();
    await details.repoInput().fill('acme/app');
    await details.pinRepoButton().click();
    await expect(details.root()).toContainText('acme/app');

    await room.openTasks();
    const count = 15;
    for (let i = 1; i <= count; i++) {
      await board.newTaskInput().fill(`https://github.com/acme/app/issues/${100 + i}`);
      await board.addTaskButton().click();
      await expect(board.taskCards()).toHaveCount(i);
    }

    await expect(board.root().locator('.mr-issue-chip')).toHaveCount(count);

    // Hover an issue chip long enough for its tooltip (and CDK AriaDescriber container) to open.
    await board.root().locator('.mr-issue-chip').first().hover();
    await expect(page.locator('.mr-tooltip')).toBeVisible({ timeout: 5_000 });

    // Scroll inside the task board and verify the board scrolls while the outer document stays locked.
    await expect
      .poll(
        async () => {
          await page.mouse.wheel(0, 400);
          return page.evaluate(() => document.querySelector<HTMLElement>('.mr-task-board__aside')?.scrollTop ?? 0);
        },
        { message: 'inner task board should scroll on wheel', timeout: 5_000 },
      )
      .toBeGreaterThan(0);

    const metrics = await page.evaluate(() => {
      const shell = document.querySelector<HTMLElement>('mr-rooms-shell');
      const aside = document.querySelector<HTMLElement>('.mr-task-board__aside');
      return {
        scrollHeight: document.documentElement.scrollHeight,
        innerHeight: window.innerHeight,
        scrollY: window.scrollY,
        shellScrollTop: shell?.scrollTop ?? -1,
        asideScrollHeight: aside?.scrollHeight ?? 0,
        asideClientHeight: aside?.clientHeight ?? 0,
        asideScrollTop: aside?.scrollTop ?? 0,
      };
    });

    expect(metrics.asideScrollHeight).toBeGreaterThan(metrics.asideClientHeight);
    expect(metrics.asideScrollTop).toBeGreaterThan(0);
    expect(metrics.scrollHeight).toBeLessThanOrEqual(metrics.innerHeight);
    expect(metrics.scrollY).toBe(0);
    expect(metrics.shellScrollTop).toBe(0);

    // Even trying to programmatically scroll the window cannot push the joined shell off-screen.
    await page.evaluate(() => window.scrollTo(0, 500));
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
  });
});
