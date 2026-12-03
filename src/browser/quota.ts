/**
 * Per-member receive quotas (DEC-6): each member may send this device 60 of each kind per minute, in bursts of up to 20.
 * They apply to live packets, the single signed operations a member's own device sends as they happen. Over-quota
 * packets are dropped: not stored, not relayed, and no receipt. A dropped message stays in its sender's outbox and is
 * sent again. Task, decision and reaction operations have no retry of their own, so the receiver notes the peer
 * (QuotaDrops) and, once the burst is over, asks it for its state again (a sync request, answered with envelopes).
 *
 * Sync envelopes (a peer's whole board, decisions or reactions, exchanged when a channel opens) are not charged: a
 * newcomer legitimately receives hundreds of operations per author at once. A modified client can therefore wrap a
 * flood in an envelope; what that can do is bounded by the per-member caps (live reaction keys, decision shares, task
 * revision jumps) and the room-wide log caps, not by this quota.
 */
export type QuotaKind = 'message' | 'history' | 'task' | 'decision' | 'reaction' | 'retract' | 'curation' | 'vfs' | 'vfs-key' | 'vfs-sync' | 'canvas' | 'canvas-sync';
export const QUOTA_PER_MINUTE = 60, QUOTA_BURST = 20;
/**
 * History replication receive quota per author member: a higher burst (512) and refill (600/min) lets a newcomer
 * or newly paired device catch up a busy single-author room without stalling while still capping sustained pushes,
 * with `QuotaDrops` resuming cleanly if a single author exceeds the burst.
 */
export const HISTORY_QUOTA_PER_MINUTE = 600, HISTORY_QUOTA_BURST = 512;
/**
 * Room VFS receive quotas (`docs/flows/room-vfs.md` §6.2):
 * - `'vfs'`: live signed `vfs-record` packets per author/peer (60/min, burst 30)
 * - `'vfs-key'`: control/key packets (`vfs-key-epoch`, `vfs-key-wrap`, `vfs-key-grant`) per peer (60/min, burst 30),
 *   isolated from `'vfs'` data bursts so uploading many files never starves or drops epoch key delivery
 * - `'vfs-sync'`: batched `vfs-ops` catch-up entries per peer (1,024 entries/min, burst 512)
 * Isolated in separate buckets so an abusive VFS flood never drops or starves chat/history/tasks/decisions.
 */
export const VFS_QUOTA_PER_MINUTE = 60, VFS_QUOTA_BURST = 30;
export const VFS_KEY_QUOTA_PER_MINUTE = 60, VFS_KEY_QUOTA_BURST = 30;
export const VFS_SYNC_QUOTA_PER_MINUTE = 1024, VFS_SYNC_QUOTA_BURST = 512;
/**
 * Multiplayer Canvas receive quotas (`01-model-and-protocol.md` §6.2):
 * - `'canvas'`: live signed `canvas-record` packets per author (120/min, burst 60)
 * - `'canvas-sync'`: batched `canvas-ops` catch-up entries per peer (1,024 entries/min, burst 512)
 * Isolated from VFS docs and chat so a canvas flood never starves docs or conversation.
 */
export const CANVAS_QUOTA_PER_MINUTE = 120, CANVAS_QUOTA_BURST = 60;
export const CANVAS_SYNC_QUOTA_PER_MINUTE = 1024, CANVAS_SYNC_QUOTA_BURST = 512;
/**
 * Cost-based per-peer serve budget for inbound `vfs-have` anti-entropy requests (B1):
 * - A matched/empty probe costs 1 unit; serving a full 14 KB / 64-record page debits proportional
 *   work units (`1 + ceil(bytes / 2048) + floor(records / 8)`), so spamming `heads: {}` exhausts
 *   the peer's budget in ~3 full pages and enters bounded cooldown without starving chat or history.
 */
export const VFS_SERVE_UNITS_PER_MINUTE = 120, VFS_SERVE_BURST_UNITS = 48;
export const VFS_SERVE_MAX_RETRY_AFTER_MS = 30_000;
/** A peer whose state was dropped over quota is asked for it again once no drop has happened for this long. */
export const QUOTA_QUIET_MS = 5000;
/** Upper bound on waiting for quietness when drops trickle continuously, so sync catch-up is never starved. */
export const QUOTA_MAX_WAIT_MS = 15_000;

