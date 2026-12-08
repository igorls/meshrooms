/** test:fast's plan: what runs for which change, and that Bun's --changed follows the imports it relies on. */
import { afterEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { baseCommit, fastPlan, TREE_READERS } from './test-fast';
import { reportedFiles } from './test-source';

const commands = (changed: string[], args: string[] = []) => fastPlan('abc', changed, args).steps.map(step => step.cmd.join(' '));
const ALL = 'bun scripts/test-source.ts';
const CHANGED = 'bun scripts/test-source.ts --changed=abc';
const READERS = `bun test --retry=2 --timeout=20000 ${TREE_READERS.join(' ')}`;

test('a change to server modules runs tsc, the tests that import them and the tree readers, and no web tests', () => {
  expect(commands(['server/node.ts', 'server/share.ts'], ['--retry=0'])).toEqual([
    'bun run check', `${CHANGED} --retry=0`, `bun test --retry=2 --timeout=20000 --retry=0 ${TREE_READERS.join(' ')}`,
  ]);
  expect(fastPlan('abc', ['server/node.ts']).notes).toContain('nothing under web/ or src/ changed, so no web:test');
});

test('a workflow-only change runs the whole source suite: ci-local.test.ts reads the workflow, no import leads there', () => {
  expect(commands(['.github/workflows/ci.yml'])).toEqual(['bun run check', ALL]);
  expect(fastPlan('abc', ['.github/workflows/ci.yml']).notes[0]).toBe('.github/workflows/ci.yml is not a module the import graph can follow, so the whole source suite runs');
});

test('a docs-only change runs the whole source suite too, and a module changed beside it changes nothing', () => {
  expect(commands(['CONTRIBUTING.md'])).toEqual(['bun run check', ALL]);
  expect(commands(['docs/browser-rooms.md', 'server/node.ts', 'scripts/deploy-browser.sh'])).toEqual(['bun run check', ALL]);
  expect(fastPlan('abc', ['a.md', 'b.json', 'c.sh', 'd.html', 'e.yml', 'f.css']).notes[0]).toMatch(/^a\.md, b\.json, c\.sh, d\.html, e\.yml and 1 more are not a module/);
});

test('a change under src/ runs the web unit tests, which import src/ as @domain/*; so does one under web/', () => {
  expect(commands(['src/browser/protocol.ts'])).toEqual(['bun run check', CHANGED, READERS, 'bun run web:test']);
  expect(commands(['web/src/app/app.ts'])).toEqual(['bun run check', CHANGED, READERS, 'bun run web:test']);
  expect(commands(['web/src/app/app.html'])).toEqual(['bun run check', ALL, 'bun run web:test']);
});

test('no change runs tsc alone and says so', () => {
  expect(commands([])).toEqual(['bun run check']);
  expect(fastPlan('abc', []).notes).toEqual(['nothing changed, so no tests run']);
});

test('--base must name a commit', () => {
  expect(baseCommit('HEAD')).toBe('HEAD');
  expect(() => baseCommit('no-such-ref-for-test-fast')).toThrow(/is not a commit/);
});

const folders: string[] = [];
afterEach(() => { for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true }); });

test('Bun\'s --changed picks a test that reaches the changed file only through a dynamic import, and not one that does not', () => {
  // Windows runners can supply an 8.3 TEMP path. Bun compares its test paths with Git's long paths.
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'meshrooms-test-fast-')));
  folders.push(dir);
  const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd: dir, encoding: 'utf8' });
  writeFileSync(join(dir, 'lib.ts'), 'export const value = 1;\n');
  writeFileSync(join(dir, 'other.ts'), 'export const other = 1;\n');
  writeFileSync(join(dir, 'dynamic.test.ts'), "import { expect, test } from 'bun:test';\ntest('dynamic', async () => { const lib = await import('./lib.ts'); expect(lib.value).toBeGreaterThan(0); });\n");
  writeFileSync(join(dir, 'unrelated.test.ts'), "import { expect, test } from 'bun:test';\nimport { other } from './other';\ntest('unrelated', () => expect(other).toBe(1));\n");
  expect(git('init', '-q').status).toBe(0);
  expect(git('add', '.').status).toBe(0);
  expect(git('commit', '-q', '-m', 'start').status).toBe(0);
  writeFileSync(join(dir, 'lib.ts'), 'export const value = 2;\n');
  const run = spawnSync(process.execPath, ['test', '--changed=HEAD', '--reporter=junit', '--reporter-outfile=junit.xml', './dynamic.test.ts', './unrelated.test.ts'], { cwd: dir, encoding: 'utf8' });
  expect(run.status).toBe(0);
  expect(`${run.stdout}${run.stderr}`).toContain('running 1/2 test files');
  expect([...reportedFiles(readFileSync(join(dir, 'junit.xml'), 'utf8'))]).toEqual(['dynamic.test.ts']);
}, 30_000);
