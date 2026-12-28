/**
 * How the machine daemon stops, restarts itself, and is started again after a crash. Since it hosts every room's runner
 * (runner-host.ts), its process is every room's: a hard kill leaves each room without saying goodbye to its peers, a
 * leak grows with every room, and a crash takes every room down at once. So:
 *
 * - **Stop** is asked, not forced: `daemon stop` writes a stop request (`stop-request.json`, naming the daemon's pid),
 *   which the daemon reads between ticks, ending its runners cleanly. Only one that doesn't end in time is killed. On
 *   Windows a kill is the only signal there is (TerminateProcess), so without the request every stop was a hard one.
 * - **Memory**: a daemon whose resident memory stays over its limit (memoryCeiling) stops cleanly and starts again.
 * - **After a crash** it is started again by whatever runs it: launchd or systemd for the login item (KeepAlive,
 *   Restart=on-failure), the Meshrooms app, which starts one when none runs, or, for a daemon started in the background
 *   with neither (`daemon start` on its own), a keeper: a shell or PowerShell that waits for the daemon to end and runs
 *   `daemon start` unless it was asked to stop (keeperCommand). The keeper is no bun process: a few MB, idle.
 */
import { readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DAEMON_RECORD } from './agent-daemon';
import { replaceFile } from './browser-agent';

export const DAEMON_STOP_REQUEST = 'stop-request.json';
/**
 * How long `daemon stop` waits for a daemon it asked to stop before it kills it: a tick under way, then the teardown
 * budget (DAEMON_SHUTDOWN_BUDGET_MS), with room to spare; and with the kill, still inside the 60 s the Meshrooms app
 * gives `daemon stop`.
 */
export const DAEMON_STOP_GRACE_MS = 40_000;
/**
 * Total teardown budget for `runDaemon`'s `finally` block (served listens + hosted watchers + hosted runners), kept
 * strictly inside DAEMON_STOP_GRACE_MS so an in-flight tick and final record write still finish before a forced kill.
 */
export const DAEMON_SHUTDOWN_BUDGET_MS = 28_000;
/** Set by `daemon start` for the daemon it starts in the background (and by a daemon for its successor). */
export const DETACHED_ENV = 'MESHROOMS_DAEMON_DETACHED';
/** What a daemon that must be started again exits with under a supervisor that restarts it after a failure (EX_TEMPFAIL). */
export const RESTART_EXIT_CODE = 75;
/** Crash-restart backoff and circuit breaker for detached daemons supervised by a keeper (keeperCommand). */
export const KEEPER_STATE = 'keeper-state.json';
export const KEEPER_BACKOFF = { baseSeconds: 5, maxSeconds: 300, maxRapidCrashes: 5, stableMs: 120_000, windowMs: 15 * 60_000 } as const;

/** Splits `totalMs` across sequential daemon teardown phases so their sum never exceeds `totalMs` (< DAEMON_STOP_GRACE_MS). */
export function shutdownBudgets(options: { hasListens?: boolean; hasWatchers?: boolean; hasRunners?: boolean; totalMs?: number }) {
  const total = Math.max(0, options.totalMs ?? DAEMON_SHUTDOWN_BUDGET_MS);
  const listensMs = options.hasListens ? Math.min(3_000, total) : 0;
  const watchersMs = options.hasWatchers ? Math.min(8_000, Math.max(0, total - listensMs)) : 0;
  const runnersMs = options.hasRunners ? Math.min(20_000, Math.max(0, total - listensMs - watchersMs)) : 0;
  return { listensMs, watchersMs, runnersMs, totalMs: listensMs + watchersMs + runnersMs };
}

/** Asks the daemon `pid` to stop (stopDaemon); `restart` when the next daemon starts right away (`daemon restart`). */
export function requestDaemonStop(dir: string, pid: number, now = Date.now(), restart = false) {
  replaceFile(join(dir, DAEMON_STOP_REQUEST), JSON.stringify({ pid, at: now, ...(restart ? { restart: true } : {}) }));
}
/** Whether the stop request is for a restart (requestDaemonStop). */
export function stopRequestRestarts(dir: string): boolean {
  try { return JSON.parse(readFileSync(join(dir, DAEMON_STOP_REQUEST), 'utf8'))?.restart === true; }
  catch { return false; }
}
/** The pid a stop request names, if there is one. */
export function stopRequestFor(dir: string): number | undefined {
  try { const pid = JSON.parse(readFileSync(join(dir, DAEMON_STOP_REQUEST), 'utf8'))?.pid; return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined; }
  catch { return undefined; }
}
/** Removes the stop request, or only one that doesn't name `except` (a daemon starting clears one left for an earlier one). */
export function clearStopRequest(dir: string, except?: number) {
  if (except !== undefined && stopRequestFor(dir) === except) return;
  try { unlinkSync(join(dir, DAEMON_STOP_REQUEST)); } catch { /* None. */ }
}

