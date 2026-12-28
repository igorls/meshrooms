/**
 * Live local Hermes binary E2E test (split from server/hermes-binding.test.ts so the 41 fast unit tests
 * run in milliseconds and the live binary test schedules in its own parallel worker).
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  ensureHermesMcpBinding, hermesBindingSnippet, hermesConfigPath, inspectHermesBinding, readMcpServerArgs, roomToolsetName, runHermesMcpCli,
  type HermesProgram,
} from './hermes-binding';
import { HERMES_EXPECTED_TOOLS, hermesToolsProblem, resolveProgram } from './agent-watch';

const ROOM_A = '11111111-2222-4333-8444-555555555555';
const ROOM_B = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

/** Resolve a live local Hermes binary that can execute against an isolated temp HERMES_HOME without mutating user state. */
function findLiveHermes(): { program: HermesProgram; realConfigPath?: string } | null {
  let found: HermesProgram;
  if (process.platform !== 'win32') {
    const resolved = Bun.which('hermes');
    if (!resolved) return null;
    found = { file: resolved, prefix: [] };
  } else {
    try { found = resolveProgram('hermes'); } catch { return null; }
  }
  // On Windows/PM installs, resolve the venv's own hermes executable when present so an isolated temp
  // HERMES_HOME does not trigger a full dependency rebuild or touch the user's real Hermes home.
  const rootDir = dirname(dirname(found.file));
  const realCfg = join(rootDir, 'config.yaml');
  const installs = join(rootDir, 'installs');
  if (existsSync(installs)) {
    try {
      for (const key of readdirSync(installs)) {
        const factsFile = join(installs, key, 'facts.json');
        if (!existsSync(factsFile)) continue;
        const facts = JSON.parse(readFileSync(factsFile, 'utf8')) as { packages?: { venv?: { environment?: string } } };
        const venvDir = facts?.packages?.venv?.environment;
        if (typeof venvDir === 'string') {
          const candidate = join(venvDir, process.platform === 'win32' ? 'Scripts' : 'bin', process.platform === 'win32' ? 'hermes.exe' : 'hermes');
          if (existsSync(candidate)) {
            return { program: { file: candidate, prefix: [] }, ...(existsSync(realCfg) ? { realConfigPath: realCfg } : {}) };
          }
        }
      }
    } catch { /* Fall through to resolved program. */ }
  }
  return { program: found, ...(existsSync(realCfg) ? { realConfigPath: realCfg } : {}) };
}

