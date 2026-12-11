/**
 * Peer-channel roster chain exchange (#423): lets a device held behind a peer's proven roster claim ask that peer
 * directly over their authenticated WebRTC channel for the missing roster steps when the room service withholds them
 * or is behind.
 *
 * The peer is only a carrier: every returned step is verified through `catchUpToRoster` / `verifyRoster` (host
 * signatures along the chain, prev hashes, admission/removal rules, clock bounds) exactly like steps from the room
 * service. A device that is itself held refuses to serve chains.
 */
import { canonicalJson, hashRosterBody, type SignedRoster } from './relay-crypto';
import type { RosterChainStep } from './protocol';

/** Most roster steps a peer puts in one `roster-chain-steps` answer. */
export const PEER_ROSTER_CHAIN_MAX_STEPS = 32;
/** Soft byte budget for one `roster-chain-steps` answer once the first step is in. */
export const PEER_ROSTER_CHAIN_MAX_BYTES = 64 * 1024;
/** Hard wire character cap for an incoming `roster-chain-steps` packet (also allows a single large full roster). */
export const PEER_ROSTER_CHAIN_MAX_PACKET_CHARS = 128 * 1024;
/** Hard wire character cap for an incoming `roster-chain-want` packet. */
export const PEER_ROSTER_CHAIN_MAX_WANT_CHARS = 512;
/** How long a requester waits for one `roster-chain-steps` answer from a peer. */
export const PEER_ROSTER_CHAIN_TIMEOUT_MS = 5_000;
/** Most paginated `roster-chain-steps` answers a requester fetches from a peer per catch-up attempt. */
export const PEER_ROSTER_CHAIN_MAX_ANSWERS = 8;
/** Most `roster-chain-want` requests a responder answers per peer within `PEER_ROSTER_CHAIN_RATE_WINDOW_MS`. */
export const PEER_ROSTER_CHAIN_RATE_MAX = 16;
/** Sliding window for per-peer `roster-chain-want` rate limiting. */
export const PEER_ROSTER_CHAIN_RATE_WINDOW_MS = 60_000;
/** Brief wait for an in-progress PeerHello to finish binding before falling back to peer-channel fetch. */
export const PEER_ROSTER_CHAIN_BIND_WAIT_MS = 2_000;

const REQ_ID_PATTERN = /^[\x21-\x7e]{1,64}$/;
const MAX_RATE_PEERS = 256;

export type RosterChainWantPacket = {
  kind: 'roster-chain-want';
  roomId: string;
  id: string;
  since: number;
};

export type RosterChainStepsPacket = {
  kind: 'roster-chain-steps';
  roomId: string;
  id: string;
  since: number;
  steps: RosterChainStep[];
  complete: boolean;
};

export const isRosterChainPacketKind = (kind: unknown): boolean =>
  kind === 'roster-chain-want' || kind === 'roster-chain-steps';

export function isRosterChainWant(value: unknown, roomId: string): value is RosterChainWantPacket {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const p = value as Partial<RosterChainWantPacket>;
  return p.kind === 'roster-chain-want'
    && p.roomId === roomId
    && typeof p.id === 'string' && REQ_ID_PATTERN.test(p.id)
    && typeof p.since === 'number' && Number.isSafeInteger(p.since) && p.since >= 1;
}

export function isRosterChainSteps(value: unknown, roomId: string): value is RosterChainStepsPacket {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const p = value as Partial<RosterChainStepsPacket>;
  return p.kind === 'roster-chain-steps'
    && p.roomId === roomId
    && typeof p.id === 'string' && REQ_ID_PATTERN.test(p.id)
    && typeof p.since === 'number' && Number.isSafeInteger(p.since) && p.since >= 1
    && Array.isArray(p.steps) && p.steps.length <= PEER_ROSTER_CHAIN_MAX_STEPS
    && typeof p.complete === 'boolean';
}

/**
 * Per-peer sliding-window rate limiter for inbound `roster-chain-want` requests.
 */
export class PeerRosterChainLimiter {
  private readonly windows = new Map<string, number[]>();

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly maxRequests = PEER_ROSTER_CHAIN_RATE_MAX,
    private readonly windowMs = PEER_ROSTER_CHAIN_RATE_WINDOW_MS,
  ) {}

  take(peerId: string): boolean {
    const at = this.now();
    const cutoff = at - this.windowMs;
    let times = this.windows.get(peerId);
    if (times) {
      times = times.filter(t => t > cutoff);
    } else {
      if (this.windows.size >= MAX_RATE_PEERS) {
        const oldest = this.windows.keys().next().value;
        if (oldest !== undefined) this.windows.delete(oldest);
      }
      times = [];
    }
    if (times.length >= this.maxRequests) {
      this.windows.set(peerId, times);
      return false;
    }
    times.push(at);
    this.windows.set(peerId, times);
    return true;
  }
}

/**
 * Builds a bounded `roster-chain-steps` page from this device's verified local roster history (plus any unpublished
 * rosters it signed as host), starting strictly at `since + 1` in consecutive version order. Pure refreshes (same
 * host, devices, removed, waiting, memberJoins, historyForNewcomers) are compacted to `{ refresh }` steps just like
 * the room service's `listRosterChain`.
 */
