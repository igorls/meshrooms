/**
 * The process a live listener's session runs in. A harness starts `listen --until-addressed` as a background command:
 * a wrapper shell or two, then the harness itself. Measured: listener <- bash <- bash <- bash <- claude.exe <- the editor
 * (Claude Code on Windows); powershell <- language_server <- Antigravity (Windows); cmd <- language_server <- Antigravity
 * <- launchd (macOS). Once that process has ended, nobody is left to handle what the listener returns, and the room
 * should stop showing the agent as working (agent-live.ts, markSessionGone).
 *
 * A wrong pick is harmless in one direction only. A process that outlives the session (an app that hosts many
 * conversations, a terminal) means the end of one session is not noticed, as before this existed. A process that ends
 * before the session would make a live agent look gone and, with a watcher bound, start a headless run beside it. So
 * the pick is the nearest ancestor that is neither a shell nor a wrapper and was already running SESSION_OLDER_MS before
 * the listener started. Whatever is unclear picks nothing.
 */
import { execFile, execFileSync } from 'node:child_process';
import { INSPECT_TIMEOUT_MS, retryTimedOut, type RunSync } from './agent-watch';

/** One process as the system lists it: `started` in milliseconds on any one clock, compared only within one listing. */
export type StartedProcess = { pid: number; ppid: number; started: number; name: string };
/** The session's process as a lease records it. Its name is for people (watch-status); only the pid is ever asked about. */
export type SessionProcess = { pid: number; name: string };

/**
 * How long before the listener a process must have started to be the session's own. The shells a harness wraps a command
 * in start with the command, within a second; a harness that just started still took longer than this to ask for a listen.
 */
export const SESSION_OLDER_MS = 5_000;
/** Resolves the session age floor: SESSION_OLDER_MS by default, overridable in tests via MESHROOMS_SESSION_OLDER_MS. */
export function sessionOlderMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env.MESHROOMS_SESSION_OLDER_MS;
  if (raw !== undefined && /^\d+$/.test(raw.trim())) {
    const parsed = Number(raw.trim());
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return SESSION_OLDER_MS;
}
/** A parent recorded as starting after its child is another process that got the pid since: this much is clock grain. */
const START_GRAIN_MS = 1_000;
/** How far up the walk goes. The measured chains are four or five long. */
const MAX_DEPTH = 12;

/** Shells, console hosts, wrappers that run one command, and the bridge's own launcher: none of them is a session. */
const NOT_A_SESSION = new Set([
  'sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'mksh', 'csh', 'tcsh', 'ash', 'busybox', 'nu', 'xonsh', 'elvish', 'cmd', 'powershell', 'pwsh', 'git-bash',
  'conhost', 'openconsole', 'winpty-agent', 'wsl', 'wslhost',
  'env', 'timeout', 'nohup', 'setsid', 'script', 'sudo', 'doas', 'nice', 'time', 'stdbuf', 'xargs', 'sandbox-exec', 'bwrap', 'firejail', 'unshare',
  'bun', 'bunx',
]);
/** Where every chain ends. Reaching one means no session process was found; it would never end anyway. */
const ROOTS = new Set(['launchd', 'systemd', 'init']);

