/**
 * List the source files the hosted browser coordinator needs at runtime, derived from what
 * `server/browser/main.ts` and the operator commands actually import, so the deploy package cannot
 * drift from the code.
 *
 * Usage: bun run scripts/release-files.ts [repo root]
 * Prints one repository-relative path per line, sorted. Exits non-zero if the runtime imports a
 * package (the release ships without node_modules) or references a file that does not exist.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { builtinModules } from 'node:module';

export const RUNTIME_ENTRY = 'server/browser/main.ts';
/** The service, operator commands (invite codes, listing and retiring rooms, admin) and the backup script. */
export const RELEASE_ENTRIES = [
  RUNTIME_ENTRY,
  'server/browser/invites.ts',
  'server/browser/rooms.ts',
  'server/browser/admin-main.ts',
  'deploy/backup/backup-admission.ts',
];
const builtins = new Set(builtinModules);
const isBuiltin = (specifier: string) => specifier.startsWith('bun:') || specifier.startsWith('node:') || builtins.has(specifier);
// Files the runtime opens by URL relative to the module, e.g. `new URL('./agent-join.md', import.meta.url)`.
const assetPattern = /new URL\(\s*(['"])(\.{1,2}\/[^'"]+)\1\s*,\s*import\.meta\.url\s*\)/g;
const extensions = ['', '.ts', '.tsx', '.js', '.mjs', '/index.ts'];

export type UnitScriptTarget = { unit: string; execStart: string; target: string };

/**
 * Map a script path from a systemd unit's `ExecStart=` line to its repository/tarball-relative path.
 *   - `/opt/meshrooms/current/<path>` -> `<path>`
 *   - `/opt/meshrooms/backup/<path>`  -> `deploy/backup/<path>` (installed by deploy-browser-remote.sh)
 *   - relative `<path>` (under `WorkingDirectory=/opt/meshrooms/current`) -> `<path>`
 *   - any other absolute path is returned unchanged so verification fails loudly.
 */
function mapUnitScriptPath(raw: string): string {
  if (raw.startsWith('/opt/meshrooms/current/')) return raw.slice('/opt/meshrooms/current/'.length);
  if (raw.startsWith('/opt/meshrooms/backup/')) return `deploy/backup/${raw.slice('/opt/meshrooms/backup/'.length)}`;
  if (raw.startsWith('./')) return raw.slice(2);
  return raw;
}

/**
 * Parse every `deploy/systemd/*.service` unit under `root` and return the Bun script targets
 * invoked by their `ExecStart=` directives. Non-Bun binaries (e.g. turnserver) are ignored.
 */
export function unitScriptTargets(root: string): UnitScriptTarget[] {
  const systemdDir = join(root, 'deploy/systemd');
  if (!existsSync(systemdDir)) return [];
  const targets: UnitScriptTarget[] = [];
  for (const name of readdirSync(systemdDir).filter(f => f.endsWith('.service')).sort()) {
    const unit = `deploy/systemd/${name}`;
    const content = readFileSync(join(systemdDir, name), 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith('ExecStart=')) continue;
      const command = line.slice('ExecStart='.length).trim();
      const tokens = command.split(/\s+/).filter(Boolean);
      if (!tokens.length) continue;
      // Strip optional systemd ExecStart prefix characters (-, @, +, !, !!, :).
      const bin = tokens[0].replace(/^[-@+!:]+/, '');
      if (bin !== 'bun' && !bin.endsWith('/bun')) continue;
      let idx = 1;
      if (tokens[idx] === 'run') idx++;
      while (idx < tokens.length && tokens[idx].startsWith('-')) idx++;
      if (idx >= tokens.length) continue;
      targets.push({ unit, execStart: line, target: mapUnitScriptPath(tokens[idx]) });
    }
  }
  return targets;
}

/**
 * Verify that every Bun script referenced by `deploy/systemd/*.service` is present in `files`
 * (and exists on disk under `root`). Throws with all mismatches if any unit target is missing.
 */
export function verifyUnitScripts(root: string, files: Iterable<string>): UnitScriptTarget[] {
  const included = new Set(files);
  const targets = unitScriptTargets(root);
  const problems: string[] = [];
  for (const { unit, target } of targets) {
    if (!included.has(target)) {
      problems.push(`${unit} calls "${target}", which is not in the release file list`);
      continue;
    }
    const fullPath = resolve(root, target);
    if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
      problems.push(`${unit} calls "${target}", which does not exist at ${fullPath}`);
    }
  }
  if (problems.length) throw new Error(`Systemd unit ExecStart verification failed:\n${problems.join('\n')}`);
  return targets;
}

/**
 * Verify a staged release directory before tarring: every Bun script invoked by
 * `deploy/systemd/*.service` must exist in `stageDir` along with its full runtime import closure.
 */
export function verifyReleaseStage(stageDir: string): UnitScriptTarget[] {
  const targets = unitScriptTargets(stageDir);
  if (!targets.length) return [];
  const problems: string[] = [];
  const existingTargets: string[] = [];
  for (const { unit, target } of targets) {
    if (target.startsWith('/')) {
      problems.push(`${unit} calls unmapped absolute path "${target}"`);
      continue;
    }
    const fullPath = resolve(stageDir, target);
    if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
      problems.push(`${unit} calls "${target}", which is missing from the release package`);
      continue;
    }
    existingTargets.push(target);
  }
  if (problems.length) throw new Error(`Release package verification failed:\n${problems.join('\n')}`);
  releaseFiles(stageDir, existingTargets);
  return targets;
}

