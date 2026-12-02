import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { ShellPage } from '../../pages/shell.page';

test.describe('Create a room from the rail: a dialog, a bottom sheet on a phone @F1 @F2 @mobile', () => {
  test('opens over the page, closes with its exit, and creates the room', async ({ page, coordinator }, testInfo) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const shell = new ShellPage(page);
    const isMobile = testInfo.project.name.includes('mobile');

    await home.goto(coordinator.origin);
    const first = await home.createRoom('Ada', 'First Room');
    await expect(room.title()).toHaveText('First Room');
    // A phone has no rail inside a room: its rooms bar, with Create a room at its end, is on the rooms page.
    if (isMobile) await home.goto(coordinator.origin);

    const dialog = shell.createRoomDialog();
    const fields = dialog.locator('mr-create-room input');

    await shell.createRoomButton().click();
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveJSProperty('open', true);
    await expect(dialog).toHaveAccessibleName('Create a room');
    // The person's name is known, so the caret starts in the room's name.
    await expect(fields.nth(0)).toHaveValue('Ada');
    await expect(fields.nth(1)).toBeFocused();
    await expectAccessible(page, { include: ['dialog[mrDialog]'] });

    const viewport = page.viewportSize()!;
    await expect.poll(() => dialog.evaluate(el => el.getAnimations({ subtree: true }).length)).toBe(0);
    const box = (await dialog.boundingBox())!;
    if (isMobile) {
      // A sheet: the full width, on the bottom edge, with a grabber.
      await expect(dialog).toHaveClass(/mr-dialog--sheet-compact/);
      expect(Math.round(box.width)).toBe(viewport.width);
      expect(Math.round(box.y + box.height)).toBe(viewport.height);
      await expect(dialog.locator('.mr-dialog__grab')).toBeVisible();
    } else {
      // A dialog: centred, with no grabber.
      expect(Math.abs(box.x + box.width / 2 - viewport.width / 2)).toBeLessThan(2);
      expect(Math.abs(box.y + box.height / 2 - viewport.height / 2)).toBeLessThan(2);
      await expect(dialog.locator('.mr-dialog__grab')).toBeHidden();
    }

    // Escape plays the exit, then the dialog is gone and focus is back on what opened it.
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveAttribute('data-state', 'closing');
    await expect(dialog).toHaveCount(0);
    await expect(shell.createRoomButton()).toBeFocused();

    if (isMobile) {
      // Dragged down by its grabber, the sheet follows, then leaves.
      await shell.createRoomButton().click();
      await expect(dialog).toBeVisible();
      await expect.poll(() => dialog.evaluate(el => el.getAnimations({ subtree: true }).length)).toBe(0);
      const panel = dialog.locator('.mr-dialog__panel');
      const rest = (await panel.boundingBox())!;
      const grab = (await dialog.locator('.mr-dialog__grab').boundingBox())!;
      const x = grab.x + grab.width / 2;
      const y = grab.y + grab.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x, y + 60, { steps: 4 });
      await expect(dialog).toHaveAttribute('data-dragging', '');
      expect(Math.round((await panel.boundingBox())!.y - rest.y)).toBe(60);
      // Held, then let go early: it settles back.
      await page.waitForTimeout(150);
      await page.mouse.up();
      await expect(dialog).not.toHaveAttribute('data-dragging');
      await expect.poll(async () => Math.round((await panel.boundingBox())!.y)).toBe(Math.round(rest.y));
      // Past a third of its height: it closes.
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x, y + rest.height * 0.5, { steps: 6 });
      await page.mouse.up();
      await expect(dialog).toHaveCount(0);
    } else {
      // A press on the backdrop closes it too.
      await shell.createRoomButton().click();
      await expect(dialog).toBeVisible();
      await page.mouse.click(8, viewport.height - 8);
      await expect(dialog).toHaveCount(0);
    }

    // Created from the dialog, the new room opens and the dialog leaves.
    await shell.createRoomButton().click();
    await fields.nth(1).fill('Second Room');
    await dialog.locator('mr-create-room button[type="submit"]').click();
    await page.waitForURL(url => /\/r\/[a-f0-9-]{36}$/.test(url.pathname) && !url.pathname.endsWith(first));
    await expect(room.title()).toHaveText('Second Room');
    await expect(dialog).toHaveCount(0);
    if (!isMobile) {
      await expect(shell.roomLink('First Room')).toBeVisible();
      await expect(shell.roomLink('Second Room')).toHaveAttribute('aria-current', 'page');
    }

    await guards.assertClean();
  });
});
