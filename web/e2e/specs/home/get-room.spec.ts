import { expect, test as base } from '@playwright/test';
import { expectAccessible } from '../../fixtures/a11y';
import { startCoordinator } from '../../fixtures/coordinator';
import { expect as roomExpect, freePort, test } from '../../fixtures/test';
import { RoomPageObject } from '../../pages/room.page';

const SHOTS = process.env['SHOTS_OUT'];

test.describe('Get a room from the site (/rooms?new) @F1 @mobile', () => {
  test('makes the room at once with picked names, and the welcome banner renames both', async ({ page, coordinator }, testInfo) => {
    const room = new RoomPageObject(page);
    const shot = async (name: string): Promise<void> => {
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/get-room-${testInfo.project.name}-${name}.png` });
    };

    await page.goto(`${coordinator.origin}/rooms?new`);
    await roomExpect(page).toHaveURL(/\/r\/[0-9a-f-]{36}$/, { timeout: 20_000 });

    const banner = page.locator('mr-welcome-banner section');
    await roomExpect(banner).toBeVisible();
    await roomExpect(banner.getByRole('heading')).toHaveText('Welcome to your room');
    // The first room no longer opens the invite dialog by itself: the banner offers it.
    await roomExpect(page.locator('dialog[mrDialog] mr-invite-dialog')).toHaveCount(0);

    const picked = (await room.title().textContent())?.trim() ?? '';
    roomExpect(picked.length).toBeGreaterThan(0);
    await roomExpect(banner.getByRole('button', { name: `Rename the room: ${picked}` })).toBeVisible();
    await page.waitForTimeout(400);
    await shot('banner');
    await expectAccessible(page);

    // The room's name, changed in place.
    await banner.getByRole('button', { name: /^Rename the room/ }).click();
    const roomField = banner.getByRole('textbox', { name: 'Rename the room' });
    await roomExpect(roomField).toBeFocused();
    await shot('editing');
    await roomField.fill('Launch plan');
    await roomField.press('Enter');
    await roomExpect(room.title()).toHaveText('Launch plan', { timeout: 15_000 });
    await roomExpect(banner.getByRole('button', { name: 'Rename the room: Launch plan' })).toBeVisible();

    // Escape leaves a name as it was.
    await banner.getByRole('button', { name: /^Change your name/ }).click();
    const youField = banner.getByRole('textbox', { name: 'Change your name' });
    await youField.fill('Somebody else');
    await youField.press('Escape');
    await roomExpect(youField).toHaveCount(0);

    // The person's own name.
    await banner.getByRole('button', { name: /^Change your name/ }).click();
    await youField.fill('Ada');
    await youField.press('Enter');
    await roomExpect(banner.getByRole('button', { name: 'Change your name: Ada' })).toBeVisible({ timeout: 15_000 });
    await shot('renamed');

    // Done closes it for good on this browser.
    await banner.getByRole('button', { name: 'Done' }).click();
    await roomExpect(banner).toHaveCount(0);
    await page.reload();
    await roomExpect(room.title()).toHaveText('Launch plan', { timeout: 20_000 });
    await roomExpect(page.locator('mr-welcome-banner section')).toHaveCount(0);
  });
});

base.describe('Get a room where the room service asks for a beta invite @F1 @mobile', () => {
  base('asks only for the code, over the room it opens, and keeps the person on the question when it is refused', async ({ page }, testInfo) => {
    const coordinator = await startCoordinator({ port: await freePort(), invites: true });
    const shot = async (name: string): Promise<void> => {
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/get-room-${testInfo.project.name}-${name}.png` });
    };
    try {
      await page.goto(`${coordinator.origin}/rooms?new`);
      const card = page.getByRole('dialog');
      await expect(card.getByRole('heading')).toHaveText(/^Unlock /, { timeout: 20_000 });
      const field = card.getByLabel('Invite code');
      await expect(field).toBeVisible();
      await page.waitForTimeout(400);
      await shot('unlock');
      await expectAccessible(page);

      // Another name for the room, before it exists.
      const before = await card.getByRole('heading').textContent();
      await card.getByRole('button', { name: 'Pick another name' }).click();
      await expect(card.getByRole('heading')).not.toHaveText(before ?? '');

      // No code: refused at the field.
      await card.getByRole('button', { name: 'Open the room' }).click();
      await expect(field).toHaveAttribute('aria-invalid', 'true');
      await expect(card.getByText('Enter your invite code', { exact: true })).toBeVisible();

      // A code the service doesn't know: the question stays, with what the service said.
      await field.fill('AAAA-BBBB-CCCC-DDDD');
      await card.getByRole('button', { name: 'Open the room' }).click();
      await expect(card.getByRole('alert')).toBeVisible();
      await expect(field).toBeVisible();
      await expect(page).toHaveURL(/\/rooms\?new=?$/);
      await shot('refused');
    } finally {
      await coordinator.stop();
    }
  });
});
