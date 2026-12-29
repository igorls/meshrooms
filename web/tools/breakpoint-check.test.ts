import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ARTIFACT_ACTIONS_COMPACT, DOCUMENT_ACTIONS_COMPACT, ROOM_HEADER_TIGHT } from '../src/app/platform/breakpoints';

const webRoot = resolve(import.meta.dir, '..');
const srcRoot = join(webRoot, 'src');
const breakpointsFile = join(srcRoot, 'app', 'platform', 'breakpoints.ts');

function walkCss(dir: string, acc: string[] = []): string[] {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const info = statSync(full);
    if (info.isDirectory()) walkCss(full, acc);
    else if (name.endsWith('.css')) acc.push(full);
  }
  return acc;
}

const ALLOWED_NON_WIDTH_MEDIA = new Set([
  '(pointer: coarse)',
  '(hover: none)',
  '(prefers-reduced-motion: reduce)',
  '(prefers-color-scheme: dark)',
  '(prefers-color-scheme: light)',
  '(forced-colors: active)',
]);

describe('CSS @media and @container breakpoints', () => {
  test('every CSS @media / @container query matches breakpoints.ts or allowed capability queries', () => {
    const bpSource = readFileSync(breakpointsFile, 'utf8');
    const bpQueries = new Set<string>();
    for (const m of bpSource.matchAll(/['"`](\([^'"`]+\))['"`]/g)) {
      bpQueries.add(m[1].replace(/\s+/g, ' ').trim());
    }
    expect(bpQueries.size).toBeGreaterThanOrEqual(4);

    const componentQueries = new Set<string>([ARTIFACT_ACTIONS_COMPACT, DOCUMENT_ACTIONS_COMPACT, ROOM_HEADER_TIGHT]);
    const sharedContainerWidth = /^(?:[\w-]+\s+)?\((?:max-width: |width < )(?:520|600|700)px\)$/;
    const cssFiles = walkCss(srcRoot);
    const errors: string[] = [];

    for (const file of cssFiles) {
      const css = readFileSync(file, 'utf8');
      for (const m of css.matchAll(/@media\s+([^{]+)\{/g)) {
        const cond = m[1].replace(/\s+/g, ' ').trim();
        if (!bpQueries.has(cond) && !ALLOWED_NON_WIDTH_MEDIA.has(cond)) {
          errors.push(`${file}: disallowed @media condition "${cond}"`);
        }
      }
      for (const m of css.matchAll(/@container\s+([^{]+)\{/g)) {
        const cond = m[1].replace(/\s+/g, ' ').trim();
        if (!sharedContainerWidth.test(cond) && !componentQueries.has(cond)) {
          errors.push(`${file}: disallowed @container condition "${cond}"`);
        }
      }
    }

    expect(errors).toEqual([]);
  });
});
