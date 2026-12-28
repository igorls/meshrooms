import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, posix, win32 } from 'node:path';

/**
 * The per-room Hermes binding: which MCP server a room's wake is confined to, the check that the
 * operator's own config actually points at that room, and explicit bind-time provisioning through
 * Hermes's supported CLI (`hermes mcp add` / `hermes mcp test` / `hermes mcp remove`).
 *
 * WHY THIS EXISTS. A Hermes wake is confined by naming a toolset (`--toolsets <server>`), and the tools
 * it can then call are whatever that server exposes. If the server it names belongs to ANOTHER room — or
 * to a different agent's folder — the wake looks correct and acts in the wrong place: it can post into a
 * room the operator is not watching, and it consumes that room's cursor. Two watchers on one machine make
 * this reachable, not theoretical.
 *
 * So the server name is per room, and before every wake the watcher reads the operator's config and
 * refuses if the entry is missing or its `--room`/`--agent-home` disagree with the room being watched.
 *
 * The background watcher never WRITES the operator's config. Only explicit bind/bootstrap setup may
 * provision an ABSENT room-scoped entry via `hermes mcp add`, re-verify `config.yaml` and `hermes mcp test`,
 * never overwrite an existing conflicting entry, and roll back via `hermes mcp remove` on any failure.
 *
 * PARSING IS DELIBERATELY NARROW. The config is parsed with Bun's built-in YAML parser (no dependency), and
 * only the top-level `mcp_servers.<name>.args` is read. Anything it can't parse, a missing entry, args that
 * aren't a list of strings, or a repeated --room/--agent-home/--wake-dir all fail CLOSED and refuse the wake.
 * That is the safe direction: a false refusal is possible, a false ALLOW is not.
 */

/** The toolset/server name a room's wake is confined to: `meshrooms-<first 8 hex of the room id>`. */
export function roomToolsetName(roomId: string): string {
  const hex = roomId.replace(/-/g, '').slice(0, 8).toLowerCase();
  return `meshrooms-${hex}`;
}

/**
 * The `args` of `mcp_servers.<serverName>`, read from the config's TEXT.
 *
 * Uses Bun's built-in YAML parser (`Bun.YAML.parse`, measured present on bun 1.4.2), so there is no
 * dependency to add and no hand-rolled YAML to get subtly wrong. An earlier version of this function
 * parsed the block by indentation; that handled the shapes I thought of and quietly failed closed on
 * the rest, whereas a real parser handles the whole language.
 *
 * STILL FAIL-CLOSED. Every one of these refuses the wake:
 *   - the text does not parse;
 *   - there is no top-level `mcp_servers` mapping, or no entry for this server under it;
 *   - the entry has no `args`, or `args` is not an array of strings.
 * A refusal is recoverable — the operator gets the exact block to paste. A false ALLOW is not: it
 * would spend a wake against the wrong room.
 */
export function readMcpServerArgs(configText: string, serverName: string): { args?: string[]; problem?: string } {
  let doc: unknown;
  try {
    doc = Bun.YAML.parse(configText);
  } catch (err) {
    return { problem: `the config could not be parsed as YAML (${err instanceof Error ? err.message : String(err)})` };
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { problem: 'the config did not parse to a mapping' };
  // I6: a duplicate entry is refused, because the parser last-wins silently and Hermes' own
  // parser does the same — so neither can tell us which one was meant.
  if (duplicateMcpServerKey(configText, serverName)) return { problem: `the config declares \`mcp_servers.${serverName}\` more than once` };
  // Top-level `mcp_servers` ONLY. A nested `mcp_servers` elsewhere is not the one Hermes reads.
  const servers = (doc as Record<string, unknown>).mcp_servers;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return { problem: 'the config has no top-level `mcp_servers:` section' };
  const entry = (servers as Record<string, unknown>)[serverName];
  if (entry === undefined) return { problem: `the config has no \`mcp_servers.${serverName}\` entry` };
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { problem: `\`mcp_servers.${serverName}\` is not a mapping` };
  const args = (entry as Record<string, unknown>).args;
  if (args === undefined) return { args: [], problem: undefined };   // no args key: the check below refuses an empty list
  if (!Array.isArray(args) || args.some(a => typeof a !== 'string')) {
    return { problem: `\`mcp_servers.${serverName}.args\` is not a list of strings` };
  }
  return { args: args as string[] };
}

/**
 * Split an argv-style list into flags and their values, LAST-WINS, which is what the server does.
 *
 * I1: this must match `agent-cli.ts`'s `args()`, which overwrites `values[flag]`, so `--room A ...
 * --room B` means B to the server. The binding check used a first-wins `indexOf`, so an entry could
 * pass the check for room A while the server pinned room B. `hermesBindingProblem` now REFUSES a
 * repeated flag outright, so the two can never disagree about which value wins, and this parser
 * reports the repeats so it can.
 */
export function parseArgs(args: readonly string[]): { values: Map<string, string>; repeated: string[] } {
  const values = new Map<string, string>();
  const repeated: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (!token.startsWith('--')) continue;
    const next = args[i + 1];
    // A flag consumes the next token unless it is itself a flag (or there is none).
    const value = next === undefined || next.startsWith('--') ? 'true' : next;
    if (next !== undefined && !next.startsWith('--')) i++;
    if (values.has(token)) repeated.push(token);
    values.set(token, value);   // last-wins, like the server
  }
  return { values, repeated };
}

