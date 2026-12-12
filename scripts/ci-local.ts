#!/usr/bin/env bun
/**
 * `bun run ci:local`: what a pull request must pass, run here, with the same commands as the CI workflow
 * (.github/workflows/ci.yml; scripts/ci-local.test.ts keeps the two in step). It stops at the first failure and prints
 * the time of each step.
 *
 * The default lane needs only what CONTRIBUTING.md lists (Bun from .bun-version, Node 22 or newer, `bun install` and
 * `bun run web:install` done). It runs the fast lane's commands first, on everything: tsc, the source tests and the
 * web unit tests, then the privacy gate, the web checks and the builds. The other lanes need more and are opt-in:
 *
 *   --e2e      the web app's Playwright run (desktop and mobile Chromium): Playwright's Chromium, installed with
 *              `bunx playwright install chromium` in web/
 *   --tools    the privacy gate with gitleaks, shellcheck on the shell scripts, the public export and deploy dry
 *              runs: gitleaks, shellcheck and bash on PATH
 *   --desktop  the desktop app's build, Rust tests and smokes: the Rust toolchain (cargo)
 *   --perf     the web app's performance budgets (`bun run web:perf`): nothing more to install, but a timing measured
 *              on a busy machine says as much about the machine; in CI the job is advisory on pull requests
 *   --all      every lane
 *
 * A tool a selected lane needs and cannot find is named before anything runs, and the run fails.
 *
 * The source tests' output also goes to a log, as in CI, and `scripts/test-retries.ts` then lists the tests that passed
 * only on a retry; that list is printed even when the source tests failed.
 *
 * Usage: bun scripts/ci-local.ts [--e2e] [--tools] [--desktop] [--perf] [--all] [--list]
 *   --list  print the steps and their commands, and run nothing
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
export const LANES = ['e2e', 'tools', 'desktop', 'perf'] as const;
export type Lane = 'default' | typeof LANES[number];
/**
 * `{temp}` in a command is a scratch folder of the run (`$RUNNER_TEMP` in the workflow). `log`: the output, stdout and
 * stderr, also goes to that file (`2>&1 | tee <log>`). `summary`: the workflow appends the output to the job summary
 * (`| tee -a "$GITHUB_STEP_SUMMARY"`); here it is printed. `always`: runs even when the step before it failed (the
 * workflow's `if: !cancelled()`).
 */
export type Step = { name: string; lane: Lane; cmd: string[]; cwd?: string; env?: Record<string, string>; log?: string; summary?: boolean; always?: boolean };

/** The step as the workflow writes its `run:` line. */
export function workflowCommand(step: Step) {
  return step.cmd.join(' ') + (step.log ? ` 2>&1 | tee ${step.log}` : '') + (step.summary ? ' | tee -a $GITHUB_STEP_SUMMARY' : '');
}

