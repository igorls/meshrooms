import { expectAccessible } from '../../fixtures/a11y';
import { AgentFactory } from '../../fixtures/agent';
import { attachGuards } from '../../fixtures/guards';
import { expectNoHorizontalOverflow } from '../../fixtures/layout';
import { expect, test } from '../../fixtures/test';
import { MeshDialogPageObject } from '../../pages/mesh.page';
import { RoomSettingsPageObject } from '../../pages/room-settings.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';

test.describe('Mesh dialog & mobile bottom sheet @F10 @mobile @cross', () => {
  test('opens via DialogService, picks a node, mentions member into composer, and adapts as bottom sheet <=760px', async ({
    page,
    coordinator,
  }) => {
    test.setTimeout(60_000);
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const mesh = new MeshDialogPageObject(page);
    const settings = new RoomSettingsPageObject(page);
    const agents = new AgentFactory();

    try {
      await home.goto(coordinator.origin);
      await home.createRoom('Alice', 'Mesh Suite');

      await room.inviteButton().click();
      await page.getByRole('tab', { name: /AI agent|Agente/i }).click();
      await page.locator('mr-agent-invite button[type="submit"]').click();
      const card = page.locator('mr-prompt-card .mr-prompt-card__code');
      await card.waitFor({ state: 'visible' });
      const showFull = page.locator('mr-prompt-card').getByRole('button', { name: /Show full|Mostrar/i });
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
      await expect(page.locator('mr-agent-strip')).toBeVisible({ timeout: 15_000 });

      await room.openMesh();
      await expect(mesh.dialog()).toBeVisible();
      await expect(mesh.nodes().first()).toBeVisible();

      await mesh.nodes().first().click();
      await expect(mesh.detail()).toBeVisible();
      const mentionBtn = mesh.detail().getByRole('button', { name: /Mention|Mencionar/i });
      if (await mentionBtn.isVisible().catch(() => false)) {
        await mentionBtn.click();
        await expect(page.locator('mr-composer textarea')).toHaveValue(/@/);
        await room.openMesh();
      }
      await mesh.openMembers();
      await expect(settings.pageOf('members')).toBeVisible();
      await expectAccessible(page);
      await settings.close();

      // Mobile <=760px bottom sheet presentation.
      await page.setViewportSize({ width: 390, height: 844 });
      await room.openMesh();
      await expect(mesh.dialog()).toHaveClass(/mr-dialog--sheet-compact/);
      await expectNoHorizontalOverflow(page);
      await expectAccessible(page);
      await mesh.close();
    } finally {
      agents.stopAll();
      await guards.assertClean();
    }
  });
});
