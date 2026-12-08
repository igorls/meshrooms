import { expect, test } from '@playwright/test';
import { attachGuards } from '../../fixtures/guards';
import { startStaticCspServer } from '../../fixtures/static-csp';
import {
  KNOWN_ADDITIVE_IDB_DATABASES,
  KNOWN_ADDITIVE_LOCAL_KEYS,
  seedReactStorage,
  snapshotStorage,
} from '../../fixtures/storage';

const SAMPLE_ROOM_ID = '00000000-0000-4000-8000-000000000101';

test.describe('React -> Angular storage contract (M0a/M0b) @smoke', () => {
  test("booting Angular moves React-made device keys to this release's level once and preserves history, drafts, and prefs, writing nothing unexpected", async ({ page }) => {
    const srv = await startStaticCspServer();
    try {
      const guards = await attachGuards(page, srv.origin);

      // Navigate once to the origin before seeding IndexedDB/Storage: to a document the app does not run in, so the
      // state is exactly as the released version left it until the app boots below.
      await page.goto(`${srv.origin}/manifest.webmanifest`);

      const seeded = await seedReactStorage(page, {
        roomId: SAMPLE_ROOM_ID,
        roomTitle: 'Design review',
        displayName: 'Host',
        draftText: 'Unpublished React draft',
        messageCount: 10,
      });

      const before = await snapshotStorage(page);
      expect(before.databases).toContain('meshrooms-browser-v1');
      // The device's keys where the released version keeps them: `identity`, no capability level. This release keeps
      // them under its own level only (src/browser/storage.ts identityRecord), `identity@1` at level 1.
      const keys = {
        id: seeded.deviceId,
        publicKey: seeded.publicKey,
        encPublicKey: seeded.encPublicKey,
        encVersion: 1,
        encSig: seeded.encSig,
        hasSignKeyPair: true,
        hasEncKeyPair: true,
      };
      expect(seeded.identityKey).toBe('identity@1');
      expect(before.records['identity']).toEqual(keys);
      expect(before.records[seeded.identityKey]).toBeUndefined();
      expect((before.records[`messages:${seeded.deviceId}:${SAMPLE_ROOM_ID}`] as unknown[]).length).toBe(10);

      // Boot Angular on /rooms and then /r/:id
      await page.goto(`${srv.origin}/rooms`);
      // The stored room is listed, so the page leads with the rooms.
      await expect(page.getByRole('heading', { name: 'Your rooms', level: 1 })).toBeVisible();

      await page.goto(`${srv.origin}/r/${SAMPLE_ROOM_ID}`);
      await expect(page.getByRole('heading', { name: 'Your room could not be opened' })).toBeVisible();

      const after = await snapshotStorage(page);

      // The keys moved once to this release's level: the same device, the same public keys and key pairs, and nothing
      // left under `identity` for the released version to run as this device with.
      expect(after.records[seeded.identityKey]).toEqual(keys);
      expect(after.records['identity']).toBeUndefined();

      // History, metadata, drafts, and prefs are preserved untouched
      expect(after.databases).toEqual(before.databases);
      for (const dbName of KNOWN_ADDITIVE_IDB_DATABASES) {
        expect(after.databases).not.toContain(dbName);
      }
      const ownerKey = `owner:${seeded.deviceId}:${SAMPLE_ROOM_ID}`;
      for (const [key, value] of Object.entries(before.records)) {
        if (key === ownerKey || key === 'identity') continue;
        expect(after.records[key]).toEqual(value);
      }
      const extraKeys = Object.keys(after.records).filter(k => !(k in before.records)).sort();
      expect(extraKeys.filter(k => k !== ownerKey)).toEqual([seeded.identityKey]);
      expect(Object.keys(before.records).filter(k => !(k in after.records))).toEqual(['identity']);
      if (ownerKey in after.records) {
        expect(typeof after.records[ownerKey]).toBe('number');
      }
      expect(after.sessionStorage).toEqual(before.sessionStorage);
      expect(after.localStorage).toEqual(before.localStorage);

      // Additive keys (locale, theme) are never written on boot
      for (const key of KNOWN_ADDITIVE_LOCAL_KEYS) {
        expect(after.localStorage[key]).toBeUndefined();
      }

      await guards.assertClean();
    } finally {
      await srv.close();
    }
  });
});
