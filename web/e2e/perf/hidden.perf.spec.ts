import { expect, test } from '@playwright/test';
import { ScriptedAgent } from '../fixtures/agent';
import { startCoordinator } from '../fixtures/coordinator';
import { seedRoomHistory } from '../fixtures/history';
import { agentLinkFromPage, createRoomFromPage, inviteAgentFromPage } from '../fixtures/page-agents';
import { installPerfInitScripts, median, PerfHarness, type WindowSample } from '../fixtures/perf';
import { TranscriptPage } from '../pages/transcript.page';

test.describe('M4 hidden-tab performance budget (<= 0.3% CPU, 0 polls, live title) @perf', () => {
  test('meets <= 0.3% main-thread/renderer CPU while hidden with relay off and relay on', async ({
    browser,
  }) => {
    test.setTimeout(240_000);

    for (const relay of [false, true]) {
      const coord = await startCoordinator({ port: relay ? 4542 : 4541, relay });
      const agent = new ScriptedAgent('mr-hidden-perf-');
      const ctx = await browser.newContext({
        locale: 'en-US',
        timezoneId: 'UTC',
        viewport: { width: 1440, height: 900 },
        extraHTTPHeaders: { 'X-Real-IP': '198.51.100.211' },
      });
      const page = await ctx.newPage();
      await installPerfInitScripts(page);
      const perf = await PerfHarness.attach(page);

      try {
        // The page hosts the room and makes both agent links from its invite dialog (each carries its secret): one
        // agent connects, the other link stays unused, as an agent that never came online.
        const title = `Hidden ${relay ? 'Relay' : 'Direct'}`;
        const roomId = await createRoomFromPage(page, coord.origin, 'Observer', title);
        await inviteAgentFromPage(page, agent, 'OnlineBot', { harness: 'codex', model: 'gpt-5' });
        await agentLinkFromPage(page, 'OfflineBot');
        const transcript = new TranscriptPage(page);

        await seedRoomHistory(page, {
          roomId,
          roomTitle: title,
          count: 1500,
          mixedHeights: true,
          markReadLast: true,
        });
        await page.reload();
        await expect(transcript.messageRows().first()).toBeVisible({ timeout: 20_000 });

        await perf.hidePage();
        // Wait past peers.connecting() 10s offer window when relay is off so C16 switches to BACKGROUND_POLL_MS (10s).
        await page.waitForTimeout(relay ? 3_000 : 11_000);

        const samples: WindowSample[] = [];
        for (let w = 0; w < 3; w++) {
          samples.push(await perf.measureWindow(5_000));
        }

        const busyMed = median(samples.map(s => s.mainThreadBusyPct));
        const cpuMed = samples.some(s => s.rendererCpuPct !== null)
          ? median(samples.filter(s => s.rendererCpuPct !== null).map(s => s.rendererCpuPct!))
          : null;
        const loafMed = median(samples.map(s => s.longAnimationFramesOver50ms));
        const totalPolls = samples.reduce((sum, s) => sum + s.census.lobbyStatusCalls, 0);
        const pollsPerSec = totalPolls / (samples.reduce((sum, s) => sum + s.wallMs, 0) / 1000);

        console.log(
          `[m4-perf] hidden_1500_relay_${relay ? 'on' : 'off'}: cpuPct=${String(cpuMed)} mainBusyPct=${busyMed.toFixed(3)} polls=${String(totalPolls)} (${pollsPerSec.toFixed(3)}/s) loaf50=${String(loafMed)}`
        );

        expect(busyMed).toBeLessThanOrEqual(0.3);
        if (cpuMed !== null) {
          expect(cpuMed).toBeLessThanOrEqual(0.3);
        }
        expect(loafMed).toBe(0);
        if (relay) {
          expect(totalPolls).toBe(0);
        } else {
          // C16: without status push, hidden tab polls at BACKGROUND_POLL_MS (10s => <= 0.12/s, max ~2 across 15s).
          expect(pollsPerSec).toBeLessThanOrEqual(0.15);
        }

        // Pending message arrival while hidden updates tab title within 1.1s on relay push (or within BACKGROUND_POLL_MS without push).
        if (relay) {
          agent.send('Hidden title check @Observer');
          await expect
            .poll(async () => page.title(), { timeout: 1_500 })
            .toMatch(/^\(1\)/);
        }

        await perf.showPage();
      } finally {
        agent.stop();
        await perf.dispose();
        await ctx.close();
        await coord.stop();
      }
    }
  });
});
