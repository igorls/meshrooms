import { domainError } from './errors';
import { isValidTopicTag } from './work-topics';
import { validStateAudience, type StateAudience } from './audience';
import { canonicalJson } from './relay-crypto';
import { sha256Hex } from './sha256';
import { deadlineOf, ruledClose, type DecisionRules, type RuledClose } from './decision-rules';

/**
 * Browser-room decisions: a question the room settles by majority of people's votes. Agents open them (the multiplayer
 * form of asking the user a question) and give advice, but only people's votes count. Like tasks, every change is a
 * signed operation between devices that the room service never sees, and every device folds them the same way.
 *
 * New decisions use a hash-linked log:
 * - Content-addressed creates: `decisionId` is the SHA-256 hash of the create body, so a different body is another
 *   decision and a creator cannot rewrite an existing decision.
 * - Hash-linked revisions: every revision > 1 carries `prev` naming the hash(es) of the revision(s) it extends. A
 *   re-close extends the close it replaces so a superseded close is no longer a head; an open sibling branch cannot
 *   reopen a closed decision.
 * - Hash-pinned ballots: closes pin each counted vote by the SHA-256 hash of its signed body, at most one per member.
 * - Contested terminal heads: two or more standing terminal heads make the decision contested (`state: 'open'`,
 *   `contested: true`) until a steward's next close/withdraw extends all of them.
 * - Arrival-independent caps & equivocation: equivocations under `(deviceId, id)` resolve by lower body hash, and
 *   per-member caps keep the best operations by a fixed order with head-close pins exempt.
 *
 * Legacy UUID-addressed decisions from older rooms remain accepted and folded for backwards compatibility.
 */
export type DecisionMode = 'choice' | 'plan-review';
export type DecisionState = 'open' | 'closed' | 'withdrawn';
export type DecisionDraft = { question: string; context: string; mode: DecisionMode; multiSelect?: boolean; options: string[]; askAgents: boolean; closesAt: number | null; topicTag?: string };
export type DecisionOption = { id: string; label: string; addedBy: string };
export type Outcome = {
  result: 'decided' | 'draw' | 'no-votes';
  /** The winning option, or the options that tied. */
  optionIds: string[];
  /** People's votes per option when it closed; agents' advice is never counted. */
  tally: Record<string, number>;
  voters: number; people: number;
};
/** A person's vote a close counted, by the vote's operation id and (for hash-linked closes) its signed body hash. */
export type Counted = { vote: string; hash?: string; memberId: string; optionId: string; optionIds?: string[] };
export type DecisionBody = {
  kind: 'decision'; roomId: string; id: string; deviceId: string; memberId: string; at: number;
  /** The member who opened it; with decisionId, the decision's identity. Only they can sign revision 1. */
  createdBy: string; decisionId: string; revision: number;
  /** SHA-256 hash(es) of parent revision(s) this revision extends (required on revision > 1 for hash-linked decisions). */
  prev?: string[];
  question: string; context: string; mode: DecisionMode;
  /** Allow each voter to select one or more options. Only valid for `choice` mode. */
  multiSelect?: boolean;
  options: DecisionOption[];
  /** Wake every agent (true) or these agents for their advice. */
  askAgents: boolean | string[];
  closesAt: number | null; state: DecisionState; outcome?: Outcome; counted?: Counted[];
  /** Optional nested topic tag (`a/b/c`); absent when untagged. */
  topicTag?: string;
} & StateAudience;
export type VoteBody = {
  kind: 'vote'; roomId: string; id: string; deviceId: string; memberId: string; at: number;
  createdBy: string; decisionId: string; revision: number; optionId: string | null; optionIds?: readonly string[]; comment: string;
} & StateAudience;
export type DecisionPacket = { body: DecisionBody | VoteBody; signature: string };
/** Unsigned envelope for exchanging decisions; each operation inside is verified against its own author's device. */
export type DecisionSync = { kind: 'decisions'; roomId: string; ops: DecisionPacket[] };
/** Request for missing pinned vote ballots by their signed body SHA-256 hashes. */
export type DecisionPinRequest = { kind: 'decision-pins'; roomId: string; hashes: string[] };
/** `former` lists members who left (from the room service's retired devices), so a departed agent is still known as one. */
export type RoomMembers = {
  ownerId?: string;
  members: { id: string; role?: 'human' | 'agent'; operatorId?: string; unconfirmed?: true; joinedAt?: number }[];
  former?: { id: string; role?: 'human' | 'agent' }[];
  /** When false, members whose `joinedAt` is after a members-only decision's audience cannot see it and do not count in `people`. */
  historyForNewcomers?: boolean;
  /** The host's rules for when decisions close (decision-rules.ts). They change when one closes, never what a close is checked for. */
  rules?: DecisionRules;
};
export type Vote = { op: string; hash?: string; memberId: string; optionId: string | null; optionIds?: readonly string[]; comment: string; at: number; counts: boolean };
export type Decision = {
  /** `key` identifies the decision (creator and id); `id` is what people and agents quote. */
  key: string; id: string; question: string; context: string; mode: DecisionMode; multiSelect?: boolean; options: DecisionOption[]; askAgents: boolean | string[];
  closesAt: number | null; state: DecisionState; outcome?: Outcome; createdBy: string; createdAt: number; updatedAt: number; revision: number;
  topicTag?: string;
  votes: Vote[];
  /** For open decisions: people's votes so far, and whether the result can no longer change (a majority is reached, so it closes). */
  tally: Outcome; settled: boolean;
  /** Closed: false while some counted votes haven't reached this device. `uncounted` people's votes arrived after the close. */
  verified: boolean; uncounted: number;
  /** SHA-256 hash(es) of the current head revision(s) for hash-linked decisions (used as `prev` by the next revision). */
  headHashes?: string[];
  /** True when two or more standing terminal heads exist, reopening the decision until a close/withdraw extends all of them. */
  contested?: boolean;
  /** SHA-256 hashes of pinned ballots referenced by a standing close that this device does not yet hold. */
  missingPins?: string[];
} & Omit<RuledClose, 'settled'>;

export const MAX_DECISION_OPS = 8000;
/**
 * Operations one member may hold in a room's decisions log, so nobody can fill the shared cap alone. It bounds what is
 * stored, not lifetime traffic: compaction drops superseded votes, and every device keeps each member's best
 * operations by a fixed order (with head-close pins exempt), so devices fold to the same decisions regardless of arrival.
 */
export const MAX_MEMBER_DECISION_OPS = 400;
/**
 * Devices compact their decisions past this many operations, keeping the log well under MAX_DECISION_OPS
 * and below 0.2.0-beta.18's 4000-op cap until the minimum bridge version advances.
 */
export const COMPACT_DECISIONS_AT = 2000;
export const MAX_OPTIONS = 8;
/** Maximum parent hashes a single merge/resolve revision may reference. */
export const MAX_PREV_HASHES = 64;
/** Maximum missing pin hashes requested in a single `decision-pins` message. */
export const MAX_PIN_REQUEST_HASHES = 64;
/** Maximum specific agents accepted in `askAgents` (sized for ~25-member rooms). */
export const MAX_ASK_AGENTS = 32;
/** Maximum specific agents newly created decisions may name so 0.2.0-beta.18 peers do not drop them. */
export const MAX_ASK_AGENTS_CREATE = 16;
export const PLAN_REVIEW_OPTIONS: Omit<DecisionOption, 'addedBy'>[] = [
  { id: 'approve', label: 'Approve' }, { id: 'changes', label: 'Request changes' }, { id: 'reject', label: 'Reject' }];
