import { readFileSync } from 'node:fs';
import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { startDaemon } from '../../fixtures/daemon';
import { attachGuards } from '../../fixtures/guards';
import { expectNoHorizontalOverflow } from '../../fixtures/layout';
import { LocalAgentsPageObject } from '../../pages/local.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';

test.describe('Local page & verified release daemon UI @F34 @mobile', () => {
  test('serves verified UI cleanly, hides hosted-only controls, creates room, and opens local agents', async ({
    page,
    coordinator,
  }) => {
    test.setTimeout(60_000);
    const mode = process.env['MESHROOMS_DAEMON_MODE'] === 'release' ? 'release' : 'source';
    const daemon = await startDaemon({ mode, roomService: coordinator.origin });
    const guards = await attachGuards(page, daemon.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const local = new LocalAgentsPageObject(page);

    try {
      if (daemon.mode === 'release' && daemon.logPath) {
        expect(readFileSync(daemon.logPath, 'utf8')).toContain('serving the verified UI');
      }

      const ticket = new URL(daemon.ticketUrl);
      await page.goto(`${daemon.origin}/${ticket.hash}`);
      await expect(home.heading()).toBeVisible();
      expect(new URL(page.url()).hash).toBe('');

      await expect(page.locator('mr-phone-code-entry')).toHaveCount(0);
      await home.createRoom('Alice', 'Local Page Suite');
      await expect(room.title()).toHaveText('Local Page Suite', { timeout: 15_000 });

      await room.openDetails();
      await expect(local.root()).toBeVisible({ timeout: 15_000 });
      await expectNoHorizontalOverflow(page);
      await expectAccessible(page);
    } finally {
      await guards.assertClean();
      await daemon.stop();
    }
  });
});
