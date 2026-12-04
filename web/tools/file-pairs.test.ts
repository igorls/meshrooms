import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const webRoot = resolve(import.meta.dir, '..');
const appRoot = join(webRoot, 'src', 'app');

function walkFiles(dir: string, acc: string[] = []): string[] {
  if (!existsSync(dir)) return acc;
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const info = statSync(full);
    if (info.isDirectory()) walkFiles(full, acc);
    else acc.push(full);
  }
  return acc;
}

describe('Component file pairs, inline size limits, and banned native APIs', () => {
  test('every @Component follows file-pair naming and combined inline HTML+CSS < 50 lines', () => {
    const tsFiles = walkFiles(appRoot).filter(f => f.endsWith('.ts') && !f.endsWith('.spec.ts'));
    const errors: string[] = [];

    for (const file of tsFiles) {
      const src = readFileSync(file, 'utf8');
      if (!src.includes('@Component(')) continue;

      const stem = basename(file, '.ts');
      const dir = dirname(file);

      if (/\bstyles\s*:\s*\[/.test(src)) {
        errors.push(`${file}: inline styles array is forbidden`);
      }

      const tplUrl = /templateUrl\s*:\s*['"]([^'"]+)['"]/.exec(src)?.[1];
      const styUrl = /styleUrl\s*:\s*['"]([^'"]+)['"]/.exec(src)?.[1];
      const inlineTpl = /template\s*:\s*(`[\s\S]*?`|'[^']*'|"[^"]*")/.exec(src)?.[1];

      if (tplUrl) {
        if (tplUrl !== `./${stem}.html`) {
          errors.push(`${file}: templateUrl "${tplUrl}" must be "./${stem}.html"`);
        } else if (!existsSync(join(dir, `${stem}.html`))) {
          errors.push(`${file}: missing template file ${stem}.html`);
        }
      }

      if (styUrl) {
        if (styUrl !== `./${stem}.css`) {
          errors.push(`${file}: styleUrl "${styUrl}" must be "./${stem}.css"`);
        } else if (!existsSync(join(dir, `${stem}.css`))) {
          errors.push(`${file}: missing style file ${stem}.css`);
        }
      }

      if (inlineTpl) {
        const tplLines = inlineTpl.split(/\r?\n/).length;
        const cssLines = styUrl && existsSync(join(dir, `${stem}.css`))
          ? readFileSync(join(dir, `${stem}.css`), 'utf8').split(/\r?\n/).length
          : 0;
        if (tplLines > 5) {
          errors.push(`${file}: inline template has ${tplLines} lines (max 5); use ${stem}.html`);
        }
        if (tplLines + cssLines >= 50) {
          errors.push(`${file}: combined inline template (${tplLines}) + CSS (${cssLines}) is >= 50 lines; use separate files`);
        }
      }
    }

    expect(errors).toEqual([]);
  });

  test('no native <select> in Angular HTML templates and no alert/confirm/prompt in app TS', () => {
    const allFiles = walkFiles(appRoot);
    const errors: string[] = [];
    for (const file of allFiles) {
      if (file.endsWith('.spec.ts')) continue;
      const src = readFileSync(file, 'utf8');
      if (file.endsWith('.html') && /<select[\s>]/i.test(src)) {
        errors.push(`${file}: native <select> is forbidden`);
      }
      if (file.endsWith('.ts') && /(?<![.\w])(?:(?:window|globalThis|self)\.)?(?:alert|prompt)\s*\(/.test(src)) {
        errors.push(`${file}: native alert/prompt is forbidden`);
      }
    }
    expect(errors).toEqual([]);
  });
});