const SYNC_CHUNK_CHARS = 15_000;
/** The latest time a Date can hold; a signed time past it is refused (formatting it throws). */
const MAX_TIME = 8_640_000_000_000_000;
const uuid = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9-]{36}$/.test(v);
const sha256 = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
export const isHashLinkedDecisionId = (v: unknown): v is string => sha256(v);
export const isDecisionId = (v: unknown): v is string => uuid(v) || sha256(v);
const optionId = (v: unknown) => typeof v === 'string' && /^[a-z0-9-]{1,36}$/.test(v);
const text = (v: unknown, max: number, required = false) => typeof v === 'string' && v.length <= max && (!required || !!v.trim());
const compareStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Canonical SHA-256 digest of a signed decision or vote body. */
export function decisionOpHash(body: DecisionBody | VoteBody): string {
  return sha256Hex(canonicalJson(body));
}

/** Content-addressed decision id derived from the immutable fields of a revision-1 create body. */
export function createDecisionId(
  b: Pick<DecisionBody, 'kind' | 'roomId' | 'id' | 'deviceId' | 'memberId' | 'createdBy' | 'revision' | 'question' | 'context' | 'mode' | 'multiSelect' | 'options' | 'askAgents' | 'closesAt' | 'state' | 'topicTag'>,
): string {
  return sha256Hex(canonicalJson({
    kind: b.kind,
    roomId: b.roomId,
    id: b.id,
    deviceId: b.deviceId,
    memberId: b.memberId,
    createdBy: b.createdBy,
    revision: b.revision,
    question: b.question,
    context: b.context,
    mode: b.mode,
    ...(b.multiSelect ? { multiSelect: true } : {}),
    options: b.options,
    askAgents: b.askAgents,
    closesAt: b.closesAt,
    state: b.state,
    ...(b.topicTag !== undefined ? { topicTag: b.topicTag } : {}),
  }));
}

const stamp = (b: any, roomId: string) => !!b && b.roomId === roomId && validStateAudience(b) && uuid(b.id) && isDecisionId(b.decisionId) && uuid(b.memberId) && uuid(b.createdBy)
  && typeof b.deviceId === 'string' && /^[a-f0-9]{64}$/.test(b.deviceId) && Number.isSafeInteger(b.at) && b.at > 0 && b.at <= MAX_TIME
  && Number.isSafeInteger(b.revision) && b.revision >= 1 && b.revision <= 1_000_000;

/** Selected option ids for a vote (multi-select aware, falling back to `[optionId]` for older peers). */
export function voteOptionIds(v: { optionId: string | null; optionIds?: readonly string[] }): string[] {
  if (Array.isArray(v.optionIds)) return [...v.optionIds];
  return v.optionId !== null ? [v.optionId] : [];
}

function validOutcome(o: any) {
  return !!o && ['decided', 'draw', 'no-votes'].includes(o.result) && Array.isArray(o.optionIds) && o.optionIds.length <= MAX_OPTIONS && o.optionIds.every(optionId)
    && !!o.tally && typeof o.tally === 'object' && Object.entries(o.tally).length <= MAX_OPTIONS
    && Object.entries(o.tally).every(([k, n]) => optionId(k) && Number.isSafeInteger(n) && (n as number) >= 0)
    && Number.isSafeInteger(o.voters) && o.voters >= 0 && Number.isSafeInteger(o.people) && o.people >= 0;
}
function outcomeMatchesCounted(options: DecisionOption[], counted: Counted[], outcome: Outcome, multiSelect = false) {
  if (outcome.people < counted.length) return false;
  if (!counted.every(c => (c.optionIds ?? [c.optionId]).every(id => options.some(o => o.id === id)))) return false;
  const expected = tallyVotes(options, counted.map(c => ({
    op: c.vote, memberId: c.memberId, optionId: c.optionId,
    ...(c.optionIds ? { optionIds: c.optionIds } : {}), comment: '', at: 0, counts: true,
  })), outcome.people, multiSelect).tally;
  return JSON.stringify(expected.tally) === JSON.stringify(outcome.tally) && expected.voters === outcome.voters && expected.result === outcome.result
    && JSON.stringify([...expected.optionIds].sort()) === JSON.stringify([...outcome.optionIds].sort());
}
function validPrev(prev: unknown, revision: number, hashLinked: boolean): boolean {
  if (revision === 1) return prev === undefined;
  if (prev === undefined) return !hashLinked;
  return Array.isArray(prev) && prev.length >= 1 && prev.length <= MAX_PREV_HASHES
    && prev.every(sha256) && new Set(prev).size === prev.length;
}
export function validDecisionBody(b: any, roomId: string): b is DecisionBody {
  if (!stamp(b, roomId) || b.kind !== 'decision') return false;
  const hashLinked = sha256(b.decisionId);
  const ok = text(b.question, 200, true) && text(b.context, 4000) && ['choice', 'plan-review'].includes(b.mode)
    && (b.multiSelect === undefined || typeof b.multiSelect === 'boolean') && !(b.mode === 'plan-review' && b.multiSelect === true)
    && Array.isArray(b.options) && b.options.length >= 2 && b.options.length <= MAX_OPTIONS
    && b.options.every((o: any) => o && optionId(o.id) && text(o.label, 120, true) && uuid(o.addedBy) && Object.keys(o).length === 3)
    && new Set(b.options.map((o: any) => o.id)).size === b.options.length
    && (b.mode !== 'plan-review' || (b.options.length === PLAN_REVIEW_OPTIONS.length
      && PLAN_REVIEW_OPTIONS.every((o, i) => b.options[i].id === o.id && b.options[i].label === o.label)))
    && (typeof b.askAgents === 'boolean' || (Array.isArray(b.askAgents) && b.askAgents.length <= MAX_ASK_AGENTS && b.askAgents.every(uuid)))
    && (b.closesAt === null || (Number.isSafeInteger(b.closesAt) && b.closesAt > 0 && b.closesAt <= MAX_TIME)) && ['open', 'closed', 'withdrawn'].includes(b.state)
    && (b.state === 'closed' ? validOutcome(b.outcome) && validCounted(b.counted, b.multiSelect === true, hashLinked) && outcomeMatchesCounted(b.options, b.counted, b.outcome, b.multiSelect === true) : b.outcome === undefined && b.counted === undefined)
    && (b.topicTag === undefined || isValidTopicTag(b.topicTag))
    && (b.revision !== 1 || b.memberId === b.createdBy)
    && validPrev(b.prev, b.revision, hashLinked);
  if (!ok) return false;
  if (hashLinked && b.revision === 1 && createDecisionId(b) !== b.decisionId) return false;
  return true;
}
function validCounted(c: any, multiSelect = false, hashLinked = false) {
  if (!Array.isArray(c) || c.length > 256) return false;
  const members = new Set<string>();
  const hashes = new Set<string>();
  for (const v of c) {
    if (!v || !uuid(v.vote) || !uuid(v.memberId) || !optionId(v.optionId)) return false;
    if (hashLinked) {
      if (!sha256(v.hash)) return false;
    } else if (v.hash !== undefined && !sha256(v.hash)) {
      return false;
    }
    const keys = Object.keys(v);
    const expectedKeys = 3 + (v.hash !== undefined ? 1 : 0) + (v.optionIds !== undefined ? 1 : 0);
    if (keys.length !== expectedKeys) return false;
    if (v.optionIds !== undefined) {
      if (!multiSelect || !Array.isArray(v.optionIds)
        || v.optionIds.length < 1 || v.optionIds.length > MAX_OPTIONS
        || !v.optionIds.every(optionId) || new Set(v.optionIds).size !== v.optionIds.length
        || v.optionIds[0] !== v.optionId) return false;
    }
    if (members.has(v.memberId)) return false;
    members.add(v.memberId);
    if (v.hash !== undefined) {
      if (hashes.has(v.hash)) return false;
      hashes.add(v.hash);
    }
  }
  return true;
}
export function validVoteBody(b: any, roomId: string): b is VoteBody {
  if (!stamp(b, roomId) || b.kind !== 'vote' || (b.optionId !== null && !optionId(b.optionId)) || !text(b.comment, 500)) return false;
  if (b.optionIds === undefined) return true;
  if (!Array.isArray(b.optionIds) || b.optionIds.length > MAX_OPTIONS || !b.optionIds.every(optionId)) return false;
  if (new Set(b.optionIds).size !== b.optionIds.length) return false;
  return b.optionIds.length === 0 ? b.optionId === null : b.optionId === b.optionIds[0];
}
export function validDecisionPinRequest(v: unknown, roomId: string): v is DecisionPinRequest {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return r.kind === 'decision-pins' && r.roomId === roomId && Array.isArray(r.hashes)
    && r.hashes.length > 0 && r.hashes.length <= MAX_PIN_REQUEST_HASHES
    && r.hashes.every(sha256);
}