export async function buildPeerRosterChain(
  history: readonly SignedRoster[],
  roomId: string,
  since: number,
  options: { maxSteps?: number; maxBytes?: number; maxPacketBytes?: number } = {},
): Promise<{ steps: RosterChainStep[]; complete: boolean }> {
  if (!Number.isSafeInteger(since) || since < 1) return { steps: [], complete: true };
  const maxSteps = Math.max(1, Math.min(options.maxSteps ?? PEER_ROSTER_CHAIN_MAX_STEPS, PEER_ROSTER_CHAIN_MAX_STEPS));
  const maxBytes = Math.max(1024, Math.min(options.maxBytes ?? PEER_ROSTER_CHAIN_MAX_BYTES, PEER_ROSTER_CHAIN_MAX_BYTES));
  const maxPacketBytes = Math.max(maxBytes, Math.min(options.maxPacketBytes ?? (PEER_ROSTER_CHAIN_MAX_PACKET_CHARS - 512), PEER_ROSTER_CHAIN_MAX_PACKET_CHARS - 256));

  const byVersion = new Map<number, SignedRoster>();
  for (const r of history) {
    if (r.body.room === roomId && r.body.version >= since) {
      byVersion.set(r.body.version, r);
    }
  }

  const steps: RosterChainStep[] = [];
  let bytes = 0;
  let prev = byVersion.get(since);
  let nextVersion = since + 1;
  let complete = true;

  while (byVersion.has(nextVersion)) {
    const roster = byVersion.get(nextVersion)!;
    let step: RosterChainStep = { roster };
    if (prev && roster.transfer === undefined && roster.body.tv === undefined && prev.body.tv === undefined) {
      const prevHash = await hashRosterBody(prev.body);
      const rebuilt = { ...prev.body, version: roster.body.version, at: roster.body.at, prev: prevHash };
      if (canonicalJson(rebuilt) === canonicalJson(roster.body)) {
        step = {
          refresh: {
            version: roster.body.version,
            at: roster.body.at,
            signature: roster.signature,
            ...(roster.head === undefined ? {} : { head: roster.head }),
          },
        };
      }
    }
    const stepBytes = JSON.stringify(step).length;
    if (steps.length === 0 && stepBytes > maxPacketBytes) {
      // Single roster exceeds the peer packet cap; cannot send it over the peer channel.
      return { steps: [], complete: false };
    }
    if (steps.length >= maxSteps || (steps.length > 0 && bytes + stepBytes > maxBytes)) {
      complete = false;
      break;
    }
    steps.push(step);
    bytes += stepBytes;
    prev = roster;
    nextVersion++;
  }

  return { steps, complete };
}

type PendingRequest = {
  peerId: string;
  since: number;
  resolve: (answer: { steps: RosterChainStep[]; complete: boolean }) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

/**
 * Tracks in-flight `roster-chain-want` requests on the requester side, matching incoming `roster-chain-steps` answers
 * by `(peerId, id, since)` with strict timeouts and cleanup on peer disconnect or stop.
 */
export class PeerRosterChainClient {
  private readonly pending = new Map<string, PendingRequest>();
  private seq = 0;

  constructor(private readonly roomId: string) {}

  /** Whether there is an active in-flight request to `peerId` (used to gate inbound `roster-chain-steps` while held). */
  hasPending(peerId: string): boolean {
    for (const p of this.pending.values()) {
      if (p.peerId === peerId) return true;
    }
    return false;
  }

  request(
    peerId: string,
    since: number,
    sendRaw: (text: string) => void,
    timeoutMs = PEER_ROSTER_CHAIN_TIMEOUT_MS,
  ): Promise<{ steps: RosterChainStep[]; complete: boolean }> {
    const id = `rc-${++this.seq}-${Math.random().toString(36).slice(2, 10)}`;
    const key = `${peerId}:${id}`;
    const packet: RosterChainWantPacket = { kind: 'roster-chain-want', roomId: this.roomId, id, since };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(key)) return;
        reject(new Error('peer did not answer roster chain request in time'));
      }, timeoutMs);
      this.pending.set(key, { peerId, since, resolve, reject, timer });
      try {
        sendRaw(JSON.stringify(packet));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(key);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  receive(peerId: string, packet: unknown): boolean {
    if (!isRosterChainSteps(packet, this.roomId)) return false;
    const key = `${peerId}:${packet.id}`;
    const entry = this.pending.get(key);
    if (!entry || entry.since !== packet.since) return false;
    clearTimeout(entry.timer);
    this.pending.delete(key);
    entry.resolve({ steps: packet.steps, complete: packet.complete });
    return true;
  }

  cancelPeer(peerId: string, reason = 'peer connection closed'): void {
    for (const [key, entry] of [...this.pending]) {
      if (entry.peerId !== peerId) continue;
      clearTimeout(entry.timer);
      this.pending.delete(key);
      entry.reject(new Error(reason));
    }
  }

  cancelAll(reason = 'stopped'): void {
    for (const [key, entry] of [...this.pending]) {
      clearTimeout(entry.timer);
      this.pending.delete(key);
      entry.reject(new Error(reason));
    }
  }
}
