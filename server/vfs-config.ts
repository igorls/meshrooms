/**
 * Durable Room VFS & Multiplayer Canvas Configuration Helpers (`server/vfs-config.ts`).
 *
 * Kept dependency-light so both `server/vfs-runtime.ts` and `server/browser-agent.ts` can read
 * `vfs-config.json` and parse `MESHROOMS_VFS` / `MESHROOMS_CANVAS` without circular imports.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Single default toggle for Room VFS across CLI, runners, MCP, prompts, and confinement (enabled by default; disable via MESHROOMS_VFS=0 or --no-vfs). */
export const DEFAULT_VFS_ENABLED = true;

/** Single default toggle for Multiplayer Canvas on the bridge (enabled by default when Room VFS is enabled; operator off switch via MESHROOMS_CANVAS=0|false|off|no or `--no-canvas`). */
export const DEFAULT_CANVAS_ENABLED = true;

/** Durable per-room / per-agent-home VFS & Canvas config file (`{ vfsEnabled?: boolean, canvasEnabled?: boolean }`). */
export const VFS_CONFIG_FILE = 'vfs-config.json';

export type PersistedVfsConfig = {
  vfsEnabled?: boolean;
  canvasEnabled?: boolean;
};

const unrecognisedCanvasLogged = new Set<string>();

/** Parses explicit `MESHROOMS_VFS` env values (`1` -> true, `0/false/off/no` -> false, else undefined). */
export function parseVfsEnv(env: Record<string, string | undefined> = process.env): boolean | undefined {
  if (env.MESHROOMS_VFS === '1') return true;
  const raw = env.MESHROOMS_VFS?.trim().toLowerCase();
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return false;
  return undefined;
}

/**
 * Parses `MESHROOMS_CANVAS` env values (`1/true/on/yes` -> true, `0/false/off/no` -> false).
 * Empty/unset values return `undefined` (falling back to durable config / default ON).
 * Any non-empty unrecognised value fails closed (`false`) and logs once (PR #321 S3).
 */
export function parseCanvasEnv(
  env: Record<string, string | undefined> = process.env,
  log: (message: string) => void = (message) => console.error(message),
): boolean | undefined {
  const raw0 = env.MESHROOMS_CANVAS;
  if (raw0 === undefined) return undefined;
  const raw = raw0.trim().toLowerCase();
  if (!raw) return undefined;
  if (raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes') return true;
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return false;
  if (!unrecognisedCanvasLogged.has(raw)) {
    unrecognisedCanvasLogged.add(raw);
    log(`MESHROOMS_CANVAS=${JSON.stringify(raw0)} is unrecognised; failing closed (Canvas disabled). Use 1/true/on/yes or 0/false/off/no.`);
  }
  return false;
}

/** Reads persisted `{ vfsEnabled?: boolean, canvasEnabled?: boolean }` from a room folder or agent home folder (`vfs-config.json`). */
export function readVfsConfig(dir: string | undefined): PersistedVfsConfig | undefined {
  if (!dir) return undefined;
  try {
    const raw = JSON.parse(readFileSync(join(dir, VFS_CONFIG_FILE), 'utf8')) as {
      vfsEnabled?: unknown;
      canvasEnabled?: unknown;
    } | null;
    if (!raw || typeof raw !== 'object') return undefined;
    const hasVfs = typeof raw.vfsEnabled === 'boolean';
    const hasCanvas = typeof raw.canvasEnabled === 'boolean';
    if (!hasVfs && !hasCanvas) return undefined;
    return {
      ...(hasVfs ? { vfsEnabled: raw.vfsEnabled as boolean } : {}),
      ...(hasCanvas ? { canvasEnabled: raw.canvasEnabled as boolean } : {}),
    };
  } catch {
    return undefined;
  }
}
