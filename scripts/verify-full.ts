/**
 * `bun run verify:full`: the milestone-exit gate (internal/docs/design/angular-rewrite/05-testing.md §6).
 *
 * Runs, in order and stopping at the first failure:
 *   verify (check, test:source, build), verify:react, web check, the gzip size gate on the shaped
 *   production build, the web unit and browser suites, then the Playwright gate on the `e2e` build:
 *   every functional project, the 34-row parity check, pt-BR, and the perf project; and finally the
 *   public-export scan.
 *
 * Flags:
 *   --skip-e2e   stop before the Playwright gate (fast local pass)
 *   --skip-perf  run the Playwright gate without the perf project
 *   --visual     also run the Docker visual matrix (`bun run --cwd web e2e:visual`)
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const web = join(root, 'web');
const args = new Set(process.argv.slice(2));
const bun = process.execPath;

type Step = { name: string; cmd: string[]; cwd?: string; env?: Record<string, string> };

const steps: Step[] = [
  { name: 'check', cmd: [bun, 'run', 'check'] },
  { name: 'test:source', cmd: [bun, 'run', 'test:source'] },
  { name: 'build', cmd: [bun, 'run', 'build'] },
  { name: 'verify:react', cmd: [bun, 'run', 'verify:react'] },
  { name: 'web check', cmd: [bun, 'run', 'check'], cwd: web },
  { name: 'web build:shaped', cmd: [bun, 'run', 'build:shaped'], cwd: web },
  { name: 'size-report', cmd: [bun, 'tools/size-report.ts'], cwd: web },
  { name: 'web test', cmd: [bun, 'run', 'test'], cwd: web },
  { name: 'web test:browser', cmd: [bun, 'run', 'test:browser'], cwd: web },
];

if (!args.has('--skip-e2e')) {
  const playwright = [bun, 'run', 'e2e'];
  steps.push(
    // The functional and perf projects run against the `e2e` configuration (MR_PERF_HOOKS); React's `dist/` is
    // already built above for the compat specs.
    { name: 'web build:e2e', cmd: [bun, 'run', 'build:e2e'], cwd: web },
    {
      name: 'e2e functional',
      cmd: [...playwright, '--project=chromium-desktop', '--project=chromium-mobile', '--project=chromium-sizes'],
      cwd: web,
      env: { MR_VERIFY: '1' },
    },
    { name: 'parity-check --all', cmd: [bun, 'tools/parity-check.ts', '--all'], cwd: web },
    { name: 'e2e pt-BR', cmd: [...playwright, '--project=chromium-ptbr'], cwd: web, env: { MR_VERIFY: '1' } },
  );
  if (!args.has('--skip-perf')) steps.push({ name: 'e2e perf', cmd: [...playwright, '--project=perf'], cwd: web });
  if (args.has('--visual')) steps.push({ name: 'e2e visual', cmd: [bun, 'run', 'e2e:visual'], cwd: web });
}

steps.push({ name: 'check-public', cmd: [bun, 'run', 'scripts/check-public.ts', '--no-gitleaks'] });

const results: Array<{ name: string; seconds: number }> = [];
for (const step of steps) {
  const started = Date.now();
  console.log(`\n=== verify:full › ${step.name}`);
  const run = spawnSync(step.cmd[0]!, step.cmd.slice(1), {
    cwd: step.cwd ?? root,
    env: { ...process.env, ...step.env },
    stdio: 'inherit',
  });
  const seconds = Math.round((Date.now() - started) / 100) / 10;
  if (run.status !== 0) {
    console.error(`\nverify:full FAILED at "${step.name}" (exit ${run.status ?? run.signal ?? 'unknown'}) after ${seconds}s`);
    process.exit(run.status || 1);
  }
  results.push({ name: step.name, seconds });
}

console.log('\nverify:full OK');
for (const r of results) console.log(`  ✓ ${r.name} (${r.seconds}s)`);
