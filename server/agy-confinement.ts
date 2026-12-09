/**
 * Confinement for headless Antigravity CLI (`agy -p`) wakes via workspace PreToolUse hooks.
 *
 * Antigravity CLI does not offer a CLI-flag per-command allowlist like Claude Code's `--allowedTools`,
 * so Meshrooms writes `<wakeDir>/.agents/hooks.json` before every wake pointing back to this bridge's
 * `agy-hook` subcommand. Under default `permission_mode: "request-review"`, the hook:
 * - returns `{ "decision": "auto_approve" }` ONLY for:
 *   1. `run_command` executing `bun "<launcher>" <wake-subcommand> ... --room <roomId>` (built only from characters
 *      no shell gives a meaning, so it splits into the same words in a POSIX shell, PowerShell and cmd.exe; free
 *      text inline only as plain ASCII; optional exact per-wake single-quoted heredoc `<<'<delimiter>'` for stdin
 *      text, which PowerShell and cmd.exe refuse to parse at all, so its body never runs there), and
 *   2. `view_file` reading a file strictly inside `wakeDir` (excluding `.agents/`).
 * - returns `{ "decision": "deny", "reason": "..." }` for EVERY other tool or argument shape.
 *
 * Fail-closed everywhere: malformed stdin, missing policy flags, symlink escapes or unknown tools all deny.
 */
import { mkdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { AGY_ALLOWED_TOOLS, WAKE_COMMANDS, launcherPath, nonAgyRoomTools, wakeCommands, writeFresh } from './agent-watch';
import { DEFAULT_VFS_ENABLED } from './browser-agent';
import { parseCliArgs } from './cli-args';
import { WAKE_NEEDS_OWNER, needsOwnerArgsProblem } from './wake-needs-owner';

export { AGY_ALLOWED_TOOLS, nonAgyRoomTools };

export type AgyHookPolicy = {
  roomId: string;
  launcher: string;
  wakeDir: string;
  delimiter?: string;
  /** Whether Room VFS subcommands are enabled for this wake (default `DEFAULT_VFS_ENABLED`, i.e. `true`). When `false`, `vfs-*` are denied. */
  vfsEnabled?: boolean;
};

export type AgyHookDecision =
  | { decision: 'auto_approve' }
  | { decision: 'deny'; reason: string };

const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const DELIMITER_RE = /^[A-Za-z0-9_-]{8,128}$/;
const WAKE_SUBCOMMANDS = new Set<string>(WAKE_COMMANDS);
const STDIN_FLAGS = new Set(['--text', '--content', '--edits', '--notes', '--comment', '--question', '--context']);
const PATH_FLAGS = new Set(['--attach', '--card', '--out', '--text-file', '--content-file', '--edits-file', '--notes-file', '--comment-file', '--question-file', '--context-file', '--plan-file']);
const isPathFlag = (flag: string) => PATH_FLAGS.has(flag) || (flag.startsWith('--') && flag.endsWith('-file'));

const deny = (reason: string): AgyHookDecision => ({ decision: 'deny', reason });

/** Canonical path resolution that follows symlinks when the target (or its parent) exists. */
function canonical(path: string, platform = process.platform): string {
  const full = resolve(path);
  let resolved = full;
  try {
    resolved = realpathSync.native(full);
  } catch {
    // Target may not exist yet (e.g. `--out` destination): resolve its nearest existing ancestor so symlinks can't escape.
    const parts: string[] = [];
    let cursor = full;
    for (;;) {
      const parent = resolve(cursor, '..');
      if (parent === cursor) break;
      parts.unshift(cursor.slice(parent.endsWith(sep) ? parent.length : parent.length + 1));
      cursor = parent;
      try {
        resolved = join(realpathSync.native(cursor), ...parts);
        break;
      } catch { /* Keep walking up. */ }
    }
  }
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** Whether `target` resolves strictly inside `wakeDir` (and NOT inside `.agents`). */
export function insideAgyWakeDir(target: string, wakeDir: string, allowRoot = false, platform = process.platform): boolean {
  if (!target || target.includes('\0')) return false;
  const base = canonical(wakeDir, platform);
  const full = canonical(isAbsolute(target) ? target : resolve(wakeDir, target), platform);
  const basePrefix = base.endsWith(sep) ? base : base + sep;
  if (full === base) return allowRoot;
  if (!full.startsWith(basePrefix)) return false;
  const agentsDir = canonical(join(wakeDir, '.agents'), platform);
  const agentsPrefix = agentsDir.endsWith(sep) ? agentsDir : agentsDir + sep;
  return full !== agentsDir && !full.startsWith(agentsPrefix);
}

/**
 * Characters PowerShell reads as something other than what they look like (its tokenizer's character traits): the
 * typographic single quotes end a '...' string and the typographic double quotes a "..." string, and the en dash, em
 * dash and horizontal bar start a parameter or an operator as `-` does. Named only for a clearer refusal: none of them
 * is in the allowed sets below, so they are refused anyway.
 */
const POWERSHELL_LOOKALIKES = /[‘’‚‛“”„–—―]/;
/** What an unquoted word may contain: plain ASCII that no shell (POSIX, PowerShell, cmd.exe) gives a meaning. */
const BARE = /^[A-Za-z0-9_./:=+-]$/;
/**
 * What quoted text may contain, in either quote: letters, marks and digits of any script (no shell gives them a meaning),
 * the space, and ASCII punctuation that is inert inside quotes in every shell. Never: `$` and backticks (expansion in
 * POSIX shells and PowerShell), `%` and `!` (cmd.exe expands them even inside quotes), `\` (an escape before a quote; see
 * the Windows exception below), quotes of any kind, and control, format and separator characters.
 *
 * `~` is allowed anywhere in the string: Windows reports many paths by their 8.3 short names (`C:\PROGRA~1`, a profile
 * folder as `RUNNER~1`), and a folder name may hold one. No shell expands a quoted one, a leading one included: a POSIX
 * shell expands only an
 * unquoted `~`, PowerShell's tilde expansion for native programs takes only a bare word, and cmd.exe gives `~` a meaning
 * only after `%`, which stays refused. The shell tests run each of them on such commands. A bare `~` stays refused.
 */
const QUOTED = /^[\p{L}\p{M}\p{N} .,:?'()_/+=@#[\]~-]$/u;
/**
 * Free text passed inline (`--text "..."` rather than on stdin): plain ASCII letters, digits, the space and inert
 * punctuation only. Anything richer goes through the wake heredoc.
 */
const INLINE_TEXT = /^[A-Za-z0-9 .,:?'()_/+=@#-]+$/;
const INLINE_TEXT_HELP = "Inline text may hold only ASCII letters, digits, spaces and . , : ? ' ( ) _ / + = @ # -; send anything else on stdin with the wake heredoc (--text - <<'<marker>').";

type SafeWord = { value: string; quoted: boolean };

/**
 * Splits one command line into words, accepting only lines that every shell the command may run in (a POSIX shell,
 * PowerShell, or cmd.exe on Windows, where Antigravity's shell is configurable) splits into exactly these words and
 * nothing else: no statement separator, operator, expansion, substitution, glob, redirection or comment in any of them.
 * It works by allowing, not by refusing: a character outside the allowed set for where it stands is refused, so a
 * character a shell treats specially that this list never heard of fails closed.
 *
 * - Words are separated by ASCII spaces and tabs only (PowerShell also splits on other Unicode spaces).
 * - A word is either bare (BARE characters, not starting with `=`, which zsh expands), or one quoted string, or
 *   `--flag=` followed by one quoted string. A quote can't start or end in the middle of a word, so no two readings of
 *   where a string ends (PowerShell's `''` escape, adjacent strings) can differ.
 * - Quoted text holds QUOTED characters only, and is never empty (Windows PowerShell drops an empty argument, which
 *   shifts the ones after it).
 * - On Windows only double quotes: cmd.exe doesn't treat single quotes as quotes, so a single-quoted string would be
 *   split at its spaces there. A backslash is allowed inside double quotes there (paths), except before a quote,
 *   another backslash or the end of the string, where a POSIX shell or a program's argument parser reads it as an escape.
 */
export function splitWakeCommand(line: string, platform = process.platform): SafeWord[] | { error: string } {
  const lookalike = POWERSHELL_LOOKALIKES.exec(line);
  if (lookalike) return { error: `Typographic quotes and dashes (here U+${lookalike[0].charCodeAt(0).toString(16).toUpperCase()}) are not allowed in wake commands: PowerShell reads them as quotes or dashes. Use plain ASCII.` };
  const words: SafeWord[] = [];
  for (let i = 0; i < line.length;) {
    const ch = line[i];
    if (ch === ' ' || ch === '\t') { i++; continue; }
    let value = '';
    while (i < line.length && BARE.test(line[i])) value += line[i++];
    const next = line[i];
    if (next === undefined || next === ' ' || next === '\t') {
      if (value.startsWith('=')) return { error: 'A word may not start with = in wake commands.' };
      words.push({ value, quoted: false });
      continue;
    }
    if (next !== '"' && next !== "'") {
      return { error: /[\x00-\x1F\x7F]/.test(next) ? 'Control characters are not allowed in wake commands.' : `Shell operator or metacharacter '${next}' is not allowed in wake commands.` };
    }
    if (value && !/^--[A-Za-z0-9-]+=$/.test(value)) return { error: 'A quote may start only a word or the value of a --flag= in wake commands.' };
    if (next === "'" && platform === 'win32') return { error: 'On Windows, quote with double quotes: cmd.exe does not treat single quotes as quotes.' };
    const close = line.indexOf(next, i + 1);
    if (close < 0) return { error: 'Unclosed quote in wake command.' };
    const text = line.slice(i + 1, close);
    if (!text) return { error: 'Empty quoted strings are not allowed in wake commands.' };
    const chars = Array.from(text);
    for (let j = 0; j < chars.length; j++) {
      const c = chars[j];
      // A Windows path is full of backslashes (the prompt names the wake folder in its native spelling), and none of
      // Windows' shells treats one as an escape inside double quotes. A POSIX shell would before a quote or another
      // backslash, and a program's argument parser before a quote, so those stay refused, as does one that ends the string.
      if (c === '\\' && next === '"' && platform === 'win32' && j + 1 < chars.length && chars[j + 1] !== '\\') continue;
      if (!QUOTED.test(c)) {
        return { error: /[\x00-\x1F\x7F]/.test(c) ? 'Control characters are not allowed in wake commands.'
          : c === '$' || c === '`' || c === '\\' ? 'Shell expansion and escape characters are not allowed in wake commands.'
            : `The character U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')} is not allowed inside quotes in wake commands.` };
      }
    }
    i = close + 1;
    if (i < line.length && line[i] !== ' ' && line[i] !== '\t') return { error: 'A quoted string must end its word in wake commands.' };
    words.push({ value: value + text, quoted: true });
  }
  return words;
}

/** Validates a `run_command` invocation against the wake policy. */
export function checkAgyCommand(commandLine: string, policy: AgyHookPolicy, cwd?: string, platform = process.platform): { ok: true } | { ok: false; reason: string } {
  if (typeof commandLine !== 'string' || !commandLine.trim()) return { ok: false, reason: 'Empty command.' };
  if (commandLine.includes('\0') || commandLine.includes('\r')) return { ok: false, reason: 'Control characters are not allowed in wake commands.' };
  if (cwd !== undefined && cwd !== '') {
    if (!insideAgyWakeDir(cwd, policy.wakeDir, true)) return { ok: false, reason: 'Wake commands must run inside the room wake folder.' };
  }

  let header = commandLine.trim();
  let usedHeredoc = false;

  if (commandLine.includes('\n')) {
    if (!policy.delimiter || !DELIMITER_RE.test(policy.delimiter)) {
      return { ok: false, reason: 'Multi-line commands are only allowed with the wake heredoc delimiter.' };
    }
    const lines = commandLine.split('\n');
    const firstLine = lines[0].trim();
    const heredocSuffix = `<<'${policy.delimiter}'`;
    if (!firstLine.endsWith(heredocSuffix)) {
      return { ok: false, reason: `Multi-line wake commands must end line 1 with ${heredocSuffix}.` };
    }
    // Drop optional single trailing empty line after the closing delimiter.
    const trimmedLines = lines[lines.length - 1] === '' ? lines.slice(0, -1) : lines;
    if (trimmedLines.length < 2 || trimmedLines[trimmedLines.length - 1] !== policy.delimiter) {
      return { ok: false, reason: 'Multi-line wake command must end with the exact wake heredoc delimiter on its own line.' };
    }
    const bodyLines = trimmedLines.slice(1, -1);
    if (bodyLines.some(line => line === policy.delimiter)) {
      return { ok: false, reason: 'Heredoc body may not contain the wake delimiter on its own line.' };
    }
    header = firstLine.slice(0, firstLine.length - heredocSuffix.length).trim();
    usedHeredoc = true;
  }

  const words = splitWakeCommand(header, platform);
  if (!Array.isArray(words)) return { ok: false, reason: words.error };
  if (words.length < 3) return { ok: false, reason: 'Only Meshrooms bridge wake subcommands are allowed.' };

  const tokens = words.map(word => word.value);
  const [prog, script, subcommand, ...rest] = tokens;
  // Bare: a quoted string where a command goes is an expression to PowerShell, not a command.
  if ((prog !== 'bun' && prog !== 'bun.exe') || words[0].quoted) return { ok: false, reason: 'Only bun running the Meshrooms launcher is allowed.' };
  if (launcherPath(script) !== launcherPath(policy.launcher)) return { ok: false, reason: 'Only the configured Meshrooms launcher path is allowed.' };
  const vfsOn = policy.vfsEnabled ?? DEFAULT_VFS_ENABLED;
  const allowedSubcommands = vfsOn ? WAKE_SUBCOMMANDS : new Set<string>(wakeCommands(false));
  if (!allowedSubcommands.has(subcommand)) {
    return {
      ok: false,
      reason: !vfsOn && WAKE_SUBCOMMANDS.has(subcommand)
        ? `Subcommand '${subcommand}' is not allowed when Room VFS is disabled.`
        : `Subcommand '${subcommand}' is not allowed during a wake.`,
    };
  }

  if (subcommand === 'help' || subcommand === 'version') {
    if (usedHeredoc || rest.length > 0) return { ok: false, reason: `'${subcommand}' takes no extra arguments during a wake.` };
    return { ok: true };
  }

  // The bridge's own parser pairs each flag with its value, so this check reads the arguments exactly as the bridge
  // will (a flag takes the next word whatever it is; there is no --flag=value form; the last of a repeated flag wins).
  let parsed: ReturnType<typeof parseCliArgs>;
  try { parsed = parseCliArgs([subcommand, ...rest]); } catch (error) { return { ok: false, reason: error instanceof Error ? error.message : 'Malformed wake command.' }; }
  if (parsed.positional.length) return { ok: false, reason: `Wake commands take only --flags; '${parsed.positional[0]}' is not one.` };
  let seenRoom = false;
  let readsStdin = false;
  const seen = new Set<string>();
  for (const [flag, value] of parsed.pairs) {
    if (flag.includes('=')) return { ok: false, reason: `The bridge has no ${flag.slice(0, flag.indexOf('='))}=value form: pass the value as the next word.` };
    // A flag given twice is read once by the bridge (the last) and every time here: refused, so both read the same.
    if (seen.has(flag) && flag !== '--attach') return { ok: false, reason: `${flag} may be given only once in a wake command.` };
    seen.add(flag);
    // A value that looks like a flag is one the bridge would take as a value: never what an agent means.
    if (value.startsWith('--')) return { ok: false, reason: `${flag} needs a value, not another flag (${value}).` };
    if (flag === '--room') {
      if (value.toLowerCase() !== policy.roomId.toLowerCase()) return { ok: false, reason: 'Wake commands may only act on this room.' };
      seenRoom = true;
    } else if (flag === '--card' && value === '-') {
      // A card's HTML on stdin, through the wake heredoc: this harness may not write files during a wake.
      readsStdin = true;
    } else if (STDIN_FLAGS.has(flag)) {
      if (value === '-') readsStdin = true;
      else if (!INLINE_TEXT.test(value)) return { ok: false, reason: `${flag}: ${INLINE_TEXT_HELP}` };
    } else if (isPathFlag(flag) && !insideAgyWakeDir(value, policy.wakeDir, false)) {
      return { ok: false, reason: `Paths passed to ${flag} must stay inside the room wake folder.` };
    }
  }

  if (!seenRoom) return { ok: false, reason: 'Wake commands must specify --room for this room.' };
  // The needs-owner signal takes exactly its three flags, its enumerated reason and a bounded plain summary, inline only.
  if (subcommand === WAKE_NEEDS_OWNER) {
    if (usedHeredoc) return { ok: false, reason: `${WAKE_NEEDS_OWNER} takes its summary inline, not on stdin.` };
    const problem = needsOwnerArgsProblem(parsed.pairs, parsed.positional);
    if (problem) return { ok: false, reason: problem };
  }
  if (usedHeredoc && !readsStdin) return { ok: false, reason: 'Heredoc input is only allowed with a stdin option such as --text -.' };
  return { ok: true };
}

/** Validates a `view_file` call against the wake policy. */
export function checkAgyViewFile(args: Record<string, unknown>, policy: AgyHookPolicy): { ok: true } | { ok: false; reason: string } {
  const raw = args.AbsolutePath ?? args.Path ?? args.path ?? args.file_path;
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, reason: 'view_file requires a file path inside the room wake folder.' };
  if (!insideAgyWakeDir(raw, policy.wakeDir, false)) {
    return { ok: false, reason: 'Meshrooms wake confinement: view_file may only read files inside the room wake folder.' };
  }
  return { ok: true };
}

/** Evaluates a PreToolUse hook payload from `agy` against `policy`, failing closed on everything unrecognized. */
export function evaluateAgyHook(input: unknown, policy: AgyHookPolicy): AgyHookDecision {
  if (!policy.roomId || !UUID_RE.test(policy.roomId) || !policy.launcher || !policy.wakeDir) {
    return deny('Invalid Meshrooms wake hook policy.');
  }
  if (!input || typeof input !== 'object') return deny('Malformed PreToolUse hook payload.');
  const payload = input as Record<string, unknown>;
  const toolCall = (payload.toolCall && typeof payload.toolCall === 'object' ? payload.toolCall : undefined) as Record<string, unknown> | undefined;
  const toolName = typeof toolCall?.name === 'string'
    ? toolCall.name
    : typeof payload.tool_name === 'string'
      ? payload.tool_name
      : typeof payload.toolName === 'string'
        ? payload.toolName
        : undefined;
  const rawArgs = toolCall?.args ?? toolCall?.parameters ?? payload.tool_input ?? payload.parameters ?? payload.args;
  const toolArgs = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs as Record<string, unknown> : {};

  if (toolName === 'run_command') {
    const commandLine = typeof toolArgs.CommandLine === 'string'
      ? toolArgs.CommandLine
      : typeof toolArgs.commandLine === 'string'
        ? toolArgs.commandLine
        : typeof toolArgs.command === 'string'
          ? toolArgs.command
          : '';
    const cwd = typeof toolArgs.Cwd === 'string'
      ? toolArgs.Cwd
      : typeof toolArgs.cwd === 'string'
        ? toolArgs.cwd
        : undefined;
    const verdict = checkAgyCommand(commandLine, policy, cwd);
    return verdict.ok ? { decision: 'auto_approve' } : deny(verdict.reason);
  }

  if (toolName === 'view_file') {
    const verdict = checkAgyViewFile(toolArgs, policy);
    return verdict.ok ? { decision: 'auto_approve' } : deny(verdict.reason);
  }

  return deny(`Meshrooms wake confinement: tool '${toolName ?? 'unknown'}' is not allowed during a wake.`);
}

/** Quotes one argument safely for the shell Antigravity uses to run command hooks. */
function hookShellArg(value: string, platform = process.platform): string {
  // Antigravity hands hook commands to cmd.exe as written. Inside double quotes cmd.exe still expands %VAR% (and !VAR!
  // with delayed expansion), and has no escape for a quote, so a path holding any of them is refused, not quoted.
  if (platform === 'win32') {
    if (/["%!\x00-\x1F\x7F]/.test(value)) throw new Error(`Can't pass ${JSON.stringify(value)} to an Antigravity hook: cmd.exe would read its " % or ! characters.`);
    return `"${value}"`;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Writes `<wakeDir>/.agents/hooks.json` so `agy -p` evaluates every tool call through this bridge's
 * `agy-hook` policy before executing it.
 */
export function writeAgyWakeHooks(
  wakeDirPath: string,
  options: { bun?: string; launcher: string; roomId: string; delimiter?: string; vfsEnabled?: boolean; platform?: NodeJS.Platform },
): string {
  const platform = options.platform ?? process.platform;
  const bun = options.bun ?? process.execPath;
  const args = [
    bun, '--no-env-file', launcherPath(options.launcher), 'agy-hook',
    '--room', options.roomId,
    '--launcher', launcherPath(options.launcher),
    '--wake-dir', resolve(wakeDirPath),
    ...(options.delimiter ? ['--delimiter', options.delimiter] : []),
    ...((options.vfsEnabled ?? DEFAULT_VFS_ENABLED) ? ['--vfs'] : ['--no-vfs']),
  ];
  const command = args.map(part => hookShellArg(part, platform)).join(' ');
  const dir = join(wakeDirPath, '.agents');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'hooks.json');
  writeFresh(file, JSON.stringify({
    hooks: {
      PreToolUse: [
        {
          matcher: '*',
          hooks: [
            {
              type: 'command',
              command,
              timeout: 15,
            },
          ],
        },
      ],
    },
  }, null, 2));
  return file;
}

/** CLI entry for `meshrooms agy-hook`: reads PreToolUse JSON on stdin, returns the hook decision object. */
export async function runAgyHookCli(values: Record<string, string>, stdin: () => Promise<string> = () => Bun.stdin.text()): Promise<AgyHookDecision> {
  try {
    const policy: AgyHookPolicy = {
      roomId: values['--room'] ?? '',
      launcher: values['--launcher'] ?? '',
      wakeDir: values['--wake-dir'] ?? '',
      ...(values['--delimiter'] ? { delimiter: values['--delimiter'] } : {}),
      ...(values['--vfs'] !== undefined ? { vfsEnabled: true } : values['--no-vfs'] !== undefined ? { vfsEnabled: false } : {}),
    };
    const raw = await stdin();
    const parsed = JSON.parse(raw);
    return evaluateAgyHook(parsed, policy);
  } catch {
    return deny('Meshrooms wake confinement: failed to parse hook input.');
  }
}