const legacyOrder = (a: DecisionBody, b: DecisionBody) =>
  a.revision - b.revision || compareStr(a.id, b.id) || compareStr(decisionOpHash(a), decisionOpHash(b));
/** Whether `b` comes after `a` among one member's ballots: higher revision, then lower signed body hash. */
const laterVote = (a: VoteBody, b: VoteBody) =>
  b.revision > a.revision || (b.revision === a.revision && decisionOpHash(b) < decisionOpHash(a));
const sameOption = (a: DecisionOption, b: DecisionOption) => a.id === b.id && a.label === b.label && a.addedBy === b.addedBy;
/** Who may change a decision's terms or close it: its creator, the creator's operator, or the host. */
function steward(room: RoomMembers, creator: string, memberId: string) {
  if (memberId === creator || memberId === room.ownerId) return true;
  return room.members.some(m => m.id === creator && !m.unconfirmed && m.role === 'agent' && m.operatorId === memberId);
}

/**
 * What legacy closes find a vote by: the decision it is cast on (its creator and id), its author's member and its id.
 * Hash-linked closes pin votes directly by `decisionOpHash(vote)`.
 */
export const voteKey = (decision: { createdBy: string; decisionId: string }, memberId: string, id: string) =>
  `${decision.createdBy}:${decision.decisionId}:${memberId}:${id}`;

/**
 * Whether a close's outcome follows from the votes it pins: every pinned vote this device holds matches and is that
 * person's latest vote here (so an older, changed vote can't be pinned), no pinned voter is a known agent, and the tally,
 * voters and result are exactly what those votes give.
 */
function honestClose(
  next: DecisionBody,
  heldByHash: Map<string, VoteBody>,
  heldByKey: Map<string, VoteBody>,
  latest: Map<string, VoteBody>,
  room: RoomMembers,
) {
  const counted = next.counted!, outcome = next.outcome!, multiSelect = next.multiSelect === true;
  const hashLinked = sha256(next.decisionId);
  if (outcome.people < counted.length) return false;
  // COL-3: A close claiming zero votes (`counted: []`) cannot silently drop held human votes as uncounted.
  if (counted.length === 0) {
    const prefix = `${next.createdBy}:${next.decisionId}:`;
    for (const [ballotKey, vote] of latest) {
      if (!ballotKey.startsWith(prefix)) continue;
      const ids = voteOptionIds(vote);
      if ((!multiSelect && ids.length > 1) || ids.length === 0 || !ids.every(id => next.options.some(o => o.id === id))) continue;
      if (room.members.some(m => m.id === vote.memberId && !m.unconfirmed && (m.role ?? 'human') === 'human')) return false;
    }
  }
  for (const c of counted) {
    const cIds = c.optionIds ?? [c.optionId];
    const vote = hashLinked && c.hash
      ? heldByHash.get(c.hash)
      : heldByKey.get(voteKey(next, c.memberId, c.vote));
    if (vote) {
      if (vote.createdBy !== next.createdBy || vote.decisionId !== next.decisionId || vote.memberId !== c.memberId || vote.id !== c.vote) return false;
      const vIds = voteOptionIds(vote);
      if (vIds.length !== cIds.length || !vIds.every((id, i) => id === cIds[i])) return false;
    }
    const newest = latest.get(`${next.createdBy}:${next.decisionId}:${c.memberId}`);
    if (newest) {
      const sameBallot = hashLinked && c.hash
        ? decisionOpHash(newest) === c.hash
        : newest.id === c.vote && (!vote || !laterVote(vote, newest));
      if (!sameBallot && (!vote || laterVote(vote, newest))) return false;
    }
    // Agents never count as people, including ones who have since left; members who left before roles were recorded stay accepted.
    if (room.members.some(m => m.id === c.memberId && m.role === 'agent') || room.former?.some(m => m.id === c.memberId && m.role === 'agent')) return false;
    if (!cIds.every(id => next.options.some(o => o.id === id))) return false;
  }
  return outcomeMatchesCounted(next.options, counted, outcome, multiSelect);
}

/** Whether `next` may follow `current` in a legacy UUID decision chain. */
function extendsLegacy(
  current: DecisionBody,
  next: DecisionBody,
  room: RoomMembers,
  heldByHash: Map<string, VoteBody>,
  heldByKey: Map<string, VoteBody>,
  latest: Map<string, VoteBody>,
) {
  if (next.state === 'closed' && !honestClose(next, heldByHash, heldByKey, latest, room)) return false;
  if (current.state !== 'open' || next.revision !== current.revision + 1 || next.mode !== current.mode
    || (next.multiSelect ?? false) !== (current.multiSelect ?? false)) return false;
  if (next.options.length < current.options.length || !current.options.every((o, i) => sameOption(o, next.options[i]))) return false;
  const added = next.options.slice(current.options.length);
  if (added.length && (current.mode === 'plan-review' || added.some(o => o.addedBy !== next.memberId))) return false;
  const terms = next.question !== current.question || next.context !== current.context || next.closesAt !== current.closesAt
    || JSON.stringify(next.askAgents) !== JSON.stringify(current.askAgents) || next.state !== 'open';
  // COL-2: Reject no-op revisions that neither add an option nor change terms/state.
  if (!added.length && !terms) return false;
  // Stewardship follows the creator, never whoever signed the latest revision (e.g. by adding an option).
  return !terms || steward(room, current.createdBy, next.memberId);
}

/** Whether `ancestorHash` is an ancestor of `nodeHash` in `validNodes`. */
function isAncestor(validNodes: Map<string, DecisionBody>, ancestorHash: string, nodeHash: string): boolean {
  const stack = [nodeHash];
  const seen = new Set<string>();
  while (stack.length) {
    const h = stack.pop()!;
    if (seen.has(h)) continue;
    seen.add(h);
    const node = validNodes.get(h);
    if (!node?.prev) continue;
    for (const ph of node.prev) {
      if (ph === ancestorHash) return true;
      stack.push(ph);
    }
  }
  return false;
}

/** Deterministic union of options across contested branches, preserving `base` order first. */
function mergeBranchOptions(base: DecisionOption[], branches: DecisionOption[][]): DecisionOption[] {
  const result = [...base];
  const seen = new Set(base.map(o => o.id));
  const extras: DecisionOption[] = [];
  for (const opts of branches) {
    for (const o of opts) {
      if (!seen.has(o.id)) {
        seen.add(o.id);
        extras.push(o);
      }
    }
  }
  extras.sort((a, b) => compareStr(a.id, b.id) || compareStr(a.addedBy, b.addedBy) || compareStr(a.label, b.label));
  return [...result, ...extras].slice(0, MAX_OPTIONS);
}

