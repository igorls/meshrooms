import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { expectNoHorizontalOverflow } from '../../fixtures/layout';
import { BoardPage } from '../../pages/board.page';
import { DecisionsPage } from '../../pages/decisions.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';

test.describe('M1 room header, side panel, Invite dialog & compact breakpoint @F1 @F2 @F7 @mobile @cross', () => {
  test('toggles side panels with aria-expanded + focus return, opens Invite modal, handles ?work= (D16), and collapses at 601-760px', async ({ page, coordinator }, testInfo) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const decisions = new DecisionsPage(page);
    const board = new BoardPage(page);

    await home.goto(coordinator.origin);
    const roomId = await home.createRoom('Ada', 'Header Suite');
    await expect(room.title()).toHaveText('Header Suite');

    const isMobile = testInfo.project.name.includes('mobile');
    if (!isMobile) {
      // Wide desktop: toggles Decisions / Tasks / Details and returns focus on Close
      await expect(room.decisionsToggle()).toHaveAttribute('aria-expanded', 'false');
      await room.decisionsToggle().click();
      await expect(room.decisionsToggle()).toHaveAttribute('aria-expanded', 'true');
      await expect(decisions.panel()).toBeVisible();

      await decisions.closeButton().click();
      await expect(decisions.panel()).toBeHidden();
      await expect(room.decisionsToggle()).toHaveAttribute('aria-expanded', 'false');
      await expect(room.decisionsToggle()).toBeFocused();

      await room.tasksToggle().click();
      await expect(board.root()).toBeVisible();
      await room.detailsToggle().click();
      await expect(room.sidePanel()).toContainText('Room details');
      await room.sidePanel().getByRole('button', { name: /Close Room details/i }).click();

      // Invite button opens global DialogService native <dialog>
      await room.inviteButton().click();
      const dialog = page.locator('dialog[mrDialog]');
      await expect(dialog).toBeVisible();
      await expect(dialog.locator('mr-person-invite input')).toHaveValue(new RegExp(`/r/${roomId}$`));
      await dialog.getByRole('button', { name: 'Close' }).last().click();
      await expect(dialog).toHaveCount(0);

      // Verify single LayoutState.compact() source fixes the 601-760px defect
      await page.setViewportSize({ width: 680, height: 800 });
      await expect(room.header()).toHaveClass(/is-compact/);
      await expect(room.actionsMenuTrigger()).toBeVisible();
      await expect(room.decisionsToggle()).toBeHidden();
      await expectNoHorizontalOverflow(page);

      await room.actionsMenuTrigger().click();
      await expect(room.actionsMenu()).toBeVisible();
      await expect(room.actionsMenu().getByRole('menuitem', { name: 'This work' })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(room.actionsMenu()).toBeHidden();
    } else {
      await expect(room.header()).toHaveClass(/is-compact/);
      await expect(room.backToRoomsLink()).toBeVisible();
      await expect(room.actionsMenuTrigger()).toBeVisible();
      await room.actionsMenuTrigger().click();
      await expect(room.actionsMenu()).toBeVisible();
      await expect(room.actionsMenu().getByRole('menuitem', { name: 'This work' })).toBeVisible();
      await page.keyboard.press('Escape');
    }

    await expectAccessible(page);

    // D16: ?work= deep link opens work panel without overwriting meshrooms:side-panel
    await page.evaluate(() => localStorage.setItem('meshrooms:side-panel', 'details:room'));
    await page.goto(`${coordinator.origin}/r/${roomId}?work=task:demo-42`);
    await expect(room.sidePanel()).toBeVisible();
    await expect(page.locator('mr-this-work')).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('meshrooms:side-panel'))).toBe('details:room');

    await guards.assertClean();
  });
});
