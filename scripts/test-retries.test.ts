import { expect, test } from 'bun:test';
import { findRetriedTests, retriedTestsMarkdown } from './test-retries';

// What `bun test --retry=2` prints without a terminal: every failed attempt's error, a (fail) line only for a test that
// failed all of them, and nothing for a test that passed (here "passes on the second attempt" in flaky.test.ts).
const PIPED = `bun test v1.4.5 (a7733435c)

server/always.test.ts:
1 | import { expect, test } from 'bun:test';
2 | test('always fails', () => {
3 |   expect(1).toBe(2);
                ^
error: expect(received).toBe(expected)

Expected: 2
Received: 1

      at <anonymous> (/repo/server/always.test.ts:3:13)
                ^
error: expect(received).toBe(expected)

      at <anonymous> (/repo/server/always.test.ts:3:13)
                ^
error: expect(received).toBe(expected)

      at <anonymous> (/repo/server/always.test.ts:3:13)
(fail) always fails (attempt 3) [0.11ms]

server/flaky.test.ts:
4 |   n++;
5 |   expect(n).toBe(2);
                ^
error: expect(received).toBe(expected)

Expected: 2
Received: 1

      at <anonymous> (C:\\repo\\server\\flaky.test.ts:5:13)

server/steady.test.ts:

 3 pass
 1 fail
 3 expect() calls
Ran 4 tests across 3 files. [18.00ms]
`;

test('a test that passed on a retry shows as failed attempts no (fail) line accounts for', () => {
  expect(findRetriedTests(PIPED)).toEqual([
    { file: 'server/flaky.test.ts', errors: ['expect(received).toBe(expected) (C:\\repo\\server\\flaky.test.ts:5:13)'] },
  ]);
});

test('with a terminal, the (pass) line with its attempt names the test; colours are ignored', () => {
  const tty = [
    '\u001b[1mserver/node.test.ts:\u001b[0m',
    'error: Test "joins the room" timed out after 20000ms',
    '\u001b[32m(pass)\u001b[0m joins the room (attempt 2) [20012.00ms]',
    '(pass) leaves the room [3.00ms]',
    'error: expect(received).toBe(expected)',
    '(fail) closes the room [2.00ms]',
  ].join('\n');
  expect(findRetriedTests(tty)).toEqual([
    { file: 'server/node.test.ts', name: 'joins the room', errors: ['Test "joins the room" timed out after 20000ms'] },
  ]);
});

test('a run with no retries says so', () => {
  expect(findRetriedTests('server/a.test.ts:\n(pass) works [1.00ms]\n\n 1 pass\n')).toEqual([]);
  expect(retriedTestsMarkdown([])).toContain('None');
  expect(retriedTestsMarkdown(findRetriedTests(PIPED))).toContain('- `server/flaky.test.ts`\n  - failed attempt: expect(received)');
});
