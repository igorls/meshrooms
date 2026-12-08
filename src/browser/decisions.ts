import { domainError } from './errors';
import { isValidTopicTag } from './work-topics';
import { validStateAudience, type StateAudience } from './audience';

/**
 * Browser-room decisions: a question the room settles by majority of people's votes. Agents open them (the multiplayer
 * form of asking the user a question) and give advice, but only people's votes count. Like tasks, every change is a
 * signed operation between devices that the room service never sees, and every device folds them the same way.
 *
 * A decision is a chain of revisions keyed by its creator and id, so nobody can take over someone else's decision by
 * signing a competing first revision; each operation must extend the one before it, and ties at a revision fall to the
 * lower operation id, so clocks never decide anything. A decision closes as soon as a majority of people makes the result
 * certain, when everyone has voted, or at its deadline. Closing pins the people's votes it counted: every device checks
 * them against the votes it holds and rejects a close whose tally doesn't add up, so a steward can end a decision but
 * cannot invent its outcome.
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
/** A person's vote a close counted, by the vote's operation id. */
export type Counted = { vote: string; memberId: string; optionId: string; optionIds?: string[] };
export type DecisionBody = {
  kind: 'decision'; roomId: string; id: string; deviceId: string; memberId: string; at: number;
  /** The member who opened it; with decisionId, the decision's identity. Only they can sign revision 1. */
  createdBy: string; decisionId: string; revision: number; question: string; context: string; mode: DecisionMode;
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
/** `former` lists members who left (from the room service's retired devices), so a departed agent is still known as one. */
export type RoomMembers = { ownerId?: string; members: { id: string; role?: 'human' | 'agent'; operatorId?: string; unconfirmed?: true }[]; former?: { id: string; role?: 'human' | 'agent' }[] };
export type Vote = { op: string; memberId: string; optionId: string | null; optionIds?: readonly string[]; comment: string; at: number; counts: boolean };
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
};

export const MAX_DECISION_OPS = 8000;
/**
 * Operations one member may hold in a room's decisions log, so nobody can fill the shared cap alone. It bounds what is
 * stored, not lifetime traffic: compaction drops superseded votes, and every device counts only what it holds, so
 * devices that joined at different times still admit the same operations and fold to the same decisions.
 */
export const MAX_MEMBER_DECISION_OPS = 400;
/**
 * Devices compact their decisions past this many operations, keeping the log well under MAX_DECISION_OPS
 * and below 0.2.0-beta.18's 4000-op cap until the minimum bridge version advances.
 */
export const COMPACT_DECISIONS_AT = 2000;
export const MAX_OPTIONS = 8;
/** Maximum specific agents accepted in `askAgents` (sized for ~25-member rooms). */
export const MAX_ASK_AGENTS = 32;
/** Maximum specific agents newly created decisions may name so 0.2.0-beta.18 peers do not drop them. */
export const MAX_ASK_AGENTS_CREATE = 16;
export const PLAN_REVIEW_OPTIONS: Omit<DecisionOption, 'addedBy'>[] = [
  { id: 'approve', label: 'Approve' }, { id: 'changes', label: 'Request changes' }, { id: 'reject', label: 'Reject' }];
