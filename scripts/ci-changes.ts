#!/usr/bin/env bun
/**
 * `bun scripts/ci-changes.ts`: which optional lanes of `.github/workflows/ci.yml` a pull request needs.
 *
 * Fail-safe by construction: a lane is skipped only when EVERY changed file is in that lane's list of paths it
 * provably never reads. Any other file, an unknown file, an empty or unreadable diff, and every event other than
 * `pull_request` (pushes to main, the nightly schedule, manual runs, tag checks) run the lane.
 *
 * Not path-filtered at all: `privacy`, `check` and `test-source`. The source tests read files as data (the workflow,
 * CONTRIBUTING.md, DESIGN.md, web/src/styles/tokens.css, desktop/ui, website/, skills/, and the privacy gate reads every
 * tracked file), so no change is provably outside them.
 *
 * The `windows` lane is the exception, by the owner's decision on #368: the hosted Windows source suite and installer
 * build run on every push to main and nightly, and on a pull request only when it touches desktop/, native/, the bridge
 * package, the workflow, or a Windows-specific path. A Windows-only break elsewhere shows up on main within one run.
 *
 * Writes `web=…`, `e2e=…`, `deploy=…`, `desktop=…`, `windows=…` lines to stdout and to $GITHUB_OUTPUT.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');

export const LANES = ['web', 'e2e', 'deploy', 'desktop', 'windows'] as const;
export type Lane = typeof LANES[number];
export type ChangeFlags = Record<Lane, boolean>;

/** Prose no build, test, coordinator, bridge or desktop app reads (the source tests and the privacy gate do, and always run). */
const PROSE_DIRS = ['docs/', 'internal/docs/'];
const PROSE_FILES = new Set(['README.md', 'CHANGELOG.md', 'CONTEXT.md', 'NOTES.md', 'PRODUCT.md', 'SECURITY.md', 'CONTRIBUTING.md']);
const isProse = (file: string) => PROSE_FILES.has(file) || PROSE_DIRS.some(dir => file.startsWith(dir));
const under = (file: string, ...dirs: string[]) => dirs.some(dir => file.startsWith(dir));

/**
 * For each path-filtered lane, the paths it provably never reads. Checked by searching what each job builds and runs:
 *   web      web:check, web:test and `bun run build` read web/, src/ (as @domain/*), server/local-ui.ts and scripts/build-ui.ts
 *   e2e      the e2e build, the agent bundle, the coordinator, daemon and agent CLI the specs start (server/, src/, web/,
 *            packages/, plugins/, skills/, website/ through the coordinator), never the Tauri app, the native pins or deploy/
 *   deploy   the release tarball: the coordinator's import closure, dist/, website/ and deploy/; never the desktop app
 *   desktop  the Tauri app, the web build, the agent and bridge bundles and the room service its smokes start: everything
 *            but prose and the server deploy files
 */
const NEVER_READ: Record<Exclude<Lane, 'windows'>, (file: string) => boolean> = {
  web: file => isProse(file) || under(file, 'desktop/', 'native/', 'deploy/', 'website/', 'site/'),
  e2e: file => isProse(file) || under(file, 'desktop/', 'native/', 'deploy/'),
  deploy: file => isProse(file) || under(file, 'desktop/', 'native/'),
  desktop: file => isProse(file) || under(file, 'deploy/'),
};

/** Pull request paths that run the hosted Windows jobs (#368): the desktop app, the native pins, the bundled bridge and Windows code. */
const WINDOWS_PATHS = /^(desktop\/|native\/|packages\/meshrooms\/|\.github\/workflows\/|scripts\/ci-changes\.ts$)|(^|[/._-])(windows|win32|installer)([/._-]|$)|\.(ps1|cmd|bat)$|^server\/(path|process-identity|session-process|startup|instance|control-socket)(\.test)?\.ts$|^(package\.json|bun\.lock|\.bun-version)$/i;

export function classifyChanges(eventName: string, changed: readonly string[]): ChangeFlags {
  const files = changed.map(file => file.trim().replaceAll('\\', '/')).filter(Boolean);
  // Anything but a pull request with a readable, non-empty diff runs every lane.
  if (eventName !== 'pull_request' || !files.length) return { web: true, e2e: true, deploy: true, desktop: true, windows: true };
  return {
    web: files.some(file => !NEVER_READ.web(file)),
    e2e: files.some(file => !NEVER_READ.e2e(file)),
    deploy: files.some(file => !NEVER_READ.deploy(file)),
    desktop: files.some(file => !NEVER_READ.desktop(file)),
    windows: files.some(file => !isProse(file) && WINDOWS_PATHS.test(file)),
  };
}

function git(root: string, ...args: string[]): string {
  const run = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (run.status !== 0) throw new Error(run.stderr.trim() || String(run.error || 'Git failed'));
  return run.stdout;
}

/** Both sides of moves matter. A missing base or unreadable diff selects the full suite. */
export function pullRequestFiles(baseRef: string, root = ROOT): string[] {
  try {
    const merged = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD^2'], { cwd: root }).status === 0;
    if (!merged) git(root, 'fetch', '--no-tags', 'origin', baseRef);
    const refs = merged ? ['HEAD^1', 'HEAD'] : [`origin/${baseRef}...HEAD`];
    return git(root, 'diff', '--no-renames', '--name-only', '-z', ...refs).split('\0').filter(Boolean);
  } catch (error) {
    console.warn('Could not list the pull request files. Running all lanes.', String(error));
    return [];
  }
}

if (import.meta.main) {
  const eventName = process.env.GITHUB_EVENT_NAME ?? 'push';
  const changed = eventName === 'pull_request' ? pullRequestFiles(process.env.GITHUB_BASE_REF || 'main') : [];
  if (eventName === 'pull_request') console.error(`Changed files (${changed.length}):\n${changed.map(file => `  ${file}`).join('\n') || '  (none: every lane runs)'}`);
  const flags = classifyChanges(eventName, changed);
  const lines = LANES.map(lane => `${lane}=${flags[lane]}`).join('\n') + '\n';
  process.stdout.write(lines);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines);
}
