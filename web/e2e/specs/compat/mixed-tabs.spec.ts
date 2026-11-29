import { expect, type Page } from '@playwright/test';
import { startCoordinator, type CoordinatorHandle } from '../../fixtures/coordinator';
import { createDualBuildDir, REACT_TAB_GUARDS, type DualBuildDir } from '../../fixtures/dual-build';
import { attachGuards } from '../../fixtures/guards';
import { KNOWN_ADDITIVE_IDB_DATABASES, snapshotStorage, type StorageSnapshot } from '../../fixtures/storage';
import { freePort, test } from '../../fixtures/test';
import { ComposerPage } from '../../pages/composer.page';
import { LobbyPage } from '../../pages/lobby.page';
import { ReactLegacyPage } from '../../pages/react-legacy.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { TranscriptPage } from '../../pages/transcript.page';

type StoredMessage = {
  packet?: { body?: { text?: string; id?: string; deviceId?: string } };
  receipts?: unknown[];
};

function identityId(snapshot: StorageSnapshot): string {
  return (snapshot.records['identity'] as { id: string }).id;
}

function storedMessages(snapshot: StorageSnapshot, roomId: string): StoredMessage[] {
  return (snapshot.records[`messages:${identityId(snapshot)}:${roomId}`] ?? []) as StoredMessage[];
}

function storedTexts(snapshot: StorageSnapshot, roomId: string): string[] {
  return storedMessages(snapshot, roomId).map(m => m.packet?.body?.text ?? '').filter(Boolean);
}

/** Every stored message record still has the shared schema: a signed packet body, a signature, receipts and targets arrays. */
function expectSchema(snapshot: StorageSnapshot, roomId: string) {
  for (const record of storedMessages(snapshot, roomId) as Array<Record<string, unknown>>) {
    const packet = record['packet'] as { body?: Record<string, unknown>; signature?: unknown } | undefined;
    expect(packet?.body?.['roomId']).toBe(roomId);
    expect(typeof packet?.body?.['id']).toBe('string');
    expect(typeof packet?.signature).toBe('string');
    expect(Array.isArray(record['receipts'])).toBe(true);
    expect(Array.isArray(record['targets'])).toBe(true);
  }
}

async function receiptCount(page: Page, roomId: string, text: string): Promise<number> {
  const snap = await snapshotStorage(page);
  const msg = storedMessages(snap, roomId).find(m => m.packet?.body?.text === text);
  return msg?.receipts?.length ?? 0;
}

