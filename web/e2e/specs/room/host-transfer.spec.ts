import { expect, test } from '../../fixtures/test';
import { attachGuards } from '../../fixtures/guards';
import { ComposerPage } from '../../pages/composer.page';
import { LobbyPage } from '../../pages/lobby.page';
import { RoomSettingsPageObject } from '../../pages/room-settings.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { TranscriptPage } from '../../pages/transcript.page';

/**
 * End-to-end atomic signed host transfer between two real human browsers on a relay-enabled coordinator
 * (real ECDSA/ECDH keys, real host-signed cryptographic rosters, real SQLite transaction, real Angular UI).
 */
test.describe('Atomic room host transfer @host-transfer', () => {
  test('human A transfers host to human B atomically: A loses host cleanly, B immediately gains host UI & rules authority across reload, and B transfers host back to A', async ({
    people,
    relayCoordinator: coordinator,
    browserName,
  }) => {
    test.skip(browserName === 'webkit', 'Playwright WebKit lacks two-context WebRTC DataChannel support');
    test.setTimeout(180_000);

    const ada = await people.create('Ada');
    const grace = await people.create('Grace');

    const adaGuards = await attachGuards(ada.page, coordinator.origin);
    const graceGuards = await attachGuards(grace.page, coordinator.origin);

    // 1. Ada creates a relay room and admits Grace.
    const adaHome = new RoomsHomePage(ada.page);
    const adaRoom = new RoomPageObject(ada.page);
    await adaHome.goto(coordinator.origin);
    const roomId = await adaHome.createRoom('Ada', 'Host Transfer Room');
    await expect(adaRoom.title()).toHaveText('Host Transfer Room');

    await grace.page.goto(`${coordinator.origin}/r/${roomId}`);
    await new LobbyPage(grace.page).requestJoin('Grace');
    await expect(adaRoom.requestRow('Grace')).toBeVisible({ timeout: 15_000 });
    await adaRoom.admitButton('Grace').click();

    const graceRoom = new RoomPageObject(grace.page);
    await expect(graceRoom.title()).toHaveText('Host Transfer Room', { timeout: 15_000 });

    // Confirm both browsers have synchronized the signed roster by exchanging a message.
    await new ComposerPage(grace.page).sendMessage('hello from Grace');
    await expect(new TranscriptPage(ada.page).messageByText('hello from Grace')).toBeVisible({ timeout: 25_000 });

    // 2. Ada opens Room settings -> Members -> verifies Host badge on Ada -> transfers host to Grace.
    const adaSettings = new RoomSettingsPageObject(ada.page);
    const adaBand = ada.page.locator('.mr-became-host');
    const graceBand = grace.page.locator('.mr-became-host');
    const adaLines = ada.page.locator('.mr-room-rename-line__text');
    const graceLines = grace.page.locator('.mr-room-rename-line__text');
    await adaRoom.openSettings('members');
    await expect(adaSettings.personRows().filter({ hasText: 'Ada' }).locator('.mr-chip.is-host')).toBeVisible({ timeout: 15_000 });

    const graceMenuOnAda = adaSettings.memberMenuTrigger('Grace');
    await expect(graceMenuOnAda).toBeVisible({ timeout: 20_000 });
    await graceMenuOnAda.click();
    const makeHostItem = ada.page.getByRole('menuitem', { name: /^(?:Make host|Tornar anfitrião)$/i });
    await expect(makeHostItem).toBeVisible({ timeout: 10_000 });
    await makeHostItem.click();
    await expect(adaSettings.inlineConfirm()).toBeVisible();
    await adaSettings.inlineConfirm().getByRole('button', { name: /^(?:Make host|Tornar anfitrião)$/i }).click();

    // Ada cleanly loses Host badge and sees Grace as Host (zero split-brain / zero error banner).
    await expect(adaSettings.personRows().filter({ hasText: 'Grace' }).locator('.mr-chip.is-host')).toBeVisible({ timeout: 15_000 });
    await expect(adaSettings.personRows().filter({ hasText: 'Ada' }).locator('.mr-chip.is-host')).toHaveCount(0);

    // Grace, who did nothing, is told on the page she already has open, and the conversation says it to both.
    await expect(graceBand).toContainText('You’re now the host of this room', { timeout: 15_000 });
    await expect(graceBand).toContainText('Ada made you the host.');
    await expect(graceLines.filter({ hasText: 'Ada made you the host' })).toBeVisible();
    await expect(adaLines.filter({ hasText: 'You made Grace the host' })).toBeVisible();
    await expect(adaBand).toHaveCount(0);

    // 3. Grace opens Room settings -> immediately sees Host badge on Grace AND can change room Rules!
    const graceSettings = new RoomSettingsPageObject(grace.page);
    await graceRoom.openSettings('members');
    await expect(graceSettings.personRows().filter({ hasText: 'Grace' }).locator('.mr-chip.is-host')).toBeVisible({ timeout: 15_000 });
    await expect(graceSettings.personRows().filter({ hasText: 'Ada' }).locator('.mr-chip.is-host')).toHaveCount(0);

    // Grace edits a host-only rule (Floor -> People and agents) proving coordinator + roster authority!
    await graceSettings.show('rules');
    const openFloorOption = graceSettings.floorOption('People and agents');
    await expect(openFloorOption).toBeVisible({ timeout: 10_000 });
    await openFloorOption.click();
    // Ada observes the updated rule in read-only Rules summary!
    await adaSettings.show('rules');
    await expect(adaSettings.rulesSummary().first()).toContainText(/People and agents|Everyone/i, { timeout: 15_000 });

    // 4. Reload Grace's page to verify cryptographic roster anchor + coordinator host authority persist cleanly across reload!
    await grace.page.reload();
    await expect(graceRoom.title()).toHaveText('Host Transfer Room', { timeout: 15_000 });
    await graceRoom.openMembers();
    await expect(graceSettings.personRows().filter({ hasText: 'Grace' }).locator('.mr-chip.is-host')).toBeVisible({ timeout: 15_000 });

    // The message waits for her across the reload, and once closed stays closed. The line in the conversation stays.
    await expect(graceBand).toBeVisible({ timeout: 15_000 });
    await graceSettings.close();
    await graceBand.getByRole('button', { name: 'Got it' }).click();
    await expect(graceBand).toHaveCount(0);
    await grace.page.reload();
    await expect(graceLines.filter({ hasText: 'Ada made you the host' })).toBeVisible({ timeout: 15_000 });
    await expect(graceBand).toHaveCount(0);
    await graceRoom.openMembers();

    // 5. Grace transfers host BACK to Ada (proves new host immediately signs & commits v+2 -> v+3 handoff!).
    const adaMenuOnGrace = graceSettings.memberMenuTrigger('Ada');
    await expect(adaMenuOnGrace).toBeVisible({ timeout: 15_000 });
    await adaMenuOnGrace.click();
    const makeAdaHostItem = grace.page.getByRole('menuitem', { name: /^(?:Make host|Tornar anfitrião)$/i });
    await expect(makeAdaHostItem).toBeVisible({ timeout: 10_000 });
    await makeAdaHostItem.click();
    await expect(graceSettings.inlineConfirm()).toBeVisible();
    await graceSettings.inlineConfirm().getByRole('button', { name: /^(?:Make host|Tornar anfitrião)$/i }).click();

    // Both Grace and Ada immediately see Ada as Host again!
    await expect(graceSettings.personRows().filter({ hasText: 'Ada' }).locator('.mr-chip.is-host')).toBeVisible({ timeout: 15_000 });
    await adaSettings.show('members');
    await expect(adaSettings.personRows().filter({ hasText: 'Ada' }).locator('.mr-chip.is-host')).toBeVisible({ timeout: 15_000 });
    await expect(adaSettings.personRows().filter({ hasText: 'Grace' }).locator('.mr-chip.is-host')).toHaveCount(0);

    // Ada is told in turn, and each side's conversation holds both handovers.
    await expect(adaBand).toContainText('Grace made you the host.', { timeout: 15_000 });
    await expect(graceBand).toHaveCount(0);
    await expect(adaLines.filter({ hasText: /made (you|Grace) the host/ })).toHaveText(['You made Grace the host', 'Grace made you the host']);
    await expect(graceLines.filter({ hasText: /made (you|Ada) the host/ })).toHaveText(['Ada made you the host', 'You made Ada the host']);

    await adaGuards.assertClean();
    await graceGuards.assertClean();
  });
});