/** Whether `next` may validly extend `parents` in a hash-linked decision DAG. */
function extendsDag(
  first: DecisionBody,
  parents: { hash: string; body: DecisionBody }[],
  next: DecisionBody,
  validNodes: Map<string, DecisionBody>,
  room: RoomMembers,
  heldByHash: Map<string, VoteBody>,
  heldByKey: Map<string, VoteBody>,
  latest: Map<string, VoteBody>,
): boolean {
  if (next.mode !== first.mode || (next.multiSelect ?? false) !== (first.multiSelect ?? false)) return false;
  const maxParentRev = Math.max(...parents.map(p => p.body.revision));
  if (next.revision !== maxParentRev + 1) return false;
  if (next.state === 'closed' && !honestClose(next, heldByHash, heldByKey, latest, room)) return false;

  if (parents.length === 1) {
    const parent = parents[0]!.body;
    if (next.options.length < parent.options.length || !parent.options.every((o, i) => sameOption(o, next.options[i]))) return false;
    const added = next.options.slice(parent.options.length);
    if (added.length && (first.mode === 'plan-review' || added.some(o => o.addedBy !== next.memberId))) return false;
    const terms = next.question !== parent.question || next.context !== parent.context || next.closesAt !== parent.closesAt
      || JSON.stringify(next.askAgents) !== JSON.stringify(parent.askAgents) || next.state !== parent.state;

    if (parent.state === 'open') {
      if (!added.length && !terms) return false;
      return !terms || steward(room, first.createdBy, next.memberId);
    }
    if (parent.state === 'closed') {
      // A re-close extending a close: steward only, never withdraws a closed decision, and never drops already-counted voters unless they withdrew.
      if (!steward(room, first.createdBy, next.memberId)) return false;
      if (next.state !== 'closed') return false;
      const nextCountedByMember = new Map((next.counted ?? []).map(c => [c.memberId, c]));
      for (const prevC of parent.counted ?? []) {
        if (nextCountedByMember.has(prevC.memberId)) continue;
        // Allowed to drop only if that member's latest held ballot is an explicit withdrawal (empty selection).
        const newest = latest.get(`${next.createdBy}:${next.decisionId}:${prevC.memberId}`);
        if (!newest || voteOptionIds(newest).length > 0) return false;
      }
      const sameCounted = JSON.stringify(parent.counted ?? []) === JSON.stringify(next.counted ?? []);
      if (!added.length && !terms && sameCounted) return false;
      return true;
    }
    // A single withdrawn parent cannot be extended.
    return false;
  }

  // Multi-parent resolution of contested terminal heads: steward only, resolving to closed or withdrawn.
  if (!steward(room, first.createdBy, next.memberId)) return false;
  if (next.state !== 'closed' && next.state !== 'withdrawn') return false;
  if (!parents.every(p => p.body.state !== 'open')) return false;
  // Parents must be pairwise incomparable (no redundant ancestors).
  for (let i = 0; i < parents.length; i++) {
    for (let j = 0; j < parents.length; j++) {
      if (i !== j && isAncestor(validNodes, parents[i]!.hash, parents[j]!.hash)) return false;
    }
  }
  // Every option from every parent must be preserved; any brand-new option must be added by next.memberId.
  const parentOptions = new Map<string, DecisionOption>();
  for (const p of parents) {
    for (const o of p.body.options) {
      if (!next.options.some(no => sameOption(no, o))) return false;
      parentOptions.set(o.id, o);
    }
  }
  for (const o of next.options) {
    if (!parentOptions.has(o.id) && (first.mode === 'plan-review' || o.addedBy !== next.memberId)) return false;
  }
  return true;
}

/** People's votes so far, and whether the result can no longer change (everyone voted, or the leader can't be caught). */
export function tallyVotes(options: DecisionOption[], votes: Vote[], people: number, multiSelect = false): { tally: Outcome; settled: boolean } {
  const counts: Record<string, number> = Object.fromEntries(options.map(o => [o.id, 0]));
  let voters = 0;
  for (const v of votes) {
    if (!v.counts) continue;
    const rawIds = voteOptionIds(v);
    if (!multiSelect && new Set(rawIds).size > 1) continue;
    const ids = [...new Set(rawIds)].filter(id => id in counts);
    if (!ids.length) continue;
    voters++;
    for (const id of ids) counts[id]++;
  }
  const ranked = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  const [first, second] = [ranked[0]?.[1] ?? 0, ranked[1]?.[1] ?? 0];
  const leaders = ranked.filter(([, n]) => n === first && n > 0).map(([id]) => id);
  const remaining = Math.max(0, people - voters);
  const result: Outcome['result'] = !voters ? 'no-votes' : leaders.length > 1 ? 'draw' : 'decided';
  return { tally: { result, optionIds: result === 'no-votes' ? [] : leaders, tally: counts, voters, people },
    settled: people > 0 && (remaining === 0 || first - second > remaining) };
}

/** Resolve equivocations under `(deviceId, id)` deterministically: keep the body with the lower canonical SHA-256 hash. */
function dedupeByOpKey<T extends DecisionBody | VoteBody>(ops: readonly T[]): T[] {
  const byKey = new Map<string, { op: T; hash: string }>();
  for (const op of ops) {
    const k = decisionOpKey(op);
    const h = decisionOpHash(op);
    const prev = byKey.get(k);
    if (!prev || h < prev.hash) byKey.set(k, { op, hash: h });
  }
  return [...byKey.values()].map(v => v.op);
}

/**
 * When `room.historyForNewcomers === false`, count only confirmed human members who can see a decision
 * (joined no later than its visibility threshold, or everyone if any visible op has `visibility: 'room'` or no audienceUntil).
 */
function visiblePeopleCount(
  people: readonly { id: string; joinedAt?: number }[],
  confirmed: readonly { id: string; joinedAt?: number }[],
  decisionOps: readonly (DecisionBody | VoteBody)[],
  first: DecisionBody,
  historyForNewcomers: boolean | undefined,
): number {
  if (historyForNewcomers !== false) return people.length;
  if (first.visibility === 'room' || first.audienceUntil === undefined) return people.length;
  const joinOf = new Map<string, number>();
  for (const m of confirmed) if (m.joinedAt !== undefined) joinOf.set(m.id, m.joinedAt);
  let until = first.audienceUntil;
  const rest: { op: DecisionBody | VoteBody; joined: number }[] = [];
  for (const op of decisionOps) {
    if (op === first) continue;
    const j = joinOf.get(op.memberId);
    if (j !== undefined) rest.push({ op, joined: j });
  }
  rest.sort((a, b) => a.joined - b.joined);
  for (const { op, joined } of rest) {
    if (joined > until) break;
    if (op.visibility === 'room' || op.audienceUntil === undefined) return people.length;
    if (op.audienceUntil > until) until = op.audienceUntil;
  }
  return people.filter(m => m.joinedAt === undefined || m.joinedAt <= until).length;
}

