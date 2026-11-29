#!/usr/bin/env bun
import { spawn } from 'node:child_process';
import { existsSync, watch } from 'node:fs';
import { join, resolve } from 'node:path';
import { shapeOutput } from './shape-output';

const webRoot = resolve(import.meta.dir, '..');
const buildDir = join(webRoot, 'dist');
const outDir = resolve(process.argv[2] ?? join(webRoot, 'dist-served'));
const publicDir = join(webRoot, 'public');
const licensesOut = join(webRoot, 'dist-licenses', 'ui.txt');

let timer: ReturnType<typeof setTimeout> | undefined;
let running = false;

function triggerShape() {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    if (running || !existsSync(join(buildDir, 'browser', 'index.html'))) return;
    running = true;
    try {
      const { manifest } = shapeOutput({ buildDir, outDir, publicDir, licensesOut });
      console.log(`[watch] shaped ${Object.keys(manifest).length} files -> ${outDir}`);
    } catch (err) {
      console.error('[watch] shape-output failed:', err instanceof Error ? err.message : String(err));
    } finally {
      running = false;
    }
  }, 150);
}

const ng = spawn('bun', ['run', 'ng', 'build', '--watch', '--configuration', 'watch'], {
  cwd: webRoot,
  stdio: ['inherit', 'pipe', 'inherit'],
});

ng.stdout.on('data', (chunk: Buffer) => {
  const text = chunk.toString('utf8');
  process.stdout.write(text);
  if (text.includes('Application bundle generation complete')) {
    triggerShape();
  }
});

if (existsSync(buildDir)) {
  watch(buildDir, { recursive: true }, () => triggerShape());
}

process.on('SIGINT', () => {
  ng.kill('SIGINT');
  process.exit(0);
});

ng.on('exit', code => process.exit(code ?? 0));
