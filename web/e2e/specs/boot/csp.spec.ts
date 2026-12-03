import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { expectNoHorizontalOverflow } from '../../fixtures/layout';
import { startStaticCspServer } from '../../fixtures/static-csp';

test.describe('M0a boot CSP & primitives under nonce @F1 @mobile', () => {
  test('loads styles, Manrope Variable font, mr-select, disclosure, and Data Worker with zero CSP violations', async ({ page }) => {
    const srv = await startStaticCspServer();
    try {
      const guards = await attachGuards(page, srv.origin);
      await page.goto(`${srv.origin}/rooms`);

      await expect(page.getByRole('heading', { name: 'Start a room' })).toBeVisible();

      const fontLoaded = await page.evaluate(async () => {
        await document.fonts.ready;
        return document.fonts.check('16px "Manrope Variable"');
      });
      expect(fontLoaded).toBe(true);

      // Verify custom Aria select works under nonce
      await page.locator('[data-settings]:visible').click();
      const langCombo = page.getByRole('combobox', { name: 'Language' });
      await langCombo.click();
      await expect(page.getByRole('listbox')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('listbox')).toBeHidden();
      await page.locator('mr-settings-dialog').getByRole('button', { name: 'Close' }).click();
      await expect(page.locator('mr-settings-dialog')).toBeHidden();

      // Verify disclosure works under nonce (connecting a phone is offered on a phone only)
      const phoneSummary = page.locator('mr-phone-code-entry summary');
      if (await phoneSummary.isVisible()) {
        await phoneSummary.click();
        await expect(page.locator('mr-phone-code-entry details')).toHaveAttribute('open', '');
      }

      // Verify bundled module Data Worker runs under strict CSP
      const uiDir = process.env['MESHROOMS_E2E_UI_DIR'] ?? resolve(import.meta.dirname, '..', '..', '..', 'dist-served');
      const assetsDir = resolve(uiDir, 'assets');
      const workerFile = readdirSync(assetsDir).find(name => /^worker-[A-Za-z0-9_-]+\.js$/.test(name));
      expect(workerFile).toBeTruthy();
      const pong = await page.evaluate(async url => {
        return await new Promise<{ type: string; wordCount: number; qrSize: number }>((ok, fail) => {
          const w = new Worker(url, { type: 'module', name: 'meshrooms-data-spike' });
          w.addEventListener('error', ev => {
            w.terminate();
            fail(new Error(ev.message || 'Worker error'));
          });
          w.addEventListener('message', ev => {
            w.terminate();
            ok(ev.data as { type: string; wordCount: number; qrSize: number });
          });
          w.postMessage({ type: 'ping' });
        });
      }, `${srv.origin}/assets/${workerFile}`);
      expect(pong.type).toBe('pong');
      expect(pong.wordCount).toBeGreaterThan(0);
      expect(pong.qrSize).toBeGreaterThan(0);

      await expectAccessible(page);
      await expectNoHorizontalOverflow(page);
      await guards.assertClean();
    } finally {
      await srv.close();
    }
  });
});
