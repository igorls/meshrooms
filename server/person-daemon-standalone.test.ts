/** Real daemon running the person's runner in a process of its own (split from person-pairing.test.ts). */
import { test } from 'bun:test';
import { usePersonSandbox } from './person-test-kit';
import { runPersonDaemonTest } from './person-daemon-kit';

usePersonSandbox();

test('the real daemon runs the person\'s runner like an agent\'s (in a process of its own), serves the local API, and lets a closed room go', async () => {
  await runPersonDaemonTest(false);
}, 180_000);
