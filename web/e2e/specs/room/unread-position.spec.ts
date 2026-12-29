import { randomUUID } from 'node:crypto';
import { expect, test } from '../../fixtures/test';
import { attachGuards } from '../../fixtures/guards';
import { seedRoomHistory } from '../../fixtures/history';
import { ComposerPage } from '../../pages/composer.page';
import { LobbyPage } from '../../pages/lobby.page';
import { NeedsYouPageObject } from '../../pages/needs-you.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { TranscriptPage } from '../../pages/transcript.page';
import { PROTOCOL_VERSION } from '@domain/browser/protocol';

async function createHostRoom(origin: string, roomTitle: string) {
  const keyPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const rawPub = await crypto.subtle.exportKey('raw', keyPair.publicKey);
  const publicKey = Buffer.from(rawPub).toString('base64');
  const roomId = randomUUID();
  const hostSession = randomUUID();

  async function command(action: string, payload: Record<string, unknown>) {
    const cmd = {
      protocol: 'meshrooms-browser-v1',
      origin,
      id: randomUUID(),
      at: Date.now(),
      action,
      roomId,
      payload,
    };
    const encoded = new TextEncoder().encode(JSON.stringify(cmd));
    const sig = Buffer.from(
      await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keyPair.privateKey, encoded),
    ).toString('base64');
    const res = await fetch(`${origin}/api/lobby`, {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        'X-Meshrooms-Protocol': String(PROTOCOL_VERSION),
        'X-Real-IP': '198.51.100.245',
      },
      body: JSON.stringify({ command: cmd, publicKey, signature: sig }),
    });
    if (!res.ok) throw new Error(`${action} failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as Record<string, unknown>;
  }

  await command('create', { name: 'Host', title: roomTitle, label: 'Scripted host' });
  return {
    roomId,
    roomUrl: `${origin}/r/${roomId}`,
    async admitPending() {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const st = await command('status', { session: hostSession });
        const reqs = Array.isArray(st['requests']) ? (st['requests'] as Array<{ id?: string }>) : [];
        if (reqs.length > 0 && reqs[0]?.id) {
          for (const r of reqs) {
            if (r.id) await command('decide', { requestId: r.id, admit: true });
          }
          return;
        }
        await new Promise(r => setTimeout(r, 150));
      }
      throw new Error('Timed out waiting for join request on scripted host');
    },
  };
}

test.describe('M2 detached new-messages pill & unread divider position @F10 @F11', () => {
  test('shows detached new-messages pill when scrolled up and jumps to latest on click', async ({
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
    const roomId = await hostHome.createRoom('Ada', 'Unread Position');

    const guestLobby = new LobbyPage(guest.page);
    const guestRoom = new RoomPageObject(guest.page);
    const guestTranscript = new TranscriptPage(guest.page);

    await guest.page.goto(`${coordinator.origin}/r/${roomId}`);
    await guestLobby.requestJoin('Grace');
    await expect(hostRoom.requestRow('Grace')).toBeVisible({ timeout: 15_000 });
    await hostRoom.admitButton('Grace').click();
    await expect(guestRoom.title()).toHaveText('Unread Position', { timeout: 15_000 });
    // Work closed: beside the chat its first page lists what needs you, instead of the bar this test looks at.
    await guestRoom.closePanel();

    for (let i = 1; i <= 25; i++) {
      await hostComposer.sendMessage(`Warmup message ${i}`);
    }
    await expect(guestTranscript.messageByText(/Warmup message 25$/)).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(async () => {
        await guestTranscript.scroller().evaluate(el => {
          el.scrollTo({ top: el.scrollHeight, behavior: 'instant' });
        });
        return guestTranscript.newMessagesPill().isVisible();
      })
      .toBe(false);

    await expect
      .poll(async () => {
        await guestTranscript.scroller().evaluate(el => {
          el.scrollTo({ top: 0, behavior: 'instant' });
        });
        return guestTranscript.scroller().evaluate(el => ({
          top: el.scrollTop,
          distanceFromBottom: el.scrollHeight - el.clientHeight - el.scrollTop,
        }));
      })
      .toMatchObject({ top: 0 });
    const distance = await guestTranscript.scroller().evaluate(
      el => el.scrollHeight - el.clientHeight - el.scrollTop,
    );
    expect(distance).toBeGreaterThan(120);
    await expect(guestTranscript.messageByText(/Warmup message 1$/)).toBeVisible({ timeout: 10_000 });

    await hostComposer.sendMessage('@Grace Latest while scrolled away');
    await expect(guestTranscript.newMessagesPill()).toBeVisible({ timeout: 15_000 });
    await expect(guestTranscript.newMessagesPill()).toContainText(/1 new message/);

    // Both controls float above the composer on phones. Neither may cover the other.
    const attention = new NeedsYouPageObject(guest.page);
    await expect(attention.chips().first()).toBeVisible();
    for (const width of [390, 320, 360]) {
      await guest.page.setViewportSize({ width, height: 740 });
      await expect(guest.page.locator('.mr-room-workspace.is-phone')).toBeVisible();
      await expect.poll(async () => {
        const pill = await guestTranscript.newMessagesPill().boundingBox();
        const bar = await attention.root().locator('.mr-needs-you').boundingBox();
        return pill && bar && bar.y - (pill.y + pill.height);
      }).toBeGreaterThan(0);
      await attention.chips().first().click({ trial: true });
      await guestTranscript.newMessagesPill().click({ trial: true });
    }
    await attention.clearAll();
    await expect(attention.chips()).toHaveCount(0);
    await guestTranscript.newMessagesPill().click();
    await expect(guestTranscript.newMessagesPill()).toBeHidden();
    await expect(guestTranscript.messageByText('Latest while scrolled away')).toBeVisible();

    await hostGuards.assertClean();
    await guestGuards.assertClean();
  });

  test('renders unread divider above first unread message after reopening with unread count', async ({
    page,
    coordinator,
  }) => {
    const guards = await attachGuards(page, coordinator.origin);
    const scripted = await createHostRoom(coordinator.origin, 'Unread Divider');

    const lobby = new LobbyPage(page);
    const room = new RoomPageObject(page);
    const transcript = new TranscriptPage(page);

    await page.goto(scripted.roomUrl);
    await lobby.requestJoin('Ada');
    await scripted.admitPending();
    await expect(room.title()).toHaveText('Unread Divider', { timeout: 15_000 });

    const seeded = await seedRoomHistory(page, {
      roomId: scripted.roomId,
      roomTitle: 'Unread Divider',
      count: 30,
      markReadLast: false,
      memberId: 'other-member-id',
    });

    await page.evaluate(
      async ({ roomId, deviceId, msgId }) => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const req = indexedDB.open('meshrooms-browser-v1', 1);
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction('records', 'readwrite');
          tx.objectStore('records').put({ id: msgId, at: Date.now() }, `read:${deviceId}:${roomId}`);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      },
      {
        roomId: scripted.roomId,
        deviceId: seeded.deviceId,
        msgId: '00000000-0000-4000-8000-000000000019',
      }
    );

    await page.reload();
    await expect(transcript.unreadDivider()).toBeVisible({ timeout: 15_000 });
    await expect(transcript.unreadDivider()).toContainText(/5 unread messages/);

    await guards.assertClean();
  });

  // Coming back to a long room: the newest page overlaps what is loaded, so it lands as rows appended at the end. The
  // pill must get there at once; a smooth follow across that gap restarted on every measured row and crawled for
  // seconds without reaching the bottom.
  test('the new-messages pill reaches the latest message at once across a long gap', async ({ page, coordinator }) => {
    test.setTimeout(120_000);
    const guards = await attachGuards(page, coordinator.origin);
    const scripted = await createHostRoom(coordinator.origin, 'Long Room');
    const lobby = new LobbyPage(page);
    const room = new RoomPageObject(page);
    const transcript = new TranscriptPage(page);

    await page.goto(scripted.roomUrl);
    await lobby.requestJoin('Ada');
    await scripted.admitPending();
    await expect(room.title()).toHaveText('Long Room', { timeout: 15_000 });
    await seedRoomHistory(page, { roomId: scripted.roomId, roomTitle: 'Long Room', count: 1400, mixedHeights: true, markReadLast: false, memberId: 'other-member-id' });
    await page.reload();
    await expect(transcript.scroller()).toBeVisible({ timeout: 20_000 });

    const pill = transcript.newMessagesPill();
    const readBackUntilPill = async () => {
      await expect
        .poll(async () => {
          await transcript.scroller().evaluate(el => el.scrollTo({ top: 0, behavior: 'instant' }));
          return pill.isVisible();
        }, { timeout: 60_000, intervals: [250] })
        .toBe(true);
    };
    const fromBottom = () => transcript.scroller().evaluate(el => Math.round(el.scrollHeight - el.clientHeight - el.scrollTop));

    // Catch up once, then read back just far enough that the window drops its newest page.
    await readBackUntilPill();
    await pill.click();
    await expect(pill).toBeHidden({ timeout: 10_000 });
    await readBackUntilPill();
    await transcript.scroller().evaluate(el => el.scrollTo({ top: el.scrollHeight, behavior: 'instant' }));
    await expect(pill).toContainText(/new messages/);

    await pill.click();
    await expect.poll(fromBottom, { timeout: 1_000, intervals: [50] }).toBeLessThanOrEqual(4);
    await page.waitForTimeout(500);
    expect(await fromBottom()).toBeLessThanOrEqual(4);
    await expect(pill).toBeHidden();

    await guards.assertClean();
  });
});
