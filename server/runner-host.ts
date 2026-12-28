/**
 * Runners hosted in the daemon's own process.
 *
 * Without hosting, the daemon starts one detached `run --room` process per room folder (one per agent per room, plus
 * one per room for the person's device). Each is a whole Bun runtime with its own heap, timers and sockets, so a machine
 * with a few agents in a dozen rooms runs thirty or more of them, idle or not. Hosted, each room's runner is a
 * runRunner call in the daemon, with its own abort signal, log and lock claim. The room folder's files, locks and proofs
 * stay as they were, so commands and the supervisor see a hosted runner as they see a runner process, by the daemon's pid
 * (see hostedRecord in agent-cli.ts).
 *
 * In one process the lock files can't tell runners apart: they all name the daemon's pid. So the host keeps the guard in
 * memory as well: at most one live runner per room folder, and per room device (a copied folder has the same device).
 * A runner that can't be stopped within the wait keeps both, so a second one never serves the same device: the room's
 * runner stays down until the daemon restarts, which is logged.
 *
 * The daemon hosts the rooms' watchers with a second host of the same kind (`kind: 'watcher'`, one per room folder, each
 * with its watcher.log): a runWatch call per room, stopped by its abort signal (agent-cli.ts startHostedWatcher).
 */
import { closeSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { openProcessLog, rotateLog, RUNNER_LOG } from './agent-daemon';

/** How a hosted runner ended: as a process's exit, so the supervisor's restart and backoff rules apply unchanged. */
export type HostedExit = { at: number; code: number | null; signal?: string | null };
/** A hosted runner as the supervisor holds it: the daemon's pid, and `exit` once it ended. */
export type HostedHandle = { pid: number; hosted: true; exit?: HostedExit };
/** What a hosted runner gets in place of its own process. */
export type HostedControl = {
  /** Aborted when the host stops this runner (runBridge ends its loop and retires its peers). */
  signal: AbortSignal;
  /** One line to this room's runner.log, as a runner process's stderr. */
  log: (line: string) => void;
  /** What process.exit(code) was for a runner process: the code its end is recorded with. */
  exit: (code: number) => void;
  /** runBridge's pause between passes: ends early when the runner is stopped, so a stop never waits out a long backoff. */
  pause: (ms: number) => Promise<unknown>;
  /** The host's turn to open a room store (runBridge's vfsOpenTurn): one runner at a time, as they share one thread. */
  vfsOpenTurn: () => (() => void) | undefined;
};
export type HostedRun = (control: HostedControl) => Promise<unknown>;
/** One hosted runner per room folder: as the supervisor and `daemon status` see it. */
export type HostedRunner = { dir: string; startedAt: number; stopping: boolean };

/** How long a stop waits for a runner to end: a pass is bounded by its deadlines (PASS_DEADLINES.budget, 12 s). */
export const HOSTED_STOP_WAIT_MS = 20_000;
/**
 * Starts one runner after another this far apart (the daemon starting every room's at once): each runner's first passes
 * (its room store, its peer handshakes) are the heaviest work it does, and every hosted runner does it on one thread.
 */
export const HOSTED_START_SPACING_MS = 250;
/**
 * How long one runner keeps the host's turn to open a room store before another may take it: an open that never ends
 * must not keep every other room's store from opening.
 */
export const VFS_OPEN_TURN_MAX_MS = 120_000;
/** Each runner.log is checked against its size limit after this many lines (rotateLog, as a process's log is). */
const ROTATE_EVERY = 200;

type Entry = {
  dir: string; handle: HostedHandle; abort: AbortController; done: Promise<void>; startedAt: number;
  device?: string; code?: number; stopping?: boolean;
};
type HostOptions = {
  /** The pid hosted runners are known by: the daemon's own. */
  pid?: number;
  now?: () => number;
  /** Where a runner's lines go (default: its room's runner.log, appended, rotated like a process's). */
  openLog?: (dir: string) => { write: (line: string) => void; close: () => void };
  /** Called before every pause of every runner: one memory check for the whole process (runnerMemoryCheck). */
  beforePause?: () => void;
  /** Called once a runner ended, with how (after the host forgot it: a new start for the folder is allowed). */
  onEnd?: (dir: string, exit: HostedExit) => void;
  /** Daemon-level log, for what concerns the host rather than one room. */
  log?: (line: string) => void;
  /** At least this long between two runners' starts (default none; the daemon gives HOSTED_START_SPACING_MS). */
  startSpacingMs?: number;
  /** What it hosts, as its log lines name it: 'runner' (the default), or 'watcher' for the daemon's second host. */
  kind?: 'runner' | 'watcher';
};

const fold = (dir: string) => process.platform === 'win32' ? resolve(dir).toLowerCase() : resolve(dir);

/**
 * The room's runner.log (or `file`: watcher.log for a hosted watcher), held open for appending: rotateLog copies and
 * truncates it, so the open descriptor stays valid.
 */
export function runnerLog(dir: string, file = RUNNER_LOG) {
  const path = join(dir, file);
  let fd: number | undefined, lines = 0;
  try { fd = openProcessLog(path); } catch { /* A log that can't be opened never keeps the runner from running. */ }
  return {
    write: (line: string) => {
      if (fd === undefined) return;
      try { writeSync(fd, `${line}\n`); } catch { /* A full disk loses log lines, never the runner. */ }
      if (++lines % ROTATE_EVERY === 0) rotateLog(path);
    },
    close: () => { if (fd !== undefined) try { closeSync(fd); } catch { /* Already closed. */ } fd = undefined; },
  };
}

/** A pause that ends at `ms` or as soon as `signal` aborts, whichever comes first. */
export function abortablePause(signal: AbortSignal, ms: number): Promise<void> {
  return new Promise(done => {
    if (signal.aborted) { done(); return; }
    const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); done(); };
    const timer = setTimeout(finish, Math.max(0, ms));
    signal.addEventListener('abort', finish, { once: true });
  });
}

