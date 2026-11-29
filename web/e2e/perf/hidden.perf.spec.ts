import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { ScriptedAgent } from '../fixtures/agent';
import { startCoordinator } from '../fixtures/coordinator';
import { seedRoomHistory } from '../fixtures/history';
import { installPerfInitScripts, median, PerfHarness, type WindowSample } from '../fixtures/perf';
import { LobbyPage } from '../pages/lobby.page';
import { RoomPageObject } from '../pages/room.page';
import { TranscriptPage } from '../pages/transcript.page';

async function createHostRoomWithAgents(origin: string, roomTitle: string) {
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
        'X-Real-IP': '198.51.100.252',
      },
      body: JSON.stringify({ command: cmd, publicKey, signature: sig }),
    });
    if (!res.ok) throw new Error(`${action} failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as Record<string, unknown>;
  }

  await command('create', { name: 'Host', title: roomTitle, label: 'Scripted host' });
  const inviteOnline = await command('agent-invite', { name: 'OnlineBot' });
  await command('agent-invite', { name: 'OfflineBot' });

  return {
    roomId,
    roomUrl: `${origin}/r/${roomId}`,
    onlineAgentLink: `${origin}/agent/${roomId}#${String(inviteOnline['token'])}`,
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

test.describe('M4 hidden-tab performance budget (<= 0.3% CPU, 0 polls, live title) @perf', () => {
  test('meets <= 0.3% main-thread/renderer CPU while hidden with relay off and relay on', async ({
    browser,
  }) => {
    test.setTimeout(240_000);

    for (const relay of [false, true]) {
      const coord = await startCoordinator({ port: relay ? 4542 : 4541, relay });
      const agent = new ScriptedAgent('mr-hidden-perf-');
      const ctx = await browser.newContext({
        locale: 'en-US',
        timezoneId: 'UTC',
        viewport: { width: 1440, height: 900 },
        extraHTTPHeaders: { 'X-Real-IP': '198.51.100.211' },
      });
      const page = await ctx.newPage();
      await installPerfInitScripts(page);
      const perf = await PerfHarness.attach(page);

      try {
        const scripted = await createHostRoomWithAgents(coord.origin, `Hidden ${relay ? 'Relay' : 'Direct'}`);
        agent.connect(scripted.onlineAgentLink, { harness: 'codex', model: 'gpt-5' });

        const lobby = new LobbyPage(page);
        const room = new RoomPageObject(page);
        const transcript = new TranscriptPage(page);

        await page.goto(scripted.roomUrl);
        await lobby.requestJoin('Observer');
        await scripted.admitPending();
        await expect(room.title()).toHaveText(`Hidden ${relay ? 'Relay' : 'Direct'}`, { timeout: 15_000 });

        await seedRoomHistory(page, {
          roomId: scripted.roomId,
          roomTitle: `Hidden ${relay ? 'Relay' : 'Direct'}`,
          count: 1500,
          mixedHeights: true,
          markReadLast: true,
        });
        await page.reload();
        await expect(transcript.messageRows().first()).toBeVisible({ timeout: 20_000 });

        await perf.hidePage();
        // Wait past peers.connecting() 10s offer window when relay is off so C16 switches to BACKGROUND_POLL_MS (10s).
        await page.waitForTimeout(relay ? 3_000 : 11_000);

        const samples: WindowSample[] = [];
        for (let w = 0; w < 3; w++) {
          samples.push(await perf.measureWindow(5_000));
        }

        const busyMed = median(samples.map(s => s.mainThreadBusyPct));
        const cpuMed = samples.some(s => s.rendererCpuPct !== null)
          ? median(samples.filter(s => s.rendererCpuPct !== null).map(s => s.rendererCpuPct!))
          : null;
        const loafMed = median(samples.map(s => s.longAnimationFramesOver50ms));
        const totalPolls = samples.reduce((sum, s) => sum + s.census.lobbyStatusCalls, 0);
        const pollsPerSec = totalPolls / (samples.reduce((sum, s) => sum + s.wallMs, 0) / 1000);

        console.log(
          `[m4-perf] hidden_1500_relay_${relay ? 'on' : 'off'}: cpuPct=${String(cpuMed)} mainBusyPct=${busyMed.toFixed(3)} polls=${String(totalPolls)} (${pollsPerSec.toFixed(3)}/s) loaf50=${String(loafMed)}`
        );

        expect(busyMed).toBeLessThanOrEqual(0.3);
        if (cpuMed !== null) {
          expect(cpuMed).toBeLessThanOrEqual(0.3);
        }
        expect(loafMed).toBe(0);
        if (relay) {
          expect(totalPolls).toBe(0);
        } else {
          // C16: without status push, hidden tab polls at BACKGROUND_POLL_MS (10s => <= 0.12/s, max ~2 across 15s).
          expect(pollsPerSec).toBeLessThanOrEqual(0.15);
        }

        // Pending message arrival while hidden updates tab title within 1.1s on relay push (or within BACKGROUND_POLL_MS without push).
        if (relay) {
          agent.send('Hidden title check @Observer');
          await expect
            .poll(async () => page.title(), { timeout: 1_500 })
            .toMatch(/^\(1\)/);
        }

        await perf.showPage();
      } finally {
        agent.stop();
        await perf.dispose();
        await ctx.close();
        await coord.stop();
      }
    }
  });
});
