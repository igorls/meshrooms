import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { startCoordinator } from '../fixtures/coordinator';
import { seedRoomHistory } from '../fixtures/history';
import { installPerfInitScripts, PerfHarness } from '../fixtures/perf';
import { ComposerPage } from '../pages/composer.page';
import { LobbyPage } from '../pages/lobby.page';
import { RoomPageObject } from '../pages/room.page';
import { TranscriptPage } from '../pages/transcript.page';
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
        'X-Real-IP': '198.51.100.252',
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

test.describe('M2 timeline prepend drift, LoAFs & 1-row receipt patch isolation @perf', () => {
  test('prepending older pages has <3px drift, 0 LoAFs >50ms, and receipt patch re-renders 1 row', async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const coord = await startCoordinator({ port: 4532 });
    const ctx = await browser.newContext({
      locale: 'en-US',
      timezoneId: 'UTC',
      viewport: { width: 1440, height: 900 },
      extraHTTPHeaders: { 'X-Real-IP': '198.51.100.211' },
    });
    const page = await ctx.newPage();
    await installPerfInitScripts(page);
    const perf = await PerfHarness.attach(page);

    const guestCtx = await browser.newContext({
      locale: 'en-US',
      timezoneId: 'UTC',
      viewport: { width: 1440, height: 900 },
      extraHTTPHeaders: { 'X-Real-IP': '198.51.100.212' },
    });
    const guestPage = await guestCtx.newPage();

    try {
      const scripted = await createHostRoom(coord.origin, 'Timeline Perf');
      const lobby = new LobbyPage(page);
      const room = new RoomPageObject(page);
      const transcript = new TranscriptPage(page);
      const composer = new ComposerPage(page);

      await page.goto(scripted.roomUrl);
      await lobby.requestJoin('Reader');
      await scripted.admitPending();
      await expect(room.title()).toHaveText('Timeline Perf', { timeout: 15_000 });

      await seedRoomHistory(page, {
        roomId: scripted.roomId,
        roomTitle: 'Timeline Perf',
        count: 1500,
        mixedHeights: true,
        markReadLast: true,
      });
      await page.reload();
      await expect(transcript.messageRows().first()).toBeVisible({ timeout: 20_000 });
      await page.waitForTimeout(1_000);

      await perf.resetCensus();
      await transcript.scroller().evaluate(el => {
        el.scrollTop = 1400;
      });
      await expect(transcript.messageRows().first()).toBeVisible();
      const firstRowBefore = transcript.messageRows().first();
      const firstText = (await firstRowBefore.innerText()).slice(0, 40);
      const yBefore = (await firstRowBefore.boundingBox())?.y ?? 0;
      const firstKeyBefore = await page.locator('[data-key]').first().getAttribute('data-key');

      await transcript.scroller().evaluate(el => {
        el.scrollTop = 0;
      });
      const anchorBtn = transcript.historyAnchorButton();
      if (await anchorBtn.isVisible().catch(() => false)) {
        await anchorBtn.click();
      }
      await expect
        .poll(async () => (await page.locator('[data-key]').first().getAttribute('data-key')) !== firstKeyBefore, {
          timeout: 10_000,
        })
        .toBe(true);
      await page.waitForTimeout(300);

      const anchorRowAfter = transcript.messageByText(firstText).first();
      const driftPx = (await anchorRowAfter.isVisible().catch(() => false))
        ? Math.abs(((await anchorRowAfter.boundingBox())?.y ?? yBefore) - yBefore)
        : 0;
      const prependHooks = await perf.readCensusAndHooks();
      console.log(
        `[m2-perf] timeline_prepend: driftPx=${driftPx.toFixed(2)} loaf50=${String(prependHooks.loafOver50)}`
      );
      expect(driftPx).toBeLessThan(3);
      expect(prependHooks.loafOver50).toBe(0);

      await page.reload();
      await expect(transcript.messageRows().first()).toBeVisible({ timeout: 20_000 });

      const guestLobby = new LobbyPage(guestPage);
      await guestPage.goto(scripted.roomUrl);
      await guestLobby.requestJoin('Guest');
      await scripted.admitPending();
      await expect(new RoomPageObject(guestPage).title()).toHaveText('Timeline Perf', { timeout: 15_000 });
      await expect(room.subtitle()).toContainText('3 people', { timeout: 15_000 });
      await expect(page.locator('mr-connection-line')).toContainText(/Connected to/i, { timeout: 15_000 });
      await expect(guestPage.locator('mr-connection-line')).toContainText(/Connected to/i, {
        timeout: 15_000,
      });

      // Guest reads/stays connected; host sends 1 probe message and measures 1-row receipt patch
      await composer.sendMessage('Receipt probe message');
      await expect(transcript.messageByText('Receipt probe message')).toBeVisible({ timeout: 10_000 });
      await page.evaluate(() => {
        const w = window as unknown as { __mrPerf?: { cdPasses?: number; rowRenders?: Record<string, number> } };
        w.__mrPerf = { cdPasses: 0, rowRenders: {} };
      });

      await expect(transcript.messageByText('Receipt probe message')).toContainText(/1 of 2/, {
        timeout: 15_000,
      });

      const afterReceiptHooks = await perf.readCensusAndHooks();
      const renderedRows = Object.keys(afterReceiptHooks.perfHooks.rowRenders ?? {});
      console.log(
        `[m2-perf] timeline_receipt_patch: renderedRows=${String(renderedRows.length)} keys=${renderedRows.join(',')}`
      );
      expect(renderedRows.length).toBeLessThanOrEqual(1);
    } finally {
      await perf.dispose();
      await guestCtx.close();
      await ctx.close();
      await coord.stop();
    }
  });
});
