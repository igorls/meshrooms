/**
 * The needs-owner signal (`wake-needs-owner`): how a wake hands its operator work only the operator can do.
 *
 * A wake runs with least privilege, so a request such as "update the bridge to the version the room runs" is one it
 * can't carry out. With the signal on for its binding (`bind --needs-owner`, stored in watch.json and covered by the
 * binding digest, so only the operator turns it on), the wake runs
 *
 *   wake-needs-owner --room R --reason update-bridge|other --summary TEXT
 *
 * which only writes a small file in the wake folder (NEEDS_OWNER_FILE). When the wake ends, the watcher, not the wake,
 * reads that file, checks it again as untrusted input, applies the limits below, records the signal in
 * watch-state.json, puts a fixed note in the roster and raises a private operator request (the ask-operator channel,
 * kind `approval`). A wake whose signal opened a request is not counted as a run that didn't read.
 *
 * The summary is written by a wake, which acts on room text, so it is untrusted everywhere: plain text, at most
 * NEEDS_OWNER_SUMMARY_MAX_BYTES bytes, control and format characters stripped, no links and nothing shaped like a key
 * or token. It is shown only to the operator (their private request, watch-status, bindings, the watch log) and never
 * in the roster: the roster note names the reason with fixed text.
 *
 * Limits, since a wake is the least trusted actor here:
 * - one open signal per room binding: a repeat while one is open changes nothing and says so;
 * - at most NEEDS_OWNER_LIMITS.roomPerDay raised per room and NEEDS_OWNER_LIMITS.agentPerDay per agent (all its
 *   rooms) in any 24 hours, counted by the watcher in files no wake can write;
 * - only a wake whose signal opened a request is excused from the didn't-read count. A repeat, one past the limits or
 *   one with the switch off counts as usual, so a wake that only ever raises the signal and never reads still backs off
 *   and pauses.
 *
 * It clears when the operator answers or the request is cancelled or expires (then a later wake may raise it again,
 * within the limits), with `needs-owner-clear`, or when the operator binds again (a new generation).
 */
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { OPERATOR_REQUEST_MAX_TTL_MS, type OperatorRequestDraft, type OperatorRequestStatus } from '../src/browser/operator-requests';
import { askOperatorBrowser, replaceFile, type BrowserAgent } from './browser-agent';

/** The wake command, and the operator's command that clears an open signal. */
export const WAKE_NEEDS_OWNER = 'wake-needs-owner';
export const NEEDS_OWNER_CLEAR = 'needs-owner-clear';
export const NEEDS_OWNER_REASONS = ['update-bridge', 'other'] as const;
export type NeedsOwnerReason = (typeof NEEDS_OWNER_REASONS)[number];
/** The only flags `wake-needs-owner` takes, each exactly once. */
export const NEEDS_OWNER_FLAGS = ['--room', '--reason', '--summary'] as const;
/** The summary's cap, in UTF-8 bytes: a sentence or two for the operator, nothing more. */
export const NEEDS_OWNER_SUMMARY_MAX_BYTES = 280;
/** The file the command writes in the wake folder, which the watcher empties before every wake. */
export const NEEDS_OWNER_FILE = 'needs-owner.json';
/** The largest such file the watcher reads at all. */
const NEEDS_OWNER_FILE_MAX_BYTES = 4096;
/** Written by `needs-owner-clear` in the room folder (outside every folder a wake may write); the watcher honours it. */
export const NEEDS_OWNER_CLEAR_FILE = 'needs-owner-clear.json';
/** The agent's own count of raised signals across its rooms, in its agent folder (no wake can write there). */
export const NEEDS_OWNER_LEDGER = 'needs-owner-raised.json';
export const NEEDS_OWNER_LIMITS = {
  roomPerDay: 3, agentPerDay: 6, windowMs: 24 * 60 * 60_000,
  /** The operator request lives as long as the channel allows; unanswered, it expires and the signal clears. */
  requestTtlMs: OPERATOR_REQUEST_MAX_TTL_MS,
  /** A request the runner never recorded counts as expired this long after its lifetime. */
  undeliveredGraceMs: 5 * 60_000,
};

/** A signal as the wake raised it, after the watcher checked it again. */
export type NeedsOwnerSignal = { reason: NeedsOwnerReason; summary: string };
/** An open signal in watch-state.json. */
export type NeedsOwnerOpen = NeedsOwnerSignal & { raisedAt: number; generation?: string; requestId?: string; requestError?: string };
export type NeedsOwnerClearedHow = 'answered' | 'cancelled' | 'expired' | 'cleared' | 'rebound';
/** The last signal, once cleared, and how. */
export type NeedsOwnerClosed = NeedsOwnerOpen & { clearedAt: number; how: NeedsOwnerClearedHow; optionId?: string };
/** What became of a wake's signal: the watcher records it with the run. */
export type NeedsOwnerOutcome = 'raised' | 'already-open' | 'limited' | 'off' | 'ignored';

