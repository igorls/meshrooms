import { expect, test } from '../../fixtures/test';
import { attachGuards } from '../../fixtures/guards';
import { ComposerPage } from '../../pages/composer.page';
import { LobbyPage } from '../../pages/lobby.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomSettingsPageObject } from '../../pages/room-settings.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { TranscriptPage } from '../../pages/transcript.page';

/**
 * End-to-end Option 1 Multi-Admin (`1 host + N cryptographic offline admins`) on a real relay-enabled coordinator
 * (real ECDSA/ECDH keys, real host-signed & admin-signed cryptographic rosters, real SQLite transactions, real Angular UI).
 */
test.describe('Multi-Admin with offline host @multi-admin', () => {
  test('host promotes admin, goes offline, admin edits rules and admits a 3rd member with E2EE history while host-only controls stay locked, then host returns and demotes admin', async ({
    people,
    relayCoordinator: coordinator,
    browserName,
  }) => {
    test.skip(browserName === 'webkit', 'Playwright WebKit lacks multi-context WebRTC DataChannel support');
    test.setTimeout(240_000);

    const ada = await people.create('Ada');
    const grace = await people.create('Grace');

    const adaGuards = await attachGuards(ada.page, coordinator.origin);
    const graceGuards = await attachGuards(grace.page, coordinator.origin);

    // 1. Host Ada creates a relay room, posts an initial message, and admits human Grace.
    const adaHome = new RoomsHomePage(ada.page);
    const adaRoom = new RoomPageObject(ada.page);
    await adaHome.goto(coordinator.origin);
    const roomId = await adaHome.createRoom('Ada', 'Multi-Admin Room');
    await expect(adaRoom.title()).toHaveText('Multi-Admin Room');

    await new ComposerPage(ada.page).sendMessage('Initial host note before Grace joins');

    await grace.page.goto(`${coordinator.origin}/r/${roomId}`);
    await new LobbyPage(grace.page).requestJoin('Grace');
    await expect(adaRoom.requestRow('Grace')).toBeVisible({ timeout: 15_000 });
    await adaRoom.admitButton('Grace').click();

    const graceRoom = new RoomPageObject(grace.page);
    await expect(graceRoom.title()).toHaveText('Multi-Admin Room', { timeout: 15_000 });

    // Confirm both browsers have synchronized the signed roster via real E2EE message exchange.
    await new ComposerPage(grace.page).sendMessage('hello from Grace before promotion');
    await expect(new TranscriptPage(ada.page).messageByText('hello from Grace before promotion')).toBeVisible({
      timeout: 25_000,
    });

    // 2. Host Ada promotes Grace to Admin via real UI -> Grace displays Admin badge and retains it after reload.
    const adaSettings = new RoomSettingsPageObject(ada.page);
    await adaRoom.openMembers();
    await expect(adaSettings.personRows().filter({ hasText: 'Ada' }).locator('.mr-chip.is-host')).toBeVisible({
      timeout: 15_000,
    });

    const graceMenuOnAda = adaSettings.memberMenuTrigger('Grace');
    await expect(graceMenuOnAda).toBeVisible({ timeout: 20_000 });
    await graceMenuOnAda.click();
    const makeAdminItem = ada.page.getByRole('menuitem', { name: /^(?:Make admin|Tornar administrador)$/i });
    await expect(makeAdminItem).toBeVisible({ timeout: 10_000 });
    await makeAdminItem.click();
    await expect(adaSettings.inlineConfirm()).toBeVisible();
    await adaSettings
      .inlineConfirm()
      .getByRole('button', { name: /^(?:Make admin|Tornar administrador)$/i })
      .click();

    // Both Ada and Grace see the Admin badge on Grace cleanly (and Ada keeps Host badge).
    await expect(adaSettings.personRows().filter({ hasText: 'Grace' }).locator('.mr-chip.is-admin')).toBeVisible({
      timeout: 15_000,
    });
    await expect(adaSettings.personRows().filter({ hasText: 'Ada' }).locator('.mr-chip.is-host')).toBeVisible();

    const graceSettings = new RoomSettingsPageObject(grace.page);
    await graceRoom.openMembers();
    await expect(graceSettings.personRows().filter({ hasText: 'Grace' }).locator('.mr-chip.is-admin')).toBeVisible({
      timeout: 15_000,
    });

    // Reload Grace's page -> Admin badge & verified roster admin authority persist cleanly across reload!
    await grace.page.reload();
    await expect(graceRoom.title()).toHaveText('Multi-Admin Room', { timeout: 15_000 });
    await graceRoom.openMembers();
    await expect(graceSettings.personRows().filter({ hasText: 'Grace' }).locator('.mr-chip.is-admin')).toBeVisible({
      timeout: 15_000,
    });

    // 3. Host Ada closes her tab and goes completely offline!
    await adaGuards.assertClean();
    await ada.page.close();

    // 4. While Host Ada is completely offline:
    // 4a. Admin Grace verifies she has NO Host-only actions on Ada (no Make host, no Make/Remove admin, no Remove).
    await expect(graceSettings.memberMenuTrigger('Ada')).toHaveCount(0);

    // 4b. Admin Grace edits Room Rules (both Layer 1 floor AND Layer 2 cryptographic newcomers setting!)
    //     and verifies she does NOT see Delete room!
    await graceSettings.show('general');
    await expect(graceSettings.nameInput()).toBeEditable();
    await expect(graceSettings.deleteRoomButton()).toHaveCount(0);
    await graceSettings.show('rules');

    const floorOption = graceSettings.floorOption('People and agents');
    await expect(floorOption).toBeVisible({ timeout: 10_000 });
    await floorOption.click();
    await expect(floorOption).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });

    const allNewcomersOption = graceSettings
      .root()
      .locator('.mr-newcomers-control__option', { hasText: /Everything, including earlier messages/i });
    await expect(allNewcomersOption).toBeEnabled({ timeout: 15_000 });
    await allNewcomersOption.click();
    await expect(allNewcomersOption).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });

    // Wait for the admin-signed roster carrying `newcomers: 'all'` to settle (no pending note).
    await expect(graceSettings.root().locator('.mr-newcomers-control__note')).not.toContainText(
      /once this device has signed it/i,
      { timeout: 20_000 }
    );

    // 4c. A 3rd human Carol requests to join -> Admin Grace sees Carol's request, approves Carol with newcomer history / E2EE,
    //     and Carol joins and exchanges messages with Grace while Host Ada is still offline!
    await graceSettings.close();
    const carol = await people.create('Carol');
    const carolGuards = await attachGuards(carol.page, coordinator.origin);

    await carol.page.goto(`${coordinator.origin}/r/${roomId}`);
    await new LobbyPage(carol.page).requestJoin('Carol');

    await expect(graceRoom.requestRow('Carol')).toBeVisible({ timeout: 15_000 });
    await expect(graceRoom.shareHistoryBox('Carol')).toBeChecked({ timeout: 15_000 });
    await graceRoom.admitButton('Carol').click();

    const carolRoom = new RoomPageObject(carol.page);
    await expect(carolRoom.title()).toHaveText('Multi-Admin Room', { timeout: 20_000 });

    // Verify Carol & Grace exchange E2EE messages AND Carol receives earlier history while Host Ada is offline!
    const carolTranscript = new TranscriptPage(carol.page);
    const graceTranscript = new TranscriptPage(grace.page);

    await new ComposerPage(carol.page).sendMessage('hello from Carol while Ada is offline');
    await expect(graceTranscript.messageByText('hello from Carol while Ada is offline')).toBeVisible({
      timeout: 30_000,
    });

    await new ComposerPage(grace.page).sendMessage('welcome Carol from Admin Grace');
    await expect(carolTranscript.messageByText('welcome Carol from Admin Grace')).toBeVisible({
      timeout: 30_000,
    });
    await expect(carolTranscript.messageByText('hello from Grace before promotion')).toBeVisible({
      timeout: 30_000,
    });

    // Admin Grace can see Remove on regular member Carol, but still NOT Make admin / Make host!
    await graceRoom.openMembers();
    await expect(graceSettings.personRows().filter({ hasText: 'Carol' })).toBeVisible({ timeout: 15_000 });
    const carolMenuOnGrace = graceSettings.memberMenuTrigger('Carol');
    await expect(carolMenuOnGrace).toBeVisible({ timeout: 15_000 });
    await carolMenuOnGrace.click();
    await expect(grace.page.getByRole('menuitem', { name: /^(?:Remove|Remover)$/i })).toBeVisible({
      timeout: 10_000,
    });
    const carolMenuLabels = await grace.page.getByRole('menuitem').allTextContents();
    expect(carolMenuLabels.map(t => t.trim())).toContain('Remove');
    expect(carolMenuLabels.map(t => t.trim())).not.toContain('Make admin');
    expect(carolMenuLabels.map(t => t.trim())).not.toContain('Remove admin');
    expect(carolMenuLabels.map(t => t.trim())).not.toContain('Make host');
    await grace.page.keyboard.press('Escape');

    // 5. Host Ada returns in her same browser context (same device keys), catches up across Grace's admin-signed rosters,
    //    and demotes Grace from Admin!
    const adaBackPage = await ada.context.newPage();
    const adaBackGuards = await attachGuards(adaBackPage, coordinator.origin);
    await adaBackPage.goto(`${coordinator.origin}/r/${roomId}`);
    const adaBackRoom = new RoomPageObject(adaBackPage);
    await expect(adaBackRoom.title()).toHaveText('Multi-Admin Room', { timeout: 20_000 });

    const adaBackSettings = new RoomSettingsPageObject(adaBackPage);
    await adaBackRoom.openMembers();
    await expect(adaBackSettings.personRows().filter({ hasText: 'Carol' })).toBeVisible({ timeout: 20_000 });
    await expect(adaBackSettings.personRows().filter({ hasText: 'Grace' }).locator('.mr-chip.is-admin')).toBeVisible({
      timeout: 15_000,
    });

    // Demote Grace from Admin via UI.
    const graceMenuOnAdaBack = adaBackSettings.memberMenuTrigger('Grace');
    await expect(graceMenuOnAdaBack).toBeVisible({ timeout: 15_000 });
    await graceMenuOnAdaBack.click();
    const removeAdminItem = adaBackPage.getByRole('menuitem', {
      name: /^(?:Remove admin|Remover administrador)$/i,
    });
    await expect(removeAdminItem).toBeVisible({ timeout: 10_000 });
    await removeAdminItem.click();
    await expect(adaBackSettings.inlineConfirm()).toBeVisible();
    await adaBackSettings
      .inlineConfirm()
      .getByRole('button', { name: /^(?:Remove admin|Remover administrador)$/i })
      .click();

    // Both Ada and Grace see Grace's Admin badge disappear cleanly!
    await expect(adaBackSettings.personRows().filter({ hasText: 'Grace' }).locator('.mr-chip.is-admin')).toHaveCount(0, {
      timeout: 15_000,
    });
    await expect(graceSettings.personRows().filter({ hasText: 'Grace' }).locator('.mr-chip.is-admin')).toHaveCount(0, {
      timeout: 15_000,
    });

    // Grace loses Rules editing controls cleanly (switches back to read-only summary, no Delete room)!
    await graceSettings.show('rules');
    await expect(graceSettings.rulesSummary().first()).toBeVisible({ timeout: 15_000 });
    await expect(graceSettings.root().locator('mr-floor-control')).toHaveCount(0);
    await graceSettings.show('general');
    await expect(graceSettings.nameInput()).toHaveCount(0);
    await expect(graceSettings.deleteRoomButton()).toHaveCount(0);

    await graceGuards.assertClean();
    await carolGuards.assertClean();
    await adaBackGuards.assertClean();
  });
});
