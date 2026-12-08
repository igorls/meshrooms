/** The parallel test:source runner's suite list, coverage guard, worker count and timings file. */
import { afterEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { coverageProblems, EXCLUDED, manifestPaths, normalizeTimings, reportedFiles, SERIAL, SUITE_FLAGS, suiteFiles, workerCount } from './test-source';

const folders: string[] = [];
afterEach(() => { for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function tree(files: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'meshrooms-test-source-'));
  folders.push(root);
  for (const file of files) { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), ''); }
  return root;
}

test('the suite is the manifest\'s paths, and every covered test file is in it or excluded with a reason', () => {
  expect(SUITE_FLAGS).toEqual(['--retry=2', '--timeout=20000']);
  const paths = manifestPaths();
  expect(paths.length).toBeGreaterThan(0);
  expect(coverageProblems(suiteFiles(paths))).toEqual([]);
  for (const reason of [...Object.values(EXCLUDED), ...Object.values(SERIAL)]) expect(reason.length).toBeGreaterThan(20);
  expect(manifestPaths('# a comment\n./server/a.test.ts  # why\r\n\n./scripts\n')).toEqual(['./server/a.test.ts', './scripts']);
  expect(() => manifestPaths('./server/a.test.ts --retry=0\n')).toThrow(/not a path/);
  expect(() => manifestPaths('--only\n')).toThrow(/not a path/);
});

test('a test file in no list, a stale exclusion, an excluded file the suite runs and a serial file outside it are all reported', () => {
  const root = tree(['server/a.test.ts', 'server/b.test.ts', 'server/helper.ts', 'server/node_modules/x.test.ts', 'src/c_spec.tsx', 'scripts/d.test.mjs']);
  const suite = suiteFiles(['./server/a.test.ts', './scripts'], root);
  expect(suite).toEqual(['scripts/d.test.mjs', 'server/a.test.ts']);
  expect(coverageProblems(suite, { 'server/b.test.ts': 'a reason' }, root, {})).toEqual([
    'src/c_spec.tsx is a test file in neither scripts/test-source.files nor EXCLUDED (scripts/test-source.ts).',
  ]);
  expect(coverageProblems(suite, { 'server/b.test.ts': 'r', 'src/c_spec.tsx': 'r', 'server/gone.test.ts': 'r', 'server/a.test.ts': 'r' }, root, {})).toEqual([
    'server/a.test.ts is in EXCLUDED but the suite runs it.',
    'server/gone.test.ts is in EXCLUDED but is not a test file any more.',
  ]);
  expect(coverageProblems(suite, { 'server/b.test.ts': 'r', 'src/c_spec.tsx': 'r' }, root, { 'server/a.test.ts': 'r', 'server/b.test.ts': 'r' })).toEqual([
    'server/b.test.ts is in SERIAL but is not a file of the suite.',
  ]);
  expect(() => suiteFiles(['./server/missing.test.ts'], root)).toThrow(/does not exist/);
});

test('workers default to the CPU count capped at 8, and MESHROOMS_TEST_WORKERS overrides it', () => {
  expect(workerCount({}, 2)).toBe(2);
  expect(workerCount({}, 32)).toBe(8);
  expect(workerCount({ MESHROOMS_TEST_WORKERS: '' }, 4)).toBe(4);
  expect(workerCount({ MESHROOMS_TEST_WORKERS: '12' }, 4)).toBe(12);
  for (const bad of ['0', '-1', '1.5', 'many']) expect(() => workerCount({ MESHROOMS_TEST_WORKERS: bad }, 4)).toThrow(/MESHROOMS_TEST_WORKERS/);
});

test('the JUnit report names the files that reported, with forward slashes', () => {
  const xml = '<testsuites><testsuite name="a" file="server\\a.test.ts" tests="1"></testsuite><testsuite name="b" file="scripts/b.test.ts"></testsuite></testsuites>';
  expect([...reportedFiles(xml)]).toEqual(['server/a.test.ts', 'scripts/b.test.ts']);
});

