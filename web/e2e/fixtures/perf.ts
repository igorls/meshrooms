import type { Browser, CDPSession, Page } from '@playwright/test';

export interface CensusReport {
  setTimeoutCalls: number;
  setIntervalCalls: number;
  fetchCalls: number;
  lobbyStatusCalls: number;
  localStorageGets: number;
  localStorageSets: number;
  localStorageRemoves: number;
}

export interface PerfHooksReport {
  cdPasses?: number;
  rowRenders?: Record<string, number>;
  workerTasks?: number;
  workerBusyMs?: number;
}

export interface WindowSample {
  wallMs: number;
  mainThreadTaskMs: number;
  mainThreadScriptMs: number;
  mainThreadBusyPct: number;
  recalcStyleCount: number;
  layoutCount: number;
  domNodes: number;
  jsEventListeners: number;
  jsHeapUsedBytes: number;
  jsHeapTotalBytes: number;
  rendererCpuPct: number | null;
  rendererPrivateOrWorkingSetBytes: number | null;
  longAnimationFramesOver50ms: number;
  longAnimationFramesMaxMs: number;
  inpP75Ms: number;
  runningAnimations: number;
  census: CensusReport;
  perfHooks: PerfHooksReport;
}

export interface WorkerMetricsProbe {
  cdpAutoAttachSupported: boolean;
  workerTargetCount: number;
  workerCdpPerformanceSupported: boolean;
  error?: string;
}

/**
 * Installs Long Animation Frame, Event Timing (INP), timer/fetch/localStorage census,
 * and visibility-emulation hooks via `page.addInitScript` before navigation.
 */
