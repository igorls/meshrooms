import { createServer } from 'node:net';
import { test as base, expect } from '@playwright/test';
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
    const factory = new PeopleFactory(browser, locale, timezoneId);
    await use(factory);
    await factory.closeAll();
  },
});

export { expect };