test('timings are kept sorted, rounded and limited to the suite', () => {
  expect(normalizeTimings({ files: { 'z.test.ts': 1234, 'gone.test.ts': 50, 'a.test.ts': 12, 'b.test.ts': Number.NaN } }, ['a.test.ts', 'b.test.ts', 'z.test.ts']))
    .toEqual({ version: 1, files: { 'a.test.ts': 100, 'z.test.ts': 1200 } });
});

/**
 * The runner end to end, on a copy of itself in a scratch tree: the excluded and serial files it names exist there as
 * stubs, the rest is what each case needs. Every case runs with a 1 s file limit, so each slow file is stopped by it.
 */
const RUNNER_FILES = ['scripts/test-source.ts', 'scripts/test-source-preload.ts'];
const quick = "import { test } from 'bun:test';\ntest('quick', () => {});\n";
const slow = (ms: number) => `import { test } from 'bun:test';\ntest('takes ${ms} ms', async () => { await Bun.sleep(${ms}); });\n`;
function runnerTree(files: Record<string, string>) {
  const stubs = Object.fromEntries([...Object.keys(EXCLUDED), ...Object.keys(SERIAL)].map(file => [file, quick]));
  const all: Record<string, string> = { ...stubs, 'server/quick.test.ts': quick, ...files };
  const root = tree([]);
  for (const file of RUNNER_FILES) { mkdirSync(join(root, 'scripts'), { recursive: true }); writeFileSync(join(root, file), readFileSync(join(import.meta.dir, '..', file))); }
  for (const [file, text] of Object.entries(all)) { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), text); }
  const suite = Object.keys(all).filter(file => !(file in EXCLUDED)).map(file => `./${file}`);
  writeFileSync(join(root, 'scripts/test-source.files'), `${suite.join('\n')}\n`);
  writeFileSync(join(root, 'scripts/test-source.timings.json'), '{"version":1,"files":{}}\n');
  return root;
}
function runRunner(root: string, ...args: string[]) {
  const run = spawnSync('bun', ['scripts/test-source.ts', ...args], { cwd: root, encoding: 'utf8',
    env: { ...process.env, MESHROOMS_TEST_FILE_TIMEOUT_SECONDS: '1', MESHROOMS_TEST_WORKERS: '2' } });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}
const serialFile = Object.keys(SERIAL)[0];

test('the file limit holds for every file: in the parallel pass, in the serial pass, across retries and while refreshing timings', () => {
  expect(runRunner(runnerTree({})).status).toBe(0);

  const parallel = runRunner(runnerTree({ 'server/slow.test.ts': slow(1800) }));
  expect(parallel.status).not.toBe(0);
  expect(parallel.output).toContain('server/slow.test.ts has run for more than 1 s');

  const serial = runRunner(runnerTree({ [serialFile]: slow(1800) }));
  expect(serial.status).not.toBe(0);
  expect(serial.output).toContain(`${serialFile} has run for more than 1 s`);

  // Each attempt is short; together they pass the limit, which counts from the file's start.
  const retried = runRunner(runnerTree({ 'server/retried.test.ts': "import { expect, test } from 'bun:test';\ntest('fails slowly', async () => { await Bun.sleep(600); expect(1).toBe(2); });\n" }));
  expect(retried.status).not.toBe(0);
  expect(retried.output).toContain('server/retried.test.ts has run for more than 1 s');

  const root = runnerTree({ 'server/slow.test.ts': slow(1800) });
  const timings = readFileSync(join(root, 'scripts/test-source.timings.json'), 'utf8');
  const refresh = runRunner(root, '--update-timings');
  expect(refresh.status).not.toBe(0);
  expect(refresh.output).toContain('server/slow.test.ts has run for more than 1 s');
  expect(readFileSync(join(root, 'scripts/test-source.timings.json'), 'utf8')).toBe(timings);
}, 120_000);