/** The steps of the selected lanes, in the order they run. `devRepo`: the development repository (it has internal/). */
export function ciSteps(lanes: ReadonlySet<Lane>, devRepo = existsSync(join(ROOT, 'internal'))): Step[] {
  const tools = lanes.has('tools');
  const steps: Step[] = [
    // The fast lane's commands (`bun run test:fast`), on everything.
    { name: 'check', lane: 'default', cmd: ['bun', 'run', 'check'] },
    { name: 'test:source', lane: 'default', cmd: ['bun', 'run', 'test:source'], log: '{temp}/test-source.log' },
    { name: 'tests that passed only on a retry', lane: 'default', cmd: ['bun', 'scripts/test-retries.ts', '{temp}/test-source.log'], summary: true, always: true },
    { name: 'web:test', lane: 'default', cmd: ['bun', 'run', 'web:test'] },
    // The development repository requires its private-terms list; the public mirror has none (the export drops internal/).
    { name: 'privacy gate', lane: tools ? 'tools' : 'default',
      cmd: ['bun', 'scripts/check-public.ts', ...(devRepo ? ['--require-terms'] : []), ...(tools ? ['--require-gitleaks'] : [])] },
    { name: 'web:check', lane: 'default', cmd: ['bun', 'run', 'web:check'] },
    { name: 'build', lane: 'default', cmd: ['bun', 'run', 'build'] },
    { name: 'build:agent', lane: 'default', cmd: ['bun', 'run', 'build:agent'] },
    { name: 'web build:e2e', lane: 'e2e', cmd: ['bun', 'run', '--cwd', 'web', 'build:e2e'] },
    { name: 'e2e', lane: 'e2e', cmd: ['bun', 'run', 'e2e', '--project=chromium-desktop', '--project=chromium-mobile'] },
    ...(devRepo ? [
      { name: 'shellcheck export', lane: 'tools', cmd: ['shellcheck', 'scripts/export-public.sh'] },
      { name: 'export dry run', lane: 'tools', cmd: ['bash', 'scripts/export-public.sh', '--dry-run', 'HEAD', '{temp}/public-export'] },
    ] satisfies Step[] : []),
    { name: 'shellcheck deploy', lane: 'tools', cmd: ['shellcheck', 'scripts/deploy-browser.sh', 'scripts/deploy-browser-remote.sh', 'deploy/probe/install.sh'] },
    { name: 'deploy dry run', lane: 'tools', cmd: ['bash', 'scripts/deploy-browser.sh', '--dry-run', 'HEAD'] },
    { name: 'release package', lane: 'tools', cmd: ['bash', 'scripts/deploy-browser.sh', '--package-only', '--out', '{temp}/release', 'HEAD'] },
    { name: 'desktop build', lane: 'desktop', cmd: ['cargo', 'build', '--locked'], cwd: 'desktop/src-tauri' },
    { name: 'desktop Rust tests', lane: 'desktop', cmd: ['cargo', 'test', '--locked'], cwd: 'desktop/src-tauri' },
    { name: 'build:bridge', lane: 'desktop', cmd: ['bun', 'run', 'build:bridge'] },
    { name: 'desktop home smoke', lane: 'desktop', cmd: ['node', 'scripts/desktop-home-smoke.mjs'], env: desktopEnv() },
    { name: 'desktop drawer smoke', lane: 'desktop', cmd: ['node', 'scripts/desktop-drawer-smoke.mjs'], env: desktopEnv() },
    { name: 'desktop HTML preview smoke', lane: 'desktop', cmd: ['bun', 'scripts/desktop-artifact-smoke.ts'] },
    { name: 'desktop control smoke', lane: 'desktop', cmd: ['node', 'scripts/desktop-control-smoke.mjs'], env: desktopEnv() },
    { name: 'web performance budgets', lane: 'perf', cmd: ['bun', 'run', 'web:perf', '--', '--runs=3'] },
  ];
  return steps.filter(step => step.lane === 'default' || lanes.has(step.lane));
}

function desktopEnv() {
  const app = join(ROOT, 'desktop/src-tauri/target/debug', process.platform === 'win32' ? 'meshrooms-desktop.exe' : 'meshrooms-desktop');
  return { MESHROOMS_DESKTOP_APP: process.env.MESHROOMS_DESKTOP_APP || app };
}

/** The tools the steps need that are not on PATH (Bun itself runs this script), and an old Node. */
export function missingTools(steps: Step[], which: (tool: string) => string | null = Bun.which, nodeMajor = currentNodeMajor) {
  const missing = new Set<string>();
  for (const tool of new Set(steps.map(step => step.cmd[0]).filter(tool => tool !== 'bun'))) if (!which(tool)) missing.add(tool);
  if (steps.some(step => step.lane === 'tools' && step.cmd.includes('--require-gitleaks')) && !which('gitleaks')) missing.add('gitleaks');
  // The web app's Angular CLI runs on Node.
  if (!which('node')) missing.add('node (22 or newer)');
  else if (nodeMajor() < 22) missing.add(`node 22 or newer (found ${nodeMajor()})`);
  return [...missing];
}

/** The installs CONTRIBUTING.md asks for that this checkout has not done. */
export function missingSetup(root = ROOT) {
  return [['node_modules', 'bun install --frozen-lockfile'], ['web/node_modules', 'bun run web:install']]
    .filter(([dir]) => !existsSync(join(root, dir))).map(([dir, command]) => `${dir} (${command})`);
}

function currentNodeMajor() {
  const run = spawnSync('node', ['--version'], { encoding: 'utf8' });
  return Number(/^v(\d+)/.exec(run.stdout ?? '')?.[1] ?? 0);
}

