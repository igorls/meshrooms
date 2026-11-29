import { expect, test } from '@playwright/test';
import { attachGuards } from '../../fixtures/guards';
import { startStaticCspServer } from '../../fixtures/static-csp';

test.describe('M0a entry context & favicon @F1 @F4', () => {
  test('strips #access and #pair from URL, rewrites local / -> /rooms, and serves hashed favicon', async ({ page }) => {
    const srv = await startStaticCspServer({ isLocal: true });
    try {
      const guards = await attachGuards(page, srv.origin);
      await page.goto(`${srv.origin}/#access=ticket-123&pair=offer-456`);

      await expect(page.locator('mr-rooms-home h1')).toBeVisible();
      const url = new URL(page.url());
      expect(url.pathname).toBe('/rooms');
      expect(url.hash).toBe('');

      const iconHref = await page.locator('link[rel="icon"]').getAttribute('href');
      expect(iconHref).toMatch(/^\/assets\/favicon-[a-f0-9]{8}\.svg$/);
      const iconRes = await page.request.get(`${srv.origin}${iconHref}`);
      expect(iconRes.status()).toBe(200);

      await guards.assertClean();
    } finally {
      await srv.close();
    }
  });
});
