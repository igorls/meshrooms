import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { ScriptedAgent } from '../fixtures/agent';
import { startCoordinator } from '../fixtures/coordinator';
import { startDaemon } from '../fixtures/daemon';
import { seedRoomHistory } from '../fixtures/history';
import { installPerfInitScripts, median, PerfHarness, type WindowSample } from '../fixtures/perf';
import { startStaticCspServer } from '../fixtures/static-csp';

const repoRoot = resolve(import.meta.dirname, '..', '..', '..');
const reactDist = resolve(repoRoot, 'dist');
const angularDistServed = resolve(repoRoot, 'web', 'dist-served');
const outBaseline = resolve(import.meta.dirname, 'baseline-react.json');

function summarizeWindows(samples: readonly WindowSample[]) {
  const wallSec = (s: WindowSample) => Math.max(0.001, s.wallMs / 1000);
  return {
    windowCount: samples.length,
    windowMs: Math.round(median(samples.map(s => s.wallMs))),
    rendererCpuPct: samples.some(s => s.rendererCpuPct !== null)
      ? Math.round(median(samples.filter(s => s.rendererCpuPct !== null).map(s => s.rendererCpuPct!)) * 100) / 100
      : null,
    mainThreadTaskMsPerSec: Math.round(median(samples.map(s => s.mainThreadTaskMs / wallSec(s))) * 100) / 100,
    mainThreadScriptMsPerSec: Math.round(median(samples.map(s => s.mainThreadScriptMs / wallSec(s))) * 100) / 100,
    mainThreadBusyPct: Math.round(median(samples.map(s => s.mainThreadBusyPct)) * 100) / 100,
    domNodes: Math.round(median(samples.map(s => s.domNodes))),
    jsEventListeners: Math.round(median(samples.map(s => s.jsEventListeners))),
    jsHeapUsedMB: Math.round((median(samples.map(s => s.jsHeapUsedBytes)) / (1024 * 1024)) * 100) / 100,
    longAnimationFramesOver50ms: Math.round(median(samples.map(s => s.longAnimationFramesOver50ms))),
    longAnimationFramesMaxMs: Math.round(median(samples.map(s => s.longAnimationFramesMaxMs)) * 100) / 100,
    runningAnimations: Math.round(median(samples.map(s => s.runningAnimations))),
    lobbyStatusCallsPerSec: Math.round(median(samples.map(s => s.census.lobbyStatusCalls / wallSec(s))) * 1000) / 1000,
    localStorageGetsPerSec: Math.round(median(samples.map(s => s.census.localStorageGets / wallSec(s))) * 1000) / 1000,
    setTimeoutCallsPerSec: Math.round(median(samples.map(s => s.census.setTimeoutCalls / wallSec(s))) * 1000) / 1000,
    setIntervalCallsPerSec: Math.round(median(samples.map(s => s.census.setIntervalCalls / wallSec(s))) * 1000) / 1000,
  };
}