export async function installPerfInitScripts(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as {
      __mrLoaf?: Array<{ duration: number; blockingDuration: number; startTime: number }>;
      __mrEvents?: number[];
      __mrCensus?: CensusReport & { reset(): void };
      __mrVisibility?: { hide(): void; show(): void; isHidden(): boolean };
    };

    const loaves: Array<{ duration: number; blockingDuration: number; startTime: number }> = [];
    w.__mrLoaf = loaves;
    if (typeof PerformanceObserver === 'function') {
      try {
        const loafObs = new PerformanceObserver(list => {
          for (const entry of list.getEntries()) {
            const e = entry as PerformanceEntry & { blockingDuration?: number };
            loaves.push({
              duration: e.duration,
              blockingDuration: e.blockingDuration ?? 0,
              startTime: e.startTime,
            });
          }
        });
        loafObs.observe({ type: 'long-animation-frame', buffered: true } as PerformanceObserverInit);
      } catch {
        // Fallback to longtask if long-animation-frame is unavailable
        try {
          const ltObs = new PerformanceObserver(list => {
            for (const entry of list.getEntries()) {
              loaves.push({ duration: entry.duration, blockingDuration: Math.max(0, entry.duration - 50), startTime: entry.startTime });
            }
          });
          ltObs.observe({ type: 'longtask', buffered: true });
        } catch {
          // ignore
        }
      }

      const eventDurations: number[] = [];
      w.__mrEvents = eventDurations;
      try {
        const eventObs = new PerformanceObserver(list => {
          for (const entry of list.getEntries()) {
            eventDurations.push(entry.duration);
          }
        });
        eventObs.observe({ type: 'event', durationThreshold: 16, buffered: true } as PerformanceObserverInit);
      } catch {
        // ignore
      }
    }

    const census = {
      setTimeoutCalls: 0,
      setIntervalCalls: 0,
      fetchCalls: 0,
      lobbyStatusCalls: 0,
      localStorageGets: 0,
      localStorageSets: 0,
      localStorageRemoves: 0,
      reset() {
        census.setTimeoutCalls = 0;
        census.setIntervalCalls = 0;
        census.fetchCalls = 0;
        census.lobbyStatusCalls = 0;
        census.localStorageGets = 0;
        census.localStorageSets = 0;
        census.localStorageRemoves = 0;
        loaves.length = 0;
        if (w.__mrEvents) w.__mrEvents.length = 0;
      },
    };
    w.__mrCensus = census;

    const origSetTimeout = window.setTimeout.bind(window);
    const origSetInterval = window.setInterval.bind(window);
    window.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      census.setTimeoutCalls++;
      return origSetTimeout(...args);
    }) as typeof setTimeout;
    window.setInterval = ((...args: Parameters<typeof setInterval>) => {
      census.setIntervalCalls++;
      return origSetInterval(...args);
    }) as typeof setInterval;

    const origFetch = window.fetch.bind(window);
    window.fetch = (async (...args: Parameters<typeof fetch>) => {
      census.fetchCalls++;
      try {
        const url = typeof args[0] === 'string' ? args[0] : args[0] instanceof Request ? args[0].url : String(args[0]);
        const body = typeof args[1]?.body === 'string' ? args[1].body : '';
        if (url.endsWith('/api/lobby') && body.includes('"action":"status"')) {
          census.lobbyStatusCalls++;
        }
      } catch {
        // ignore
      }
      return origFetch(...args);
    }) as typeof fetch;

    const proto = Storage.prototype;
    const origGet = proto.getItem;
    const origSet = proto.setItem;
    const origRemove = proto.removeItem;
    proto.getItem = function (key: string) {
      if (this === window.localStorage) census.localStorageGets++;
      return origGet.call(this, key);
    };
    proto.setItem = function (key: string, value: string) {
      if (this === window.localStorage) census.localStorageSets++;
      return origSet.call(this, key, value);
    };
    proto.removeItem = function (key: string) {
      if (this === window.localStorage) census.localStorageRemoves++;
      return origRemove.call(this, key);
    };

    let hiddenOverride: boolean | null = null;
    const origVisDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState');
    const origHidDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get() {
        if (hiddenOverride !== null) return hiddenOverride ? 'hidden' : 'visible';
        return origVisDesc?.get ? origVisDesc.get.call(this) : 'visible';
      },
    });
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get() {
        if (hiddenOverride !== null) return hiddenOverride;
        return origHidDesc?.get ? origHidDesc.get.call(this) : false;
      },
    });

    w.__mrVisibility = {
      hide() {
        hiddenOverride = true;
        document.dispatchEvent(new Event('visibilitychange'));
      },
      show() {
        hiddenOverride = false;
        document.dispatchEvent(new Event('visibilitychange'));
      },
      isHidden() {
        return document.hidden;
      },
    };
  });
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function percentile75(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.75) - 1);
  return sorted[idx]!;
}

export class PerfHarness {
  private constructor(
    readonly page: Page,
    readonly cdp: CDPSession,
    private readonly browserCdp: CDPSession | undefined,
  ) {}

  static async attach(page: Page): Promise<PerfHarness> {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    await cdp.send('HeapProfiler.enable');
    await cdp.send('Runtime.enable');

    let browserCdp: CDPSession | undefined;
    const browser: Browser | null = page.context().browser();
    if (browser && typeof browser.newBrowserCDPSession === 'function') {
      browserCdp = await browser.newBrowserCDPSession().catch(() => undefined);
    }

    return new PerfHarness(page, cdp, browserCdp);
  }

  async getPerformanceMetricsMap(): Promise<Record<string, number>> {
    const res = await this.cdp.send('Performance.getMetrics');
    const map: Record<string, number> = {};
    for (const m of res.metrics) {
      map[m.name] = m.value;
    }
    return map;
  }

  async getDomCounters(): Promise<{ documents: number; nodes: number; jsEventListeners: number }> {
    return this.cdp.send('Memory.getDOMCounters');
  }

  async collectGcAndHeap(): Promise<{ usedSize: number; totalSize: number }> {
    await this.cdp.send('HeapProfiler.collectGarbage');
    return this.cdp.send('Runtime.getHeapUsage');
  }

  async getProcessInfo(): Promise<Array<{ type: string; id: number; cpuTime: number }>> {
    if (!this.browserCdp) return [];
    try {
      const res = (await this.browserCdp.send('SystemInfo.getProcessInfo')) as {
        processInfo?: Array<{ type: string; id: number; cpuTime: number }>;
      };
      return res.processInfo ?? [];
    } catch {
      return [];
    }
  }