/** A process's name as the lists compare it: no folder, no `.exe`, no login shell's leading dash, in lower case. */
export const processName = (text: string) => (text.trim().split(/[\\/]/).pop() ?? '').replace(/^-/, '').replace(/\.exe$/i, '').toLowerCase();

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** `ps` rows of `pid ppid lstart comm` (LC_ALL=C: lstart is `Thu Dec  4 03:05:18 2026`). Rows that don't read are left out. */
export function parsePsStarts(out: string): StartedProcess[] {
  return out.split(/\r?\n/).flatMap(line => {
    const m = /^\s*(\d+)\s+(\d+)\s+\w{3} (\w{3}) +(\d{1,2}) (\d\d):(\d\d):(\d\d) (\d{4})\s+(.+)$/.exec(line), month = m ? MONTHS.indexOf(m[3]) : -1;
    if (!m || month < 0) return [];
    // Read as UTC whatever the zone: only the distance between two rows of one listing is used.
    return [{ pid: Number(m[1]), ppid: Number(m[2]), started: Date.UTC(Number(m[8]), month, Number(m[4]), Number(m[5]), Number(m[6]), Number(m[7])), name: m[9].trim() }];
  });
}
/** Windows rows of `pid ppid <ISO start> name`, as WINDOWS_STARTS prints them. */
export function parseWindowsStarts(out: string): StartedProcess[] {
  return out.split(/\r?\n/).flatMap(line => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line), started = m ? Date.parse(m[3]) : NaN;
    return m && Number.isFinite(started) ? [{ pid: Number(m[1]), ppid: Number(m[2]), started, name: m[4].trim() }] : [];
  });
}
const WINDOWS_STARTS = "$ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name | ForEach-Object { "
  + "if ($_.CreationDate) { '{0} {1} {2} {3}' -f $_.ProcessId, $_.ParentProcessId, $_.CreationDate.ToUniversalTime().ToString('o'), $_.Name } }";

/**
 * Every process with its parent and start, in one look (one PowerShell start on Windows, one `ps` elsewhere), so the walk
 * up costs nothing more. Undefined when the look fails, is denied (a sandbox) or times out twice.
 */
export function startedProcesses(run: RunSync = execFileSync, platform: NodeJS.Platform = process.platform): StartedProcess[] | undefined {
  try {
    if (platform === 'win32') return parseWindowsStarts(retryTimedOut(() => run('powershell', ['-NoProfile', '-Command', WINDOWS_STARTS],
      { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: INSPECT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 })));
    return parsePsStarts(retryTimedOut(() => run('ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'lstart=', '-o', 'comm='],
      { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'], timeout: INSPECT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 })));
  } catch { return undefined; }
}

/**
 * The session's process for the listener `self`, from one listing: the nearest ancestor that is not a shell or wrapper
 * and started SESSION_OLDER_MS or more before the listener. Undefined when the chain breaks (a parent that is gone, or
 * whose pid another process holds now), ends at the system's first process, or is longer than any measured one.
 */
export function pickSessionProcess(rows: readonly StartedProcess[], self: number, olderMs = SESSION_OLDER_MS): SessionProcess | undefined {
  const byPid = new Map(rows.map(row => [row.pid, row])), listener = byPid.get(self);
  if (!listener) return undefined;
  let child = listener;
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const parent = byPid.get(child.ppid), name = parent ? processName(parent.name) : '';
    if (!parent || parent.pid <= 1 || parent.pid === child.pid || parent.started > child.started + START_GRAIN_MS || ROOTS.has(name)) return undefined;
    if (!NOT_A_SESSION.has(name) && listener.started - parent.started >= olderMs) return { pid: parent.pid, name: parent.name.trim().split(/[\\/]/).pop() ?? parent.name };
    child = parent;
  }
  return undefined;
}

/** The session's process for this listener, or undefined when none can be told. One look at the system's processes. */
export function findSessionProcess(self = process.pid, list: () => StartedProcess[] | undefined = startedProcesses, olderMs = sessionOlderMs()): SessionProcess | undefined {
  const rows = list();
  return rows ? pickSessionProcess(rows, self, olderMs) : undefined;
}

/**
 * startedProcesses without holding the event loop, for the daemon, which looks up a served listener's session beside
 * every room it hosts (on Windows it asks its process table instead: ProcessTable.startedRows).
 */
export function startedProcessesLater(platform: NodeJS.Platform = process.platform): Promise<StartedProcess[] | undefined> {
  const [command, args, parse] = platform === 'win32'
    ? ['powershell', ['-NoProfile', '-Command', WINDOWS_STARTS], parseWindowsStarts] as const
    : ['ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'lstart=', '-o', 'comm='], parsePsStarts] as const;
  return new Promise(resolve => {
    execFile(command, [...args], { encoding: 'utf8', windowsHide: true, timeout: INSPECT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, ...(platform === 'win32' ? {} : { env: { ...process.env, LC_ALL: 'C' } }) },
      (error, stdout) => resolve(error ? undefined : parse(stdout)));
  });
}
