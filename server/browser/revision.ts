import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CURRENT_AGENT_VERSION } from './agent-version';

/** The room service's paired release version (matches `packages/meshrooms/package.json` and `CURRENT_AGENT_VERSION`). */
export const SERVER_VERSION = CURRENT_AGENT_VERSION;

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** Reads `MESHROOMS_REVISION` from a `release.env` file's text, if present and non-empty. */
export function parseReleaseEnvRevision(content: string): string | undefined {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^MESHROOMS_REVISION=(.*)$/.exec(line);
    if (!match) continue;
    let value = match[1].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1).trim();
    }
    if (value) return value;
  }
  return undefined;
}

function runGit(args: string[], cwd: string): string | undefined {
  try {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] });
    if (result.status !== 0) return undefined;
    const out = result.stdout?.trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

export type ResolveRevisionOptions = {
  root?: string;
  git?: (args: string[], cwd: string) => string | undefined;
};

let cachedDefaultRevision: string | undefined;

function detectFromDisk(root: string, git: (args: string[], cwd: string) => string | undefined): string {
  const releaseEnvPath = resolve(root, 'release.env');
  if (existsSync(releaseEnvPath)) {
    try {
      const fromFile = parseReleaseEnvRevision(readFileSync(releaseEnvPath, 'utf8'));
      if (fromFile) return fromFile;
    } catch { /* fall through */ }
  }
  const exactTag = git(['describe', '--tags', '--exact-match', 'HEAD'], root);
  if (exactTag) return exactTag;
  const shortSha = git(['rev-parse', '--short=12', 'HEAD'], root);
  if (shortSha) return `v${SERVER_VERSION}+${shortSha}`;
  return `v${SERVER_VERSION}`;
}

/**
 * Resolves the server revision reported by `/api/lobby/health` and HTTP 426 responses:
 * 1. Explicit `MESHROOMS_REVISION` environment variable (set by deploy scripts or container env).
 * 2. `release.env` at the application root (baked into release tarballs and container images).
 * 3. Exact git tag on `HEAD`, or `v<SERVER_VERSION>+<short-sha>` when running from a git checkout.
 * 4. `v<SERVER_VERSION>` fallback (never `"development"`).
 */
export function resolveRevision(
  env: Record<string, string | undefined> = process.env,
  options?: ResolveRevisionOptions,
): string {
  const explicit = env.MESHROOMS_REVISION?.trim();
  if (explicit) return explicit;
  if (!options) {
    cachedDefaultRevision ??= detectFromDisk(DEFAULT_ROOT, runGit);
    return cachedDefaultRevision;
  }
  return detectFromDisk(options.root ?? DEFAULT_ROOT, options.git ?? runGit);
}
