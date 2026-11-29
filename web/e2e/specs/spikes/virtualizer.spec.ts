import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { attachGuards } from '../../fixtures/guards';
import { PerfHarness } from '../../fixtures/perf';
import { startStaticCspServer } from '../../fixtures/static-csp';
import { buildAngularSpikeApp } from './spike-builder';

function buildVirtualizerSpikeSource(): Record<string, string> {
  return {
    'main.ts': `
      import {
        Component,
        ElementRef,
        afterNextRender,
        afterRenderEffect,
        computed,
        effect,
        signal,
        untracked,
        viewChild,
        viewChildren,
      } from '@angular/core';
      import { bootstrapApplication } from '@angular/platform-browser';
      import { defaultRangeExtractor, injectVirtualizer } from '@tanstack/angular-virtual';

      interface SpikeRow {
        key: string;
        index: number;
        kind: 'short' | 'multi' | 'code' | 'image';
        text: string;
        estimate: number;
      }

      function makeRows(total: number): SpikeRow[] {
        const out: SpikeRow[] = [];
        for (let i = 0; i < total; i++) {
          const mod = i % 4;
          if (mod === 0) {
            out.push({
              key: \`msg-\${i}\`,
              index: i,
              kind: 'short',
              text: \`Row \${i}: quick status check from member\`,
              estimate: 48,
            });
          } else if (mod === 1) {
            out.push({
              key: \`msg-\${i}\`,
              index: i,
              kind: 'multi',
              text: \`Row \${i}: multi-line message\\nLine two with details\\nLine three wrapping cleanly\`,
              estimate: 84,
            });
          } else if (mod === 2) {
            out.push({
              key: \`msg-\${i}\`,
              index: i,
              kind: 'code',
              text: \`Row \${i}:\\nconst n = \${i};\\nfunction f(x) { return x + n; }\`,
              estimate: 108,
            });
          } else {
            out.push({
              key: \`msg-\${i}\`,
              index: i,
              kind: 'image',
              text: \`Row \${i}: diagram attachment\`,
              estimate: 164,
            });
          }
        }
        return out;
      }

      const WINDOW_CAP = 600;
      const PAGE_SIZE = 200;

      // Realistic projected TimelineRowView weight (AST + mention segments + chips + reply preview)
      interface ProjectedRow extends SpikeRow {
        author: string;
        timeLabel: string;
        ast: Array<{ t: string; v: string }>;
        chips: Array<{ emoji: string; count: number }>;
      }

      function projectRow(r: SpikeRow): ProjectedRow {
        return {
          ...r,
          author: \`Member \${r.index % 5}\`,
          timeLabel: '12:00',
          ast: [
            { t: 'text', v: r.text },
            { t: 'mention', v: '@Host' },
          ],
          chips: r.index % 5 === 0 ? [{ emoji: '👍', count: 2 }] : [],
        };
      }

      const RAW_ROWS = makeRows(5000);

      @Component({
        selector: 'mr-root',
        template: \`
          <main class="spike-shell">
            <header class="spike-bar">
              <h1>Virtualizer Spike</h1>
              <span data-testid="mode">{{ boundedMode() ? 'bounded-600' : 'unbounded-5000' }}</span>
              <span data-testid="phase">{{ phaseMode() }}</span>
              <span data-testid="window-range">{{ windowStart() }}..{{ windowEnd() }} ({{ visibleRows().length }})</span>
              <span data-testid="unread">{{ newerUnread() }}</span>
              <span data-testid="at-end">{{ atLiveEnd() ? 'live' : 'detached' }}</span>
            </header>
            <section
              #scroller
              class="spike-scroller"
              role="log"
              aria-label="Conversation"
              tabindex="0"
            >
              <div class="spike-inner" [style.height.px]="v.getTotalSize()">
                @for (item of v.getVirtualItems(); track item.key) {
                  @let row = visibleRows()[item.index];
                  @if (row) {
                    <article
                      #rowEl
                      [attr.data-index]="item.index"
                      [attr.data-key]="row.key"
                      [attr.data-testid]="'row-' + row.key"
                      class="spike-row"
                      [class.is-code]="row.kind === 'code'"
                      [class.is-image]="row.kind === 'image'"
                      [style.transform]="'translateY(' + item.start + 'px)'"
                    >
                      <div class="row-head"><strong>Member</strong><span>#{{ row.index }}</span></div>
                      <p class="row-body">{{ row.text }}</p>
                      @if (row.kind === 'image') {
                        <div class="row-img"></div>
                      }
                    </article>
                  }
                }
              </div>
            </section>
          </main>
        \`,
      })
      class VirtualizerSpikeApp {
        private readonly scroller = viewChild.required<ElementRef<HTMLElement>>('scroller');
        private readonly rowEls = viewChildren<ElementRef<HTMLElement>>('rowEl');

        protected readonly boundedMode = signal(true);
        protected readonly phaseMode = signal<'read' | 'mixedReadWrite'>('mixedReadWrite');
        protected readonly windowStart = signal(5000 - WINDOW_CAP);
        protected readonly windowEnd = signal(5000);
        protected readonly appendedRows = signal<SpikeRow[]>([]);
        protected readonly newerUnread = signal(0);
        protected readonly pinnedIndex = signal<number | null>(null);
        protected readonly ng0600Errors = signal<string[]>([]);

        protected readonly allRows = computed(() => [...RAW_ROWS, ...this.appendedRows()]);
        protected readonly atLiveEnd = computed(() => !this.boundedMode() || this.windowEnd() >= this.allRows().length);
        protected readonly visibleRows = computed<ProjectedRow[]>(() => {
          const all = this.allRows();
          const slice = this.boundedMode() ? all.slice(this.windowStart(), this.windowEnd()) : all;
          return slice.map(projectRow);
        });

        protected readonly v = injectVirtualizer<HTMLElement, HTMLElement>(() => {
          const rows = this.visibleRows();
          const pinned = this.pinnedIndex();
          const atEnd = this.atLiveEnd();
          return {
            scrollElement: this.scroller().nativeElement,
            count: rows.length,
            getItemKey: i => rows[i]!.key,
            estimateSize: i => rows[i]!.estimate,
            anchorTo: 'end',
            followOnAppend: atEnd ? 'auto' : false,
            scrollEndThreshold: 80,
            overscan: 8,
            useApplicationRefTick: false,
            rangeExtractor: range => {
              const idxs = defaultRangeExtractor(range);
              if (pinned !== null && pinned >= 0 && pinned < rows.length && !idxs.includes(pinned)) {
                idxs.push(pinned);
                idxs.sort((a, b) => a - b);
              }
              return idxs;
            },
          };
        });

        // Exercise both afterRenderEffect phases; Spike checks both!
        private readonly measureRead = afterRenderEffect({
          read: () => {
            if (this.phaseMode() !== 'read') return;
            for (const r of this.rowEls()) {
              this.v.measureElement(r.nativeElement);
            }
          },
        });

        private readonly measureMixed = afterRenderEffect({
          mixedReadWrite: () => {
            if (this.phaseMode() !== 'mixedReadWrite') return;
            for (const r of this.rowEls()) {
              this.v.measureElement(r.nativeElement);
            }
          },
        });

        constructor() {
          afterNextRender(() => {
            this.v.scrollToEnd({ behavior: 'auto' });
          });

          // Expose imperative test harness on window for Playwright spike assertions
          effect(() => {
            // Read virtualizer signals inside an effect (never inside computed!)
            void this.v.range();
            void this.v.getTotalSize();
          });

          const api = {
            setBounded: (bounded: boolean) => {
              this.boundedMode.set(bounded);
              if (bounded) {
                const total = this.allRows().length;
                this.windowStart.set(Math.max(0, total - WINDOW_CAP));
                this.windowEnd.set(total);
              }
            },
            setPhase: (phase: 'read' | 'mixedReadWrite') => {
              this.phaseMode.set(phase);
            },
            getState: () => ({
              bounded: this.boundedMode(),
              phase: this.phaseMode(),
              windowStart: this.windowStart(),
              windowEnd: this.windowEnd(),
              visibleCount: this.visibleRows().length,
              totalSize: this.v.getTotalSize(),
              virtualItems: this.v.getVirtualItems().length,
              scrollOffset: this.v.scrollOffset(),
              isAtEnd: this.v.isAtEnd(80),
              atLiveEnd: this.atLiveEnd(),
              newerUnread: this.newerUnread(),
              measurementsCount: this.v.measurementsCache().length,
              scrollTop: this.scroller().nativeElement.scrollTop,
              scrollHeight: this.scroller().nativeElement.scrollHeight,
              clientHeight: this.scroller().nativeElement.clientHeight,
            }),
            scrollToIndex: (index: number, align: 'start' | 'center' | 'end' | 'auto' = 'start') => {
              this.v.scrollToIndex(index, { align, behavior: 'auto' });
            },
            scrollToEnd: () => {
              this.v.scrollToEnd({ behavior: 'auto' });
            },
            prependOlderPage: () => {
              const curStart = this.windowStart();
              const nextStart = Math.max(0, curStart - PAGE_SIZE);
              const nextEnd = Math.min(this.allRows().length, nextStart + WINDOW_CAP);
              this.windowStart.set(nextStart);
              this.windowEnd.set(nextEnd);
              return { nextStart, nextEnd };
            },
            jumpToKey: (targetKey: string) => {
              const all = this.allRows();
              const globalIdx = all.findIndex(r => r.key === targetKey);
              if (globalIdx < 0) return -1;
              if (this.boundedMode()) {
                const half = Math.floor(WINDOW_CAP / 2);
                const start = Math.max(0, Math.min(all.length - WINDOW_CAP, globalIdx - half));
                const end = Math.min(all.length, start + WINDOW_CAP);
                this.windowStart.set(start);
                this.windowEnd.set(end);
                const localIdx = globalIdx - start;
                this.pinnedIndex.set(localIdx);
                queueMicrotask(() => this.v.scrollToIndex(localIdx, { align: 'center', behavior: 'auto' }));
                return localIdx;
              }
              this.pinnedIndex.set(globalIdx);
              this.v.scrollToIndex(globalIdx, { align: 'center', behavior: 'auto' });
              return globalIdx;
            },
            receiveOtherMessage: (text: string) => {
              const nextIdx = this.allRows().length;
              const nextRow: SpikeRow = {
                key: \`msg-\${nextIdx}\`,
                index: nextIdx,
                kind: 'short',
                text,
                estimate: 48,
              };
              this.appendedRows.update(list => [...list, nextRow]);
              if (this.atLiveEnd()) {
                this.windowEnd.set(nextIdx + 1);
                this.windowStart.set(Math.max(0, nextIdx + 1 - WINDOW_CAP));
              } else {
                this.newerUnread.update(n => n + 1);
              }
              return nextRow.key;
            },
            jumpToLatest: () => {
              const total = this.allRows().length;
              this.windowStart.set(Math.max(0, total - WINDOW_CAP));
              this.windowEnd.set(total);
              this.newerUnread.set(0);
              this.pinnedIndex.set(null);
              queueMicrotask(() => this.v.scrollToEnd({ behavior: 'auto' }));
            },
          };

          (window as unknown as { __mrVirtualSpike?: typeof api }).__mrVirtualSpike = api;
        }
      }

      bootstrapApplication(VirtualizerSpikeApp).catch(err => console.error(err));
    `,
  };
}

