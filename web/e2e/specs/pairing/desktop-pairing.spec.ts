import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { expectNoHorizontalOverflow } from '../../fixtures/layout';
import { expect, test } from '../../fixtures/test';
import { PhonePairingPageObject } from '../../pages/phone.page';
import { RoomSettingsPageObject } from '../../pages/room-settings.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';

test.describe('Desktop app pairing & browser-pairing hooks @F5 @F32 @mobile', () => {
  test('renders meshrooms://pair open hook and preview trigger, holding words until the app asks', async ({
    page,
    coordinator,
  }) => {
    // The test room service publishes no desktop installers: the dialog asks for both manifests and shows none.
    const guards = await attachGuards(page, coordinator.origin, {
      allowStatuses: [/^404 \/desktop\/[a-z0-9_-]+\/latest\.json/],
      allowConsoleErrors: [/Failed to load resource.*404/i],
    });
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const settings = new RoomSettingsPageObject(page);
    const pairing = new PhonePairingPageObject(page);

    try {
      await home.goto(coordinator.origin);
      await home.createRoom('Alice', 'Desktop Pairing Suite');

      await room.openSettings('you');
      // It leads to the one Desktop app dialog, which explains, installs and pairs, and takes the place of the settings.
      await settings.root().locator('[data-use-desktop-app]').click();
      await expect(settings.root()).toHaveCount(0);
      const startBtn = pairing.desktopPairingRoot().getByRole('button', { name: /Use the desktop app|Usar aplicativo/i });
      await startBtn.click();

      await expect(pairing.desktopPairingRoot().locator('a.browser-pairing-open')).toHaveAttribute(
        'href',
        /^meshrooms:\/\/pair/
      );
      await expect(pairing.desktopPairingRoot().locator('[data-desktop-pairing-preview]')).toBeVisible();
      await expect(pairing.desktopPairingRoot().locator('code.browser-pairing-phrase')).toHaveCount(0);
      await expect(pairing.desktopPairingRoot().locator('[data-desktop-pairing-confirm]')).toHaveCount(0);
      await expectNoHorizontalOverflow(page);
      await expectAccessible(page);
    } finally {
      await guards.assertClean();
    }
  });
});
