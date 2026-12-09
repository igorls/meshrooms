import { ScriptedAgent } from '../../fixtures/agent';
import { startDaemon } from '../../fixtures/daemon';
import { inviteAgentFromPage, waitForAgentsToReceive } from '../../fixtures/page-agents';
import { expect, requirePeerConnections, test } from '../../fixtures/test';
import { ComposerPage } from '../../pages/composer.page';
import { LobbyPage } from '../../pages/lobby.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { TranscriptPage } from '../../pages/transcript.page';

test('a signed agent card reaches a desktop host and a browser member and opens after Show @mobile', async ({
  page, people, relayCoordinator,
}) => {
  test.setTimeout(180_000);
  await requirePeerConnections(page);
  const daemon = await startDaemon({ roomService: relayCoordinator.origin });
  const agent = new ScriptedAgent('mr-card-');
  try {
    await page.goto(daemon.ticketUrl);
    await new RoomsHomePage(page).createRoom('Alex', 'Agent cards');
    const room = new RoomPageObject(page);
    await expect(room.title()).toHaveText('Agent cards');
    const roomId = new URL(page.url()).pathname.split('/r/')[1];
    const guest = await people.create('Browser');
    await guest.page.goto(relayCoordinator.origin + '/r/' + roomId);
    await new LobbyPage(guest.page).requestJoin('Grace');
    await expect(room.requestRow('Grace')).toBeVisible({ timeout: 20_000 });
    await room.admitSharing('Grace');
    await expect(new RoomPageObject(guest.page).title()).toHaveText('Agent cards', { timeout: 30_000 });

    await inviteAgentFromPage(page, agent, 'Builder');
    const composer = new ComposerPage(page);
    await expect(composer.connectionLine()).toContainText('Connected to 2 other devices', { timeout: 45_000 });
    await composer.sendMessage('@Builder share the build report');
    const replyTo = await waitForAgentsToReceive(new TranscriptPage(page).messageByText('share the build report'), { Builder: agent });
    agent.send('The build completed.', { replyTo, card: { file: 'web/e2e/fixtures/card-build-report.html', title: 'Build report' } });
    for (const reader of [page, guest.page]) {
      const transcript = new TranscriptPage(reader);
      await transcript.zoomOption('full').click({ timeout: 30_000 });
      const row = transcript.messageByText('The build completed.');
      const card = row.locator('mr-agent-card');
      await expect(card).toContainText('Build report', { timeout: 30_000 });
      await expect(card.locator('iframe')).toHaveCount(0);
      if (test.info().project.name === 'chromium-mobile') {
        const text = row.locator('.mr-message__text');
        const messageWidth = await text.evaluate(node => node.getBoundingClientRect().width);
        await expect.poll(() => card.evaluate(node => node.getBoundingClientRect().width)).toBeGreaterThanOrEqual(messageWidth - 1);
      }
      await card.getByRole('button', { name: 'Show', exact: true }).click();
      await expect(card.frameLocator('iframe').getByText('All build checks passed.')).toBeVisible({ timeout: 30_000 });
      await card.getByRole('button', { name: 'Hide', exact: true }).click();
      await expect(card.locator('iframe')).toHaveCount(0);
    }
  } finally {
    agent.stop();
    await daemon.stop();
  }
});