type BindingPathKind = 'drive' | 'unc' | 'rooted' | 'absolute' | 'relative';

function bindingPathKind(value: string, platform: NodeJS.Platform): BindingPathKind {
  if (platform === 'win32') {
    if (/^[A-Za-z]:[\\/]/.test(value)) return 'drive';
    if (/^[\\/]{2}[^\\/]/.test(value)) return 'unc';
    if (/^[\\/]/.test(value)) return 'rooted';
    return 'relative';
  }
  return value.startsWith('/') ? 'absolute' : 'relative';
}

function normalizeBindingPath(value: string, platform: NodeJS.Platform): string {
  if (!value) return '';
  return platform === 'win32' ? win32.resolve(value).toLowerCase() : posix.resolve(value);
}

/**
 * Compare two binding directory paths without false refusals on Windows separator, trailing-slash,
 * or drive/path casing differences, while failing closed when path kinds (e.g. relative vs drive)
 * or resolved targets differ.
 */
function sameBindingPath(a: string, b: string, platform: NodeJS.Platform): boolean {
  if (!a || !b) return false;
  if (bindingPathKind(a, platform) !== bindingPathKind(b, platform)) return false;
  return normalizeBindingPath(a, platform) === normalizeBindingPath(b, platform);
}

/** Whether `target` equals or lies inside `outer` under the platform's normalized path semantics. */
function sameOrInsideBindingPath(target: string, outer: string, platform: NodeJS.Platform): boolean {
  if (!target || !outer) return false;
  if (bindingPathKind(target, platform) !== bindingPathKind(outer, platform)) return false;
  const a = normalizeBindingPath(target, platform);
  const b = normalizeBindingPath(outer, platform);
  const separator = platform === 'win32' ? '\\' : '/';
  const prefix = b.endsWith(separator) ? b : b + separator;
  return a === b || a.startsWith(prefix);
}

/**
 * Why this server entry cannot serve a wake for `roomId`, or undefined when it is correct.
 *
 * A MISSING entry, a wrong `--room`, a missing or wrong `--agent-home`, a repeated flag, or an entry
 * that is present but has no args are all refusals. The `--agent-home` half matters because Hermes
 * filters the environment it passes to a stdio server, so the home must travel in the args; without it
 * the server reads the shared agents folder and refuses every file the wake was told to attach.
 */
