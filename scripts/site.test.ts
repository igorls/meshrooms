import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSite, SITE_FILES } from '../site/build';

const root = join(import.meta.dir, '..');
const out = mkdtempSync(join(tmpdir(), 'meshrooms-site-'));
afterAll(() => rmSync(out, { recursive: true, force: true }));

test('the committed meshrooms.ai pages are what site/ builds (run `bun run build:site` after changing site/ or releasing)', async () => {
  await buildSite(out);
  for (const file of SITE_FILES) {
    expect(readFileSync(join(root, 'website', file), 'utf8'), file).toBe(readFileSync(join(out, file), 'utf8'));
  }
});

test('the pages stay inside the site Content-Security-Policy: nothing inline, nothing from another host', () => {
  for (const file of ['index.html', 'pt/index.html']) {
    const html = readFileSync(join(root, 'website', file), 'utf8');
    // style-src and script-src are 'self' only: an inline style attribute, <style> or inline <script> is blocked.
    expect(html, file).not.toMatch(/\sstyle="/);
    expect(html, file).not.toMatch(/<style[\s>]/);
    expect([...html.matchAll(/<script\b[^>]*>/g)].every(m => /\ssrc="\//.test(m[0])), file).toBe(true);
    expect(html, file).not.toMatch(/\son[a-z]+="/);
    // Stylesheets, scripts, fonts and images come from the site itself.
    for (const m of html.matchAll(/<(?:link|script|img)\b[^>]*\s(?:href|src)="([^"]+)"/g)) {
      const tag = m[0];
      if (/rel="(?:canonical|alternate)"/.test(tag)) continue;
      expect(m[1], `${file}: ${tag}`).toMatch(/^\//);
    }
  }
  for (const cssFile of ['website/styles.css', 'website/pt/styles.css']) {
    const css = readFileSync(join(root, cssFile), 'utf8');
    for (const m of css.matchAll(/url\(\s*["']?([^"')]+)/g)) expect(m[1], cssFile).toMatch(/^(\/|data:|#)/);
    expect(css, cssFile).not.toMatch(/@import/);
  }
});

test('both landing pages include a clear My rooms / Minhas salas link to /rooms in the top nav', () => {
  const en = readFileSync(join(root, 'website/index.html'), 'utf8');
  const pt = readFileSync(join(root, 'website/pt/index.html'), 'utf8');
  expect(en).toContain('<a class="nav-rooms" href="/rooms">My rooms</a>');
  expect(pt).toContain('<a class="nav-rooms" href="/rooms">Minhas salas</a>');
});
