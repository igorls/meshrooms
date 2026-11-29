import { expect, test } from '../../fixtures/test';
import { attachGuards } from '../../fixtures/guards';
import { ComposerPage } from '../../pages/composer.page';
import { LobbyPage } from '../../pages/lobby.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { TranscriptPage } from '../../pages/transcript.page';

test.describe('M2 reactions picker & live sync @F4 @mobile', () => {
  test('adds and removes a reaction chip and syncs across peers', async ({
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
    const roomId = await hostHome.createRoom('Ada', 'Reactions Room');

    const guestLobby = new LobbyPage(guest.page);
    const guestRoom = new RoomPageObject(guest.page);
    const guestTranscript = new TranscriptPage(guest.page);

    await guest.page.goto(`${coordinator.origin}/r/${roomId}`);
    await guestLobby.requestJoin('Grace');
    await expect(hostRoom.requestRow('Grace')).toBeVisible({ timeout: 15_000 });
    await hostRoom.admitButton('Grace').click();
    await expect(guestRoom.title()).toHaveText('Reactions Room', { timeout: 15_000 });

    await hostComposer.sendMessage('React to this update');
    const guestMsg = guestTranscript.messageByText('React to this update');
    await expect(guestMsg).toBeVisible({ timeout: 15_000 });

    await guestMsg.hover();
    await guestTranscript.reactionPickerButton('React to this update').click({ force: true });
    await expect(guestTranscript.reactionOptions().first()).toBeVisible({ timeout: 5_000 });
    await guestTranscript.reactionOptions().first().click();

    await expect(guestTranscript.reactionChips('React to this update')).toHaveCount(1, {
      timeout: 10_000,
    });
    await expect(hostTranscript.reactionChips('React to this update')).toHaveCount(1, {
      timeout: 15_000,
    });

    await guestTranscript.reactionChips('React to this update').first().click({ force: true });
    await expect(guestTranscript.reactionChips('React to this update')).toHaveCount(0, {
      timeout: 10_000,
    });
    await expect(hostTranscript.reactionChips('React to this update')).toHaveCount(0, {
      timeout: 15_000,
    });

    await hostGuards.assertClean();
    await guestGuards.assertClean();
  });
});