export function hermesBindingProblem(
  args: readonly string[] | undefined,
  roomId: string,
  agentHome: string,
  wakeDir?: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (!args) return 'its entry could not be read';
  if (!args.length) return 'its entry has no args';
  // I1: a repeated flag is refused rather than interpreted. The check and the server could otherwise
  // read different values out of the same list, which is a binding check that agrees with itself and
  // not with reality.
  const { values, repeated } = parseArgs(args);
  if (repeated.length) return `its args pass ${[...new Set(repeated)].join(', ')} more than once, so which value wins would depend on the reader`;
  const room = values.get('--room');
  if (room === undefined) return 'its args do not pass --room';
  if (room !== roomId) return `its args pass --room ${room}, but this watcher serves room ${roomId}`;
  const home = values.get('--agent-home');
  if (home === undefined) return 'its args do not pass --agent-home, so the server would read the shared agents folder instead of this agent\'s';
  if (!sameBindingPath(home, agentHome, platform)) return `its args pass --agent-home ${home}, but this agent\'s home is ${agentHome}`;
  // Never allow --wake-dir to point at the room's restricted VFS storage folder (raw WormDB/BunFile + sealed keys).
  const dir = values.get('--wake-dir');
  if (dir !== undefined) {
    const vfsDir = platform === 'win32'
      ? win32.join(agentHome, 'browser-agents', roomId, 'vfs')
      : posix.join(agentHome, 'browser-agents', roomId, 'vfs');
    if (sameOrInsideBindingPath(dir, vfsDir, platform)) {
      return `its args pass --wake-dir ${dir}, which points into the room's restricted vfs storage folder`;
    }
  }
  // The wake folder is part of the binding too: a server pointed at another wake folder refuses every
  // file this wake's harness was told to write there.
  if (wakeDir !== undefined) {
    if (dir !== undefined && !sameBindingPath(dir, wakeDir, platform)) return `its args pass --wake-dir ${dir}, but this watcher's wake folder is ${wakeDir}`;
  }
  return undefined;
}

/**
 * Hermes' config file, honouring `HERMES_HOME` the way Hermes itself does.
 *
 * I2: the check hardcoded `~/.hermes`, but the wake env deliberately KEEPS `HERMES_HOME` (it is where
 * the operator's config lives), so an operator who moves their Hermes home would have had the binding
 * check read a file the harness never sees — refusing every wake, or approving against a stale entry.
 * On Windows, Hermes defaults to `%LOCALAPPDATA%\hermes` when `HERMES_HOME` is unset and `LOCALAPPDATA`
 * is present; otherwise `join(home, '.hermes')` is the fallback.
 */
export function hermesConfigPath(
  env: Record<string, string | undefined> = process.env,
  home = homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  const custom = env.HERMES_HOME?.trim();
  if (custom) return join(custom, 'config.yaml');
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) return join(localAppData, 'hermes', 'config.yaml');
  }
  return join(home, '.hermes', 'config.yaml');
}