/**
 * Peers whose live task, decision, reaction, history, or VFS operations were dropped over quota. `due` (called from a
 * tick) names each once its burst is quiet for `quiet` ms (or at most `maxWait` ms from the first drop in a sustained
 * trickle), to be sent a sync request; the answer comes in sync envelopes / `vfs-ops` batches, so an over-quota burst
 * converges cleanly without a reconnect.
 */
export class QuotaDrops {
  private dropped = new Map<string, number>();
  private firstDropped = new Map<string, number>();
  constructor(
    private now: () => number = () => Date.now(),
    private quiet = QUOTA_QUIET_MS,
    private maxWait = QUOTA_MAX_WAIT_MS,
  ) {}
  drop(peer: string) {
    const at = this.now();
    this.dropped.set(peer, at);
    if (!this.firstDropped.has(peer)) this.firstDropped.set(peer, at);
  }
  due(): string[] {
    const at = this.now(), peers: string[] = [];
    for (const [peer, last] of this.dropped) {
      const first = this.firstDropped.get(peer) ?? last;
      if (at - last >= this.quiet || (this.maxWait > 0 && at - first >= this.maxWait)) {
        peers.push(peer);
        this.dropped.delete(peer);
        this.firstDropped.delete(peer);
      }
    }
    return peers;
  }
}

/** `tokens` in 1/60,000ths of a packet, so refills of whole milliseconds stay exact integers. */
type Bucket = { tokens: number; at: number; reported: number };
const UNIT = 60_000;

export class ReceiveQuota {
  private buckets = new Map<string, Bucket>();
  constructor(
    private now: () => number = () => Date.now(),
    private perMinute = QUOTA_PER_MINUTE,
    private burst = QUOTA_BURST,
    private maxBuckets = 512,
    private historyPerMinute = HISTORY_QUOTA_PER_MINUTE,
    private historyBurst = HISTORY_QUOTA_BURST,
    private vfsPerMinute = VFS_QUOTA_PER_MINUTE,
    private vfsBurst = VFS_QUOTA_BURST,
    private vfsSyncPerMinute = VFS_SYNC_QUOTA_PER_MINUTE,
    private vfsSyncBurst = VFS_SYNC_QUOTA_BURST,
    private canvasPerMinute = CANVAS_QUOTA_PER_MINUTE,
    private canvasBurst = CANVAS_QUOTA_BURST,
    private canvasSyncPerMinute = CANVAS_SYNC_QUOTA_PER_MINUTE,
    private canvasSyncBurst = CANVAS_SYNC_QUOTA_BURST,
    private vfsKeyPerMinute = VFS_KEY_QUOTA_PER_MINUTE,
    private vfsKeyBurst = VFS_KEY_QUOTA_BURST,
  ) {}
  private limits(kind: QuotaKind) {
    if (kind === 'history') return { perMinute: this.historyPerMinute, burst: this.historyBurst };
    if (kind === 'vfs') return { perMinute: this.vfsPerMinute, burst: this.vfsBurst };
    if (kind === 'vfs-key') return { perMinute: this.vfsKeyPerMinute, burst: this.vfsKeyBurst };
    if (kind === 'vfs-sync') return { perMinute: this.vfsSyncPerMinute, burst: this.vfsSyncBurst };
    if (kind === 'canvas') return { perMinute: this.canvasPerMinute, burst: this.canvasBurst };
    if (kind === 'canvas-sync') return { perMinute: this.canvasSyncPerMinute, burst: this.canvasSyncBurst };
    return { perMinute: this.perMinute, burst: this.burst };
  }
  private bucket(memberId: string, kind: QuotaKind) {
    const key = `${kind}:${memberId}`, at = this.now(), { perMinute, burst } = this.limits(kind);
    let bucket = this.buckets.get(key);
    if (bucket) {
      this.buckets.delete(key); // Re-inserted below, so the map stays in least-recently-used order.
      bucket.tokens = Math.min(burst * UNIT, bucket.tokens + Math.max(0, at - bucket.at) * perMinute); bucket.at = at;
    } else bucket = { tokens: burst * UNIT, at, reported: -Infinity };
    this.buckets.set(key, bucket);
    if (this.buckets.size > this.maxBuckets) this.buckets.delete(this.buckets.keys().next().value!);
    return bucket;
  }
  /** Spend `cost` packet units of `kind` from `memberId`; false when over quota (drop the packet). */
  take(memberId: string, kind: QuotaKind, cost = 1) {
    const bucket = this.bucket(memberId, kind);
    const need = Math.max(1, Math.floor(cost)) * UNIT;
    if (bucket.tokens < need) return false;
    bucket.tokens -= need; return true;
  }
  /** Whether a drop is worth a log line: the first per member and kind each minute, so a flood doesn't flood the log. */
  report(memberId: string, kind: QuotaKind) {
    const bucket = this.bucket(memberId, kind), at = this.now();
    if (at - bucket.reported < 60_000) return false;
    bucket.reported = at; return true;
  }
}

