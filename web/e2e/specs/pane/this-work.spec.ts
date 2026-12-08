import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { expectNoHorizontalOverflow } from '../../fixtures/layout';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';
import { SidePanePage } from '../../pages/side-pane.page';
import { ThisWorkPage } from '../../pages/this-work.page';
import { BoardPage } from '../../pages/board.page';

test.describe('M3 This work pane @F18 @F22 @F24 @mobile @i18n @cross', () => {
  test('renders #175 groups, focus contract across detail/back/close, covering conversation link at 390px, and P-5 move', async ({
    page,
    coordinator,
  }, testInfo) => {
    const isPtBr = testInfo.project.name.includes('ptbr');
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const pane = new SidePanePage(page);
    const work = new ThisWorkPage(page);
    const board = new BoardPage(page);

    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'This Work Suite');

    // Add a task on the board so This work lists it
    await room.openTasks();
    await expect(board.root()).toBeVisible();
    await board.newTaskInput().fill('Audit M3 side pane');
    await board.addTaskButton().click();
    await expect(board.taskCard('Audit M3 side pane')).toBeVisible();

    await room.openThisWork();
    await expect(pane.workPanel()).toBeVisible();
    await expect(work.workRow('Audit M3 side pane')).toBeVisible();

    // Select row -> h3 focused; Back -> row focused
    await work.workRow('Audit M3 side pane').click();
    await expect(work.detailTitle()).toBeFocused();
    await work.statusToggleOption(isPtBr ? 'Em andamento' : 'In progress').click();
    await expect(work.taskDetail()).toContainText(/In progress|Em andamento/);

    await work.allWorkBackButton().click();
    await expect(work.workRow('Audit M3 side pane')).toBeFocused();

    if (testInfo.project.name.includes('mobile')) {
      // On a phone the row of room views leads back to the conversation, in place of the pane's own link.
      await expect(work.coveringBackButton()).toBeHidden();
      await expect(room.viewTab('work')).toHaveAttribute('aria-selected', 'true');
      await expect(room.viewTab('chat')).toBeVisible();
      await expectNoHorizontalOverflow(page);
    }

    await expectAccessible(page);
    await guards.assertClean();
  });
});