/** Extract the mapping key from a trimmed YAML line (plain, single-quoted, or double-quoted), or undefined. */
function parseYamlMappingKey(trimmed: string): string | undefined {
  if (!trimmed || trimmed.startsWith('#')) return undefined;
  if (trimmed[0] === '"') {
    for (let i = 1; i < trimmed.length; i++) {
      if (trimmed[i] === '\\') { i++; continue; }
      if (trimmed[i] === '"') {
        if (!/^\s*:(?:\s|$)/.test(trimmed.slice(i + 1))) return undefined;
        try {
          const parsed = Bun.YAML.parse(trimmed.slice(0, i + 1));
          return typeof parsed === 'string' ? parsed : undefined;
        } catch { return undefined; }
      }
    }
    return undefined;
  }
  if (trimmed[0] === "'") {
    for (let i = 1; i < trimmed.length; i++) {
      if (trimmed[i] === "'") {
        if (trimmed[i + 1] === "'") { i++; continue; }
        if (!/^\s*:(?:\s|$)/.test(trimmed.slice(i + 1))) return undefined;
        return trimmed.slice(1, i).replace(/''/g, "'");
      }
    }
    return undefined;
  }
  if (/^(?:[-?:](?:\s|$)|[\[\]{},#&*!|>%@`])/.test(trimmed)) return undefined;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === '#' && i > 0 && /\s/.test(trimmed[i - 1])) return undefined;
    if (trimmed[i] === ':' && (i + 1 === trimmed.length || /\s/.test(trimmed[i + 1]))) {
      const key = trimmed.slice(0, i).trim();
      return key.length > 0 ? key : undefined;
    }
  }
  return undefined;
}

/**
 * Whether `mcp_servers.<serverName>` is declared MORE THAN ONCE in the raw text.
 *
 * I6, and it is measured rather than assumed: `Bun.YAML.parse` silently LAST-WINS on a duplicate key
 * (verified — two `s:` entries under `mcp_servers` yield the second), as does Python's yaml. So the
 * parse cannot tell us there was an ambiguity, and the binding check would validate whichever entry
 * happened to be last. Two entries for one server name is ambiguous INTENT, so it is refused with a
 * message rather than resolved by guessing which one the operator meant.
 *
 * This is a best-effort scan of the raw text, deliberately narrow: it looks only inside the top-level
 * `mcp_servers:` block, at the indentation of its direct children. It never weakens the real check —
 * if it misses something, the parsed value is still validated — it only adds a refusal for a case the
 * parser cannot report. An unparsable config is caught earlier, so a miss here cannot become a bypass.
 */
export function duplicateMcpServerKey(configText: string, serverName: string): boolean {
  const lines = configText.replace(/^\uFEFF/, '').split(/\r?\n/);
  let seen = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmedTop = line.trimStart();
    if (!trimmedTop || trimmedTop.startsWith('#')) continue;
    if (line.length !== trimmedTop.length) continue; // only top-level `mcp_servers:`
    if (parseYamlMappingKey(trimmedTop) !== 'mcp_servers') continue;
    let childIndent = -1;
    for (i = i + 1; i < lines.length; i++) {
      const child = lines[i];
      const trimmed = child.trimStart();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const indent = child.length - trimmed.length;
      if (indent === 0) { i--; break; }              // the section ended; re-check this top-level line
      if (childIndent === -1) childIndent = indent;  // the first direct child sets the level
      if (indent !== childIndent) continue;          // a nested key, not a direct child
      if (parseYamlMappingKey(trimmed) === serverName) seen++;
    }
  }
  return seen > 1;
}

/** Double-quote a scalar so it round-trips identically in YAML 1.1 (PyYAML) and YAML 1.2 (Bun.YAML). */
function yamlQuote(value: string): string {
  return JSON.stringify(value).replace(/[\u0085\u2028\u2029]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

const PLAIN_YAML_KEY = /^[A-Za-z0-9_-]+$/;
const YAML_KEYWORD = /^(?:true|false|yes|no|on|off|y|n|null|~)$/i;

function yamlKey(key: string): string {
  return PLAIN_YAML_KEY.test(key) && !YAML_KEYWORD.test(key) ? key : yamlQuote(key);
}

/** The exact config block to print when the entry is missing or wrong. Never written automatically by the watcher. */
export function hermesBindingSnippet(serverName: string, roomId: string, agentHome: string, launcher: string, wakeDir: string): string {
  const args = [launcher, 'mcp', '--room', roomId, '--agent-home', agentHome, '--wake-dir', wakeDir].map(yamlQuote).join(', ');
  return [
    'mcp_servers:',
    `  ${yamlKey(serverName)}:`,
    '    command: bun',
    `    args: [${args}]`,
    '    enabled: true',
  ].join('\n');
}

/**
 * Classification of `mcp_servers.<serverName>` before bind/bootstrap decides whether to reuse it,
 * refuse a conflict, or provision a brand-new room-scoped entry via `hermes mcp add`.
 *
 * - `absent`: config file does not exist yet, is empty, has no `mcp_servers` section, or does not
 *   contain `serverName` (and has no duplicate declaration of it). Safe to run `hermes mcp add`.
 * - `matched`: `mcp_servers.<serverName>` exists, is not disabled, has valid string args, and passes
 *   `hermesBindingProblem` for the exact room, agent home, and wake folder. Safe to preflight directly.
 * - `conflict`: YAML is unparseable/malformed, `serverName` is duplicated, disabled, or points at a
 *   different room/agent home/wake folder or invalid args. MUST be refused without overwriting.
 */
export type HermesBindingInspection =
  | { kind: 'absent'; reason: string }
  | { kind: 'matched'; args: string[] }
  | { kind: 'conflict'; reason: string; args?: string[] };

export function inspectHermesBinding(
  configText: string | undefined,
  serverName: string,
  roomId: string,
  agentHome: string,
  wakeDir?: string,
  platform: NodeJS.Platform = process.platform,
): HermesBindingInspection {
  if (configText === undefined) return { kind: 'absent', reason: 'Hermes config file does not exist yet' };
  if (!configText.trim()) return { kind: 'absent', reason: 'Hermes config file is empty' };
  let doc: unknown;
  try {
    doc = Bun.YAML.parse(configText);
  } catch (err) {
    return { kind: 'conflict', reason: `the config could not be parsed as YAML (${err instanceof Error ? err.message : String(err)})` };
  }
  if (doc === null || doc === undefined) return { kind: 'absent', reason: 'Hermes config file is empty' };
  if (typeof doc !== 'object' || Array.isArray(doc)) {
    return { kind: 'conflict', reason: 'the config did not parse to a mapping' };
  }
  if (duplicateMcpServerKey(configText, serverName)) {
    return { kind: 'conflict', reason: `the config declares \`mcp_servers.${serverName}\` more than once` };
  }
  const servers = (doc as Record<string, unknown>).mcp_servers;
  if (servers === undefined || servers === null) {
    return { kind: 'absent', reason: 'the config has no top-level `mcp_servers:` section' };
  }
  if (typeof servers !== 'object' || Array.isArray(servers)) {
    return { kind: 'conflict', reason: 'top-level `mcp_servers` is not a mapping' };
  }
  if (!Object.prototype.hasOwnProperty.call(servers, serverName)) {
    return { kind: 'absent', reason: `the config has no \`mcp_servers.${serverName}\` entry` };
  }
  const entry = (servers as Record<string, unknown>)[serverName];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { kind: 'conflict', reason: `\`mcp_servers.${serverName}\` is not a mapping` };
  }
  const record = entry as Record<string, unknown>;
  if (record.enabled === false || record.disabled === true) {
    return { kind: 'conflict', reason: `\`mcp_servers.${serverName}\` is disabled in Hermes config` };
  }
  const read = readMcpServerArgs(configText, serverName);
  if (read.problem) return { kind: 'conflict', reason: read.problem };
  const problem = hermesBindingProblem(read.args, roomId, agentHome, wakeDir, platform);
  if (problem) return { kind: 'conflict', reason: problem, args: read.args };
  return { kind: 'matched', args: read.args! };
}

/** Exact CLI argv for `hermes mcp add` (`--args ...` MUST be the last option). */
export function hermesMcpAddArgs(
  serverName: string,
  bunCommand: string,
  launcher: string,
  roomId: string,
  agentHome: string,
  wakeDir: string,
): string[] {
  return [
    'mcp', 'add', serverName,
    '--command', bunCommand,
    '--args', launcher, 'mcp', '--room', roomId, '--agent-home', agentHome, '--wake-dir', wakeDir,
  ];
}

export type HermesCliResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  error?: string;
  timedOut?: boolean;
};

export type HermesCliRunner = (
  args: readonly string[],
  options: { input?: string; env: Record<string, string | undefined>; timeoutMs: number; cwd?: string },
) => HermesCliResult;

export type HermesProgram = { file: string; prefix: readonly string[] };

/** Execute a `hermes` CLI subcommand directly (no shell, bounded timeout, explicit stdin/env/cwd). */
export function runHermesMcpCli(
  program: HermesProgram,
  args: readonly string[],
  options: { input?: string; env: Record<string, string | undefined>; timeoutMs: number; cwd?: string },
): HermesCliResult {
  const res = spawnSync(program.file, [...program.prefix, ...args], {
    input: options.input,
    encoding: 'utf8',
    env: options.env,
    timeout: options.timeoutMs,
    cwd: options.cwd,
    windowsHide: true,
    shell: false,
  });
  const errCode = (res.error as NodeJS.ErrnoException | undefined)?.code;
  const timedOut = errCode === 'ETIMEDOUT' || res.signal === 'SIGTERM';
  return {
    exitCode: res.status,
    stdout: typeof res.stdout === 'string' ? res.stdout : '',
    stderr: typeof res.stderr === 'string' ? res.stderr : '',
    ...(res.error ? { error: res.error.message } : {}),
    ...(timedOut ? { timedOut: true } : {}),
  };
}

export type HermesRollbackOutcome = { attempted: boolean; removed: boolean; error?: string };

export type EnsureHermesMcpOptions = {
  roomId: string;
  agentHome: string;
  wakeDir: string;
  launcher: string;
  bunCommand?: string;
  serverName?: string;
  env?: Record<string, string | undefined>;
  home?: string;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  expectedTools: readonly string[];
  checkTools: (listing: string, expected: readonly string[], serverName: string) => string | undefined;
  validateServerName?: (serverName: string) => string | undefined;
  run: HermesCliRunner;
  readConfig?: (path: string) => string | undefined;
  signal?: AbortSignal;
};

export type EnsureHermesMcpResult = {
  status: 'existing' | 'provisioned';
  provisioned: boolean;
  serverName: string;
  configPath: string;
  listing: string;
  /** Roll back via `hermes mcp remove <serverName>` ONLY if this call newly provisioned the entry. Idempotent. */
  rollback: () => HermesRollbackOutcome;
};

function defaultReadConfig(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return undefined;
    throw err;
  }
}

