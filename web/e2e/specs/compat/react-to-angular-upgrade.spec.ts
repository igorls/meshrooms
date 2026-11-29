import { expect, type Page } from '@playwright/test';
import { startCoordinator, type CoordinatorHandle } from '../../fixtures/coordinator';
import { createDualBuildDir, REACT_TAB_GUARDS, type DualBuildDir } from '../../fixtures/dual-build';
import { attachGuards } from '../../fixtures/guards';
import { KNOWN_ADDITIVE_IDB_DATABASES, KNOWN_ADDITIVE_LOCAL_KEYS, snapshotStorage, type StorageSnapshot } from '../../fixtures/storage';
import { freePort, test } from '../../fixtures/test';
import { ComposerPage } from '../../pages/composer.page';
import { ReactLegacyPage } from '../../pages/react-legacy.page';
import { RoomDetailsPage } from '../../pages/room-details.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { ShellPage } from '../../pages/shell.page';
import { SidePanePage } from '../../pages/side-pane.page';
import { TranscriptPage } from '../../pages/transcript.page';

const ROOM_TITLE = 'Upgrade Room';
const HOST_REACT_MSG = 'React host says hello before the upgrade';
const GUEST_REACT_MSG = 'React guest replies before the upgrade';
const HOST_ANGULAR_MSG = 'Angular host continues after the upgrade';
const GUEST_ANGULAR_MSG = 'Angular guest continues after the upgrade';
const DRAFT = 'Unsent React draft carried across the upgrade';

type StoredMessage = { packet?: { body?: { text?: string; id?: string } } };

function identityOf(snapshot: StorageSnapshot) {
  return snapshot.records['identity'] as { id: string; publicKey: string; encPublicKey: string; hasSignKeyPair: boolean; hasEncKeyPair: boolean };
}

function storedTexts(snapshot: StorageSnapshot, roomId: string): string[] {
  const id = identityOf(snapshot).id;
  const list = (snapshot.records[`messages:${id}:${roomId}`] ?? []) as StoredMessage[];
  return list.map(m => m.packet?.body?.text ?? '').filter(Boolean);
}

async function expectAngularBooted(page: Page) {
  await expect(page.locator('mr-root, mr-rooms-shell').first()).toBeAttached({ timeout: 15_000 });
  await expect(page.locator('.browser-room-heading')).toHaveCount(0);
}

