#!/usr/bin/env bun
import { spawnSync } from 'node:child_process';

const res = spawnSync('node', ['-v'], { encoding: 'utf8' });
if (res.error || res.status !== 0) {
  console.error('Node.js is required to build the Angular workspace (`ng` CLI runs on Node ^22.22.3 || ^24.15.0 || >=26.0.0).');
  process.exit(1);
}

const raw = (res.stdout || '').trim();
const match = /^v(\d+)\.(\d+)\.(\d+)/.exec(raw);
if (!match) {
  console.error(`Unable to parse Node.js version from "${raw}".`);
  process.exit(1);
}

const [, majStr, minStr, patStr] = match;
const major = Number(majStr);
const minor = Number(minStr);
const patch = Number(patStr);

const ok =
  major >= 26 ||
  (major === 24 && (minor > 15 || (minor === 15 && patch >= 0))) ||
  (major === 22 && (minor > 22 || (minor === 22 && patch >= 3)));

if (!ok) {
  console.error(`Node.js ${raw} is too old. Angular CLI 22.3 requires ^22.22.3 || ^24.15.0 || >=26.0.0.`);
  process.exit(1);
}

console.log(`Node.js ${raw} OK`);
