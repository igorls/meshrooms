import { createServer } from 'node:net';
import { test as base, expect, type Page } from '@playwright/test';
import { startCoordinator, type CoordinatorHandle } from './coordinator';
import { PeopleFactory } from './people';

export async function freePort(): Promise<number> {
  return await new Promise<number>((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', rejectPort);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        rejectPort(new Error('Could not allocate free port'));
        return;
      }
      const { port } = addr;
      srv.close(() => resolvePort(port));
    });
  });
}

export interface WorkerFixtures {
  coordinator: CoordinatorHandle;
  relayCoordinator: CoordinatorHandle;
}

export interface TestFixtures {
  people: PeopleFactory;
}

export const test = base.extend<TestFixtures, WorkerFixtures>({
  coordinator: async ({}, use) => {
    const port = await freePort();
    const coord = await startCoordinator({ port });
    await use(coord);
    await coord.stop();
  },
  relayCoordinator: [
    async ({}, use) => {
      const port = await freePort();
      const coord = await startCoordinator({ port, relay: true });
      await use(coord);
      await coord.stop();
    },
    { scope: 'worker' },
  ],
  people: async ({ browser }, use, testInfo) => {
    const locale = testInfo.project.use.locale ?? 'en-US';
    const timezoneId = testInfo.project.use.timezoneId ?? 'UTC';
    const factory = new PeopleFactory(browser, locale, timezoneId, requirePeerConnections);
    await use(factory);
    await factory.closeAll();
  },
});

/**
 * Skips the running test where the browser has no WebRTC. Playwright's mobile WebKit on Windows has no
 * RTCPeerConnection, so two devices there never connect and nothing one sends reaches the other. Wherever WebRTC
 * exists, the test runs as usual.
 */
export async function requirePeerConnections(page: Page): Promise<void> {
  const supported = await page.evaluate(() => typeof RTCPeerConnection !== 'undefined');
  test.skip(!supported, 'This browser build has no WebRTC (mobile WebKit on Windows), so devices cannot connect.');
}

export { expect };
