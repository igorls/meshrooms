import { expect, test } from '../../fixtures/test';
import { startDaemon } from '../../fixtures/daemon';
import { ComposerPage } from '../../pages/composer.page';
import { LobbyPage } from '../../pages/lobby.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { TranscriptPage } from '../../pages/transcript.page';
import type { Page } from '@playwright/test';

/**
 * The room's shared documents on the desktop app's page: the person device on this computer keeps them (its runner),
 * and the page reaches them through the local API. A browser guest in the same room works on the same documents, over
 * the relay, as in production.
 */
test.describe('Room documents in the desktop app @documents @F34', () => {
  const openPanel = async (page: Page) => {
    await page.locator('button[aria-controls="browser-documents"]').click();
    await expect(page.locator('mr-documents-panel')).toBeVisible();
  };
  const panel = (page: Page) => page.locator('mr-documents-panel');
  const editor = (page: Page) => page.locator('[data-documents-text]');
  // A row shows a document's name and its folder apart ("plan.md", "notes/"), so it is found by both.
  const row = (page: Page, path: string) => {
    const at = path.lastIndexOf('/');
    const named = page.locator('[data-documents-row]', { hasText: path.slice(at + 1) });
    return at < 0 ? named : named.filter({ hasText: path.slice(0, at + 1) });
  };
  const RESTORE = "Restore";

  test('the desktop page makes, edits and restores documents, and a browser guest works on the same ones', async ({
    page,
    people,
    relayCoordinator: coordinator,
    browserName,
  }) => {
    test.skip(browserName === 'webkit', 'Playwright WebKit lacks two-context WebRTC DataChannel support');
    test.setTimeout(240_000);
    const daemon = await startDaemon({ roomService: coordinator.origin });
    try {
      // The desktop page hosts a room: its person device sets the room's documents up.
      await page.goto(`${daemon.origin}/${new URL(daemon.ticketUrl).hash}`);
      const home = new RoomsHomePage(page), desk = new RoomPageObject(page);
      await expect(home.heading()).toBeVisible();
      await home.createRoom('Ada', 'Desktop Docs');
      await expect(desk.title()).toHaveText('Desktop Docs', { timeout: 15_000 });
      const roomId = /\/r\/([a-f0-9-]{36})/.exec(page.url())![1];

      await openPanel(page);
      await expect(panel(page)).toContainText('No documents yet', { timeout: 60_000 });
      await page.locator('[data-documents-new]').click();
      await page.locator('[data-documents-name]').fill('notes/plan.md');
      await page.locator('mr-documents-panel form button[type="submit"]').click();
      await editor(page).fill('# Plan\n\nFrom the desktop\n');
      await page.locator('[data-documents-save]').click();
      await expect(panel(page)).toContainText('Saved', { timeout: 20_000 });

      // A browser guest joins, and gets the room's key and the document.
      const guest = await people.create('Guest');
      await guest.page.goto(`${coordinator.origin}/r/${roomId}`);
      await new LobbyPage(guest.page).requestJoin('Grace');
      await expect(desk.requestRow('Grace')).toBeVisible({ timeout: 20_000 });
      await desk.admitButton('Grace').click();
      await expect(new RoomPageObject(guest.page).title()).toHaveText('Desktop Docs', { timeout: 20_000 });
      await new ComposerPage(guest.page).sendMessage('ready');
      await expect(new TranscriptPage(page).messageByText('ready')).toBeVisible({ timeout: 30_000 });

      await openPanel(guest.page);
      await expect(row(guest.page, 'notes/plan.md')).toBeVisible({ timeout: 90_000 });
      await row(guest.page, 'notes/plan.md').click();
      await expect(guest.page.locator('[data-documents-preview]')).toContainText('From the desktop', { timeout: 30_000 });
      await guest.page.locator('[data-documents-modes] button', { hasText: 'Edit' }).click();
      await expect(editor(guest.page)).toHaveValue('# Plan\n\nFrom the desktop\n', { timeout: 30_000 });

      // The guest's edit reaches the open document on the desktop page, live.
      await editor(guest.page).fill('# Plan\n\nFrom the desktop\nAnd from the browser\n');
      await guest.page.locator('[data-documents-save]').click();
      await expect(panel(guest.page)).toContainText('Saved', { timeout: 20_000 });
      await expect(editor(page)).toHaveValue('# Plan\n\nFrom the desktop\nAnd from the browser\n', { timeout: 60_000 });

      // History on the desktop page: both versions, and going back to the first one reaches the guest.
      await page.locator('[data-documents-history]').click();
      const entries = page.locator('[data-documents-entry]');
      await expect(entries).toHaveCount(2, { timeout: 20_000 });
      await entries.last().locator('[data-documents-restore-version]').click();
      await expect(editor(page)).toHaveValue('# Plan\n\nFrom the desktop\n', { timeout: 20_000 });
      await expect(editor(guest.page)).toHaveValue('# Plan\n\nFrom the desktop\n', { timeout: 60_000 });

      // Deleted on the desktop page, gone for the guest; restored on the desktop page, back for both.
      await page.locator('[data-documents-back]').click();
      await row(page, 'notes/plan.md').click();
      await page.locator('[data-documents-delete]').click();
      await guest.page.locator('[data-documents-back]').click();
      await expect(row(guest.page, 'notes/plan.md')).toHaveCount(0, { timeout: 60_000 });
      await page.locator('mr-document-editor').getByRole('button', { name: RESTORE, exact: true }).click();
      await expect(page.locator('[data-documents-preview]')).toContainText('From the desktop', { timeout: 20_000 });
      await expect(row(guest.page, 'notes/plan.md')).toBeVisible({ timeout: 60_000 });
    } finally {
      await daemon.stop();
    }
  });
});
