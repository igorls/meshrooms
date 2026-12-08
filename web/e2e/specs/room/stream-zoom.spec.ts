import { expect, test, requirePeerConnections } from '../../fixtures/test';
import { ScriptedAgent } from '../../fixtures/agent';
import { attachGuards } from '../../fixtures/guards';
import { createRoomFromPage, inviteAgentFromPage, waitForAgentsToReceive } from '../../fixtures/page-agents';
import { ComposerPage } from '../../pages/composer.page';
import { TranscriptPage } from '../../pages/transcript.page';

test.describe('M2 stream zoom (Response Stack #158 & persistence) @F8 @F16 @F17 @mobile', () => {
  test('collapses agent bursts into mr-response-stack in Outcomes mode, expands in Full stream, and persists zoom across reload', async ({
    page,
    coordinator,
  }) => {
    test.setTimeout(90_000);
    await requirePeerConnections(page);
    const guards = await attachGuards(page, coordinator.origin);
    const agent1 = new ScriptedAgent('mr-zoom-a-');
    const agent2 = new ScriptedAgent('mr-zoom-b-');

    try {
      // The page hosts the room and makes each agent's link from its invite dialog, so each link carries its secret.
      await createRoomFromPage(page, coordinator.origin, 'Reviewer', 'Zoom Stream');
      await inviteAgentFromPage(page, agent1, 'BotAlpha', { harness: 'codex', model: 'gpt-5' });
      await inviteAgentFromPage(page, agent2, 'BotBeta');

      const transcript = new TranscriptPage(page);
      const composer = new ComposerPage(page);
      // Admission finishes before the host has live channels to both agents.
      await expect(composer.connectionLine()).toContainText('Connected to 2 other devices', { timeout: 25_000 });
      await composer.sendMessage('@BotAlpha @BotBeta please check the build');
      const replyTo = await waitForAgentsToReceive(transcript.messageByText('please check the build'), {
        BotAlpha: agent1, BotBeta: agent2,
      });

      // Post consecutive multi-agent replies so focused mode collapses them into a stack.
      agent1.send('Agent step 1', { replyTo });
      agent2.send('Agent step 2', { replyTo });
      agent1.send('Blocker: @Reviewer please check step 3', { replyTo });

      await expect(transcript.zoomSwitch()).toBeVisible({ timeout: 15_000 });
      await expect(transcript.stacks().first()).toBeVisible({ timeout: 15_000 });
      await expect(transcript.stacks().first()).toContainText('3 agent replies');

      // Switch to Full stream -> individual messages appear cleanly
      await transcript.zoomOption('full').click();
      await expect(transcript.messageByText('Agent step 1')).toBeVisible({ timeout: 10_000 });
      await expect(transcript.messageByText('Agent step 2')).toBeVisible();
      await expect(transcript.stacks()).toHaveCount(0);

      // Reload persists Full stream zoom
      await page.reload();
      await expect(transcript.zoomOption('full')).toHaveAttribute('aria-pressed', 'true', {
        timeout: 15_000,
      });
      await expect(transcript.messageByText('Agent step 1')).toBeVisible({ timeout: 10_000 });

      // Switch back to Humans & Outcomes
      await transcript.zoomOption('focused').click();
      await expect(transcript.stacks().first()).toBeVisible({ timeout: 10_000 });

      await guards.assertClean();
    } finally {
      agent1.stop();
      agent2.stop();
    }
  });
});
