#!/usr/bin/env bun
/**
 * `bun run test:source`: the source test suite on `bun test --parallel`, the slowest files first.
 *
 * The suite is the list in scripts/test-source.files, run with SUITE_FLAGS; `bun run test:source:serial` (this script with
 * --serial) runs the same files one after another in one `bun test`. On top of `bun test --parallel` it adds:
 *
 * - a coverage guard: every test file under server/, src/ and scripts/ is in the suite or in EXCLUDED with a reason, and
 *   every file of the suite reports results (a file that crashed or never ran fails the run);
 * - a per-file time limit for every file of both passes, retries included (scripts/test-source-preload.ts), and a
 *   last-resort stop that names the files still running, since Bun limits single tests but not files
 *   (`test:source:serial` is the plain command and has no such limit);
 * - committed per-file timings (scripts/test-source.timings.json), which make every worker start the slowest file left;
 * - a serial pass after the parallel one for the few files in SERIAL, whose tests race the clock under load.
 *
 * Usage: bun scripts/test-source.ts [--serial | --update-timings | --list | --check] [--junit <file>] [bun test flags]
 *   --serial          the same files one after another in one `bun test`, without the parallel pass's additions
 *   --update-timings  refresh the timings file (`bun run test:source:timings`)
 *   --list            print the suite's files; --check only checks the lists
 *   bun test flags    passed on, e.g. --retry=0, -t <pattern>, or --changed=<commit> (`bun run test:fast` uses that)
 *
 * Environment:
 *   MESHROOMS_TEST_WORKERS               worker processes (default: CPU count, at most 8)
 *   MESHROOMS_TEST_FILE_TIMEOUT_SECONDS  longest one file may run before its worker is stopped (default 300)
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

export const ROOT = realpathSync.native(resolve(import.meta.dir, '..'));
export const TIMINGS = 'scripts/test-source.timings.json';
export const MANIFEST = 'scripts/test-source.files';
/** The flags every run of the suite uses. */
export const SUITE_FLAGS = ['--retry=2', '--timeout=20000'];
const PRELOAD = './scripts/test-source-preload.ts';

/** The folders whose test files must be in the suite or in EXCLUDED. */
export const COVERED_ROOTS = ['server', 'src', 'scripts'];

/** Test files under COVERED_ROOTS that test:source does not run, and why. */
export const EXCLUDED: Record<string, string> = {
  'server/daemon.test.ts': 'starts the daemon on the native WormDB library; runs in `bun run test` (CONTRIBUTING.md)',
  'server/first-run.test.ts': 'starts the daemon on the native WormDB library; runs in `bun run test` (CONTRIBUTING.md)',
  'server/persistence/wormdb.test.ts': 'needs the native WormDB library (docs/wormdb-adapter.md)',
};

/**
 * Suite files that run one after another after the parallel pass, on a quieter machine, and why. Each failed a first
 * attempt while other files ran beside it, and not in the full serial runs it was measured against: their tests wait on
 * real time, and the extra load of the parallel pass is enough to miss the window. Move a file back once its test no
 * longer races the clock.
 */
export const SERIAL: Record<string, string> = {
  'server/browser/roles-e2e.test.ts': 'a clock-skew test counts calls inside a 1.5 s real-time sleep; one extra call came in under load',
  'server/control-socket.test.ts': 'a restart test sees the peer online before the restarted machine reconnects and is refused as offline',
  'server/vfs-rpc.test.ts': 'a debounce test expects no change-feed write between rapid writes; under load the debounce fired between them',
};

const MAX_DEFAULT_WORKERS = 8;
const DEFAULT_FILE_TIMEOUT_SECONDS = 300;
/** Bun's test-file names: *.test.*, *_test.*, *.spec.*, *_spec.* with a JS or TS extension. */
const TEST_FILE = /(\.|_)(test|spec)\.(c|m)?(j|t)sx?$/;

const posix = (path: string) => path.replaceAll('\\', '/');

