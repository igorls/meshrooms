import { randomUUID } from 'node:crypto';
import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { seedRoomHistory } from '../../fixtures/history';
import { LobbyPage } from '../../pages/lobby.page';
import { RoomPageObject } from '../../pages/room.page';
import { TranscriptPage } from '../../pages/transcript.page';
import { PROTOCOL_VERSION } from '@domain/browser/protocol';

async function createHostRoom(origin: string, roomTitle: string) {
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
        'X-Meshrooms-Protocol': String(PROTOCOL_VERSION),
        'X-Real-IP': '198.51.100.244',
      },
      body: JSON.stringify({ command: cmd, publicKey, signature: sig }),
    });
    if (!res.ok) throw new Error(`${action} failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as Record<string, unknown>;
  }

  await command('create', { name: 'Host', title: roomTitle, label: 'Scripted host' });
  return {
    roomId,
    roomUrl: `${origin}/r/${roomId}`,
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

test.describe('M2 lightweight in-app Find in room (Decision D4) @F9 @F10 @F15 @mobile @cross', () => {
  test('opens via header button & Ctrl/Cmd+F, finds off-window match via page({ around }), navigates matches, and closes on Escape', async ({
    page,
    coordinator,
  }) => {
    const guards = await attachGuards(page, coordinator.origin);
    const scriptedHost = await createHostRoom(coordinator.origin, 'Find Room');

    const lobby = new LobbyPage(page);
    const room = new RoomPageObject(page);
    const transcript = new TranscriptPage(page);

    await page.goto(scriptedHost.roomUrl);
    await lobby.requestJoin('Searcher');
    await scriptedHost.admitPending();
    await expect(room.title()).toHaveText('Find Room', { timeout: 15_000 });

    await seedRoomHistory(page, {
      roomId: scriptedHost.roomId,
      roomTitle: 'Find Room',
      count: 900,
      mixedHeights: false,
      markReadLast: true,
    });
    await page.reload();
    await expect(transcript.messageRows().first()).toBeVisible({ timeout: 15_000 });

    const modKey = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${modKey}+f`);
    await expect(transcript.findBar()).toBeVisible();
    await expect(transcript.findInput()).toBeFocused();

    await transcript.findInput().fill('Message #5:');
    await expect(transcript.findStatus()).toContainText('1 of 1', { timeout: 10_000 });
    await expect(transcript.messageByText('Message #5:')).toBeVisible({ timeout: 10_000 });
    await expect(transcript.messageByText('Message #5:')).toHaveClass(
      /mr-message--highlighted/
    );

    await transcript.findInput().fill('Message #89');
    await expect(transcript.findStatus()).toContainText(/\bof (?:10|11)\b/);
    const initialStatus = await transcript.findStatus().innerText();
    await transcript.findNextButton().click();
    await expect(transcript.findStatus()).not.toHaveText(initialStatus);
    await transcript.findPrevButton().click();
    await expect(transcript.findStatus()).toHaveText(initialStatus);

    await expectAccessible(page);

    await page.keyboard.press('Escape');
    await expect(transcript.findBar()).toBeHidden();
    await transcript.openFind();
    await expect(transcript.findBar()).toBeVisible();

    await guards.assertClean();
  });
});
