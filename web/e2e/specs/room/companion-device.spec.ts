import { expect, test } from '../../fixtures/test';
import { attachGuards } from '../../fixtures/guards';
import { ComposerPage } from '../../pages/composer.page';
import { LobbyPage } from '../../pages/lobby.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { TranscriptPage } from '../../pages/transcript.page';

test.describe('M2 companion device profile handoff & new-device confirmation lobby @F3', () => {
  test('reuses profile identity across browser tabs and shows unlinked companion device in join requests', async ({
    people,
    coordinator,
  }) => {
    const person = await people.create('Ada');
    const phone = await people.create('Phone');

    const adaGuards = await attachGuards(person.page, coordinator.origin);
    const phoneGuards = await attachGuards(phone.page, coordinator.origin);

    const home = new RoomsHomePage(person.page);
    const room = new RoomPageObject(person.page);
    const composer = new ComposerPage(person.page);
    const transcript = new TranscriptPage(person.page);

    await home.goto(coordinator.origin);
    const roomId = await home.createRoom('Ada', 'Companion Sync');
    await expect(room.title()).toHaveText('Companion Sync');

    await composer.sendMessage('From tab one');
    await expect(transcript.messageByText('From tab one')).toBeVisible({ timeout: 10_000 });

    // Release room lock on tab 1 before opening second tab sharing the IndexedDB profile
    await person.page.goto(`${coordinator.origin}/rooms`);

    const secondTab = await person.companion();
    const secondGuards = await attachGuards(secondTab, coordinator.origin);
    const secondRoom = new RoomPageObject(secondTab);
    const secondTranscript = new TranscriptPage(secondTab);
    await secondTab.goto(`${coordinator.origin}/r/${roomId}`);
    await expect(secondRoom.title()).toHaveText('Companion Sync', { timeout: 15_000 });
    await expect(secondTranscript.messageByText('From tab one')).toBeVisible({ timeout: 10_000 });

    // Separate context requesting via "Use my existing identity" shows confirmation code & unlinked request
    const phoneLobby = new LobbyPage(phone.page);
    await phone.page.goto(`${coordinator.origin}/r/${roomId}`);
    await phoneLobby.existingIdentityButton().click();
    await expect(phoneLobby.companionCode()).toBeVisible({ timeout: 15_000 });

    await expect(secondRoom.requestRow('Companion')).toBeVisible({ timeout: 15_000 });
    await expect(secondRoom.requestRow('Companion')).toContainText(/Waiting for identity confirmation/i);
    await expect(secondRoom.admitButton('Companion')).toHaveCount(0);

    await adaGuards.assertClean();
    await secondGuards.assertClean();
    await phoneGuards.assertClean();
  });
});
