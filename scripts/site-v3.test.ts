import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildV3, V3_FILES } from '../site/v3/build';

const root = join(import.meta.dir, '..');
const out = mkdtempSync(join(tmpdir(), 'meshrooms-site-v3-'));
afterAll(() => rmSync(out, { recursive: true, force: true }));

test('the v3 landing page builds, and stays inside the site Content-Security-Policy', async () => {
  await buildV3(out);
  for (const file of V3_FILES) expect(existsSync(join(out, file)), file).toBe(true);

  const html = readFileSync(join(out, 'index.html'), 'utf8');
  // style-src and script-src are 'self' only: an inline style attribute, <style> or inline <script> is blocked.
  expect(html).not.toMatch(/\sstyle="/);
  expect(html).not.toMatch(/<style[\s>]/);
  expect([...html.matchAll(/<script\b[^>]*>/g)].every(m => /\ssrc="\//.test(m[0]))).toBe(true);
  expect(html).not.toMatch(/\son[a-z]+="/);
  // Stylesheets, scripts, fonts and images come from the site itself.
  for (const m of html.matchAll(/<(?:link|script|img)\b[^>]*\s(?:href|src)="([^"]+)"/g)) {
    if (/rel="(?:canonical|alternate)"/.test(m[0])) continue;
    expect(m[1], m[0]).toMatch(/^\//);
  }
  const css = readFileSync(join(out, 'styles.css'), 'utf8');
  for (const m of css.matchAll(/url\(\s*["']?([^"')]+)/g)) expect(m[1]).toMatch(/^(\/|#)/);
  expect(css).not.toMatch(/@import/);

  expect(html).not.toContain("noindex");
  expect(html).toContain('<link rel="stylesheet" href="/styles.css" />');
  expect(html).toContain('<script src="/main.js" defer></script>');
  expect(html).not.toContain("/v3/");
});

test('the mark on the v3 page is the committed mark, with every cap addressable', async () => {
  await buildV3(out);
  const html = readFileSync(join(out, 'index.html'), 'utf8');
  const marks = html.match(/class="livemark/g)?.length ?? 0;
  expect(marks).toBeGreaterThan(0);
  for (const cap of ['coral', 'amber', 'teal', 'cobalt']) {
    expect(html.match(new RegExp(`class="cap cap-${cap}"`, 'g'))?.length, cap).toBe(marks);
  }
});

test('v3 is the public English home: website/index.html, styles.css and main.js match a fresh v3 build', async () => {
  await buildV3(out);
  for (const v of ['v2', 'v3']) {
    expect(existsSync(join(root, 'website', v)), v).toBe(false);
    expect(readFileSync(join(root, 'website', 'sitemap.xml'), 'utf8')).not.toContain(`/${v}`);
  }
  for (const file of V3_FILES) {
    expect(readFileSync(join(root, 'website', file), 'utf8'), file).toBe(readFileSync(join(out, file), 'utf8'));
  }
});
