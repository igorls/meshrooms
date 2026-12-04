import { expect, test } from '../../fixtures/test';
import { ComposerPage } from '../../pages/composer.page';
import { LobbyPage } from '../../pages/lobby.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { TranscriptPage } from '../../pages/transcript.page';
import type { Page } from '@playwright/test';

interface E2eCanvasTelemetry {
  canvasLiveChannels: string[];
  canvasPacketsSent: number;
  canvasLiveFramesSent: number;
  canvasLiveFramesRecv: number;
}

const installCanvasTelemetry = async (page: Page): Promise<void> => {
  await page.addInitScript(() => {
    const win = window as unknown as { __e2eCanvas?: E2eCanvasTelemetry };
    const state: E2eCanvasTelemetry = {
      canvasLiveChannels: [],
      canvasPacketsSent: 0,
      canvasLiveFramesSent: 0,
      canvasLiveFramesRecv: 0,
    };
    win.__e2eCanvas = state;

    const tracked = new WeakSet<RTCDataChannel>();
    const wrapChannel = (ch: RTCDataChannel): void => {
      if (tracked.has(ch)) return;
      tracked.add(ch);
      if (ch.label === 'meshrooms-canvas-live-v1') {
        state.canvasLiveChannels.push(ch.label);
        ch.addEventListener('message', () => {
          state.canvasLiveFramesRecv++;
        });
      }
    };

    const origSend = RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send = function (this: RTCDataChannel, data: unknown) {
      if (typeof data === 'string' && data.includes('"kind":"canvas-')) {
        state.canvasPacketsSent++;
      } else if (this.label === 'meshrooms-canvas-live-v1') {
        state.canvasLiveFramesSent++;
      }
      return origSend.apply(this, [data] as never);
    };

    const origCreateDc = RTCPeerConnection.prototype.createDataChannel;
    RTCPeerConnection.prototype.createDataChannel = function (
      this: RTCPeerConnection,
      label: string,
      opts?: RTCDataChannelInit
    ) {
      const ch = origCreateDc.call(this, label, opts);
      wrapChannel(ch);
      return ch;
    };

    const origDesc = Object.getOwnPropertyDescriptor(RTCPeerConnection.prototype, 'ondatachannel');
    if (origDesc?.set && origDesc.get) {
      Object.defineProperty(RTCPeerConnection.prototype, 'ondatachannel', {
        configurable: true,
        enumerable: true,
        get() {
          return origDesc.get!.call(this);
        },
        set(fn: ((this: RTCPeerConnection, ev: RTCDataChannelEvent) => unknown) | null) {
          return origDesc.set!.call(
            this,
            fn
              ? function (this: RTCPeerConnection, ev: RTCDataChannelEvent) {
                  wrapChannel(ev.channel);
                  return fn.call(this, ev);
                }
              : null
          );
        },
      });
    }
  });
};

