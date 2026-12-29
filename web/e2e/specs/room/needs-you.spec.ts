import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { expectNoHorizontalOverflow } from '../../fixtures/layout';
import { expect, test } from '../../fixtures/test';
import { NeedsYouPageObject } from '../../pages/needs-you.page';
import { RoomPageObject } from '../../pages/room.page';
import { SidePanePage } from '../../pages/side-pane.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';

test.describe('Needs you attention bar @F9 @F14 @mobile', () => {
  test('collects mentions and clear-all marks items seen across reload', async ({
    page,
    coordinator,
    people,
  }, testInfo) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const needsYou = new NeedsYouPageObject(page);

    try {
      await home.goto(coordinator.origin);
      await home.createRoom('Alice', 'Attention Suite');
      await room.inviteButton().click();
      const inviteUrl = await page.locator('mr-person-invite input').inputValue();
      await page.locator('dialog[mrDialog] button.mr-btn--close').click();

      const bob = await people.create('Bob');
      await bob.page.goto(inviteUrl);
      await bob.page.locator('input').first().fill('Bob');
      await bob.page.locator('button[type="submit"]').click();
      await room.admitButton('Bob').click();

      await bob.page.locator('textarea').first().fill('@Alice please check this decision');
      await bob.page.locator('mr-composer button[type="submit"]').click();

      if (!testInfo.project.name.includes('mobile')) {
        // Beside the chat, Work's first page lists what needs you: the bar over the chat does not say it twice.
        const work = new SidePanePage(page);
        await expect(work.home().locator('[data-work-need]')).toHaveCount(1);
        await expect(needsYou.chips()).toHaveCount(0);
        await room.closePanel();
        await expect(room.workToggle()).toContainText('1');
      }
      await expect(needsYou.chips().first()).toBeVisible();
      await expect(needsYou.liveStatus()).toContainText(/needs you|precisa de você/i);

      await needsYou.clearAll();
      await expect(needsYou.chips()).toHaveCount(0);

      await page.reload();
      await expect(room.title()).toHaveText('Attention Suite');
      await expect(needsYou.chips()).toHaveCount(0);
      await expectNoHorizontalOverflow(page);
      await expectAccessible(page);
    } finally {
      await guards.assertClean();
    }
  });
});