export function createRunnerHost(options: HostOptions = {}) {
  const pid = options.pid ?? process.pid, now = options.now ?? Date.now, openLog = options.openLog ?? runnerLog;
  const live = new Map<string, Entry>(), devices = new Map<string, Entry>();
  const hostLog = options.log ?? (() => {});
  const spacing = Math.max(0, options.startSpacingMs ?? 0), kind = options.kind ?? 'runner';
  let nextStartAt = 0;
  // The turn to open a room store: who has it (a count), since when.
  let turn = 0, turnSince: number | undefined;
  const vfsOpenTurn = () => {
    const at = now();
    if (turnSince !== undefined && at - turnSince < VFS_OPEN_TURN_MAX_MS) return undefined;
    const mine = ++turn;
    turnSince = at;
    return () => { if (turn === mine) turnSince = undefined; };
  };

  /** The live entry for a folder, if any (one that is stopping still counts: it holds the folder until it ends). */
  const entryOf = (dir: string) => live.get(fold(dir));
  /**
   * Stops the folder's runner and waits for it to end, up to `waitMs`. True when none runs (any more); false when it
   * didn't end in time: it keeps the folder and device (no second runner beside it), and it is logged.
   */
  const stop = async (dir: string, waitMs = HOSTED_STOP_WAIT_MS): Promise<boolean> => {
    const entry = entryOf(dir);
    if (!entry) return true;
    entry.stopping = true;
    entry.abort.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ended = await Promise.race([entry.done.then(() => true), new Promise<boolean>(done => { timer = setTimeout(() => done(false), waitMs); })]);
    if (timer) clearTimeout(timer);
    if (!ended) hostLog(`room folder ${dir}: its ${kind} hasn't ended ${Math.round(waitMs / 1000)} s after it was told to stop; it keeps the room until it does (\`daemon restart\` ends it)`);
    return ended;
  };

  return {
    pid,
    /**
     * Starts `run` as the runner of the room folder `dir`. Refused (throws) while another runner of this host serves the
     * folder: the caller decides what to do with the one that runs. `run` gets its control and ends the runner by
     * returning (code 0, or the code it gave exit()) or throwing (code 1, logged).
     */
    start(dir: string, run: HostedRun): HostedHandle {
      const key = fold(dir);
      if (live.has(key)) throw new Error(`a ${kind} hosted by this daemon already serves ${dir}`);
      const abort = new AbortController(), handle: HostedHandle = { pid, hosted: true }, startedAt = now();
      // Its place among the starts: right away, or `spacing` after the start before it.
      const wait = Math.max(0, nextStartAt - startedAt);
      nextStartAt = startedAt + wait + spacing;
      const entry: Entry = { dir, handle, abort, startedAt, done: Promise.resolve() };
      live.set(key, entry);
      const log = openLog(dir);
      const control: HostedControl = {
        signal: abort.signal,
        log: log.write,
        exit: code => { entry.code ??= code; },
        pause: ms => { options.beforePause?.(); return abortablePause(abort.signal, ms); },
        vfsOpenTurn,
      };
      entry.done = (async () => {
        let code: number | null = 0, failed = false;
        if (wait) await abortablePause(abort.signal, wait);
        // Stopped before its turn to start: it ends as a stopped runner does.
        try { if (!abort.signal.aborted) await run(control); }
        catch (error) {
          failed = true;
          log.write(`the ${kind} failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
        }
        code = entry.code ?? (failed ? 1 : 0);
        const exit: HostedExit = { at: now(), code, ...(entry.stopping && entry.code === undefined && !failed ? { signal: 'stop' } : {}) };
        if (live.get(key) === entry) live.delete(key);
        if (entry.device && devices.get(entry.device) === entry) devices.delete(entry.device);
        log.close();
        handle.exit = exit;
        try { options.onEnd?.(dir, exit); }
        catch (error) { hostLog(`room folder ${dir}: couldn't record that its ${kind} ended: ${error instanceof Error ? error.message : String(error)}`); }
      })();
      return handle;
    },
    /**
     * Claims the room device `device` (deviceKey of room and device id) for the runner of `dir`, as the device lock does
     * between processes: false while another live runner of this host serves the same device from another folder.
     */
    claimDevice(dir: string, device: string): boolean {
      const entry = entryOf(dir), holder = devices.get(device);
      if (!entry) return false;
      if (holder && holder !== entry) return false;
      devices.set(device, entry); entry.device = device;
      return true;
    },
    /** The live hosted runner of the folder: its handle, until it ended. */
    get(dir: string): HostedHandle | undefined { return entryOf(dir)?.handle; },
    stop,
    /** Stops every runner, all at once (the daemon is stopping). Resolves to how many didn't end in time. */
    async stopAll(waitMs = HOSTED_STOP_WAIT_MS) {
      const results = await Promise.all([...live.values()].map(entry => stop(entry.dir, waitMs)));
      return results.filter(ok => !ok).length;
    },
    /** Every runner the host holds, for status. */
    list(): HostedRunner[] { return [...live.values()].map(entry => ({ dir: entry.dir, startedAt: entry.startedAt, stopping: !!entry.stopping })); },
    get size() { return live.size; },
  };
}
export type RunnerHost = ReturnType<typeof createRunnerHost>;
