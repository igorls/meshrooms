import { expect, test, requirePeerConnections } from '../../fixtures/test';
import { AGENT_ROOM_LIMIT } from '@domain/collab';
import { ScriptedAgent } from '../../fixtures/agent';
import { attachGuards } from '../../fixtures/guards';
import { createRoomFromPage, inviteAgentFromPage, waitForAgentsToReceive } from '../../fixtures/page-agents';
import { ComposerPage } from '../../pages/composer.page';
import { TranscriptPage } from '../../pages/transcript.page';

test.describe('M2 agent pause banner (#162) & human mention unpause @F13 @F20 @mobile', () => {
  test('shows verbatim PauseBanner after AGENT_ROOM_LIMIT agent messages and clears when human mentions agent', async ({
    page,
    coordinator,
  }) => {
    test.setTimeout(180_000);
    await requirePeerConnections(page);
    const guards = await attachGuards(page, coordinator.origin);
    const agent = new ScriptedAgent('mr-pause-agent-');

    try {
      // The page hosts the room and makes the agent's link from its invite dialog, so the link carries its secret.
      await createRoomFromPage(page, coordinator.origin, 'Operator', 'Pause Floor');
      await inviteAgentFromPage(page, agent, 'Worker');

      const transcript = new TranscriptPage(page);
      const composer = new ComposerPage(page);

      await expect(composer.connectionLine()).toContainText('Connected to 1 other device', { timeout: 25_000 });
      await composer.sendMessage('@Worker please run the checklist');
      const triggerId = await waitForAgentsToReceive(transcript.messageByText('please run the checklist'), { Worker: agent });

      for (let i = 1; i <= AGENT_ROOM_LIMIT; i++) {
        agent.send(`Burst step ${i}`, { replyTo: triggerId });
      }

      await expect(transcript.pauseBanner()).toContainText(
        `Agents paused after ${AGENT_ROOM_LIMIT} agent messages. Mention an agent or reply to one to let them continue.`,
        { timeout: 20_000 }
      );

      // Mentioning the agent clears the pause banner
      await composer.input().click();
      await composer.input().pressSequentially('@Work', { delay: 15 });
      await expect(composer.mentionOptions().first()).toBeVisible();
      await composer.input().press('Enter');
      await composer.input().pressSequentially('please continue', { delay: 15 });
      await composer.sendButton().click();

      await expect(transcript.pauseBanner()).toBeEmpty({ timeout: 15_000 });

      await guards.assertClean();
    } finally {
      agent.stop();
    }
  });
});
