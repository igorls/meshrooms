import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';
import { ShellPage } from '../../pages/shell.page';

/** Set MR_SHOTS to a folder to keep pictures of each step. */
const SHOTS = process.env['MR_SHOTS'];

test.describe('A room wears one of the logo\'s caps, in a color the person can change @F1 @cross', () => {
  test('cap beside the name, initials when the rail folds, and a color of your own that stays', async ({ page, coordinator }) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const shell = new ShellPage(page);
    const shot = async (name: string): Promise<void> => {
      if (!SHOTS) return;
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: join(SHOTS, `${name}.png`) });
    };

    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'Customer app');
    await expect(room.title()).toHaveText('Customer app');
    for (const title of ['Client pitch', 'Partner API', 'Hiring plan']) {
      await shell.createRoomButton().click();
      const dialog = shell.createRoomDialog();
      await dialog.locator('mr-create-room input').nth(1).fill(title);
      await dialog.getByRole('button', { name: 'Create room' }).click();
      await expect(room.title()).toHaveText(title);
    }

    // Open rail: the room's sign is a cap, and its initials are there but not shown.
    const row = shell.roomLink('Hiring plan');
    const glyph = row.locator('mr-room-glyph');
    await expect(glyph).toHaveAttribute('data-tone', /^[0-5]$/);
    await expect(glyph).not.toHaveClass(/is-tile/);
    await expect(glyph.locator('.mr-room-glyph__mono')).toHaveCSS('opacity', '0');
    // The open room's cap is lit; a quiet room's rests.
    await expect(glyph).not.toHaveClass(/is-resting/);
    await expect(shell.roomLink('Customer app').locator('mr-room-glyph')).toHaveClass(/is-resting/);
    await shot('1-rail-open');

    // The header carries the same cap; Room settings, which its button opens, has the six colors.
    const own = await glyph.getAttribute('data-tone');
    const button = room.titleButton();
    await expect(button.locator('mr-room-glyph')).toHaveAttribute('data-tone', own!);
    await button.click();
    const group = page.getByRole('radiogroup', { name: 'Room color' });
    await expect(group).toBeVisible();
    await expect(group.getByRole('radio')).toHaveCount(6);
    await expect(group.getByRole('radio', { checked: true })).toHaveCount(1);
    await shot('2-picker');

    const next = String((Number(own) + 2) % 6);
    const names = ['Sky', 'Teal', 'Violet', 'Amber', 'Coral', 'Cobalt'];
    await group.getByRole('radio', { name: names[Number(next)] }).check();
    await expect(glyph).toHaveAttribute('data-tone', next);
    await expect(button.locator('mr-room-glyph')).toHaveAttribute('data-tone', next);
    await page.keyboard.press('Escape');
    await expect(group).toBeHidden();
    await expect(button).toBeFocused();

    // Folded, every room is its initials on a tile in the room's tone.
    await shell.railToggle().click();
    await expect(shell.host()).toHaveClass(/is-rail-collapsed/);
    await expect(glyph).toHaveClass(/is-tile/);
    await expect(glyph.locator('.mr-room-glyph__mono')).toHaveText('HP');
    await expect(glyph.locator('.mr-room-glyph__mono')).toHaveCSS('opacity', '1');
    await shot('3-rail-folded');

    // The choice is this browser's: it is there after a reload, and choosing the room's own color forgets it.
    await page.reload();
    await expect(room.title()).toHaveText('Hiring plan');
    await expect(glyph).toHaveAttribute('data-tone', next);
    expect(await page.evaluate(() => localStorage.getItem('meshrooms:room-tones'))).toContain(`:${next}`);
    await shell.railToggle().click();
    await expect(glyph).not.toHaveClass(/is-tile/);

    await button.click();
    await group.getByRole('radio', { name: names[Number(own)] }).check();
    await expect(glyph).toHaveAttribute('data-tone', own!);
    expect(await page.evaluate(() => localStorage.getItem('meshrooms:room-tones'))).toBeNull();
    await page.keyboard.press('Escape');

    // The rooms page lists the rooms under the same caps.
    await page.goto(`${coordinator.origin}/rooms`);
    await expect(page.locator('mr-recent-rooms mr-room-glyph')).toHaveCount(4);
    await expect(page.locator('mr-recent-rooms mr-room-glyph').last()).toBeVisible();
    await shot('4-rooms-page');

    await expectAccessible(page);
    await guards.assertClean();
  });
});