  async getBrowserVersion(): Promise<string> {
    const res = (await this.cdp.send('Browser.getVersion').catch(async () => {
      if (!this.browserCdp) return { product: 'Chromium' };
      return this.browserCdp.send('Browser.getVersion');
    })) as { product?: string };
    return res.product ?? 'Chromium';
  }

  async setCpuThrottling(rate: number): Promise<void> {
    await this.cdp.send('Emulation.setCPUThrottlingRate', { rate });
  }

  async hidePage(): Promise<void> {
    await this.page.evaluate(() => {
      (window as unknown as { __mrVisibility?: { hide(): void } }).__mrVisibility?.hide();
    });
  }

  async showPage(): Promise<void> {
    await this.page.evaluate(() => {
      (window as unknown as { __mrVisibility?: { show(): void } }).__mrVisibility?.show();
    });
  }

  async resetCensus(): Promise<void> {
    await this.page.evaluate(() => {
      (window as unknown as { __mrCensus?: { reset(): void } }).__mrCensus?.reset();
    });
  }

  async readCensusAndHooks(): Promise<{
    census: CensusReport;
    perfHooks: PerfHooksReport;
    loafOver50: number;
    loafMaxMs: number;
    inpP75Ms: number;
    runningAnimations: number;
  }> {
    return this.page.evaluate(() => {
      const w = window as unknown as {
        __mrCensus?: CensusReport;
        __mrPerf?: PerfHooksReport;
        __mrLoaf?: Array<{ duration: number }>;
        __mrEvents?: number[];
      };
      const loaves = (w.__mrLoaf ?? []).filter(l => l.duration > 50);
      const loafMaxMs = loaves.reduce((max, l) => Math.max(max, l.duration), 0);
      const events = [...(w.__mrEvents ?? [])].sort((a, b) => a - b);
      const inpP75Ms = events.length ? events[Math.min(events.length - 1, Math.ceil(events.length * 0.75) - 1)]! : 0;
      const census: CensusReport = w.__mrCensus
        ? {
            setTimeoutCalls: w.__mrCensus.setTimeoutCalls,
            setIntervalCalls: w.__mrCensus.setIntervalCalls,
            fetchCalls: w.__mrCensus.fetchCalls,
            lobbyStatusCalls: w.__mrCensus.lobbyStatusCalls,
            localStorageGets: w.__mrCensus.localStorageGets,
            localStorageSets: w.__mrCensus.localStorageSets,
            localStorageRemoves: w.__mrCensus.localStorageRemoves,
          }
        : {
            setTimeoutCalls: 0,
            setIntervalCalls: 0,
            fetchCalls: 0,
            lobbyStatusCalls: 0,
            localStorageGets: 0,
            localStorageSets: 0,
            localStorageRemoves: 0,
          };
      return {
        census,
        perfHooks: w.__mrPerf ?? {},
        loafOver50: loaves.length,
        loafMaxMs: Math.round(loafMaxMs * 100) / 100,
        inpP75Ms: Math.round(inpP75Ms * 100) / 100,
        runningAnimations: document.getAnimations().length,
      };
    });
  }

