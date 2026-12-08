import { randomUUID } from 'node:crypto';
import { expect, test } from '../../fixtures/test';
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
        'X-Real-IP': '198.51.100.246',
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

test.describe('M2 history integrity notes (gap / equivocation) @F10 @F19 @mobile', () => {
  test('surfaces gap history-note when a sequence number is missing without crashing', async ({
    page,
    coordinator,
  }) => {
    const guards = await attachGuards(page, coordinator.origin);
    const scripted = await createHostRoom(coordinator.origin, 'Integrity Room');

    const lobby = new LobbyPage(page);
    const room = new RoomPageObject(page);
    const transcript = new TranscriptPage(page);

    await page.goto(scripted.roomUrl);
    await lobby.requestJoin('Auditor');
    await scripted.admitPending();
    await expect(room.title()).toHaveText('Integrity Room', { timeout: 15_000 });

    const seeded = await seedRoomHistory(page, {
      roomId: scripted.roomId,
      roomTitle: 'Integrity Room',
      count: 6,
      memberId: 'other-member-id',
    });

    await page.evaluate(
      async ({ roomId, deviceId }) => {
        const key = `messages:${deviceId}:${roomId}`;
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const req = indexedDB.open('meshrooms-browser-v1', 1);
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        const existing = await new Promise<unknown[]>((resolve, reject) => {
          const tx = db.transaction('records', 'readonly');
          const r = tx.objectStore('records').get(key);
          r.onsuccess = () => resolve((r.result as unknown[]) ?? []);
          r.onerror = () => reject(r.error);
        });
        const filtered = existing.filter((_entry, idx) => idx !== 1);
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction('records', 'readwrite');
          tx.objectStore('records').put(filtered, key);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      },
      { roomId: scripted.roomId, deviceId: seeded.deviceId }
    );

    await page.reload();
    await expect(transcript.historyNotes().first()).toBeVisible({ timeout: 15_000 });
    await expect(transcript.historyNotes().first()).toContainText(
      /Some earlier messages aren’t available on this device\./
    );

    await guards.assertClean();
  });
});
