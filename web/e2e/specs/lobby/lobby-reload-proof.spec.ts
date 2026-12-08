import { expect, test } from '../../fixtures/test';
import { attachGuards } from '../../fixtures/guards';
import { InviteDialogPageObject } from '../../pages/invite.page';
import { LobbyPage } from '../../pages/lobby.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';

test.describe('M1 lobby: a reload before joining keeps the invite proof @F3', () => {
  test('a guest opens the room link, reloads, asks to join, and the host sees the request came with its link', async ({ people, coordinator }) => {
    test.setTimeout(60_000);
    const host = await people.create('Host');
    const guest = await people.create('Guest');
    const hostGuards = await attachGuards(host.page, coordinator.origin);
    const guestGuards = await attachGuards(guest.page, coordinator.origin);

    const hostHome = new RoomsHomePage(host.page);
    await hostHome.goto(coordinator.origin);
    const roomId = await hostHome.createRoom('Host', 'Reload Proof');
    const hostRoom = new RoomPageObject(host.page);
    await expect(hostRoom.title()).toHaveText('Reload Proof');

    // The room link the host shares carries its link secret (and pin) in the fragment.
    const invite = new InviteDialogPageObject(host.page);
    await hostRoom.inviteButton().click();
    await expect(invite.dialog()).toBeVisible();
    const shareInput = invite.personPanel().locator('#mr-person-invite-url');
    await expect(shareInput).toHaveValue(/#k=[A-Za-z0-9_-]{43}/);
    const shareUrl = await shareInput.inputValue();
    await invite.close();
    const key = /[#&]k=([A-Za-z0-9_-]{43})/.exec(shareUrl)![1];

    // Nothing the guest's page sends to the room service carries the secret, before or after the reload.
    const leaked: string[] = [];
    let joinBody: Record<string, unknown> | undefined;
    guest.page.on('request', request => {
      if (request.url().includes(key) || (request.postData() ?? '').includes(key)) leaked.push(request.url());
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/lobby') {
        try {
          const envelope = request.postDataJSON() as { command?: { action?: string; roomId?: string; payload?: Record<string, unknown> } } | null;
          if (envelope?.command?.action === 'request' && envelope.command.roomId === roomId) joinBody = envelope.command.payload;
        } catch { /* Not JSON: not the join request. */ }
      }
    });

    const guestLobby = new LobbyPage(guest.page);
    await guest.page.goto(shareUrl);
    await expect(guestLobby.heading()).toHaveText('Reload Proof');
    // The page took the secret out of the address bar at once.
    expect(guest.page.url()).not.toContain(key);

    await guest.page.reload();
    await expect(guestLobby.heading()).toHaveText('Reload Proof');
    await expect(guestLobby.askToJoinButton()).toBeEnabled();
    await guestLobby.requestJoin('Guest');
    await expect(guestLobby.subheading()).toHaveText('Waiting for approval');

    // The request carried a proof, and the host's device checked it against the secret it made.
    expect(joinBody?.['proof']).toMatch(/^[a-f0-9]{64}$/);
    await expect(hostRoom.requestRow('Guest')).toContainText('Came with a room link from this device', { timeout: 15_000 });
    expect(leaked).toEqual([]);

    await hostGuards.assertClean();
    await guestGuards.assertClean();
  });
});