const SYNC_CHUNK_CHARS = 15_000;
/** The latest time a Date can hold; a signed time past it is refused (formatting it throws). */
const MAX_TIME = 8_640_000_000_000_000;
const uuid = (v: unknown) => typeof v === 'string' && /^[a-f0-9-]{36}$/.test(v);
const optionId = (v: unknown) => typeof v === 'string' && /^[a-z0-9-]{1,36}$/.test(v);
const text = (v: unknown, max: number, required = false) => typeof v === 'string' && v.length <= max && (!required || !!v.trim());
const stamp = (b: any, roomId: string) => !!b && b.roomId === roomId && validStateAudience(b) && uuid(b.id) && uuid(b.decisionId) && uuid(b.memberId) && uuid(b.createdBy)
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
export function validDecisionBody(b: any, roomId: string): b is DecisionBody {
  return stamp(b, roomId) && b.kind === 'decision' && text(b.question, 200, true) && text(b.context, 4000) && ['choice', 'plan-review'].includes(b.mode)
    && (b.multiSelect === undefined || typeof b.multiSelect === 'boolean') && !(b.mode === 'plan-review' && b.multiSelect === true)
    && Array.isArray(b.options) && b.options.length >= 2 && b.options.length <= MAX_OPTIONS
    && b.options.every((o: any) => o && optionId(o.id) && text(o.label, 120, true) && uuid(o.addedBy) && Object.keys(o).length === 3)
    && new Set(b.options.map((o: any) => o.id)).size === b.options.length
    && (b.mode !== 'plan-review' || (b.options.length === PLAN_REVIEW_OPTIONS.length
      && PLAN_REVIEW_OPTIONS.every((o, i) => b.options[i].id === o.id && b.options[i].label === o.label)))
    && (typeof b.askAgents === 'boolean' || (Array.isArray(b.askAgents) && b.askAgents.length <= MAX_ASK_AGENTS && b.askAgents.every(uuid)))
    && (b.closesAt === null || (Number.isSafeInteger(b.closesAt) && b.closesAt > 0 && b.closesAt <= MAX_TIME)) && ['open', 'closed', 'withdrawn'].includes(b.state)
    && (b.state === 'closed' ? validOutcome(b.outcome) && validCounted(b.counted, b.multiSelect === true) && outcomeMatchesCounted(b.options, b.counted, b.outcome, b.multiSelect === true) : b.outcome === undefined && b.counted === undefined)
    && (b.topicTag === undefined || isValidTopicTag(b.topicTag))
    && (b.revision !== 1 || b.memberId === b.createdBy);
}
function validCounted(c: any, multiSelect = false) {
  return Array.isArray(c) && c.length <= 256 && c.every((v: any) => {
    if (!v || !uuid(v.vote) || !uuid(v.memberId) || !optionId(v.optionId)) return false;
    const keys = Object.keys(v);
    if (v.optionIds === undefined) return keys.length === 3;
    return multiSelect && keys.length === 4 && Array.isArray(v.optionIds)
      && v.optionIds.length >= 1 && v.optionIds.length <= MAX_OPTIONS
      && v.optionIds.every(optionId) && new Set(v.optionIds).size === v.optionIds.length
      && v.optionIds[0] === v.optionId;
  }) && new Set(c.map((v: any) => v.memberId)).size === c.length;
}
export function validVoteBody(b: any, roomId: string): b is VoteBody {
  if (!stamp(b, roomId) || b.kind !== 'vote' || (b.optionId !== null && !optionId(b.optionId)) || !text(b.comment, 500)) return false;
  if (b.optionIds === undefined) return true;
  if (!Array.isArray(b.optionIds) || b.optionIds.length > MAX_OPTIONS || !b.optionIds.every(optionId)) return false;
  if (new Set(b.optionIds).size !== b.optionIds.length) return false;
  return b.optionIds.length === 0 ? b.optionId === null : b.optionId === b.optionIds[0];
}

const order = (a: { revision: number; id: string }, b: { revision: number; id: string }) => a.revision - b.revision || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
/** Whether `b` comes after `a` among one member's votes: by revision and id, then (the same id from two devices) the lower device. */
const later = (a: VoteBody, b: VoteBody) => order(a, b) < 0 || (order(a, b) === 0 && b.deviceId < a.deviceId);
const sameOption = (a: DecisionOption, b: DecisionOption) => a.id === b.id && a.label === b.label && a.addedBy === b.addedBy;
/** Who may change a decision's terms or close it: its creator, the creator's operator, or the host. */
function steward(room: RoomMembers, creator: string, memberId: string) {
  if (memberId === creator || memberId === room.ownerId) return true;
  return room.members.some(m => m.id === creator && !m.unconfirmed && m.role === 'agent' && m.operatorId === memberId);
}

/**
 * What the fold finds a vote by: the decision it is cast on (its creator and id), its author's member and its id, as a
 * close names the votes it counted (Counted: `vote` and `memberId`, on the close's own decision). Ids are chosen by
 * their author, so one member's vote never stands in for another's, and a vote on one decision never for a vote on
 * another, whichever device signed it.
 */
export const voteKey = (decision: { createdBy: string; decisionId: string }, memberId: string, id: string) =>
  `${decision.createdBy}:${decision.decisionId}:${memberId}:${id}`;

