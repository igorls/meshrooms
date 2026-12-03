import { randomUUID } from 'node:crypto';
import { expect, test, requirePeerConnections } from '../../fixtures/test';
import { ScriptedAgent } from '../../fixtures/agent';
import { attachGuards } from '../../fixtures/guards';
import { LobbyPage } from '../../pages/lobby.page';
import { RoomPageObject } from '../../pages/room.page';
import { TranscriptPage } from '../../pages/transcript.page';

async function createRoomWithAgentAndHostApi(origin: string, roomTitle: string) {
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
        'X-Real-IP': '198.51.100.240',
      },
      body: JSON.stringify({ command: cmd, publicKey, signature: sig }),
    });
    if (!res.ok) throw new Error(`${action} failed: ${res.status}`);
    return (await res.json()) as Record<string, unknown>;
  }

  await command('create', { name: 'Host', title: roomTitle, label: 'Scripted host' });
  const invite1 = await command('agent-invite', { name: 'BotAlpha' });
  const invite2 = await command('agent-invite', { name: 'BotBeta' });
  return {
    roomId,
    roomUrl: `${origin}/r/${roomId}`,
    agentLinks: [
      `${origin}/agent/${roomId}#${String(invite1['token'])}`,
      `${origin}/agent/${roomId}#${String(invite2['token'])}`,
    ] as const,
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

test.describe('M2 stream zoom (Response Stack #158 & persistence) @F8 @F16 @F17 @mobile', () => {
  test('collapses agent bursts into mr-response-stack in Outcomes mode, expands in Full stream, and persists zoom across reload', async ({
    page,
    coordinator,
  }) => {
    test.setTimeout(90_000);
    await requirePeerConnections(page);
    const guards = await attachGuards(page, coordinator.origin);
    const scripted = await createRoomWithAgentAndHostApi(coordinator.origin, 'Zoom Stream');
    const agent1 = new ScriptedAgent('mr-zoom-a-');
    const agent2 = new ScriptedAgent('mr-zoom-b-');

    try {
      agent1.connect(scripted.agentLinks[0], { harness: 'codex', model: 'gpt-5' });
      agent2.connect(scripted.agentLinks[1], { harness: 'claude', model: 'sonnet' });

      const lobby = new LobbyPage(page);
      const room = new RoomPageObject(page);
      const transcript = new TranscriptPage(page);

      await page.goto(scripted.roomUrl);
      await lobby.requestJoin('Reviewer');
      await scripted.admitPending();
      await expect(room.title()).toHaveText('Zoom Stream', { timeout: 15_000 });
      await expect
        .poll(() => agent1.status().admitted && agent2.status().admitted, { timeout: 20_000 })
        .toBe(true);

      const composerInput = page.locator('mr-composer mr-composer-core textarea');
      await composerInput.fill('@BotAlpha @BotBeta please check the build');
      await page.locator('mr-composer mr-composer-core button[type="submit"]').click();
      const heard1 = agent1.listen({ waitSeconds: 10 });
      const heard2 = agent2.listen({ waitSeconds: 10 });
      const triggerId = heard1.messages.at(-1)?.id ?? heard2.messages.at(-1)?.id;

      // Post consecutive multi-agent replies so focused mode collapses them into a stack
      agent1.send('Agent step 1', triggerId ? { replyTo: triggerId } : {});
      agent2.send('Agent step 2', triggerId ? { replyTo: triggerId } : {});
      agent1.send('Blocker: @Reviewer please check step 3', triggerId ? { replyTo: triggerId } : {});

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
