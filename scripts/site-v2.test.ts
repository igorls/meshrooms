import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildV2, V2_FILES } from '../site/v2/build';

const root = join(import.meta.dir, '..');
const out = mkdtempSync(join(tmpdir(), 'meshrooms-site-v2-'));
afterAll(() => rmSync(out, { recursive: true, force: true }));

test('the v2 landing page builds, and stays inside the site Content-Security-Policy', async () => {
  await buildV2(out);
  for (const file of V2_FILES) expect(existsSync(join(out, file)), file).toBe(true);

  const html = readFileSync(join(out, 'index.html'), 'utf8');
  // style-src and script-src are 'self' only: an inline style attribute, <style> or inline <script> is blocked.
  expect(html).not.toMatch(/\sstyle="/);
  expect(html).not.toMatch(/<style[\s>]/);
  expect([...html.matchAll(/<script\b[^>]*>/g)].every(m => /\ssrc="\//.test(m[0]))).toBe(true);
  expect(html).not.toMatch(/\son[a-z]+="/);
  // Stylesheets, scripts, fonts and images come from the site itself.
  for (const m of html.matchAll(/<(?:link|script|img)\b[^>]*\s(?:href|src)="([^"]+)"/g)) {
    if (/rel="canonical"/.test(m[0])) continue;
    expect(m[1], m[0]).toMatch(/^\//);
  }
  const css = readFileSync(join(out, 'styles.css'), 'utf8');
  for (const m of css.matchAll(/url\(\s*["']?([^"')]+)/g)) expect(m[1]).toMatch(/^(\/|#)/);
  expect(css).not.toMatch(/@import/);

  // A comparison page: search engines are told to leave it alone.
  expect(html).toContain('<meta name="robots" content="noindex" />');
});

test('the mark on the v2 page is the committed mark, with every cap addressable', async () => {
  await buildV2(out);
  const html = readFileSync(join(out, 'index.html'), 'utf8');
  const marks = html.match(/class="livemark/g)?.length ?? 0;
  expect(marks).toBeGreaterThan(0);
  for (const cap of ['coral', 'amber', 'teal', 'cobalt']) {
    expect(html.match(new RegExp(`class="cap cap-${cap}"`, 'g'))?.length, cap).toBe(marks);
  }
});

test('v2 is not on the public site: the deploy publishes website/, and nothing of v2 is in it', () => {
  expect(existsSync(join(root, 'website', 'v2'))).toBe(false);
  expect(readFileSync(join(root, 'website', 'sitemap.xml'), 'utf8')).not.toContain('/v2');
});