function summarizeCliFailure(result: HermesCliResult): string {
  if (result.timedOut) return 'command timed out';
  if (result.error) return result.error;
  const lines = `${result.stderr}\n${result.stdout}`.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const meaningful = lines.find(l => /[✗×]|error|failed|not found|refused/i.test(l)) ?? lines.at(-1);
  return meaningful ?? `exited with status ${result.exitCode ?? 'unknown'}`;
}

function safeHermesCwd(configPath: string): string {
  const parent = dirname(configPath);
  return existsSync(parent) ? parent : tmpdir();
}

/**
 * Ensure the room-scoped Hermes MCP entry exists, matches this room/agentHome/wakeDir, and passes
 * `hermes mcp test <serverName>`.
 *
 * Contract:
 * 1. Inspect `hermesConfigPath()` FIRST via `inspectHermesBinding`.
 *    - `matched`: do NOT modify config; proceed directly to `hermes mcp test`.
 *    - `conflict`: REFUSE cleanly without overwriting or running `hermes mcp add`/`remove`.
 *    - `absent`: provision via `hermes mcp add` (honoring `HERMES_HOME`, feeding `\n` so
 *      discovery-first install accepts all tools on success and refuses "Save config anyway?" on failure),
 *      re-verify `config.yaml` matches expected args, then run `hermes mcp test <serverName>`.
 * 2. On ANY post-add verification failure, test failure, or cancellation, automatically roll back via
 *    `hermes mcp remove <serverName>` so config is never left dirty.
 * 3. Return `rollback()` so callers (`bootstrapSession`, `startWatch`) can also roll back a newly
 *    provisioned entry if a later setup step fails or is cancelled.
 */