test.describe('Default-on lazy P2P Canvas between two people @canvas', () => {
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

  const trackCanvasChunkFetches = (page: Page) => {
    let canvasChunkCount = 0;
    const pending: Promise<void>[] = [];
    page.on('response', res => {
      if (!res.url().endsWith('.js') || res.status() >= 400) return;
      pending.push(
        res
          .text()
          .then(body => {
            if (body.includes('mr-canvas-stage') || body.includes('"canvas-v1"')) canvasChunkCount++;
          })
          .catch(() => undefined)
      );
    });
    return {
      count: async () => {
        await Promise.all([...pending]);
        return canvasChunkCount;
      },
    };
  };

  test('loads 0 canvas assets before opening Canvas, converges on one Canvas 1, syncs note CRUD + live cursors, and persists across reload', async ({
    people,
    relayCoordinator: coordinator,
    browserName,
  }) => {
    test.skip(browserName === 'webkit', 'Playwright WebKit lacks two-context WebRTC DataChannel support');
    test.setTimeout(180_000);

    const host = await people.create('Host');
    const guest = await people.create('Guest');

    await installCanvasTelemetry(host.page);
    await installCanvasTelemetry(guest.page);
    const hostChunks = trackCanvasChunkFetches(host.page);
    const guestChunks = trackCanvasChunkFetches(guest.page);

    const hostHome = new RoomsHomePage(host.page);
    const hostRoom = new RoomPageObject(host.page);
    await hostHome.goto(coordinator.origin);
    const roomId = await hostHome.createRoom('Alice', 'Canvas Launch');
    await expect(hostRoom.title()).toHaveText('Canvas Launch');

    // Join using default URL (no ?canvas=1 flag) and establish WebRTC via chat.
    await guest.page.goto(`${coordinator.origin}/r/${roomId}`);
    await new LobbyPage(guest.page).requestJoin('Bob');
    await expect(hostRoom.requestRow('Bob')).toBeVisible({ timeout: 15_000 });
    await hostRoom.admitButton('Bob').click();
    await expect(new RoomPageObject(guest.page).title()).toHaveText('Canvas Launch', { timeout: 15_000 });

    await new ComposerPage(guest.page).sendMessage('hello');
    await expect(new TranscriptPage(host.page).messageByText('hello')).toBeVisible({ timeout: 20_000 });

    // Before either user opens Canvas: button is present by default, but 0 canvas chunks/IDB/live channels/packets exist.
    await expect(host.page.locator('mr-room-header button[aria-controls="browser-canvas"]')).toBeVisible();
    await expect(guest.page.locator('mr-room-header button[aria-controls="browser-canvas"]')).toBeVisible();
    expect(await hostChunks.count()).toBe(0);
    expect(await guestChunks.count()).toBe(0);

    for (const page of [host.page, guest.page]) {
      const telemetry = await page.evaluate(async () => {
        const win = window as unknown as { __e2eCanvas?: E2eCanvasTelemetry };
        const dbs = typeof indexedDB.databases === 'function' ? await indexedDB.databases() : [];
        return {
          telemetry: win.__e2eCanvas,
          canvasDbCount: dbs.filter(d => /canvas/i.test(d.name ?? '')).length,
        };
      });
      expect(telemetry.telemetry?.canvasLiveChannels).toEqual([]);
      expect(telemetry.telemetry?.canvasPacketsSent).toBe(0);
      expect(telemetry.canvasDbCount).toBe(0);
    }

    // Both open Canvas cleanly; neither auto-creates a duplicate canvas in an empty room until the first action.
    await openCanvasPanel(host.page);
    await openCanvasPanel(guest.page);

    expect(await hostChunks.count()).toBeGreaterThanOrEqual(1);
    expect(await guestChunks.count()).toBeGreaterThanOrEqual(1);

    await expect(host.page.locator('mr-canvas-panel .mr-canvas-empty button', { hasText: 'Create canvas' })).toBeVisible();
    await expect(guest.page.locator('mr-canvas-panel .mr-canvas-empty button', { hasText: 'Create canvas' })).toBeVisible();

    // Host clicks "Add a note" (lazily creates "Canvas 1"), types "Alpha", then adds "Beta"; both converge on ONE "Canvas 1".
    await host.page.locator('mr-canvas-panel .mr-canvas-empty button', { hasText: 'Add a note' }).click();
    const hostEditor = host.page.locator('mr-canvas-panel textarea.mr-canvas-editor');
    await expect(hostEditor).toBeVisible();
    await hostEditor.fill('Alpha');
    await hostEditor.press('Escape');
    await expect(hostEditor).toBeHidden();

    const hostSelect = host.page.locator('mr-canvas-panel .mr-canvas-panel__header-start mr-select .mr-select__trigger');
    const guestSelect = guest.page.locator('mr-canvas-panel .mr-canvas-panel__header-start mr-select .mr-select__trigger');
    await expect(hostSelect).toContainText('Canvas 1', { timeout: 30_000 });
    await expect(guestSelect).toContainText('Canvas 1', { timeout: 30_000 });

    // Confirm no duplicate "Canvas 1" options exist on either side.
    await hostSelect.click();
    await expect(host.page.locator('.mr-select__option')).toHaveCount(1);
    await host.page.keyboard.press('Escape');

    await guestSelect.click();
    await expect(guest.page.locator('.mr-select__option')).toHaveCount(1);
    await guest.page.keyboard.press('Escape');

    await host.page.locator('mr-canvas-panel button[aria-label="Note (N)"]').click();
    await host.page.locator('mr-canvas-panel .mr-canvas-stage').click({ position: { x: 100, y: 120 } });
    await expect(hostEditor).toBeVisible();
    await hostEditor.fill('Beta');
    await hostEditor.press('Escape');
    await expect(hostEditor).toBeHidden();

    // Guest switches to Outline view and verifies both "Alpha" and "Beta" sync.
    await guest.page.locator('mr-canvas-panel mr-segmented-toggle button', { hasText: 'Outline' }).click();
    const guestOutline = guest.page.locator('mr-canvas-panel mr-canvas-outline');
    await expect(guestOutline).toContainText('Alpha', { timeout: 30_000 });
    await expect(guestOutline).toContainText('Beta', { timeout: 30_000 });

    // Host edits "Alpha" -> "Alpha edited" and both converge.
    await host.page.locator('mr-canvas-panel mr-segmented-toggle button', { hasText: 'Outline' }).click();
    const alphaRow = host.page.locator('mr-canvas-outline .mr-canvas-outline__row', { hasText: 'Alpha' }).first();
    await expect(alphaRow).toBeVisible();
    await alphaRow.getByRole('button', { name: 'Edit' }).click();
    await expect(hostEditor).toBeVisible();
    await hostEditor.fill('Alpha edited');
    await hostEditor.press('Escape');
    await expect(hostEditor).toBeHidden();

    await expect(guestOutline).toContainText('Alpha edited', { timeout: 30_000 });
    await host.page.locator('mr-canvas-panel mr-segmented-toggle button', { hasText: 'Outline' }).click();
    await expect(host.page.locator('mr-canvas-panel mr-canvas-outline')).toContainText('Alpha edited', { timeout: 15_000 });

    // Both view the interactive stage and move pointers so encrypted live cursor frames flow over meshrooms-canvas-live-v1.
    await host.page.locator('mr-canvas-panel mr-segmented-toggle button', { hasText: 'Canvas' }).click();
    await guest.page.locator('mr-canvas-panel mr-segmented-toggle button', { hasText: 'Canvas' }).click();
    const stageBox = await host.page.locator('mr-canvas-panel .mr-canvas-stage').boundingBox();
    expect(stageBox).toBeTruthy();

    await expect(async () => {
      await host.page.mouse.move(stageBox!.x + 80, stageBox!.y + 80);
      await host.page.mouse.move(stageBox!.x + 180, stageBox!.y + 150);
      const recv = await guest.page.evaluate(() => {
        const win = window as unknown as { __e2eCanvas?: E2eCanvasTelemetry };
        return win.__e2eCanvas?.canvasLiveFramesRecv ?? 0;
      });
      expect(recv).toBeGreaterThan(0);
    }).toPass({ timeout: 20_000 });

    // Reload both browsers and verify persistence & still only one Canvas 1.
    for (const [page, room] of [
      [host.page, hostRoom],
      [guest.page, new RoomPageObject(guest.page)],
    ] as const) {
      await page.reload();
      await expect(room.title()).toHaveText('Canvas Launch', { timeout: 15_000 });
      const panel = page.locator('mr-canvas-panel');
      if (!(await panel.isVisible().catch(() => false))) {
        await expect(panel).toBeVisible({ timeout: 10_000 }).catch(async () => {
          await openCanvasPanel(page);
        });
      }
      const sel = page.locator('mr-canvas-panel .mr-canvas-panel__header-start mr-select .mr-select__trigger');
      await expect(sel).toContainText('Canvas 1', { timeout: 20_000 });
      await page.locator('mr-canvas-panel mr-segmented-toggle button', { hasText: 'Outline' }).click();
      await expect(page.locator('mr-canvas-panel mr-canvas-outline')).toContainText('Alpha edited', { timeout: 20_000 });
      await expect(page.locator('mr-canvas-panel mr-canvas-outline')).toContainText('Beta', { timeout: 20_000 });
      await sel.click();
      await expect(page.locator('.mr-select__option')).toHaveCount(1);
      await page.keyboard.press('Escape');
    }
  });

  test('closes and un-maximizes Canvas cleanly via Close button, header toggle, and panel switching', async ({
    people,
    relayCoordinator: coordinator,
    browserName,
  }) => {
    test.skip(browserName === 'webkit', 'Playwright WebKit lacks two-context WebRTC DataChannel support');
    test.setTimeout(120_000);

    const host = await people.create('Host');
    const home = new RoomsHomePage(host.page);
    const room = new RoomPageObject(host.page);
    await home.goto(coordinator.origin);
    await home.createRoom('Alice', 'Canvas Close Regression');
    await expect(room.title()).toHaveText('Canvas Close Regression');

    const canvasHost = host.page.locator('mr-canvas-panel');
    const canvasAside = host.page.locator('mr-canvas-panel aside.mr-canvas-panel');
    const conversation = host.page.locator('.mr-room-workspace__conversation');

    const expectCanvasClosedAndConversationVisible = async (): Promise<void> => {
      await expect(canvasHost).toBeHidden();
      await expect(canvasHost).not.toHaveClass(/is-maximized/);
      await expect(canvasAside).toBeHidden();
      expect(await canvasHost.boundingBox()).toBeNull();
      expect(await canvasAside.boundingBox()).toBeNull();
      const displays = await host.page.evaluate(() => {
        const panel = document.querySelector('mr-canvas-panel');
        const aside = document.querySelector('mr-canvas-panel aside.mr-canvas-panel');
        return {
          hostDisplay: panel ? getComputedStyle(panel).display : null,
          asideDisplay: aside ? getComputedStyle(aside).display : null,
        };
      });
      expect(displays.hostDisplay).toBe('none');
      expect(displays.asideDisplay).toBe('none');
      await expect(conversation).toBeVisible();
      expect(await conversation.boundingBox()).not.toBeNull();
    };

    // 1. Open Canvas -> maximize -> click Close (X) -> hidden + conversation visible.
    await openCanvasPanel(host.page);
    await host.page.locator('mr-canvas-panel button[aria-label="Maximize Canvas"]').click();
    await expect(canvasHost).toHaveClass(/is-maximized/);
    await expect(conversation).toBeHidden();

    await host.page.locator('mr-canvas-panel button[aria-label="Close Canvas"]').click();
    await expectCanvasClosedAndConversationVisible();

    // 2. Reopen Canvas -> maximize -> click header Canvas toggle -> hidden + conversation visible.
    await openCanvasPanel(host.page);
    await expect(canvasHost).not.toHaveClass(/is-maximized/);
    await host.page.locator('mr-canvas-panel button[aria-label="Maximize Canvas"]').click();
    await expect(canvasHost).toHaveClass(/is-maximized/);
    await expect(conversation).toBeHidden();

    await host.page.locator('mr-room-header button[aria-controls="browser-canvas"]').click();
    await expectCanvasClosedAndConversationVisible();

    // 3. Reopen Canvas -> maximize -> switch to Tasks (and Documents if available) -> Canvas hidden + conversation visible.
    await openCanvasPanel(host.page);
    await expect(canvasHost).not.toHaveClass(/is-maximized/);
    await host.page.locator('mr-canvas-panel button[aria-label="Maximize Canvas"]').click();
    await expect(canvasHost).toHaveClass(/is-maximized/);
    await expect(conversation).toBeHidden();

    const docsBtn = host.page.locator('mr-room-header button[aria-controls="browser-documents"]');
    if (await docsBtn.isVisible()) {
      await docsBtn.click();
      await expect(host.page.locator('mr-documents-panel')).toBeVisible({ timeout: 15_000 });
    } else {
      await room.openTasks();
      await expect(host.page.locator('mr-task-board')).toBeVisible({ timeout: 15_000 });
    }
    await expectCanvasClosedAndConversationVisible();
  });
});
