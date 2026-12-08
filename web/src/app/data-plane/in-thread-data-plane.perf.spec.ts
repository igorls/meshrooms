/**
 * Performance budgets for the in-thread data plane, out of the unit gate (`bun run web:test`): they measure the machine
 * as much as the code, so they run in their own command, one spec at a time, `bun run web:perf` (tools/perf-bench.ts).
 *
 * Two kinds of check:
 * - the wall-clock ceilings the unit suite used to hold (moved here unchanged);
 * - a regression check against a stored baseline: each metric is divided by a fixed calibration workload timed in the
 *   same process, which cancels the machine's speed, and fails above 3x the baseline's ratio. The baseline is
 *   in-thread-data-plane.perf-baseline.json; `bun run web:perf -- --update-baseline` rewrites it from this run.
 */
import { describe, expect, it } from 'vitest';
import {
  ENTRY_FIXTURE,
  build5000Messages,
  makeFakeRoomSource,
  makeRoomStatus,
  makeSavedMessage,
} from './data-plane.contract';
import { InThreadDataPlane } from './in-thread-data-plane';
import baseline from './in-thread-data-plane.perf-baseline.json';
import { TimelineProjector, statusPartsOf } from './projection';
import { WINDOW_CAP } from './protocol.model';

const PERF_METRICS = [
  'ingest',
  'incremental',
  'searchLoaded',
  'projectSnapshot1k',
  'projectSnapshot5k',
  'materialize600',
  'forYou',
  'files',
] as const;
type PerfMetric = (typeof PERF_METRICS)[number];

/** How far over its baseline (both in units of the calibration workload) a metric may go before it fails. */
const REGRESSION_FACTOR = 3;
/** Below this many milliseconds a budget is timer noise, not a regression: no budget is set lower. */
const BUDGET_FLOOR_MS = 1;

/**
 * A fixed workload of the same kind as the code measured (objects, strings, a sort, JSON), but none of it: its time
 * tells how fast this machine runs right now. The fastest of several runs, like the metrics.
 */
function calibrate(): number {
  let fastest = Infinity;
  let checksum = 0;
  for (let run = 0; run < 9; run++) {
    const started = performance.now();
    const rows: { id: string; text: string; at: number }[] = [];
    for (let i = 0; i < 20_000; i++) {
      rows.push({ id: `row-${String((i * 7919) % 20_000).padStart(5, '0')}`, text: `Routine line ${String(i)} for @Alex`, at: i });
    }
    rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const row of rows) if (row.text.includes('@Alex') && row.at % 3 === 0) checksum++;
    checksum += (JSON.parse(JSON.stringify(rows.slice(0, 2_000))) as unknown[]).length;
    const elapsed = performance.now() - started;
    if (run >= 2) fastest = Math.min(fastest, elapsed);
  }
  expect(checksum).toBeGreaterThan(0);
  return fastest;
}

function budgetFor(metric: PerfMetric, calibrationMs: number): number {
  const ratio = baseline.metrics[metric] / baseline.calibrationMs;
  return Math.max(REGRESSION_FACTOR * ratio * calibrationMs, BUDGET_FLOOR_MS);
}

/** One line on stdout that tools/perf-bench.ts reads, publishes and, with --update-baseline, stores. */
function publishReport(measured: Record<PerfMetric, number>, calibrationMs: number): void {
  const report = {
    calibrationMs,
    metrics: measured,
    budgets: Object.fromEntries(PERF_METRICS.map(metric => [metric, budgetFor(metric, calibrationMs)])),
    baseline,
  };
  const out = (globalThis as { process?: { stdout?: { write(text: string): void } } }).process?.stdout;
  out?.write(`[perf-bench] ${JSON.stringify(report)}
`);
}

