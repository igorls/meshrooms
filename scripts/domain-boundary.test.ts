import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const SRC_ROOT = join(ROOT, 'src');

/** Test-only files under `src/` that are excluded from the runtime no-npm-import rule. */
const TEST_SUPPORT_FILES = new Set([
  'src/browser/test-indexeddb.ts',
  'src/browser/vfs/store-conformance.ts',
]);

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsFiles(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

function collectSpecifiers(source: string): string[] {
  const specs: string[] = [];
  for (const m of source.matchAll(/(?:import|export)\s+(?:type\s+)?(?:[^'"\n]*?\s+from\s+)?['"]([^'"]+)['"]/g)) {
    specs.push(m[1]);
  }
  for (const m of source.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    specs.push(m[1]);
  }
  return specs;
}

describe('domain boundary (src/**/*.ts)', () => {
  const files = walkTsFiles(SRC_ROOT);

  test('discovers domain TypeScript files', () => {
    expect(files.length).toBeGreaterThan(20);
  });

  test('no @angular/* import anywhere in src/**/*.ts', () => {
    const violations: string[] = [];
    for (const file of files) {
      const rel = file.slice(ROOT.length + 1).replace(/\\/g, '/');
      for (const spec of collectSpecifiers(readFileSync(file, 'utf8'))) {
        if (spec === '@angular' || spec.startsWith('@angular/')) violations.push(`${rel}: ${spec}`);
      }
    }
    expect(violations).toEqual([]);
  });

  test('no .ts or .tsx extension in imports anywhere in src/**/*.ts', () => {
    const violations: string[] = [];
    for (const file of files) {
      const rel = file.slice(ROOT.length + 1).replace(/\\/g, '/');
      for (const spec of collectSpecifiers(readFileSync(file, 'utf8'))) {
        if (/\.[cm]?tsx?$/i.test(spec)) violations.push(`${rel}: ${spec}`);
      }
    }
    expect(violations).toEqual([]);
  });

  test('no npm, built-in, or outside-src imports in non-test src/**/*.ts', () => {
    const violations: string[] = [];
    for (const file of files) {
      const rel = file.slice(ROOT.length + 1).replace(/\\/g, '/');
      if (rel.endsWith('.test.ts') || TEST_SUPPORT_FILES.has(rel)) continue;
      for (const spec of collectSpecifiers(readFileSync(file, 'utf8'))) {
        if (!spec.startsWith('./') && !spec.startsWith('../')) {
          violations.push(`${rel}: non-relative import "${spec}"`);
          continue;
        }
        const resolved = resolve(dirname(file), spec);
        if (!resolved.startsWith(SRC_ROOT + '\\') && !resolved.startsWith(SRC_ROOT + '/') && resolved !== SRC_ROOT) {
          violations.push(`${rel}: escapes src/ via "${spec}"`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