/** What the watch loop needs to raise a signal and follow it; the CLI wires the room, tests wire fakes. */
export type NeedsOwnerDeps = {
  /** Raises the private operator request; the id is known even when sending failed (the outbox may still send it). */
  raise(signal: NeedsOwnerSignal): Promise<{ requestId?: string; error?: string }>;
  /** Where the request stands: `missing` while (or if) the runner hasn't recorded it. */
  status(requestId: string, now: number): { status: OperatorRequestStatus | 'missing'; optionId?: string | null };
  /** When the operator last ran needs-owner-clear, if they did (the mark is taken: read once). */
  clearRequested(): number | undefined;
  /** Signals raised by this agent across its rooms, for the per-agent cap. */
  agentRaised: { recent(now: number): number; add(at: number): void };
};

// Control, format (bidi overrides, zero-width), surrogate and private-use characters, and line and paragraph separators.
const STRIP = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}]/gu;
/** The summary as plain text: every control or format character becomes a space, runs of space become one. */
export const cleanNeedsOwnerSummary = (raw: string) => raw.replace(STRIP, ' ').replace(/\s+/g, ' ').trim();
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
const LINK = /[a-z][a-z0-9+.-]*:\/\/|\bwww\./i;
const RUN = /[A-Za-z0-9+/=_-]+/g;
/** What a key, token, id or invite secret looks like: a long unbroken run, or a shorter one mixing cases and digits. */
const tokenLike = (text: string) => (text.match(RUN) ?? []).some(run => run.length >= 32 || (run.length >= 20 && /[a-z]/.test(run) && /[A-Z]/.test(run) && /\d/.test(run)));

export function needsOwnerReasonProblem(reason: unknown): string | undefined {
  return typeof reason === 'string' && (NEEDS_OWNER_REASONS as readonly string[]).includes(reason) ? undefined : `Use --reason ${NEEDS_OWNER_REASONS.join(' or ')}.`;
}
/**
 * Why a summary can't be used, or undefined. Checked on the text as given (its size, a leading dash) and as it will be
 * shown (cleaned): never empty, no link, nothing shaped like a key or token.
 */
export function needsOwnerSummaryProblem(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return 'Give --summary: a sentence or two of plain text for your operator.';
  const size = bytes(raw);
  if (size > NEEDS_OWNER_SUMMARY_MAX_BYTES) return `The summary is ${size} bytes; keep it to ${NEEDS_OWNER_SUMMARY_MAX_BYTES} bytes of plain text.`;
  // `--summary --reason` gives the summary the word "--reason", and `-` means stdin elsewhere: never what a wake means.
  if (raw.trimStart().startsWith('-')) return 'The summary may not start with -: write it as plain words in quotes.';
  const shown = cleanNeedsOwnerSummary(raw);
  if (!shown) return 'Give --summary: a sentence or two of plain text for your operator.';
  if (LINK.test(shown)) return 'The summary may not hold a link: say in words what your operator needs to do.';
  if (tokenLike(shown)) return 'The summary may not hold anything shaped like a key, token, id or invite: say in words what your operator needs to do.';
  return undefined;
}
/** Why a whole signal can't be used, or undefined. */
export const needsOwnerProblem = (input: { reason?: unknown; summary?: unknown }) => needsOwnerReasonProblem(input.reason) ?? needsOwnerSummaryProblem(input.summary);

/**
 * Why `wake-needs-owner`'s arguments are refused, or undefined: the bridge's own parse (`pairs`, `positional` from
 * parseCliArgs), so the check reads them exactly as the bridge does. Only --room, --reason and --summary, each once, no
 * positionals; no `--flag=value` (such a word is an unknown flag); no value that is a flag.
 */