/** The current decisions, oldest first. Votes from people count; agents' votes are advice. */
export function foldDecisions(ops: (DecisionBody | VoteBody)[], room: RoomMembers): Decision[] {
  // A member no trusted device belongs to (rosterMemberView) is neither a person here nor anyone whose vote counts.
  const confirmed = room.members.filter(m => !m.unconfirmed);
  const people = confirmed.filter(m => (m.role ?? 'human') === 'human');
  const roleOf = (id: string) => confirmed.find(m => m.id === id)?.role ?? (confirmed.some(m => m.id === id) ? 'human' : undefined);
  const resolvedOps = dedupeByOpKey(ops);
  const chains = new Map<string, DecisionBody[]>(), ballots = new Map<string, VoteBody>(), heldByKey = new Map<string, VoteBody>(), heldByHash = new Map<string, VoteBody>();
  const opsByDecision = new Map<string, (DecisionBody | VoteBody)[]>();
  for (const op of resolvedOps) {
    const key = `${op.createdBy}:${op.decisionId}`;
    const list = opsByDecision.get(key);
    if (list) list.push(op); else opsByDecision.set(key, [op]);
    if (op.kind === 'decision') chains.set(key, [...(chains.get(key) || []), op]);
    else {
      heldByHash.set(decisionOpHash(op), op);
      const k = voteKey(op, op.memberId, op.id), had = heldByKey.get(k);
      if (!had || laterVote(had, op)) heldByKey.set(k, op);
      const ballot = `${key}:${op.memberId}`, seen = ballots.get(ballot);
      if (!seen || laterVote(seen, op)) ballots.set(ballot, op);
    }
  }
  const decisions: Decision[] = [];
  for (const [key, chain] of chains) {
    const hashLinked = sha256(chain[0]!.decisionId);
    let first: DecisionBody | undefined;
    let current: DecisionBody;
    let headHashes: string[] | undefined;
    let contested = false;

    if (hashLinked) {
      first = chain.find(op => op.revision === 1 && op.state === 'open' && op.memberId === op.createdBy && op.decisionId === createDecisionId(op));
      if (!first) continue;
      const firstHash = decisionOpHash(first);
      const validNodes = new Map<string, DecisionBody>([[firstHash, first]]);
      const candidates = chain
        .filter(op => op.revision > 1)
        .sort((a, b) => a.revision - b.revision || compareStr(decisionOpHash(a), decisionOpHash(b)));
      for (const op of candidates) {
        if (!op.prev?.length) continue;
        const parents: { hash: string; body: DecisionBody }[] = [];
        let missing = false;
        for (const ph of op.prev) {
          const pb = validNodes.get(ph);
          if (!pb) { missing = true; break; }
          parents.push({ hash: ph, body: pb });
        }
        if (missing) continue;
        if (extendsDag(first, parents, op, validNodes, room, heldByHash, heldByKey, ballots)) {
          validNodes.set(decisionOpHash(op), op);
        }
      }
      const hasChild = new Set<string>();
      for (const node of validNodes.values()) {
        for (const ph of node.prev ?? []) hasChild.add(ph);
      }
      const terminalHeads = [...validNodes.entries()]
        .filter(([h, node]) => node.state !== 'open' && !hasChild.has(h))
        .sort((a, b) => compareStr(a[0], b[0]));
      const openHeads = [...validNodes.entries()]
        .filter(([h, node]) => node.state === 'open' && !hasChild.has(h))
        .sort((a, b) => b[1].revision - a[1].revision || compareStr(a[0], b[0]));

      if (terminalHeads.length === 1) {
        current = terminalHeads[0]![1];
        headHashes = [terminalHeads[0]![0]];
      } else if (terminalHeads.length >= 2) {
        contested = true;
        headHashes = terminalHeads.map(([h]) => h);
        const primary = [...terminalHeads].sort((a, b) => b[1].revision - a[1].revision || compareStr(a[0], b[0]))[0]![1];
        const mergedOptions = mergeBranchOptions(first.options, terminalHeads.map(([, node]) => node.options));
        current = {
          ...primary,
          options: mergedOptions,
          state: 'open',
          revision: Math.max(...terminalHeads.map(([, node]) => node.revision)),
          at: Math.max(...terminalHeads.map(([, node]) => node.at)),
          outcome: undefined,
          counted: undefined,
        };
      } else {
        current = openHeads[0]![1];
        headHashes = [openHeads[0]![0]];
      }
    } else {
      chain.sort(legacyOrder);
      first = chain[0];
      if (!first || first.revision !== 1 || first.state !== 'open' || first.memberId !== first.createdBy) continue;
      current = first;
      for (const op of chain.slice(1)) {
        if (extendsLegacy(current, op, room, heldByHash, heldByKey, ballots)) current = op;
      }
    }

    const multiSelect = current.multiSelect === true;
    const votes: Vote[] = [...ballots.values()].filter(v => {
      if (`${v.createdBy}:${v.decisionId}` !== key || roleOf(v.memberId) === undefined) return false;
      const ids = voteOptionIds(v);
      if (!multiSelect && ids.length > 1) return false;
      return ids.every(id => current.options.some(o => o.id === id));
    }).map(v => {
      const ids = voteOptionIds(v);
      return {
        op: v.id, hash: decisionOpHash(v), memberId: v.memberId, optionId: ids[0] ?? null, ...(multiSelect ? { optionIds: ids } : {}),
        comment: v.comment, at: v.at, counts: roleOf(v.memberId) === 'human',
      };
    }).sort((a, b) => a.at - b.at || compareStr(a.memberId, b.memberId)); // the same on every device
    const eligiblePeople = visiblePeopleCount(people, confirmed, opsByDecision.get(key) ?? [], first, room.historyForNewcomers);
    const live = tallyVotes(current.options, votes, eligiblePeople, multiSelect);

    const ruled = current.state === 'open'
      ? ruledClose(room.rules, live, votes, { closesAt: current.closesAt, createdAt: first.at }) : { settled: true };

    let uncounted = 0;
    let verified = true;
    let missingPins: string[] | undefined;
    if (hashLinked) {
      const pinnedHashes = new Set((current.counted || []).map(c => c.hash!).filter(Boolean));
      const missing = [...pinnedHashes].filter(h => !heldByHash.has(h)).sort();
      uncounted = current.state === 'closed'
        ? votes.filter(v => v.counts && voteOptionIds(v).length > 0 && !pinnedHashes.has(v.hash!)).length
        : 0;
      verified = missing.length === 0 && !(current.state === 'closed' && pinnedHashes.size === 0 && uncounted > 0);
      if (missing.length) missingPins = missing;
    } else {
      const pinned = new Set((current.counted || []).map(c => voteKey(current, c.memberId, c.vote)));
      uncounted = current.state === 'closed'
        ? votes.filter(v => v.counts && voteOptionIds(v).length > 0 && !pinned.has(voteKey(current, v.memberId, v.op))).length
        : 0;
      verified = [...pinned].every(k => heldByKey.has(k)) && !(current.state === 'closed' && pinned.size === 0 && uncounted > 0);
    }

    decisions.push({
      key, id: first.decisionId, question: current.question, context: current.context, mode: current.mode,
      ...(multiSelect ? { multiSelect: true } : {}), options: current.options, askAgents: current.askAgents,
      closesAt: current.closesAt, state: current.state, ...(current.outcome ? { outcome: current.outcome } : {}),
      ...(first.topicTag ? { topicTag: first.topicTag } : {}), createdBy: first.memberId, createdAt: first.at,
      updatedAt: current.at, revision: current.revision, votes, tally: current.outcome ?? live.tally,
      ...ruled, verified, uncounted,
      ...(headHashes ? { headHashes } : {}),
      ...(contested ? { contested: true } : {}),
      ...(missingPins ? { missingPins } : {}),
    });
  }
  return decisions.sort((a, b) => a.createdAt - b.createdAt || compareStr(a.id, b.id));
}