/** Resident memory a daemon may use before it restarts: a base, and some for each room it hosts. */
export const DAEMON_MEMORY = { baseMiB: 1024, perRoomMiB: 64, sustainMs: 3 * 60_000, minUptimeMs: 60 * 60_000 };
const MiB = 1024 * 1024;
/** The limit for `rooms` hosted rooms; MESHROOMS_DAEMON_MEMORY_MB, a whole number of MiB, sets it outright. */
export function daemonMemoryLimit(rooms: number, env: Record<string, string | undefined> = process.env): number {
  const set = Number(env.MESHROOMS_DAEMON_MEMORY_MB);
  if (Number.isSafeInteger(set) && set > 0) return set * MiB;
  return (DAEMON_MEMORY.baseMiB + DAEMON_MEMORY.perRoomMiB * Math.max(0, rooms)) * MiB;
}
/**
 * MESHROOMS_DAEMON_MEMORY_CHECK=<sustainMs>,<minUptimeMs>, for tests and development: how long memory must stay over the
 * limit, and the daemon must have run, before it restarts. Anything else leaves DAEMON_MEMORY's.
 */
export function memoryCheckTiming(env: Record<string, string | undefined> = process.env): { sustainMs?: number; minUptimeMs?: number } {
  const [sustain, uptime] = (env.MESHROOMS_DAEMON_MEMORY_CHECK ?? '').split(',').map(part => Number(part.trim()));
  return Number.isSafeInteger(sustain) && sustain >= 0 && Number.isSafeInteger(uptime) && uptime >= 0 ? { sustainMs: sustain, minUptimeMs: uptime } : {};
}
export type MemoryVerdict = { rss: number; limit: number };
/**
 * Checked every tick: a verdict once resident memory has stayed over the limit for `sustainMs` (garbage collected first,
 * at the start and again at the end of that time), and the daemon has run `minUptimeMs`, so a daemon that needs that
 * much from the start restarts at most once that often rather than in a loop.
 */
export function memoryCeiling(probe: { rss: () => number; collect: () => void; now: () => number; limit: () => number; startedAt: number;
  sustainMs?: number; minUptimeMs?: number }) {
  const sustainMs = probe.sustainMs ?? DAEMON_MEMORY.sustainMs, minUptimeMs = probe.minUptimeMs ?? DAEMON_MEMORY.minUptimeMs;
  let overSince: number | undefined;
  const over = (collect: boolean) => {
    const limit = probe.limit();
    if (probe.rss() <= limit) return undefined;
    if (collect) probe.collect();
    const rss = probe.rss();
    return rss > limit ? { rss, limit } : undefined;
  };
  return (): MemoryVerdict | undefined => {
    const now = probe.now();
    if (overSince === undefined) {
      if (over(true)) overSince = now;
      return undefined;
    }
    if (!over(false)) { overSince = undefined; return undefined; }
    if (now - overSince < sustainMs || now - probe.startedAt < minUptimeMs) return undefined;
    const verdict = over(true);
    if (!verdict) overSince = undefined;
    return verdict;
  };
}

/**
 * What will start the daemon again after a crash: launchd or systemd when the login item runs it (it runs `daemon run`
 * in the foreground there), the app (which starts it with --approvals and starts one whenever none runs), a keeper for
 * one started in the background with neither, and nothing for one run by hand in a terminal.
 *
 * systemd sets INVOCATION_ID for a unit's process, but everything that process starts inherits it: a CI runner's jobs,
 * or a terminal a desktop runs as a unit. Only the process the manager started itself is the one the unit restarts, so
 * systemd counts only when the daemon's parent (`parentName`, from linuxParentName) is systemd.
 */
export type CrashRestart = 'launchd' | 'systemd' | 'app' | 'keeper' | 'none';
export function crashRestart(input: { detached: boolean; approvals: boolean; env: Record<string, string | undefined>; platform: NodeJS.Platform; launchdLabel: string;
  parentName?: string }): CrashRestart {
  if (input.approvals) return 'app';
  if (input.detached) return 'keeper';
  if (input.platform === 'darwin' && input.env.XPC_SERVICE_NAME === input.launchdLabel) return 'launchd';
  if (input.platform === 'linux' && input.env.INVOCATION_ID && input.parentName === 'systemd') return 'systemd';
  return 'none';
}

/** The name of this process's parent on Linux (/proc/<ppid>/comm), or undefined where it can't be read. */
export function linuxParentName(ppid = process.ppid, read: (path: string) => string = path => readFileSync(path, 'utf8')): string | undefined {
  try { return read(`/proc/${ppid}/comm`).trim() || undefined; } catch { return undefined; }
}