/**
 * Whether a close's outcome follows from the votes it pins: every pinned vote this device holds matches and is that
 * person's latest vote here (so an older, changed vote can't be pinned), no pinned voter is a known agent, and the tally,
 * voters and result are exactly what those votes give. `people` only describes the room when it closed (it never decides
 * the result), so it is checked for sense, not against today's membership, which would unsettle past outcomes. A pinned
 * vote is found by its decision, member and id (voteKey), so a vote on another decision, or another member's vote with
 * the same id, is never taken for it.
 */
function honestClose(next: DecisionBody, held: Map<string, VoteBody>, latest: Map<string, VoteBody>, room: RoomMembers) {
  const counted = next.counted!, outcome = next.outcome!, multiSelect = next.multiSelect === true;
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
    const vote = held.get(voteKey(next, c.memberId, c.vote));
    if (vote) {
      const vIds = voteOptionIds(vote);
      if (vIds.length !== cIds.length || !vIds.every((id, i) => id === cIds[i])) return false;
    }
    const newest = latest.get(`${next.createdBy}:${next.decisionId}:${c.memberId}`);
    if (newest && newest.id !== c.vote && (!vote || order(vote, newest) < 0)) return false;
    // Agents never count as people, including ones who have since left; members who left before roles were recorded stay accepted.
    if (room.members.some(m => m.id === c.memberId && m.role === 'agent') || room.former?.some(m => m.id === c.memberId && m.role === 'agent')) return false;
    if (!cIds.every(id => next.options.some(o => o.id === id))) return false;
  }
  return outcomeMatchesCounted(next.options, counted, outcome, multiSelect);
}

