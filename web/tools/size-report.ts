#!/usr/bin/env bun
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

export interface SizeEntry {
  file: string;
  kind: 'initial-js' | 'initial-css' | 'worker' | 'lazy-js' | 'asset';
  rawBytes: number;
  gzipBytes: number;
}

export interface SizeReport {
  entries: SizeEntry[];
  initialJsRaw: number;
  initialJsGzip: number;
  initialCssRaw: number;
  initialCssGzip: number;
  rawToGzipRatio: number;
  violations: string[];
}

export const BUDGETS_GZIP = {
  initialJsCutover: 230 * 1024,
  initialCss: 30 * 1024,
  lazyChunk: 40 * 1024,
  workerChunk: 90 * 1024,
};

export function analyzeSize(servedDir: string): SizeReport {
  const indexHtml = readFileSync(join(servedDir, 'index.html'), 'utf8');
  const assetsDir = join(servedDir, 'assets');
  if (!existsSync(assetsDir)) {
    throw new Error(`Missing assets/ directory in ${servedDir}`);
  }

  const initialFiles = new Set<string>();
  for (const m of indexHtml.matchAll(/(?:src|href)="\/assets\/([^"]+)"/g)) {
    initialFiles.add(m[1]);
  }

  const entries: SizeEntry[] = [];
  for (const name of readdirSync(assetsDir).sort()) {
    const bytes = readFileSync(join(assetsDir, name));
    const gzipBytes = gzipSync(bytes, { level: 9 }).length;
    let kind: SizeEntry['kind'] = 'asset';
    if (name.endsWith('.js')) {
      if (initialFiles.has(name)) kind = 'initial-js';
      else if (name.startsWith('worker-')) kind = 'worker';
      else kind = 'lazy-js';
    } else if (name.endsWith('.css')) {
      kind = initialFiles.has(name) ? 'initial-css' : 'asset';
    }
    entries.push({ file: name, kind, rawBytes: bytes.length, gzipBytes });
  }

  const initialJsRaw = entries.filter(e => e.kind === 'initial-js').reduce((s, e) => s + e.rawBytes, 0);
  const initialJsGzip = entries.filter(e => e.kind === 'initial-js').reduce((s, e) => s + e.gzipBytes, 0);
  const initialCssRaw = entries.filter(e => e.kind === 'initial-css').reduce((s, e) => s + e.rawBytes, 0);
  const initialCssGzip = entries.filter(e => e.kind === 'initial-css').reduce((s, e) => s + e.gzipBytes, 0);
  const rawToGzipRatio = initialJsGzip > 0 ? Number((initialJsRaw / initialJsGzip).toFixed(2)) : 0;

  const violations: string[] = [];
  if (initialJsGzip > BUDGETS_GZIP.initialJsCutover) {
    violations.push(`Initial JS gzip ${initialJsGzip} B exceeds cutover budget ${BUDGETS_GZIP.initialJsCutover} B`);
  }
  if (initialCssGzip > BUDGETS_GZIP.initialCss) {
    violations.push(`Initial CSS gzip ${initialCssGzip} B exceeds budget ${BUDGETS_GZIP.initialCss} B`);
  }
  for (const e of entries) {
    if (e.kind === 'worker' && e.gzipBytes > BUDGETS_GZIP.workerChunk) {
      violations.push(`Worker chunk ${e.file} gzip ${e.gzipBytes} B exceeds budget ${BUDGETS_GZIP.workerChunk} B`);
    }
    if (e.kind === 'lazy-js' && e.gzipBytes > BUDGETS_GZIP.lazyChunk) {
      // VFS/Docs chunk is 70 KB in M10; for M0a-M9 all lazy chunks are <= 40 KB unless named vfs
      violations.push(`Lazy chunk ${e.file} gzip ${e.gzipBytes} B exceeds budget ${BUDGETS_GZIP.lazyChunk} B`);
    }
  }

  return { entries, initialJsRaw, initialJsGzip, initialCssRaw, initialCssGzip, rawToGzipRatio, violations };
}

if (import.meta.main) {
  const dir = resolve(process.argv[2] ?? join(import.meta.dir, '..', 'dist-served'));
  const report = analyzeSize(dir);
  console.log(`Size report for ${dir}:`);
  console.log(`  Initial JS:  ${(report.initialJsRaw / 1024).toFixed(1)} KB raw / ${(report.initialJsGzip / 1024).toFixed(1)} KB gzip (ratio ${report.rawToGzipRatio}x)`);
  console.log(`  Initial CSS: ${(report.initialCssRaw / 1024).toFixed(1)} KB raw / ${(report.initialCssGzip / 1024).toFixed(1)} KB gzip`);
  for (const e of report.entries) {
    console.log(`  [${e.kind.padEnd(11)}] ${e.file.padEnd(36)} ${(e.rawBytes / 1024).toFixed(1)} KB raw / ${(e.gzipBytes / 1024).toFixed(1)} KB gzip`);
  }
  if (report.violations.length > 0) {
    for (const v of report.violations) console.error(`BUDGET VIOLATION: ${v}`);
    process.exit(1);
  }
}