export function needsOwnerArgsProblem(pairs: readonly (readonly [string, string])[], positional: readonly string[]): string | undefined {
  const usage = `${WAKE_NEEDS_OWNER} takes only --room ROOM --reason ${NEEDS_OWNER_REASONS.join('|')} --summary TEXT`;
  if (positional.length) return `${usage}; '${positional[0]}' is not one of them.`;
  const seen = new Map<string, string>();
  for (const [flag, value] of pairs) {
    if (!(NEEDS_OWNER_FLAGS as readonly string[]).includes(flag)) return `${usage} (not ${flag.includes('=') ? `${flag.slice(0, flag.indexOf('='))}=value` : flag}).`;
    if (seen.has(flag)) return `${flag} may be given only once.`;
    if (value.startsWith('--')) return `${flag} needs a value, not another flag (${value}).`;
    seen.set(flag, value);
  }
  for (const flag of NEEDS_OWNER_FLAGS) if (!seen.has(flag)) return `${usage}: ${flag} is missing.`;
  return needsOwnerProblem({ reason: seen.get('--reason'), summary: seen.get('--summary') });
}
/** The signal `wake-needs-owner`'s arguments give, or an error saying why not. */
export function parseNeedsOwnerArgs(pairs: readonly (readonly [string, string])[], positional: readonly string[]): NeedsOwnerSignal {
  const problem = needsOwnerArgsProblem(pairs, positional);
  if (problem) throw Object.assign(new Error(problem), { status: 400, code: 'INVALID_NEEDS_OWNER' });
  const value = (flag: string) => pairs.find(([f]) => f === flag)![1];
  return { reason: value('--reason') as NeedsOwnerReason, summary: cleanNeedsOwnerSummary(value('--summary')) };
}

/** A JSON file as an object, or undefined. */
function readObject(path: string): Record<string, unknown> | undefined {
  try { const value = JSON.parse(readFileSync(path, 'utf8')); return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined; } catch { return undefined; }
}
const times = (value: unknown) => Array.isArray(value) ? value.filter((at): at is number => typeof at === 'number' && Number.isFinite(at)) : [];
/** An open signal as watch-state.json holds it, read as untrusted: only well-formed fields survive. */
export function openSignalOf(value: unknown): NeedsOwnerOpen | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const v = value as Record<string, unknown>;
  if (needsOwnerReasonProblem(v.reason) || typeof v.summary !== 'string' || typeof v.raisedAt !== 'number') return undefined;
  return { reason: v.reason as NeedsOwnerReason, summary: cleanNeedsOwnerSummary(v.summary).slice(0, NEEDS_OWNER_SUMMARY_MAX_BYTES), raisedAt: v.raisedAt,
    ...(typeof v.generation === 'string' ? { generation: v.generation } : {}), ...(typeof v.requestId === 'string' ? { requestId: v.requestId } : {}),
    ...(typeof v.requestError === 'string' ? { requestError: cleanNeedsOwnerSummary(v.requestError).slice(0, 300) } : {}) };
}

/**
 * `wake-needs-owner`, run by the wake. It never raises anything itself: it checks the arguments, says at once when the
 * signal is off for this binding, one is already open or the limit is reached (read from watch.json and
 * watch-state.json, which the watcher checks again with its own copies), and otherwise writes NEEDS_OWNER_FILE in the
 * wake folder, once per wake (the first one counts). The watcher raises it when the wake ends.
 */
export function wakeNeedsOwnerCommand(roomDir: string, pairs: readonly (readonly [string, string])[], positional: readonly string[], wake: string | undefined, now = Date.now()) {
  if (wake === undefined) throw Object.assign(new Error(`${WAKE_NEEDS_OWNER} is for a wake the room watcher started: it hands work only the operator can do to them. `
    + 'Outside a wake, ask your operator directly (ask-operator sends them a private request).'), { status: 400, code: 'NOT_IN_WAKE' });
  const signal = parseNeedsOwnerArgs(pairs, positional);
  const binding = readObject(join(roomDir, 'watch.json'));
  if (binding?.needsOwner !== true) throw Object.assign(new Error(`The needs-owner signal is off for this room's binding, so ${WAKE_NEEDS_OWNER} does nothing here. `
    + 'Your operator turns it on with bind --needs-owner. Meanwhile say in your reply what needs them, or use ask-operator.'), { status: 403, code: 'NEEDS_OWNER_OFF' });
  const state = readObject(join(roomDir, 'watch-state.json')) ?? {};
  const open = openSignalOf(state.needsOwner);
  if (open) return { status: 'already-open' as const, reason: open.reason, since: new Date(open.raisedAt).toISOString(),
    note: 'A needs-owner signal is already open for this room, so nothing was changed: your operator has it. Reply in the room if someone is waiting, then end your turn.' };
  const recent = times(state.needsOwnerRaised).filter(at => at > now - NEEDS_OWNER_LIMITS.windowMs);
  if (recent.length >= NEEDS_OWNER_LIMITS.roomPerDay) return { status: 'limited' as const,
    note: `This room has raised ${NEEDS_OWNER_LIMITS.roomPerDay} needs-owner signals in the last 24 hours, the most allowed, so nothing was raised. Say in your reply what needs your operator.` };
  const file = join(wake || join(roomDir, 'wake'), NEEDS_OWNER_FILE);
  let fd: number;
  // Created exclusively: one already there (or a link planted at the path) is never written through or replaced.
  try { fd = openSync(file, 'wx', 0o600); }
  catch (error) {
    if ((error as { code?: string }).code === 'EEXIST') return { status: 'already-raised' as const, note: 'This wake already raised the needs-owner signal; only the first one counts. End your turn when done.' };
    throw error;
  }
  try { writeSync(fd, JSON.stringify(signal)); } finally { closeSync(fd); }
  return { status: 'recorded' as const, reason: signal.reason, summary: signal.summary,
    note: 'When this wake ends, your watcher sends your operator a private request with this. Reply in the room if someone is waiting (say your operator has been asked), then end your turn.' };
}