/**
 * Whether a steward's device should close a decision now: a majority is reached (the result can no longer change), the
 * votes the host asked for are in and one option leads, or its deadline (its own or the room's) passed.
 */
export function due(decision: Decision, now: number) {
  const deadline = deadlineOf(decision);
  return decision.state === 'open' && (decision.settled || (decision.settlesAt !== undefined && now >= decision.settlesAt)
    || (deadline !== null && now >= deadline));
}

type Author = { roomId: string; deviceId: string; memberId: string };
const stampOf = (a: Author & { id?: string }) => ({ roomId: a.roomId, id: a.id ?? crypto.randomUUID(), deviceId: a.deviceId, memberId: a.memberId, at: Date.now() });

/** A new decision. Plan reviews always offer Approve / Request changes / Reject. */
export function openDecision(a: Author & { id?: string; question: string; context?: string; mode?: DecisionMode; multiSelect?: boolean; options?: string[]; askAgents?: boolean | string[]; closesAt?: number | null; decisionId?: string; topicTag?: string }): DecisionBody {
  const mode = a.mode ?? 'choice';
  if (mode === 'plan-review' && a.multiSelect) {
    throw domainError('decision-invalid', 'Plan reviews only allow one choice.');
  }
  const labels = mode === 'plan-review' ? PLAN_REVIEW_OPTIONS : (a.options || []).map((label, i) => ({ id: `o${i + 1}`, label: label.trim() }));
  if (a.topicTag !== undefined && !isValidTopicTag(a.topicTag)) throw new Error('Invalid topic tag.');
  if (Array.isArray(a.askAgents) && a.askAgents.length > MAX_ASK_AGENTS_CREATE) {
    throw domainError('decision-invalid', `Name at most ${MAX_ASK_AGENTS_CREATE} specific agents (or ask all agents).`);
  }
  const base = {
    kind: 'decision' as const, ...stampOf(a), createdBy: a.memberId, revision: 1,
    question: a.question.trim(), context: (a.context || '').trim(),
    mode, ...(a.multiSelect ? { multiSelect: true } : {}),
    options: labels.map(o => ({ ...o, addedBy: a.memberId })),
    askAgents: a.askAgents ?? false, closesAt: a.closesAt ?? null, state: 'open' as const,
    ...(a.topicTag !== undefined ? { topicTag: a.topicTag } : {}),
  };
  const decisionId = a.decisionId ?? createDecisionId(base);
  const body: DecisionBody = { ...base, decisionId };
  if (!validDecisionBody(body, a.roomId)) throw domainError('decision-invalid', 'Ask a question of up to 200 characters with 2 to 8 distinct options of up to 120 characters.');
  return body;
}
/** The next revision of a decision: an added option, or closing it with the tally as this device sees it. */
export function reviseDecision(a: Author, current: Decision, change: { addOption?: string; close?: boolean; withdraw?: boolean }): DecisionBody {
  const hasAdd = change.addOption !== undefined;
  const label = hasAdd ? change.addOption!.trim() : '';
  if (hasAdd && current.mode === 'plan-review') throw domainError('decision-plan-review-fixed-options', 'Plan reviews keep Approve / Request changes / Reject.');
  if (hasAdd && !label) throw domainError('decision-option-empty', 'Give the new option a label.');
  if (change.close && change.withdraw) throw domainError('decision-conflicting-action', 'Choose either close or withdraw, not both.');
  if (!hasAdd && !change.close && !change.withdraw) throw domainError('decision-no-change', 'Specify a change: add an option, close, or withdraw the decision.');
  const options = hasAdd ? [...current.options, { id: crypto.randomUUID().slice(0, 8), label, addedBy: a.memberId }] : current.options;
  const state: DecisionState = change.withdraw ? 'withdrawn' : change.close ? 'closed' : 'open';
  const hashLinked = sha256(current.id);
  // COL-3: A close pins every held human vote for a valid option (one per member) and computes the outcome directly from them.
  const byMember = new Map<string, Counted>();
  for (const v of current.votes) {
    if (!v.counts) continue;
    const ids = voteOptionIds(v).filter(id => options.some(o => o.id === id));
    if (ids.length > 0) {
      byMember.set(v.memberId, {
        vote: v.op,
        ...(hashLinked && v.hash ? { hash: v.hash } : {}),
        memberId: v.memberId,
        optionId: ids[0]!,
        ...(current.multiSelect && ids.length > 1 ? { optionIds: ids } : {}),
      });
    }
  }
  const counted: Counted[] = [...byMember.values()];
  const outcome = state === 'closed'
    ? tallyVotes(options, counted.map(c => ({ op: c.vote, memberId: c.memberId, optionId: c.optionId, ...(c.optionIds ? { optionIds: c.optionIds } : {}), comment: '', at: 0, counts: true })), Math.max(current.tally.people, counted.length), !!current.multiSelect).tally
    : undefined;
  const body: DecisionBody = {
    kind: 'decision', ...stampOf(a), createdBy: current.createdBy, decisionId: current.id, revision: current.revision + 1,
    ...(current.headHashes?.length ? { prev: [...current.headHashes] } : {}),
    question: current.question, context: current.context, mode: current.mode,
    ...(current.multiSelect ? { multiSelect: true } : {}), options, askAgents: current.askAgents, closesAt: current.closesAt, state,
    ...(current.topicTag ? { topicTag: current.topicTag } : {}),
    ...(state === 'closed' ? { outcome, counted } : {}),
  };
  if (!validDecisionBody(body, a.roomId)) throw domainError('decision-options-limit', 'Options have up to 120 characters, and a decision has at most 8.');
  return body;
}
/** A vote (one option, multiple options for multi-select, or `null`/empty to take it back), with a short reason. The latest revision per member counts. */
export function castVote(a: Author, decision: Decision, option: string | readonly string[] | null, comment = '', revision = 1): VoteBody {
  if (decision.state !== 'open') throw domainError('decision-closed', 'This decision is closed.');
  const raw = option === null ? [] : typeof option === 'string' ? [option] : option;
  const ids = [...new Set(raw)];
  if (!decision.multiSelect && ids.length > 1) {
    throw domainError('decision-invalid', 'This decision only allows one option.');
  }
  if (ids.some(id => !decision.options.some(o => o.id === id))) throw domainError('decision-option-not-found', 'That option is not part of this decision.');
  const body: VoteBody = {
    kind: 'vote', ...stampOf(a), createdBy: decision.createdBy, decisionId: decision.id, revision,
    optionId: ids[0] ?? null, ...(decision.multiSelect ? { optionIds: ids } : {}), comment: comment.trim(),
  };
  if (!validVoteBody(body, a.roomId)) throw domainError('decision-reason-too-long', 'Keep the reason to 500 characters.');
  return body;
}
/** The next vote revision for a member, so a changed vote always replaces the earlier one. */
export const nextVoteRevision = (ops: (DecisionBody | VoteBody)[], decision: Pick<Decision, 'id' | 'createdBy'>, memberId: string) =>
  1 + Math.max(0, ...ops.filter(o => o.kind === 'vote' && o.decisionId === decision.id && o.createdBy === decision.createdBy && o.memberId === memberId).map(o => o.revision));

/**
 * What a device keeps decision operations apart by: the signing device and the operation's id. Ids are chosen by their
 * author, so one member's operation never shadows another's that carries the same id. Equivocation under the same key
 * resolves by lower `decisionOpHash`.
 */
export const decisionOpKey = (b: { deviceId: string; id: string }) => `${b.deviceId}:${b.id}`;

