import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { expectNoHorizontalOverflow } from '../../fixtures/layout';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';
import { SidePanePage } from '../../pages/side-pane.page';
import { ThisWorkPage } from '../../pages/this-work.page';
import { BoardPage } from '../../pages/board.page';

test.describe('Work panel @F18 @F22 @F24 @mobile @i18n @cross', () => {
  test('its first page keeps to the sections and what is being worked on, opens a task and leads back', async ({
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

    // Nothing going on yet: the first page says so, with the four sections above
    await room.openWork();
    await expect(pane.sectionRows()).toHaveCount(4);
    await expect(pane.home()).toContainText(isPtBr ? 'Nada está esperando por você.' : 'Nothing is waiting for you.');

    // A task somebody works on is on the first page; one still to do is only in Tasks
    await room.openTasks();
    await expect(board.root()).toBeVisible();
    await board.newTaskInput().fill('Audit M3 side pane');
    await board.addTaskButton().click();
    await expect(board.taskCard('Audit M3 side pane')).toBeVisible();
    await room.openWork();
    await expect(pane.sectionRow('tasks')).toContainText('1');
    await expect(pane.workingRow('Audit M3 side pane')).toHaveCount(0);
    await room.openTasks();
    await board.advanceButton('Audit M3 side pane').click();
    await room.openWork();
    await expect(pane.workingRow('Audit M3 side pane')).toBeVisible();

    // Select the row -> its heading is focused; the arrow leads back to the first page
    await pane.workingRow('Audit M3 side pane').click();
    await expect(work.detailTitle()).toBeFocused();
    await work.statusToggleOption(isPtBr ? 'Em revisão' : 'In review').click();
    await expect(work.statusToggleOption(isPtBr ? 'Em revisão' : 'In review')).toHaveAttribute('aria-pressed', 'true');
    await pane.root().locator('[data-work-back]').click();
    await expect(pane.home()).toBeVisible();

    if (testInfo.project.name.includes('mobile')) {
      // On a phone the row of room views leads back to the conversation.
      await expect(room.viewTab('home')).toHaveAttribute('aria-selected', 'true');
      await expect(room.viewTab('chat')).toBeVisible();
      await expectNoHorizontalOverflow(page);
    }

    await expectAccessible(page);
    await guards.assertClean();
  });
});