const SPIKE_CSS = `
  html, body { margin: 0; height: 100%; font-family: sans-serif; }
  .spike-shell { display: flex; flex-direction: column; height: 100vh; }
  .spike-bar { display: flex; gap: 12px; align-items: center; padding: 8px 12px; border-bottom: 1px solid #cbd5e1; font-size: 13px; }
  .spike-bar h1 { margin: 0; font-size: 15px; }
  .spike-scroller { position: relative; flex: 1; overflow-y: auto; overflow-anchor: none; }
  .spike-inner { position: relative; width: 100%; }
  .spike-row { position: absolute; top: 0; left: 0; right: 0; padding: 8px 16px; border-bottom: 1px solid #e2e8f0; box-sizing: border-box; }
  .row-head { display: flex; gap: 8px; font-size: 12px; }
  .row-body { margin: 4px 0 0; white-space: pre-wrap; font-size: 14px; line-height: 1.45; }
  .row-img { aspect-ratio: 16 / 9; width: 180px; background: #cbd5e1; }
`;

let builtSpike: ReturnType<typeof buildAngularSpikeApp> | undefined;

test.describe('M0b 5,000-row TanStack Virtual zoneless spike @cross @mobile', () => {
  test.beforeAll(() => {
    builtSpike = buildAngularSpikeApp({
      name: 'virtualizer',
      files: buildVirtualizerSpikeSource(),
      stylesCss: SPIKE_CSS,
    });
  });

  test.afterAll(() => {
    builtSpike?.cleanup();
    builtSpike = undefined;
  });

  test('verifies bounded 600 vs 5000 window, prepend drift <3px, jump, detached send, NG0600, and afterRenderEffect phases', async ({ page, browserName }) => {
    test.setTimeout(90_000);
    const srv = await startStaticCspServer({ distDir: builtSpike!.servedDir });
    const consoleErrors: string[] = [];
    page.on('console', msg => {
      if (msg.type() === 'error') {
        const txt = msg.text();
        if (!/interactive-widget/i.test(txt)) consoleErrors.push(txt);
      }
    });
    page.on('pageerror', err => consoleErrors.push(err.message));

    try {
      const guards = await attachGuards(page, srv.origin, {
        allowConsoleErrors: [/interactive-widget/i],
      });
      await page.goto(`${srv.origin}/`);
      await expect(page.getByRole('heading', { name: 'Virtualizer Spike' })).toBeVisible();
      await page.waitForTimeout(300);

      // Helper to read state
      const getState = () =>
        page.evaluate(() =>
          (window as unknown as {
            __mrVirtualSpike: {
              getState(): {
                bounded: boolean;
                phase: string;
                windowStart: number;
                windowEnd: number;
                visibleCount: number;
                totalSize: number;
                virtualItems: number;
                scrollOffset: number | null;
                isAtEnd: boolean;
                atLiveEnd: boolean;
                newerUnread: number;
                measurementsCount: number;
                scrollTop: number;
                scrollHeight: number;
                clientHeight: number;
              };
            };
          }).__mrVirtualSpike.getState(),
        );

      const initial = await getState();
      expect(initial.bounded).toBe(true);
      expect(initial.visibleCount).toBe(600);
      expect(initial.isAtEnd).toBe(true);

      // 1. Measure DOM nodes & heap on Chromium for bounded-600 vs unbounded-5000
      let boundedMetrics: { domNodes: number; jsHeapUsedMB: number } | null = null;
      let unboundedMetrics: { domNodes: number; jsHeapUsedMB: number } | null = null;
      if (browserName === 'chromium') {
        const perf = await PerfHarness.attach(page);
        const dom600 = await perf.getDomCounters();
        const heap600 = await perf.collectGcAndHeap();
        boundedMetrics = {
          domNodes: dom600.nodes,
          jsHeapUsedMB: Math.round((heap600.usedSize / (1024 * 1024)) * 100) / 100,
        };

        await page.evaluate(() => {
          (window as unknown as { __mrVirtualSpike: { setBounded(b: boolean): void; scrollToEnd(): void } }).__mrVirtualSpike.setBounded(false);
          (window as unknown as { __mrVirtualSpike: { scrollToEnd(): void } }).__mrVirtualSpike.scrollToEnd();
        });
        await page.waitForTimeout(400);
        const dom5000 = await perf.getDomCounters();
        const heap5000 = await perf.collectGcAndHeap();
        unboundedMetrics = {
          domNodes: dom5000.nodes,
          jsHeapUsedMB: Math.round((heap5000.usedSize / (1024 * 1024)) * 100) / 100,
        };

        // Measure afterRenderEffect phase layout/recalc overhead: read vs mixedReadWrite across 5 scrolls
        const measurePhase = async (phase: 'read' | 'mixedReadWrite') => {
          await page.evaluate(p => {
            (window as unknown as { __mrVirtualSpike: { setPhase(x: 'read' | 'mixedReadWrite'): void } }).__mrVirtualSpike.setPhase(p);
          }, phase);
          const m0 = await perf.getPerformanceMetricsMap();
          for (const idx of [200, 1200, 2400, 3600, 4800]) {
            await page.evaluate(i => {
              (window as unknown as { __mrVirtualSpike: { scrollToIndex(n: number): void } }).__mrVirtualSpike.scrollToIndex(i);
            }, idx);
            await page.waitForTimeout(80);
          }
          const m1 = await perf.getPerformanceMetricsMap();
          return {
            phase,
            recalcStyleCount: Math.max(0, (m1['RecalcStyleCount'] ?? 0) - (m0['RecalcStyleCount'] ?? 0)),
            layoutCount: Math.max(0, (m1['LayoutCount'] ?? 0) - (m0['LayoutCount'] ?? 0)),
          };
        };
        const phaseReadStats = await measurePhase('read');
        const phaseMixedStats = await measurePhase('mixedReadWrite');
        (globalThis as unknown as { __mrPhaseStats?: unknown }).__mrPhaseStats = { phaseReadStats, phaseMixedStats };

        // Switch back to bounded-600 for the bounded-window lifecycle checks
        await page.evaluate(() => {
          (window as unknown as { __mrVirtualSpike: { setBounded(b: boolean): void; scrollToEnd(): void } }).__mrVirtualSpike.setBounded(true);
          (window as unknown as { __mrVirtualSpike: { scrollToEnd(): void } }).__mrVirtualSpike.scrollToEnd();
        });
        await page.waitForTimeout(300);
        await perf.dispose();
      }

      // 2. Scroll to top of current 600-row window, capture anchor row position, prepend 200 older rows + trim 200 from end
      await page.evaluate(() => {
        (window as unknown as { __mrVirtualSpike: { scrollToIndex(i: number, a?: string): void } }).__mrVirtualSpike.scrollToIndex(0, 'start');
      });
      await page.waitForTimeout(250);

      const anchorKey = 'msg-4402';
      const beforeTop = await page.locator(`[data-testid="row-${anchorKey}"]`).evaluate(el => el.getBoundingClientRect().top);

      await page.evaluate(() => {
        (window as unknown as { __mrVirtualSpike: { prependOlderPage(): unknown } }).__mrVirtualSpike.prependOlderPage();
      });
      await page.waitForTimeout(300);

      const afterPrepend = await getState();
      expect(afterPrepend.windowStart).toBe(4200);
      expect(afterPrepend.windowEnd).toBe(4800);
      expect(afterPrepend.atLiveEnd).toBe(false);

      const afterTop = await page.locator(`[data-testid="row-${anchorKey}"]`).evaluate(el => el.getBoundingClientRect().top);
      const prependDriftPx = Math.abs(afterTop - beforeTop);
      expect(prependDriftPx).toBeLessThan(3);

      // 3. Detached new message from another member -> increments newerUnread, preserves scrollTop
      const scrollBeforeMsg = (await getState()).scrollTop;
      await page.evaluate(() => {
        (window as unknown as { __mrVirtualSpike: { receiveOtherMessage(t: string): void } }).__mrVirtualSpike.receiveOtherMessage('Detached incoming message');
      });
      await page.waitForTimeout(200);
      const afterDetached = await getState();
      expect(afterDetached.newerUnread).toBe(1);
      expect(Math.abs(afterDetached.scrollTop - scrollBeforeMsg)).toBeLessThan(2);

      // 4. Jump to a key outside the current 600-row window (msg-1200)
      await page.evaluate(() => {
        (window as unknown as { __mrVirtualSpike: { jumpToKey(k: string): void } }).__mrVirtualSpike.jumpToKey('msg-1200');
      });
      await page.waitForTimeout(300);
      await expect(page.locator('[data-testid="row-msg-1200"]')).toBeVisible();

      // 5. Scroll 3,000 rows via Jump to latest -> returns to live end
      await page.evaluate(() => {
        (window as unknown as { __mrVirtualSpike: { jumpToLatest(): void } }).__mrVirtualSpike.jumpToLatest();
      });
      await page.waitForTimeout(300);
      const backAtEnd = await getState();
      expect(backAtEnd.atLiveEnd).toBe(true);
      expect(backAtEnd.newerUnread).toBe(0);
      expect(backAtEnd.isAtEnd).toBe(true);

      // 6. Test afterRenderEffect { read } phase as well
      await page.evaluate(() => {
        (window as unknown as { __mrVirtualSpike: { setPhase(p: 'read' | 'mixedReadWrite'): void; scrollToIndex(i: number): void } }).__mrVirtualSpike.setPhase('read');
        (window as unknown as { __mrVirtualSpike: { scrollToIndex(i: number): void } }).__mrVirtualSpike.scrollToIndex(400);
      });
      await page.waitForTimeout(250);
      const readPhaseState = await getState();
      expect(readPhaseState.measurementsCount).toBeGreaterThan(0);

      // Check zero NG0600 errors across both phases
      const ng0600 = consoleErrors.filter(e => e.includes('NG0600'));
      expect(ng0600).toEqual([]);
      expect(consoleErrors).toEqual([]);

      // Write measured telemetry for RESULTS.md collection
      const resultsDir = resolve(import.meta.dirname, '..', '..', '..', 'test-results');
      mkdirSync(resultsDir, { recursive: true });
      writeFileSync(
        join(resultsDir, `virtualizer-spike-${browserName}.json`),
        JSON.stringify(
          {
            browserName,
            boundedMetrics,
            unboundedMetrics,
            phaseComparison: (globalThis as unknown as { __mrPhaseStats?: unknown }).__mrPhaseStats ?? null,
            prependDriftPx: Math.round(prependDriftPx * 100) / 100,
            backAtEnd: {
              windowStart: backAtEnd.windowStart,
              windowEnd: backAtEnd.windowEnd,
              virtualItems: backAtEnd.virtualItems,
              isAtEnd: backAtEnd.isAtEnd,
            },
            ng0600Count: ng0600.length,
          },
          null,
          2,
        ),
        'utf8',
      );

      await guards.assertClean();
    } finally {
      await srv.close();
    }
  });
});
