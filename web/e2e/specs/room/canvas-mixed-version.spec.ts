import { attachGuards } from '../../fixtures/guards';
import { expect, test } from '../../fixtures/test';
import { ComposerPage } from '../../pages/composer.page';
import { LobbyPage } from '../../pages/lobby.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { TranscriptPage } from '../../pages/transcript.page';
import type { Page } from '@playwright/test';

interface PeerMixStats {
  pcCount: number;
  droppedCanvasOutbound: number;
  droppedCanvasInbound: number;
}

const simulatePreCanvasPeer = async (page: Page): Promise<void> => {
  await page.addInitScript(() => {
    const win = window as unknown as { __preCanvasStats?: PeerMixStats };
    const stats: PeerMixStats = {
      pcCount: 0,
      droppedCanvasOutbound: 0,
      droppedCanvasInbound: 0,
    };
    win.__preCanvasStats = stats;

    const OriginalPC = window.RTCPeerConnection;
    class PreCanvasPC extends OriginalPC {
      constructor(config?: RTCConfiguration) {
        super(config);
        stats.pcCount++;
      }
    }
    window.RTCPeerConnection = PreCanvasPC as typeof RTCPeerConnection;

    const origSend = RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send = function (this: RTCDataChannel, data: unknown) {
      if (this.label === 'meshrooms-canvas-live-v1') {
        stats.droppedCanvasOutbound++;
        return;
      }
      if (typeof data === 'string' && data.includes('"kind":"canvas-')) {
        stats.droppedCanvasOutbound++;
        return;
      }
      return origSend.apply(this, [data] as never);
    };

    const wrapOnMessage = (ch: RTCDataChannel): void => {
      const desc = Object.getOwnPropertyDescriptor(RTCDataChannel.prototype, 'onmessage');
      if (!desc?.set || !desc.get) return;
      let userHandler: ((this: RTCDataChannel, ev: MessageEvent) => unknown) | null = null;
      Object.defineProperty(ch, 'onmessage', {
        configurable: true,
        enumerable: true,
        get() {
          return userHandler;
        },
        set(fn: ((this: RTCDataChannel, ev: MessageEvent) => unknown) | null) {
          userHandler = fn;
          desc.set!.call(
            ch,
            fn
              ? function (this: RTCDataChannel, ev: MessageEvent) {
                  if (typeof ev.data === 'string' && ev.data.includes('"kind":"canvas-')) {
                    stats.droppedCanvasInbound++;
                    return;
                  }
                  return fn.call(this, ev);
                }
              : null
          );
        },
      });
    };

    const origCreateDc = OriginalPC.prototype.createDataChannel;
    OriginalPC.prototype.createDataChannel = function (
      this: RTCPeerConnection,
      label: string,
      opts?: RTCDataChannelInit
    ) {
      const ch = origCreateDc.call(this, label, opts);
      wrapOnMessage(ch);
      return ch;
    };

    const origDcDesc = Object.getOwnPropertyDescriptor(OriginalPC.prototype, 'ondatachannel');
    if (origDcDesc?.set && origDcDesc.get) {
      Object.defineProperty(OriginalPC.prototype, 'ondatachannel', {
        configurable: true,
        enumerable: true,
        get() {
          return origDcDesc.get!.call(this);
        },
        set(fn: ((this: RTCPeerConnection, ev: RTCDataChannelEvent) => unknown) | null) {
          return origDcDesc.set!.call(
            this,
            fn
              ? function (this: RTCPeerConnection, ev: RTCDataChannelEvent) {
                  wrapOnMessage(ev.channel);
                  return fn.call(this, ev);
                }
              : null
          );
        },
      });
    }
  });
};

const openCanvasPanel = async (page: Page): Promise<void> => {
  const room = new RoomPageObject(page);
  await room.header().waitFor({ state: 'visible', timeout: 15_000 });
  const btn = page.locator('mr-room-header button[aria-controls="browser-canvas"]');
  if (await btn.isVisible()) {
    await btn.click();
  } else {
    await room.actionsMenuTrigger().click();
    await room.actionsMenu().getByRole('menuitem', { name: /^Canvas$/i }).click();
  }
  await expect(page.locator('mr-canvas-panel')).toBeVisible({ timeout: 20_000 });
};

