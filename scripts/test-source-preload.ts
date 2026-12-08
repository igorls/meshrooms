/**
 * Preloaded into every file `test:source` runs (scripts/test-source.ts). `bun test --parallel` evaluates a preload once per
 * file, and the serial pass runs one file per `bun test`, so this sees each file start and end:
 *
 * - It records the start and end in this worker's progress file, so the runner can name the files still running if it
 *   has to stop a stuck worker itself.
 * - It stops the worker when one file runs longer than the file limit. Bun has a per-test timeout but no per-file one,
 *   and a file that hangs outside a test (at import, in a hook that never settles) would otherwise hold its worker, and
 *   the run, forever. Bun reports the stopped file as a crashed worker and goes on with the other files.
 *
 * It does nothing in a plain `bun test` run: the runner sets both variables.
 */
import { afterAll } from 'bun:test';
import { appendFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const progressDir = process.env.MESHROOMS_TEST_PROGRESS_DIR;
const limitSeconds = Number(process.env.MESHROOMS_TEST_FILE_TIMEOUT_SECONDS);

if (progressDir && limitSeconds > 0) {
  const file = relative(process.cwd(), Bun.main).replaceAll('\\', '/');
  const progress = join(progressDir, `${process.pid}.log`);
  const mark = (event: 'start' | 'end') => appendFileSync(progress, `${event}\t${Date.now()}\t${file}\n`);
  mark('start');
  const timer = setTimeout(() => {
    process.stderr.write(`\n[test:source] ${file} has run for more than ${limitSeconds} s; stopping its worker. `
      + 'Raise MESHROOMS_TEST_FILE_TIMEOUT_SECONDS if the file is only slow.\n');
    process.exit(124);
  }, limitSeconds * 1000);
  afterAll(() => {
    clearTimeout(timer);
    mark('end');
  });
}
