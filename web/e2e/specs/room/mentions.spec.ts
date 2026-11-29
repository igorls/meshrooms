import { expect, test } from '../../fixtures/test';
import { attachGuards } from '../../fixtures/guards';
import { ComposerPage } from '../../pages/composer.page';
import { LobbyPage } from '../../pages/lobby.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { TranscriptPage } from '../../pages/transcript.page';

test.describe('M2 @mentions autocomplete & highlighting @F5 @mobile', () => {
  test('triggers @ autocomplete, selects a participant with keyboard, and marks forYou on recipient', async ({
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
    const roomId = await hostHome.createRoom('Ada', 'Mentions Room');

    const guestLobby = new LobbyPage(guest.page);
    const guestRoom = new RoomPageObject(guest.page);
    const guestTranscript = new TranscriptPage(guest.page);

    await guest.page.goto(`${coordinator.origin}/r/${roomId}`);
    await guestLobby.requestJoin('Grace');
    await expect(hostRoom.requestRow('Grace')).toBeVisible({ timeout: 15_000 });
    await hostRoom.admitButton('Grace').click();
    await expect(guestRoom.title()).toHaveText('Mentions Room', { timeout: 15_000 });
    await expect(hostRoom.subtitle()).toContainText('2 people', { timeout: 15_000 });

    const input = hostComposer.input();
    await input.click();
    await input.pressSequentially('Hello @Gr', { delay: 15 });
    await expect(hostComposer.mentionOptions().first()).toBeVisible({ timeout: 10_000 });
    await input.press('Enter');
    await expect(input).toHaveValue(/Hello @Grace /);

    await input.pressSequentially('please review this', { delay: 15 });
    await hostComposer.sendButton().click();

    await expect(hostTranscript.messageByText('please review this')).toBeVisible({ timeout: 10_000 });
    const guestRow = guestTranscript.messageByText('please review this');
    await expect(guestRow).toBeVisible({ timeout: 15_000 });
    await expect(guestRow).toHaveClass(/mr-message--for-you/);

    await hostGuards.assertClean();
    await guestGuards.assertClean();
  });
});