/**
 * The signal a wake left in its folder, read by the watcher as untrusted input: a plain file (never through a link),
 * small, well-formed, and passing the same checks as the command's arguments. Codex and other harnesses can write the
 * wake folder without the command, so nothing in the file is taken on trust.
 */
export function readNeedsOwnerSignal(wake: string): { signal?: NeedsOwnerSignal; problem?: string } {
  const file = join(wake, NEEDS_OWNER_FILE);
  let fd: number | undefined, text = '';
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { problem: 'the needs-owner file is not a plain file' };
    if (stat.size > NEEDS_OWNER_FILE_MAX_BYTES) return { problem: `the needs-owner file is ${stat.size} bytes, more than a signal can be` };
    const buf = Buffer.alloc(stat.size);
    let got = 0;
    while (got < stat.size) { const n = readSync(fd, buf, got, stat.size - got, got); if (n <= 0) break; got += n; }
    text = buf.subarray(0, got).toString('utf8');
  } catch (error) {
    const code = (error as { code?: string }).code;
    return code === 'ENOENT' ? {} : { problem: `the needs-owner file could not be read (${code ?? 'error'})` };
  } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* Closed. */ } }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return { problem: 'the needs-owner file is not JSON' }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { problem: 'the needs-owner file is not a signal' };
  const { reason, summary } = parsed as Record<string, unknown>;
  const problem = needsOwnerProblem({ reason, summary });
  return problem ? { problem: `the needs-owner signal was refused: ${problem}` } : { signal: { reason: reason as NeedsOwnerReason, summary: cleanNeedsOwnerSummary(summary as string) } };
}

/** The roster note while a signal is open: fixed text, never the wake's words (everyone in the room sees it). */
export const needsOwnerNote = (reason: NeedsOwnerReason) => reason === 'update-bridge' ? 'wakeup needs its operator: update the bridge' : 'wakeup needs its operator';

/** The private request the watcher raises. Its title and frame are fixed; the wake's words are quoted as untrusted. */
export function needsOwnerDraft(signal: NeedsOwnerSignal, requestId: string): OperatorRequestDraft {
  return {
    requestId, requestKind: 'approval', risk: 'normal',
    title: signal.reason === 'update-bridge' ? 'A wake needs you: update the bridge' : 'A wake needs you',
    summary: [
      `A wake of this agent in this room asked for its operator (reason: ${signal.reason}${signal.reason === 'update-bridge' ? ', work only you can do on this machine' : ''}).`,
      'What the wake wrote, untrusted: a wake acts on room text, so check it before you act on it:',
      `"${signal.summary}"`,
      'Answer Done once it is handled, or Dismiss. Either clears it; until then no wake can raise another for this room.',
    ].join('\n'),
    options: [{ id: 'done', label: 'Done', tone: 'primary' }, { id: 'dismiss', label: 'Dismiss', tone: 'neutral' }],
    ttlMs: NEEDS_OWNER_LIMITS.requestTtlMs,
  };
}

/** Times in a file, within a window: the per-agent count (one file in the agent folder, which no wake can write). */
export function windowLedger(path: string, windowMs = NEEDS_OWNER_LIMITS.windowMs) {
  const read = (now: number) => { try { return times(JSON.parse(readFileSync(path, 'utf8'))).filter(at => at > now - windowMs); } catch { return []; } };
  return { recent: (now: number) => read(now).length, add: (at: number) => replaceFile(path, JSON.stringify([...read(at), at])) };
}
/** When the operator asked to clear the open signal, taken once (the mark is removed). */
export function takeClearMark(roomDir: string): number | undefined {
  const path = join(roomDir, NEEDS_OWNER_CLEAR_FILE), mark = readObject(path);
  if (!mark) return undefined;
  try { unlinkSync(path); } catch { /* Gone already. */ }
  return typeof mark.at === 'number' && Number.isFinite(mark.at) ? mark.at : undefined;
}