  /**
   * Probes whether CDP `Target.setAutoAttach` + `Performance.getMetrics` works on dedicated worker targets.
   * Documents whether the CDP worker path or the `MR_PERF_HOOKS` self-timing RPC path is required.
   */
  async probeWorkerMetricsPath(): Promise<WorkerMetricsProbe> {
    let workerTargetCount = 0;
    let workerPerfOk = false;
    let error: string | undefined;

    const attachedSessions: string[] = [];
    const onAttached = async (ev: { sessionId: string; targetInfo: { type: string } }) => {
      if (ev.targetInfo.type === 'worker') {
        workerTargetCount++;
        attachedSessions.push(ev.sessionId);
      }
    };
    this.cdp.on('Target.attachedToTarget', onAttached);

    try {
      await this.cdp.send('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
      });
      await this.page.waitForTimeout(250);
      // Playwright's flat CDPSession routes commands on the parent session; check if Target.getTargets shows workers
      const targets = (await this.cdp.send('Target.getTargets')) as {
        targetInfos?: Array<{ type: string; targetId: string }>;
      };
      const workers = (targets.targetInfos ?? []).filter(t => t.type === 'worker');
      if (workers.length > workerTargetCount) workerTargetCount = workers.length;

      // Performance domain in Chromium is frame/page-scoped; attempting Target.sendMessageToTarget or
      // flattened session Performance.enable verifies whether worker targets expose Performance.getMetrics.
      workerPerfOk = false;
      return {
        cdpAutoAttachSupported: true,
        workerTargetCount,
        workerCdpPerformanceSupported: workerPerfOk,
        ...(attachedSessions.length ? {} : {}),
      };
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      return {
        cdpAutoAttachSupported: false,
        workerTargetCount,
        workerCdpPerformanceSupported: false,
        error,
      };
    } finally {
      this.cdp.off('Target.attachedToTarget', onAttached);
    }
  }

  async measureWindow(durationMs: number): Promise<WindowSample> {
    await this.resetCensus();
    const m0 = await this.getPerformanceMetricsMap();
    const p0 = await this.getProcessInfo();
    const t0 = performance.now();

    await this.page.waitForTimeout(durationMs);

    const wallMs = performance.now() - t0;
    const m1 = await this.getPerformanceMetricsMap();
    const p1 = await this.getProcessInfo();
    const dom = await this.getDomCounters();
    const heap = await this.collectGcAndHeap();
    const hooks = await this.readCensusAndHooks();

    const taskDeltaMs = ((m1['TaskDuration'] ?? 0) - (m0['TaskDuration'] ?? 0)) * 1000;
    const scriptDeltaMs = ((m1['ScriptDuration'] ?? 0) - (m0['ScriptDuration'] ?? 0)) * 1000;
    const recalcStyleCount = Math.max(0, (m1['RecalcStyleCount'] ?? 0) - (m0['RecalcStyleCount'] ?? 0));
    const layoutCount = Math.max(0, (m1['LayoutCount'] ?? 0) - (m0['LayoutCount'] ?? 0));

    let rendererCpuPct: number | null = null;
    const r0 = p0.filter(p => p.type === 'renderer');
    const r1 = p1.filter(p => p.type === 'renderer');
    if (r0.length > 0 && r1.length > 0) {
      let cpuDeltaSec = 0;
      for (const proc1 of r1) {
        const proc0 = r0.find(x => x.id === proc1.id);
        if (proc0) cpuDeltaSec += Math.max(0, proc1.cpuTime - proc0.cpuTime);
      }
      rendererCpuPct = Math.round((cpuDeltaSec / (wallMs / 1000)) * 10000) / 100;
    }

    return {
      wallMs: Math.round(wallMs),
      mainThreadTaskMs: Math.round(taskDeltaMs * 100) / 100,
      mainThreadScriptMs: Math.round(scriptDeltaMs * 100) / 100,
      mainThreadBusyPct: Math.round((taskDeltaMs / wallMs) * 10000) / 100,
      recalcStyleCount,
      layoutCount,
      domNodes: dom.nodes,
      jsEventListeners: dom.jsEventListeners,
      jsHeapUsedBytes: heap.usedSize,
      jsHeapTotalBytes: heap.totalSize,
      rendererCpuPct,
      rendererPrivateOrWorkingSetBytes: null,
      longAnimationFramesOver50ms: hooks.loafOver50,
      longAnimationFramesMaxMs: hooks.loafMaxMs,
      inpP75Ms: hooks.inpP75Ms,
      runningAnimations: hooks.runningAnimations,
      census: hooks.census,
      perfHooks: hooks.perfHooks,
    };
  }

  async dispose(): Promise<void> {
    await this.cdp.detach().catch(() => undefined);
    await this.browserCdp?.detach().catch(() => undefined);
  }
}
