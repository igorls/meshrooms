#!/usr/bin/env bun
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const rawArgs = process.argv.slice(2).filter(arg => arg !== '--');
let hasProject = false;
const forwarded: string[] = [];

for (const arg of rawArgs) {
  if (arg === '--update') {
    forwarded.push('--update-snapshots');
    continue;
  }
  if (arg === '--project' || arg.startsWith('--project=')) {
    hasProject = true;
  }
  forwarded.push(arg);
}

if (!hasProject) {
  forwarded.unshift('--project=visual', '--project=visual-pseudo');
}

const dockerRun = resolve(import.meta.dirname, '..', 'docker-run.ts');
const res = spawnSync('bun', [dockerRun, ...forwarded], {
  cwd: resolve(import.meta.dirname, '../..'),
  stdio: 'inherit',
});

process.exit(res.status ?? 1);
