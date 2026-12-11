/**
 * Bounds on roster removal-list growth and per-member device certification rate (#422).
 *
 * Pure TypeScript with zero runtime dependencies (identical in Browser and Bun).
 */
import { MAX_ROSTER_REMOVED, type RemovedRosterEntry } from './relay-crypto';

/** Default maximum distinct devices a non-host member may certify within `MEMBER_CERT_WINDOW_MS`. */
export const MEMBER_CERT_MAX_PER_WINDOW = 10;
/** Default rolling window for per-member device certifications (1 hour). */
export const MEMBER_CERT_WINDOW_MS = 60 * 60_000;

export type PruneRemovedOptions = {
  /** Maximum removal entries to keep in `RosterBody.removed` (default `MAX_ROSTER_REMOVED`). */
  maxRemoved?: number;
  /** Whether the host's keyring has already completed a key turn covering this removal entry. */
  isTurned?: (entry: RemovedRosterEntry) => boolean;
  /** Whether every current workspace holder has already installed the key turn covering this removal. */
  allHoldersInstalled?: (entry: RemovedRosterEntry) => boolean;
  /** Whether the host holds an active VFS or canvas revocation cutoff for this device. */
  hasCutoff?: (deviceId: string) => boolean;
  /** Device ids that should stay pinned in `removed` (e.g. active local removals or still listed by the service). */
  pinnedIds?: ReadonlySet<string>;
};

/**
 * Bounds `entries` to at most `maxRemoved` removal records, returning `{ kept, pruned }` with `kept` sorted by `id`.
 *
 * When `entries.length <= maxRemoved`, nothing is pruned. When over the cap, entries are retained by priority tier
 * (highest kept first), with newest `at` kept first within each tier:
 *   4. Not yet turned by the host's keyring (must stay so the next key turn runs and signs its cutoff).
 *   3. Pinned (active local removal or still listed by the room service).
 *   2. Turned, but not yet installed by all current workspace holders (holders may still need `cut: true` for pending).
 *   1. Revoked or carrying an active revocation cutoff.
 *   0. Retired (non-revoked), turned, all current holders installed, no active cutoff.
 */
export function pruneRemovedEntries(
  entries: readonly RemovedRosterEntry[],
  options: PruneRemovedOptions = {},
): { kept: RemovedRosterEntry[]; pruned: RemovedRosterEntry[] } {
  const maxRemoved = options.maxRemoved ?? MAX_ROSTER_REMOVED;
  if (!Number.isSafeInteger(maxRemoved) || maxRemoved < 0) {
    throw new RangeError('maxRemoved must be a non-negative integer.');
  }
  if (entries.length <= maxRemoved) {
    const kept = [...entries].sort((a, b) => a.id.localeCompare(b.id));
    return { kept, pruned: [] };
  }

  const tierOf = (entry: RemovedRosterEntry): number => {
    const turned = options.isTurned ? options.isTurned(entry) : true;
    if (!turned) return 4;
    if (options.pinnedIds?.has(entry.id)) return 3;
    if (options.allHoldersInstalled && !options.allHoldersInstalled(entry)) return 2;
    if (entry.revoked || options.hasCutoff?.(entry.id)) return 1;
    return 0;
  };

  // Higher tier first; within a tier, newer `at` first; tie-break deterministically by `id`.
  const ranked = entries.map(entry => ({ entry, tier: tierOf(entry) }));
  ranked.sort((a, b) => {
    if (a.tier !== b.tier) return b.tier - a.tier;
    if (a.entry.at !== b.entry.at) return b.entry.at - a.entry.at;
    return a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0;
  });

  const kept = ranked.slice(0, maxRemoved).map(x => x.entry).sort((a, b) => a.id.localeCompare(b.id));
  const pruned = ranked.slice(maxRemoved).map(x => x.entry).sort((a, b) => a.id.localeCompare(b.id));
  return { kept, pruned };
}

export type MemberCertLimiterOptions = {
  /** Max distinct devices a non-host member may certify per rolling window (default `MEMBER_CERT_MAX_PER_WINDOW`). */
  maxPerWindow?: number;
  /** Rolling window duration in ms (default `MEMBER_CERT_WINDOW_MS`). */
  windowMs?: number;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
};