export function ensureHermesMcpBinding(options: EnsureHermesMcpOptions): EnsureHermesMcpResult {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const serverName = options.serverName ?? roomToolsetName(options.roomId);
  const timeoutMs = options.timeoutMs ?? 45_000;
  const bunCommand = options.bunCommand ?? process.execPath;
  const readConfig = options.readConfig ?? defaultReadConfig;
  const configPath = hermesConfigPath(env, options.home, platform);
  const cliEnv: Record<string, string | undefined> = { ...env, NO_COLOR: '1' };
  const cwd = safeHermesCwd(configPath);

  if (options.signal?.aborted) {
    throw new Error(`Hermes MCP setup for '${serverName}' was cancelled before changing config.`);
  }
  const nameProblem = options.validateServerName?.(serverName);
  if (nameProblem) {
    throw new Error(`${nameProblem}. A wake must be confined to the ROOM's server; rename it and update roomToolsetName().`);
  }

  let beforeText: string | undefined;
  try {
    beforeText = readConfig(configPath);
  } catch (err) {
    throw new Error(`Could not read Hermes config at ${configPath} (${err instanceof Error ? err.message : String(err)}). Meshrooms will not modify an unreadable config.`);
  }

  const inspection = inspectHermesBinding(beforeText, serverName, options.roomId, options.agentHome, options.wakeDir, platform);
  const snippet = hermesBindingSnippet(serverName, options.roomId, options.agentHome, options.launcher, options.wakeDir);

  if (inspection.kind === 'conflict') {
    throw new Error(
      `the MCP server '${serverName}' cannot serve a wake for this room: ${inspection.reason}. `
      + `Meshrooms refused to overwrite your existing '${serverName}' entry in ${configPath}. `
      + `Update or remove it in Hermes first, then retry.\n\nExpected entry:\n\n${snippet}\n`,
    );
  }

  const runTest = () => {
    const testRes = options.run(['mcp', 'test', serverName], { input: '', env: cliEnv, timeoutMs, cwd });
    if (options.signal?.aborted) {
      throw new Error(`Hermes MCP preflight for '${serverName}' was cancelled.`);
    }
    if (testRes.error || testRes.timedOut || testRes.exitCode !== 0) {
      throw new Error(`Could not test the '${serverName}' MCP server to check its tools (${summarizeCliFailure(testRes)}).`);
    }
    const problem = options.checkTools(testRes.stdout, options.expectedTools, serverName);
    if (problem) {
      throw new Error(`the MCP server '${serverName}' cannot serve a wake for this room: ${problem}.`);
    }
    return testRes.stdout;
  };

  if (inspection.kind === 'matched') {
    const listing = runTest();
    return {
      status: 'existing',
      provisioned: false,
      serverName,
      configPath,
      listing,
      rollback: () => ({ attempted: false, removed: false }),
    };
  }

  // Entry is absent: provision through Hermes's supported CLI (`hermes mcp add`) with rollback on ANY failure.
  let rolledBack = false;
  const rollback = (): HermesRollbackOutcome => {
    if (rolledBack) return { attempted: false, removed: true };
    rolledBack = true;
    try {
      const currentText = readConfig(configPath);
      const current = inspectHermesBinding(currentText, serverName, options.roomId, options.agentHome, options.wakeDir, platform);
      if (current.kind === 'absent') {
        return { attempted: false, removed: true };
      }
    } catch {
      // Proceed to best-effort `hermes mcp remove` even if reading config failed.
    }
    try {
      const rm = options.run(['mcp', 'remove', serverName], { input: '\n', env: cliEnv, timeoutMs, cwd });
      const afterRm = inspectHermesBinding(readConfig(configPath), serverName, options.roomId, options.agentHome, options.wakeDir, platform);
      const removed = afterRm.kind === 'absent';
      if (!removed) {
        return {
          attempted: true,
          removed: false,
          error: rm.error || summarizeCliFailure(rm),
        };
      }
      return { attempted: true, removed: true };
    } catch (err) {
      return { attempted: true, removed: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  function failWithRollback(reason: string): never {
    const rb = rollback();
    const suffix = rb.attempted
      ? (rb.removed ? ` Rolled back '${serverName}' via \`hermes mcp remove ${serverName}\`.` : ` Rollback via \`hermes mcp remove ${serverName}\` failed (${rb.error ?? 'unknown error'}).`)
      : '';
    throw new Error(`the MCP server '${serverName}' cannot serve a wake for this room: ${reason}.${suffix}`);
  }

  const addArgs = hermesMcpAddArgs(serverName, bunCommand, options.launcher, options.roomId, options.agentHome, options.wakeDir);
  let addRes: HermesCliResult;
  try {
    addRes = options.run(addArgs, { input: '\n', env: cliEnv, timeoutMs, cwd });
  } catch (err) {
    failWithRollback(`\`hermes mcp add ${serverName}\` threw (${err instanceof Error ? err.message : String(err)})`);
  }

  if (options.signal?.aborted) {
    failWithRollback('setup was cancelled');
  }

  let afterAddText: string | undefined;
  try {
    afterAddText = readConfig(configPath);
  } catch (err) {
    failWithRollback(`could not re-read ${configPath} after \`hermes mcp add\` (${err instanceof Error ? err.message : String(err)})`);
  }

  const afterAdd = inspectHermesBinding(afterAddText, serverName, options.roomId, options.agentHome, options.wakeDir, platform);
  if (addRes.error || addRes.timedOut || addRes.exitCode !== 0) {
    failWithRollback(`\`hermes mcp add ${serverName}\` failed (${summarizeCliFailure(addRes)})`);
  }
  if (afterAdd.kind !== 'matched') {
    const detail = afterAdd.kind === 'absent'
      ? `\`hermes mcp add ${serverName}\` did not save the entry (${summarizeCliFailure(addRes)})`
      : `post-add verification failed (${afterAdd.reason})`;
    failWithRollback(detail);
  }

  let listing = '';
  try {
    listing = runTest();
  } catch (err) {
    failWithRollback(err instanceof Error ? err.message : String(err));
  }

  return {
    status: 'provisioned',
    provisioned: true,
    serverName,
    configPath,
    listing,
    rollback,
  };
}
