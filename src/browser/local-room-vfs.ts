/**
 * The desktop page's room documents: the person device's, kept by its runner, which the page reaches through the local
 * API's `vfs` routes (server/local-vfs.ts). The same RoomSessionVfs a browser room has (vfs-browser.ts), so the
 * Documents panel works alike: a failure rejects with the runner's own code (VFS_CONFLICT, …).
 *
 * Nothing is asked until the documents are first used (`state`, `changes` or a call). Where they stand is read then,
 * and again when the events feed says they changed (`vfs` events, which the runner's VFS_CHANGED_FILE raises) and
 * after each change this page makes: the changes since the last cursor are read and handed to the listeners, in order.
 * A change of state is told to the listeners as an `epoch-updated` event, as a browser's is. Before the first answer
 * the documents are `loading`; when the person device can't be asked (its runner stopped, the documents turned off),
 * `unavailable`, with the reason, and asked again after a while (and at the next event).
 *
 * The runner calls every change made through it `self`: another page of this same device is someone else to this
 * one, so only the changes this page made (and any made while one of its changes is in flight) stay `self`.
 */
import type { VfsChangeEvent, VfsDiffResult, VfsDocSummary, VfsHistoryEntry, VfsReadDocResult } from './vfs/engine';
import type { RoomSessionVfs, VfsRemoved, VfsReverted, VfsRoomState, VfsSaved } from './vfs-browser';

/** The page's call to the local API (LocalSource.call): rejects with an Error that has the answer's `code` and `status`. */
export type LocalApiCall = <T>(path: string, init?: { method?: 'POST'; json?: unknown; timeout?: number }) => Promise<T>;

export interface LocalRoomVfs extends RoomSessionVfs {
  /** The events feed said the documents changed (or, with `reset`, that it lost track): read what changed. */
  refresh(reset?: boolean): void;
  /** The room closed on this page: nothing more is read or told. */
  dispose(): void;
}

/** A change's answer can take the runner's whole wait (10 s), and a revert two of them. */
const CHANGE_TIMEOUT_MS = 30_000;
/** After a failed read, the next try waits this long, doubling up to RETRY_MAX_MS. */
const RETRY_FIRST_MS = 2_000, RETRY_MAX_MS = 30_000;
/** Failures asking again won't mend: the documents turned off, the room gone from this device, the page signed out. */
const LASTING = new Set(['VFS_DISABLED', 'room-not-found', 'local-session-expired']);
/** The commits this page made that it still remembers, to tell its own changes from another page's. */
const OWN_COMMITS_KEPT = 64;

export type LocalRoomVfsTimers = {
  now?: () => number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
};

