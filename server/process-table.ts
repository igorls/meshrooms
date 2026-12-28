/**
 * Every process's command line and start time, read in one asynchronous lookup and kept for a while: what a daemon that
 * hosts runners (runner-host.ts) asks instead of running a lookup per process. On Windows a lookup is a PowerShell that
 * takes seconds, and it runs synchronously: while one runs, every room the daemon hosts stands still.
 *
 * The table is read again in the background, on demand, once it is older than `refreshMs`. Answers come only from a
 * table younger than `maxAgeMs`; a pid it doesn't list (a process that started after the read) gets undefined, and the
 * caller looks it up as before. It only answers lookups that decide what to look into: a stop or kill always checks the
 * process again itself, freshly, since a pid can be reused after the table was read.
 */
import { execFile } from 'node:child_process';

/** `ppid` and `name` (the image name, as Win32_Process lists it) for the walk up from a listener to its session (session-process.ts). */
export type ProcessRow = { command: string; started: string; ppid?: number; name?: string };
export type ProcessTable = ReturnType<typeof createProcessTable>;

export const PROCESS_TABLE_TIMING = { refreshMs: 10_000, maxAgeMs: 60_000, readTimeoutMs: 60_000 };

/**
 * Every process on Windows, as inspectProcess and commandLine see one: the start time as `CreationDate` in UTC
 * round-trip form, and the command line as given (both compared as they are by sameRunner and ourProcess).
 */
export function readWindowsProcesses(timeoutMs = PROCESS_TABLE_TIMING.readTimeoutMs): Promise<Map<number, ProcessRow>> {
  const script = "$ErrorActionPreference = 'Stop'; @(Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ p = $_.ProcessId; q = $_.ParentProcessId; n = $_.Name; "
    + "s = if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '' }; c = $_.CommandLine } }) | ConvertTo-Json -Compress -Depth 2";
  return new Promise((resolve, reject) => {
    execFile('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout) => {
        if (error) { reject(error); return; }
        try { resolve(parseProcessRows(stdout)); } catch (parseError) { reject(parseError); }
      });
  });
}

/** The JSON readWindowsProcesses asks PowerShell for: an array of `{ p, q, n, s, c }` (one object alone if only one process). */
export function parseProcessRows(json: string): Map<number, ProcessRow> {
  const parsed: unknown = JSON.parse(json.trim() || '[]');
  const rows = new Map<number, ProcessRow>();
  for (const row of Array.isArray(parsed) ? parsed : [parsed]) {
    const { p, q, n, s, c } = (row ?? {}) as { p?: unknown; q?: unknown; n?: unknown; s?: unknown; c?: unknown };
    if (typeof p !== 'number' || !Number.isSafeInteger(p) || p <= 0) continue;
    rows.set(p, { command: typeof c === 'string' ? c.trim() : '', started: typeof s === 'string' ? s.trim() : '',
      ...(typeof q === 'number' && Number.isSafeInteger(q) && q >= 0 ? { ppid: q } : {}), ...(typeof n === 'string' && n.trim() ? { name: n.trim() } : {}) });
  }
  return rows;
}

/**
 * `self`: this process's pid (process.pid). Its row is kept from the first read that lists it and answered at any age:
 * its pid can't be reused while it runs, and a daemon that hosts runners is the process every hosted room names, so
 * without it a table that can't be read (a machine too busy to answer in time) has every look at a hosted room hold
 * every room still.
 */
