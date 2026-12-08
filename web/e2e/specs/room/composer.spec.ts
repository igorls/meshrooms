import { randomUUID } from 'node:crypto';
import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { expectNoHorizontalOverflow } from '../../fixtures/layout';
import { ComposerPage } from '../../pages/composer.page';
import { LobbyPage } from '../../pages/lobby.page';
import { RoomDetailsPage } from '../../pages/room-details.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { TranscriptPage } from '../../pages/transcript.page';
import { PROTOCOL_VERSION } from '@domain/browser/protocol';

async function createHistoryEnabledRoom(origin: string, roomTitle: string) {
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
        'X-Real-IP': '198.51.100.242',
      },
      body: JSON.stringify({ command: cmd, publicKey, signature: sig }),
    });
    if (!res.ok) throw new Error(`${action} failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as Record<string, unknown>;
  }

  await command('create', { name: 'Host', title: roomTitle, label: 'Scripted host' });
  await command('settings', { historyForNewcomers: true });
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

test.describe('M2 composer, compact compose menu, decision form & visibility note @F5 @F21 @mobile @i18n @cross', () => {
  test('sends on Enter, inserts newline on Shift+Enter, exposes compact menu at 601-760px, and opens decisions', async ({
    page,
    coordinator,
  }, testInfo) => {
    const isMobile = testInfo.project.name.includes('mobile');
    const isPtBr = testInfo.project.name === 'chromium-ptbr';
    const guards = await attachGuards(page, coordinator.origin);
    const scripted = await createHistoryEnabledRoom(coordinator.origin, 'Composer Lab');
    const lobby = new LobbyPage(page);
    const room = new RoomPageObject(page);
    const transcript = new TranscriptPage(page);
    const composer = new ComposerPage(page);

    await page.goto(scripted.roomUrl);
    await lobby.requestJoin('Ada');
    await scripted.admitPending();
    await expect(room.title()).toHaveText('Composer Lab', { timeout: 15_000 });

    // The room service says history for newcomers is on, but only the host-signed roster sets it (this scripted host
    // publishes none), so the composer never tells Ada that new members will see what she sends.
    await expect(composer.visibilityNote()).toHaveCount(0);

    const input = composer.input();
    await input.click();
    await input.pressSequentially('Line one', { delay: 10 });
    await input.press('Shift+Enter');
    await input.pressSequentially('Line two', { delay: 10 });
    await expect(input).toHaveValue('Line one\nLine two');

    if (isMobile) {
      await composer.sendButton().click();
    } else {
      await input.press('Enter');
    }
    await expect(transcript.messageByText('Line one')).toBeVisible({ timeout: 10_000 });
    await expect(input).toHaveValue('');

    if (!isMobile) {
      await page.setViewportSize({ width: 680, height: 800 });
    }
    await expectNoHorizontalOverflow(page);
    await expect(composer.compactMenuTrigger()).toBeVisible();
    await composer.compactMenuTrigger().click();
    await expect(composer.compactMenu()).toBeVisible();

    await composer
      .compactMenu()
      .getByRole('menuitem', { name: isPtBr ? /Decidir/i : /Decide/i })
      .click();

    await expect(composer.decisionForm()).toBeVisible();
    const textInputs = composer.decisionForm().locator('input[type="text"]');
    await textInputs.nth(0).fill('Adopt virtual scrolling?');
    await textInputs.nth(1).fill('Yes');
    await textInputs.nth(2).fill('Later');
    await composer.decisionForm().locator('button[type="submit"]').click();

    const card = transcript.decisionByQuestion('Adopt virtual scrolling?');
    await expect(card).toBeVisible({ timeout: 10_000 });
    await card.getByRole('button', { name: /Yes/i }).click();
    await expect(card).toContainText(isPtBr ? /1 de \d+ pessoas? vot/i : /1 of \d+ people voted/i);

    await expectAccessible(page);
    await guards.assertClean();
  });

  // On a room service with the relay, as in production: the host signs the room's roster there.
  test('the host turns history for newcomers on in Rules: its roster carries it, and the composer says new members will see what is sent', async ({
    page,
    relayCoordinator: coordinator,
  }) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const details = new RoomDetailsPage(page);
    const composer = new ComposerPage(page);

    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'History Lab');
    await expect(room.title()).toHaveText('History Lab', { timeout: 15_000 });
    // Off in a new room: the composer says nothing about who will see.
    await expect(composer.visibilityNote()).toHaveCount(0);

    await room.openDetails();
    await details.tab('Rules').click();
    const setting = details.root().locator('label', { hasText: /^(?:History for newcomers|Histórico para recém-chegados)/ });
    await setting.click();
    await room.closePanel();

    // Shown once the host has signed a roster that carries the setting (the room service's copy never decides it).
    await expect(composer.visibilityNote()).toHaveCount(1, { timeout: 15_000 });
    await expect(composer.visibilityNote()).toHaveText(/New members will see this|Novos membros verão isto/);
    await guards.assertClean();
  });
});
