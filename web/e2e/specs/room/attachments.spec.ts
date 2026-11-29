import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { ComposerPage } from '../../pages/composer.page';
import { LobbyPage } from '../../pages/lobby.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { TranscriptPage } from '../../pages/transcript.page';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

test.describe('M2 attachments, ImageViewerDialog & drag-drop cancel @F6 @F33 @mobile', () => {
  test('sends image attachment, views it in global ImageViewerDialog, and Escape cancels drag overlay', async ({
    people,
    coordinator,
  }) => {
    const host = await people.create('Ada');
    const guest = await people.create('Grace');

    const hostGuards = await attachGuards(host.page, coordinator.origin);
    const guestGuards = await attachGuards(guest.page, coordinator.origin);

    const hostHome = new RoomsHomePage(host.page);
    const hostRoom = new RoomPageObject(host.page);
    const hostComposer = new ComposerPage(host.page);

    await hostHome.goto(coordinator.origin);
    const roomId = await hostHome.createRoom('Ada', 'Attachments Room');

    const guestLobby = new LobbyPage(guest.page);
    const guestRoom = new RoomPageObject(guest.page);
    const guestTranscript = new TranscriptPage(guest.page);

    await guest.page.goto(`${coordinator.origin}/r/${roomId}`);
    await guestLobby.requestJoin('Grace');
    await expect(hostRoom.requestRow('Grace')).toBeVisible({ timeout: 15_000 });
    await hostRoom.admitButton('Grace').click();
    await expect(guestRoom.title()).toHaveText('Attachments Room', { timeout: 15_000 });

    // Drag overlay opens on dragenter with Files and closes on Escape
    await host.page.evaluate(() => {
      const target = document.querySelector('mr-conversation');
      const dt = new DataTransfer();
      dt.items.add(new File(['hi'], 'note.txt', { type: 'text/plain' }));
      target?.dispatchEvent(new DragEvent('dragenter', { bubbles: true, dataTransfer: dt }));
    });
    await expect(new TranscriptPage(host.page).dropOverlay()).toBeVisible();
    await host.page.keyboard.press('Escape');
    await expect(new TranscriptPage(host.page).dropOverlay()).toBeHidden();

    // Attach PNG + send
    await hostComposer.fileInput().setInputFiles({
      name: 'pixel.png',
      mimeType: 'image/png',
      buffer: PNG_1X1,
    });
    await expect(hostComposer.pendingFiles()).toHaveCount(1);
    await hostComposer.sendMessage('Attached screenshot');

    const guestImgBtn = guestTranscript.imageThumbButton('Attached screenshot');
    await expect(guestImgBtn).toBeVisible({ timeout: 15_000 });
    await guestImgBtn.click();

    const viewer = guest.page.locator('dialog[mrDialog]');
    await expect(viewer).toBeVisible();
    await expectAccessible(guest.page);
    await guest.page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);
    await expect(guestImgBtn).toBeFocused();

    await hostGuards.assertClean();
    await guestGuards.assertClean();
  });
});
