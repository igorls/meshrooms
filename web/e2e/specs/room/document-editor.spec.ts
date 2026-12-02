import { expectAccessible } from '../../fixtures/a11y';
import { expect, test } from '../../fixtures/test';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';

/**
 * Writing a Markdown document: the toolbar and keys edit the text, lists carry on, the preview draws it, and the document
 * opens wide over the room and comes back to the panel with Escape. On a phone, the same writer in the panel.
 */
test.describe('The document editor @documents @mobile', () => {
  test('writes Markdown, previews it, and opens wide and back', async ({ page, relayCoordinator: coordinator }, info) => {
    test.setTimeout(120_000);
    const phone = info.project.name.includes('mobile');
    const home = new RoomsHomePage(page);
    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'Writing Room');
    const room = new RoomPageObject(page);
    await expect(room.title()).toHaveText('Writing Room');

    if (phone) {
      await room.actionsMenuTrigger().click();
      await room.actionsMenu().getByRole('menuitem', { name: /^Documents/ }).click();
    } else {
      await page.locator('button[aria-controls="browser-documents"]').click();
    }
    const panel = page.locator('mr-documents-panel');
    await expect(panel).toContainText('No documents yet', { timeout: 30_000 });
    await page.locator('[data-documents-new]').click();
    await page.locator('[data-documents-name]').fill('notes/plan.md');
    await page.locator('mr-documents-panel form button[type="submit"]').click();

    const text = page.locator('[data-documents-text]');
    await expect(text).toBeFocused();
    await text.pressSequentially('Plan');
    await page.keyboard.press('Shift+Home');
    await page.locator('[data-format="heading"]').click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await page.locator('[data-format="task"]').click();
    await text.pressSequentially('ship it');
    await page.keyboard.press('Enter');
    await text.pressSequentially('test it');
    await expect(text).toHaveValue('# Plan\n\n- [ ] ship it\n- [ ] test it');

    // Ctrl+S saves from the text.
    await page.keyboard.press('Control+s');
    await expect(panel).toContainText('Saved', { timeout: 15_000 });

    await page.locator('[data-documents-modes] button', { hasText: 'Preview' }).click();
    const preview = page.locator('[data-documents-preview]');
    await expect(preview.locator('.md-heading[data-level="1"]')).toHaveText('Plan');
    await expect(preview.getByRole('img', { name: 'To do' })).toHaveCount(2);
    await expectAccessible(page);
    if (phone) {
      await expect(page.locator('[data-documents-widen]')).toHaveCount(0);
      return;
    }

    await page.locator('[data-documents-widen]').click();
    const sheet = page.locator('dialog[data-documents-sheet]');
    await expect(sheet).toBeVisible();
    await sheet.locator('[data-documents-modes] button', { hasText: 'Split' }).click();
    await expect(sheet.locator('[data-documents-text]')).toBeVisible();
    await expect(sheet.locator('[data-documents-preview] .md-heading')).toHaveText('Plan');
    await expectAccessible(page);

    // Escape brings it back to the panel, which stays open.
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
    await expect(panel.locator('[data-documents-text]')).toHaveValue('# Plan\n\n- [ ] ship it\n- [ ] test it');
    await expect(panel).toContainText('Saved');
  });
});