test.describe('M7 React -> Angular upgrade on one origin @compat', () => {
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

  test('keeps identity, membership, history, unread position, draft, side panel and rail; messaging continues', async ({ people }) => {
    test.setTimeout(180_000);
    const host = await people.create('Ada');
    const guest = await people.create('Grace');
    const hostGuards = await attachGuards(host.page, coord.origin, { ...REACT_TAB_GUARDS });
    const guestGuards = await attachGuards(guest.page, coord.origin, { ...REACT_TAB_GUARDS });
    const reactHost = new ReactLegacyPage(host.page);
    const reactGuest = new ReactLegacyPage(guest.page);

    // 1. The released React build: create, admit, exchange messages, set preferences.
    const roomId = await reactHost.createRoom(coord.origin, 'Ada', ROOM_TITLE);
    await reactGuest.requestJoin(coord.origin, roomId, 'Grace');
    await reactHost.admit();
    await expect(reactGuest.composer()).toBeEnabled({ timeout: 20_000 });
    await reactHost.send(HOST_REACT_MSG);
    await expect(reactGuest.messageByText(HOST_REACT_MSG)).toBeVisible({ timeout: 20_000 });
    await reactGuest.send(GUEST_REACT_MSG);
    await expect(reactHost.messageByText(GUEST_REACT_MSG)).toBeVisible({ timeout: 20_000 });

    await reactHost.detailsToggle().click();
    await expect(reactHost.detailsPane()).toBeVisible();
    await reactHost.detailsTab('shared').click();
    await expect(reactHost.detailsTab('shared')).toHaveAttribute('aria-selected', 'true');
    await reactHost.railToggle().click();
    await reactHost.composer().fill(DRAFT);

    await expect
      .poll(() => host.page.evaluate(() => localStorage.getItem('meshrooms:side-panel')))
      .toBe('details:shared');
    await expect.poll(() => host.page.evaluate(() => localStorage.getItem('meshrooms:rail'))).toBe('collapsed');
    await expect
      .poll(async () => storedTexts(await snapshotStorage(host.page), roomId), { timeout: 15_000 })
      .toEqual(expect.arrayContaining([HOST_REACT_MSG, GUEST_REACT_MSG]));

    const before = await snapshotStorage(host.page);
    const hostIdentity = identityOf(before);
    expect(before.databases).toContain('meshrooms-browser-v1');
    expect(hostIdentity).toMatchObject({ hasSignKeyPair: true, hasEncKeyPair: true });
    expect(before.records['recent-rooms']).toEqual(expect.arrayContaining([expect.objectContaining({ id: roomId, title: ROOM_TITLE })]));
    const draftKey = `meshrooms:draft:${hostIdentity.id}:${roomId}`;
    expect(JSON.parse(before.sessionStorage[draftKey] ?? '{}')).toMatchObject({ text: DRAFT });
    const guestBefore = await snapshotStorage(guest.page);

    // 2. Deploy the Angular build on the same origin; the host reloads into it.
    dual.use('angular');
    const hostAngularGuards = await attachGuards(host.page, coord.origin);
    await host.page.reload();
    await expectAngularBooted(host.page);
    const room = new RoomPageObject(host.page);
    const transcript = new TranscriptPage(host.page);
    const composer = new ComposerPage(host.page);
    const pane = new SidePanePage(host.page);
    const details = new RoomDetailsPage(host.page);
    const shell = new ShellPage(host.page);

    await expect(room.title()).toHaveText(ROOM_TITLE, { timeout: 20_000 });
    await expect(transcript.messageByText(HOST_REACT_MSG)).toBeVisible({ timeout: 20_000 });
    await expect(transcript.messageByText(GUEST_REACT_MSG)).toBeVisible();
    await expect(pane.root()).toBeVisible();
    await expect(details.tab('Shared')).toHaveAttribute('aria-selected', 'true');
    await expect(composer.input()).toHaveValue(DRAFT);
    await expect(shell.railToggle()).toHaveAttribute('aria-expanded', 'false');

    // 3. Messaging continues across versions: Angular host -> React guest (not yet upgraded).
    await composer.sendMessage(HOST_ANGULAR_MSG);
    await expect(transcript.messageByText(HOST_ANGULAR_MSG)).toBeVisible({ timeout: 15_000 });
    await expect(reactGuest.messageByText(HOST_ANGULAR_MSG)).toBeVisible({ timeout: 20_000 });

    // 4. The guest upgrades too and keeps its own identity and history.
    const guestAngularGuards = await attachGuards(guest.page, coord.origin);
    await guest.page.reload();
    await expectAngularBooted(guest.page);
    const guestTranscript = new TranscriptPage(guest.page);
    const guestComposer = new ComposerPage(guest.page);
    await expect(new RoomPageObject(guest.page).title()).toHaveText(ROOM_TITLE, { timeout: 20_000 });
    await expect(guestTranscript.messageByText(HOST_REACT_MSG)).toBeVisible({ timeout: 20_000 });
    await expect(guestTranscript.messageByText(HOST_ANGULAR_MSG)).toBeVisible();
    await guestComposer.sendMessage(GUEST_ANGULAR_MSG);
    await expect(transcript.messageByText(GUEST_ANGULAR_MSG)).toBeVisible({ timeout: 20_000 });

    // 5. Storage after the upgrade: nothing lost, renamed or added beyond the known additive names.
    const after = await snapshotStorage(host.page);
    expect(identityOf(after)).toEqual(hostIdentity);
    expect(after.records['display-name']).toEqual(before.records['display-name']);
    expect(after.records['recent-rooms']).toEqual(expect.arrayContaining([expect.objectContaining({ id: roomId, title: ROOM_TITLE })]));
    expect(storedTexts(after, roomId)).toEqual(
      expect.arrayContaining([HOST_REACT_MSG, GUEST_REACT_MSG, HOST_ANGULAR_MSG, GUEST_ANGULAR_MSG])
    );
    for (const key of Object.keys(before.records)) {
      expect(Object.keys(after.records), `record ${key} kept`).toContain(key);
    }
    for (const db of KNOWN_ADDITIVE_IDB_DATABASES) expect(after.databases).not.toContain(db);
    for (const key of KNOWN_ADDITIVE_LOCAL_KEYS) expect(after.localStorage[key]).toBeUndefined();
    expect(after.localStorage['meshrooms:side-panel']).toBe('details:shared');
    expect(after.localStorage['meshrooms:rail']).toBe('collapsed');
    const readMark = after.records[`read:${hostIdentity.id}:${roomId}`] as { at?: number } | undefined;
    const readBefore = before.records[`read:${hostIdentity.id}:${roomId}`] as { at?: number } | undefined;
    if (readBefore?.at) expect(readMark?.at ?? 0).toBeGreaterThanOrEqual(readBefore.at);

    const guestAfter = await snapshotStorage(guest.page);
    expect(identityOf(guestAfter)).toEqual(identityOf(guestBefore));

    // 6. Recent rooms on the Angular home list the React-made room.
    const home = new RoomsHomePage(host.page);
    await home.goto(coord.origin);
    await expect(home.recentRoomLink(ROOM_TITLE)).toBeVisible({ timeout: 15_000 });
    await home.recentRoomLink(ROOM_TITLE).click();
    await expect(room.title()).toHaveText(ROOM_TITLE, { timeout: 15_000 });
    await expect(transcript.messageByText(GUEST_ANGULAR_MSG)).toBeVisible({ timeout: 15_000 });

    await hostGuards.assertClean();
    await guestGuards.assertClean();
    await hostAngularGuards.assertClean();
    await guestAngularGuards.assertClean();
  });
});
