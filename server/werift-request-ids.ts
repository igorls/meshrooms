/**
 * werift's candidate pair (0.29.3, and 0.29.4, the latest) keeps the transaction id of every STUN request it receives,
 * to tell a retransmission from a new request, and never lets one go: the consent checks of an open connection, every
 * few seconds on every pair, grow that record for as long as the connection lives. In the machine daemon, which holds
 * every room's connections, it was nearly all of its memory growth: a string and a set entry per check, without end.
 *
 * Only a retransmission repeats an id, and a sender stops retransmitting within its transaction's lifetime (39.5 s with
 * RFC 8489's defaults), so an id is remembered REQUEST_ID_TTL_MS, with margin, and then forgotten: a pair's ids are kept
 * in the order they arrived, and the expired ones at the front go each time one arrives. bridge-webrtc.ts applies this
 * to the class the bridge connects with, as werift loads. Remove it once werift bounds the record itself.
 */
export const REQUEST_ID_TTL_MS = 60_000;
/** Hard upper bound per candidate pair alongside the TTL, capping memory under STUN transaction-id floods. */
export const MAX_REQUEST_IDS_PER_PAIR = 4_096;

type PairClass = { prototype: object };
type Pair = { requestTransactionIds?: unknown; retransmissionsReceived?: unknown };
const remembered = new WeakMap<object, Map<string, number>>();
const BOUNDED = Symbol.for('meshrooms.boundedRequestIds');

/**
 * Replaces the class's noteIncomingRequest with one whose record is bounded, keeping what it answers: false for an id
 * not seen in the last REQUEST_ID_TTL_MS, and true, counting a retransmission, for one seen. Left as werift has it when
 * the class doesn't look as this expects (a werift that changed it). Returns whether it is bounded now.
 */
export function boundIncomingRequestIds(PairClass: PairClass, now: () => number = () => performance.now(), maxEntries = MAX_REQUEST_IDS_PER_PAIR): boolean {
  const proto = PairClass.prototype as Record<string | symbol, unknown>;
  if (proto[BOUNDED]) return true;
  if (typeof proto.noteIncomingRequest !== 'function' || proto.noteIncomingRequest.length !== 1) return false;
  const cap = Math.max(1, Math.floor(maxEntries));
  proto.noteIncomingRequest = function noteIncomingRequest(this: Pair, transactionId: string): boolean {
    const at = now();
    let ids = remembered.get(this);
    if (!ids) {
      ids = new Map();
      remembered.set(this, ids);
      // werift's own record, never used again: anything already in it goes.
      if (this.requestTransactionIds instanceof Set) this.requestTransactionIds.clear();
    }
    for (const [id, seenAt] of ids) {
      if (at - seenAt < REQUEST_ID_TTL_MS) break;
      ids.delete(id);
    }
    if (ids.has(transactionId)) {
      if (typeof this.retransmissionsReceived === 'number') this.retransmissionsReceived++;
      return true;
    }
    while (ids.size >= cap) {
      const oldest = ids.keys().next().value;
      if (oldest === undefined) break;
      ids.delete(oldest);
    }
    ids.set(transactionId, at);
    return false;
  };
  Object.defineProperty(proto, BOUNDED, { value: true });
  return true;
}

/** How many request ids a pair remembers now (tests). */
export const rememberedRequestIds = (pair: object) => remembered.get(pair)?.size ?? 0;