/**
 * Collect vote hashes (for hash-linked closes) and legacy voteKeys pinned by standing head closes in `ops`.
 * These pins are exempt from per-member caps so a member cannot evict a counted ballot by flooding votes.
 */
function headClosePins(ops: readonly (DecisionBody | VoteBody)[]): { hashes: Set<string>; legacyKeys: Set<string> } {
  const hashes = new Set<string>();
  const legacyKeys = new Set<string>();
  const hasChild = new Set<string>();
  for (const op of ops) {
    if (op.kind === 'decision' && op.prev) {
      for (const ph of op.prev) hasChild.add(ph);
    }
  }
  for (const op of ops) {
    if (op.kind !== 'decision' || op.state !== 'closed' || !op.counted?.length) continue;
    if (sha256(op.decisionId)) {
      if (hasChild.has(decisionOpHash(op))) continue;
      for (const c of op.counted) if (c.hash) hashes.add(c.hash);
    } else {
      for (const c of op.counted) legacyKeys.add(voteKey(op, c.memberId, c.vote));
    }
  }
  return { hashes, legacyKeys };
}

/**
 * Deterministically cap a set of decision/vote operations to at most `MAX_MEMBER_DECISION_OPS` non-exempt operations
 * per member, independent of arrival order:
 * - Equivocation under `(deviceId, id)` keeps the lower `decisionOpHash`.
 * - Votes for unknown decisions (no decision op in the set) are dropped.
 * - Ballots pinned by any standing head close are exempt from the per-member cap.
 * - Remaining ops per member are ranked by fixed priority: decisions before votes, latest vote per decision before
 *   superseded votes, higher revision, then lower `decisionOpHash`.
 */
export function capDecisionOps<T extends { body: DecisionBody | VoteBody }>(packets: readonly T[]): T[] {
  // 1. Deduplicate / resolve equivocation under decisionOpKey by lower decisionOpHash.
  const byKey = new Map<string, { packet: T; hash: string }>();
  for (const packet of packets) {
    const k = decisionOpKey(packet.body);
    const h = decisionOpHash(packet.body);
    const prev = byKey.get(k);
    if (!prev || h < prev.hash) byKey.set(k, { packet, hash: h });
  }
  const merged = [...byKey.values()];

  // 2. Cap decisions first (each member's decisions ranked by highest revision then lowest hash).
  const decisionsByMember = new Map<string, { packet: T; hash: string }[]>();
  for (const entry of merged) {
    if (entry.packet.body.kind !== 'decision') continue;
    const m = entry.packet.body.memberId;
    const list = decisionsByMember.get(m);
    if (list) list.push(entry); else decisionsByMember.set(m, [entry]);
  }
  const keptDecisions = new Set<string>();
  const keptDecisionBodies: DecisionBody[] = [];
  for (const list of decisionsByMember.values()) {
    list.sort((a, b) => b.packet.body.revision - a.packet.body.revision || compareStr(a.hash, b.hash));
    for (const entry of list.slice(0, MAX_MEMBER_DECISION_OPS)) {
      keptDecisions.add(`${entry.packet.body.createdBy}:${entry.packet.body.decisionId}`);
      keptDecisionBodies.push(entry.packet.body as DecisionBody);
    }
  }

  // 3. Identify head-close pins (exempt from per-member cap) and each member's latest vote per decision.
  const { hashes: exemptHashes, legacyKeys: exemptLegacy } = headClosePins(keptDecisionBodies);
  const latestVoteHash = new Map<string, { body: VoteBody; hash: string }>();
  for (const entry of merged) {
    if (entry.packet.body.kind !== 'vote') continue;
    const v = entry.packet.body;
    if (!keptDecisions.has(`${v.createdBy}:${v.decisionId}`)) continue;
    const bk = `${v.createdBy}:${v.decisionId}:${v.memberId}`;
    const prev = latestVoteHash.get(bk);
    if (!prev || laterVote(prev.body, v)) latestVoteHash.set(bk, { body: v, hash: entry.hash });
  }
  const latestHashes = new Set([...latestVoteHash.values()].map(v => v.hash));

  // 4. Rank each member's ops deterministically; exempt head-close pins always stay.
  const byMember = new Map<string, { packet: T; hash: string; exempt: boolean; rank: number }[]>();
  for (const entry of merged) {
    const b = entry.packet.body;
    if (b.kind === 'vote' && !keptDecisions.has(`${b.createdBy}:${b.decisionId}`)) continue;
    const exempt = b.kind === 'vote'
      && (exemptHashes.has(entry.hash) || exemptLegacy.has(voteKey(b, b.memberId, b.id)));
    const rank = b.kind === 'decision' ? 0 : latestHashes.has(entry.hash) ? 1 : 2;
    const list = byMember.get(b.memberId);
    const item = { packet: entry.packet, hash: entry.hash, exempt, rank };
    if (list) list.push(item); else byMember.set(b.memberId, [item]);
  }

  const keptHashes = new Set<string>();
  for (const list of byMember.values()) {
    let nonExempt = 0;
    list.sort((a, b) =>
      (a.exempt ? 0 : 1) - (b.exempt ? 0 : 1)
      || a.rank - b.rank
      || b.packet.body.revision - a.packet.body.revision
      || compareStr(a.hash, b.hash));
    for (const item of list) {
      if (item.exempt) {
        keptHashes.add(item.hash);
      } else if (nonExempt < MAX_MEMBER_DECISION_OPS) {
        keptHashes.add(item.hash);
        nonExempt++;
      }
    }
  }

  return merged.filter(e => keptHashes.has(e.hash)).map(e => e.packet);
}

/**
 * Merge `incoming` decision/vote packets into `held`, resolving equivocation under `(deviceId, id)` by lower body hash
 * and enforcing the arrival-independent per-member cap (with standing head-close pins exempt).
 * Returns `{ next, admitted }` where `admitted` are the incoming packets that entered or replaced an entry in `next`.
 */
export function selectDecisionOps<T extends { body: DecisionBody | VoteBody }>(
  held: readonly T[],
  incoming: readonly T[],
): { admitted: T[]; next: T[] } {
  if (!incoming.length) return { admitted: [], next: [...held] };
  const heldHashes = new Set(held.map(p => decisionOpHash(p.body)));
  const incomingSet = new Set(incoming);
  const next = capDecisionOps([...held, ...incoming]);
  const admitted = next.filter(p => incomingSet.has(p) && !heldHashes.has(decisionOpHash(p.body)));
  return { admitted, next };
}

/**
 * Which incoming operations a device keeps: votes only for decisions it holds (or that arrive alongside them), and at
 * most MAX_MEMBER_DECISION_OPS non-exempt operations per member, decided by the held set rather than arrival order.
 */
export function admissible(held: (DecisionBody | VoteBody)[], incoming: (DecisionBody | VoteBody)[]) {
  const { admitted } = selectDecisionOps(
    held.map(body => ({ body })),
    incoming.map(body => ({ body })),
  );
  const admittedSet = new Set(admitted.map(p => p.body));
  return incoming.filter(o => admittedSet.has(o));
}

/** SHA-256 hashes of ballots pinned by standing closes that this device does not yet hold. */
export function missingPinnedVoteHashes(ops: readonly (DecisionBody | VoteBody)[], room: RoomMembers): string[] {
  const missing = new Set<string>();
  for (const d of foldDecisions([...ops], room)) {
    for (const h of d.missingPins ?? []) missing.add(h);
  }
  return [...missing].sort();
}

