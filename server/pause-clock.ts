/**
 * A host pause (a VM snapshot, a laptop sleep) steps the wall clock by the whole freeze while this
 * process is not running. The monotonic clock does not: on a paused Linux VM it advanced only about
 * 5 s while the wall clock jumped about 25 s, which is under a 5 s threshold past a 1 s tick.
 * Stuck and stale checks read the wall clock, so the pause must be measured the same way. A gap in
 * monotonic time alone under-detects it.
 */
export const PAUSE_GAP_MS = 5_000;

/**
 * Wall-clock excess past `expectedMs` above which a gap is always treated as a host pause, even when
 * `performance.now()` advanced alongside `Date.now()` (as across OS suspend on runtimes backed by
 * Linux `CLOCK_BOOTTIME` or macOS `CLOCK_MONOTONIC`). Synchronous local stalls in the bridge (such as
 * Windows PowerShell process lookups, capped at 2 × `INSPECT_TIMEOUT_MS` = 10 s) stay well below this.
 */
export const PAUSE_WALL_BACKSTOP_MS = 60_000;

/**
 * How much of a wall-clock gap was a pause. `expectedMs` is the sleep or tick this loop asked for
 * (1 s for the runner, 2 s for the daemon). When `monoElapsedMs` is given (from `performance.now()`),
 * synchronous event-loop stalls under {@link PAUSE_WALL_BACKSTOP_MS} that advance both clocks together
 * are excluded so slow local work (like a Windows PowerShell process lookup) is not mistaken for a host
 * pause; gaps exceeding `wallBackstopMs` always count as a host pause regardless of `monoElapsedMs` so
 * laptop suspends are detected on every OS clock. Returns 0 when the excess is at most {@link PAUSE_GAP_MS},
 * or on a negative or non-finite reading (clock stepped back).
 */
export function pauseExcess(
  elapsedMs: number,
  expectedMs: number,
  gapMs = PAUSE_GAP_MS,
  monoElapsedMs?: number,
  wallBackstopMs = PAUSE_WALL_BACKSTOP_MS,
): number {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return 0;
  const expected = Number.isFinite(expectedMs) && expectedMs > 0 ? expectedMs : 0;
  const wallExcess = elapsedMs - expected;
  if (Number.isFinite(wallBackstopMs) && wallBackstopMs >= 0 && wallExcess > wallBackstopMs && wallExcess > gapMs) {
    return wallExcess;
  }
  const baseline = monoElapsedMs !== undefined && Number.isFinite(monoElapsedMs) && monoElapsedMs >= 0
    ? Math.max(expected, monoElapsedMs)
    : expected;
  const excess = elapsedMs - baseline;
  return excess > gapMs ? excess : 0;
}

/** One detected host pause interval `[start, end]` in wall-clock milliseconds. */
export type PauseSpan = { start: number; end: number };

/** Returns total detected pause milliseconds overlapping `[from, to]`. */
export type PausedBetween = (from: number, to: number) => number;

const MAX_PAUSE_SPANS = 64;
const FLOOR_SHIFT_WINDOW_MS = 60_000;

/** Tracks detected host pauses so stuck and stale checks exclude paused time without forgiving hung time. */
export type PauseGrace = {
  /**
   * Record one sleep or tick that ended at `now`. Pass `monoElapsedMs` (`performance.now()` delta)
   * when available so local event-loop stalls are not misclassified as host pauses. Returns the
   * pause duration, or 0.
   */
  note(elapsedMs: number, expectedMs: number, now: number, monoElapsedMs?: number): number;
  /** Wall time of the latest detected resume (or active shifted floor), or 0 if none / cleared by backward clock step. */
  readonly resumedAt: number;
  /**
   * `base` raised by the active pause floor. On back-to-back pauses within one stuck window, the
   * floor shifts only by the paused excess rather than resetting to `now`, so repeated pauses
   * cannot hide a hung runner indefinitely. Cleared on a backward wall-clock jump.
   */
  since(base?: number, now?: number): number;
  /** Total paused milliseconds recorded inside `[from, to]`, clamped to `[0, to - from]`. */
  pausedBetween(from: number, to: number): number;
};

export function createPauseGrace(shiftWindowMs = FLOOR_SHIFT_WINDOW_MS): PauseGrace {
  let resumedAt = 0;
  let lastNow = -Infinity;
  const spans: PauseSpan[] = [];
  const resetAfterBackward = (now: number) => {
    resumedAt = 0;
    for (let i = spans.length - 1; i >= 0; i--) {
      if (spans[i]!.end > now) spans.splice(i, 1);
    }
  };
  return {
    note(elapsedMs, expectedMs, now, monoElapsedMs) {
      if (Number.isFinite(now)) {
        if (elapsedMs < 0 || now < lastNow) resetAfterBackward(now);
        lastNow = now;
      } else if (elapsedMs < 0) {
        resumedAt = 0;
        spans.length = 0;
      }
      const excess = pauseExcess(elapsedMs, expectedMs, PAUSE_GAP_MS, monoElapsedMs);
      if (excess > 0 && Number.isFinite(now)) {
        const start = now - excess;
        // Within one stuck window (non-paused running time) of the active floor, shift by only the
        // paused excess rather than resetting to `now`, bounding hung-runner detection under repeated pauses.
        if (resumedAt > 0 && start - resumedAt < shiftWindowMs) {
          resumedAt = Math.min(now, resumedAt + excess);
        } else {
          resumedAt = now;
        }
        const prev = spans.at(-1);
        if (prev && start <= prev.end) prev.end = Math.max(prev.end, now);
        else spans.push({ start, end: now });
        if (spans.length > MAX_PAUSE_SPANS) spans.splice(0, spans.length - MAX_PAUSE_SPANS);
      }
      return excess;
    },
    get resumedAt() { return resumedAt; },
    since(base = 0, now?: number) {
      const active = now !== undefined && Number.isFinite(now) && resumedAt > now ? 0 : resumedAt;
      return Math.max(base, active);
    },
    pausedBetween(from, to) {
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return 0;
      let total = 0;
      for (const span of spans) {
        if (span.end <= from) continue;
        if (span.start >= to) break;
        const overlap = Math.min(to, span.end) - Math.max(from, span.start);
        if (overlap > 0) total += overlap;
      }
      return Math.min(to - from, total);
    },
  };
}

/**
 * A lobby request that never got an HTTP answer. A keep-alive socket that died during a pause
 * fails this way (`The operation timed out`), while a new connection to the same host succeeds.
 * An answer with an HTTP status reached the service and is not this.
 */
export function stalledTransport(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if (typeof (error as { status?: unknown }).status === 'number') return false;
  const name = (error as { name?: string }).name;
  const message = error instanceof Error ? error.message : String(error);
  return name === 'TimeoutError' || name === 'AbortError' || /timed out|did not answer within/i.test(message);
}
