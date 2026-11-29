import { expect, test } from '../fixtures/test';
import { startDaemon } from '../fixtures/daemon';
import { installPerfInitScripts, median, PerfHarness, type WindowSample } from '../fixtures/perf';
import { RoomPageObject } from '../pages/room.page';
import { RoomsHomePage } from '../pages/rooms-home.page';

test.describe('M4 local daemon page performance budget (<= 1.0% visible, <= 0.3% hidden) @perf', () => {
  test('meets local page visible <= 1.0% and hidden <= 0.3% CPU with local agents poll', async ({
    browser,
    coordinator,
  }) => {
    test.setTimeout(180_000);
    const daemon = await startDaemon({ roomService: coordinator.origin });
    const ctx = await browser.newContext({
      locale: 'en-US',
      timezoneId: 'UTC',
      viewport: { width: 1440, height: 900 },
    });
    const page = await ctx.newPage();
    await installPerfInitScripts(page);
    const perf = await PerfHarness.attach(page);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);

    try {
      await page.goto(daemon.ticketUrl);
      await page.waitForURL(u => !u.hash && u.pathname === '/rooms');
      await home.createRoom('LocalHost', 'Local Perf Room');
      await expect(room.title()).toHaveText('Local Perf Room');
      await room.openDetails();
      await expect(page.locator('mr-local-agents')).toBeVisible();

      await page.waitForTimeout(3_000);
      const visibleSamples: WindowSample[] = [];
      for (let w = 0; w < 3; w++) {
        visibleSamples.push(await perf.measureWindow(5_000));
      }

      await perf.hidePage();
      await page.waitForTimeout(4_000);
      const hiddenSamples: WindowSample[] = [];
      for (let w = 0; w < 3; w++) {
        hiddenSamples.push(await perf.measureWindow(6_000));
      }
      await perf.showPage();

      const visBusyMed = median(visibleSamples.map(s => s.mainThreadBusyPct));
      const visCpuMed = visibleSamples.some(s => s.rendererCpuPct !== null)
        ? median(visibleSamples.filter(s => s.rendererCpuPct !== null).map(s => s.rendererCpuPct!))
        : null;
      const hidBusyMed = median(hiddenSamples.map(s => s.mainThreadBusyPct));
      const hidCpuMed = hiddenSamples.some(s => s.rendererCpuPct !== null)
        ? median(hiddenSamples.filter(s => s.rendererCpuPct !== null).map(s => s.rendererCpuPct!))
        : null;

      console.log(
        `[m4-perf] local: visible(cpu=${String(visCpuMed)} busy=${visBusyMed.toFixed(3)}) hidden(cpu=${String(hidCpuMed)} busy=${hidBusyMed.toFixed(3)})`
      );

      expect(visBusyMed).toBeLessThanOrEqual(1.0);
      if (visCpuMed !== null) {
        expect(visCpuMed).toBeLessThanOrEqual(1.0);
      }
      expect(hidBusyMed).toBeLessThanOrEqual(0.3);
      if (hidCpuMed !== null) {
        expect(hidCpuMed).toBeLessThanOrEqual(0.3);
      }
    } finally {
      await perf.dispose();
      await ctx.close();
      await daemon.stop();
    }
  });
});
