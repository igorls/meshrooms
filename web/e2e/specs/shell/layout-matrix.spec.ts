import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { AgentFactory } from '../../fixtures/agent';
import { attachGuards } from '../../fixtures/guards';
import {
  expectAtRest,
  expectNestedCardAudit,
  expectNoHorizontalOverflow,
  expectTypeScaleFloor,
} from '../../fixtures/layout';
import { ComposerPage } from '../../pages/composer.page';
import { DevicesPageObject } from '../../pages/devices.page';
import { InviteDialogPageObject } from '../../pages/invite.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { ThisWorkPage } from '../../pages/this-work.page';

const MATRIX_VIEWPORTS = [
  { name: 'wide-1796', width: 1796, height: 900 },
  { name: 'desktop-1440', width: 1440, height: 900 },
  { name: 'pane-beside-1151', width: 1151, height: 900 },
  { name: 'pane-cover-1150', width: 1150, height: 900 },
  { name: 'wide-761', width: 761, height: 900 },
  { name: 'compact-760', width: 760, height: 900 },
  { name: 'mobile-390', width: 390, height: 844 },
  { name: 'short-phone-390x667', width: 390, height: 667 },
  { name: 'iphone-visible-390x664', width: 390, height: 664 },
  { name: 'tight-phone-360x740', width: 360, height: 740 },
  { name: 'short-landscape-844x390', width: 844, height: 390 },
] as const;

test.describe('M6 Shell layout matrix (type floor >=11px, nested cards, overflow, light & dark) @F1 @F2 @mobile @sizes', () => {
  test('passes layout, overflow, >=11px type floor, and nested-card audit across breakpoints in light & dark', async ({
    page,
    relayCoordinator,
  }, testInfo) => {
    test.setTimeout(120_000);
    const guards = await attachGuards(page, relayCoordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const composer = new ComposerPage(page);
    const work = new ThisWorkPage(page);
    const invite = new InviteDialogPageObject(page);
    const devices = new DevicesPageObject(page);
    const agents = new AgentFactory();

    try {
      await home.goto(relayCoordinator.origin);
      await expect(home.nameInput()).toBeVisible({ timeout: 15_000 });
      await expectTypeScaleFloor(page, 11);
      await expectNestedCardAudit(page);
      await expectNoHorizontalOverflow(page);

      await home.createRoom('Ada', 'Layout Matrix Room');
      await expect(room.title()).toHaveText('Layout Matrix Room');
      await composer.sendMessage('Matrix message check');

      // Invite an agent so agent strip & short landscape compaction are exercised
      await room.inviteButton().click();
      await invite.selectTab(/AI agent|Agente/i);
      const link = await invite.createAgentInvite('MatrixAgent');
      const match = /https?:\/\/[^\s'"]+\/agent\/[a-f0-9-]+#[A-Za-z0-9_=&-]+/.exec(link);
      expect(match).toBeTruthy();
      await invite.close();

      const scripted = agents.create();
      await scripted.connect(match![0]);
      const admit = room.admitButton().first();
      if (await admit.isVisible().catch(() => false)) {
        await admit.click();
      }
      // Wide screens split the roster and conversation controls across two strips.
      const roster = page.locator('mr-agent-strip .mr-agent-strip__roster');
      await expect(roster).toBeVisible({ timeout: 15_000 });

      const viewports = testInfo.project.name === 'chromium-mobile'
        ? [
            { name: 'mobile-390', width: 390, height: 844 },
            { name: 'short-phone-390x667', width: 390, height: 667 },
          ]
        : MATRIX_VIEWPORTS;

      for (const theme of ['light', 'dark'] as const) {
        await page.evaluate((t) => {
          document.documentElement.setAttribute('data-theme', t);
        }, theme);

        for (const vp of viewports) {
          await page.setViewportSize({ width: vp.width, height: vp.height });
          await page.evaluate(
            () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
          );
          await expectNoHorizontalOverflow(page);
          await expectTypeScaleFloor(page, 11);
          await expectNestedCardAudit(page);

          // Composer fits inside viewport
          const composerBox = await page.locator('mr-composer').boundingBox();
          expect(composerBox).toBeTruthy();
          expect(composerBox!.y + composerBox!.height).toBeLessThanOrEqual(vp.height + 2);

          if (vp.width === 760) {
            await expect(room.header()).toHaveClass(/is-compact/);
          }
          if (vp.width === 761) {
            await expect(room.header()).not.toHaveClass(/is-compact/);
          }
          if (vp.width === 844 && vp.height === 390) {
            await expect(roster).toBeVisible();
          }
          if (vp.width === 1150) {
            await room.openThisWork();
            await expect(work.coveringBackButton()).toBeVisible();
            await room.sidePanel().getByRole('button', { name: /Close/i }).click();
          }
          if (vp.width === 1151) {
            await room.openThisWork();
            await expect(work.coveringBackButton()).toBeHidden();
            await room.sidePanel().getByRole('button', { name: /Close/i }).click();
          }
        }

        // Check Invite sheet actions visible at 390x667
        await page.setViewportSize({ width: 390, height: 667 });
        await room.inviteButton().click();
        await expect(invite.dialog()).toBeVisible();
        await expectAtRest(page);
        const closeBox = await invite.dialog().locator('button.mr-btn--close').boundingBox();
        expect(closeBox).toBeTruthy();
        expect(closeBox!.y + closeBox!.height).toBeLessThanOrEqual(667);
        await expectTypeScaleFloor(page, 11);
        await expectNestedCardAudit(page);
        await invite.close();
      }

      // Check /devices in both themes
      await devices.goto(relayCoordinator.origin);
      for (const theme of ['light', 'dark'] as const) {
        await page.evaluate((t) => {
          document.documentElement.setAttribute('data-theme', t);
        }, theme);
        await expectNoHorizontalOverflow(page);
        await expectTypeScaleFloor(page, 11);
        await expectNestedCardAudit(page);
        await expectAccessible(page);
      }

      await guards.assertClean();
    } finally {
      agents.stopAll();
    }
  });
});