export function parseLanes(argv: string[]) {
  const lanes = new Set<Lane>(['default']);
  let list = false;
  for (const arg of argv) {
    if (arg === '--all') for (const lane of LANES) lanes.add(lane);
    else if (arg === '--list') list = true;
    else if (arg.startsWith('--') && (LANES as readonly string[]).includes(arg.slice(2))) lanes.add(arg.slice(2) as Lane);
    else throw new Error(`Unknown option ${arg}. Options: ${LANES.map(lane => `--${lane}`).join(', ')}, --all, --list.`);
  }
  return { lanes, list };
}

/** Runs one step: output to this terminal, and also to the step's log when it has one. */
async function runStep(cmd: string[], step: Step, log?: string) {
  // The Bun that runs this script runs the steps too.
  const child = Bun.spawn([cmd[0] === 'bun' ? process.execPath : cmd[0], ...cmd.slice(1)], {
    cwd: join(ROOT, step.cwd ?? '.'), env: { ...process.env, ...step.env },
    stdin: 'inherit', stdout: log ? 'pipe' : 'inherit', stderr: log ? 'pipe' : 'inherit' });
  if (log) {
    writeFileSync(log, '');
    const copy = async (stream: ReadableStream<Uint8Array>, out: NodeJS.WriteStream) => {
      for await (const chunk of stream) { out.write(chunk); appendFileSync(log, chunk); }
    };
    await Promise.all([copy(child.stdout as ReadableStream<Uint8Array>, process.stdout), copy(child.stderr as ReadableStream<Uint8Array>, process.stderr)]);
  }
  return await child.exited;
}

async function main(argv: string[]) {
  const { lanes, list } = parseLanes(argv);
  const steps = ciSteps(lanes);
  if (list) {
    for (const step of steps) console.log(`${step.name} [${step.lane}]: ${step.cwd ? `(in ${step.cwd}) ` : ''}${workflowCommand(step)}`);
    return 0;
  }
  const tools = missingTools(steps), setup = missingSetup();
  if (tools.length) console.error(`ci:local: not found: ${tools.join(', ')}. Install what is missing, or leave out the lane that needs it (bun scripts/ci-local.ts --list).`);
  if (setup.length) console.error(`ci:local: not installed: ${setup.join(', ')}.`);
  if (tools.length || setup.length) return 2;

  const temp = mkdtempSync(join(tmpdir(), 'meshrooms-ci-local-'));
  const started = Date.now();
  const times: string[] = [];
  const inTemp = (arg: string) => arg.replaceAll('{temp}', temp.replaceAll('\\', '/'));
  let failed: { step: string; code: number } | undefined;
  try {
    for (const step of steps) {
      // After a failure only the steps marked `always` that follow it run, as in the workflow.
      if (failed && !step.always) break;
      const cmd = step.cmd.map(inTemp);
      console.log(`\n=== ci:local > ${step.name}: ${cmd.join(' ')}`);
      const stepStarted = Date.now();
      const code = await runStep(cmd, step, step.log && inTemp(step.log));
      const seconds = ((Date.now() - stepStarted) / 1000).toFixed(1);
      if (code !== 0 && !failed) {
        console.error(`\nci:local: ${step.name} FAILED (exit ${code}) after ${seconds} s.`);
        failed = { step: step.name, code };
      }
      if (code === 0) times.push(`  ${step.name}: ${seconds} s`);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  if (failed) {
    console.error(`\nci:local FAILED at ${failed.step} (exit ${failed.code}).`);
    return failed.code || 1;
  }
  const skipped = LANES.filter(lane => !lanes.has(lane));
  console.log(`\nci:local passed in ${((Date.now() - started) / 1000).toFixed(1)} s${skipped.length ? ` (not run: ${skipped.map(lane => `--${lane}`).join(', ')})` : ''}:\n${times.join('\n')}`);
  return 0;
}

if (import.meta.main) {
  try {
    process.exit(await main(Bun.argv.slice(2)));
  } catch (error) {
    console.error(`ci:local: ${error instanceof Error ? error.message : error}`);
    process.exit(2);
  }
}