/** The paths in the manifest (scripts/test-source.files): one per line, `#` starts a comment. */
export function manifestPaths(text = readFileSync(join(ROOT, MANIFEST), 'utf8')) {
  const paths = text.split(/\r?\n/).map(line => line.replace(/#.*/, "").trim()).filter(Boolean);
  for (const path of paths) if (/\s/.test(path) || path.startsWith('-')) throw new Error(`${MANIFEST}: "${path}" is not a path.`);
  return paths;
}

function walk(dir: string, out: string[]) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (TEST_FILE.test(entry.name)) out.push(path);
  }
  return out;
}

/** Every test file the given suite paths select, relative to `root`, sorted. */
export function suiteFiles(paths: string[], root = ROOT) {
  const files = new Set<string>();
  for (const path of paths) {
    const full = resolve(root, path);
    if (!existsSync(full)) throw new Error(`${MANIFEST} names ${path}, which does not exist.`);
    for (const file of statSync(full).isDirectory() ? walk(full, []) : [full]) files.add(posix(relative(root, file)));
  }
  return [...files].sort();
}

/** What is wrong with the suite's coverage of COVERED_ROOTS: files in neither list, and stale or doubled exclusions. */
export function coverageProblems(suite: string[], excluded: Record<string, string> = EXCLUDED, root = ROOT, serial: Record<string, string> = SERIAL) {
  const inSuite = new Set(suite);
  const all = COVERED_ROOTS.filter(dir => existsSync(join(root, dir))).flatMap(dir => walk(join(root, dir), []))
    .map(file => posix(relative(root, file)));
  const problems: string[] = [];
  for (const file of all.sort()) {
    if (!inSuite.has(file) && !(file in excluded)) problems.push(`${file} is a test file in neither ${MANIFEST} nor EXCLUDED (scripts/test-source.ts).`);
  }
  for (const file of Object.keys(excluded).sort()) {
    if (!all.includes(file)) problems.push(`${file} is in EXCLUDED but is not a test file any more.`);
    else if (inSuite.has(file)) problems.push(`${file} is in EXCLUDED but the suite runs it.`);
  }
  for (const file of Object.keys(serial).sort()) {
    if (!inSuite.has(file)) problems.push(`${file} is in SERIAL but is not a file of the suite.`);
  }
  return problems;
}

export function workerCount(env: Record<string, string | undefined> = process.env, cores = availableParallelism()) {
  const asked = env.MESHROOMS_TEST_WORKERS;
  if (asked !== undefined && asked !== '') {
    const n = Number(asked);
    if (!Number.isInteger(n) || n < 1) throw new Error(`MESHROOMS_TEST_WORKERS must be a whole number of 1 or more, not "${asked}".`);
    return n;
  }
  return Math.max(1, Math.min(cores, MAX_DEFAULT_WORKERS));
}

/** The test files a JUnit report has results for. */
export function reportedFiles(junit: string) {
  return new Set([...junit.matchAll(/<testsuite\b[^>]*\bfile="([^"]*)"/g)].map(match => posix(match[1])));
}

export type FileTiming = { file: string; seconds: number; tests: number; serial?: boolean };

/** Per-file durations from a Bun JUnit report (file-level <testsuite> entries, excluding nested describe blocks). */
export function reportedFileTimings(junit: string, serial = false): FileTiming[] {
  const byFile = new Map<string, FileTiming>();
  for (const match of junit.matchAll(/<testsuite\b([^>]*)>/g)) {
    const attrs = match[1];
    // Nested describe() blocks carry a `line="..."` attribute; file-level suites omit it.
    if (/\bline="/.test(attrs)) continue;
    const fileMatch = /\bfile="([^"]+)"/.exec(attrs);
    const timeMatch = /\btime="([^"]+)"/.exec(attrs);
    if (!fileMatch || !timeMatch) continue;
    const file = posix(fileMatch[1]);
    const seconds = Number(timeMatch[1]);
    if (!Number.isFinite(seconds)) continue;
    const tests = Number(/\btests="(\d+)"/.exec(attrs)?.[1] ?? '0');
    const prev = byFile.get(file);
    if (!prev || seconds > prev.seconds) byFile.set(file, { file, seconds, tests, ...(serial ? { serial: true } : {}) });
  }
  return [...byFile.values()];
}

