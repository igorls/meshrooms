import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { startCoordinator } from '../fixtures/coordinator';
import { seedRoomHistory } from '../fixtures/history';
import { installPerfInitScripts, median, PerfHarness, type WindowSample } from '../fixtures/perf';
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
        'X-Real-IP': '198.51.100.251',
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

async function openSeededRoom(
  page: import('@playwright/test').Page,
  origin: string,
  count: number,
  title: string
) {
  const scripted = await createHostRoom(origin, title);
  const lobby = new LobbyPage(page);
  const room = new RoomPageObject(page);
  const transcript = new TranscriptPage(page);

  await page.goto(scripted.roomUrl);
  await lobby.requestJoin('Observer');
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
  return { roomId: scripted.roomId };
}

test.describe('M2 idle performance budget (1,500 & 5,000 msgs + hidden tab) @perf', () => {
  test('meets <=1.0% idle CPU, <=4,000 DOM nodes, <=60 MB heap, and 0 LoAFs >50ms', async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    const coord = await startCoordinator({ port: 4531 });
    const ctx = await browser.newContext({
      locale: 'en-US',
      timezoneId: 'UTC',
      viewport: { width: 1440, height: 900 },
      extraHTTPHeaders: { 'X-Real-IP': '198.51.100.210' },
    });
    const page = await ctx.newPage();
    await installPerfInitScripts(page);
    const perf = await PerfHarness.attach(page);

    try {
      for (const count of [1500, 5000]) {
        await openSeededRoom(page, coord.origin, count, `Idle ${count}`);
        await page.waitForTimeout(3_000);

        const samples: WindowSample[] = [];
        for (let w = 0; w < 3; w++) {
          samples.push(await perf.measureWindow(5_000));
        }

        const cpuMed = samples.some(s => s.rendererCpuPct !== null)
          ? median(samples.filter(s => s.rendererCpuPct !== null).map(s => s.rendererCpuPct!))
          : null;
        const busyMed = median(samples.map(s => s.mainThreadBusyPct));
        const domMed = Math.round(median(samples.map(s => s.domNodes)));
        const heapMbMed = median(samples.map(s => s.jsHeapUsedBytes)) / (1024 * 1024);
        const loafMed = median(samples.map(s => s.longAnimationFramesOver50ms));

        console.log(
          `[m2-perf] idle_${count}: cpuPct=${String(cpuMed)} mainBusyPct=${busyMed.toFixed(2)} dom=${String(domMed)} heapMB=${heapMbMed.toFixed(2)} loaf50=${String(loafMed)}`
        );

        expect(busyMed).toBeLessThanOrEqual(1.0);
        if (cpuMed !== null) {
          expect(cpuMed).toBeLessThanOrEqual(1.0);
        }
        expect(domMed).toBeLessThanOrEqual(4_000);
        expect(heapMbMed).toBeLessThanOrEqual(60);
        expect(loafMed).toBe(0);
      }

      await perf.hidePage();
      await page.waitForTimeout(2_000);
      const hidden = await perf.measureWindow(4_000);
      await perf.showPage();
      console.log(
        `[m2-perf] idle_hidden_5000: mainBusyPct=${hidden.mainThreadBusyPct.toFixed(2)} lobbyStatusCalls=${String(hidden.census.lobbyStatusCalls)}`
      );
      expect(hidden.mainThreadBusyPct).toBeLessThanOrEqual(1.0);
      expect(hidden.census.lobbyStatusCalls).toBe(0);
    } finally {
      await perf.dispose();
      await ctx.close();
      await coord.stop();
    }
  });
});
