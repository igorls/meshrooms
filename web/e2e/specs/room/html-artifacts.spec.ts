import { expect, test } from '../../fixtures/test';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import type { Page } from '@playwright/test';

/**
 * Sandboxed live HTML artifacts in the real hosted browser app under full production CSP
 * (`script-src 'self'; style-src 'self' 'nonce-...'`): verifies `/artifact-frame` isolates
 * the iframe's policy container and opaque `null` origin without loosening the main app CSP,
 * enforces the Run-on-click gate with a distinct self badge, serves folder-scoped VFS reads,
 * preserves approval across View -> Edit -> Save -> View, and forwards Escape from wide view.
 */
test.describe('Sandboxed HTML artifacts under production CSP @documents', () => {
  const createDoc = async (page: Page, path: string, body: string) => {
    await page.locator('[data-documents-new]').click();
    await page.locator('[data-documents-name]').fill(path);
    await page.locator('mr-documents-panel form button[type="submit"]').click();
    const editor = page.locator('[data-documents-text]');
    await expect(editor).toBeVisible({ timeout: 15_000 });
    await editor.fill(body);
    await page.locator('[data-documents-save]').click();
    await expect(page.locator('mr-documents-panel')).toContainText('Saved', { timeout: 15_000 });
    await page.locator('[data-documents-back]').click();
    await expect(page.locator('[data-documents-row]', { hasText: path.split('/').at(-1)! })).toBeVisible({
      timeout: 15_000,
    });
  };

  test('runs sandboxed HTML artifact via /artifact-frame under strict main-app CSP with folder-scoped VFS and self-edit continuity', async ({
    page,
    relayCoordinator: coordinator,
  }) => {
    test.setTimeout(120_000);

    // Confirm the main app keeps its strict production CSP (script-src 'self', no unsafe-inline).
    const roomDocResponse = await page.request.get(`${coordinator.origin}/rooms`);
    const appCsp = roomDocResponse.headers()['content-security-policy'] ?? '';
    expect(appCsp).toContain("script-src 'self'");
    expect(appCsp).not.toContain("script-src 'self' 'unsafe-inline'");

    // Confirm /artifact-frame sends its own sandboxed HTTP CSP and SAMEORIGIN framing.
    const frameRes = await page.request.get(`${coordinator.origin}/artifact-frame`);
    expect(frameRes.status()).toBe(200);
    expect(frameRes.headers()['x-frame-options']).toBe('SAMEORIGIN');
    const frameCsp = frameRes.headers()['content-security-policy'] ?? '';
    expect(frameCsp).toContain('sandbox allow-scripts');
    expect(frameCsp).not.toContain('allow-same-origin');
    expect(frameCsp).toContain("connect-src 'none'");
    expect(frameCsp).toContain("frame-ancestors 'self'");

    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'Artifact Room');
    await expect(room.title()).toHaveText('Artifact Room');

    await page.locator('button[aria-controls="browser-documents"]').click();
    const panel = page.locator('mr-documents-panel');
    await expect(panel).toContainText('No documents yet', { timeout: 30_000 });

    await createDoc(page, 'dash/metrics.json', JSON.stringify({ mrr: 1200 }));
    await createDoc(page, 'notes/secret.md', 'TOP_SECRET_OUTSIDE_FOLDER');

    const artifactHtml = (heading: string) => `<!doctype html>
<style>
  body { background: rgb(18, 52, 86); color: rgb(255, 255, 255); margin: 0; font-family: sans-serif; }
</style>
<h1 id="title">${heading}</h1>
<button id="inner-btn" type="button">Focus me</button>
<pre id="status">booting</pre>
<script>
  (async () => {
    const out = { origin: window.origin, parentBlocked: false, mrr: null, secretDenied: null, fetchBlocked: false };
    try { void window.parent.document.title; } catch (_) { out.parentBlocked = true; }
    const metrics = await window.meshrooms.vfs.readJson('dash/metrics.json');
    out.mrr = metrics.mrr;
    try { await window.meshrooms.vfs.read('notes/secret.md'); } catch (e) { out.secretDenied = e.code; }
    try { await fetch('https://example.invalid/ping'); } catch (_) { out.fetchBlocked = true; }
    document.getElementById('status').textContent = JSON.stringify(out);
  })();
</script>`;

    await createDoc(page, 'dash/report.html', artifactHtml('Sales v1'));

    // Open dash/report.html -> opens in View mode behind the Run-on-click gate (zero iframe before Run).
    await page.locator('[data-documents-row]', { hasText: 'report.html' }).click();
    await expect(page.locator('[data-artifact-gate]')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-artifact-iframe]')).toHaveCount(0);
    await expect(page.locator('[data-artifact-author-self]')).toContainText('Ada');
    await expect(page.locator('[data-artifact-self-badge]')).toHaveText('You');
    await expect(page.locator('[data-artifact-scope]')).toContainText('dash/');

    // Click Run -> mounts /artifact-frame, runs inline style + script, reads sibling JSON, blocks outside folder & fetch.
    await page.locator('[data-artifact-run]').click();
    const iframe = page.locator('[data-artifact-iframe]');
    await expect(iframe).toBeVisible({ timeout: 15_000 });
    await expect(iframe).toHaveAttribute('sandbox', 'allow-scripts');
    await expect(iframe).toHaveAttribute('referrerpolicy', 'no-referrer');
    await expect(iframe).toHaveAttribute('src', '/artifact-frame');

    const frame = page.frameLocator('[data-artifact-iframe]');
    await expect(frame.locator('#title')).toHaveText('Sales v1', { timeout: 15_000 });
    await expect(frame.locator('#status')).toContainText('"mrr":1200', { timeout: 15_000 });
    const parsed = JSON.parse((await frame.locator('#status').textContent()) ?? '{}') as Record<string, unknown>;
    expect(parsed).toEqual({
      origin: 'null',
      parentBlocked: true,
      mrr: 1200,
      secretDenied: 'VFS_SCOPE_DENIED',
      fetchBlocked: true,
    });
    const bg = await frame.locator('body').evaluate(el => getComputedStyle(el).backgroundColor);
    expect(bg).toBe('rgb(18, 52, 86)');

    // S1: View (running) -> Edit -> edit -> Save -> View preserves approval via signed op-DAG self-verification.
    await page.locator('[data-documents-modes] button', { hasText: 'Edit' }).click();
    await page.locator('[data-documents-text]').fill(artifactHtml('Sales v2'));
    await page.locator('[data-documents-save]').click();
    await expect(panel).toContainText('Saved', { timeout: 15_000 });
    await page.locator('[data-documents-modes] button', { hasText: 'View' }).click();

    await expect(page.locator('[data-artifact-gate]')).toHaveCount(0);
    await expect(frame.locator('#title')).toHaveText('Sales v2', { timeout: 15_000 });
    await expect(frame.locator('#status')).toContainText('"mrr":1200', { timeout: 15_000 });

    // Nit 1: Escape from inside a focused iframe in fullscreen exits fullscreen only; Escape in non-fullscreen wide sheet closes the sheet.
    await page.locator('[data-documents-widen]').click();
    const sheet = page.locator('dialog[data-documents-sheet]');
    await expect(sheet).toBeVisible({ timeout: 15_000 });
    const sheetFrame = page.frameLocator('dialog[data-documents-sheet] [data-artifact-iframe]');
    await expect(sheetFrame.locator('#inner-btn')).toBeVisible({ timeout: 15_000 });
    await sheet.locator('[data-artifact-expand]').click();
    await expect(sheet.locator('[data-artifact-root].is-expanded')).toBeVisible();
    await sheetFrame.locator('#inner-btn').click();
    await page.keyboard.press('Escape');
    await expect(sheet.locator('[data-artifact-root].is-expanded')).toHaveCount(0);
    await expect(sheet).toBeVisible();
    await sheetFrame.locator('#inner-btn').click();
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
  });
});
