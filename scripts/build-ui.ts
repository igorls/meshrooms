/**
 * Build the Meshrooms browser UI into a flat served contract (`<out>/index.html` + `<out>/assets/*`)
 * and assemble third-party UI notices into `dist-licenses/ui.txt`.
 *
 * Switches:
 *   MESHROOMS_UI=react|angular   UI implementation to build (default: react)
 *   MESHROOMS_LOCALES            Comma-separated offered locales for Angular (default: en,pt-BR)
 *
 * Usage: bun run scripts/build-ui.ts [outDir] [--out DIR] [--licenses FILE]
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { uiManifestOf, type UiManifest } from '../server/local-ui';

export type UiTarget = 'react' | 'angular';

export interface BuildUiOptions {
  ui?: UiTarget;
  locales?: string[];
  outDir?: string;
  licensesFile?: string;
  root?: string;
}

const REACT_LICENSE_FILES = [
  { name: 'react', file: 'react.txt' },
  { name: 'react-dom', file: 'react-dom.txt' },
  { name: 'scheduler', file: 'scheduler.txt' },
  { name: '@fontsource-variable/manrope', file: 'manrope.txt' },
] as const;

export function parseLocales(raw = process.env.MESHROOMS_LOCALES): string[] {
  const value = raw?.trim() || 'en,pt-BR';
  const locales = value.split(',').map(s => s.trim()).filter(Boolean);
  if (!locales.length) throw new Error('MESHROOMS_LOCALES must list at least one locale.');
  return [...new Set(locales)];
}

export function resolveUiTarget(raw = process.env.MESHROOMS_UI): UiTarget {
  const value = raw?.trim() || 'react';
  if (value === 'react' || value === 'angular') return value;
  throw new Error(`MESHROOMS_UI must be "react" or "angular" (got "${value}").`);
}

function writeReactLicenses(root: string, licensesFile: string) {
  const sections: string[] = [];
  for (const { name, file } of REACT_LICENSE_FILES) {
    const path = join(root, 'LICENSES', file);
    if (!existsSync(path)) continue;
    sections.push(`${'-'.repeat(78)}\n${name} (LICENSES/${file})\n\n${readFileSync(path, 'utf8').trim()}`);
  }
  mkdirSync(dirname(licensesFile), { recursive: true });
  writeFileSync(licensesFile, `${sections.join('\n\n')}\n`);
}

function runCommand(command: string, args: string[], cwd: string, env: Record<string, string | undefined>) {
  const result = spawnSync(command, args, { cwd, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} exited with status ${result.status ?? 'unknown'}.`);
}

function ensureNode(webDir: string) {
  const checkScript = join(webDir, 'tools', 'check-node.ts');
  if (existsSync(checkScript)) {
    runCommand(process.execPath, ['run', checkScript], webDir, process.env);
    return;
  }
  const probe = spawnSync('node', ['-p', 'process.versions.node'], { encoding: 'utf8' });
  if (probe.status !== 0) throw new Error('Node.js is required to build the Angular UI (MESHROOMS_UI=angular).');
  const major = Number((probe.stdout || '').trim().split('.')[0]);
  if (!Number.isInteger(major) || major < 22) {
    throw new Error(`Node.js >= 22 is required for Angular CLI (found ${probe.stdout.trim() || 'unknown'}).`);
  }
}

export async function buildUi(options: BuildUiOptions = {}): Promise<UiManifest> {
  const root = resolve(options.root ?? join(import.meta.dir, '..'));
  const ui = options.ui ?? resolveUiTarget();
  const locales = options.locales ?? parseLocales();
  const outDir = resolve(options.outDir ?? join(root, 'dist'));
  const licensesFile = resolve(options.licensesFile ?? join(root, 'dist-licenses', 'ui.txt'));

  rmSync(outDir, { recursive: true, force: true });

  if (ui === 'react') {
    const { build } = await import('vite');
    await build({ root, logLevel: 'warn', build: { outDir, emptyOutDir: true, sourcemap: false } });
    writeReactLicenses(root, licensesFile);
    return uiManifestOf(outDir);
  }

  const webDir = join(root, 'web');
  if (!existsSync(join(webDir, 'package.json'))) {
    throw new Error('Cannot build Angular UI: web/package.json does not exist.');
  }
  ensureNode(webDir);

  const ngArgs = ['run', '--cwd', webDir, 'ng', 'build', '--configuration', 'production', '--define', `MR_LOCALES=${JSON.stringify(locales)}`];
  const dataPlane = process.env.MESHROOMS_DATA_PLANE?.trim();
  if (dataPlane) {
    if (dataPlane !== 'inline' && dataPlane !== 'worker') {
      throw new Error(`MESHROOMS_DATA_PLANE must be "inline" or "worker" (got "${dataPlane}").`);
    }
    ngArgs.push('--define', `MR_DATA_PLANE=${JSON.stringify(dataPlane)}`);
  }
  runCommand(process.execPath, ngArgs, root, process.env);

  const shapeScript = join(webDir, 'tools', 'shape-output.ts');
  if (!existsSync(shapeScript)) {
    throw new Error('Cannot shape Angular UI output: web/tools/shape-output.ts does not exist.');
  }
  runCommand(process.execPath, ['run', shapeScript, outDir, '--licenses', licensesFile], webDir, process.env);
  return uiManifestOf(outDir);
}

function parseArgs(argv: string[]) {
  let outDir: string | undefined;
  let licensesFile: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out') {
      const next = argv[++i];
      if (!next) throw new Error('--out needs a directory.');
      outDir = next;
    } else if (arg === '--licenses') {
      const next = argv[++i];
      if (!next) throw new Error('--licenses needs a file path.');
      licensesFile = next;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (!outDir) {
      outDir = arg;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }
  return { outDir, licensesFile };
}

if (import.meta.main) {
  try {
    const { outDir, licensesFile } = parseArgs(process.argv.slice(2));
    const ui = resolveUiTarget();
    const manifest = await buildUi({ outDir, licensesFile, ui });
    console.log(JSON.stringify({ ui, outDir: resolve(outDir ?? 'dist'), files: Object.keys(manifest).length }));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