export function localRoomVfs(roomId: string, call: LocalApiCall, timers: LocalRoomVfsTimers = {}): LocalRoomVfs {
  const now = timers.now ?? Date.now;
  const setTimer = timers.setTimer ?? ((run: () => void, ms: number) => setTimeout(run, ms));
  const clearTimer = timers.clearTimer ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  const base = `/api/local/rooms/${roomId}/vfs`, at = (target: string) => encodeURIComponent(target);
  const listeners = new Set<(event: VfsChangeEvent) => void>();
  let state: VfsRoomState = { status: 'loading', epoch: 0 };
  /** The runner's change cursor: the changes after it are the ones not yet told. Unknown until the first state. */
  let cursor: number | undefined;
  let started = false, disposed = false, running: Promise<void> | undefined, pending = false, pendingReset = false;
  let retry: unknown, retryMs = RETRY_FIRST_MS, changing = 0;
  const ownCommits: string[] = [];

  const tell = (event: VfsChangeEvent) => {
    for (const listener of [...listeners]) {
      try { listener(event); } catch { /* One listener never stops the others. */ }
    }
  };
  /** The runner's `self` is this device; this page's own changes are the ones it made (or may be making). */
  const asSeenHere = (event: VfsChangeEvent): VfsChangeEvent =>
    event.source === 'self' && changing === 0 && !(event.commitId && ownCommits.includes(event.commitId)) ? { ...event, source: 'remote' } : event;
  const setState = (next: VfsRoomState) => {
    if (next.status === state.status && next.epoch === state.epoch && next.error === state.error) return;
    state = next;
    tell({ cursor: cursor ?? 0, kind: 'epoch-updated', roomId, epoch: next.epoch, at: now(), source: 'remote' });
  };
  const failed = (error: unknown, unavailable: boolean) => {
    if (disposed) return;
    if (unavailable) setState({ status: 'unavailable', epoch: 0, error: error instanceof Error ? error.message : String(error) });
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === 'string' && LASTING.has(code)) return; // Read again at the next event, not on a timer.
    if (retry === undefined) {
      retry = setTimer(() => { retry = undefined; refresh(); }, retryMs);
      retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
    }
  };
  const readState = async () => {
    const answer = await call<{ epoch: number; cursor: number; epochState?: string }>(`${base}/state`);
    if (disposed) return;
    cursor ??= answer.cursor;
    // A service that says why there is no key yet can tell a device the host has not confirmed from a room with none.
    const waiting = answer.epochState === 'waiting-for-roster' ? 'waiting-roster' : 'waiting-epoch';
    setState({ status: answer.epoch >= 1 ? 'ready' : waiting, epoch: answer.epoch });
  };
  /** The changes since the cursor, told in order; the state again when they can move it. */
  const catchUp = async (reset: boolean) => {
    try {
      if (cursor === undefined || state.status !== 'ready' || reset) await readState();
    } catch (error) { failed(error, true); return; }
    if (disposed || cursor === undefined) return;
    try {
      const answer = await call<{ events: VfsChangeEvent[]; cursor: number; resynced?: boolean }>(`${base}/changes?after=${cursor}`);
      if (disposed) return;
      cursor = answer.cursor;
      for (const event of answer.events) tell(asSeenHere(event));
      // Lost track (the runner's cursor went back): the listeners read everything again, as after a new epoch.
      if (answer.resynced) tell({ cursor: answer.cursor, kind: 'epoch-updated', roomId, epoch: state.epoch, at: now(), source: 'remote' });
      if (answer.events.some(e => e.kind === 'epoch-updated')) await readState();
      retryMs = RETRY_FIRST_MS;
    } catch (error) {
      // The state stands (it was just read); what changed is read again shortly.
      failed(error, false);
    }
  };
  /** One read at a time; a refresh asked for meanwhile runs once after it. */
  const refresh = (reset = false) => {
    if (disposed || !started) return;
    pendingReset ||= reset;
    if (running) { pending = true; return; }
    if (retry !== undefined) { clearTimer(retry); retry = undefined; }
    const take = pendingReset;
    pendingReset = false;
    running = catchUp(take).finally(() => {
      running = undefined;
      if (pending && !disposed) { pending = false; refresh(); }
    });
  };
  /** The documents are first used: from now on they are read, and kept up. */
  const start = () => {
    if (started || disposed) return;
    started = true;
    refresh(true);
  };
  /** A change of this page's: its own commit stays `self`, and what it changed is read at once, made or not. */
  const change = async <T extends { commitId?: string }>(path: string, json: Record<string, unknown>) => {
    start();
    changing++;
    try {
      const result = await call<T>(`${base}/${path}`, { method: 'POST', json: { requestId: crypto.randomUUID(), ...json }, timeout: CHANGE_TIMEOUT_MS });
      if (result.commitId) {
        ownCommits.push(result.commitId);
        if (ownCommits.length > OWN_COMMITS_KEPT) ownCommits.splice(0, ownCommits.length - OWN_COMMITS_KEPT);
      }
      return result;
    } finally {
      changing--;
      refresh();
    }
  };
  const read = <T>(path: string) => { start(); return call<T>(path); };
  const withMessage = (opts?: { readonly message?: string }) => (opts?.message !== undefined ? { message: opts.message } : {});

  return {
    state: () => { start(); return state; },
    list: async opts => (await read<{ docs: VfsDocSummary[] }>(`${base}/list${opts?.includeDeleted ? '?deleted=1' : ''}`)).docs,
    read: (nodeIdOrPath, opts) => read<VfsReadDocResult>(`${base}/doc?target=${at(nodeIdOrPath)}${opts?.rev ? `&rev=${at(opts.rev)}` : ''}`),
    write: (nodeIdOrPath, text, opts) => change<VfsSaved>('write', {
      target: nodeIdOrPath, text,
      ...(opts?.createOnly !== undefined ? { createOnly: opts.createOnly } : {}),
      ...(opts?.baseRev !== undefined ? { baseRev: opts.baseRev } : {}),
      ...withMessage(opts),
    }),
    history: async (nodeIdOrPath, opts) =>
      (await read<{ entries: VfsHistoryEntry[] }>(`${base}/history?target=${at(nodeIdOrPath)}${opts?.limit !== undefined ? `&limit=${opts.limit}` : ''}`)).entries,
    diff: (nodeIdOrPath, fromRev, toRev) =>
      read<VfsDiffResult>(`${base}/diff?target=${at(nodeIdOrPath)}&from=${at(fromRev)}${toRev !== undefined ? `&to=${at(toRev)}` : ''}`),
    revert: (nodeIdOrPath, targetCommitId, opts) => change<VfsReverted>('revert', {
      target: nodeIdOrPath, commitId: targetCommitId, ...(opts?.baseRev !== undefined ? { baseRev: opts.baseRev } : {}), ...withMessage(opts),
    }),
    remove: (nodeIdOrPath, opts) => change<VfsRemoved>('remove', { target: nodeIdOrPath, ...withMessage(opts) }),
    restore: (nodeIdOrPath, opts) => change<VfsRemoved>('restore', { target: nodeIdOrPath, ...withMessage(opts) }),
    changes: listener => {
      start();
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    refresh,
    dispose: () => {
      disposed = true;
      listeners.clear();
      if (retry !== undefined) { clearTimer(retry); retry = undefined; }
    },
  };
}
