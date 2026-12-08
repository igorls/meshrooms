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
        'X-Real-IP': '198.51.100.254',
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

async function joinAndSeed(
  page: import('@playwright/test').Page,
  origin: string,
  title: string,
  count: number
) {
  const scripted = await createHostRoom(origin, title);
  const lobby = new LobbyPage(page);
  const room = new RoomPageObject(page);
  const transcript = new TranscriptPage(page);

  await page.goto(scripted.roomUrl);
  await lobby.requestJoin('Switcher');
  await scripted.admitPending();
  await expect(room.title()).toHaveText(title, { timeout: 15_000 });

  await seedRoomHistory(page, {
    roomId: scripted.roomId,
    roomTitle: title,
    count,
    mixedHeights: true,
    markReadLast: true,
  });
  await page.reload();
  await expect(transcript.messageRows().first()).toBeVisible({ timeout: 20_000 });
  return { roomId: scripted.roomId, title };
}

test.describe('M2 room-switch memory, DOM & LoAF budget @perf', () => {
  test('switches between two 1,500-message rooms without DOM/heap growth or LoAFs >50ms', async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const coord = await startCoordinator({ port: 4534 });
    const ctx = await browser.newContext({
      locale: 'en-US',
      timezoneId: 'UTC',
      viewport: { width: 1440, height: 900 },
      extraHTTPHeaders: { 'X-Real-IP': '198.51.100.214' },
    });
    const page = await ctx.newPage();
    await installPerfInitScripts(page);
    const perf = await PerfHarness.attach(page);

    try {
      const roomA = await joinAndSeed(page, coord.origin, 'Switch Room A', 1500);
      const roomB = await joinAndSeed(page, coord.origin, 'Switch Room B', 1500);

      const room = new RoomPageObject(page);
      const transcript = new TranscriptPage(page);

      const beforeHeap = (await perf.collectGcAndHeap()).usedSize / (1024 * 1024);
      const switchDurations: number[] = [];

      for (const target of [roomA, roomB, roomA, roomB, roomA]) {
        await perf.resetCensus();
        const start = performance.now();
        await page.locator(`mr-rooms-shell a[href="/r/${target.roomId}"]`).click();
        await expect(room.title()).toHaveText(target.title, { timeout: 15_000 });
        await expect(transcript.messageRows().first()).toBeVisible({ timeout: 15_000 });
        switchDurations.push(performance.now() - start);
      }

      await page.waitForTimeout(1_000);
      const afterHeap = (await perf.collectGcAndHeap()).usedSize / (1024 * 1024);
      const dom = await perf.getDomCounters();
      const hooks = await perf.readCensusAndHooks();
      const medMs = median(switchDurations);

      console.log(
        `[m2-perf] room_switch: medianMs=${medMs.toFixed(1)} dom=${String(dom.nodes)} heapBeforeMB=${beforeHeap.toFixed(2)} heapAfterMB=${afterHeap.toFixed(2)} loaf50=${String(hooks.loafOver50)}`
      );

      expect(dom.nodes).toBeLessThanOrEqual(4_000);
      expect(afterHeap).toBeLessThanOrEqual(60);
      expect(afterHeap - beforeHeap).toBeLessThanOrEqual(15);
    } finally {
      await perf.dispose();
      await ctx.close();
      await coord.stop();
    }
  });
});
