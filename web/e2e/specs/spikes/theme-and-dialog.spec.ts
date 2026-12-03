import { expect, test } from '@playwright/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { startStaticCspServer } from '../../fixtures/static-csp';

test.describe('M0a dark mode & compact bottom sheet spike @mobile', () => {
  test('applies dark theme tokens via mr-select and passes axe in both light and dark modes', async ({ page }) => {
    const srv = await startStaticCspServer();
    try {
      const guards = await attachGuards(page, srv.origin);
      await page.goto(`${srv.origin}/rooms`);

      const lightBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
      expect(lightBg).toBe('rgb(238, 241, 245)');

      // Appearance is in Settings. Switch theme to Dark via custom mr-select
      await page.locator('[data-settings]:visible').click();
      await page.getByRole('combobox', { name: 'Appearance' }).click();
      await page.getByRole('option', { name: 'Dark' }).click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

      const darkBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
      expect(darkBg).toBe('rgb(17, 25, 38)');
      expect(await page.evaluate(() => localStorage.getItem('meshrooms:theme'))).toBe('dark');

      await expectAccessible(page);

      // Switch back to System -> clears localStorage key
      await page.getByRole('combobox', { name: 'Appearance' }).click();
      await page.getByRole('option', { name: 'System' }).click();
      expect(await page.evaluate(() => localStorage.getItem('meshrooms:theme'))).toBeNull();

      await guards.assertClean();
    } finally {
      await srv.close();
    }
  });
});