describe('In-thread data plane performance budgets (bun run web:perf)', () => {
  it('5,000-message projection, incremental update, searchLoaded and per-function costs stay within their ceilings and within 3x of the baseline', async () => {
    const msgs = build5000Messages();
    const members = [
      { id: 'm-self', name: 'Alex', role: 'human' as const },
      { id: 'm-agent-1', name: 'Scout', role: 'agent' as const, operatorId: 'm-self' },
      { id: 'm-agent-2', name: 'Planner', role: 'agent' as const, operatorId: 'm-self' },
    ];
    const status = makeRoomStatus({ members });
    const extra = makeSavedMessage({
      id: 'msg-05000',
      deviceId: 'dev-self',
      memberId: 'm-self',
      text: 'Incremental live message at 5000',
      at: msgs[msgs.length - 1].packet.body.at + 2000,
      seq: 5001,
    });
    const nextMsgs = [...msgs, extra];

    // Warm V8 TurboFan once on a throwaway plane before sampling steady-state 5,000-message timings
    const warmFake = makeFakeRoomSource({ isLocal: false });
    const warmPlane = new InThreadDataPlane(warmFake.source);
    await warmPlane.start(ENTRY_FIXTURE);
    await warmPlane.open('room-warm', {
      zoom: 'focused',
      expandedStacks: [],
      expandedFolds: [],
      viewerId: 'm-self',
    });
    warmFake.getEvents()?.status(status);
    warmFake.getEvents()?.messages(msgs, []);
    warmFake.getEvents()?.messages(nextMsgs, [], extra);
    await warmPlane.searchLoaded('room-warm', 'needle golden');
    await warmPlane.close('room-warm');

    // Measure steady-state 5,000-message performance across 5 warm InThreadDataPlane runs (after 2 warmup runs)
    // so parallel-worker OS preemption spikes do not skew the median.
    const projSamples: number[] = [];
    const incSamples: number[] = [];
    const searchSamples: number[] = [];
    let lastPlane!: InThreadDataPlane;
    let matches: Awaited<ReturnType<InThreadDataPlane['searchLoaded']>> = [];

    for (let run = 0; run < 7; run++) {
      const fake = makeFakeRoomSource({ isLocal: false });
      const plane = new InThreadDataPlane(fake.source);
      await plane.start(ENTRY_FIXTURE);
      await plane.open('room-1', {
        zoom: 'focused',
        expandedStacks: [],
        expandedFolds: [],
        viewerId: 'm-self',
      });
      fake.getEvents()?.status(status);

      const tProjStart = performance.now();
      fake.getEvents()?.messages(msgs, []);
      const projElapsed = performance.now() - tProjStart;

      const tIncStart = performance.now();
      fake.getEvents()?.messages(nextMsgs, [], extra);
      const incElapsed = performance.now() - tIncStart;

      const tSearchStart = performance.now();
      matches = await plane.searchLoaded('room-1', 'needle golden');
      const searchElapsed = performance.now() - tSearchStart;

      if (run >= 2) {
        projSamples.push(projElapsed);
        incSamples.push(incElapsed);
        searchSamples.push(searchElapsed);
      }

      if (run < 6) {
        await plane.close('room-1');
      } else {
        lastPlane = plane;
      }
    }

    // Use lower quartile (2nd-fastest warm sample) rather than median so OS scheduler preemption
    // during parallel 92-file Vitest runs does not skew steady-state timings, while still requiring
    // multiple fast warm runs (not a single fluke).
    const lowerQuartile = (arr: readonly number[]) => {
      const sorted = [...arr].sort((a, b) => a - b);
      return sorted[Math.min(1, sorted.length - 1)];
    };
    const projMs = lowerQuartile(projSamples);
    const incMs = lowerQuartile(incSamples);
    const searchMs = lowerQuartile(searchSamples);

    expect(matches).toHaveLength(1);
    expect(matches[0].messageId).toBe('msg-01234');

    // Jump to the out-of-window match at msg-01234
    const around = await lastPlane.page('room-1', { around: matches[0].key });
    expect(around.found).toBe(true);
    if (around.ops[0]?.op === 'reset') {
      expect(around.ops[0].rows.some(r => r.key === matches[0].key)).toBe(true);
    }
    await lastPlane.close('room-1');

    // Per-function 5,000-message micro-benchmarks (04-performance.md §2 C3: <= 8 ms isolated;
    // parallel CI ceiling <= 16 ms + CPU-speed-invariant sub-quadratic scaling check vs 1,000 msgs).
    const statusParts = statusPartsOf(status);
    const smallMsgs = msgs.slice(0, 1000);
    const fnProjSmallSamples: number[] = [];
    const fnProjSamples: number[] = [];
    const fnMatSamples: number[] = [];
    const fnForYouSamples: number[] = [];
    const fnFilesSamples: number[] = [];
    for (let run = 0; run < 10; run++) {
      await Promise.resolve();
      const p = new TimelineProjector();
      const tSmallA = performance.now();
      p.projectSnapshot({
        messages: smallMsgs,
        taskOps: [],
        decisionOps: [],
        status: statusParts,
        reactions: [],
        retractions: [],
        readPosition: undefined,
        view: { zoom: 'focused', expandedStacks: [], expandedFolds: [], viewerId: 'm-self' },
        hasOlder: false,
        loadingOlder: false,
        isLocal: false,
      });
      const tSmallB = performance.now();
      const tA = performance.now();
      const snap = p.projectSnapshot({
        messages: msgs,
        taskOps: [],
        decisionOps: [],
        status: statusParts,
        reactions: [],
        retractions: [],
        readPosition: undefined,
        view: { zoom: 'focused', expandedStacks: [], expandedFolds: [], viewerId: 'm-self' },
        hasOlder: false,
        loadingOlder: false,
        isLocal: false,
      });
      const tB = performance.now();
      snap.materialize(Math.max(0, snap.totalRows - WINDOW_CAP), snap.totalRows);
      const tC = performance.now();
      p.getMessagesForYou(msgs, [], members, 'm-self');
      const tD = performance.now();
      p.getSharedFiles(msgs, members);
      const tE = performance.now();
      // Skip 3 cold-JIT warmup runs when sampling 7 warm runs.
      if (run >= 3) {
        fnProjSmallSamples.push(tSmallB - tSmallA);
        fnProjSamples.push(tB - tA);
        fnMatSamples.push(tC - tB);
        fnForYouSamples.push(tD - tC);
        fnFilesSamples.push(tE - tD);
      }
    }

    const fnProjSmallMs = lowerQuartile(fnProjSmallSamples);
    const fnProjMs = lowerQuartile(fnProjSamples);
    const fnMatMs = lowerQuartile(fnMatSamples);
    const fnForYouMs = lowerQuartile(fnForYouSamples);
    const fnFilesMs = lowerQuartile(fnFilesSamples);

    const measured: Record<PerfMetric, number> = {
      ingest: projMs,
      incremental: incMs,
      searchLoaded: searchMs,
      projectSnapshot1k: fnProjSmallMs,
      projectSnapshot5k: fnProjMs,
      materialize600: fnMatMs,
      forYou: fnForYouMs,
      files: fnFilesMs,
    };
    const calibrationMs = calibrate();
    publishReport(measured, calibrationMs);

    // Wall-clock ceilings, as they stood in the unit suite (04-performance.md §2 C3).
    expect.soft(fnProjMs).toBeLessThanOrEqual(16);
    expect.soft(fnMatMs).toBeLessThanOrEqual(16);
    expect.soft(fnForYouMs).toBeLessThanOrEqual(16);
    expect.soft(fnFilesMs).toBeLessThanOrEqual(16);
    expect.soft(incMs).toBeLessThanOrEqual(16);
    expect.soft(searchMs).toBeLessThan(10);
    expect.soft(projMs).toBeLessThanOrEqual(32);
    // CPU-speed-invariant sub-quadratic check: 5x message count must scale well below 25x (O(N^2)).
    expect.soft(fnProjMs).toBeLessThanOrEqual(Math.max(fnProjSmallMs * 12, 4));

    // Against the stored baseline, in units of this machine's speed: a metric more than 3x its baseline fails.
    for (const metric of PERF_METRICS) {
      expect.soft(measured[metric], `${metric} vs baseline`).toBeLessThanOrEqual(budgetFor(metric, calibrationMs));
    }
  });
});