/** Resolve a `decision-pins` request against held packets, returning matching vote packets by canonical body hash. */
export function resolveDecisionPins<T extends { body: DecisionBody | VoteBody }>(held: readonly T[], hashes: readonly string[]): T[] {
  const wanted = new Set(hashes);
  const found: T[] = [];
  for (const p of held) {
    if (p.body.kind !== 'vote') continue;
    const h = decisionOpHash(p.body);
    if (wanted.has(h)) {
      wanted.delete(h);
      found.push(p);
    }
  }
  return found;
}

/** Split decisions into sync envelopes under the data channel limit. */
export function decisionChunks(roomId: string, ops: DecisionPacket[]): DecisionSync[] {
  const chunks: DecisionSync[] = []; let current: DecisionPacket[] = [], size = 0;
  for (const op of ops) {
    const length = JSON.stringify(op).length;
    if (current.length && size + length > SYNC_CHUNK_CHARS) { chunks.push({ kind: 'decisions', roomId, ops: current }); current = []; size = 0; }
    current.push(op); size += length;
  }
  if (current.length) chunks.push({ kind: 'decisions', roomId, ops: current });
  return chunks;
}

/**
 * What should wake an agent, among the operations it received since it last listened (`fresh`, a subset of `ops`):
 * decisions asking for its advice that it hasn't given, and its own decisions that just closed (wake on consensus).
 */
export function decisionWakes(ops: (DecisionBody | VoteBody)[], room: RoomMembers, agentId: string, fresh: (DecisionBody | VoteBody)[],
  /** Whether the decision's creator may wake this agent (the room's floor and wake rules); asks from anyone else are left out. */
  mayWake: (creatorId: string) => boolean = () => true) {
  const decisions = foldDecisions(ops, room);
  const mine = (o: DecisionBody | VoteBody, d: Decision) => o.kind === 'decision' && o.decisionId === d.id && o.createdBy === d.createdBy;
  const asked = decisions.filter(d => d.state === 'open' && d.createdBy !== agentId && mayWake(d.createdBy) && (d.askAgents === true || (Array.isArray(d.askAgents) && d.askAgents.includes(agentId)))
    && !d.votes.some(v => v.memberId === agentId) && fresh.some(o => mine(o, d)));
  // Wake on a verified outcome only; a close whose pinned votes are still arriving wakes once the last of them lands.
  const pinnedKeys = (d: Decision) => new Set(ops.filter(o => mine(o, d) && (o as DecisionBody).state === 'closed').flatMap(o => (o as DecisionBody).counted?.map(c => voteKey(o as DecisionBody, c.memberId, c.vote)) ?? []));
  const pinnedHashes = (d: Decision) => new Set(ops.filter(o => mine(o, d) && (o as DecisionBody).state === 'closed').flatMap(o => (o as DecisionBody).counted?.map(c => c.hash).filter((h): h is string => !!h) ?? []));
  const resolved = decisions.filter(d => d.state === 'closed' && d.verified && d.createdBy === agentId
    && fresh.some(o => (mine(o, d) && (o as DecisionBody).state === 'closed')
      || (o.kind === 'vote' && (pinnedHashes(d).has(decisionOpHash(o)) || pinnedKeys(d).has(voteKey(o, o.memberId, o.id))))));
  const withdrawn = decisions.filter(d => d.state === 'withdrawn' && d.createdBy === agentId && fresh.some(o => mine(o, d) && (o as DecisionBody).state === 'withdrawn'));
  return { asked, resolved, withdrawn };
}

/**
 * Drop votes nobody needs to fold the same decisions: each member's latest vote per decision stays, and so does every
 * vote a close pins (by hash or legacy voteKey), so closed outcomes stay verifiable. Decision operations are all kept
 * (there are few, and a close that doesn't apply yet may apply once its pinned votes arrive). Signed packets are never
 * altered, and this depends on nothing but the operations, so devices that compact and devices that don't still fold
 * to the same decisions.
 */
export function compactDecisions<T extends { body: DecisionBody | VoteBody }>(packets: T[]): T[] {
  const latest = new Map<string, { body: VoteBody; hash: string }>();
  const pinnedKeys = new Set<string>(), pinnedHashes = new Set<string>();
  for (const { body: op } of packets) {
    if (op.kind === 'decision') {
      for (const c of op.counted ?? []) {
        if (c.hash) pinnedHashes.add(c.hash);
        pinnedKeys.add(voteKey(op, c.memberId, c.vote));
      }
      continue;
    }
    const key = `${op.createdBy}:${op.decisionId}:${op.memberId}`, seen = latest.get(key);
    if (!seen || laterVote(seen.body, op)) latest.set(key, { body: op, hash: decisionOpHash(op) });
  }
  const keepHashes = new Set([...latest.values()].map(v => v.hash));
  return packets.filter(({ body }) => {
    if (body.kind === 'decision') return true;
    const h = decisionOpHash(body);
    return keepHashes.has(h) || pinnedHashes.has(h) || pinnedKeys.has(voteKey(body, body.memberId, body.id));
  });
}

/**
 * Format a task title from a closed decision (`Question → Chosen`), budgeting space for ` → Chosen` first so
 * truncation to `max` characters never cuts off the chosen outcome.
 */
export function decisionTaskTitle(question: string, chosen: string, max = 120): string {
  const q = question.trim().replace(/\s*\?\s*$/, '');
  const c = chosen.trim();
  if (!c) return q.length > max ? `${q.slice(0, max - 1).trimEnd()}…` : q;
  const suffix = ` → ${c}`;
  if (q.length + suffix.length <= max) return `${q}${suffix}`;
  const budget = max - suffix.length;
  if (budget <= 1) return c.length > max ? `${c.slice(0, max - 1).trimEnd()}…` : c;
  return `${q.slice(0, budget - 1).trimEnd()}…${suffix}`;
}

/**
 * Who may change a decision's terms or close it: its creator, the creator's operator, or the host. The operator is
 * the one the roster gives: an agent the service lists that no trusted device belongs to (`unconfirmed`) has no
 * operator here, so the service can't make anyone its steward (the same rule the fold applies to a close).
 */
export function isSteward(
  decision: Pick<Decision, 'createdBy'>,
  viewerId: string | undefined,
  ownerId: string | undefined,
  members: readonly { id: string; role?: 'human' | 'agent'; operatorId?: string; unconfirmed?: true }[],
): boolean {
  if (!viewerId) return false;
  if (viewerId === decision.createdBy || viewerId === ownerId) return true;
  return members.some(m => m.id === decision.createdBy && !m.unconfirmed && m.role === 'agent' && m.operatorId === viewerId);
}

/** "Decided: Ship it", "Draw: A, B", "No votes", "Withdrawn", or the live state of an open decision. */
export function decisionSummary(decision: Decision): string {
  const label = (id: string) => decision.options.find(o => o.id === id)?.label ?? 'an option';
  if (decision.state === 'withdrawn') return 'Withdrawn';
  const t = decision.tally;
  // A close counts only once its pinned votes arrive and add up; until then the result is not shown as final.
  if (decision.state === 'closed' && !decision.verified) return 'Checking the result';
  if (decision.state === 'closed') {
    if (t.result === 'decided') return `Decided: ${label(t.optionIds[0])}`;
    if (t.result === 'draw') return `Draw: ${t.optionIds.map(label).join(', ')}`;
    return 'Closed with no votes';
  }
  return `${t.voters} of ${t.people} ${t.people === 1 ? 'person' : 'people'} voted`;
}

export function timeLeft(closesAt: number, now: number): string {
  const minutes = Math.ceil((closesAt - now) / 60_000);
  if (minutes <= 0) return 'closing';
  if (minutes < 60) return `${minutes} min left`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h left` : `${Math.round(hours / 24)} days left`;
}
