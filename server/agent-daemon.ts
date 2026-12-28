/**
 * The machine's agent daemon (`meshrooms daemon`): one process per OS user that keeps every agent on the machine
 * connected. For every agent folder in the registry (agent-homes.json) and every room in it, it keeps the room's runner
 * alive, and for every room whose binding (watch.json) is on, it keeps the room's watcher (`watch-run`) alive. Hosting
 * (the default), it runs both in its own process (runner-host.ts: one host for runners, one for watchers); otherwise
 * they are the separate, detached processes they always were, which a daemon that restarts adopts rather than cutting
 * presence or a wake short. A wake is a process of its own either way, and outlives the watcher that started it. A
 * process it adopts on an older version than the launcher starts (a `daemon restart` onto a newer one), or one of its
 * own while it hosts them, is replaced once it is idle (see versionDue).
 *
 * While it runs it is their single owner: commands and watchers that would start or replace a runner or a watcher defer
 * to it (runnerOwner). Every start and stop still goes through the room's runner lock or watch lock and the same checks
 * as before (repairRunner, sameRun, killTree), so it never adds a second runner or watcher beside a live one.
 *
 * This file holds what doesn't touch processes: the supervisor's decisions (with injected deps), the daemon's files,
 * bounded logs and bindings. agent-cli.ts wires the real processes in.
 */
import { createHash } from 'node:crypto';
import { closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, truncateSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { compareVersions, isVersion } from '../src/browser/versions';
import { liveHold, readLease, type LiveDeps } from './agent-live';
import { agentHomesFile, DEFAULT_RUN_TIMEOUT_MINUTES, DSH_RISK_FLAG, hasActiveWakes, knownAgentHomes, recordAgentHome, WATCH_CONFIG, WATCH_STATE, WATCH_TIMING, type WatchConfig } from './agent-watch';
import { replaceFile } from './browser-agent';
import { terminalSafe } from './terminal-text';

/** Files in the daemon's folder (daemonDir). */
export const DAEMON_RECORD = 'daemon.json', DAEMON_LOCK = 'daemon.lock', DAEMON_LOG = 'daemon.log', DAEMON_OUT = 'daemon.out.log';
/** Files in a room's folder: the runner's and the watcher's stderr, and the marker `stop` leaves. */
export const RUNNER_LOG = 'runner.log', WATCHER_LOG = 'watcher.log', ROOM_STOPPED = 'stopped.json',
  /** Written when the daemon lets a room go (closed, or the agent removed): kept until a new connect rewrites room.json. */
  ROOM_RETIRED = 'retired.json';
/** What a watcher process is replaced with while the daemon hosts watchers, where a version would be (versionDue). */
const HOSTED = 'the daemon';
/** Each log is kept under this size, plus one older copy (`<log>.1`). */
export const LOG_LIMIT = 1_000_000;

/**
 * Whether the daemon hosts every room's runner in its own process (runner-host.ts) instead of starting one `run` process
 * per room: yes, unless `{ "hosted": false }` is in this file of the daemon's folder (`daemon hosting off` writes it),
 * read when the daemon starts. MESHROOMS_HOSTED_RUNNERS=1|0 decides instead, for tests and development (a daemon that
 * `daemon start` starts never sees it: bridgeEnv keeps MESHROOMS_* variables from it).
 */
export const HOSTED_RUNNERS_FILE = 'runners.json';
export function hostedRunnersEnabled(dir: string, env: Record<string, string | undefined> = process.env): boolean {
  const flag = env.MESHROOMS_HOSTED_RUNNERS?.trim().toLowerCase();
  if (flag) return ['1', 'true', 'on', 'yes'].includes(flag);
  return readRunnerSettings(dir).hosted !== false;
}
/**
 * Whether the runners the daemon hosts connect to each other in memory (browser/local-peer.ts) instead of over WebRTC:
 * yes, unless `"localPeers": false` is in HOSTED_RUNNERS_FILE (`daemon local-peers off` writes it), read when the daemon
 * starts. MESHROOMS_LOCAL_PEERS=1|0 decides instead, for tests and development, as MESHROOMS_HOSTED_RUNNERS does.
 */
export function localPeersEnabled(dir: string, env: Record<string, string | undefined> = process.env): boolean {
  const flag = env.MESHROOMS_LOCAL_PEERS?.trim().toLowerCase();
  if (flag) return ['1', 'true', 'on', 'yes'].includes(flag);
  return readRunnerSettings(dir).localPeers !== false;
}
/**
 * Whether the daemon also hosts every room's watcher (`watch-run`) in its own process: yes when it hosts the runners,
 * unless `"watchers": false` is in HOSTED_RUNNERS_FILE (`daemon hosted-watchers off` writes it), read when the daemon
 * starts. MESHROOMS_HOSTED_WATCHERS=1|0 decides instead, for tests and development, as MESHROOMS_HOSTED_RUNNERS does.
 * A daemon that starts a process for each runner starts one for each watcher too.
 */
export function hostedWatchersEnabled(dir: string, env: Record<string, string | undefined> = process.env): boolean {
  const flag = env.MESHROOMS_HOSTED_WATCHERS?.trim().toLowerCase();
  if (flag) return ['1', 'true', 'on', 'yes'].includes(flag);
  return readRunnerSettings(dir).watchers !== false;
}
/**
 * Whether the daemon waits for `listen --until-addressed` itself, for the launcher's light client (listen-client.ts), so
 * a live session's listener is a small process holding a request open instead of a whole bridge: yes, unless
 * `"listens": false` is in HOSTED_RUNNERS_FILE (`daemon served-listens off` writes it), read when the daemon starts.
 * MESHROOMS_SERVED_LISTENS=1|0 decides instead, for tests and development, as MESHROOMS_HOSTED_RUNNERS does. Off, a
 * client finds no daemon to serve it and runs the bridge as before.
 */
export function servedListensEnabled(dir: string, env: Record<string, string | undefined> = process.env): boolean {
  const flag = env.MESHROOMS_SERVED_LISTENS?.trim().toLowerCase();
  if (flag) return ['1', 'true', 'on', 'yes'].includes(flag);
  return readRunnerSettings(dir).listens !== false;
}
type RunnerSettings = { hosted?: boolean; localPeers?: boolean; watchers?: boolean; listens?: boolean };
function readRunnerSettings(dir: string): RunnerSettings {
  try {
    const value = JSON.parse(readFileSync(join(dir, HOSTED_RUNNERS_FILE), 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}
/** Sets some of HOSTED_RUNNERS_FILE's settings, keeping the others. */
export function writeRunnerSettings(dir: string, settings: RunnerSettings) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  replaceFile(join(dir, HOSTED_RUNNERS_FILE), JSON.stringify({ ...readRunnerSettings(dir), ...settings }));
}
export function writeHostedRunners(dir: string, hosted: boolean) { writeRunnerSettings(dir, { hosted }); }

/**
 * The daemon's folder: ~/.meshrooms/daemon, beside the registry it reads, so a test that moves the registry
 * (MESHROOMS_AGENT_REGISTRY) never sees or writes the real daemon's files. MESHROOMS_DAEMON_DIR overrides it.
 */
export function daemonDir(env: Record<string, string | undefined> = process.env, home = homedir()) {
  return env.MESHROOMS_DAEMON_DIR ? resolve(env.MESHROOMS_DAEMON_DIR) : join(dirname(agentHomesFile(home, env)), 'daemon');
}

/** The folder of the session ledgers (sessionLedger): beside the daemon's, in ~/.meshrooms, which no wake can write. */
export const locksDir = (env: Record<string, string | undefined> = process.env, home = homedir()) => join(dirname(daemonDir(env, home)), 'locks');
/**
 * Keeps a log under `limit`: once past it, its contents move to `<path>.1` (replacing the older copy) and it starts
 * empty. Copied and then emptied rather than renamed, so a process that holds it open as its stderr, in append mode,
 * keeps writing to it, at its new end, on Windows too. A link at either path is removed, never followed.
 */
export function rotateLog(path: string, limit = LOG_LIMIT) {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) { unlinkSync(path); return false; }
    if (stat.size <= limit) return false;
    try { if (!lstatSync(`${path}.1`).isFile()) unlinkSync(`${path}.1`); } catch { /* Not there yet. */ }
    copyFileSync(path, `${path}.1`);
    truncateSync(path, 0);
    return true;
  } catch { return false; }
}
/** Opens a log to append to, as the stdout and stderr of a process about to start; the caller closes it after the spawn. */
export function openProcessLog(path: string, limit = LOG_LIMIT) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  rotateLog(path, limit);
  return openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0), 0o600);
}
/** Runs `spawn` with a fresh descriptor for `path` and closes this process's copy afterwards: the child keeps its own. */
export function withProcessLog<T>(path: string, spawn: (fd: number | 'ignore') => T): T {
  let fd: number | undefined;
  try { fd = openProcessLog(path); } catch { /* A log that can't be opened must never keep the process from starting. */ }
  try { return spawn(fd ?? 'ignore'); } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* Already closed. */ } }
}