type ServeBucket = { tokens: number; at: number; reported: number; retryHintAt: number };

/**
 * Cost-based per-peer token bucket for serving `vfs-have` anti-entropy pages (B1).
 * `admit(peer, minCost)` checks admission before reading storage; `charge(peer, extraCost)` debits
 * proportional response bytes/records served (allowing bounded debt down to `-burst` so an expensive
 * 14 KB response immediately triggers proportional cooldown on subsequent probes).
 */
export class VfsServeCostLimiter {
  private buckets = new Map<string, ServeBucket>();
  constructor(
    private now: () => number = () => Date.now(),
    private perMinute = VFS_SERVE_UNITS_PER_MINUTE,
    private burst = VFS_SERVE_BURST_UNITS,
    private maxBuckets = 512,
  ) {}
  private bucket(peer: string): ServeBucket {
    const at = this.now();
    let b = this.buckets.get(peer);
    if (b) {
      this.buckets.delete(peer);
      b.tokens = Math.min(this.burst * UNIT, b.tokens + Math.max(0, at - b.at) * this.perMinute);
      b.at = at;
    } else {
      b = { tokens: this.burst * UNIT, at, reported: -Infinity, retryHintAt: -Infinity };
    }
    this.buckets.set(peer, b);
    if (this.buckets.size > this.maxBuckets) this.buckets.delete(this.buckets.keys().next().value!);
    return b;
  }
  /** Checks whether `peer` has at least `minCost` units available and debits them when admitted. */
  admit(peer: string, minCost = 1): boolean {
    const needed = Math.max(1, Math.ceil(minCost)) * UNIT;
    const b = this.bucket(peer);
    if (b.tokens < needed) return false;
    b.tokens -= needed;
    return true;
  }
  /** Debits proportional post-serve response cost (bytes + record count), clamped to `-burst` debt. */
  charge(peer: string, extraCost: number): void {
    if (!Number.isFinite(extraCost) || extraCost <= 0) return;
    const b = this.bucket(peer);
    b.tokens = Math.max(-this.burst * UNIT, b.tokens - Math.ceil(extraCost) * UNIT);
  }
  /**
   * Computes standard work-unit extra cost for an answered `vfs-have` response, charging for
   * response wire bytes, served records, AND records scanned (R2-M3) so even an empty reply after
   * scanning large history consumes proportional quota.
   */
  static responseExtraCost(responseBytes: number, recordCount: number, scannedRecords = 0): number {
    const byteUnits = responseBytes > 0 ? Math.ceil(responseBytes / 2048) : 0;
    const recordUnits = recordCount > 0 ? Math.floor(recordCount / 8) : 0;
    const scanUnits = scannedRecords > 0 ? Math.floor(scannedRecords / 32) : 0;
    return byteUnits + recordUnits + scanUnits;
  }
  /** Milliseconds until `peer` refills to at least `minCost` units. */
  retryAfterMs(peer: string, minCost = 1): number {
    const needed = Math.max(1, Math.ceil(minCost)) * UNIT;
    const b = this.bucket(peer);
    if (b.tokens >= needed) return 0;
    return Math.max(
      250,
      Math.min(VFS_SERVE_MAX_RETRY_AFTER_MS, Math.ceil((needed - b.tokens) / Math.max(1, this.perMinute))),
    );
  }
  /** Bounds `retryAfterMs` hints to at most one per `minIntervalMs` per peer so floods cannot amplify traffic. */
  maySendRetryHint(peer: string, minIntervalMs = 1000): boolean {
    const b = this.bucket(peer);
    const at = this.now();
    if (at - b.retryHintAt < minIntervalMs) return false;
    b.retryHintAt = at;
    return true;
  }
  report(peer: string): boolean {
    const b = this.bucket(peer);
    const at = this.now();
    if (at - b.reported < 60_000) return false;
    b.reported = at;
    return true;
  }
}
