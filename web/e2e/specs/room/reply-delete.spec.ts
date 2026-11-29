import { expect, test } from '../../fixtures/test';
import { attachGuards } from '../../fixtures/guards';
import { ComposerPage } from '../../pages/composer.page';
import { LobbyPage } from '../../pages/lobby.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { TranscriptPage } from '../../pages/transcript.page';

test.describe('M2 reply quote jump & inline delete retract @F4 @F5 @mobile', () => {
  test('replies with quote jump and retracts own message via inline confirm', async ({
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
    const hostTranscript = new TranscriptPage(host.page);

    await hostHome.goto(coordinator.origin);
    const roomId = await hostHome.createRoom('Ada', 'Reply & Delete');

    const guestLobby = new LobbyPage(guest.page);
    const guestRoom = new RoomPageObject(guest.page);
    const guestComposer = new ComposerPage(guest.page);
    const guestTranscript = new TranscriptPage(guest.page);

    await guest.page.goto(`${coordinator.origin}/r/${roomId}`);
    await guestLobby.requestJoin('Grace');
    await expect(hostRoom.requestRow('Grace')).toBeVisible({ timeout: 15_000 });
    await hostRoom.admitButton('Grace').click();
    await expect(guestRoom.title()).toHaveText('Reply & Delete', { timeout: 15_000 });

    await hostComposer.sendMessage('Original parent message');
    const guestParent = guestTranscript.messageByText('Original parent message');
    await expect(guestParent).toBeVisible({ timeout: 15_000 });

    await guestParent.hover();
    await guestTranscript.replyAction('Original parent message').click({ force: true });
    await expect(guestComposer.replyDraft()).toContainText('Ada');
    await guestComposer.sendMessage('Following up on parent');

    const replyRow = hostTranscript.messageByText('Following up on parent');
    await expect(replyRow).toBeVisible({ timeout: 15_000 });
    await replyRow.locator('.mr-message__reply-btn').click();
    await expect(hostTranscript.messageByText('Original parent message').first()).toHaveClass(
      /mr-message--highlighted/
    );

    const hostParent = hostTranscript.messageByText('Original parent message').first();
    await hostParent.hover();
    await hostTranscript.deleteAction('Original parent message').click({ force: true });
    await expect(hostTranscript.confirmDeleteButton()).toBeVisible();
    await hostTranscript.confirmDeleteButton().click();

    await expect(hostTranscript.messageRows().first()).toContainText('Message deleted', {
      timeout: 10_000,
    });
    await expect(guestTranscript.messageRows().first()).toContainText('Message deleted', {
      timeout: 15_000,
    });

    await hostGuards.assertClean();
    await guestGuards.assertClean();
  });
});