/**
 * Bun loads `.env` files from the folder it starts in into process.env. A command run in a project folder whose `.env`
 * someone else wrote must not hand those values to the long-lived processes it starts (a MESHROOMS_BIN_DIR there would
 * make them run another launcher). Every bridge process is started with --no-env-file and from a folder of its own, and
 * with this environment: the caller's, without any MESHROOMS_* override and without the values a `.env` file in `cwd`
 * put there (a variable the shell already had keeps its value, as Bun keeps it), plus `extra`, which the caller sets
 * explicitly (the daemon sets MESHROOMS_AGENT_HOME for each room).
 */
export const BUN_NO_ENV_FILE = '--no-env-file';
export function bridgeEnv(extra: Record<string, string> = {}, env: Record<string, string | undefined> = process.env, cwd = process.cwd()): Record<string, string> {
  const loaded = dotenvValues(cwd), out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || /^MESHROOMS_/i.test(key) || (loaded.has(key) && loaded.get(key) === value)) continue;
    out[key] = value;
  }
  return { ...out, ...extra };
}
/** The variables the `.env` files Bun autoloads from `cwd` set (.env, .env.local and .env.<NODE_ENV>, with .local). */
export function dotenvValues(cwd: string, mode = process.env.NODE_ENV ?? 'development') {
  const values = new Map<string, string>();
  for (const name of ['.env', `.env.${mode}`, '.env.local', `.env.${mode}.local`]) {
    let text: string; try { text = readFileSync(join(cwd, name), 'utf8'); } catch { continue; }
    for (const line of text.split(/\r?\n/)) {
      const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (!match) continue;
      const raw = match[2], quoted = /^(['"`])(.*)\1$/.exec(raw);
      values.set(match[1], quoted ? quoted[2] : raw.replace(/\s+#.*$/, ''));
    }
  }
  return values;
}

/** Why a binding is off when no one turned it off: written by the daemon's one-time migration of an older watch.json. */
export const LEGACY_OFF = 'from an earlier watch; run watch again to turn on';
/** Why a binding is off although watch.json says on: it changed after `watch` authorised it. */
export const UNTRUSTED_OFF = 'changed outside watch; run watch again';
/**
 * Why a DeepSeek Harness binding is off although watch.json says on: it was made before binding dsh needed the operator
 * to acknowledge that its wakes can read secrets (DSH_RISK_FLAG).
 */
export const DSH_UNACKNOWLEDGED_OFF = `DeepSeek Harness wakes can read the agent's key and your credentials; bind again with ${DSH_RISK_FLAG} to accept that`;
/**
 * Where `watch` records each binding it authorises: in the daemon's own folder, never in the room folder,
 * one file per room folder holding a digest of the whole binding. No wake can read or write there (it is in
 * ~/.meshrooms, which wakes may not read, and it isn't one of the folders a Codex wake may write).
 */
export const BINDING_RECORDS = 'bindings';
const foldDir = (dir: string) => process.platform === 'win32' ? resolve(dir).toLowerCase() : resolve(dir);
const bindingRecordPath = (roomDir: string, trustDir: string) =>
  join(trustDir, BINDING_RECORDS, `${createHash('sha256').update(foldDir(roomDir)).digest('hex').slice(0, 32)}.json`);
/** A digest of everything in a binding but whether it is on: the harness, its program, its command, session, folder, tools, caps. */
export function bindingDigest(config: Record<string, unknown>) {
  const { enabled: _, offReason: __, ...rest } = config;
  const canonical = JSON.stringify(Object.keys(rest).sort().map(key => [key, rest[key]]));
  return createHash('sha256').update(canonical).digest('hex');
}
/** Records that the operator authorised this binding (only `watch` does). */
export function authorizeBinding(roomDir: string, config: Record<string, unknown>, trustDir = daemonDir()) {
  mkdirSync(join(trustDir, BINDING_RECORDS), { recursive: true, mode: 0o700 });
  replaceFile(bindingRecordPath(roomDir, trustDir), JSON.stringify({ roomDir: resolve(roomDir), digest: bindingDigest(config), at: Date.now() }));
}
/**
 * A room's binding, as the daemon and the watcher both read it (one parser, so they never disagree): its watch.json,
 * whether wakes are on, and a stamp of everything else in it (a change restarts the watcher). Wakes are on only when
 * the file says `enabled: true` and it is exactly what `watch` authorised (authorizeBinding): fail closed.
 * A file changed outside it, a command or program planted in it say, stays off as `untrusted`. A file from before
 * `enabled` (`legacy`) is off until the daemon migrates it (see migrateLegacyBinding). `config`: the file as read, which
 * is what a watcher runs.
 */
export type Binding = { enabled: boolean; stamp: string; legacy?: boolean; untrusted?: boolean; offReason?: string; harness?: string; session?: string;
  config: WatchConfig };
export function readBinding(roomDir: string, trustDir = daemonDir()): Binding | undefined {
  let config: Record<string, unknown>;
  try { config = JSON.parse(readFileSync(join(roomDir, WATCH_CONFIG), 'utf8')); } catch { return undefined; }
  if (!config || typeof config !== 'object' || Array.isArray(config)) return undefined;
  const digest = bindingDigest(config), { enabled, offReason } = config;
  let record: { roomDir?: unknown; digest?: unknown } | undefined;
  try { record = JSON.parse(readFileSync(bindingRecordPath(roomDir, trustDir), 'utf8')); } catch { /* Never authorised. */ }
  const trusted = record?.digest === digest && typeof record.roomDir === 'string' && foldDir(record.roomDir) === foldDir(roomDir);
  // A DeepSeek Harness binding runs only with the operator's acknowledgement of its unconfined reads in the authorised
  // binding itself: one from before the flag lacks it, so its digest never matches a binding that has it, and it stays off.
  const unacknowledged = config.harness === 'dsh' && config.unconfinedReads !== true;
  return { enabled: enabled === true && trusted && !unacknowledged, stamp: digest.slice(0, 16), config: config as WatchConfig,
    ...(enabled === undefined ? { legacy: true } : {}),
    ...(enabled === true && !trusted ? { untrusted: true, offReason: UNTRUSTED_OFF }
      : enabled === true && unacknowledged ? { offReason: DSH_UNACKNOWLEDGED_OFF }
        : enabled !== true && typeof offReason === 'string' ? { offReason } : {}),
    ...(typeof config.harness === 'string' ? { harness: config.harness } : {}), ...(typeof config.session === 'string' ? { session: config.session } : {}) };
}
/**
 * Why a watcher running the binding stamped `stamp` must stop, if it must: its binding is off (turned off, untrusted)
 * or no longer the one it runs. The watcher asks before every wake, by the same reading as the daemon (readBinding).
 */
export function bindingFence(roomDir: string, stamp: string, trustDir = daemonDir()) {
  return (): string | undefined => {
    const now = readBinding(roomDir, trustDir);
    return !now?.enabled ? `wakes are off${now?.offReason ? ` (${now.offReason})` : ''}` : now.stamp !== stamp ? 'the binding changed' : undefined;
  };
}
/**
 * Turns wakes off in watch.json, keeping the rest, and revokes what `watch` authorised (authorizeBinding), so someone
 * who can edit watch.json but not the daemon's folder can't turn wakes back on by flipping `enabled`. False when there
 * is no binding to change. Only `watch` turns wakes on.
 */
export function disableBinding(roomDir: string, offReason?: string, trustDir = daemonDir()) {
  const path = join(roomDir, WATCH_CONFIG);
  let config: Record<string, unknown> | undefined;
  try { config = JSON.parse(readFileSync(path, 'utf8')); } catch { /* No binding; a record of one is still revoked. */ }
  if (!config || typeof config !== 'object' || Array.isArray(config)) config = undefined;
  else if (config.enabled !== false || config.offReason !== offReason) {
    const { offReason: _, ...rest } = config;
    replaceFile(path, JSON.stringify({ ...rest, enabled: false, ...(offReason ? { offReason } : {}) }, null, 2));
  }
  rmSync(bindingRecordPath(roomDir, trustDir), { force: true });
  return !!config;
}
/**
 * The one-time migration of a watch.json from before `enabled`: turned off with LEGACY_OFF, whether or not its watcher
 * still runs. No earlier bridge recorded what its operator authorised, so its file can't be told apart from one someone
 * else wrote. The daemon then stops a watcher that runs it, and the operator runs `watch` again to turn wakes back on.
 */
export function migrateLegacyBinding(roomDir: string, trustDir = daemonDir()): 'off' | undefined {
  let config: Record<string, unknown>;
  try { config = JSON.parse(readFileSync(join(roomDir, WATCH_CONFIG), 'utf8')); } catch { return undefined; }
  if (!config || typeof config !== 'object' || config.enabled !== undefined) return undefined;
  return disableBinding(roomDir, LEGACY_OFF, trustDir) ? 'off' : undefined;
}

/**
 * The version a room's runner or watcher recorded when it started: runner.json (which whoever starts a runner writes)
 * for the runner, watch-state.json (which the watcher writes as it starts) for the watcher, each only while it names
 * `pid`. `recorded: false` when no record names that process (another process's, or none); `version` is left out when
 * the record names it without a version (a bridge from before versions were recorded, or something unreadable).
 */
export function recordedVersion(roomDir: string, what: 'runner' | 'watcher', pid: number): { recorded: boolean; version?: string } {
  let record: { pid?: unknown; version?: unknown } | undefined;
  try { record = JSON.parse(readFileSync(join(roomDir, what === 'runner' ? 'runner.json' : WATCH_STATE), 'utf8')); } catch { return { recorded: false }; }
  if (!record || typeof record !== 'object' || record.pid !== pid) return { recorded: false };
  return { recorded: true, ...(isVersion(record.version) ? { version: record.version } : {}) };
}
/** Items queued to send younger than this hold a runner's replacement back; an older one is stuck, and stays queued across it. */
export const OUTBOX_HOLD_MS = 10 * 60_000;
/**
 * Why replacing the room's runner or watcher with the launcher's version would cut work short now, or undefined when it
 * is idle. Read from the room's files, with no process lookup but whether a pid runs (and the lease's own identity check
 * for a listener whose heartbeat is late).
 * - Both wait while a headless wake runs: the lease says `headless` (it holds no longer than the wake's own deadline).
 * - The watcher also waits while its state has a wake between dispatch and end (an offer, or a run), for at most the
 *   binding's run timeout and its grace: a wake is bounded by that. It is not held by a live session: it wakes nothing
 *   then, and the lease and any work a listener returned stay in the room folder for the watcher that follows.
 * - The runner also waits while a live listener is attached or in its pickup window (the live session uses it), and while
 *   items wait in its outbox, for OUTBOX_HOLD_MS after the newest at most.
 */
export function replacementWait(roomDir: string, what: 'runner' | 'watcher', live: Pick<LiveDeps, 'now' | 'alive' | 'verify' | 'lastActed'>): string | undefined {
  const now = live.now(), hold = liveHold(readLease(roomDir), live);
  if (hold === 'headless') return 'a wake is running';
  if (what === 'watcher') {
    const read = (name: string) => { try { return JSON.parse(readFileSync(join(roomDir, name), 'utf8')); } catch { return undefined; } };
    const state = read(WATCH_STATE), minutes = read(WATCH_CONFIG)?.runTimeoutMinutes;
    const limit = (typeof minutes === 'number' && minutes > 0 ? Math.min(minutes, 240) : DEFAULT_RUN_TIMEOUT_MINUTES) * 60_000 + WATCH_TIMING.orphanGraceMs;
    const recent = (at: unknown) => typeof at === 'number' && now - at < limit;
    const run = state?.activeRun;
    if (recent(state?.offer?.at) || (recent(run?.startedAt) && Number.isSafeInteger(run.pid) && live.alive(run.pid))) return 'a wake is running';
    return undefined;
  }
  if (hold === 'attached') return 'a live session is attached';
  if (hold === 'pickup') return "a live session's pickup window is open";
  let queued: string[] = [];
  try { queued = readdirSync(join(roomDir, 'outbox')).filter(name => name.endsWith('.json')); } catch { /* Nothing queued. */ }
  const fresh = queued.some(name => { try { return now - lstatSync(join(roomDir, 'outbox', name)).mtimeMs < OUTBOX_HOLD_MS; } catch { return false; } });
  return fresh ? 'messages are queued to send' : undefined;
}
/** Thrown by the stop of a replacement for the launcher's version that found the process busy again: nothing was signalled. */
export class ReplacementDeferred extends Error {}
/**
 * The last step of a replacement for the launcher's version: under the live lease lock the room is checked once more
 * (replacementWait), and only if it is still idle does `send` signal the process, with nothing awaited in between. A
 * live listener attaches, hands back work and a headless wake begins only under that same lock (attachLive, pickupLive,
 * beginHeadless), so none of them can start between this check and the signal. Throws ReplacementDeferred, having sent
 * nothing, when the room is busy or the lock is held: the replacement is tried again once it is idle.
 */
export function signalIfIdle<T>(roomDir: string, what: 'runner' | 'watcher', live: Pick<LiveDeps, 'now' | 'alive' | 'verify' | 'lastActed' | 'lock'>, send: () => T): T {
  const outcome = live.lock(() => { const why = replacementWait(roomDir, what, live); return why !== undefined ? { why } : { sent: send() }; });
  if (outcome === 'busy') throw new ReplacementDeferred('the live session lock is held');
  if ('why' in outcome) throw new ReplacementDeferred(outcome.why);
  return outcome.sent;
}


export const DAEMON_TIMING = {
  /** How often every room is looked at: only its files, which is cheap. */
  tickMs: 2_000,
  /** How often a room's runner and watcher are looked up as processes (slow on Windows: one PowerShell each). */
  fullCheckMs: 60_000,
  /** At most this many of those unhurried lookups per tick, so many rooms don't stall one tick. */
  lookupsPerTick: 2,
  /** A runner whose proof says it stopped or is stuck is looked into at once, then at most this often until that is fixed. */
  troubleRecheckMs: 20_000,
  /** A process that ran this long before it exited counts as having worked: its restart backoff starts over. */
  stableMs: 120_000,
  /** The first restart after a failure waits this long, doubling with each failure in a row up to restartMaxMs. */
  restartBaseMs: 2_000, restartMaxMs: 5 * 60_000,
  /** The room service must say this long that the agent is no longer in the room before the daemon lets the room go. */
  removedGraceMs: 60_000,
  /**
   * A room missing this long from what the daemon reads (its folder deleted, its agent folder out of the registry) is let
   * go and its processes stopped. A read that fails for a moment (a file locked by a scan, a drive waking up) makes every
   * room look missing at once: they are only left unsupervised until they show again, never stopped for it.
   */
  missingGraceMs: 60_000,
};
export type DaemonTiming = typeof DAEMON_TIMING;
/** How many times the daemon tries to replace a process for the launcher's version before it leaves it (see versionDue). */
export const MAX_UPGRADE_TRIES = 3;
/** How long to wait before starting a process again after `failures` failures in a row. */
export const restartDelay = (failures: number, timing: Pick<DaemonTiming, 'restartBaseMs' | 'restartMaxMs'> = DAEMON_TIMING) =>
  Math.min(timing.restartMaxMs, timing.restartBaseMs * 2 ** Math.max(0, failures - 1));

/** `person`: a room of the machine's person device (person.ts), whose runner is `person-run`, not an agent's. */
export type RoomRef = { home: string; roomId: string; dir: string; person?: boolean; scoped?: boolean;
  /** A desktop selection can be released or lose its proof during a slow pass. Never serialized. */
  current?: () => boolean };
/** A process the daemon started and still holds: `exit` is filled in when it ends, so no process lookup is needed. */
/**
 * `hosted`: a runner that runs inside the daemon (runner-host.ts), known by the daemon's own pid. Nothing outside the
 * daemon can stop it, so the supervisor stops it itself when its room is stopped, closed or let go.
 */
export type Handle = { pid: number; hosted?: boolean; exit?: { at: number; code: number | null; signal?: string | null } };
/** What a room's files say, read every tick (no process lookups). */
export type RoomLook = {
  /** Changes when room.json is written again: a new connect brings a room the daemon let go back. */
  stamp: string;
  closed?: { at: number; reason: string };
  /** The runner has heard since then that the agent is no longer in the room (only from a runner started since `since`). */
  removedSince?: number;
  /** `stop` stopped the room: the daemon leaves it alone until a command uses it again. */
  stopped: boolean;
  /** The daemon let the room go before (retired.json for this same room.json), so a restarted daemon never brings it back. */
  retired?: { state: 'closed' | 'removed'; reason: string };
  /** The runner's proof of life says it stopped or is stuck (runnerTrouble), counted from `since`. */
  trouble?: 'stopped' | 'stuck';
  binding?: Omit<Binding, 'config'>;
};
export type RepairOutcome = { outcome: string; pid?: number };
/** What became of a process of a room the daemon let go: stopped, none was running, or one it couldn't prove was the room's. */
export type Released = 'stopped' | 'none' | 'unconfirmed';
/** Thrown by a start that found, under its lock, that the room no longer wants the process (stopped or closed meanwhile). */
export class StartSkipped extends Error {}
/** Thrown by a look that could only be answered now by a lookup that holds the daemon still: looked at again next tick. */
export class LookLater extends Error {}
/** What the supervisor needs from the world; agent-cli.ts wires the real files and processes, tests wire fakes. */
export type SupervisorDeps = {
  now(): number;
  homes(): string[];
  rooms(home: string): RoomRef[];
  additional?(homes: string[]): Promise<RoomRef[]>;
  look(room: RoomRef, since: number): RoomLook;
  /**
   * repairRunner for the room, with the daemon as the owner; `onStart` receives a runner it starts. A runner that runs
   * another version than the launcher starts is replaced only when `replaceOutdated` says so for its pid (see versionDue),
   * and its stop signals it only if it is still idle then (signalIfIdle; ReplacementDeferred otherwise).
   */
  repairRunner(room: RoomRef, broken: boolean, onStart: (handle: Handle) => void, replaceOutdated?: (pid: number) => boolean): Promise<RepairOutcome>;
  /** Stops the room's runner (only one its command line proves), under the runner lock. */
  stopRunner(room: RoomRef): Promise<boolean>;
  /**
   * Stops what the daemon ran for a room it no longer supervises (its folder is gone, or its agent folder left the
   * registry): the runner and the watcher it knew, each only once proved to be that room's. Left alone, they ran on
   * with nothing looking after them, for good: a runner polling a room service no agent folder names any more.
   */
  release(room: RoomRef, known: { runnerPid?: number; watcher?: { pid: number; handle?: Handle } }): Promise<{ runner: Released; watcher: Released }>;
  /** Records that the room was let go (retired.json), tied to the room.json it was let go with. */
  retire(room: RoomRef, record: { state: 'closed' | 'removed'; reason: string; stamp: string }): void;
  /** Migrates a watch.json from before `enabled` once (migrateLegacyBinding, under the watch lock). */
  migrateBinding(room: RoomRef): 'off' | undefined;
  /**
   * The live watcher's pid, by a process lookup; 'unknown' when the process its pid file names lives but the lookup
   * couldn't say what it is (it timed out, say), so the daemon starts no second watcher on a guess.
   */
  findWatcher(room: RoomRef): number | 'unknown' | undefined;
  /**
   * Under the watch lock: adopts a watcher that runs, or starts one if the binding is still on. Undefined when the binding
   * went off meanwhile or another process holds the lock.
   */
  startWatcher(room: RoomRef): Promise<{ pid: number; handle?: Handle; stamp?: string } | undefined>;
  /**
   * Stops the watcher. `forVersion`: a replacement for the launcher's version, which signals it only if it is still idle
   * then (signalIfIdle) and otherwise throws ReplacementDeferred, having stopped nothing.
   */
  stopWatcher(room: RoomRef, pid: number, handle?: Handle, forVersion?: boolean): Promise<void>;
  /** The version the launcher starts now; undefined from source, and then no process is replaced for its version. */
  launcherVersion?(): string | undefined;
  /**
   * Whether the room's live watcher `pid` is a process of its own while the daemon hosts watchers: it is replaced by one
   * the daemon hosts, as a watcher on an older version is (versionDue: once idle, once per daemon).
   */
  watcherToHost?(room: RoomRef, pid: number, handle?: Handle): boolean;
  /** What the room's live runner or watcher (`pid`) recorded as its version (recordedVersion). */
  runningVersion?(room: RoomRef, what: 'runner' | 'watcher', pid: number): { recorded: boolean; version?: string };
  /** Why replacing the room's runner or watcher now would cut work short (replacementWait); undefined when it is idle. */
  busy?(room: RoomRef, what: 'runner' | 'watcher'): string | undefined;
  rotateLogs(room: RoomRef): void;
  log(line: string): void;
  /** Publish discovery and final status, with additional heartbeats on slow passes. */
  heartbeat(rooms: DaemonRoom[]): void;
  /** Whether the daemon has been asked to stop: cuts a multi-room tick short between rooms so shutdown stays inside grace. */
  stopping?(): boolean;
  /**
   * Whether any supervised room currently has an active wake across hosted or unhosted watchers. Defaults to checking
   * `deps.busy(room, 'watcher')` when provided, or reading room watch/lease files via `hasActiveWakes`.
   */
  hasActiveWakes?(rooms: readonly RoomRef[]): boolean;
  /**
   * Optional idle-window hook called at the end of a tick when zero wakes are active across all supervised rooms and the
   * daemon is not stopping. Used by standalone bridge auto-update (bridge-auto-update.ts).
   */
  onIdleWindow?(context: { rooms: readonly RoomRef[]; now: number }): Promise<void> | void;
};

export type RoomState = 'starting' | 'supervised' | 'stopped' | 'closed' | 'removed';
type Proc = {
  pid?: number; handle?: Handle; startedAt?: number; seen?: boolean;
  /** Failures in a row (exits before stableMs, failed starts), and the restarts this daemon made. */
  failures: number; restarts: number; lastRestartAt?: number; backoffUntil?: number;
  lastExit?: { at: number; code: number | null; signal?: string | null; ranMs?: number };
  /** The binding the watcher was started with; a watcher that runs another one is restarted. */
  stamp?: string; lookedAt?: number;
  /** The last lookup couldn't tell whether a watcher runs: none is started until one can. */
  unsure?: boolean;
  /** It ended (or must be replaced): start it again as soon as its backoff allows, without waiting for the next look. */
  restartDue?: boolean;
  /** The version the live process recorded (null: none it can be told by). */
  version?: string | null;
  /** It runs another version than the launcher: waiting to be replaced, newer (left), or no longer tried (given up). */
  lag?: { to: string; state: 'waiting' | 'newer' | 'given-up'; waitingFor?: string; since: number };
  /**
   * Replacements for the launcher's version `to`: tried `tries` times (the next not before `nextAt`), `done` once one
   * started a new process. Never more than once done, nor more than MAX_UPGRADE_TRIES tried: no restart loop.
   */
  upgrade?: { to: string; tries: number; nextAt: number; done?: boolean };
};
type Supervised = { ref: RoomRef; state: RoomState; reason?: string; dropStamp?: string; since: number; lastFull: number; runner: Proc; watcher: Proc;
  wakes: DaemonRoom['watcher']['wakes'];
  /** Since when it has been missing from what the daemon reads (see missingGraceMs); not supervised meanwhile. */
  missingSince?: number };
/**
 * A process that runs another version than the launcher starts (`to`): `waiting` to be replaced once it is idle
 * (`waitingFor` says on what), `newer` than the launcher (left as it is), or `given-up`: replaced once for this version
 * and still on another one (or MAX_UPGRADE_TRIES tries started nothing), so not replaced again until the daemon restarts.
 */
export type Replacement = { to: string; state: 'waiting' | 'newer' | 'given-up'; waitingFor?: string; since: string };
export type ProcStatus = { pid: number | null; restarts: number; lastRestartAt: string | null; lastExit: { at: string; code: number | null; signal?: string | null; ranSeconds?: number } | null;
  nextStartAt: string | null; log: string;
  /** The version it recorded when it started, when the daemon can tell. */
  version?: string | null; replacement?: Replacement };
/** One room as `daemon status` reports it. */
export type DaemonRoom = { roomId: string; home: string; scoped?: boolean; state: RoomState; reason?: string; runner: ProcStatus; watcher: ProcStatus & { wakes: 'on' | 'off' | 'unbound' } };

const iso = (at: number | undefined) => at === undefined ? null : new Date(at).toISOString();
const seconds = (ms: number) => `${Math.round(ms / 1000)} s`;
/** A runner the daemon hosts and that hasn't ended. */
const hostedLive = (p: { handle?: Handle }) => !!p.handle?.hosted && !p.handle.exit;
const foldKey = (dir: string) => process.platform === 'win32' ? resolve(dir).toLowerCase() : resolve(dir);

/**
 * The supervisor. Each tick looks at every room's files; a room's runner gets a full check (repairRunner, with its
 * process lookups) when its proof of life says it stopped or is stuck, when a runner the daemon holds exited, when the
 * room is new, and otherwise once every fullCheckMs. A process that keeps exiting is started again with a backoff that
 * doubles up to restartMaxMs, and every restart is recorded in the status. A closed room, or one whose agent was removed,
 * is let go and reported, never restarted; a room `stop` stopped is left alone until a command uses it again.
 */
export function createSupervisor(deps: SupervisorDeps, timing: DaemonTiming = DAEMON_TIMING) {
  const rooms = new Map<string, Supervised>();
  const proc = (): Proc => ({ failures: 0, restarts: 0 });
  // Reasons the room service gave (a closed room's) and error messages go into the log as they came: one line each, and
  // nothing in them can steer the terminal it is read in.
  const log = (line: string) => deps.log(terminalSafe(line).replace(/[\n\u2028\u2029]+/g, ' '));
  const say = (room: Supervised, line: string) => log(`room ${room.ref.roomId}: ${line}`);
  /** A process it held ended: recorded, and its next start put off by the backoff. */
  const ended = (room: Supervised, what: 'runner' | 'watcher', p: Proc) => {
    const exit = p.handle!.exit!, ranMs = p.startedAt === undefined ? undefined : Math.max(0, exit.at - p.startedAt);
    p.failures = ranMs !== undefined && ranMs >= timing.stableMs ? 1 : p.failures + 1;
    p.backoffUntil = exit.at + restartDelay(p.failures, timing);
    p.lastExit = { ...exit, ...(ranMs !== undefined ? { ranMs } : {}) };
    say(room, `the ${what} (pid ${p.handle!.pid}) exited (${exit.code ?? exit.signal ?? 'unknown'}) after ${seconds(ranMs ?? 0)}; `
      + `the next start waits until ${new Date(p.backoffUntil).toISOString()}`);
    p.handle = undefined; p.pid = undefined; p.restartDue = true; p.version = undefined; p.lag = undefined;
  };
  const failed = (room: Supervised, what: string, p: Proc, error: unknown, now: number) => {
    p.failures++; p.backoffUntil = now + restartDelay(p.failures, timing); p.restartDue = true;
    say(room, `couldn't start the ${what}: ${error instanceof Error ? error.message : String(error)}; trying again after ${seconds(p.backoffUntil - now)}`);
  };
  /** Forgets the processes of a room it lets go or that `stop` stopped, without counting their end as a failure. */
  const forget = (p: Proc) => { p.handle = undefined; p.pid = undefined; p.stamp = undefined; p.lookedAt = undefined; p.unsure = undefined; p.failures = 0; p.backoffUntil = undefined; p.restartDue = false;
    p.version = undefined; p.lag = undefined; };
  /**
   * Whether the room's live runner or watcher (`pid`) is to be replaced now because it runs an older version than the
   * launcher starts (what `daemon restart` moved the daemon to). Never a downgrade: one newer than the launcher is left
   * and logged. One whose version can't be told is replaced only when that can't loop: a runner (the daemon records the
   * version of the runner it starts itself) or a watcher whose own record names it without a version; a watcher no record
   * names (it may not have written one yet) is left. Each is replaced at most once per launcher version (this daemon
   * starts every replacement from the same launcher): one that still runs another version afterwards is left and logged.
   * A replacement that started nothing (the old process couldn't be confirmed and stopped, a lock was held) is tried
   * again after fullCheckMs times the tries so far, MAX_UPGRADE_TRIES times at most. Not while that would cut work short
   * (deps.busy): it waits, says so once, and is replaced at the first look it is idle.
   */
  function versionDue(room: Supervised, what: 'runner' | 'watcher', p: Proc, pid: number, now: number) {
    const seen = deps.runningVersion?.(room.ref, what, pid);
    // A watcher process while the daemon hosts watchers: moved into the daemon, by the same steps as an upgrade.
    const toHost = what === 'watcher' && !!deps.watcherToHost?.(room.ref, pid, p.handle);
    const launcher = toHost ? HOSTED : deps.launcherVersion?.();
    p.version = seen?.version ?? null;
    const behind = toHost || (!!launcher && isVersion(launcher) && !!seen && seen.version !== launcher && (seen.recorded || what === 'runner'));
    if (!behind || !launcher) { p.lag = undefined; return false; }
    const from = toHost ? 'a process of its own' : seen?.version ?? 'an unrecorded version';
    // Logged when it changes, not every tick.
    const lag = (state: 'waiting' | 'newer' | 'given-up', waitingFor?: string) => {
      const changed = p.lag?.state !== state || p.lag.waitingFor !== waitingFor || p.lag.to !== launcher;
      p.lag = { to: launcher!, state, ...(waitingFor ? { waitingFor } : {}), since: p.lag?.since ?? now };
      return changed;
    };
    if (!toHost && seen?.version && compareVersions(seen.version, launcher!) > 0) {
      if (lag('newer')) say(room, `the ${what} (pid ${pid}) runs ${from}, newer than the launcher's ${launcher}: left as it is`);
      return false;
    }
    const tried = p.upgrade?.to === launcher ? p.upgrade : undefined;
    if (tried && (tried.done || tried.tries >= MAX_UPGRADE_TRIES)) {
      if (lag('given-up')) say(room, toHost ? `the watcher process (pid ${pid}) still runs after ${tried.done ? 'it was replaced' : `${tried.tries} tries`} `
        + 'to move it into the daemon: not tried again until the daemon restarts'
        : `the ${what} (pid ${pid}) still runs ${from} after ${tried.done ? 'it was replaced' : `${tried.tries} tries to replace it`} with ${launcher}: `
        + 'not replaced again until the daemon restarts');
      return false;
    }
    const wait = deps.busy?.(room.ref, what) ?? (tried && now < tried.nextAt ? `the next try at ${new Date(tried.nextAt).toISOString()}` : undefined);
    if (wait) {
      if (lag('waiting', wait)) say(room, toHost ? `the watcher process (pid ${pid}) waits to move into the daemon until it is idle (${wait})`
        : `the ${what} (pid ${pid}) on ${from} waits to be replaced with ${launcher} until it is idle (${wait})`);
      return false;
    }
    const tries = (tried?.tries ?? 0) + 1;
    p.upgrade = { to: launcher!, tries, nextAt: now + timing.fullCheckMs * tries }; p.lag = undefined;
    say(room, toHost ? `the watcher process (pid ${pid}) -> moving it into the daemon` : `${what} on ${from} -> restarting on ${launcher}`);
    return true;
  }
  /** A replacement whose stop found the process busy again (ReplacementDeferred): nothing stopped, the try not counted. */
  function deferred(room: Supervised, what: 'runner' | 'watcher', p: Proc, reason: string, now: number) {
    if (!p.upgrade) return;
    p.upgrade.tries--; p.upgrade.nextAt = now;
    p.lag = { to: p.upgrade.to, state: 'waiting', waitingFor: reason, since: now };
    say(room, `the ${what} became busy before it was stopped (${reason}): not replaced now; tried again once it is idle`);
  }
  async function stopWatcherOf(room: Supervised, look: RoomLook) {
    const p = room.watcher, found = p.handle?.pid ?? p.pid ?? (look.binding ? deps.findWatcher(room.ref) : undefined), pid = found === 'unknown' ? undefined : found;
    if (pid !== undefined) { await deps.stopWatcher(room.ref, pid, p.handle); say(room, `stopped the watcher (pid ${pid})`); }
    forget(p);
  }
  async function letGo(room: Supervised, state: 'closed' | 'removed', reason: string, look: RoomLook) {
    if (room.state === state) return;
    room.state = state; room.reason = reason; room.dropStamp = look.stamp;
    say(room, `${reason}: no longer kept running`);
    try { deps.retire(room.ref, { state, reason, stamp: look.stamp }); } catch (error) { say(room, `couldn't record that: ${error instanceof Error ? error.message : String(error)}`); }
    await stopWatcherOf(room, look);
    // A closed room's runner has stopped by itself; a removed agent's runner would poll a room that won't have it forever.
    // One the daemon hosts is stopped either way: only the daemon can, and it must not outlive its room in the daemon.
    if ((state === 'removed' || hostedLive(room.runner)) && !await deps.stopRunner(room.ref)) say(room, "the runner couldn't be confirmed and stopped; it is left as it is");
    forget(room.runner);
  }

  /**
   * A room it no longer supervises: the runner and watcher it knew there are stopped (deps.release proves each is the
   * room's). One it let go already (closed, removed) or that `stop` stopped has nothing of the daemon's left running.
   */
  async function release(room: Supervised) {
    if (room.state === 'closed' || room.state === 'removed' || room.state === 'stopped') return;
    // A process it held that has exited is nobody's to stop: its pid may be another program's by now.
    const live = (p: Proc) => p.handle ? (p.handle.exit ? undefined : p.handle.pid) : p.pid;
    const runnerPid = live(room.runner), watcherPid = live(room.watcher);
    const watcherHandle = room.watcher.handle && !room.watcher.handle.exit ? room.watcher.handle : undefined;
    try {
      const done = await deps.release(room.ref, { ...(runnerPid !== undefined ? { runnerPid } : {}),
        ...(watcherPid !== undefined ? { watcher: { pid: watcherPid, ...(watcherHandle ? { handle: watcherHandle } : {}) } } : {}) });
      if (done.runner === 'stopped') say(room, 'stopped its runner');
      if (done.watcher === 'stopped') say(room, 'stopped its watcher');
      for (const what of ['runner', 'watcher'] as const) {
        if (done[what] === 'unconfirmed') say(room, `its ${what} couldn't be confirmed as the room's and stopped; it is left as it is`);
      }
    } catch (error) { say(room, `couldn't stop what ran for it: ${error instanceof Error ? error.message : String(error)}`); }
  }

  async function runner(room: Supervised, look: RoomLook, now: number, lookup: () => boolean) {
    const p = room.runner;
    if (p.handle?.exit) ended(room, 'runner', p);
    // A proof that says stopped or stuck is looked into at once, but not again before troubleRecheckMs: a repair that
    // couldn't be done (repairRunner's own backoff, a runner it can't confirm) mustn't be retried every tick.
    const urgent = room.lastFull === 0 || !!p.restartDue || (look.trouble !== undefined && now - room.lastFull >= timing.troubleRecheckMs);
    if (p.backoffUntil !== undefined && now < p.backoffUntil) return;
    if (!urgent && !(now - room.lastFull >= timing.fullCheckMs && lookup())) return;
    room.lastFull = now; p.restartDue = false; p.backoffUntil = undefined;
    // Asked before the runner lock and again under it: decided once per pid and check.
    let decided: { pid: number; replace: boolean } | undefined;
    const replaceOutdated = (pid: number) => (decided?.pid === pid ? decided : decided = { pid, replace: versionDue(room, 'runner', p, pid, now) }).replace;
    try {
      const repair = await deps.repairRunner(room.ref, look.trouble !== undefined, handle => {
        p.handle = handle; p.pid = handle.pid; p.startedAt = deps.now(); room.since = p.startedAt;
      }, replaceOutdated);
      // What the runner it has now recorded; one that runs the launcher's version has nothing waiting.
      const live = repair.pid ?? p.handle?.pid ?? p.pid;
      if (live !== undefined && decided?.pid !== live) { p.version = deps.runningVersion?.(room.ref, 'runner', live).version ?? null; p.lag = undefined; }
      if (['started', 'restarted', 'replaced'].includes(repair.outcome)) {
        if (decided?.replace && p.upgrade) p.upgrade.done = true;
        if (p.seen) { p.restarts++; p.lastRestartAt = now; }
        say(room, `${repair.outcome === 'started' ? 'started' : 'replaced'} the runner (pid ${repair.pid ?? 'unknown'})`);
      } else if (repair.outcome === 'kept' && repair.pid !== undefined && p.handle?.pid !== repair.pid) {
        // A runner something else started (before the daemon, or a bridge from before it): adopted, never replaced for that.
        p.handle = undefined; p.pid = repair.pid;
      } else if (!['kept', 'started', 'restarted', 'replaced'].includes(repair.outcome)) {
        // Needed a repair it couldn't make now (repairRunner logged why): looked at again at the unhurried pace.
        p.backoffUntil = now + (repair.outcome === 'busy' ? restartDelay(1, timing) : timing.fullCheckMs);
      }
      p.seen = true;
    } catch (error) {
      if (error instanceof ReplacementDeferred) { deferred(room, 'runner', p, error.message, now); return; }
      if (error instanceof StartSkipped) return;
      // Put off for the process table's next read (one began as it was put off): looked at again next tick.
      if (error instanceof LookLater) { p.restartDue = true; return; }
      failed(room, 'runner', p, error, now);
    }
  }

  async function watcher(room: Supervised, look: RoomLook, now: number, lookup: () => boolean) {
    const p = room.watcher, binding = look.binding, want = !!binding?.enabled;
    if (p.handle?.exit) ended(room, 'watcher', p);
    // A watcher it didn't start (adopted) is known only by a lookup: looked at once, then at the unhurried pace (sooner
    // after a lookup that couldn't tell).
    if (!p.handle && binding && (p.lookedAt === undefined || (now - p.lookedAt >= (p.unsure ? timing.troubleRecheckMs : timing.fullCheckMs) && lookup()))) {
      const before = p.pid, found = deps.findWatcher(room.ref);
      p.lookedAt = now;
      if (found === 'unknown') {
        if (!p.unsure && want) say(room, "couldn't tell whether the watcher runs (the process lookup failed): no watcher is started until it can");
        p.unsure = true;
      } else {
        p.unsure = false; p.pid = found;
        if (p.pid !== undefined && p.pid !== before) { p.stamp = binding.stamp; p.seen = true; }
      }
    }
    const alive = !!p.handle || p.pid !== undefined;
    if (!want) {
      if (alive) { const pid = (p.handle?.pid ?? p.pid)!; await deps.stopWatcher(room.ref, pid, p.handle); say(room, `wakes are off: the watcher (pid ${pid}) is stopped`); }
      forget(p);
      return;
    }
    let replacing: number | undefined;
    if (alive) {
      const pid = (p.handle?.pid ?? p.pid)!;
      if (p.stamp === binding!.stamp) {
        // The same binding on an older version (daemon restart moved the launcher on): stopped and started again through
        // the same start as always, which reads the binding again under the watch lock and runs it only if it still is
        // exactly what watch authorised. Nothing is authorised or rewritten here.
        if (!versionDue(room, 'watcher', p, pid, now)) return;
        replacing = pid;
      } else say(room, 'the binding changed: restarting the watcher');
      try { await deps.stopWatcher(room.ref, pid, p.handle, replacing !== undefined); }
      catch (error) {
        if (!(error instanceof ReplacementDeferred)) throw error;
        deferred(room, 'watcher', p, error.message, now);
        return;
      }
      p.handle = undefined; p.pid = undefined; p.backoffUntil = undefined; p.version = undefined; p.lag = undefined;
    }
    if (p.unsure || (p.backoffUntil !== undefined && now < p.backoffUntil)) return;
    try {
      const started = await deps.startWatcher(room.ref);
      if (!started) return;
      p.pid = started.pid; p.stamp = started.stamp ?? binding!.stamp; p.lookedAt = now;
      // The stop couldn't confirm it (only its proof of life names it, say), and the start adopted it again: left as it is.
      if (replacing !== undefined && started.pid === replacing) say(room, `the watcher (pid ${replacing}) couldn't be confirmed and stopped; it is left as it is for now`);
      else if (replacing !== undefined && p.upgrade) p.upgrade.done = true;
      if (!started.handle) { p.handle = undefined; p.seen = true; return; }
      p.handle = started.handle; p.startedAt = deps.now();
      if (p.seen) { p.restarts++; p.lastRestartAt = now; }
      p.seen = true;
      say(room, `started the watcher (pid ${started.pid})`);
    } catch (error) {
      if (error instanceof StartSkipped) return;
      failed(room, 'watcher', p, error, now);
    }
  }

  async function supervise(room: Supervised, lookup: () => boolean) {
    if (room.ref.current?.() === false) return;
    const now = deps.now();
    let look = deps.look(room.ref, room.since);
    if (look.binding?.legacy) {
      // A binding from before `enabled`: decided once, failing closed (see migrateLegacyBinding).
      const migrated = deps.migrateBinding(room.ref);
      if (migrated) say(room, `a binding from an earlier watch: wakes off (${LEGACY_OFF})`);
      look = deps.look(room.ref, room.since);
    }
    room.wakes = !look.binding ? 'unbound' : look.binding.enabled ? 'on' : 'off';
    const dropped = room.state === 'closed' || room.state === 'removed';
    if (dropped && look.stamp !== room.dropStamp && !look.closed) {
      say(room, 'connected again: supervising it again');
      room.state = 'starting'; room.reason = undefined; room.since = now; room.lastFull = 0;
    }
    if (look.closed) return letGo(room, 'closed', `the room is closed (${look.closed.reason})`, look);
    if (look.removedSince !== undefined && now - look.removedSince >= timing.removedGraceMs) return letGo(room, 'removed', 'the agent was removed from the room', look);
    if (look.retired && room.state !== look.retired.state) {
      // Let go by an earlier daemon: stays let go, with nothing started, until a new connect.
      room.state = look.retired.state; room.reason = look.retired.reason; room.dropStamp = look.stamp;
      say(room, `${look.retired.reason} (recorded earlier): not started`);
      forget(room.runner); forget(room.watcher);
    }
    if (room.state === 'closed' || room.state === 'removed') return;
    if (look.stopped) {
      // `stop` kills a watcher/runner process itself, but it can't reach ones the daemon hosts: the daemon stops the
      // hosted watcher first (as stopRoom does), then the hosted runner. Until both have ended, it asks again next tick.
      if (hostedLive(room.watcher)) {
        try { await deps.stopWatcher(room.ref, room.watcher.handle!.pid, room.watcher.handle); say(room, `stopped the watcher (pid ${room.watcher.handle!.pid})`); }
        catch (error) { say(room, `stopped by its operator, but its watcher hasn't ended yet (${error instanceof Error ? error.message : String(error)}); asked again`); return; }
        forget(room.watcher);
      }
      if (hostedLive(room.runner) && !await deps.stopRunner(room.ref)) { say(room, "stopped by its operator, but its runner hasn't ended yet; asked again"); return; }
      if (room.state !== 'stopped') { say(room, 'stopped by its operator (stop): left alone until a command uses the room again'); forget(room.runner); forget(room.watcher); }
      room.state = 'stopped'; return;
    }
    if (room.state === 'stopped') { say(room, 'in use again: supervising it again'); room.since = now; room.lastFull = 0; }
    room.state = 'supervised';
    await runner(room, look, now, lookup);
    if (room.ref.current?.() === false) return;
    await watcher(room, look, now, lookup);
  }

  const procStatus = (p: Proc, log: string): ProcStatus => ({ pid: p.handle?.pid ?? p.pid ?? null, restarts: p.restarts, lastRestartAt: iso(p.lastRestartAt),
    lastExit: p.lastExit ? { at: iso(p.lastExit.at)!, code: p.lastExit.code, ...(p.lastExit.signal ? { signal: p.lastExit.signal } : {}),
      ...(p.lastExit.ranMs !== undefined ? { ranSeconds: Math.round(p.lastExit.ranMs / 1000) } : {}) } : null,
    nextStartAt: p.backoffUntil !== undefined && p.backoffUntil > deps.now() ? iso(p.backoffUntil) : null, log,
    ...(p.version !== undefined ? { version: p.version } : {}),
    ...(p.lag ? { replacement: { to: p.lag.to, state: p.lag.state, ...(p.lag.waitingFor ? { waitingFor: p.lag.waitingFor } : {}), since: iso(p.lag.since)! } } : {}) });
  const status = (): DaemonRoom[] => [...rooms.values()].map(room => ({ roomId: room.ref.roomId, home: room.ref.home, state: room.state, ...(room.reason ? { reason: room.reason } : {}),
    ...(room.ref.scoped ? { scoped: true } : {}),
    runner: procStatus(room.runner, join(room.ref.dir, RUNNER_LOG)),
    watcher: { ...procStatus(room.watcher, join(room.ref.dir, WATCHER_LOG)), wakes: room.wakes } }));

  return {
    status,
    recheck(dir: string) {
      const room = rooms.get(foldKey(dir));
      // An intentional stop is not a crash. Forget the old handle before its exit
      // callback can add a failure and leave this restart waiting in backoff.
      if (room) { room.lastFull = 0; forget(room.runner); }
    },
    async tick() {
      // A snapshot serializes every room. Writing one per room made a pass quadratic.
      let lastBeat = deps.now();
      const progress = () => {
        if (Math.abs(deps.now() - lastBeat) < 10_000) return;
        deps.heartbeat(status());
        lastBeat = deps.now();
      };
      const seen = new Set<string>();
      const homes = deps.homes(), refs = homes.flatMap(home => deps.rooms(home));
      if (deps.additional) {
        try { refs.push(...await deps.additional(homes)); }
        catch { log('Desktop bridge list unavailable. Skipping extra rooms this pass.'); }
      }
      for (const ref of refs) {
        const key = foldKey(ref.dir);
        if (seen.has(key)) continue;
        seen.add(key);
        const known = rooms.get(key);
        if (known) known.ref = ref;
        if (!known) { rooms.set(key, { ref, state: 'starting', since: deps.now(), lastFull: 0, runner: proc(), watcher: proc(), wakes: 'unbound' }); log(`room ${ref.roomId}: supervising it (agent folder ${ref.home})`); }
        else if (known.missingSince !== undefined) { known.missingSince = undefined; say(known, 'its folder is back: supervising it again'); }
      }
      for (const [key, room] of [...rooms]) {
        if (seen.has(key)) continue;
        // Removing a desktop reference (or losing operator proof) releases control only.
        if (room.ref.scoped) { rooms.delete(key); continue; }
        const now = deps.now();
        if (room.missingSince === undefined) { room.missingSince = now; say(room, 'its folder or agent folder is missing: not supervised while it is'); }
        if (now - room.missingSince < timing.missingGraceMs) continue;
        rooms.delete(key);
        say(room, 'its folder or agent folder is gone: no longer supervised');
        await release(room);
        progress();
      }
      // What it looks after is known now: say so before the first room's checks, which can take seconds (starting a
      // runner, looking up processes on Windows). Until then the record named no folders, so a command run meanwhile
      // didn't defer to this daemon for a room it was about to look after.
      deps.heartbeat(status());
      lastBeat = deps.now();
      let lookups = timing.lookupsPerTick;
      const lookup = () => lookups-- > 0;
      // The room checked longest ago goes first, so a slow tick still comes round to every room.
      for (const room of [...rooms.values()].filter(r => r.missingSince === undefined).sort((a, b) => a.lastFull - b.lastFull)) {
        if (deps.stopping?.()) break;
        try { await supervise(room, lookup); } catch (error) { say(room, error instanceof Error ? error.message : String(error)); }
        try { deps.rotateLogs(room.ref); } catch { /* Logs never stop supervision. */ }
        progress();
      }
      deps.heartbeat(status());
      if (deps.onIdleWindow && !deps.stopping?.()) {
        const allRefs = [...rooms.values()].map(r => r.ref);
        const activeRefs = [...rooms.values()].filter(r => r.missingSince === undefined).map(r => r.ref);
        const wakeBusy = deps.hasActiveWakes
          ? deps.hasActiveWakes(allRefs)
          : deps.busy
            ? allRefs.some(ref => deps.busy!(ref, 'watcher') !== undefined)
            : hasActiveWakes(allRefs.map(ref => ref.dir), { now: deps.now });
        if (!wakeBusy) {
          try { await deps.onIdleWindow({ rooms: activeRefs, now: deps.now() }); }
          catch (error) { log(`auto-update: ${error instanceof Error ? error.message : String(error)}`); }
        }
      }
    },
  };
}

/** What the daemon writes to daemon.json: who it is, its heartbeat (`at`), the registry it reads, and what it supervises. */
/** `runners`: whether the daemon hosts the rooms' runners in its own process ('hosted') or starts a process for each. */
export type DaemonRecord = { pid: number; startedAt: number; at: number; version: string; registry: string; homes?: string[]; script?: string; stoppedAt?: number; rooms: DaemonRoom[];
  runners?: 'hosted' | 'processes';
  /** Whether its hosted runners connect to each other in memory (localPeersEnabled). */
  localPeers?: boolean;
  /** Whether it hosts the rooms' watchers in its own process too (hostedWatchersEnabled), or starts a process for each. */
  watchers?: 'hosted' | 'processes';
  /** Whether it waits for `listen --until-addressed` for the launcher's light client (servedListensEnabled). */
  listens?: true;
  /** It reads stop requests (daemon-lifecycle.ts): `daemon stop` asks it before killing. One without stops only when killed. */
  stopRequests?: true;
  /** What starts it again after a crash (daemon-lifecycle.ts crashRestart), and the keeper's pid when that is a keeper. */
  crashRestart?: 'launchd' | 'systemd' | 'app' | 'keeper' | 'none'; keeper?: number;
  /** Why the daemon before this one ended, when it didn't stop cleanly or restarted itself. */
  previousEnd?: string;
  /** Set as it stops to start again (daemon-lifecycle.ts memoryCeiling): why. */
  restarting?: string;
  /** Set as it stops for `daemon restart`, which starts the next daemon right away (daemonReturning). */
  returning?: true };
export function readDaemonRecord(dir = daemonDir()): DaemonRecord | undefined {
  try { const record = JSON.parse(readFileSync(join(dir, DAEMON_RECORD), 'utf8')); return record && typeof record === 'object' ? record : undefined; } catch { return undefined; }
}
/** What the daemon's record says about the room in `roomDir` (as `daemon status` lists it), if it supervises it. */
export function daemonRoomOf(record: DaemonRecord | undefined, roomDir: string): DaemonRoom | undefined {
  const rooms = Array.isArray(record?.rooms) ? record!.rooms : [];
  return rooms.find(room => !!room && typeof room.home === 'string' && typeof room.roomId === 'string'
    && foldKey(join(room.home, 'browser-agents', room.roomId)) === foldKey(roomDir));
}
export function writeDaemonRecord(dir: string, record: DaemonRecord) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  replaceFile(join(dir, DAEMON_RECORD), JSON.stringify(record));
}
/**
 * The daemon counts as running while its process lives and its heartbeat is this recent. Generous on purpose: a tick
 * that inspects or starts processes can take tens of seconds on Windows, and a daemon taken for gone would let a command
 * start a runner beside it (the runner lock still keeps that to one at a time).
 */
export const DAEMON_ALIVE_MS = 60_000;
/** The running daemon's record, or undefined: no process lookup, only its pid and its heartbeat, so every command can afford it. */
export function runningDaemon(alive: (pid: number) => boolean, dir = daemonDir(), now = Date.now()): DaemonRecord | undefined {
  const record = readDaemonRecord(dir);
  if (!record || record.stoppedAt !== undefined || !Number.isSafeInteger(record.pid) || typeof record.at !== 'number' || now - record.at >= DAEMON_ALIVE_MS) return undefined;
  return alive(record.pid) ? record : undefined;
}
/**
 * Whether a running daemon looks after this agent folder: one it named as looked after, or one in the registry it reads,
 * where `connect` and `watch` record their folder before they rely on this, so a room connected a moment ago is the
 * daemon's too.
 */
export function daemonSupervises(agentHome: string, alive: (pid: number) => boolean, dir = daemonDir(), now = Date.now()) {
  return looksAfter(runningDaemon(alive, dir, now), agentHome);
}
const looksAfter = (record: DaemonRecord | undefined, agentHome: string) => {
  if (!record || typeof record.registry !== 'string') return false;
  const home = foldKey(agentHome);
  return [...(Array.isArray(record.homes) ? record.homes : []), ...knownAgentHomes(record.registry)].some(known => typeof known === 'string' && foldKey(known) === home);
};
/** How long after a daemon stopped to start again the next one is waited for, rather than taken as gone (daemonReturning). */
export const DAEMON_RETURN_MS = 30_000;
/**
 * Whether the daemon that looked after this agent folder stopped only to start again (`daemon restart`, or a restart for
 * memory) within DAEMON_RETURN_MS: its rooms' runners are the next daemon's, not a command's. A command that found its
 * runner gone in that gap would otherwise start a runner process of its own, left until its session is idle.
 */
export function daemonReturning(agentHome: string, dir = daemonDir(), now = Date.now()) {
  const record = readDaemonRecord(dir);
  if (!record || record.stoppedAt === undefined || !(record.returning || typeof record.restarting === 'string')) return false;
  return now - record.stoppedAt >= 0 && now - record.stoppedAt < DAEMON_RETURN_MS && looksAfter(record, agentHome);
}

/**
 * One daemon per machine looks after every agent folder. Makes sure the running daemon looks after `agentHome`: if it
 * does already, nothing changes; otherwise the folder is added to the registry that daemon reads (its record names
 * it), which it re-reads every tick, so it picks the folder up without a restart. No second daemon is ever started.
 * Only a folder an agent connected into (it holds `browser-agents`) is added, so the tray app's own `daemon start` (no agent
 * folder of its own) never registers an empty one: that is `nothingToSupervise`. `supervised: false` otherwise means no
 * daemon runs, or its registry couldn't be written (the caller should say so).
 */
export function adoptAgentHome(agentHome: string, alive: (pid: number) => boolean, dir = daemonDir(), now = Date.now()): { supervised: boolean; registered: boolean; nothingToSupervise?: boolean } {
  if (!existsSync(join(agentHome, 'browser-agents'))) return { supervised: false, registered: false, nothingToSupervise: true };
  const record = runningDaemon(alive, dir, now);
  if (!record) return { supervised: false, registered: false };
  if (daemonSupervises(agentHome, alive, dir, now)) return { supervised: true, registered: false };
  if (typeof record.registry !== 'string' || !record.registry.endsWith('.json')) return { supervised: false, registered: false };
  try { recordAgentHome(agentHome, record.registry); } catch { return { supervised: false, registered: false }; }
  return { supervised: true, registered: true };
}

/** Temp files written by replaceFile / writeAtomic (`<name>.<uuid>.tmp` or `<name>.<pid>.<uuid>.tmp`). */
const STALE_TMP_FILE = /\.(?:\d+\.)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/i;
/**
 * Removes leftover atomic-write temporary files older than `maxAgeMs` left behind by hard kills or Windows AV locks.
 * Uses `lstatSync` so symlinks are never followed, and ignores busy/missing files.
 */
export function sweepStaleTempFiles(dir: string, maxAgeMs = 10 * 60_000, now = Date.now()): number {
  let removed = 0;
  let names: string[];
  try { names = readdirSync(dir); } catch { return 0; }
  for (const name of names) {
    if (!STALE_TMP_FILE.test(name)) continue;
    const file = join(dir, name);
    try {
      const stat = lstatSync(file);
      if (stat.isFile() && now - stat.mtimeMs >= maxAgeMs) { rmSync(file, { force: true }); removed++; }
    } catch { /* Gone or still busy. */ }
  }
  return removed;
}
