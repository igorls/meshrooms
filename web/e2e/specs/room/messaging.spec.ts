import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { ComposerPage } from '../../pages/composer.page';
import { LobbyPage } from '../../pages/lobby.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { TranscriptPage } from '../../pages/transcript.page';

test.describe('M2 real-time messaging, receipts, markdown & live announcer @F1 @F4 @F15 @mobile @i18n @cross', () => {
  test('host and admitted guest exchange messages with receipt counts and polite announcer', async ({
    people,
    coordinator,
    browserName,
  }, testInfo) => {
    test.skip(browserName === 'webkit', 'Playwright WebKit lacks two-context WebRTC DataChannel support');
    const isPtBr = testInfo.project.name === 'chromium-ptbr';
    const host = await people.create('Host');
    const guest = await people.create('Guest');

    const hostGuards = await attachGuards(host.page, coordinator.origin);
    const guestGuards = await attachGuards(guest.page, coordinator.origin);

    const hostHome = new RoomsHomePage(host.page);
    const hostRoom = new RoomPageObject(host.page);
    const hostTranscript = new TranscriptPage(host.page);
    const hostComposer = new ComposerPage(host.page);

    await hostHome.goto(coordinator.origin);
    const roomId = await hostHome.createRoom('Ada', 'Messaging Room');
    await expect(hostRoom.title()).toHaveText('Messaging Room');

    const guestLobby = new LobbyPage(guest.page);
    const guestRoom = new RoomPageObject(guest.page);
    const guestTranscript = new TranscriptPage(guest.page);
    const guestComposer = new ComposerPage(guest.page);

    await guest.page.goto(`${coordinator.origin}/r/${roomId}`);
    await guestLobby.requestJoin('Grace');
    await expect(hostRoom.requestRow('Grace')).toBeVisible({ timeout: 15_000 });
    await hostRoom.admitButton('Grace').click();
    await expect(guestRoom.title()).toHaveText('Messaging Room', { timeout: 15_000 });
    await expect(hostRoom.subtitle()).toContainText(isPtBr ? /2 pessoas/ : /2 people/, {
      timeout: 15_000,
    });

    // Wait until peer transport is live before verifying 2-of-2 delivery receipts
    await guestComposer.sendMessage('Hi Ada — ready!');
    await expect(hostTranscript.messageByText('Hi Ada — ready!')).toBeVisible({ timeout: 15_000 });

    await hostComposer.sendMessage('Hello **Grace**! See `docs/guide.md`.');
    await expect(hostTranscript.messageByText('Hello Grace!')).toBeVisible({ timeout: 15_000 });
    await expect(guestTranscript.messageByText('Hello Grace!')).toBeVisible({ timeout: 15_000 });

    await expect(guestTranscript.liveAnnouncer()).toHaveAttribute('aria-live', 'polite');
    await expect(guestTranscript.liveAnnouncer()).toContainText('Hello **Grace**!');

    const expectedReceipt = isPtBr ? /Armazenada em 1 de 1 dispositivos/i : /Stored on 1 of 1 devices/i;
    await expect(hostTranscript.messageByText('Hello Grace!')).toContainText(expectedReceipt, {
      timeout: 15_000,
    });

    await expect(hostTranscript.messageRows()).toHaveCount(2);
    const firstMsg = hostTranscript.messageRows().nth(0);
    const secondMsg = hostTranscript.messageRows().nth(1);
    await expect(firstMsg).toHaveAttribute('aria-posinset', '1');
    await expect(firstMsg).toHaveAttribute('aria-setsize', '2');
    await expect(secondMsg).toHaveAttribute('aria-posinset', '2');
    await expect(secondMsg).toHaveAttribute('aria-setsize', '2');

    await expectAccessible(host.page);
    await expectAccessible(guest.page);

    await hostGuards.assertClean();
    await guestGuards.assertClean();
  });
});
