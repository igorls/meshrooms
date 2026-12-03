import { randomUUID } from 'node:crypto';
import { expect, test, requirePeerConnections } from '../../fixtures/test';
import { AGENT_ROOM_LIMIT } from '@domain/collab';
import { ScriptedAgent } from '../../fixtures/agent';
import { attachGuards } from '../../fixtures/guards';
import { ComposerPage } from '../../pages/composer.page';
import { LobbyPage } from '../../pages/lobby.page';
import { RoomPageObject } from '../../pages/room.page';
import { TranscriptPage } from '../../pages/transcript.page';

async function createRoomWithAgent(origin: string, roomTitle: string) {
  const keyPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const rawPub = await crypto.subtle.exportKey('raw', keyPair.publicKey);
  const publicKey = Buffer.from(rawPub).toString('base64');
  const roomId = randomUUID();
  const hostSession = randomUUID();

  async function command(action: string, payload: Record<string, unknown>) {
    const cmd = {
      protocol: 'meshrooms-browser-v1',
      origin,
      id: randomUUID(),
      at: Date.now(),
      action,
      roomId,
      payload,
    };
    const encoded = new TextEncoder().encode(JSON.stringify(cmd));
    const sig = Buffer.from(
      await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keyPair.privateKey, encoded),
    ).toString('base64');
    const res = await fetch(`${origin}/api/lobby`, {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        'X-Meshrooms-Protocol': '1',
        'X-Real-IP': '198.51.100.241',
      },
      body: JSON.stringify({ command: cmd, publicKey, signature: sig }),
    });
    if (!res.ok) throw new Error(`${action} failed: ${res.status}`);
    return (await res.json()) as Record<string, unknown>;
  }

  await command('create', { name: 'Host', title: roomTitle, label: 'Scripted host' });
  const invite = await command('agent-invite', { name: 'Worker' });
  return {
    roomId,
    roomUrl: `${origin}/r/${roomId}`,
    agentLink: `${origin}/agent/${roomId}#${String(invite['token'])}`,
    async admitPending() {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const st = await command('status', { session: hostSession });
        const reqs = Array.isArray(st['requests']) ? (st['requests'] as Array<{ id?: string }>) : [];
        if (reqs.length > 0 && reqs[0]?.id) {
          for (const r of reqs) {
            if (r.id) await command('decide', { requestId: r.id, admit: true });
          }
          return;
        }
        await new Promise(r => setTimeout(r, 150));
      }
      throw new Error('Timed out waiting for join request on scripted host');
    },
  };
}

test.describe('M2 agent pause banner (#162) & human mention unpause @F13 @F20 @mobile', () => {
  test('shows verbatim PauseBanner after AGENT_ROOM_LIMIT agent messages and clears when human mentions agent', async ({
    page,
    coordinator,
  }) => {
    test.setTimeout(180_000);
    await requirePeerConnections(page);
    const guards = await attachGuards(page, coordinator.origin);
    const scripted = await createRoomWithAgent(coordinator.origin, 'Pause Floor');
    const agent = new ScriptedAgent('mr-pause-agent-');

    try {
      agent.connect(scripted.agentLink, { harness: 'claude', model: 'sonnet' });

      const lobby = new LobbyPage(page);
      const room = new RoomPageObject(page);
      const transcript = new TranscriptPage(page);
      const composer = new ComposerPage(page);

      await page.goto(scripted.roomUrl);
      await lobby.requestJoin('Operator');
      await scripted.admitPending();
      await expect(room.title()).toHaveText('Pause Floor', { timeout: 15_000 });

      await composer.sendMessage('@Worker please run the checklist');
      await expect(transcript.messageByText('please run the checklist')).toBeVisible({ timeout: 15_000 });

      let triggerId: string | undefined;
      const deadline = Date.now() + 15_000;
      while (!triggerId && Date.now() < deadline) {
        const heard = agent.listen({ fromStart: true, waitSeconds: 3 });
        triggerId = heard.messages.find((m) => m.text?.includes('please run the checklist'))?.id;
      }
      expect(triggerId).toBeTruthy();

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