describe('Slice 1 live Hermes binary verification', () => {
  const liveHermes = findLiveHermes();
  test.skipIf(!liveHermes)('LIVE Hermes binary: auto-provisions, reuses, refuses conflict, and rolls back cleanly in an isolated temp HERMES_HOME', () => {
    const { program, realConfigPath } = liveHermes!;
    const realMtimeBefore = realConfigPath && existsSync(realConfigPath) ? statSync(realConfigPath).mtimeMs : null;
    const root = mkdtempSync(join(tmpdir(), 'meshrooms-hermes-live-'));
    try {
      const hermesHome = join(root, 'hermes-home');
      const agentHome = join(root, 'agent-home');
      const wakeDir = join(agentHome, 'browser-agents', ROOM_A, 'wake');
      mkdirSync(hermesHome, { recursive: true });
      mkdirSync(wakeDir, { recursive: true });

      const serverName = roomToolsetName(ROOM_A);
      const launcher = resolve(import.meta.dir, 'agent-cli.ts');
      const env = { ...process.env, HERMES_HOME: hermesHome, HERMES_DISABLE_LAZY_INSTALLS: '1', NO_COLOR: '1' };
      const cfgPath = hermesConfigPath(env);
      writeFileSync(cfgPath, 'mcp_servers:\n  unrelated-room:\n    command: echo\n    args: [keep-me]\n    enabled: true\n');

      // 1. Absent -> auto-provisions via real `hermes mcp add`, re-verifies config.yaml, runs real `hermes mcp test`.
      const provisioned = ensureHermesMcpBinding({
        roomId: ROOM_A, agentHome, wakeDir, launcher, bunCommand: process.execPath,
        env, expectedTools: HERMES_EXPECTED_TOOLS, checkTools: hermesToolsProblem, timeoutMs: 45_000,
        run: (args, opts) => runHermesMcpCli(program, args, opts),
      });
      expect(provisioned.status).toBe('provisioned');
      expect(provisioned.provisioned).toBe(true);
      expect(provisioned.configPath).toBe(cfgPath);
      const afterAdd = readFileSync(cfgPath, 'utf8');
      expect(inspectHermesBinding(afterAdd, serverName, ROOM_A, agentHome, wakeDir).kind).toBe('matched');
      expect(readMcpServerArgs(afterAdd, 'unrelated-room').args).toEqual(['keep-me']);

      // 2. Already matching -> reuses directly without mutating config.yaml.
      const beforeReuse = readFileSync(cfgPath, 'utf8');
      const reused = ensureHermesMcpBinding({
        roomId: ROOM_A, agentHome, wakeDir, launcher, bunCommand: process.execPath,
        env, expectedTools: HERMES_EXPECTED_TOOLS, checkTools: hermesToolsProblem, timeoutMs: 45_000,
        run: (args, opts) => runHermesMcpCli(program, args, opts),
      });
      expect(reused.status).toBe('existing');
      expect(reused.provisioned).toBe(false);
      expect(readFileSync(cfgPath, 'utf8')).toBe(beforeReuse);

      // 3. Rollback removes only the room-scoped entry via real `hermes mcp remove`, preserving unrelated entries.
      expect(provisioned.rollback()).toEqual({ attempted: true, removed: true });
      const afterRollback = readFileSync(cfgPath, 'utf8');
      expect(inspectHermesBinding(afterRollback, serverName, ROOM_A, agentHome, wakeDir).kind).toBe('absent');
      expect(readMcpServerArgs(afterRollback, 'unrelated-room').args).toEqual(['keep-me']);

      // 4. Preflight failure after live `hermes mcp add` automatically rolls back so config is never left dirty.
      expect(() => ensureHermesMcpBinding({
        roomId: ROOM_A, agentHome, wakeDir, launcher, bunCommand: process.execPath,
        env, expectedTools: ['listen', 'send', 'tasks', 'nonexistent_required_tool'], checkTools: hermesToolsProblem, timeoutMs: 45_000,
        run: (args, opts) => runHermesMcpCli(program, args, opts),
      })).toThrow(/Rolled back/);
      const afterFailedPreflight = readFileSync(cfgPath, 'utf8');
      expect(inspectHermesBinding(afterFailedPreflight, serverName, ROOM_A, agentHome, wakeDir).kind).toBe('absent');
      expect(readMcpServerArgs(afterFailedPreflight, 'unrelated-room').args).toEqual(['keep-me']);

      // 5. Conflicting entry is refused without overwriting.
      const conflictText = 'mcp_servers:\n  unrelated-room:\n    command: echo\n    args: [keep-me]\n    enabled: true\n'
        + hermesBindingSnippet(serverName, ROOM_B, agentHome, launcher, wakeDir).replace(/^mcp_servers:\n/, '') + '\n';
      writeFileSync(cfgPath, conflictText);
      expect(() => ensureHermesMcpBinding({
        roomId: ROOM_A, agentHome, wakeDir, launcher, bunCommand: process.execPath,
        env, expectedTools: HERMES_EXPECTED_TOOLS, checkTools: hermesToolsProblem, timeoutMs: 45_000,
        run: (args, opts) => runHermesMcpCli(program, args, opts),
      })).toThrow(/refused to overwrite/);
      expect(readFileSync(cfgPath, 'utf8')).toBe(conflictText);

      // Confirm user's real Hermes config was never touched.
      const realMtimeAfter = realConfigPath && existsSync(realConfigPath) ? statSync(realConfigPath).mtimeMs : null;
      expect(realMtimeAfter).toBe(realMtimeBefore);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});
