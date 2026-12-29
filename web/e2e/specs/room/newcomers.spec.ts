import { expect, test } from '../../fixtures/test';
import { ComposerPage } from '../../pages/composer.page';
import { LobbyPage } from '../../pages/lobby.page';
import { RoomSettingsPageObject } from '../../pages/room-settings.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { TranscriptPage } from '../../pages/transcript.page';

/**
 * What someone who joins later sees of the room's past (roster-newcomers.ts), between two real browsers.
 * On a room service with the relay, as in production: the share is part of the host-signed roster.
 */
test.describe('What new members can see', () => {
  test.skip(({ browserName }) => browserName === 'webkit', 'Playwright WebKit lacks two-context WebRTC DataChannel support');

  test('with everything open, the person admitted gets the messages sent before they joined, as read, and the room is told', async ({
    people,
    relayCoordinator: coordinator,
  }) => {
    test.setTimeout(120_000);
    const host = await people.create('Host');
    const guest = await people.create('Guest');
    const hostRoom = new RoomPageObject(host.page);
    const hostTranscript = new TranscriptPage(host.page);
    await new RoomsHomePage(host.page).goto(coordinator.origin);
    const roomId = await new RoomsHomePage(host.page).createRoom('Ada', 'Open Past');
    await expect(hostRoom.title()).toHaveText('Open Past');
    await new ComposerPage(host.page).sendMessage('The plan was agreed on Monday');
    await expect(hostTranscript.messageByText('agreed on Monday')).toBeVisible();

    await hostRoom.openSettings('rules');
    const settings = new RoomSettingsPageObject(host.page);
    const everything = settings.root().getByRole('button', { name: /^Everything, including earlier messages/ });
    await everything.click();
    await expect(everything).toHaveAttribute('aria-pressed', 'true');
    await expect(hostTranscript.host()).toContainText('New people can now see earlier messages when the host admits them', { timeout: 15_000 });
    await settings.close();

    await guest.page.goto(`${coordinator.origin}/r/${roomId}`);
    await new LobbyPage(guest.page).requestJoin('Grace');
    await expect(hostRoom.requestRow('Grace')).toBeVisible({ timeout: 15_000 });
    // Both boxes come ticked from the room's rule.
    await expect(hostRoom.shareHistoryBox('Grace')).toBeChecked();
    await expect(hostRoom.shareWorkspaceBox('Grace')).toBeChecked();
    await hostRoom.admitButton('Grace').click();
    await expect(new RoomPageObject(guest.page).title()).toHaveText('Open Past', { timeout: 15_000 });

    const transcript = new TranscriptPage(guest.page);
    await expect(transcript.messageByText('agreed on Monday')).toBeVisible({ timeout: 45_000 });
    await expect(transcript.host()).toContainText('Earlier messages were shared with you');
    await expect(transcript.unreadDivider()).toHaveCount(0);
    await expect(hostTranscript.host()).toContainText('Earlier messages were shared with Grace');
  });

  test('someone admitted without them is told so, and never gets them later, whatever the host then sets', async ({
    people,
    relayCoordinator: coordinator,
  }) => {
    test.setTimeout(120_000);
    const host = await people.create('Host');
    const guest = await people.create('Guest');
    const hostRoom = new RoomPageObject(host.page);
    await new RoomsHomePage(host.page).goto(coordinator.origin);
    const roomId = await new RoomsHomePage(host.page).createRoom('Ada', 'From Here On');
    await expect(hostRoom.title()).toHaveText('From Here On');
    await new ComposerPage(host.page).sendMessage('Written before Grace came');
    await expect(new TranscriptPage(host.page).messageByText('before Grace came')).toBeVisible();

    await guest.page.goto(`${coordinator.origin}/r/${roomId}`);
    await new LobbyPage(guest.page).requestJoin('Grace');
    await expect(hostRoom.requestRow('Grace')).toBeVisible({ timeout: 15_000 });
    await expect(hostRoom.shareHistoryBox('Grace')).not.toBeChecked();
    await hostRoom.admitButton('Grace').click();
    await expect(new RoomPageObject(guest.page).title()).toHaveText('From Here On', { timeout: 15_000 });
    await new ComposerPage(guest.page).sendMessage('hello');
    await expect(new TranscriptPage(host.page).messageByText('hello')).toBeVisible({ timeout: 20_000 });

    const transcript = new TranscriptPage(guest.page);
    await expect(transcript.historyNotes()).toContainText('Anything sent before this wasn’t shared with you', { timeout: 30_000 });
    await expect(transcript.messageByText('before Grace came')).toHaveCount(0);

    await hostRoom.openMembers();
    const settings = new RoomSettingsPageObject(host.page);
    await settings.memberMenuTrigger('Grace').click();
    await expect(host.page.getByRole('menuitem', { name: /^Share documents and canvas$/ })).toBeVisible();
    await expect(host.page.getByRole('menuitem', { name: /earlier/i })).toHaveCount(0);
    await host.page.keyboard.press('Escape');

    // Opening the room to new people now is for the people who join from now on.
    await settings.show('rules');
    await settings.root().getByRole('button', { name: /^Everything, including earlier messages/ }).click();
    await expect(transcript.host()).toContainText('New people can now see earlier messages when the host admits them', { timeout: 15_000 });
    await guest.page.reload();
    await expect(transcript.messageByText('hello')).toBeVisible({ timeout: 15_000 });
    await expect(transcript.historyNotes()).toContainText('Anything sent before this wasn’t shared with you', { timeout: 30_000 });
    await expect(transcript.messageByText('before Grace came')).toHaveCount(0);
  });
});
