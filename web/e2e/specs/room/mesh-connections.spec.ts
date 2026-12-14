import { expectAccessible } from '../../fixtures/a11y';
import { AgentFactory } from '../../fixtures/agent';
import { startDaemon } from '../../fixtures/daemon';
import { attachGuards } from '../../fixtures/guards';
import { expect, test } from '../../fixtures/test';
import { MeshDialogPageObject } from '../../pages/mesh.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';

async function connectOneAgent(page: import('@playwright/test').Page, room: RoomPageObject, agents: AgentFactory) {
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
  await expect(page.locator('mr-agent-strip:not(.roster-only)')).toBeVisible({ timeout: 15_000 });
}

test.describe('Mesh Connections switch & local-page visibility @F10 @F11 @F34 @mobile', () => {
  test('shows Connections switch in hosted mode and hides it on local daemon page', async ({
    page,
    coordinator,
    people,
  }) => {
    test.setTimeout(90_000);
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const mesh = new MeshDialogPageObject(page);
    const agents = new AgentFactory();
    const daemon = await startDaemon({ roomService: coordinator.origin });
    const localPerson = await people.create('Local');
    const localGuards = await attachGuards(localPerson.page, daemon.origin);

    try {
      await home.goto(coordinator.origin);
      const roomId = await home.createRoom('Alice', 'Connections Suite');
      await connectOneAgent(page, room, agents);

      await room.openMesh();
      await expect(mesh.dialog()).toBeVisible();
      await expect(mesh.viewSwitch()).toBeVisible();
      await mesh.switchToConnections();
      await expect(mesh.legend()).toBeVisible();
      await expect(mesh.dialog().locator('button[mrMeshNode].is-you')).toHaveCSS('opacity', '1');
      await expectAccessible(page);
      await mesh.close();

      daemon.joinRoom!(`${coordinator.origin}/r/${roomId}`, 'LocalBob');
      await room.admitButton('LocalBob').click();

      await localPerson.page.goto(daemon.ticketUrl);
      await localPerson.page.waitForURL(/\/rooms$/);
      const localHome = new RoomsHomePage(localPerson.page);
      await expect(localHome.recentRoomLink('Connections Suite')).toBeVisible({ timeout: 15_000 });
      await localHome.recentRoomLink('Connections Suite').click();

      const localRoom = new RoomPageObject(localPerson.page);
      const localMesh = new MeshDialogPageObject(localPerson.page);
      await expect(localPerson.page.locator('mr-agent-strip:not(.roster-only)')).toBeVisible({ timeout: 15_000 });
      await localRoom.openMesh();
      await expect(localMesh.dialog()).toBeVisible();
      await expect(localMesh.viewSwitch()).toHaveCount(0);
      await localMesh.close();
    } finally {
      await guards.assertClean();
      await localGuards.assertClean();
      agents.stopAll();
      await daemon.stop();
    }
  });
});
