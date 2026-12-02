import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { expectAtRest, expectNoHorizontalOverflow } from '../../fixtures/layout';
import { expect, test } from '../../fixtures/test';
import { InviteDialogPageObject } from '../../pages/invite.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';

test.describe('Invite dialog stage, tabs, and mobile bottom sheet @F14 @F31 @mobile @cross @sizes', () => {
  test('opens via DialogService, keeps single-height inert stage panels, and switches cleanly', async ({
    page,
    coordinator,
  }, testInfo) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const invite = new InviteDialogPageObject(page);

    try {
      await home.goto(coordinator.origin);
      await home.createRoom('Alice', 'Invite Suite');

      await room.inviteButton().click();
      await expect(invite.dialog()).toBeVisible();
      await expect(invite.stagePanels()).toHaveCount(3);
      await expect(invite.phonePanel()).toBeAttached();
      await expect(invite.phonePanel().locator('svg[mrQrCode]')).toHaveCount(0);
      const hPerson = (await invite.dialog().boundingBox())!.height;

      await invite.selectTab(/AI agent|Agente/i);
      await expect(invite.agentPanel()).toBeVisible();
      const hAgent = (await invite.dialog().boundingBox())!.height;
      expect(Math.abs(hAgent - hPerson)).toBeLessThanOrEqual(2);

      await invite.selectTab(/My phone|Meu celular/i);
      await expect(invite.phonePanel().locator('svg[mrQrCode]')).toBeVisible();
      const hPhone = (await invite.dialog().boundingBox())!.height;
      expect(Math.abs(hPhone - hPerson)).toBeLessThanOrEqual(2);

      await expectAccessible(page);
      await invite.close();

      const sheetSizes =
        testInfo.project.name === 'chromium-sizes'
          ? [
              { width: 390, height: 844 },
              { width: 390, height: 667 },
              { width: 390, height: 664 },
            ]
          : [{ width: 390, height: 844 }];

      for (const vp of sheetSizes) {
        await page.setViewportSize(vp);
        await room.inviteButton().click();
        await expect(invite.dialog()).toHaveClass(/mr-dialog--sheet-compact/);
        await expect(invite.dialog().locator('.mr-invite-stage__panel.is-active')).toHaveCSS('opacity', '1');
        // The sheet has slid up before its place on the screen is measured.
        await expectAtRest(page);
        const closeBox = await invite.dialog().locator('button.mr-btn--close').boundingBox();
        expect(closeBox).toBeTruthy();
        expect(closeBox!.y + closeBox!.height).toBeLessThanOrEqual(vp.height);
        await expectNoHorizontalOverflow(page);
        await expectAccessible(page);
        await invite.close();
      }
    } finally {
      await guards.assertClean();
    }
  });
});
