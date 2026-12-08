#!/usr/bin/env bun
/**
 * Lists the tests that failed an attempt and then passed on a retry, from the output of `bun test --retry=N`
 * (`bun run test:source`). A retry hides a flaky test from the result but still pays for it; this makes it visible.
 *
 *   bun scripts/test-retries.ts <log file>     prints a Markdown section (CI appends it to the job summary)
 *
 * Bun prints every failed attempt's error, and a `(fail) name (attempt N)` line only for a test that failed all of
 * them; without a terminal it prints no line for a test that passed, so a test that passed on a retry shows only as
 * errors that no `(fail)` line accounts for. With a terminal the `(pass) name (attempt N)` line names it.
 */
import { readFileSync } from 'node:fs';

export interface RetriedTest {
  /** The test file's section in the output. */
  readonly file: string;
  /** The test's name when bun printed it (a terminal), otherwise undefined. */
  readonly name?: string;
  /** The first line of each failed attempt's error, with the place it was thrown when bun printed one. */
  readonly errors: readonly string[];
}

const FILE_HEADER = /^(\S.*\.(?:test|spec)\.[cm]?[jt]sx?):$/;
const RESULT = /^\((pass|fail)\) (.*?)(?: \(attempt (\d+)\))?(?: \[[\d.]+m?s\])?$/;
const ESCAPES = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

export function findRetriedTests(output: string): RetriedTest[] {
  const found: RetriedTest[] = [];
  let file = '';
  /** Failed attempts not yet accounted for by a result line. */
  let pending: string[] = [];
  let current: { message: string; where?: string } | null = null;

  const closeError = (): void => {
    if (current !== null) pending.push(current.where ? `${current.message} (${current.where})` : current.message);
    current = null;
  };
  const flushFile = (): void => {
    closeError();
    if (pending.length) found.push({ file, errors: pending });
    pending = [];
  };

  for (const raw of output.split(/\r?\n/)) {
    const line = raw.replace(ESCAPES, '').trimEnd();
    const header = FILE_HEADER.exec(line);
    if (header) {
      flushFile();
      file = header[1];
      continue;
    }
    if (line.startsWith('error: ')) {
      closeError();
      current = { message: line.slice('error: '.length) };
      continue;
    }
    const at = /^\s+at .*\((.+:\d+:\d+)\)$/.exec(line);
    if (at && current !== null) {
      current.where ??= at[1];
      continue;
    }
    const result = RESULT.exec(line);
    if (result) {
      closeError();
      const attempts = Number(result[3] ?? 1);
      if (result[1] === 'fail') {
        // Its own failed attempts: none of them passed on a retry.
        pending.splice(Math.max(0, pending.length - attempts), attempts);
      } else if (attempts > 1) {
        const errors = pending.splice(Math.max(0, pending.length - (attempts - 1)), attempts - 1);
        found.push({ file, name: result[2], errors });
      }
    }
  }
  flushFile();
  return found;
}

export function retriedTestsMarkdown(retried: readonly RetriedTest[]): string {
  const lines = ['### Tests that passed only on a retry', ''];
  if (retried.length === 0) {
    lines.push('None: every test that passed, passed on its first attempt.');
  } else {
    for (const test of retried) {
      lines.push(`- \`${test.file}\`${test.name ? `: ${test.name}` : ''}`);
      for (const error of test.errors) lines.push(`  - failed attempt: ${error}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

if (import.meta.main) {
  const path = process.argv[2];
  if (!path) {
    console.error('usage: bun scripts/test-retries.ts <bun test output>');
    process.exit(2);
  }
  process.stdout.write(retriedTestsMarkdown(findRetriedTests(readFileSync(path, 'utf8'))));
}
