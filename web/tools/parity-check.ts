#!/usr/bin/env bun
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

interface PlaywrightReport {
  suites?: Suite[];
}
interface Suite {
  title: string;
  specs?: Spec[];
  suites?: Suite[];
}
interface Spec {
  title: string;
  tags?: string[];
  tests?: TestRun[];
}
interface TestRun {
  projectName: string;
  status: string;
  results?: Array<{ status: string }>;
}

const webRoot = resolve(import.meta.dir, '..');
const args = process.argv.slice(2);
let reportPath = join(webRoot, 'test-results', 'results.json');
let checkAll = false;
const requestedIds: string[] = [];

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--report' && args[i + 1]) reportPath = resolve(args[++i]);
  else if (arg === '--all') checkAll = true;
  else if (arg === '--ids' && args[i + 1]) {
    requestedIds.push(...args[++i].split(',').map(s => s.trim()).filter(Boolean));
  }
}

const ALL_PARITY_IDS = Array.from({ length: 34 }, (_, i) => `F${i + 1}`);
const targetIds = checkAll ? ALL_PARITY_IDS : requestedIds;

if (targetIds.length === 0) {
  console.log('parity-check: no parity ids requested (pass --ids F1,F2 or --all).');
  process.exit(0);
}

if (!existsSync(reportPath)) {
  console.error(`parity-check: missing Playwright JSON report at ${reportPath}`);
  process.exit(1);
}

const report = JSON.parse(readFileSync(reportPath, 'utf8')) as PlaywrightReport;

function collectSpecs(suite: Suite, acc: Spec[] = []): Spec[] {
  if (suite.specs) acc.push(...suite.specs);
  if (suite.suites) for (const child of suite.suites) collectSpecs(child, acc);
  return acc;
}

const specs: Spec[] = [];
for (const s of report.suites ?? []) collectSpecs(s, specs);

const failures: string[] = [];
for (const id of targetIds) {
  const tag = `@${id}`;
  const matching = specs.filter(
    sp => sp.tags?.includes(id) || sp.tags?.includes(tag) || sp.title.includes(tag)
  );
  if (matching.length === 0) {
    failures.push(`${id}: no Playwright spec tagged ${tag}`);
    continue;
  }
  const hasDesktopPass = matching.some(sp =>
    sp.tests?.some(t => t.projectName === 'chromium-desktop' && t.status === 'expected')
  );
  const hasMobilePass = matching.some(sp =>
    sp.tests?.some(t => t.projectName === 'chromium-mobile' && t.status === 'expected')
  );
  if (!hasDesktopPass) failures.push(`${id}: missing clean pass in chromium-desktop`);
  if (!hasMobilePass) failures.push(`${id}: missing clean pass in chromium-mobile`);
}

if (failures.length > 0) {
  console.error('parity-check failed:\n' + failures.map(f => `  - ${f}`).join('\n'));
  process.exit(1);
}

console.log(`parity-check OK: ${targetIds.join(', ')}`);
