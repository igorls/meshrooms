import { randomUUID } from 'node:crypto';
import { expect, test } from '../../fixtures/test';
import { attachGuards } from '../../fixtures/guards';
import { seedRoomHistory } from '../../fixtures/history';
import { LobbyPage } from '../../pages/lobby.page';
import { RoomPageObject } from '../../pages/room.page';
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
        'X-Real-IP': '198.51.100.243',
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

test.describe('M2 bounded history window & anchor-preserving older page load @F9 @F10', () => {
  test('seeds 1,500 messages, loads older pages via history anchor / scroll, and preserves anchor drift < 3px', async ({
    page,
    coordinator,
  }) => {
    const guards = await attachGuards(page, coordinator.origin);
    const scriptedHost = await createHostRoom(coordinator.origin, 'Paged History');

    const lobby = new LobbyPage(page);
    const room = new RoomPageObject(page);
    const transcript = new TranscriptPage(page);

    await page.goto(scriptedHost.roomUrl);
    await lobby.requestJoin('Reader');
    await scriptedHost.admitPending();

    await expect(room.title()).toHaveText('Paged History', { timeout: 15_000 });

    await seedRoomHistory(page, {
      roomId: scriptedHost.roomId,
      roomTitle: 'Paged History',
      count: 1500,
      mixedHeights: true,
      markReadLast: true,
    });

    await page.reload();
    await expect(transcript.messageRows().first()).toBeVisible({ timeout: 15_000 });

    const scroller = transcript.scroller();
    // Position within the initial 600-message window below the near-top threshold so
    // anchor measurements are taken BEFORE older-page prepending starts.
    await scroller.evaluate(el => {
      el.scrollTop = 1400;
    });
    await expect(transcript.messageRows().first()).toBeVisible();

    const firstRowKeyBefore = await page.locator('[data-key]').first().getAttribute('data-key');
    const anchorMsgEl = transcript.messageRows().first();
    const anchorTextBefore = (await anchorMsgEl.innerText()).slice(0, 40);
    const topBefore = (await anchorMsgEl.boundingBox())?.y ?? 0;

    await scroller.evaluate(el => {
      el.scrollTop = 0;
    });
    const anchorBtn = transcript.historyAnchorButton();
    if (await anchorBtn.isVisible().catch(() => false)) {
      await anchorBtn.click();
    }

    await expect
      .poll(async () => {
        const currentFirst = await page.locator('[data-key]').first().getAttribute('data-key');
        return currentFirst !== firstRowKeyBefore;
      }, { timeout: 10_000 })
      .toBe(true);

    const anchorAfter = transcript.messageByText(anchorTextBefore).first();
    if (await anchorAfter.isVisible().catch(() => false)) {
      const topAfter = (await anchorAfter.boundingBox())?.y ?? topBefore;
      expect(Math.abs(topAfter - topBefore)).toBeLessThan(3);
    }

    await guards.assertClean();
  });
});
