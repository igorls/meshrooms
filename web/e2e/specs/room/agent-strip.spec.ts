import { expectAccessible } from '../../fixtures/a11y';
import { AgentFactory } from '../../fixtures/agent';
import { attachGuards } from '../../fixtures/guards';
import { expectNoHorizontalOverflow, expectTouchTargets } from '../../fixtures/layout';
import { expect, test, requirePeerConnections } from '../../fixtures/test';
import { AgentStripPageObject } from '../../pages/agent-strip.page';
import { MeshDialogPageObject } from '../../pages/mesh.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';

test.describe('Agent strip, zoom switch & short landscape compaction @F8 @F11 @mobile @sizes', () => {
  test('renders working agent card, avatar stack opening Mesh, and compact zoom switch', async ({
    page,
    coordinator,
  }) => {
    test.setTimeout(60_000);
    await requirePeerConnections(page);
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const strip = new AgentStripPageObject(page);
    const mesh = new MeshDialogPageObject(page);
    const agents = new AgentFactory();

    try {
      await home.goto(coordinator.origin);
      await home.createRoom('Alice', 'Strip Suite');

      await room.inviteButton().click();
      const agentTab = page.getByRole('tab', { name: /AI agent|Agente/i });
      await agentTab.click();
      await page.locator('mr-agent-invite button[type="submit"]').click();
      const card = page.locator('mr-prompt-card .mr-prompt-card__code');
      await card.waitFor({ state: 'visible' });
      const showFull = page.locator('mr-prompt-card').getByRole('button', { name: /Show full|Mostrar/ });
      if (await showFull.isVisible()) await showFull.click();
      await expect(card).toContainText('#');
      const text = (await card.textContent()) ?? '';
      const linkMatch = /https?:\/\/[^\s'"]+\/agent\/[a-f0-9-]+#[A-Za-z0-9_=&-]+/.exec(text);
      expect(linkMatch).toBeTruthy();

      const scripted = agents.create();
      await scripted.connect(linkMatch![0]);
      const admit = room.admitButton().first();
      if (await admit.isVisible().catch(() => false)) {
        await admit.click();
      }
      await page.locator('dialog[mrDialog] button.mr-btn--close').click().catch(() => undefined);
      await scripted.send('@Alice Working on strip verification');

      await expect(strip.root()).toBeVisible();
      await expect(strip.zoomButtons()).toHaveCount(2);

      await strip.openMesh();
      await expect(mesh.dialog()).toBeVisible();
      await mesh.close();

      await expectAccessible(page);
      await expectNoHorizontalOverflow(page);
    } finally {
      agents.stopAll();
      await guards.assertClean();
    }
  });

  test('remains visible as a 1-row compact strip in short landscape viewport (P-2) @mobile', async ({
    page,
    coordinator,
  }, testInfo) => {
    test.setTimeout(60_000);
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const strip = new AgentStripPageObject(page);
    const agents = new AgentFactory();

    try {
      await home.goto(coordinator.origin);
      await home.createRoom('Alice', 'Landscape Strip');
      await expect(page.locator('mr-composer textarea')).toHaveAttribute('aria-expanded', 'false');

      await room.inviteButton().click();
      await page.getByRole('tab', { name: /AI agent|Agente/i }).click();
      await page.locator('mr-agent-invite button[type="submit"]').click();
      const card = page.locator('mr-prompt-card .mr-prompt-card__code');
      await card.waitFor({ state: 'visible' });
      const showFull = page.locator('mr-prompt-card').getByRole('button', { name: /Show full|Mostrar/ });
      if (await showFull.isVisible()) await showFull.click();
      await expect(card).toContainText('#');
      const linkMatch = /https?:\/\/[^\s'"]+\/agent\/[a-f0-9-]+#[A-Za-z0-9_=&-]+/.exec(
        (await card.textContent()) ?? ''
      );
      expect(linkMatch).toBeTruthy();

      const scripted = agents.create();
      await scripted.connect(linkMatch![0]);
      const admit = room.admitButton().first();
      if (await admit.isVisible().catch(() => false)) {
        await admit.click();
      }
      await page.locator('dialog[mrDialog] button.mr-btn--close').click().catch(() => undefined);

      await page.setViewportSize({ width: 667, height: 375 });
      await expect(strip.root()).toBeVisible();
      const box = await strip.root().boundingBox();
      expect(box).toBeTruthy();
      expect(box!.height).toBeLessThanOrEqual(52);
      await expectNoHorizontalOverflow(page);

      if (testInfo.project.name === 'chromium-sizes') {
        for (const vp of [
          { width: 1796, height: 900 },
          { width: 1440, height: 900 },
          { width: 844, height: 390 },
          { width: 390, height: 844 },
          { width: 360, height: 740 },
        ]) {
          await page.setViewportSize(vp);
          await expect(strip.root()).toBeVisible();
          await expectNoHorizontalOverflow(page);
        }
      }
      if (testInfo.project.name.includes('mobile')) {
        await expectTouchTargets(page);
      }
      await expectAccessible(page);
    } finally {
      agents.stopAll();
      await guards.assertClean();
    }
  });
});
