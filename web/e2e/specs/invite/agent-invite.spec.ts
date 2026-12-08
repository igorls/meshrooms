import { expectAccessible } from '../../fixtures/a11y';
import { AgentFactory } from '../../fixtures/agent';
import { attachGuards } from '../../fixtures/guards';
import { expect, test } from '../../fixtures/test';
import { InviteDialogPageObject } from '../../pages/invite.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';

test.describe('Agent invite prompt & BentoKit #164 link-only flow @F8 @F14 @F31', () => {
  test('navigates harnesses with keyboard arrows, shows BentoKit link-only copy, and connects a scripted agent', async ({
    page,
    coordinator,
  }) => {
    test.setTimeout(60_000);
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const invite = new InviteDialogPageObject(page);
    const agents = new AgentFactory();

    try {
      await home.goto(coordinator.origin);
      await home.createRoom('Alice', 'Agent Invite Suite');

      await room.inviteButton().click();
      await invite.selectTab(/AI agent|Agente/i);

      await invite.selectHarness('BentoKit');
      await expect(invite.agentPanel()).toContainText(/Create one-time link|Criar link único/i);

      const url = await invite.createAgentInvite('Bento');
      expect(url).toContain('/agent/');
      // The whole link, with its secret: the agent proves its key with it.
      expect(url).toMatch(/#[A-Za-z0-9_-]+&k=[A-Za-z0-9_-]{43}(&h=[0-9a-f]{32,64})?$/);

      const scripted = agents.create();
      await scripted.connect(url);
      await expect(invite.agentPanel()).toContainText(/is connected|está conectado/i);
      await expectAccessible(page);
      await invite.close();
    } finally {
      agents.stopAll();
      await guards.assertClean();
    }
  });
});
