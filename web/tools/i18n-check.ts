#!/usr/bin/env bun
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { generateCatalog } from './i18n-catalog';

const webRoot = resolve(import.meta.dir, '..');
const i18nRoot = join(webRoot, 'src', 'i18n');
const config = JSON.parse(readFileSync(join(webRoot, 'i18n.config.json'), 'utf8')) as {
  sourceLocale: string;
  offeredLocales: string[];
};

const ALLOWED_TAGS = new Set(['b', 'em', 'code', 'kbd', 'slot']);

function run(cmd: string, args: string[]): { stdout: string; stderr: string; status: number } {
  const res = spawnSync(cmd, args, { cwd: webRoot, encoding: 'utf8', shell: process.platform === 'win32' });
  return {
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    status: res.status ?? 1,
  };
}

function flatten(obj: unknown, prefix = '', out = new Map<string, unknown>()): Map<string, unknown> {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      out.set(path, v);
    } else if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
      const keys = Object.keys(v);
      if (keys.some(p => p === 'one' || p === 'other' || p === '=0' || p === 'few' || p === 'many')) {
        out.set(path, v);
      } else {
        flatten(v, path, out);
      }
    }
  }
  return out;
}

function extractPlaceholders(str: string): string[] {
  return [...str.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map(m => m[1]).sort();
}

function checkStringsAndTags(locale: string, ns: string, key: string, value: string, errors: string[]) {
  if (value.length === 0) errors.push(`${locale}/${ns}:${key} is empty`);
  if (/^\s|\s$/.test(value)) errors.push(`${locale}/${ns}:${key} has leading or trailing whitespace`);
  if (value.includes('{{')) errors.push(`${locale}/${ns}:${key} contains "{{"`);
  for (const m of value.matchAll(/<\/?([a-zA-Z][a-zA-Z0-9-]*)[^>]*>/g)) {
    const tag = m[1].toLowerCase();
    if (!ALLOWED_TAGS.has(tag) && !tag.startsWith('slot-')) {
      errors.push(`${locale}/${ns}:${key} uses disallowed rich-text tag <${m[1]}>`);
    }
  }
}

// 1. ats generate --check
const gen = run('bunx', ['ats', 'generate', '-i', 'src/i18n/en', '-o', 'src/i18n/keys.generated.ts', '--check']);
if (gen.status !== 0) {
  console.error('ats generate --check failed:\n', gen.stdout, gen.stderr);
  process.exit(1);
}

// 2. catalog check
generateCatalog(true);

// 3. ats check --strict (U1: native exit 1 on findings)
const chk = run('bunx', ['ats', 'check', '--strict', '--i18n', 'src/i18n/en', '--src', 'src/app']);
if (chk.status !== 0) {
  console.error('ats check --strict failed:\n', chk.stdout, chk.stderr);
  process.exit(1);
}

// 4. Placeholder parity, plural forms, rich-text tags, whitespace
const errors: string[] = [];
const sourceDir = join(i18nRoot, config.sourceLocale);
const namespaces = readdirSync(sourceDir).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5));

for (const ns of namespaces) {
  const sourceJson = JSON.parse(readFileSync(join(sourceDir, `${ns}.json`), 'utf8')) as unknown;
  const sourceFlat = flatten(sourceJson);

  for (const locale of config.offeredLocales) {
    const targetPath = join(i18nRoot, locale, `${ns}.json`);
    if (!existsSync(targetPath)) {
      errors.push(`Missing file ${locale}/${ns}.json`);
      continue;
    }
    const targetFlat = flatten(JSON.parse(readFileSync(targetPath, 'utf8')));

    for (const [key, srcVal] of sourceFlat) {
      const dstVal = targetFlat.get(key);
      if (dstVal === undefined) {
        errors.push(`Missing key ${locale}/${ns}:${key}`);
        continue;
      }
      if (typeof srcVal === 'string') {
        if (typeof dstVal !== 'string') {
          errors.push(`Type mismatch for ${locale}/${ns}:${key} (expected string)`);
          continue;
        }
        checkStringsAndTags(locale, ns, key, dstVal, errors);
        const p1 = extractPlaceholders(srcVal);
        const p2 = extractPlaceholders(dstVal);
        if (p1.join(',') !== p2.join(',')) {
          errors.push(`Placeholder mismatch on ${locale}/${ns}:${key}: expected [${p1.join(',')}] got [${p2.join(',')}]`);
        }
      } else if (typeof srcVal === 'object' && srcVal !== null) {
        if (typeof dstVal !== 'object' || dstVal === null) {
          errors.push(`Type mismatch for ${locale}/${ns}:${key} (expected plural object)`);
          continue;
        }
        const sObj = srcVal as Record<string, string>;
        const dObj = dstVal as Record<string, string>;
        if (!('one' in dObj) || !('other' in dObj)) {
          errors.push(`Plural ${locale}/${ns}:${key} must include "one" and "other"`);
        }
        if (('=0' in sObj) !== ('=0' in dObj)) {
          errors.push(`Plural "=0" parity mismatch on ${locale}/${ns}:${key}`);
        }
        const refParams = extractPlaceholders(sObj.other ?? '');
        for (const [form, text] of Object.entries(dObj)) {
          checkStringsAndTags(locale, ns, `${key}.${form}`, text, errors);
          const fParams = extractPlaceholders(text);
          if (fParams.join(',') !== refParams.join(',')) {
            errors.push(`Placeholder mismatch on ${locale}/${ns}:${key}.${form}: expected [${refParams.join(',')}] got [${fParams.join(',')}]`);
          }
        }
      }
    }
  }
}

if (errors.length > 0) {
  console.error('i18n-check errors:\n' + errors.map(e => `  - ${e}`).join('\n'));
  process.exit(1);
}

// 5. ats scan (advisory in M0a, gating from M2)
const scan = run('bunx', ['ats', 'scan', '--src', 'src/app', '--extensions', '.html', '--min-score', '3', '--json']);
if (scan.status === 0 && scan.stdout.trim()) {
  try {
    const allow = existsSync(join(webRoot, 'tools', 'i18n-scan-allow.json'))
      ? (JSON.parse(readFileSync(join(webRoot, 'tools', 'i18n-scan-allow.json'), 'utf8')) as string[])
      : [];
    const parsed = JSON.parse(scan.stdout) as unknown;
    const count = Array.isArray(parsed) ? parsed.length : 0;
    console.log(`ats scan (advisory M0a): ${count} candidate(s), ${allow.length} allowlisted`);
  } catch {
    console.log('ats scan (advisory M0a) completed');
  }
}

console.log('i18n:check OK');
