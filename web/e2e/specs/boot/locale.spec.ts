import { expect, test } from '@playwright/test';
import { attachGuards } from '../../fixtures/guards';
import { startStaticCspServer } from '../../fixtures/static-csp';

test.describe('M0a locale resolution & switching @i18n-only', () => {
  test('boots into pt-BR when browser prefers pt-BR without writing localStorage, and switches cleanly', async ({ page }) => {
    const srv = await startStaticCspServer();
    try {
      const guards = await attachGuards(page, srv.origin);
      await page.goto(`${srv.origin}/rooms`);

      await expect(page.locator('html')).toHaveAttribute('lang', 'pt-BR');
      await expect(page.getByRole('button', { name: 'Continuar' })).toBeVisible();

      const storedOnBoot = await page.evaluate(() => localStorage.getItem('meshrooms:locale'));
      expect(storedOnBoot).toBeNull();

      // Language is in Settings. Switch to English via custom mr-select
      await page.locator('[data-settings]:visible').click();
      await page.getByRole('combobox', { name: 'Idioma' }).click();
      await page.getByRole('option', { name: 'English' }).click();
      await expect(page.locator('html')).toHaveAttribute('lang', 'en');
      await expect(page.getByRole('button', { name: 'Continue' })).toBeVisible();
      expect(await page.evaluate(() => localStorage.getItem('meshrooms:locale'))).toBe('en');

      // Switch back to Browser default -> clears storage
      await page.getByRole('combobox', { name: 'Language' }).click();
      await page.getByRole('option', { name: 'Browser default' }).click();
      await expect(page.locator('html')).toHaveAttribute('lang', 'pt-BR');
      expect(await page.evaluate(() => localStorage.getItem('meshrooms:locale'))).toBeNull();

      await guards.assertClean();
    } finally {
      await srv.close();
    }
  });
});