/** Whether `next` may follow `current`: options only grow, only stewards change the terms or close, and closing is final and honest. */
function extends_(current: DecisionBody, next: DecisionBody, room: RoomMembers, held: Map<string, VoteBody>, latest: Map<string, VoteBody>) {
  if (next.state === 'closed' && !honestClose(next, held, latest, room)) return false;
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

/** The current decisions, oldest first. Votes from people count; agents' votes are advice. */
export function foldDecisions(ops: (DecisionBody | VoteBody)[], room: RoomMembers): Decision[] {
  // A member no trusted device belongs to (rosterMemberView) is neither a person here nor anyone whose vote counts.
  const confirmed = room.members.filter(m => !m.unconfirmed);
  const people = confirmed.filter(m => (m.role ?? 'human') === 'human');
  const roleOf = (id: string) => confirmed.find(m => m.id === id)?.role ?? (confirmed.some(m => m.id === id) ? 'human' : undefined);
  const chains = new Map<string, DecisionBody[]>(), ballots = new Map<string, VoteBody>(), held = new Map<string, VoteBody>();
  for (const op of ops) {
    const key = `${op.createdBy}:${op.decisionId}`;
    if (op.kind === 'decision') chains.set(key, [...(chains.get(key) || []), op]);
    else {
      // Two votes under one member and id (only that member's own devices can sign them, a device keeping one per id):
      // the same one on every device, for the pin (held) and for the member's latest (ballots) alike.
      const k = voteKey(op, op.memberId, op.id), had = held.get(k);
      if (!had || later(had, op)) held.set(k, op);
      const ballot = `${key}:${op.memberId}`, seen = ballots.get(ballot); if (!seen || later(seen, op)) ballots.set(ballot, op);
    }
  }
  const decisions: Decision[] = [];
  for (const [key, chain] of chains) {
    chain.sort(order);
    const first = chain[0];
    if (first.revision !== 1 || first.state !== 'open' || first.memberId !== first.createdBy) continue;
    let current = first;
    for (const op of chain.slice(1)) if (extends_(current, op, room, held, ballots)) current = op;
    const multiSelect = current.multiSelect === true;
    const votes: Vote[] = [...ballots.values()].filter(v => {
      if (`${v.createdBy}:${v.decisionId}` !== key || roleOf(v.memberId) === undefined) return false;
      const ids = voteOptionIds(v);
      if (!multiSelect && ids.length > 1) return false;
      return ids.every(id => current.options.some(o => o.id === id));
    }).map(v => {
      const ids = voteOptionIds(v);
      return {
        op: v.id, memberId: v.memberId, optionId: ids[0] ?? null, ...(multiSelect ? { optionIds: ids } : {}),
        comment: v.comment, at: v.at, counts: roleOf(v.memberId) === 'human',
      };
    }).sort((a, b) => a.at - b.at || (a.memberId < b.memberId ? -1 : a.memberId > b.memberId ? 1 : 0)); // the same on every device
    const live = tallyVotes(current.options, votes, people.length, multiSelect);
    const pinned = new Set((current.counted || []).map(c => voteKey(current, c.memberId, c.vote)));
    const uncounted = current.state === 'closed' ? votes.filter(v => v.counts && voteOptionIds(v).length > 0 && !pinned.has(voteKey(current, v.memberId, v.op))).length : 0;
    const verified = [...pinned].every(k => held.has(k)) && !(current.state === 'closed' && pinned.size === 0 && uncounted > 0);
    decisions.push({ key, id: first.decisionId, question: current.question, context: current.context, mode: current.mode,
      ...(multiSelect ? { multiSelect: true } : {}), options: current.options, askAgents: current.askAgents,
      closesAt: current.closesAt, state: current.state, ...(current.outcome ? { outcome: current.outcome } : {}), ...(first.topicTag ? { topicTag: first.topicTag } : {}), createdBy: first.memberId, createdAt: first.at,
      updatedAt: current.at, revision: current.revision, votes, tally: current.outcome ?? live.tally, settled: current.state !== 'open' || live.settled,
      verified, uncounted });
  }
  return decisions.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
}

/** Whether a steward's device should close a decision now: a majority is reached (the result can no longer change) or the deadline passed. */
export function due(decision: Decision, now: number) { return decision.state === 'open' && (decision.settled || (decision.closesAt !== null && now >= decision.closesAt)); }

type Author = { roomId: string; deviceId: string; memberId: string };
const stampOf = (a: Author) => ({ roomId: a.roomId, id: crypto.randomUUID(), deviceId: a.deviceId, memberId: a.memberId, at: Date.now() });

/** A new decision. Plan reviews always offer Approve / Request changes / Reject. */
export function openDecision(a: Author & { question: string; context?: string; mode?: DecisionMode; multiSelect?: boolean; options?: string[]; askAgents?: boolean | string[]; closesAt?: number | null; decisionId?: string; topicTag?: string }): DecisionBody {
  const mode = a.mode ?? 'choice';
  if (mode === 'plan-review' && a.multiSelect) {
    throw domainError('decision-invalid', 'Plan reviews only allow one choice.');
  }
  const labels = mode === 'plan-review' ? PLAN_REVIEW_OPTIONS : (a.options || []).map((label, i) => ({ id: `o${i + 1}`, label: label.trim() }));
  if (a.topicTag !== undefined && !isValidTopicTag(a.topicTag)) throw new Error('Invalid topic tag.');
  if (Array.isArray(a.askAgents) && a.askAgents.length > MAX_ASK_AGENTS_CREATE) {
    throw domainError('decision-invalid', `Name at most ${MAX_ASK_AGENTS_CREATE} specific agents (or ask all agents).`);
  }
  const body: DecisionBody = { kind: 'decision', ...stampOf(a), createdBy: a.memberId, decisionId: a.decisionId ?? crypto.randomUUID(), revision: 1, question: a.question.trim(), context: (a.context || '').trim(),
    mode, ...(a.multiSelect ? { multiSelect: true } : {}), options: labels.map(o => ({ ...o, addedBy: a.memberId })), askAgents: a.askAgents ?? false, closesAt: a.closesAt ?? null, state: 'open',
    ...(a.topicTag !== undefined ? { topicTag: a.topicTag } : {}) };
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
  // COL-3: A close pins every held human vote for a valid option (one per member) and computes the outcome directly from them.
  const byMember = new Map<string, Counted>();
  for (const v of current.votes) {
    if (!v.counts) continue;
    const ids = voteOptionIds(v).filter(id => options.some(o => o.id === id));
    if (ids.length > 0) {
      byMember.set(v.memberId, {
        vote: v.op, memberId: v.memberId, optionId: ids[0],
        ...(current.multiSelect && ids.length > 1 ? { optionIds: ids } : {}),
      });
    }
  }
  const counted: Counted[] = [...byMember.values()];
  const outcome = state === 'closed'
    ? tallyVotes(options, counted.map(c => ({ op: c.vote, memberId: c.memberId, optionId: c.optionId, ...(c.optionIds ? { optionIds: c.optionIds } : {}), comment: '', at: 0, counts: true })), Math.max(current.tally.people, counted.length), !!current.multiSelect).tally
    : undefined;
  const body: DecisionBody = { kind: 'decision', ...stampOf(a), createdBy: current.createdBy, decisionId: current.id, revision: current.revision + 1, question: current.question,
    context: current.context, mode: current.mode, ...(current.multiSelect ? { multiSelect: true } : {}), options, askAgents: current.askAgents, closesAt: current.closesAt, state,
    ...(current.topicTag ? { topicTag: current.topicTag } : {}),
    ...(state === 'closed' ? { outcome, counted } : {}) };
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
 * author, so one member's operation never shadows another's that carries the same id.
 */
export const decisionOpKey = (b: { deviceId: string; id: string }) => `${b.deviceId}:${b.id}`;

/**
 * Which incoming operations a device keeps: votes only for decisions it holds (or that arrive alongside them), and at
 * most MAX_MEMBER_DECISION_OPS per member, so one member can't fill the room's shared cap.
 */
export function admissible(held: (DecisionBody | VoteBody)[], incoming: (DecisionBody | VoteBody)[]) {
  const known = new Set(held.filter(o => o.kind === 'decision').map(o => `${o.createdBy}:${o.decisionId}`));
  const per = new Map<string, number>(); for (const o of held) per.set(o.memberId, (per.get(o.memberId) ?? 0) + 1);
  const share = (o: DecisionBody | VoteBody) => { const n = per.get(o.memberId) ?? 0; if (n >= MAX_MEMBER_DECISION_OPS) return false; per.set(o.memberId, n + 1); return true; };
  // Decisions first, so only those admitted under the cap make their votes admissible.
  const admitted = new Set<DecisionBody | VoteBody>();
  for (const o of incoming) if (o.kind === 'decision' && share(o)) { admitted.add(o); known.add(`${o.createdBy}:${o.decisionId}`); }
  for (const o of incoming) if (o.kind === 'vote' && known.has(`${o.createdBy}:${o.decisionId}`) && share(o)) admitted.add(o);
  return incoming.filter(o => admitted.has(o));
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
  const pinned = (d: Decision) => new Set(ops.filter(o => mine(o, d) && (o as DecisionBody).state === 'closed').flatMap(o => (o as DecisionBody).counted?.map(c => voteKey(o as DecisionBody, c.memberId, c.vote)) ?? []));
  const resolved = decisions.filter(d => d.state === 'closed' && d.verified && d.createdBy === agentId
    && fresh.some(o => (mine(o, d) && (o as DecisionBody).state === 'closed') || (o.kind === 'vote' && pinned(d).has(voteKey(o, o.memberId, o.id)))));
  const withdrawn = decisions.filter(d => d.state === 'withdrawn' && d.createdBy === agentId && fresh.some(o => mine(o, d) && (o as DecisionBody).state === 'withdrawn'));
  return { asked, resolved, withdrawn };
}

/**
 * Drop votes nobody needs to fold the same decisions: each member's latest vote per decision stays, and so does every
 * vote a close pins, so closed outcomes stay verifiable. Decision operations are all kept (there are few, and a close
 * that doesn't apply yet may apply once its pinned votes arrive). Signed packets are never altered, and this depends
 * on nothing but the operations, so devices that compact and devices that don't still fold to the same decisions.
 */
export function compactDecisions<T extends { body: DecisionBody | VoteBody }>(packets: T[]): T[] {
  const latest = new Map<string, VoteBody>(), pinned = new Set<string>();
  for (const { body: op } of packets) {
    if (op.kind === 'decision') { for (const c of op.counted ?? []) pinned.add(voteKey(op, c.memberId, c.vote)); continue; }
    const key = `${op.createdBy}:${op.decisionId}:${op.memberId}`, seen = latest.get(key);
    if (!seen || order(seen, op) < 0) latest.set(key, op);
  }
  const keep = new Set([...latest.values()].map(v => voteKey(v, v.memberId, v.id)));
  return packets.filter(({ body }) => body.kind === 'decision' || keep.has(voteKey(body, body.memberId, body.id)) || pinned.has(voteKey(body, body.memberId, body.id)));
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