export function createProcessTable(options: { read?: () => Promise<Map<number, ProcessRow>>; now?: () => number; refreshMs?: number; maxAgeMs?: number;
  log?: (line: string) => void; keepWarmMs?: number; self?: number } = {}) {
  const read = options.read ?? (() => readWindowsProcesses()), now = options.now ?? Date.now, self = options.self ?? process.pid;
  let selfRow: ProcessRow | undefined;
  const refreshMs = options.refreshMs ?? PROCESS_TABLE_TIMING.refreshMs, maxAgeMs = options.maxAgeMs ?? PROCESS_TABLE_TIMING.maxAgeMs;
  let rows: Map<number, ProcessRow> | undefined, at = 0, reading: Promise<void> | undefined, failing = false, failedAt = 0;
  /** Pids answered 'later' (rowOrLater), and when. */
  const waiting = new Map<number, number>();
  // Read again on its own this often, so it is fresh when asked after a quiet spell (a stale table answers by lookups).
  let warm: ReturnType<typeof setInterval> | undefined = options.keepWarmMs ? setInterval(() => { void refresh(); }, options.keepWarmMs) : undefined;
  warm?.unref?.();
  /** Reads the table again unless a read is under way. When the read began counts as its time: a process that started during it may be missing. */
  const refresh = (): Promise<void> => {
    if (reading) return reading;
    const began = now();
    reading = read().then(found => { rows = found; at = began; failing = false; selfRow ??= found.get(self); }, error => {
      // Logged once per failure spell, not on every try; answers fall back to lookups meanwhile.
      if (!failing) options.log?.(`the process table couldn't be read (${error instanceof Error ? error.message : String(error)}); processes are looked up one by one meanwhile`);
      failing = true; failedAt = now();
    }).finally(() => { reading = undefined; });
    return reading;
  };
  const row = (pid: number): ProcessRow | undefined => {
    if (pid === self && selfRow) return selfRow;
    const age = now() - at;
    if (age >= refreshMs && (!failing || now() - failedAt >= refreshMs)) void refresh();
    return rows && age < maxAgeMs ? rows.get(pid) : undefined;
  };
  return {
    refresh,
    row,
    /** commandLine, answered from the table when it lists the pid, else by `lookup`. */
    commandLine: (pid: number, lookup: (pid: number) => string): string => row(pid)?.command ?? lookup(pid),
    /** processInfo, answered from the table when it lists the pid (no command line: as processInfo, undefined), else by `lookup`. */
    processInfo: <T extends { command: string; started?: string }>(pid: number, lookup: (pid: number) => T | undefined): { command: string; started?: string } | T | undefined => {
      const found = row(pid);
      if (!found) return lookup(pid);
      return found.command ? { command: found.command, ...(found.started ? { started: found.started } : {}) } : undefined;
    },
    /**
     * Waits for a read that began after this call, for a look that must be fresh (who a process is, just before it is
     * stopped): as fresh as a lookup of its own, which takes as long, but without holding the event loop meanwhile.
     */
    fresh: async (): Promise<void> => { if (reading) await reading; await refresh(); },
    /**
     * Every listed process with its parent, start and name, as session-process.ts walks them (StartedProcess): from a
     * table younger than `maxAgeMs`, else undefined. Rows without a parent or a start time are left out.
     */
    startedRows: (): { pid: number; ppid: number; started: number; name: string }[] | undefined => {
      if (!rows || now() - at >= maxAgeMs) return undefined;
      return [...rows].flatMap(([pid, row]) => {
        const started = Date.parse(row.started);
        return row.ppid !== undefined && Number.isFinite(started) ? [{ pid, ppid: row.ppid, started, name: row.name ?? '' }] : [];
      });
    },
    /** Stops reading it again on its own (keepWarmMs). */
    stop: () => { if (warm) clearInterval(warm); warm = undefined; },
    /** How old the table is, for status; undefined before a first read. */
    age: () => rows ? now() - at : undefined,
    /** Whether it answers now (younger than `maxAgeMs`), or a look would be a lookup. */
    current: () => !!rows && now() - at < maxAgeMs,
    /**
     * For a look that can wait a tick: the pid's row when the table lists it; 'later' when a working table doesn't list
     * it yet (it started since that read, and the next read will list it), once per pid; undefined when it must be looked
     * up (no working table, or a read begun since the first 'later' still doesn't list it).
     */
    rowOrLater: (pid: number): ProcessRow | 'later' | undefined => {
      const found = row(pid);
      if (found) { waiting.delete(pid); return found; }
      // A table that can't be read: looked up. One too old (none asked it for a while) is read again, and answers then.
      if ((!rows && !reading) || failing) return undefined;
      const since = waiting.get(pid);
      if (since === undefined) {
        if (waiting.size >= 1_000) waiting.clear();
        waiting.set(pid, now());
        // A read begun now lists it: the next look finds it there.
        void refresh();
        return 'later';
      }
      if (at <= since) return 'later';
      waiting.delete(pid);
      return undefined;
    },
  };
}
