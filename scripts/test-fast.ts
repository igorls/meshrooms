#!/usr/bin/env bun
/**
 * `bun run test:fast`: the quick check before a push. It runs, stopping at the first failure:
 *
 *   1. `bun run check` (tsc);
 *   2. the source tests the changes since the base commit can affect:
 *      - when every changed file is a JS or TS module, the test:source files that import one of them, in parallel
 *        (`bun scripts/test-source.ts --changed=<base>`: Bun follows static and dynamic imports from each changed file
 *        to the test files that load it), then TREE_READERS, the tests that read the source tree as text;
 *      - when any changed file is something else (a workflow, a doc, a shell script, JSON, HTML...), the whole source
 *        suite: about 20 test files read such files with readFileSync, and no import graph leads to them;
 *   3. `bun run web:test`, the web app's unit tests, when anything under web/ or src/ changed (web/ maps `@domain/*`
 *      to src/).
 *
 * The changes are the working tree, staged and not, and untracked files, against the base: by default where this
 * branch left origin/main (`git merge-base HEAD origin/main`), or main when there is no origin/main. CI runs everything
 * (`bun run ci:local`).
 *
 * Usage: bun scripts/test-fast.ts [--base <commit>] [--dry-run] [bun test flags for step 2, e.g. --retry=0]
 *   --dry-run  print the base, the changed files and the steps, and run nothing
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');

/** A file Bun's import graph can follow from a test. */
const MODULE = /\.(c|m)?(j|t)sx?$/;
/** The folders whose changes the web unit tests can see: the app, and the shared code it imports as `@domain/*`. */
const WEB_INPUTS = ['web/', 'src/'];
/**
 * Tests that read source files as text rather than importing them, so `--changed` never picks them for a module
 * change: the domain boundary (src/ imports nothing from server/ or web/) and the privacy gate (every tracked file).
 */
export const TREE_READERS = ['./scripts/domain-boundary.test.ts', './scripts/check-public.test.ts'];

function git(...args: string[]) {
  const run = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  return { ok: run.status === 0, out: (run.stdout ?? '').trim() };
}

/** Where this branch left the main line, or the given commit. */
export function baseCommit(asked?: string) {
  if (asked) {
    if (!git('rev-parse', '--verify', '--quiet', `${asked}^{commit}`).ok) throw new Error(`--base ${asked} is not a commit here.`);
    return asked;
  }
  for (const main of ['origin/main', 'main']) {
    const base = git('merge-base', 'HEAD', main);
    if (base.ok && base.out) return base.out;
  }
  throw new Error('No origin/main or main to compare with; pass --base <commit>.');
}

/** The files changed against `base`: committed, staged, unstaged and untracked. */
export function changedFiles(base: string) {
  const files = new Set<string>();
  for (const list of [git('diff', '--name-only', base), git('ls-files', '--others', '--exclude-standard')]) {
    if (!list.ok) throw new Error(`git could not list the changes against ${base}.`);
    for (const file of list.out.split('\n')) if (file) files.add(file);
  }
  return [...files].sort();
}

export type Step = { name: string; cmd: string[] };

/** The steps for a set of changed files, and why each was chosen. */
export function fastPlan(base: string, changed: string[], testArgs: string[] = []) {
  const steps: Step[] = [{ name: 'check', cmd: ['bun', 'run', 'check'] }];
  const notes: string[] = [];
  const unfollowed = changed.filter(file => !MODULE.test(file));
  if (!changed.length) {
    notes.push('nothing changed, so no tests run');
  } else if (unfollowed.length) {
    const named = unfollowed.slice(0, 5).join(', ') + (unfollowed.length > 5 ? ` and ${unfollowed.length - 5} more` : '');
    notes.push(`${named} ${unfollowed.length > 1 ? 'are' : 'is'} not a module the import graph can follow, so the whole source suite runs`);
    steps.push({ name: 'test:source, all files', cmd: ['bun', 'scripts/test-source.ts', ...testArgs] });
  } else {
    notes.push('every changed file is a module: the source tests that import one run, then the tests that read the source tree');
    steps.push({ name: 'test:source, changed files', cmd: ['bun', 'scripts/test-source.ts', `--changed=${base}`, ...testArgs] });
    steps.push({ name: 'source tree readers', cmd: ['bun', 'test', '--retry=2', '--timeout=20000', ...testArgs, ...TREE_READERS] });
  }
  if (changed.some(file => WEB_INPUTS.some(dir => file.startsWith(dir)))) steps.push({ name: 'web:test', cmd: ['bun', 'run', 'web:test'] });
  else if (changed.length) notes.push('nothing under web/ or src/ changed, so no web:test');
  return { steps, notes };
}

function main(argv: string[]) {
  const args = [...argv];
  const at = args.indexOf('--base');
  let asked: string | undefined;
  if (at >= 0) {
    asked = args[at + 1];
    if (!asked || asked.startsWith('-')) throw new Error('--base needs a commit.');
    args.splice(at, 2);
  }
  const dryRun = args.includes('--dry-run');
  if (dryRun) args.splice(args.indexOf('--dry-run'), 1);
  if (args.some(arg => arg.startsWith('--changed'))) throw new Error('test:fast sets --changed itself; use --base to change the commit.');

  const base = baseCommit(asked);
  const changed = changedFiles(base);
  const { steps, notes } = fastPlan(base, changed, args);
  console.log(`test:fast: ${changed.length} files changed since ${base.slice(0, 12)}${changed.length ? `:\n${changed.map(file => `  - ${file}`).join('\n')}` : '.'}`);
  for (const note of notes) console.log(`test:fast: ${note}.`);
  console.log(`test:fast: steps: ${steps.map(step => step.name).join(', ')}`);
  if (dryRun) return 0;

  const started = Date.now();
  const times: string[] = [];
  for (const step of steps) {
    const stepStarted = Date.now();
    console.log(`\n=== test:fast > ${step.name}: ${step.cmd.join(' ')}`);
    // The Bun that runs this script runs the steps too.
    const run = spawnSync(step.cmd[0] === 'bun' ? process.execPath : step.cmd[0], step.cmd.slice(1), { cwd: ROOT, stdio: 'inherit' });
    const seconds = ((Date.now() - stepStarted) / 1000).toFixed(1);
    if (run.status !== 0) {
      console.error(`\ntest:fast FAILED at ${step.name} (exit ${run.status ?? run.signal}) after ${seconds} s.`);
      return run.status || 1;
    }
    times.push(`  ${step.name}: ${seconds} s`);
  }
  console.log(`\ntest:fast passed in ${((Date.now() - started) / 1000).toFixed(1)} s:\n${times.join('\n')}`);
  return 0;
}

if (import.meta.main) {
  try {
    process.exit(main(Bun.argv.slice(2)));
  } catch (error) {
    console.error(`test:fast: ${error instanceof Error ? error.message : error}`);
    process.exit(2);
  }
}