export function releaseFiles(root: string, entries: string | string[] = RELEASE_ENTRIES): string[] {
  const transpiler = new Bun.Transpiler({ loader: 'tsx' });
  const seen = new Set<string>();
  const problems: string[] = [];
  const toRelative = (file: string) => relative(root, file).split(sep).join('/');
  const pending = (Array.isArray(entries) ? entries : [entries]).map(entry => resolve(root, entry));
  for (const entry of pending) if (!existsSync(entry)) problems.push(`entry ${toRelative(entry)} does not exist`);
  while (pending.length) {
    const file = pending.pop()!;
    if (!existsSync(file)) continue;
    const name = toRelative(file);
    if (seen.has(name)) continue;
    if (name.startsWith('..')) { problems.push(`${name} is outside the repository`); continue; }
    seen.add(name);
    if (!/\.(ts|tsx|js|mjs)$/.test(file)) continue;
    const code = readFileSync(file, 'utf8');
    // scanImports drops type-only imports, which the runtime never loads.
    for (const { path: specifier } of transpiler.scanImports(code)) {
      if (isBuiltin(specifier)) continue;
      if (!specifier.startsWith('.')) { problems.push(`${name} imports package "${specifier}"; the release has no node_modules`); continue; }
      const base = resolve(dirname(file), specifier);
      const found = extensions.map(ext => base + ext).find(candidate => existsSync(candidate) && statSync(candidate).isFile());
      if (!found) problems.push(`${name} imports missing "${specifier}"`);
      else pending.push(found);
    }
    for (const match of code.matchAll(assetPattern)) {
      const asset = resolve(dirname(file), match[2]);
      if (!existsSync(asset)) problems.push(`${name} opens missing "${match[2]}"`);
      else pending.push(asset);
    }
  }
  if (problems.length) throw new Error(`Cannot derive the release file list:\n${problems.join('\n')}`);
  return [...seen].sort();
}

if (import.meta.main) {
  try {
    if (process.argv[2] === '--verify-stage') {
      const stageDir = process.argv[3];
      if (!stageDir) throw new Error('Usage: bun run scripts/release-files.ts --verify-stage <stage-dir>');
      verifyReleaseStage(resolve(stageDir));
    } else {
      const root = resolve(process.argv[2] || '.');
      const files = releaseFiles(root);
      verifyUnitScripts(root, files);
      console.log(files.join('\n'));
    }
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