test.describe('M7 mixed React and Angular tabs on one origin @compat', () => {
  let dual: DualBuildDir;
  let coord: CoordinatorHandle;

  test.beforeEach(async () => {
    dual = createDualBuildDir('react');
    coord = await startCoordinator({ port: await freePort(), distDir: dual.dir });
  });

  test.afterEach(async () => {
    await coord?.stop();
    dual?.dispose();
  });

  test('a React host and an Angular guest share one room: admission, messages, receipts and read state', async ({ people }) => {
    test.setTimeout(150_000);
    const host = await people.create('Ada');
    const guest = await people.create('Grace');
    const hostGuards = await attachGuards(host.page, coord.origin, { ...REACT_TAB_GUARDS });
    const guestGuards = await attachGuards(guest.page, coord.origin);
    const reactHost = new ReactLegacyPage(host.page);

    const roomId = await reactHost.createRoom(coord.origin, 'Ada', 'Mixed Versions Room');
    await reactHost.send('React host opens the mixed room');

    // The guest arrives after the deploy and boots Angular, while the host tab keeps running React.
    dual.use('angular');
    const lobby = new LobbyPage(guest.page);
    await guest.page.goto(`${coord.origin}/r/${roomId}`);
    await lobby.requestJoin('Grace');
    await reactHost.admit();
    const guestRoom = new RoomPageObject(guest.page);
    const guestTranscript = new TranscriptPage(guest.page);
    const guestComposer = new ComposerPage(guest.page);
    await expect(guestRoom.title()).toHaveText('Mixed Versions Room', { timeout: 20_000 });
    await expect(guest.page.locator('.browser-room-heading')).toHaveCount(0);

    await reactHost.send('React host to Angular guest');
    await expect(guestTranscript.messageByText('React host to Angular guest')).toBeVisible({ timeout: 20_000 });
    await guestComposer.sendMessage('Angular guest to React host');
    await expect(reactHost.messageByText('Angular guest to React host')).toBeVisible({ timeout: 20_000 });

    // Receipts flow both ways between the two implementations and land in each side's stored record.
    await expect.poll(() => receiptCount(host.page, roomId, 'React host to Angular guest'), { timeout: 20_000 }).toBeGreaterThan(0);
    await expect.poll(() => receiptCount(guest.page, roomId, 'Angular guest to React host'), { timeout: 20_000 }).toBeGreaterThan(0);

    // Read state: the Angular guest marks the newest message it has seen as read in the shared format.
    const guestSnap = await snapshotStorage(guest.page);
    const guestRead = guestSnap.records[`read:${identityId(guestSnap)}:${roomId}`] as { id?: string; at?: number } | undefined;
    expect(typeof guestRead?.id).toBe('string');
    expect(typeof guestRead?.at).toBe('number');
    expectSchema(guestSnap, roomId);
    expectSchema(await snapshotStorage(host.page), roomId);

    await hostGuards.assertClean();
    await guestGuards.assertClean();
  });

  test('a React tab and an Angular tab in one browser context share IndexedDB, claims and history', async ({ people }) => {
    test.setTimeout(180_000);
    const host = await people.create('Ada');
    const guest = await people.create('Grace');
    const reactTab = host.page;
    const reactGuards = await attachGuards(reactTab, coord.origin, { ...REACT_TAB_GUARDS });
    const guestGuards = await attachGuards(guest.page, coord.origin, { ...REACT_TAB_GUARDS });
    const react = new ReactLegacyPage(reactTab);
    const reactGuest = new ReactLegacyPage(guest.page);

    const roomId = await react.createRoom(coord.origin, 'Ada', 'Mixed Tabs Room');
    await reactGuest.requestJoin(coord.origin, roomId, 'Grace');
    await react.admit();
    await expect(reactGuest.composer()).toBeEnabled({ timeout: 20_000 });
    await react.send('First message from the React tab');
    await expect(reactGuest.messageByText('First message from the React tab')).toBeVisible({ timeout: 20_000 });
    const identityBefore = (await snapshotStorage(reactTab)).records['identity'];

    // A second tab of the same profile opens after the deploy: Angular reads the React-written IndexedDB.
    dual.use('angular');
    const angularTab = await host.companion();
    const angularGuards = await attachGuards(angularTab, coord.origin);
    const home = new RoomsHomePage(angularTab);
    await home.goto(coord.origin);
    await expect(home.recentRoomLink('Mixed Tabs Room')).toBeVisible({ timeout: 15_000 });

    // Both builds take the same per-room Web Lock (`meshrooms-room:<id>`): while the React tab holds the room,
    // the Angular tab refuses to open it with the shared domain error instead of corrupting the records.
    await home.recentRoomLink('Mixed Tabs Room').click();
    const angularRoom = new RoomPageObject(angularTab);
    const angularTranscript = new TranscriptPage(angularTab);
    const angularComposer = new ComposerPage(angularTab);
    const angularRetry = angularTab.getByRole('button', { name: 'Try again', exact: true });
    await expect(angularTab.getByText(/already open in another tab of this browser/)).toBeVisible({ timeout: 20_000 });
    await expect(angularRetry).toBeVisible();

    // The React tab leaves the room (to its home, where it may lead the background rooms); Angular retries and claims it.
    await reactTab.goto(`${coord.origin}/rooms`);
    await expect(reactTab.getByRole('link', { name: /Mixed Tabs Room/ }).first()).toBeVisible({ timeout: 15_000 });
    await angularRetry.click();
    await expect(angularRoom.title()).toHaveText('Mixed Tabs Room', { timeout: 20_000 });
    await expect(angularTranscript.messageByText('First message from the React tab')).toBeVisible({ timeout: 20_000 });

    await angularComposer.sendMessage('Second message from the Angular tab');
    await expect(reactGuest.messageByText('Second message from the Angular tab')).toBeVisible({ timeout: 20_000 });
    await reactGuest.send('Guest reply to the Angular tab');
    await expect(angularTranscript.messageByText('Guest reply to the Angular tab')).toBeVisible({ timeout: 20_000 });

    // Roll back: a React tab now meets the Angular tab's lock, then reclaims the room and reads what Angular wrote.
    dual.use('react');
    await reactTab.goto(`${coord.origin}/r/${roomId}`);
    await expect(reactTab.getByText(/already open in another tab of this browser/)).toBeVisible({ timeout: 20_000 });
    dual.use('angular');
    await new RoomsHomePage(angularTab).goto(coord.origin);
    await expect(home.recentRoomLink('Mixed Tabs Room')).toBeVisible({ timeout: 15_000 });
    dual.use('react');
    await reactTab.reload();
    await expect(react.title()).toHaveText('Mixed Tabs Room', { timeout: 20_000 });
    await expect(react.messageByText('Second message from the Angular tab')).toBeVisible({ timeout: 20_000 });
    await expect(react.messageByText('Guest reply to the Angular tab')).toBeVisible();
    await react.send('Third message after the React tab reclaimed');
    await expect(reactGuest.messageByText('Third message after the React tab reclaimed')).toBeVisible({ timeout: 20_000 });

    // One identity and one schema throughout; nothing beyond the known additive names was created.
    const after = await snapshotStorage(reactTab);
    expect(after.records['identity']).toEqual(identityBefore);
    expect(storedTexts(after, roomId)).toEqual(
      expect.arrayContaining([
        'First message from the React tab',
        'Second message from the Angular tab',
        'Guest reply to the Angular tab',
        'Third message after the React tab reclaimed',
      ])
    );
    expectSchema(after, roomId);
    for (const db of KNOWN_ADDITIVE_IDB_DATABASES) expect(after.databases).not.toContain(db);
    expect(after.localStorage['meshrooms:locale']).toBeUndefined();
    expect(after.localStorage['meshrooms:theme']).toBeUndefined();

    await reactGuards.assertClean();
    await guestGuards.assertClean();
    await angularGuards.assertClean();
  });
});
