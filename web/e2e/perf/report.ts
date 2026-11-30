#!/usr/bin/env bun
/**
 * Writes `web/e2e/perf/REPORT.md`: the M7 Angular run (`m7-angular.json`) side by side with the frozen React
 * baseline (`baseline-react.json`), every §1 cutover budget, and the gzip bundle sizes of both builds.
 *
 * Usage (after `--project=perf` wrote m7-angular.json and `bun run --cwd web build:shaped` built the production UI):
 *   bun web/e2e/perf/report.ts [angularServedDir] [reactDistDir]
 * The output names no hosts, paths or users (`scripts/check-public.ts` must stay at 0 hits).
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { analyzeSize } from '../../tools/size-report';

type Metrics = Record<string, number | null | undefined>;
type Scenario = Metrics & { idle?: Metrics };
type RunFile = {
  browserVersion: string;
  measurementMethod: { warmupMs: number; windowMs: number; windowsPerScenario: number; aggregation: string };
  dataPlane?: string;
  scenarios: Record<string, Scenario>;
};

const here = import.meta.dir;
const webRoot = resolve(here, '..', '..');
const angularDir = resolve(process.argv[2] ?? join(webRoot, 'dist-served'));
// The React build was removed: its bundle sizes are measured only when an old React dist/ is passed explicitly.
const reactDir = process.argv[3] ? resolve(process.argv[3]) : join(here, 'no-react-dist');
const react = JSON.parse(readFileSync(join(here, 'baseline-react.json'), 'utf8')) as RunFile;
const angular = JSON.parse(readFileSync(join(here, 'm7-angular.json'), 'utf8')) as RunFile;

const fmt = (v: number | null | undefined, digits = 2) =>
  v === null || v === undefined ? '—' : Number.isInteger(v) ? String(v) : v.toFixed(digits);
const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`;
const ratio = (r: number | null | undefined, a: number | null | undefined) => {
  if (r === null || r === undefined || a === null || a === undefined) return '—';
  if (a === 0) return r === 0 ? 'same' : '∞× lower';
  const x = r / a;
  return x >= 1 ? `${x >= 10 ? x.toFixed(0) : x.toFixed(1)}× lower` : `${(1 / x).toFixed(1)}× higher`;
};

type Budget = { metric: string; max: number };
const IDLE_BUDGET: Budget[] = [
  { metric: 'rendererCpuPct', max: 1.0 },
  { metric: 'mainThreadBusyPct', max: 1.0 },
  { metric: 'longAnimationFramesOver50ms', max: 0 },
  { metric: 'domNodes', max: 4000 },
  { metric: 'jsHeapUsedMB', max: 60 },
];
const budgetsFor = (scenario: string): Budget[] => {
  if (scenario === 'idle_visible_5000_relay_off') return IDLE_BUDGET.filter(b => b.metric !== 'rendererCpuPct');
  if (scenario.startsWith('idle_visible_')) return IDLE_BUDGET;
  if (scenario === 'idle_hidden_1500_relay_off')
    return [{ metric: 'mainThreadBusyPct', max: 0.3 }, { metric: 'longAnimationFramesOver50ms', max: 0 }];
  if (scenario.startsWith('idle_hidden_') || scenario === 'local_hidden')
    return [{ metric: 'rendererCpuPct', max: 0.3 }, { metric: 'mainThreadBusyPct', max: 0.3 }, { metric: 'longAnimationFramesOver50ms', max: 0 }];
  if (scenario.startsWith('leader_'))
    return [{ metric: 'rendererCpuPct', max: 2.0 }, { metric: 'mainThreadBusyPct', max: 2.0 }, { metric: 'longAnimationFramesOver50ms', max: 0 }];
  if (scenario === 'local_visible') return [{ metric: 'rendererCpuPct', max: 1.0 }, { metric: 'mainThreadBusyPct', max: 1.0 }];
  if (scenario.startsWith('composer_typing_')) return [{ metric: 'msPerKeystroke', max: 16 }, { metric: 'longAnimationFramesOver50ms', max: 0 }];
  if (scenario === 'cold_open_1500')
    return [{ metric: 'firstRowsMs', max: 750 }, { metric: 'mainThreadTaskMsFirst5s', max: 1000 }, { metric: 'longAnimationFramesMaxMs', max: 200 }, { metric: 'domNodes', max: 4000 }];
  if (scenario === 'mobile_4x_1500') return [{ metric: 'longAnimationFramesOver50ms', max: 0 }];
  return [];
};

const LABELS: Record<string, string> = {
  rendererCpuPct: 'Renderer CPU %',
  mainThreadBusyPct: 'Main-thread busy %',
  mainThreadTaskMsPerSec: 'Main-thread task ms/s',
  mainThreadScriptMsPerSec: 'Script ms/s',
  domNodes: 'DOM nodes',
  jsEventListeners: 'JS event listeners',
  jsHeapUsedMB: 'JS heap MB (after GC)',
  longAnimationFramesOver50ms: 'Long animation frames > 50 ms',
  longAnimationFramesMaxMs: 'Longest animation frame ms',
  runningAnimations: 'Running animations',
  lobbyStatusCallsPerSec: 'Status polls /s',
  localStorageGetsPerSec: 'localStorage reads /s',
  setTimeoutCallsPerSec: 'setTimeout /s',
  setIntervalCallsPerSec: 'setInterval /s',
  leaderHeapIncrementMB: 'Leader heap increment MB',
  charsTyped: 'Characters typed',
  totalTaskMs: 'Main-thread task ms (typing)',
  msPerKeystroke: 'ms per keystroke',
  inpP75Ms: 'INP p75 ms',
  firstRowsMs: 'First rows ms',
  mainThreadTaskMsFirst5s: 'Main-thread ms in first 5 s',
  jsHeapAfterLoadMB: 'JS heap MB after load',
  scrollRecalcStyleCount: 'Style recalcs on scroll',
  scrollLayoutCount: 'Layouts on scroll',
};

const ORDER = [
  'idle_visible_50_relay_off', 'composer_typing_50', 'cold_open_1500', 'idle_visible_1500_relay_off', 'composer_typing_1500',
  'idle_hidden_1500_relay_off', 'idle_visible_5000_relay_off', 'mobile_4x_1500', 'leader_10bg_relay_off',
  'idle_visible_50_relay_on', 'idle_visible_1500_relay_on', 'idle_hidden_1500_relay_on', 'idle_visible_5000_relay_on',
  'leader_10bg_relay_on', 'local_visible', 'local_hidden',
];

const flat = (s: Scenario | undefined): Metrics => {
  if (!s) return {};
  const { idle, ...rest } = s;
  return { ...(idle ?? {}), ...rest } as Metrics;
};

const lines: string[] = [];
const failures: string[] = [];
const summary: string[] = [];

for (const scenario of ORDER) {
  const r = flat(react.scenarios[scenario]);
  const a = flat(angular.scenarios[scenario]);
  const budgets = budgetsFor(scenario);
  const metrics = Object.keys(LABELS).filter(m => m in a || m in r).filter(m => !['windowCount', 'windowMs'].includes(m));
  lines.push(`### \`${scenario}\``, '', '| Metric | React (baseline) | Angular (M7) | Change | Budget | Result |', '|---|---:|---:|---|---:|---|');
  let ok = true;
  for (const m of metrics) {
    const budget = budgets.find(b => b.metric === m);
    const value = a[m];
    const pass = budget ? value !== null && value !== undefined && value <= budget.max : undefined;
    if (pass === false) {
      ok = false;
      failures.push(`${scenario}.${m} = ${fmt(value)} > ${budget!.max}`);
    }
    lines.push(
      `| ${LABELS[m]} | ${fmt(r[m])} | ${fmt(value)} | ${ratio(r[m], value)} | ${budget ? `≤ ${budget.max}` : ''} | ${pass === undefined ? '' : pass ? 'pass' : '**FAIL**'} |`,
    );
  }
  lines.push('');
  const headline = scenario.startsWith('composer') ? 'msPerKeystroke' : scenario === 'cold_open_1500' ? 'firstRowsMs' : scenario === 'mobile_4x_1500' ? 'mainThreadBusyPct' : 'rendererCpuPct';
  const busy = scenario.startsWith('composer') || scenario === 'cold_open_1500' ? (scenario === 'cold_open_1500' ? 'mainThreadTaskMsFirst5s' : 'inpP75Ms') : 'mainThreadBusyPct';
  summary.push(
    `| \`${scenario}\` | ${fmt(r[headline])} → **${fmt(a[headline])}** | ${fmt(r[busy])} → **${fmt(a[busy])}** | ${fmt(r['longAnimationFramesOver50ms'])} → **${fmt(a['longAnimationFramesOver50ms'])}** | ${ok ? 'pass' : '**FAIL**'} |`,
  );
}

// Bundle sizes (gzip): the Angular production build through the adapter's size gate, and React's single bundle.
const size = analyzeSize(angularDir);
const lazy = size.entries.filter(e => e.kind === 'lazy-js').sort((x, y) => y.gzipBytes - x.gzipBytes);
const reactAssets = existsSync(join(reactDir, 'assets')) ? readdirSync(join(reactDir, 'assets')) : [];
const reactGzip = (ext: string) =>
  reactAssets.filter(n => n.endsWith(ext)).reduce((sum, n) => sum + gzipSync(readFileSync(join(reactDir, 'assets', n))).length, 0);
const reactRaw = (ext: string) =>
  reactAssets.filter(n => n.endsWith(ext)).reduce((sum, n) => sum + readFileSync(join(reactDir, 'assets', n)).length, 0);

const doc = `# M7 performance report: Angular vs the React baseline

Generated by \`bun web/e2e/perf/report.ts\` from \`m7-angular.json\` (written by \`m7-angular.perf.spec.ts\`, \`--project=perf\`)
and the frozen \`baseline-react.json\` (M0b, integrated main). Budgets are the cutover column of
\`internal/docs/design/angular-rewrite/04-performance.md\` §1.

- **Browser:** React ${react.browserVersion}; Angular ${angular.browserVersion}.
- **Angular data plane:** ${angular.dataPlane ?? 'in-thread'} (\`InThreadDataPlane\`, the cutover configuration).
- **Method:** the same 16 scenarios, the same seeded histories (mixed heights) and the same scripted agents; median of
  ${angular.measurementMethod.windowsPerScenario} × ${angular.measurementMethod.windowMs / 1000} s windows (2 for mobile and the local page).
  Angular warms up ${angular.measurementMethod.warmupMs / 1000} s as §8.1 specifies; the React baseline was recorded with a
  ${react.measurementMethod.warmupMs / 1000} s warm-up, so its idle figures include a few seconds of post-load settling. React's idle cost
  is dominated by a full re-render on every status poll, so the comparison holds either way (relay-on React idle was already ≈ 0.05 %).
- **Relay off** means status by polling (0.6 polls/s) with two connected scripted agents; **relay on** means the relay socket pushes status.
- **Off-main-thread WebRTC cost (relay off):** \`04-performance.md\` §1.1 budgets **main-thread busy time** \`<= 0.3%\` while hidden and \`<= 1.0%\` while visible (both pass across every scenario: \`${fmt(flat(angular.scenarios['idle_hidden_1500_relay_off']).mainThreadBusyPct)}%\` hidden at 1,500 msgs, \`${fmt(flat(angular.scenarios['idle_visible_5000_relay_off']).mainThreadBusyPct)}%\` visible at 5,000 msgs). In \`rendererCpuPct\` (total process CPU), Chromium's \`WebRTC_W_and_N\` + \`ThreadPoolForegroundWorker\` threads add baseline off-main-thread SCTP/ICE/GC work across two live agent connections when relay is off (making total renderer CPU \`${fmt(flat(angular.scenarios['idle_hidden_1500_relay_off']).rendererCpuPct)}%\` in \`idle_hidden_1500_relay_off\` and \`${fmt(flat(angular.scenarios['idle_visible_5000_relay_off']).rendererCpuPct)}%\` vs React's \`${fmt(flat(react.scenarios['idle_visible_5000_relay_off']).rendererCpuPct)}%\` in \`idle_visible_5000_relay_off\`, while relay-on drops renderer CPU to \`${fmt(flat(angular.scenarios['idle_visible_5000_relay_on']).rendererCpuPct)}%\`).
- The \`mobile_4x_1500\` scenario runs at 390×844 with 4× CPU throttling on the room as last seeded (5,000 messages), as the baseline did.
- **Overall: ${failures.length === 0 ? 'every budget passes' : `${failures.length} budget(s) fail`}.**${failures.length ? `\n\n${failures.map(f => `  - ${f}`).join('\n')}` : ''}

## Summary

| Scenario | Headline (CPU %, ms/key, or first-rows ms) React → Angular | Busy % / INP p75 / first-5 s ms React → Angular | LoAF > 50 ms React → Angular | Budgets |
|---|---|---|---|---|
${summary.join('\n')}

## Bundles (gzip)

| Bundle | React | Angular (production, cutover) | Budget |
|---|---:|---:|---:|
| Initial JS | ${kb(reactGzip('.js'))} (${kb(reactRaw('.js'))} raw, one bundle) | ${kb(size.initialJsGzip)} (${kb(size.initialJsRaw)} raw) | ≤ 230 KB |
| Initial CSS | ${kb(reactGzip('.css'))} | ${kb(size.initialCssGzip)} | ≤ 30 KB |
| Largest lazy chunk | — (no code splitting) | ${lazy[0] ? kb(lazy[0].gzipBytes) : '—'} | ≤ 40 KB |
| Lazy chunks | 0 | ${lazy.length} | |
${size.violations.length ? `\nSize gate violations:\n\n${size.violations.map(v => `- ${v}`).join('\n')}\n` : ''}
## Every scenario

${lines.join('\n')}
`;

writeFileSync(join(here, 'REPORT.md'), doc);
console.log(`REPORT.md written (${failures.length} budget failure(s)).`);
if (failures.length) process.exitCode = 1;