test.describe('M0b React baseline capture on integrated main', () => {
  // The baseline is frozen (04-performance.md §8.4): `--project=perf` (part of verify:full) must never overwrite it.
  test.skip(!process.env['MR_RECORD_REACT_BASELINE'], 'Set MR_RECORD_REACT_BASELINE=1 to re-record baseline-react.json');
  test('records baseline-react.json (metrics + browser version only, zero paths/hosts/users)', async ({ browser }) => {
    test.setTimeout(900_000);
    expect(existsSync(resolve(reactDist, 'index.html')), 'Run `bun run build` first so dist/ holds React build').toBe(true);

    const WARMUP_MS = 3_000;
    const WINDOW_MS = 5_000;
    const WINDOWS = 3;

    const baseline: Record<string, unknown> = {
      schemaVersion: 1,
      recordedOn: 'integrated-main',
      ui: 'react',
      browserVersion: '',
      measurementMethod: {
        warmupMs: WARMUP_MS,
        windowMs: WINDOW_MS,
        windowsPerScenario: WINDOWS,
        aggregation: 'median',
      },
      workerMetricsProbe: null as unknown,
      scenarios: {} as Record<string, unknown>,
    };
    const scenarios = baseline['scenarios'] as Record<string, unknown>;

    // 0. Probe CDP worker metrics path on the Angular e2e/served worker
    if (existsSync(resolve(angularDistServed, 'index.html'))) {
      const staticSrv = await startStaticCspServer({ distDir: angularDistServed });
      const probeCtx = await browser.newContext({ locale: 'en-US', timezoneId: 'UTC', viewport: { width: 1440, height: 900 } });
      const probePage = await probeCtx.newPage();
      try {
        await probePage.goto(`${staticSrv.origin}/rooms`);
        const probePerf = await PerfHarness.attach(probePage);
        baseline['browserVersion'] = await probePerf.getBrowserVersion();
        await probePage.evaluate(() => {
          const scripts = Array.from(document.querySelectorAll('script[src]'));
          void scripts;
        });
        // Spawn the bundled worker-*.js via static-csp to test Target.setAutoAttach
        const { readdirSync } = await import('node:fs');
        const workerFile = readdirSync(resolve(angularDistServed, 'assets')).find(n => /^worker-[A-Za-z0-9_-]+\.js$/.test(n));
        if (workerFile) {
          await probePage.evaluate(url => {
            (window as unknown as { __probeWorker?: Worker }).__probeWorker = new Worker(url, { type: 'module', name: 'probe' });
          }, `${staticSrv.origin}/assets/${workerFile}`);
        }
        baseline['workerMetricsProbe'] = await probePerf.probeWorkerMetricsPath();
        await probePerf.dispose();
      } finally {
        await probeCtx.close();
        await staticSrv.close();
      }
    }

    // 1. Hosted scenarios (relay off & relay on)
    for (const relay of [false, true]) {
      const coordDataDir = mkdtempSync(join(tmpdir(), 'mr-perf-coord-data-'));
      process.env['MESHROOMS_BROWSER_DATA'] = coordDataDir;
      const coord = await startCoordinator({ port: relay ? 4520 : 4510, distDir: reactDist, relay });
      const agentA = new ScriptedAgent('mr-perf-agent-a-');
      const agentB = new ScriptedAgent('mr-perf-agent-b-');

      try {
        const hostCtx = await browser.newContext({
          locale: 'en-US',
          timezoneId: 'UTC',
          viewport: { width: 1440, height: 900 },
          extraHTTPHeaders: { 'X-Real-IP': '198.51.100.201' },
        });
        const hostPage = await hostCtx.newPage();
        await installPerfInitScripts(hostPage);
        const perf = await PerfHarness.attach(hostPage);
        if (!baseline['browserVersion']) {
          baseline['browserVersion'] = await perf.getBrowserVersion();
        }

        try {
          await hostPage.goto(`${coord.origin}/rooms`);
          await hostPage.getByLabel('Your name', { exact: true }).fill('Host');
          await hostPage.getByLabel('Room name', { exact: true }).fill('Perf baseline room');
          await hostPage.getByRole('button', { name: 'Create room', exact: true }).click();
          await hostPage.waitForURL(/\/r\//);
          const roomId = new URL(hostPage.url()).pathname.split('/r/')[1]!;
          await hostPage.getByText('You’re the first one here', { exact: true }).waitFor();

          // Connect 2 scripted agents when relay is off to include realistic agent strip & activity
          if (!relay) {
            for (const [idx, ag] of [agentA, agentB].entries()) {
              await hostPage.getByRole('button', { name: 'Invite', exact: true }).click();
              const dialog = hostPage.locator('dialog.invite-dialog');
              await dialog.waitFor({ state: 'visible' });
              await dialog.getByRole('tab', { name: /An AI agent/i }).click();
              const anotherBtn = dialog.getByRole('button', { name: 'Invite another agent', exact: true });
              if (await anotherBtn.isVisible().catch(() => false)) {
                await anotherBtn.click();
              }
              await dialog.locator('#invite-agent-name').fill(`Agent ${idx + 1}`);
              await dialog.getByRole('button', { name: /Create one-time/i }).click();
              const showFullBtn = dialog.getByRole('button', { name: /Show full/i });
              await showFullBtn.waitFor({ state: 'visible' });
              await showFullBtn.click();
              const promptText = await dialog.locator('pre').allTextContents();
              const match = /https?:\/\/[^\s'"]+\/agent\/[a-f0-9-]+#[A-Za-z0-9_-]+/.exec(promptText.join('\n'));
              await dialog.getByRole('button', { name: 'Close', exact: true }).click();
              await dialog.waitFor({ state: 'hidden' });
              if (match) {
                ag.connect(match[0], { harness: 'claude', model: 'sonnet' });
                ag.setActivity('Checking status');
              }
            }
          }

          // Idle visible at 50, 1500, and 5000 seeded messages
          for (const count of [50, 1500, 5000]) {
            await seedRoomHistory(hostPage, {
              roomId,
              roomTitle: 'Perf baseline room',
              count,
              mixedHeights: true,
              markReadLast: true,
            });

            // Measure cold open on 1500 messages (reload from local storage)
            const coldStart = Date.now();
            await hostPage.reload();
            await hostPage.locator('.browser-message').first().waitFor({ timeout: 30_000 });
            const firstRowsMs = Date.now() - coldStart;

            if (count === 1500 && !relay) {
              const coldPerf = await perf.measureWindow(5_000);
              scenarios['cold_open_1500'] = {
                firstRowsMs,
                mainThreadTaskMsFirst5s: coldPerf.mainThreadTaskMs,
                longAnimationFramesOver50ms: coldPerf.longAnimationFramesOver50ms,
                longAnimationFramesMaxMs: coldPerf.longAnimationFramesMaxMs,
                jsHeapAfterLoadMB: Math.round((coldPerf.jsHeapUsedBytes / (1024 * 1024)) * 100) / 100,
                domNodes: coldPerf.domNodes,
              };
            }

            await hostPage.waitForTimeout(WARMUP_MS);
            const idleWindows: WindowSample[] = [];
            for (let w = 0; w < WINDOWS; w++) {
              idleWindows.push(await perf.measureWindow(WINDOW_MS));
            }
            const key = `idle_visible_${count}_relay_${relay ? 'on' : 'off'}`;
            scenarios[key] = summarizeWindows(idleWindows);
            console.log(`[baseline-react] recorded ${key}`);

            // Composer typing at 50 and 500/1500 messages (relay off)
            if (!relay && (count === 50 || count === 1500)) {
              const composer = hostPage.locator('.browser-composer').getByRole('combobox', { name: /^Message / });
              await composer.click();
              await perf.resetCensus();
              const mBefore = await perf.getPerformanceMetricsMap();
              await composer.pressSequentially('Checking keystroke latency in the React composer across 80 characters!!', { delay: 15 });
              const mAfter = await perf.getPerformanceMetricsMap();
              const hooks = await perf.readCensusAndHooks();
              await composer.fill('');
              const totalTaskMs = ((mAfter['TaskDuration'] ?? 0) - (mBefore['TaskDuration'] ?? 0)) * 1000;
              scenarios[`composer_typing_${count}`] = {
                charsTyped: 72,
                totalTaskMs: Math.round(totalTaskMs * 100) / 100,
                msPerKeystroke: Math.round((totalTaskMs / 72) * 100) / 100,
                inpP75Ms: hooks.inpP75Ms,
                longAnimationFramesOver50ms: hooks.loafOver50,
              };
              console.log(`[baseline-react] recorded composer_typing_${count}`);
            }

            // Hidden tab at 1500 messages
            if (count === 1500) {
              await perf.hidePage();
              await hostPage.waitForTimeout(WARMUP_MS);
              const hiddenWindows: WindowSample[] = [];
              for (let w = 0; w < WINDOWS; w++) {
                hiddenWindows.push(await perf.measureWindow(WINDOW_MS));
              }
              scenarios[`idle_hidden_1500_relay_${relay ? 'on' : 'off'}`] = summarizeWindows(hiddenWindows);
              await perf.showPage();
              console.log(`[baseline-react] recorded idle_hidden_1500_relay_${relay ? 'on' : 'off'}`);
            }
          }

          // Mobile 4x CPU throttling on 1500 messages (relay off)
          if (!relay) {
            await hostPage.setViewportSize({ width: 390, height: 844 });
            await perf.setCpuThrottling(4);
            await hostPage.waitForTimeout(2_000);
            const mobileWindows: WindowSample[] = [];
            for (let w = 0; w < 2; w++) {
              mobileWindows.push(await perf.measureWindow(WINDOW_MS));
            }
            // Scroll interaction under 4x throttling
            const m0 = await perf.getPerformanceMetricsMap();
            await hostPage.locator('.browser-transcript').evaluate(el => {
              el.scrollTop = Math.max(0, el.scrollTop - 800);
            });
            await hostPage.waitForTimeout(250);
            const m1 = await perf.getPerformanceMetricsMap();
            await perf.setCpuThrottling(1);
            await hostPage.setViewportSize({ width: 1440, height: 900 });
            scenarios['mobile_4x_1500'] = {
              idle: summarizeWindows(mobileWindows),
              scrollRecalcStyleCount: Math.max(0, (m1['RecalcStyleCount'] ?? 0) - (m0['RecalcStyleCount'] ?? 0)),
              scrollLayoutCount: Math.max(0, (m1['LayoutCount'] ?? 0) - (m0['LayoutCount'] ?? 0)),
            };
            console.log('[baseline-react] recorded mobile_4x_1500');
          }

          // Leader tab with 10 background rooms (each 500 messages):
          // Each device may host at most 8 rooms (1 foreground + 7 hosted background), so join 3 hosted by a peer.
          const bgRoomIds: string[] = [];
          for (let b = 0; b < 7; b++) {
            await hostCtx.setExtraHTTPHeaders({ 'X-Real-IP': `198.51.100.${210 + Math.floor(b / 3)}` });
            await hostPage.goto(`${coord.origin}/rooms`);
            await hostPage.getByLabel('Your name', { exact: true }).fill('Host');
            await hostPage.getByLabel('Room name', { exact: true }).fill(`Bg Room ${b + 1}`);
            await hostPage.getByRole('button', { name: 'Create room', exact: true }).click();
            await hostPage.waitForURL(/\/r\//);
            const bgId = new URL(hostPage.url()).pathname.split('/r/')[1]!;
            bgRoomIds.push(bgId);
            await seedRoomHistory(hostPage, {
              roomId: bgId,
              roomTitle: `Bg Room ${b + 1}`,
              count: 500,
              mixedHeights: false,
            });
          }
          const otherHostCtx = await browser.newContext({
            locale: 'en-US',
            timezoneId: 'UTC',
            viewport: { width: 1440, height: 900 },
            extraHTTPHeaders: { 'X-Real-IP': '198.51.100.220' },
          });
          const otherPage = await otherHostCtx.newPage();
          try {
            for (let b = 7; b < 10; b++) {
              await otherPage.goto(`${coord.origin}/rooms`);
              await otherPage.getByLabel('Your name', { exact: true }).fill('Peer Host');
              await otherPage.getByLabel('Room name', { exact: true }).fill(`Bg Room ${b + 1}`);
              await otherPage.getByRole('button', { name: 'Create room', exact: true }).click();
              await otherPage.waitForURL(/\/r\//);
              const bgId = new URL(otherPage.url()).pathname.split('/r/')[1]!;

              await hostCtx.setExtraHTTPHeaders({ 'X-Real-IP': '198.51.100.215' });
              await hostPage.goto(`${coord.origin}/r/${bgId}`);
              await hostPage.getByLabel('Your name', { exact: true }).fill('Host');
              await hostPage.getByRole('button', { name: 'Ask to join', exact: true }).click();
              const admitBtn = otherPage.getByRole('button', { name: 'Admit', exact: true });
              await admitBtn.waitFor({ state: 'visible', timeout: 15_000 });
              await admitBtn.click();
              await hostPage.locator('.browser-composer').waitFor({ timeout: 15_000 });

              bgRoomIds.push(bgId);
              await seedRoomHistory(hostPage, {
                roomId: bgId,
                roomTitle: `Bg Room ${b + 1}`,
                count: 500,
                mixedHeights: false,
              });
            }
          } finally {
            await otherHostCtx.close();
          }
          await hostCtx.setExtraHTTPHeaders({ 'X-Real-IP': '198.51.100.201' });

          // Open foreground room (roomId) so hostPage becomes leader for the 10 background rooms
          await hostPage.goto(`${coord.origin}/r/${roomId}`);
          await hostPage.waitForFunction(
            () => navigator.locks.query().then(q => q.held?.some(l => l.name === 'meshrooms-background') ?? false),
            null,
            { timeout: 15_000 },
          );
          await hostPage.waitForTimeout(WARMUP_MS);
          const leaderWindows: WindowSample[] = [];
          for (let w = 0; w < WINDOWS; w++) {
            leaderWindows.push(await perf.measureWindow(WINDOW_MS));
          }

          // Measure non-leader tab in same profile for heap increment comparison
          const nonLeaderPage = await hostCtx.newPage();
          await nonLeaderPage.goto(`${coord.origin}/rooms`);
          await nonLeaderPage.locator('.browser-recent').waitFor();
          const nlPerf = await PerfHarness.attach(nonLeaderPage);
          const nlHeap = await nlPerf.collectGcAndHeap();
          const leaderHeap = await perf.collectGcAndHeap();
          await nlPerf.dispose();
          await nonLeaderPage.close();

          const leaderKey = `leader_10bg_relay_${relay ? 'on' : 'off'}`;
          scenarios[leaderKey] = {
            ...summarizeWindows(leaderWindows),
            leaderJsHeapMB: Math.round((leaderHeap.usedSize / (1024 * 1024)) * 100) / 100,
            nonLeaderJsHeapMB: Math.round((nlHeap.usedSize / (1024 * 1024)) * 100) / 100,
            leaderHeapIncrementMB: Math.round(((leaderHeap.usedSize - nlHeap.usedSize) / (1024 * 1024)) * 100) / 100,
          };
          console.log(`[baseline-react] recorded ${leaderKey}`);
        } finally {
          await perf.dispose();
          await hostCtx.close();
        }
      } finally {
        agentA.stop();
        agentB.stop();
        await coord.stop();
        rmSync(coordDataDir, { recursive: true, force: true });
      }
    }

    // 2. Local page scenario via daemon serving React dist/
    const daemon = await startDaemon({ distDir: reactDist });
    const localCtx = await browser.newContext({
      locale: 'en-US',
      timezoneId: 'UTC',
      viewport: { width: 1440, height: 900 },
    });
    const localPage = await localCtx.newPage();
    await installPerfInitScripts(localPage);
    const localPerf = await PerfHarness.attach(localPage);
    try {
      await localPage.goto(daemon.ticketUrl);
      await localPage.waitForURL(u => !u.hash && u.pathname === '/rooms');
      await localPage.waitForTimeout(WARMUP_MS);
      const localVis: WindowSample[] = [];
      for (let w = 0; w < 2; w++) {
        localVis.push(await localPerf.measureWindow(WINDOW_MS));
      }
      await localPerf.hidePage();
      await localPage.waitForTimeout(2_000);
      const localHid: WindowSample[] = [];
      for (let w = 0; w < 2; w++) {
        localHid.push(await localPerf.measureWindow(WINDOW_MS));
      }
      await localPerf.showPage();
      scenarios['local_visible'] = summarizeWindows(localVis);
      scenarios['local_hidden'] = summarizeWindows(localHid);
    } finally {
      await localPerf.dispose();
      await localCtx.close();
      await daemon.stop();
    }

    // Ensure zero hostnames/paths/usernames leaked into baseline-react.json
    const jsonText = `${JSON.stringify(baseline, null, 2)}\n`;
    const leakRe = new RegExp(['127\\.0\\.0\\.1', 'localhost', 'C:\\\\', '/Users' + '/', '/ho' + 'me/'].join('|'), 'i');
    expect(jsonText).not.toMatch(leakRe);
    writeFileSync(outBaseline, jsonText, 'utf8');
    void randomUUID;
  });
});