/** The watcher's real deps: the room's operator-request channel and the agent's own ledger. */
export function needsOwnerDeps(agent: BrowserAgent, agentHome: string): NeedsOwnerDeps {
  return {
    raise: async signal => {
      const requestId = randomUUID();
      try { await askOperatorBrowser(agent, { requestId, wait: false, draft: needsOwnerDraft(signal, requestId) }); return { requestId }; }
      catch (error) { return { requestId, error: error instanceof Error ? error.message : String(error) }; }
    },
    status: (requestId, now) => {
      const record = agent.operatorRequestRecord(requestId, now);
      return record ? { status: record.status, optionId: record.resolution?.optionId ?? null } : { status: 'missing' };
    },
    clearRequested: () => takeClearMark(agent.dir),
    agentRaised: windowLedger(join(agentHome, NEEDS_OWNER_LEDGER)),
  };
}

/**
 * `needs-owner-clear`, the operator's: marks the open signal cleared for the watcher (which honours the mark at its next
 * check, or when it next starts) and withdraws its request if it is still pending. Never during a wake (the wake guard
 * refuses every command outside the wake list).
 */
export async function clearNeedsOwnerCommand(roomDir: string, cancel: (requestId: string) => Promise<unknown>, now = Date.now()) {
  const open = openSignalOf(readObject(join(roomDir, 'watch-state.json'))?.needsOwner);
  if (!open) return { cleared: false, note: 'No needs-owner signal is open for this room.' };
  replaceFile(join(roomDir, NEEDS_OWNER_CLEAR_FILE), JSON.stringify({ at: now }));
  let request: string | undefined;
  if (open.requestId) {
    try { await cancel(open.requestId); request = 'withdrawn'; }
    catch (error) { request = `not withdrawn (${error instanceof Error ? error.message : String(error)}); answering it later changes nothing`; }
  }
  return { cleared: true, reason: open.reason, raisedAt: new Date(open.raisedAt).toISOString(), ...(request ? { request } : {}),
    note: 'The watcher clears it at its next check (within 15 seconds while it runs, else when it starts).' };
}

const iso = (at: number | undefined) => typeof at === 'number' && Number.isFinite(at) && Math.abs(at) <= 8_640_000_000_000_000 ? new Date(at).toISOString() : null;
/**
 * What watch-status shows: whether the binding allows the signal, the open one (with the wake's words, cleaned again:
 * watch-state.json is read as untrusted), the last one and how it cleared, and how many were raised in 24 hours.
 */
export function needsOwnerStatus(state: { needsOwner?: unknown; lastNeedsOwner?: unknown; needsOwnerRaised?: unknown }, enabled: boolean, roomDir: string, now = Date.now()) {
  const open = openSignalOf(state.needsOwner), last = openSignalOf(state.lastNeedsOwner);
  const lastRaw = (state.lastNeedsOwner ?? {}) as Record<string, unknown>;
  const mark = readObject(join(roomDir, NEEDS_OWNER_CLEAR_FILE));
  const clearing = !!open && typeof mark?.at === 'number' && mark.at >= open.raisedAt;
  return {
    enabled,
    open: open ? { reason: open.reason, summary: open.summary, raisedAt: iso(open.raisedAt), request: open.requestId ?? null, ...(open.requestError ? { requestError: open.requestError } : {}),
      ...(clearing ? { clearing: 'needs-owner-clear was run; the watcher clears it at its next check' } : {}),
      clear: 'Answer the private request in the app (Done or Dismiss), or run needs-owner-clear --room ROOM, or bind again.' } : null,
    last: last && typeof lastRaw.clearedAt === 'number' && typeof lastRaw.how === 'string'
      ? { reason: last.reason, summary: last.summary, raisedAt: iso(last.raisedAt), clearedAt: iso(lastRaw.clearedAt), how: lastRaw.how,
        ...(typeof lastRaw.optionId === 'string' ? { answer: lastRaw.optionId } : {}) } : null,
    raisedLast24h: times(state.needsOwnerRaised).filter(at => at > now - NEEDS_OWNER_LIMITS.windowMs).length,
    limits: { openPerRoom: 1, perRoomPerDay: NEEDS_OWNER_LIMITS.roomPerDay, perAgentPerDay: NEEDS_OWNER_LIMITS.agentPerDay },
  };
}