/**
 * Rolling-window per-member limiter on distinct device certifications.
 *
 * Re-checking or re-delivering a certificate for a device already recorded for `memberId` inside the active window is
 * always allowed and does not consume an additional slot. Only distinct new device ids count against `maxPerWindow`.
 */
export class MemberCertLimiter {
  readonly maxPerWindow: number;
  readonly windowMs: number;
  private readonly nowFn: () => number;
  /** `memberId -> Map<deviceId, recordedAt>` */
  private readonly byMember = new Map<string, Map<string, number>>();

  constructor(options: MemberCertLimiterOptions = {}) {
    this.maxPerWindow = options.maxPerWindow ?? MEMBER_CERT_MAX_PER_WINDOW;
    this.windowMs = options.windowMs ?? MEMBER_CERT_WINDOW_MS;
    this.nowFn = options.now ?? (() => Date.now());
    if (!Number.isSafeInteger(this.maxPerWindow) || this.maxPerWindow < 1) {
      throw new RangeError('MemberCertLimiter maxPerWindow must be a positive integer.');
    }
    if (!Number.isSafeInteger(this.windowMs) || this.windowMs < 1) {
      throw new RangeError('MemberCertLimiter windowMs must be a positive integer.');
    }
  }

  private prune(memberId: string, now: number): Map<string, number> | undefined {
    const map = this.byMember.get(memberId);
    if (!map) return undefined;
    const cutoff = now - this.windowMs;
    for (const [devId, at] of map) {
      if (at <= cutoff) map.delete(devId);
    }
    if (map.size === 0) {
      this.byMember.delete(memberId);
      return undefined;
    }
    return map;
  }

  /** Whether `deviceId` is already recorded for `memberId` in the current window. */
  has(memberId: string, deviceId: string, now = this.nowFn()): boolean {
    const map = this.prune(memberId, now);
    return map?.has(deviceId) ?? false;
  }

  /** Number of distinct devices certified by `memberId` in the current window. */
  count(memberId: string, now = this.nowFn()): number {
    return this.prune(memberId, now)?.size ?? 0;
  }

  /** Remaining distinct certification slots for `memberId` in the current window. */
  remaining(memberId: string, now = this.nowFn()): number {
    return Math.max(0, this.maxPerWindow - this.count(memberId, now));
  }

  /** Whether `memberId` is allowed to certify `deviceId` at `now` (already recorded devices are always allowed). */
  allow(memberId: string, deviceId: string, now = this.nowFn()): boolean {
    const map = this.prune(memberId, now);
    if (!map) return true;
    if (map.has(deviceId)) return true;
    return map.size < this.maxPerWindow;
  }

  /**
   * Records a certification of `deviceId` by `memberId` at `now` if allowed.
   * Returns `true` if allowed/recorded (including already-recorded devices), `false` if rate-limited.
   */
  record(memberId: string, deviceId: string, now = this.nowFn()): boolean {
    const map = this.prune(memberId, now);
    if (map?.has(deviceId)) return true;
    if ((map?.size ?? 0) >= this.maxPerWindow) return false;
    if (map) {
      map.set(deviceId, now);
    } else {
      // Bound tracked members so hostile input cannot grow memory indefinitely.
      if (this.byMember.size >= 4096) {
        const oldestKey = this.byMember.keys().next().value;
        if (oldestKey !== undefined) this.byMember.delete(oldestKey);
      }
      this.byMember.set(memberId, new Map([[deviceId, now]]));
    }
    return true;
  }

  /** Milliseconds until `memberId` has a free slot for a new device (`0` if available now). */
  nextAvailableMs(memberId: string, now = this.nowFn()): number {
    const map = this.prune(memberId, now);
    if (!map || map.size < this.maxPerWindow) return 0;
    let earliest = Infinity;
    for (const at of map.values()) {
      if (at < earliest) earliest = at;
    }
    return Number.isFinite(earliest) ? Math.max(0, earliest + this.windowMs - now) : 0;
  }

  clear(): void {
    this.byMember.clear();
  }
}