/** Exponential backoff (seconds) for the `attempt`-th keeper crash restart (1 -> 5s, 2 -> 10s, ..., capped at maxSeconds). */
export function keeperBackoffSeconds(attempt: number, baseSeconds = KEEPER_BACKOFF.baseSeconds, maxSeconds = KEEPER_BACKOFF.maxSeconds): number {
  return Math.min(maxSeconds, baseSeconds * 2 ** Math.max(0, Math.floor(attempt) - 1));
}
/** Removes persisted keeper crash-loop state (after a clean stop or once the daemon has run stably). */
export function clearKeeperState(dir: string) {
  try { unlinkSync(join(dir, KEEPER_STATE)); } catch { /* None. */ }
}
function readKeeperCrashes(dir: string, now: number, windowMs: number): number[] {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, KEEPER_STATE), 'utf8')) as { crashes?: unknown };
    return Array.isArray(parsed?.crashes)
      ? parsed.crashes.filter((t): t is number => typeof t === 'number' && Number.isFinite(t) && t <= now && now - t < windowMs)
      : [];
  } catch { return []; }
}
export type KeeperRestartPlan =
  | { spawn: true; crashes: number; delaySeconds: number; circuitOpen: false }
  | { spawn: false; crashes: number; circuitOpen: true };
/**
 * Updates rapid-crash history for a detached daemon starting up and decides whether to arm a keeper and with what
 * exponential backoff. A daemon that ran stably (>= stableMs) or stopped cleanly resets the streak; reaching
 * `maxRapidCrashes` within `windowMs` trips the circuit breaker so a broken daemon cannot loop every 5 s forever.
 */
export function planKeeperRestart(
  dir: string,
  previous: { pid: number; startedAt: number; at: number; stoppedAt?: number } | undefined,
  options: { currentPid: number; askedToStop: boolean; now?: number; config?: typeof KEEPER_BACKOFF },
): KeeperRestartPlan {
  const now = options.now ?? Date.now(), config = options.config ?? KEEPER_BACKOFF;
  let crashes = readKeeperCrashes(dir, now, config.windowMs);
  if (previous && previous.pid !== options.currentPid) {
    if (previous.stoppedAt !== undefined || options.askedToStop) {
      crashes = [];
      clearKeeperState(dir);
    } else {
      const uptimeMs = Math.max(0, previous.at - previous.startedAt);
      if (uptimeMs >= config.stableMs || now - previous.at >= config.windowMs) {
        crashes = [];
        clearKeeperState(dir);
      } else {
        crashes = [...crashes, now];
        try { replaceFile(join(dir, KEEPER_STATE), JSON.stringify({ crashes })); } catch { /* Best effort. */ }
      }
    }
  }
  if (crashes.length >= config.maxRapidCrashes) {
    return { spawn: false, crashes: crashes.length, circuitOpen: true };
  }
  return { spawn: true, crashes: crashes.length, delaySeconds: keeperBackoffSeconds(crashes.length + 1, config.baseSeconds, config.maxSeconds), circuitOpen: false };
}

/**
 * The keeper for the daemon `pid`: once that process has ended, and a few seconds more, it does nothing if the daemon
 * was asked to stop (a stop request naming it, or its record saying it stopped) or another daemon's record has
 * replaced its own; otherwise it runs `start` (`daemon start`, which starts one only if none runs). Windows waits on
 * the process itself (Wait-Process holds it, so a reused pid can't fool it); elsewhere it looks every few seconds.
 */
export function keeperCommand(input: { platform: NodeJS.Platform; pid: number; dir: string; start: string[]; delaySeconds?: number;
  attempt?: number; systemRoot?: string }): { file: string; args: string[] } {
  const { pid, dir, start } = input, delay = input.delaySeconds ?? keeperBackoffSeconds(input.attempt ?? 1);
  const record = join(dir, DAEMON_RECORD), request = join(dir, DAEMON_STOP_REQUEST);
  if (input.platform === 'win32') {
    const quote = (text: string) => `'${text.replace(/['\u2018-\u201b]/g, q => q + q)}'`;
    const script = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      `Wait-Process -Id ${pid}`,
      `Start-Sleep -Seconds ${delay}`,
      `$asked = Get-Content -Raw -LiteralPath ${quote(request)} | ConvertFrom-Json`,
      `if ($asked.pid -eq ${pid}) { exit 0 }`,
      `$record = Get-Content -Raw -LiteralPath ${quote(record)} | ConvertFrom-Json`,
      `if ($record.pid -ne ${pid} -or $record.stoppedAt) { exit 0 }`,
      `& ${start.map(quote).join(' ')}`,
    ].join('\n');
    const powershell = join(input.systemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return { file: powershell, args: ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')] };
  }
  // Positional arguments, never spliced into the script: $1 the pid, $2 the record, $3 the stop request, then the command.
  const script = [
    'pid=$1 record=$2 request=$3; shift 3',
    'while kill -0 "$pid" 2>/dev/null; do sleep 5; done',
    `sleep ${delay}`,
    'grep -q "\\"pid\\":$pid[,}]" "$request" 2>/dev/null && exit 0',
    'grep -q "\\"pid\\":$pid[,}]" "$record" 2>/dev/null || exit 0',
    'grep -q \'"stoppedAt"\' "$record" && exit 0',
    'exec "$@"',
  ].join('\n');
  return { file: '/bin/sh', args: ['-c', script, 'meshrooms-keeper', String(pid), record, request, ...start] };
}