test.describe('Mixed-version Canvas interoperability @canvas', () => {
  test('pre-Canvas peer reloading causes no reconnect loop or fingerprint mismatch while chat and host Canvas keep working', async ({
    people,
    relayCoordinator: coordinator,
    browserName,
  }) => {
    test.skip(browserName === 'webkit', 'Playwright WebKit lacks two-context WebRTC DataChannel support');
    test.setTimeout(120_000);

    const host = await people.create('Host');
    const legacyGuest = await people.create('LegacyGuest');
    await simulatePreCanvasPeer(legacyGuest.page);
    const hostGuards = await attachGuards(host.page, coordinator.origin);
    const guestGuards = await attachGuards(legacyGuest.page, coordinator.origin);

    const hostHome = new RoomsHomePage(host.page);
    const hostRoom = new RoomPageObject(host.page);
    await hostHome.goto(coordinator.origin);
    const roomId = await hostHome.createRoom('Alice', 'Mixed Peer Room');

    await openCanvasPanel(host.page);
    await expect(host.page.locator('mr-canvas-panel .mr-canvas-empty button', { hasText: 'Add a note' })).toBeEnabled({
      timeout: 20_000,
    });
    await host.page.locator('mr-canvas-panel .mr-canvas-empty button', { hasText: 'Add a note' }).click();
    const editor = host.page.locator('mr-canvas-panel textarea.mr-canvas-editor');
    await editor.fill('Host Note');
    await editor.press('Escape');

    await legacyGuest.page.goto(`${coordinator.origin}/r/${roomId}`);
    await new LobbyPage(legacyGuest.page).requestJoin('Bob');
    await expect(hostRoom.requestRow('Bob')).toBeVisible({ timeout: 15_000 });
    await hostRoom.admitButton('Bob').click();
    await expect(new RoomPageObject(legacyGuest.page).title()).toHaveText('Mixed Peer Room', { timeout: 15_000 });

    await new ComposerPage(legacyGuest.page).sendMessage('legacy hello');
    await expect(new TranscriptPage(host.page).messageByText('legacy hello')).toBeVisible({ timeout: 20_000 });

    // S-2: Host sees clear localized visibility notice while legacy guest is connected.
    await expect(host.page.locator('mr-canvas-panel .mr-canvas-panel__error')).toContainText(
      "1 person in this room can't see the Canvas yet.",
      { timeout: 10_000 }
    );

    // Reload the pre-Canvas guest; verify no reconnect loop or spurious fingerprint warning occurs.
    await legacyGuest.page.reload();
    await expect(new RoomPageObject(legacyGuest.page).title()).toHaveText('Mixed Peer Room', { timeout: 15_000 });

    await new ComposerPage(legacyGuest.page).sendMessage('after reload');
    await expect(new TranscriptPage(host.page).messageByText('after reload')).toBeVisible({ timeout: 20_000 });
    await new ComposerPage(host.page).sendMessage('host reply');
    await expect(new TranscriptPage(legacyGuest.page).messageByText('host reply')).toBeVisible({ timeout: 20_000 });

    await expect(host.page.locator('text=/fingerprint|reconnect/i')).toHaveCount(0);
    const guestPcCount = await legacyGuest.page.evaluate(() => {
      const win = window as unknown as { __preCanvasStats?: PeerMixStats };
      return win.__preCanvasStats?.pcCount ?? 0;
    });
    expect(guestPcCount).toBeLessThanOrEqual(3);

    await hostGuards.assertClean();
    await guestGuards.assertClean();
  });

  test('guest opening Canvas with a pre-Canvas host sees host-needs-update notice and cannot create notes', async ({
    people,
    relayCoordinator: coordinator,
    browserName,
  }) => {
    test.skip(browserName === 'webkit', 'Playwright WebKit lacks two-context WebRTC DataChannel support');
    test.setTimeout(120_000);

    const legacyHost = await people.create('LegacyHost');
    const guest = await people.create('Guest');
    await simulatePreCanvasPeer(legacyHost.page);
    const hostGuards = await attachGuards(legacyHost.page, coordinator.origin);
    const guestGuards = await attachGuards(guest.page, coordinator.origin);

    const hostHome = new RoomsHomePage(legacyHost.page);
    const hostRoom = new RoomPageObject(legacyHost.page);
    await hostHome.goto(coordinator.origin);
    const roomId = await hostHome.createRoom('Ada', 'Old Host Room');

    await guest.page.goto(`${coordinator.origin}/r/${roomId}`);
    await new LobbyPage(guest.page).requestJoin('Grace');
    await expect(hostRoom.requestRow('Grace')).toBeVisible({ timeout: 15_000 });
    await hostRoom.admitSharing('Grace');
    await expect(new RoomPageObject(guest.page).title()).toHaveText('Old Host Room', { timeout: 15_000 });

    // Confirm WebRTC peer connection to host is open via chat before opening Canvas.
    await new ComposerPage(guest.page).sendMessage('chat works');
    await expect(new TranscriptPage(legacyHost.page).messageByText('chat works')).toBeVisible({ timeout: 20_000 });

    await openCanvasPanel(guest.page);
    const panel = guest.page.locator('mr-canvas-panel');
    await expect(panel.locator('.mr-canvas-panel__error')).toContainText('The host needs to update to use the Canvas', {
      timeout: 15_000,
    });
    await expect(panel.locator('.mr-canvas-empty button', { hasText: 'Add a note' })).toBeDisabled();
    await expect(panel.locator('button[aria-label="New canvas"]')).toBeDisabled();

    await hostGuards.assertClean();
    await guestGuards.assertClean();
  });
});
