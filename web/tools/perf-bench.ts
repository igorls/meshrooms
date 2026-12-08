#!/usr/bin/env bun
/**
 * `bun run web:perf`: the web app's performance budgets, kept out of the unit gate (`bun run web:test`), where a timing
 * assertion measured how loaded the machine was as much as the code.
 *
 * Runs the `*.perf.spec.ts` files (`ng run web:test-perf`: one worker, nothing else running beside a measurement),
 * prints each metric against its budget, writes test-results/perf/perf-bench.json, and on GitHub Actions adds a table
 * to the job summary. Exits non-zero when a budget fails.
 *
 *   bun run web:perf                            one run
 *   bun run web:perf -- --runs=5                five runs; the report shows each, the exit code is the worst
 *   bun run web:perf -- --runs=5 --update-baseline
 *                                               stores the median of the runs as the new baseline
 *                                               (src/app/data-plane/in-thread-data-plane.perf-baseline.json)
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

interface PerfReport {
  readonly calibrationMs: number;
  readonly metrics: Record<string, number>;
  readonly budgets: Record<string, number>;
}

const webRoot = resolve(import.meta.dir, '..');
const baselinePath = join(webRoot, 'src', 'app', 'data-plane', 'in-thread-data-plane.perf-baseline.json');
const outDir = join(webRoot, 'test-results', 'perf');
const MARK = '[perf-bench] ';

const args = process.argv.slice(2);
const runs = Math.max(1, Number(/^--runs=(\d+)$/.exec(args.find(a => a.startsWith('--runs=')) ?? '')?.[1] ?? 1));
const updateBaseline = args.includes('--update-baseline');

/**
 * Runs the perf specs once, echoing their output, and returns the exit code, the reports they printed, and whether the
 * test runner got as far as reporting a result.
 */
async function runOnce(): Promise<{ code: number; reports: PerfReport[]; ranTests: boolean }> {
  const child = Bun.spawn(['bun', 'run', 'ng', 'run', 'web:test-perf', '--watch=false'], {
    cwd: webRoot,
    stdout: 'pipe',
    stderr: 'inherit',
  });
  const reports: PerfReport[] = [];
  let ranTests = false;
  let pending = '';
  const decoder = new TextDecoder();
  for await (const chunk of child.stdout) {
    const text = decoder.decode(chunk, { stream: true });
    process.stdout.write(text);
    pending += text;
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) {
      if (line.includes('Test Files')) ranTests = true;
      const at = line.indexOf(MARK);
      if (at >= 0) reports.push(JSON.parse(line.slice(at + MARK.length)) as PerfReport);
    }
  }
  return { code: await child.exited, reports, ranTests };
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const fmt = (ms: number): string => ms.toFixed(2);

function table(reports: readonly PerfReport[]): string {
  const metrics = Object.keys(reports[0]?.metrics ?? {});
  const head = ['metric', ...reports.map((_, i) => `run ${String(i + 1)} ms (budget)`)];
  const rows = metrics.map(metric => [
    metric,
    ...reports.map(r => {
      const value = r.metrics[metric];
      const budget = r.budgets[metric];
      return `${fmt(value)} (${fmt(budget)})${value > budget ? ' over' : ''}`;
    }),
  ]);
  rows.push(['calibration', ...reports.map(r => fmt(r.calibrationMs))]);
  return [head, head.map(() => '---'), ...rows].map(cells => `| ${cells.join(' | ')} |`).join('\n');
}

const all: PerfReport[] = [];
/** Runs whose test runner stopped before it measured anything, and were run again. */
const rerun: string[] = [];
let worst = 0;
for (let i = 0; i < runs; i++) {
  let { code, reports, ranTests } = await runOnce();
  if (code !== 0 && !ranTests) {
    // The runner stopped before the spec measured anything (seen now and then on Windows, with no message): that says
    // nothing about the code, so run it once more, and say so in the summary.
    rerun.push(`run ${String(i + 1)}: the test runner exited with code ${String(code)} before measuring; it ran again`);
    console.error(`perf-bench: ${rerun.at(-1)!}.`);
    ({ code, reports, ranTests } = await runOnce());
  }
  worst = Math.max(worst, code);
  if (reports.length === 0) {
    console.error('perf-bench: the perf specs printed no report.');
    worst = Math.max(worst, 1);
  }
  all.push(...reports);
}

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'perf-bench.json'), `${JSON.stringify({ runs: all }, null, 2)}\n`);

const summary = [
  '### Web performance budgets',
  '',
  'Each metric is its second-fastest warm sample, in ms. The budget in brackets is 3x the stored baseline, scaled by this run\'s calibration workload (at least 1 ms). The fixed ceilings (16 ms per function, 10 ms search, 32 ms ingest) and the sub-quadratic scaling check are asserted in in-thread-data-plane.perf.spec.ts and fail the run as well.',
  '',
  all.length ? table(all) : '_No report: the perf run failed before measuring._',
  '',
  ...(rerun.length ? ['Runs started again:', '', ...rerun.map(line => `- ${line}`), ''] : []),
  worst === 0 ? 'All budgets held.' : 'A budget failed (or the run did): see the log.',
  '',
].join('\n');
console.log(`\n${summary}`);
if (process.env['GITHUB_STEP_SUMMARY']) appendFileSync(process.env['GITHUB_STEP_SUMMARY'], summary);

if (updateBaseline) {
  if (all.length === 0) {
    console.error('perf-bench: no report to take a baseline from.');
    process.exit(1);
  }
  // The median of the runs' ratios to their calibration, put back in the median calibration's milliseconds.
  const calibrationMs = median(all.map(r => r.calibrationMs));
  const metrics = Object.fromEntries(
    Object.keys(all[0].metrics).map(metric => [
      metric,
      Number((median(all.map(r => r.metrics[metric] / r.calibrationMs)) * calibrationMs).toFixed(3)),
    ])
  );
  writeFileSync(baselinePath, `${JSON.stringify({ calibrationMs: Number(calibrationMs.toFixed(3)), metrics }, null, 2)}\n`);
  console.log(`perf-bench: baseline written from ${String(all.length)} run(s) to ${baselinePath}`);
  process.exit(0);
}

process.exit(worst);
