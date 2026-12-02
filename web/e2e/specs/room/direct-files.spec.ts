import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test } from '../../fixtures/test';
import { ComposerPage } from '../../pages/composer.page';
import { LobbyPage } from '../../pages/lobby.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { TranscriptPage } from '../../pages/transcript.page';

/**
 * A file sent directly between two people, end to end (docs/flows/direct-files.md): offered in a message, hashed on the
 * sender's device, downloaded piece by piece over a direct WebRTC path, saved, and identical to the original.
 * The receiver saves to the browser's private storage: the save picker Chromium offers can't be driven in a test.
 */
test.describe('Direct files between two people @direct', () => {
  test('a file offered directly is downloaded device to device and saved intact', async ({
    people,
    relayCoordinator: coordinator,
    browserName,
  }) => {
    test.skip(browserName === 'webkit', 'Playwright WebKit lacks two-context WebRTC DataChannel support');
    test.setTimeout(180_000);
    const host = await people.create('Host');
    const guest = await people.create('Guest');
    await guest.page.addInitScript(() => {
      delete (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker;
    });

    const hostHome = new RoomsHomePage(host.page);
    const hostRoom = new RoomPageObject(host.page);
    await hostHome.goto(coordinator.origin);
    const roomId = await hostHome.createRoom('Ada', 'Direct Room');
    await expect(hostRoom.title()).toHaveText('Direct Room');

    await guest.page.goto(`${coordinator.origin}/r/${roomId}`);
    await new LobbyPage(guest.page).requestJoin('Grace');
    await expect(hostRoom.requestRow('Grace')).toBeVisible({ timeout: 15_000 });
    await hostRoom.admitButton('Grace').click();
    await expect(new RoomPageObject(guest.page).title()).toHaveText('Direct Room', { timeout: 15_000 });

    // The peers are connected once a message gets through.
    await new ComposerPage(guest.page).sendMessage('ready');
    await expect(new TranscriptPage(host.page).messageByText('ready')).toBeVisible({ timeout: 20_000 });

    // Six MiB: two pieces, the second short.
    const bytes = Buffer.alloc(6 * 1024 * 1024);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + (i >> 12)) & 0xff;
    const sha = createHash('sha256').update(bytes).digest('hex');

    const composer = new ComposerPage(host.page);
    await composer.directInput().setInputFiles({ name: 'dataset.bin', mimeType: 'application/octet-stream', buffer: bytes });
    await expect(composer.pendingFiles().filter({ hasText: 'dataset.bin' })).toContainText('sent directly', { timeout: 30_000 });
    await composer.sendButton().click();

    const hostCard = host.page.locator('mr-direct-offers article', { hasText: 'dataset.bin' });
    await expect(hostCard).toContainText('Shared from this device', { timeout: 15_000 });

    const guestCard = guest.page.locator('mr-direct-offers article', { hasText: 'dataset.bin' });
    await expect(guestCard).toContainText('From Ada', { timeout: 30_000 });
    await guestCard.getByRole('button', { name: 'Download' }).click();
    await expect(guestCard).toContainText('Downloaded', { timeout: 60_000 });

    const [download] = await Promise.all([
      guest.page.waitForEvent('download'),
      guestCard.getByRole('button', { name: 'Save' }).click(),
    ]);
    expect(download.suggestedFilename()).toBe('dataset.bin');
    const saved = await readFile(await download.path());
    expect(createHash('sha256').update(saved).digest('hex')).toBe(sha);

    // The finished copy is shared on: the host sees nothing to change, the guest is sharing while the page is open.
    await expect(guestCard).toContainText('sharing while this page is open');
  });
});
