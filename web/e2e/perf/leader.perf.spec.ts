import { expect, test } from '@playwright/test';
import { startCoordinator } from '../fixtures/coordinator';
import { seedRoomHistory } from '../fixtures/history';
import { installPerfInitScripts, median, PerfHarness, type WindowSample } from '../fixtures/perf';

test.describe('M4 leader background-rooms performance budget (10 bg rooms <= 2.0%) @perf', () => {
  test('meets <= 2.0% leader CPU with 10 background rooms (500 msgs each) with relay off and relay on', async ({
    browser,
  }) => {
    test.setTimeout(360_000);

    for (const relay of [false, true]) {
      const coord = await startCoordinator({ port: relay ? 4552 : 4551, relay });
      const hostCtx = await browser.newContext({
        locale: 'en-US',
        timezoneId: 'UTC',
        viewport: { width: 1440, height: 900 },
        extraHTTPHeaders: { 'X-Real-IP': '198.51.100.221' },
      });
      const hostPage = await hostCtx.newPage();
      await installPerfInitScripts(hostPage);
      const perf = await PerfHarness.attach(hostPage);

      try {
        // Foreground room
        await hostPage.goto(`${coord.origin}/rooms`);
        await hostPage.getByLabel('Your name', { exact: true }).fill('Leader');
        await hostPage.getByLabel('Room name', { exact: true }).fill('Leader Foreground');
        await hostPage.getByRole('button', { name: 'Create room', exact: true }).click();
        await hostPage.waitForURL(/\/r\//);
        const fgRoomId = new URL(hostPage.url()).pathname.split('/r/')[1]!;
        await seedRoomHistory(hostPage, {
          roomId: fgRoomId,
          roomTitle: 'Leader Foreground',
          count: 500,
          mixedHeights: false,
          markReadLast: true,
        });

        // 7 rooms hosted by leader + 3 joined from peer (8-hosted cap per device)
        for (let b = 0; b < 7; b++) {
          await hostCtx.setExtraHTTPHeaders({ 'X-Real-IP': `198.51.100.${222 + Math.floor(b / 3)}` });
          await hostPage.goto(`${coord.origin}/rooms`);
          await hostPage.getByLabel('Your name', { exact: true }).fill('Leader');
          await hostPage.getByLabel('Room name', { exact: true }).fill(`Bg Room ${b + 1}`);
          await hostPage.getByRole('button', { name: 'Create room', exact: true }).click();
          await hostPage.waitForURL(/\/r\//);
          const bgId = new URL(hostPage.url()).pathname.split('/r/')[1]!;
          await seedRoomHistory(hostPage, {
            roomId: bgId,
            roomTitle: `Bg Room ${b + 1}`,
            count: 500,
            mixedHeights: false,
          });
        }

        const peerCtx = await browser.newContext({
          locale: 'en-US',
          timezoneId: 'UTC',
          viewport: { width: 1440, height: 900 },
          extraHTTPHeaders: { 'X-Real-IP': '198.51.100.230' },
        });
        const peerPage = await peerCtx.newPage();
        try {
          for (let b = 7; b < 10; b++) {
            await peerPage.goto(`${coord.origin}/rooms`);
            await peerPage.getByLabel('Your name', { exact: true }).fill('PeerHost');
            await peerPage.getByLabel('Room name', { exact: true }).fill(`Bg Room ${b + 1}`);
            await peerPage.getByRole('button', { name: 'Create room', exact: true }).click();
            await peerPage.waitForURL(/\/r\//);
            const bgId = new URL(peerPage.url()).pathname.split('/r/')[1]!;

            await hostCtx.setExtraHTTPHeaders({ 'X-Real-IP': '198.51.100.228' });
            await hostPage.goto(`${coord.origin}/r/${bgId}`);
            await hostPage.getByLabel('Your name', { exact: true }).fill('Leader');
            await hostPage.getByRole('button', { name: 'Ask to join', exact: true }).click();
            const admitBtn = peerPage.getByRole('button', { name: 'Admit', exact: true });
            await admitBtn.waitFor({ state: 'visible', timeout: 15_000 });
            await admitBtn.click();
            await hostPage.locator('mr-composer').waitFor({ timeout: 15_000 });

            await seedRoomHistory(hostPage, {
              roomId: bgId,
              roomTitle: `Bg Room ${b + 1}`,
              count: 500,
              mixedHeights: false,
            });
          }
        } finally {
          await peerCtx.close();
        }

        await hostCtx.setExtraHTTPHeaders({ 'X-Real-IP': '198.51.100.221' });
        await hostPage.goto(`${coord.origin}/r/${fgRoomId}`);
        await hostPage.waitForFunction(
          () => navigator.locks.query().then(q => q.held?.some(l => l.name === 'meshrooms-background') ?? false),
          null,
          { timeout: 15_000 }
        );
        await hostPage.waitForTimeout(3_000);

        const samples: WindowSample[] = [];
        for (let w = 0; w < 3; w++) {
          samples.push(await perf.measureWindow(5_000));
        }

        const busyMed = median(samples.map(s => s.mainThreadBusyPct));
        const cpuMed = samples.some(s => s.rendererCpuPct !== null)
          ? median(samples.filter(s => s.rendererCpuPct !== null).map(s => s.rendererCpuPct!))
          : null;
        const loafMed = median(samples.map(s => s.longAnimationFramesOver50ms));

        console.log(
          `[m4-perf] leader_10bg_relay_${relay ? 'on' : 'off'}: cpuPct=${String(cpuMed)} mainBusyPct=${busyMed.toFixed(3)} loaf50=${String(loafMed)}`
        );

        expect(busyMed).toBeLessThanOrEqual(2.0);
        if (cpuMed !== null) {
          expect(cpuMed).toBeLessThanOrEqual(2.0);
        }
        expect(loafMed).toBe(0);
      } finally {
        await perf.dispose();
        await hostCtx.close();
        await coord.stop();
      }
    }
  });
});
