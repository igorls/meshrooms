import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { expectNoHorizontalOverflow } from '../../fixtures/layout';
import { BoardPage } from '../../pages/board.page';
import { DecisionsPage } from '../../pages/decisions.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomSettingsPageObject } from '../../pages/room-settings.page';
import { SidePanePage } from '../../pages/side-pane.page';

test.describe('M1 room header, side panel, Invite dialog & compact breakpoint @F1 @F2 @F7 @mobile @cross', () => {
  test('opens and closes Work with aria-expanded + focus return, opens Members, opens Invite modal, handles ?work= (D16), and collapses at 601-760px', async ({ page, coordinator }, testInfo) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const decisions = new DecisionsPage(page);
    const board = new BoardPage(page);
    const pane = new SidePanePage(page);
    const settings = new RoomSettingsPageObject(page);

    await home.goto(coordinator.origin);
    const roomId = await home.createRoom('Ada', 'Header Suite');
    await expect(room.title()).toHaveText('Header Suite');

    const isMobile = testInfo.project.name.includes('mobile');
    if (!isMobile) {
      // Wide: Work is open on its first page in a new room, and closing it gives the focus to its button.
      await expect(room.workToggle()).toHaveAttribute('aria-expanded', 'true');
      await expect(pane.home()).toBeVisible();
      await pane.closeButton().click();
      await expect(room.sidePanel()).toHaveCount(0);
      await expect(room.workToggle()).toHaveAttribute('aria-expanded', 'false');
      await expect(room.workToggle()).toBeFocused();

      // Its sections open in the same panel, one after the other from the title.
      await room.openDecisions();
      await expect(decisions.panel()).toBeVisible();
      await room.openTasks();
      await expect(board.root()).toBeVisible();
      await expect(decisions.panel()).toBeHidden();
      await room.workToggle().click();
      await expect(room.sidePanel()).toHaveCount(0);

      // Members opens Room settings on its page, over the room.
      await expect(room.membersButton()).toContainText('1');
      await room.membersButton().click();
      await expect(settings.pageOf('members')).toContainText('Ada');
      await settings.close();
      await expect(room.membersButton()).toBeFocused();

      // Invite button opens global DialogService native <dialog>
      await room.inviteButton().click();
      const dialog = page.locator('dialog[mrDialog]');
      await expect(dialog).toBeVisible();
      await expect(dialog.locator('mr-person-invite input')).toHaveValue(new RegExp(`/r/${roomId}#k=[A-Za-z0-9_-]{43}(&h=[0-9a-f]{32,64})?$`));
      await dialog.getByRole('button', { name: 'Close' }).last().click();
      await expect(dialog).toHaveCount(0);

      // Verify single LayoutState.compact() source fixes the 601-760px defect
      await page.setViewportSize({ width: 680, height: 800 });
      await expect(room.header()).toHaveClass(/is-compact/);
      await expect(room.actionsMenuTrigger()).toBeVisible();
      await expect(room.workToggle()).toBeHidden();
      await expectNoHorizontalOverflow(page);

      // In the phone layout the panels are the row of room views; the menu keeps the actions.
      await expect(room.viewTab('chat')).toHaveAttribute('aria-selected', 'true');
      await expect(room.viewTab('home')).toBeVisible();
      await room.actionsMenuTrigger().click();
      await expect(room.actionsMenu()).toBeVisible();
      await expect(room.actionsMenu().getByRole('menuitem', { name: 'Find' })).toBeVisible();
      await expect(room.actionsMenu().getByRole('menuitem', { name: 'Activity', exact: true })).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(room.actionsMenu()).toBeHidden();
    } else {
      await expect(room.header()).toHaveClass(/is-compact/);
      await expect(room.backToRoomsLink()).toBeVisible();
      // The line under the name says who is here; Members is in the menu, and a page of what the name opens.
      await expect(room.subtitle()).toContainText('1 person');
      await room.openMembers();
      await expect(settings.pageOf('members')).toContainText('Ada');
      await settings.close();
      await expect(room.viewTab('chat')).toHaveAttribute('aria-selected', 'true');
      await room.viewTab('home').click();
      await expect(room.viewTab('home')).toHaveAttribute('aria-selected', 'true');
      await expect(room.sidePanel()).toBeVisible();
      await room.viewTab('chat').click();
      await expect(room.sidePanel()).toBeHidden();
      await expect(room.actionsMenuTrigger()).toBeVisible();
      await room.actionsMenuTrigger().click();
      await expect(room.actionsMenu()).toBeVisible();
      await expect(room.actionsMenu().getByRole('menuitem', { name: 'Find' })).toBeVisible();
      await expect(room.actionsMenu().getByRole('menuitem', { name: 'Activity', exact: true })).toHaveCount(0);
      await page.keyboard.press('Escape');
    }

    await expectAccessible(page);

    // D16: ?work= deep link opens work panel without overwriting meshrooms:side-panel
    await page.evaluate(() => localStorage.setItem('meshrooms:side-panel', 'tasks'));
    await page.goto(`${coordinator.origin}/r/${roomId}?work=task:demo-42`);
    await expect(room.sidePanel()).toBeVisible();
    await expect(page.locator('mr-this-work')).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('meshrooms:side-panel'))).toBe('tasks');

    await guards.assertClean();
  });
});
