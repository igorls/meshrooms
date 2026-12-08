import { expect, test } from '../../fixtures/test';
import { ComposerPage } from '../../pages/composer.page';
import { LobbyPage } from '../../pages/lobby.page';
import { RoomDetailsPage } from '../../pages/room-details.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { TranscriptPage } from '../../pages/transcript.page';
import type { Page } from '@playwright/test';

/**
 * The room's shared documents (Room VFS) between two people, end to end: the engine in each browser, sync between them.
 * On a room service with the relay, as in production: the host-signed roster the keys depend on comes with it.
 */
test.describe('Room documents between two people @documents', () => {
  const openPanel = async (page: Page) => {
    await page.locator('button[aria-controls="browser-documents"]').click();
    await expect(page.locator('mr-documents-panel')).toBeVisible();
  };
  const panelText = (page: Page) => page.locator('mr-documents-panel');
  const editor = (page: Page) => page.locator('[data-documents-text]');

  test('a document made by one person reaches the other, edits flow both ways, a conflict is shown, and it survives a reload', async ({
    people,
    relayCoordinator: coordinator,
    browserName,
  }) => {
    test.skip(browserName === 'webkit', 'Playwright WebKit lacks two-context WebRTC DataChannel support');
    test.setTimeout(180_000);
    const host = await people.create('Host');
    const guest = await people.create('Guest');

    const hostHome = new RoomsHomePage(host.page);
    const hostRoom = new RoomPageObject(host.page);
    await hostHome.goto(coordinator.origin);
    const roomId = await hostHome.createRoom('Ada', 'Docs Room');
    await expect(hostRoom.title()).toHaveText('Docs Room');

    await guest.page.goto(`${coordinator.origin}/r/${roomId}`);
    await new LobbyPage(guest.page).requestJoin('Grace');
    await expect(hostRoom.requestRow('Grace')).toBeVisible({ timeout: 15_000 });
    await hostRoom.admitSharing('Grace');
    await expect(new RoomPageObject(guest.page).title()).toHaveText('Docs Room', { timeout: 15_000 });

    // The peers are connected once a message gets through.
    await new ComposerPage(guest.page).sendMessage('ready');
    await expect(new TranscriptPage(host.page).messageByText('ready')).toBeVisible({ timeout: 20_000 });

    // The host sets up the room's documents and creates one.
    await openPanel(host.page);
    await expect(panelText(host.page)).toContainText('No documents yet', { timeout: 30_000 });
    await host.page.locator('[data-documents-new]').click();
    await host.page.locator('[data-documents-name]').fill('notes/plan.md');
    await host.page.locator('mr-documents-panel form button[type="submit"]').click();
    await editor(host.page).fill('# Plan\n\nFirst line\n');
    await host.page.locator('[data-documents-save]').click();
    await expect(panelText(host.page)).toContainText('Saved', { timeout: 15_000 });

    // The guest gets the room's key and the document (opens in View mode by default).
    await openPanel(guest.page);
    const guestRow = guest.page.locator('[data-documents-row]', { hasText: 'plan.md' });
    await expect(guestRow).toBeVisible({ timeout: 60_000 });
    await guestRow.click();
    await expect(guest.page.locator('[data-documents-preview]')).toContainText('First line', { timeout: 15_000 });
    await guest.page.locator('[data-documents-modes] button', { hasText: 'Edit' }).click();
    await expect(editor(guest.page)).toHaveValue('# Plan\n\nFirst line\n', { timeout: 15_000 });

    // The guest's edit shows at once in the host's open document (no draft there).
    await editor(guest.page).fill('# Plan\n\nFirst line\nSecond line from Grace\n');
    await guest.page.locator('[data-documents-save]').click();
    await expect(panelText(guest.page)).toContainText('Saved', { timeout: 15_000 });
    await expect(editor(host.page)).toHaveValue('# Plan\n\nFirst line\nSecond line from Grace\n', { timeout: 30_000 });

    // With a draft on the host's side, the guest's next edit is named instead of replacing it.
    await editor(host.page).fill('# Plan\n\nHost draft\n');
    await editor(guest.page).fill('# Plan\n\nFirst line\nSecond line from Grace\nThird\n');
    await guest.page.locator('[data-documents-save]').click();
    await expect(panelText(host.page)).toContainText('changed this document while you were editing it', { timeout: 30_000 });
    await expect(editor(host.page)).toHaveValue('# Plan\n\nHost draft\n');
    await host.page.locator('[data-documents-theirs]').click();
    await expect(editor(host.page)).toHaveValue('# Plan\n\nFirst line\nSecond line from Grace\nThird\n');

    // Stored in the browser: after a reload the document is still there.
    await host.page.reload();
    await expect(hostRoom.title()).toHaveText('Docs Room', { timeout: 15_000 });
    // The panel may come back open after the reload; it opens only if it didn't (its button says which), since pressing
    // the button while it is still appearing would close it.
    const documentsButton = host.page.locator('button[aria-controls="browser-documents"]');
    await expect(documentsButton).toBeVisible();
    if ((await documentsButton.getAttribute('aria-expanded')) !== 'true') await openPanel(host.page);
    const hostRow = host.page.locator('[data-documents-row]', { hasText: 'plan.md' });
    await expect(hostRow).toBeVisible({ timeout: 30_000 });
    await hostRow.click();
    await expect(host.page.locator('[data-documents-preview]')).toContainText('Third', { timeout: 15_000 });
  });

  test('with history off, a member admitted without the box sees the documents are not shared, until the host shares them', async ({
    people,
    relayCoordinator: coordinator,
    browserName,
  }) => {
    test.skip(browserName === 'webkit', 'Playwright WebKit lacks two-context WebRTC DataChannel support');
    test.setTimeout(180_000);
    const host = await people.create('Host');
    const guest = await people.create('Guest');

    const hostHome = new RoomsHomePage(host.page);
    const hostRoom = new RoomPageObject(host.page);
    await hostHome.goto(coordinator.origin);
    const roomId = await hostHome.createRoom('Ada', 'Share Later Room');
    await expect(hostRoom.title()).toHaveText('Share Later Room');

    // The host makes a document before anyone else joins.
    await openPanel(host.page);
    await expect(panelText(host.page)).toContainText('No documents yet', { timeout: 30_000 });
    await host.page.locator('[data-documents-new]').click();
    await host.page.locator('[data-documents-name]').fill('notes/plan.md');
    await host.page.locator('mr-documents-panel form button[type="submit"]').click();
    await editor(host.page).fill('# Plan\n\nWritten before Grace joined\n');
    await host.page.locator('[data-documents-save]').click();
    await expect(panelText(host.page)).toContainText('Saved', { timeout: 15_000 });

    // Admitted with the box left unticked, as it starts.
    await guest.page.goto(`${coordinator.origin}/r/${roomId}`);
    await new LobbyPage(guest.page).requestJoin('Grace');
    await expect(hostRoom.requestRow('Grace')).toBeVisible({ timeout: 15_000 });
    await expect(hostRoom.shareWorkspaceBox('Grace')).not.toBeChecked();
    await hostRoom.admitButton('Grace').click();
    await expect(new RoomPageObject(guest.page).title()).toHaveText('Share Later Room', { timeout: 15_000 });
    await new ComposerPage(guest.page).sendMessage('ready');
    await expect(new TranscriptPage(host.page).messageByText('ready')).toBeVisible({ timeout: 20_000 });

    // The guest is told, with nothing to wait for and no editor.
    await openPanel(guest.page);
    await expect(guest.page.locator('mr-documents-panel [data-workspace-not-shared]')).toContainText('Not shared with you yet', {
      timeout: 30_000,
    });
    await expect(guest.page.locator('[data-documents-row]')).toHaveCount(0);

    // The host sees it on the member and shares from the member list, after a confirmation.
    await hostRoom.openDetails();
    const details = new RoomDetailsPage(host.page);
    await details.tab('Members').click();
    const graceRow = details.personRows().filter({ hasText: 'Grace' });
    await expect(graceRow.locator('[data-workspace-not-shared-member]')).toBeVisible({ timeout: 30_000 });
    await details.memberMenuTrigger('Grace').click();
    await host.page.getByRole('menuitem', { name: /^Share documents and canvas$/ }).click();
    await graceRow.getByRole('button', { name: /^Share documents and canvas$/ }).click();
    await expect(graceRow.locator('[data-workspace-not-shared-member]')).toBeHidden({ timeout: 30_000 });

    // The guest then gets the document made before it joined.
    const guestRow = guest.page.locator('[data-documents-row]', { hasText: 'plan.md' });
    await expect(guestRow).toBeVisible({ timeout: 60_000 });
    await guestRow.click();
    await expect(guest.page.locator('[data-documents-preview]')).toContainText('Written before Grace joined', { timeout: 15_000 });
  });
});
