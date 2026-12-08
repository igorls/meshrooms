import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { startCoordinator } from '../fixtures/coordinator';
import { seedRoomHistory } from '../fixtures/history';
import { installPerfInitScripts, median, PerfHarness } from '../fixtures/perf';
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
        'X-Real-IP': '198.51.100.255',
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

test.describe('M2 cold-open performance budget (1,500 msgs) @perf', () => {
  test('renders first rows <=0.75s with <=1.0s main-thread task work, <=4,000 DOM nodes, and <=60 MB heap', async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const coord = await startCoordinator({ port: 4535 });
    const ctx = await browser.newContext({
      locale: 'en-US',
      timezoneId: 'UTC',
      viewport: { width: 1440, height: 900 },
      extraHTTPHeaders: { 'X-Real-IP': '198.51.100.215' },
    });
    const page = await ctx.newPage();
    await installPerfInitScripts(page);
    const perf = await PerfHarness.attach(page);

    try {
      const scripted = await createHostRoom(coord.origin, 'Cold Open Perf');
      const lobby = new LobbyPage(page);
      const room = new RoomPageObject(page);
      const transcript = new TranscriptPage(page);

      await page.goto(scripted.roomUrl);
      await lobby.requestJoin('ColdUser');
      await scripted.admitPending();
      await expect(room.title()).toHaveText('Cold Open Perf', { timeout: 15_000 });

      await seedRoomHistory(page, {
        roomId: scripted.roomId,
        roomTitle: 'Cold Open Perf',
        count: 1500,
        mixedHeights: true,
        markReadLast: true,
      });

      const firstRowSamples: number[] = [];
      const taskMsSamples: number[] = [];
      const domSamples: number[] = [];
      const heapSamples: number[] = [];

      for (let i = 0; i < 3; i++) {
        await perf.resetCensus();
        const t0 = performance.now();
        await page.reload();
        await expect(transcript.messageRows().first()).toBeVisible({ timeout: 20_000 });
        firstRowSamples.push(performance.now() - t0);
        await page.waitForTimeout(500);
        const m1 = await perf.getPerformanceMetricsMap();
        const heap = await perf.collectGcAndHeap();
        const dom = await perf.getDomCounters();
        // page.reload() resets CDP TaskDuration for the new document; m1.TaskDuration IS the reload's task time.
        taskMsSamples.push((m1['TaskDuration'] ?? 0) * 1000);
        domSamples.push(dom.nodes);
        heapSamples.push(heap.usedSize / (1024 * 1024));
      }

      const firstRowsMed = median(firstRowSamples);
      const taskMed = median(taskMsSamples);
      const domMed = Math.round(median(domSamples));
      const heapMed = median(heapSamples);

      console.log(
        `[m2-perf] cold_open_1500: firstRowsMs=${firstRowsMed.toFixed(1)} mainTaskMs=${taskMed.toFixed(1)} dom=${String(domMed)} heapMB=${heapMed.toFixed(2)}`
      );

      expect(firstRowsMed).toBeLessThanOrEqual(750);
      expect(taskMed).toBeLessThanOrEqual(1_000);
      expect(domMed).toBeLessThanOrEqual(4_000);
      expect(heapMed).toBeLessThanOrEqual(60);
    } finally {
      await perf.dispose();
      await ctx.close();
      await coord.stop();
    }
  });
});
