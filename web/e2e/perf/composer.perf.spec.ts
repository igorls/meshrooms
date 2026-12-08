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

const SAMPLE_INPUT = 'Testing Angular signal isolation across 72 typed composer characters!';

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
        'X-Real-IP': '198.51.100.253',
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

test.describe('M2 composer typing performance budget (1,500 & 5,000 msgs) @perf', () => {
  test('achieves <=16ms per keystroke, 0 LoAFs >50ms, <=4,000 DOM nodes, and 0 transcript row re-renders', async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const coord = await startCoordinator({ port: 4533 });
    const ctx = await browser.newContext({
      locale: 'en-US',
      timezoneId: 'UTC',
      viewport: { width: 1440, height: 900 },
      extraHTTPHeaders: { 'X-Real-IP': '198.51.100.213' },
    });
    const page = await ctx.newPage();
    await installPerfInitScripts(page);
    const perf = await PerfHarness.attach(page);

    try {
      const scripted = await createHostRoom(coord.origin, 'Composer Perf');
      const lobby = new LobbyPage(page);
      const room = new RoomPageObject(page);
      const transcript = new TranscriptPage(page);
      const composer = new ComposerPage(page);

      await page.goto(scripted.roomUrl);
      await lobby.requestJoin('Typist');
      await scripted.admitPending();
      await expect(room.title()).toHaveText('Composer Perf', { timeout: 15_000 });

      for (const count of [1500, 5000]) {
        await seedRoomHistory(page, {
          roomId: scripted.roomId,
          roomTitle: 'Composer Perf',
          count,
          mixedHeights: true,
          markReadLast: true,
        });
        await page.reload();
        await expect(transcript.messageRows().first()).toBeVisible({ timeout: 20_000 });
        await page.waitForTimeout(1_000);

        const textarea = composer.input();
        await textarea.click();
        await perf.resetCensus();
        await page.evaluate(() => {
          const w = window as unknown as { __mrPerf?: { cdPasses?: number; rowRenders?: Record<string, number> } };
          w.__mrPerf = { cdPasses: 0, rowRenders: {} };
        });

        const mBefore = await perf.getPerformanceMetricsMap();
        await textarea.pressSequentially(SAMPLE_INPUT, { delay: 10 });
        const mAfter = await perf.getPerformanceMetricsMap();
        const dom = await perf.getDomCounters();
        const hooks = await perf.readCensusAndHooks();
        await textarea.fill('');

        const totalTaskMs = ((mAfter['TaskDuration'] ?? 0) - (mBefore['TaskDuration'] ?? 0)) * 1000;
        const msPerKeystroke = totalTaskMs / SAMPLE_INPUT.length;
        const rowRendersCount = Object.keys(hooks.perfHooks.rowRenders ?? {}).length;

        console.log(
          `[m2-perf] composer_${count}: msPerKeystroke=${msPerKeystroke.toFixed(2)} inpP75Ms=${String(hooks.inpP75Ms)} loaf50=${String(hooks.loafOver50)} dom=${String(dom.nodes)} rowRenders=${String(rowRendersCount)}`
        );

        expect(msPerKeystroke).toBeLessThanOrEqual(16);
        expect(hooks.loafOver50).toBe(0);
        expect(dom.nodes).toBeLessThanOrEqual(4_000);
        expect(rowRendersCount).toBe(0);
      }
    } finally {
      await perf.dispose();
      await ctx.close();
      await coord.stop();
    }
  });
});