/** Formats the top-N slowest test files and run wall time for CI/local visibility. */
export function formatSlowestSummary(entries: FileTiming[], wallSeconds: number, limit = 10): string {
  if (!entries.length) return '';
  const sorted = [...entries].sort((a, b) => b.seconds - a.seconds || a.file.localeCompare(b.file));
  const totalSeconds = sorted.reduce((sum, entry) => sum + entry.seconds, 0);
  const top = sorted.slice(0, Math.max(1, limit));
  const header = `test:source: wall ${wallSeconds.toFixed(1)}s across ${sorted.length} files (sum ${totalSeconds.toFixed(1)}s); top ${top.length} slowest:`;
  const lines = top.map((entry, idx) => {
    const rank = String(idx + 1).padStart(2, ' ');
    const time = `${entry.seconds.toFixed(2)}s`.padStart(7, ' ');
    const count = entry.tests ? ` (${entry.tests}t)` : '';
    const tag = entry.serial ? ' [serial]' : '';
    return `  ${rank}. ${time}  ${entry.file}${count}${tag}`;
  });
  return [header, ...lines].join('\n');
}

/** Rewrites Bun's timings file in a stable form: suite files only, sorted, rounded to 100 ms. */
export function normalizeTimings(raw: { files?: Record<string, number> }, suite: string[]) {
  const keep = new Set(suite);
  const files: Record<string, number> = {};
  for (const [file, ms] of Object.entries(raw.files ?? {}).map(([file, ms]) => [posix(file), ms] as const).sort(([a], [b]) => a < b ? -1 : 1)) {
    if (keep.has(file) && Number.isFinite(ms)) files[file] = Math.max(100, Math.round(ms / 100) * 100);
  }
  return { version: 1, files };
}

/** The files a worker has started and not finished, from the preload's progress files, with their start times. */
function runningFiles(progressDir: string) {
  const running: { pid: number; file: string; since: number }[] = [];
  for (const name of readdirSync(progressDir)) {
    const pid = Number(name.replace(/\.log$/, ''));
    const lines = readFileSync(join(progressDir, name), 'utf8').trim().split('\n');
    const [event, at, file] = lines.at(-1)!.split('\t');
    if (event === 'start' && alive(pid)) running.push({ pid, file, since: Number(at) });
  }
  return running;
}

function alive(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function killTree(pid: number) {
  if (process.platform === 'win32') Bun.spawnSync(['taskkill', '/pid', String(pid), '/T', '/F'], { stdout: 'ignore', stderr: 'ignore' });
  else try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
}

function readOption(args: string[], name: string) {
  const at = args.indexOf(name);
  if (at < 0) return undefined;
  const value = args[at + 1];
  if (!value || value.startsWith('-')) throw new Error(`${name} needs a value.`);
  args.splice(at, 2);
  return value;
}

/** Runs one `bun test` and waits for it, killing it (and naming the files) if a worker or the whole run gets stuck. */
async function runBun(command: string[], opts: { progressDir: string; fileLimit: number }) {
  // Every run gets the preload, so every file, in either pass, has the same time limit.
  const child = Bun.spawn(command, { cwd: ROOT, stdio: ['inherit', 'inherit', 'inherit'], env: { ...process.env,
    MESHROOMS_TEST_PROGRESS_DIR: opts.progressDir, MESHROOMS_TEST_FILE_TIMEOUT_SECONDS: String(opts.fileLimit) } });
  let stuck: string[] = [];
  const stopBun = () => killTree(child.pid);
  process.on('SIGINT', stopBun); process.on('SIGTERM', stopBun);
  // The preload stops a file that runs too long; this is for a process that cannot run its own timer (a busy loop).
  const watchdog = setInterval(() => {
    const now = Date.now();
    const late = runningFiles(opts.progressDir).filter(run => now - run.since > (opts.fileLimit + 60) * 1000);
    if (!late.length) return;
    clearInterval(watchdog);
    stuck = late.map(run => `${run.file} (process ${run.pid})`);
    for (const run of late) killTree(run.pid);
    // Bun reports a stopped worker's file as crashed and finishes the run; stop Bun too if it does not.
    setTimeout(stopBun, 30_000).unref();
  }, 5000);
  const code = await child.exited;
  clearInterval(watchdog);
  process.off('SIGINT', stopBun); process.off('SIGTERM', stopBun);
  return { code, stuck };
}

async function main(argv: string[]) {
  const args = [...argv];
  const take = (flag: string) => { const at = args.indexOf(flag); if (at >= 0) args.splice(at, 1); return at >= 0; };
  const updateTimings = take('--update-timings');
  const listOnly = take('--list');
  const checkOnly = take('--check');
  const serialOnly = take('--serial');
  const junitOut = readOption(args, '--junit');
  const stray = args.filter(arg => !arg.startsWith('-'));
  if (stray.length) throw new Error(`Paths are not taken here (${stray.join(', ')}): the suite is ${MANIFEST}. Use bun test for a subset.`);

  const flags = SUITE_FLAGS, paths = manifestPaths();
  const suite = suiteFiles(paths);
  const problems = coverageProblems(suite);
  if (problems.length) {
    console.error(`test:source coverage check failed:\n${problems.map(problem => `  - ${problem}`).join('\n')}`);
    return 1;
  }
  if (checkOnly) {
    console.error(`test:source: ${suite.length} files in the suite, ${Object.keys(EXCLUDED).length} excluded with a reason; the lists are consistent.`);
    return 0;
  }
  if (listOnly) {
    console.log(suite.map(file => file in SERIAL ? `${file}\t(serial pass)` : file).join('\n'));
    return 0;
  }
  // --changed picks the files affected by a diff; picking none is a pass, not "no tests found".
  const changed = args.some(arg => arg.startsWith('--changed'));
  if (changed && !args.includes('--pass-with-no-tests')) args.push('--pass-with-no-tests');
  if (serialOnly) {
    if (updateTimings || junitOut) throw new Error('--serial runs plain bun test: pass --reporter flags yourself.');
    const run = Bun.spawn(['bun', 'test', ...flags, ...args, ...paths], { cwd: ROOT, stdio: ['inherit', 'inherit', 'inherit'] });
    const stop = () => killTree(run.pid);
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
    return await run.exited;
  }

  const parallelFiles = suite.filter(file => !(file in SERIAL));
  const serialFiles = suite.filter(file => file in SERIAL);
  const workers = workerCount();
  const fileLimit = Number(process.env.MESHROOMS_TEST_FILE_TIMEOUT_SECONDS || DEFAULT_FILE_TIMEOUT_SECONDS);
  if (!(fileLimit > 0)) throw new Error('MESHROOMS_TEST_FILE_TIMEOUT_SECONDS must be a positive number.');
  const scratch = mkdtempSync(join(tmpdir(), 'meshrooms-test-source-'));
  const progressDir = join(scratch, 'progress');
  mkdirSync(progressDir);
  const junit = junitOut ? resolve(junitOut) : join(scratch, 'junit.xml');
  const serialJunit = (i: number) => junit.replace(/(\.xml)?$/, `.serial-${i + 1}.xml`);
  const timingsPath = join(ROOT, TIMINGS);
  const timingsBefore = existsSync(timingsPath) ? readFileSync(timingsPath, 'utf8') : undefined;
  const relativeFiles = (files: string[]) => files.map(file => `./${file}`);

  try {
    const startedAt = performance.now();
    console.error(`test:source: ${parallelFiles.length} files on ${workers} workers (MESHROOMS_TEST_WORKERS), then ${serialFiles.length} `
      + `one by one (SERIAL in scripts/test-source.ts); ${fileLimit} s per file (MESHROOMS_TEST_FILE_TIMEOUT_SECONDS). `
      + 'All of them one by one: bun run test:source:serial');
    const runs = [await runBun(['bun', 'test', `--parallel=${workers}`, `--timings=${TIMINGS}`, ...(updateTimings ? ['--update-timings'] : []),
      `--preload=${PRELOAD}`, '--reporter=junit', `--reporter-outfile=${junit}`, ...flags, ...args, ...relativeFiles(parallelFiles)],
    { progressDir, fileLimit })];
    // One `bun test` per serial file: the preload's limit then holds for each file, and its stop names that file.
    if (serialFiles.length) console.error(`\ntest:source: serial pass: ${serialFiles.join(', ')}`);
    for (const [i, file] of serialFiles.entries()) {
      runs.push(await runBun(['bun', 'test', `--preload=${PRELOAD}`, '--reporter=junit', `--reporter-outfile=${serialJunit(i)}`,
        ...flags, ...args, ...relativeFiles([file])], { progressDir, fileLimit }));
    }
    const wallSeconds = (performance.now() - startedAt) / 1000;

    let code = runs.find(run => run.code !== 0)?.code ?? 0;
    for (const { stuck } of runs.filter(run => run.stuck.length)) {
      console.error(`\ntest:source: stopped ${stuck.join(', ')}: it ran past the time limit and did not stop itself.`);
      code ||= 1;
    }
    const reported = new Set<string>();
    const fileTimings: FileTiming[] = [];
    const reports = [{ path: junit, serial: false }, ...serialFiles.map((_, i) => ({ path: serialJunit(i), serial: true }))];
    for (const report of reports) {
      if (!existsSync(report.path)) continue;
      const xml = readFileSync(report.path, 'utf8');
      for (const file of reportedFiles(xml)) reported.add(file);
      fileTimings.push(...reportedFileTimings(xml, report.serial));
    }
    if (fileTimings.length) console.error(`\n${formatSlowestSummary(fileTimings, wallSeconds)}`);
    if (changed && reported.size) console.error(`\ntest:source: --changed picked ${reported.size} of ${suite.length} files:\n${[...reported].sort().map(file => `  - ${file}`).join('\n')}`);
    if (changed && !reported.size) {
      console.error(`\ntest:source: --changed ran NO tests: no test file of the suite imports a changed file, so none of the ${suite.length} `
        + 'files ran. A file a test reads as data (not imports) is not followed: run bun run test:source for those.');
    }
    // Every file must have reported. A filter (-t, --bail, --only, --changed) legitimately leaves some out: no check then.
    const filtered = changed || args.some(arg => /^(-t|--test-name-pattern|--bail|--only)\b/.test(arg));
    if (!filtered) {
      const missing = suite.filter(file => !reported.has(file));
      if (missing.length) {
        console.error(`\ntest:source: ${missing.length} of ${suite.length} files reported no results:\n${missing.map(file => `  - ${file}`).join('\n')}`);
        code ||= 1;
      }
    }
    if (updateTimings) {
      // Bun has already written this run's measurements; a failed run's are not kept.
      if (code !== 0) {
        if (timingsBefore === undefined) rmSync(timingsPath, { force: true });
        else writeFileSync(timingsPath, timingsBefore);
        console.error(`\ntest:source: the run failed, so ${TIMINGS} was left as it was.`);
      } else {
        writeFileSync(timingsPath, JSON.stringify(normalizeTimings(JSON.parse(readFileSync(timingsPath, 'utf8')), parallelFiles), null, 2) + '\n');
        console.error(`\ntest:source: wrote ${TIMINGS}.`);
      }
    }
    return code;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  main(Bun.argv.slice(2)).then(code => process.exit(code), error => {
    console.error(`test:source: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  });
}
