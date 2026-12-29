/**
 * The newcomer boundary for room state (docs/flows/history-replication.md, "Room state"; SECURITY.md, "Room state").
 *
 * With history for newcomers off, room state from before a member joined reaches it on nobody's word but the verified
 * roster's: a serving device hands a member only what this module allows, deciding from the roster's join times and the
 * audience each author signed (audience.ts), never from what the requester claims or the room service reports.
 *
 * - Tasks, one operation at a time: every task operation carries the task's whole state, so a member gets the
 *   operations written while it was in the room (`audienceUntil` at or after its join time) or signed for the room
 *   (`visibility: 'room'`), and nothing from before. A task untouched since it joined stays hidden.
 * - Decisions, whole: a decision folds only from its first revision and a close is checked against the votes it counted,
 *   so a member gets all of a decision's operations once someone who could see it touched it while the member was in the
 *   room (itemThreshold). Only touches by members who could already see it count, so a member, or an agent that joined
 *   after it, cannot unlock a decision by signing a vote on it blind.
 * - Reactions, retractions, and topic assignments on a message follow that message (by author device and id, or by an
 *   id only when every copy held under it is servable); topic assignments on a decision follow the decision (by its
 *   creator and id); topic assignments on a task go one operation at a time, as tasks.
 * - Topic merges and their undos, one operation at a time, as tasks.
 *
 * The serving device's own member gets everything the device holds, as for chat history, and so does a member the host
 * shared the room's earlier history with, by the verified roster (roster-newcomers.ts). The history setting is the
 * verified roster's (historyForNewcomers), never the room service's copy.
 */
import type { StateAudience } from './audience';
import type { DecisionPacket } from './decisions';
import type { TaskPacket } from './board';
import type { ReactionPacket } from './reactions';
import type { RetractPacket } from './retractions';
import type { TopicCurationPacket } from './topic-curation';
import { historyChunks, mergeHistoryMessages, selectHistoryEntries } from './history-exchange';
import { mayServeMessage, memberJoinedAt, messageKey, type HistoryStoredMessage, type ServeOptions } from './history-sync';
import { messageAudience, rosterJoinedAt, rosterServeRule } from './history-roster';
import type { RoomStatus } from './protocol';
import type { MemberJoin, SignedRoster } from './relay-crypto';
import { seesEarlier } from './roster-newcomers';

/** The content choice between two operations under one key (op-choice.ts) and history exchange helpers, loaded with this module. */
export { chooseByKey, mergeReactionOps, selectTaskOps, supersedes, verifyAndMergeHistory, verifyBoardSync, verifyReactionSync, verifyRetractionSync } from './op-choice';
export { historyChunks, mergeHistoryMessages, selectHistoryEntries };
/** Where the messages from before this device's member joined stand, loaded with this module. */
export { earlierGiver, earlierState } from './history-earlier';

const MAX_TIME = 8_640_000_000_000_000;
const validTime = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= MAX_TIME;

/**
 * The room's history for newcomers as this device takes it: the verified roster's value, and off without one. The room
 * service's copy (RoomStatus.settings) is never read for it: only the roster host changes it, by signing a roster.
 */
export const historyForNewcomers = (roster: { body: { historyForNewcomers?: true } } | undefined): boolean => roster?.body.historyForNewcomers === true;

/**
 * When `memberId` (this device's own member: a person's, or an agent's own) came under the newcomer boundary: its join
 * time in the verified roster while history for newcomers is off there and the host has not shared the earlier history
 * with it, and undefined otherwise (board.ts, withinRevisionJump).
 */
export const boundaryFrom = (roster: { body: { historyForNewcomers?: true; memberJoins?: readonly Pick<MemberJoin, 'id' | 'at' | 'left' | 'history'>[] } } | undefined, memberId: string | undefined): number | undefined =>
  roster && memberId !== undefined && !historyForNewcomers(roster) && !seesEarlier(roster, memberId) ? roster.body.memberJoins?.find(j => j.id === memberId)?.at : undefined;

/**
 * The audience fields an author signs on a room state operation: `visibility` from the setting as historyForNewcomers
 * gives it, and the roster audience (history-sync.ts, messageAudience).
 */
export function stateAudience(
  status: Pick<RoomStatus, 'devices' | 'members'> | undefined,
  roster: SignedRoster | undefined,
): StateAudience & { visibility: 'members' | 'room' } {
  return { visibility: historyForNewcomers(roster) ? 'room' : 'members', ...messageAudience(status, roster) };
}

/** A requester as the serving device sees it, resolved once per exchange (stateViewer). */
export type StateViewer = {
  /** Served nothing: not a device of the verified roster (a certified one included), or unknown to the service. */
  none: boolean;
  /** The serving device's own member, or one the host let in with the earlier history: gets everything the serving device holds. */
  all: boolean;
  /** Its join time, on the clock audiences are compared on (the roster's sequence, or without a roster the service's). */
  joined?: number;
  /** Join times and audiences come from a verified roster. */
  roster: boolean;
  /** The room has had a roster though none is verified now: nothing is served (stateViewer gives `none`). */
  rosterRequired: boolean;
  /** Any member's join time on the same clock (an author's, for itemThreshold). */
  joinOf(memberId: string): number | undefined;
};

/**
 * Resolves `requesterDeviceId` the way history-sync.ts's servePolicy does: with a verified roster, the member the roster
 * lists the device under (a device it does not list, or lists only by a certificate, gets nothing) and the join time it
 * records; without one, the room service's record.
 */
export function stateViewer(
  requesterDeviceId: string,
  status: Pick<RoomStatus, 'devices' | 'members'> | undefined,
  selfMemberId: string | undefined,
  verifiedRoster: SignedRoster | undefined,
  options: ServeOptions = {},
): StateViewer {
  const none: StateViewer = { none: true, all: false, roster: !!verifiedRoster, rosterRequired: !!options.rosterRequired, joinOf: () => undefined };
  let member: string | undefined;
  if (verifiedRoster) member = verifiedRoster.body.devices.find(d => d.id === requesterDeviceId)?.memberId;
  else member = status?.devices?.find(d => d.id === requesterDeviceId)?.memberId;
  if (!member || !status?.members?.some(m => m.id === member)) return none;
  const own = verifiedRoster
    ? (options.selfDeviceId !== undefined ? verifiedRoster.body.devices.find(d => d.id === options.selfDeviceId)?.memberId : undefined)
    : selfMemberId;
  // A roster from a host on a release before join times (no memberJoins): the boundary applies from the host's first
  // upgraded roster on, and until then room state goes to every member the roster lists, as it did before.
  if (verifiedRoster && !verifiedRoster.body.memberJoins) return { none: false, all: true, roster: true, rosterRequired: false, joinOf: () => undefined };
  if (verifiedRoster) {
    // A member let in with the earlier history sees every item, as one who was there from the start does.
    const joinOf = (id: string) => seesEarlier(verifiedRoster, id) ? 0 : rosterJoinedAt(verifiedRoster, id);
    return { none: false, all: (own !== undefined && own === member) || seesEarlier(verifiedRoster, member), joined: joinOf(member), roster: true, rosterRequired: false, joinOf };
  }
  // The room has had a roster, but none is verified now (one from a host on an older release held as the anchor only, or
  // the kept rosters lost): join times, the history setting and the workspace are the verified roster's only, so there
  // is nothing to judge by, and nothing is served, to anyone.
  if (options.rosterRequired) return none;
  const joinOf = (id: string) => memberJoinedAt(status, id);
  return { none: false, all: own !== undefined && own === member, joined: joinOf(member), roster: false, rosterRequired: false, joinOf };
}

type AudiencedBody = StateAudience & { memberId: string; at: number };

/**
 * When an operation was written, on the viewer's clock: the roster audience its author signed; for one signed without
 * a roster audience, in a room with a roster, its author's signed time (as for older members-only messages); without a
 * roster, the service-clock audience, or the signed time.
 */
export function audienceOf(viewer: Pick<StateViewer, 'roster' | 'rosterRequired'>, body: AudiencedBody): number | undefined {
  if (viewer.roster) return body.audienceRoster !== undefined && body.audienceUntil !== undefined ? body.audienceUntil : validTime(body.at) ? body.at : undefined;
  if (viewer.rosterRequired || body.audienceRoster !== undefined) return undefined;
  return body.audienceUntil ?? (validTime(body.at) ? body.at : undefined);
}

/** Whether one operation goes to the viewer by itself: signed for the room, or written while the viewer was in it. */
export function opVisible(viewer: StateViewer, body: AudiencedBody): boolean {
  if (viewer.none) return false;
  if (viewer.all || body.visibility === 'room') return true;
  if (viewer.joined === undefined) return false;
  const audience = audienceOf(viewer, body);
  return audience !== undefined && viewer.joined <= audience;
}

/**
 * Who an item that needs its whole log (a decision) is visible to: members joined no later than `until`, or everyone
 * when `open`. Computed from the item's operations alone, so devices holding the same operations agree, and fewer
 * operations only shrink it:
 *
 * - `until` starts at the audience of the item's creation (`isCreation`), whose author made it and so could see it.
 * - An operation counts only when its author joined no later than `until` so far, that is, when its author could see
 *   the item; it then raises `until` to its own audience, and one signed for the room opens the item to everyone.
 *
 * Operations are taken in order of their authors' join times, so one pass reaches the fixpoint. An operation by a member
 * who joined after `until` (the viewer itself, or an agent it runs, signing blind) never counts.
 */
export function itemThreshold<T extends AudiencedBody>(
  viewer: Pick<StateViewer, 'roster' | 'rosterRequired' | 'joinOf'>,
  ops: readonly T[],
  isCreation: (body: T) => boolean,
): { open: boolean; until: number } {
  let until = -Infinity, open = false, created = false;
  const rest: { body: T; joined: number }[] = [];
  for (const body of ops) {
    if (isCreation(body)) {
      created = true;
      if (body.visibility === 'room') open = true;
      const a = audienceOf(viewer, body);
      if (a !== undefined && a > until) until = a;
      continue;
    }
    const joined = viewer.joinOf(body.memberId);
    if (joined !== undefined) rest.push({ body, joined });
  }
  if (!created) return { open: false, until: -Infinity };
  rest.sort((a, b) => a.joined - b.joined);
  for (const { body, joined } of rest) {
    if (open || joined > until) break;
    if (body.visibility === 'room') { open = true; break; }
    const a = audienceOf(viewer, body);
    if (a !== undefined && a > until) until = a;
  }
  return { open, until };
}

/** Whether a decision (all its operations) goes to the viewer. */
export function itemVisible<T extends AudiencedBody>(viewer: StateViewer, ops: readonly T[], isCreation: (body: T) => boolean): boolean {
  if (viewer.none) return false;
  if (viewer.all) return true;
  const { open, until } = itemThreshold(viewer, ops, isCreation);
  return open || (viewer.joined !== undefined && viewer.joined <= until);
}

/** Whether `ops` lack the first revision of the decision `op` changes: one handed over whole once visible (stateFor). */
export const lacksStart = (ops: readonly DecisionPacket[], op: { createdBy: string; decisionId: string }): boolean =>
  !ops.some(p => p.body.kind === 'decision' && p.body.revision === 1 && p.body.createdBy === op.createdBy && p.body.decisionId === op.decisionId);

/** The key a decision and its votes share. */
export const decisionKey = (body: { createdBy: string; decisionId: string }) => `${body.createdBy}:${body.decisionId}`;
const decisionCreation = (body: DecisionPacket['body']) => body.kind === 'decision' && body.revision === 1 && body.memberId === body.createdBy;

/** Room state a device holds, as it exchanges it. */
export type HeldState = {
  messages: readonly Pick<HistoryStoredMessage, 'packet' | 'retracted' | 'receivedAt' | 'replicated'>[];
  tasks: readonly TaskPacket[];
  decisions: readonly DecisionPacket[];
  reactions: readonly ReactionPacket[];
  retractions: readonly RetractPacket[];
  curation: readonly TopicCurationPacket[];
};
export type ServedState = { tasks: TaskPacket[]; decisions: DecisionPacket[]; reactions: ReactionPacket[]; retractions: RetractPacket[]; curation: TopicCurationPacket[] };

/**
 * The room state `requesterDeviceId` may be handed from what this device holds (see the module comment). Messages decide
 * reactions, retractions and topic assignments: one counts as servable when history-sync.ts's policy would serve it
 * were it not deleted (a stub keeps its visibility and audience), so a deletion reaches whoever could have the message.
 */
export function stateFor(
  held: HeldState,
  requesterDeviceId: string,
  status: Pick<RoomStatus, 'devices' | 'members'> | undefined,
  selfMemberId: string | undefined,
  verifiedRoster: SignedRoster | undefined,
  options: ServeOptions = {},
): ServedState {
  const viewer = stateViewer(requesterDeviceId, status, selfMemberId, verifiedRoster, options);
  if (viewer.none) return { tasks: [], decisions: [], reactions: [], retractions: [], curation: [] };
  // Messages by the verified roster's rules (history-roster.ts), which this lazy module has at hand.
  const serve: ServeOptions = verifiedRoster && !options.rosterRule ? { ...options, rosterRule: rosterServeRule } : options;
  // Messages are kept per author device and id, and anyone can sign a message with an id it has seen, so a copy counts
  // by its device and id (messageKey), and an op that names only an id follows it only when every copy held under that
  // id is servable: a newcomer's own message never opens the reactions, deletions or topics of a hidden one.
  const servableCopies = new Set<string>(), heldIds = new Set<string>(), hiddenIds = new Set<string>(), roomIds = new Set<string>();
  for (const m of held.messages) {
    const b = m.packet.body;
    heldIds.add(b.id);
    const entry = m.retracted ? { ...m, retracted: undefined } : m;
    if (mayServeMessage(entry, requesterDeviceId, status, selfMemberId, verifiedRoster, serve)) {
      servableCopies.add(messageKey(b.deviceId, b.id));
      if (b.visibility === 'room') roomIds.add(b.id);
    } else hiddenIds.add(b.id);
  }
  // A copy that left this device's window no longer counts against an id, so an op naming only an id also needs its own
  // audience, unless a copy held under the id was signed for the room: then the op was written where all could see.
  const idServable = (id: string | undefined, op: AudiencedBody) => id !== undefined && heldIds.has(id) && !hiddenIds.has(id)
    && (roomIds.has(id) || opVisible(viewer, op));
  const tasks = viewer.all ? [...held.tasks] : held.tasks.filter(p => opVisible(viewer, p.body));
  const byDecision = new Map<string, DecisionPacket[]>();
  for (const p of held.decisions) {
    const key = decisionKey(p.body);
    const list = byDecision.get(key);
    if (list) list.push(p); else byDecision.set(key, [p]);
  }
  const decisions: DecisionPacket[] = [];
  // Decisions by their creator and id only: a bare id could be any member's decision with that id.
  const visibleDecisions = new Set<string>();
  for (const [key, list] of byDecision) {
    if (!itemVisible(viewer, list.map(p => p.body), decisionCreation)) continue;
    decisions.push(...list);
    visibleDecisions.add(key);
  }
  const reactions = held.reactions.filter(p => viewer.all || idServable(p.body.messageId, p.body));
  const retractions = held.retractions.filter(p => viewer.all || (p.body.targetDeviceId !== undefined
    ? servableCopies.has(messageKey(p.body.targetDeviceId, p.body.target))
    : idServable(p.body.target, p.body)));
  const curation = held.curation.filter(p => {
    if (viewer.all) return true;
    const b = p.body;
    const target = b.kind === 'topic-assign' || (b.kind === 'topic-undo' && b.scope === 'assign') ? { kind: b.targetKind, id: b.targetId } : undefined;
    // Topic merges, and everything on a task (the board is per operation), by the operation's own audience.
    if (!target || target.kind === 'task') return opVisible(viewer, b);
    if (target.kind === 'message') return idServable(target.id, b);
    return target.id !== undefined && visibleDecisions.has(target.id);
  });
  return { tasks, decisions, reactions, retractions, curation };
}

/**
 * `ops` as `kind` sync envelopes (`{ kind, roomId, ops }`) that stay under the data channel limit, as board.ts's
 * syncChunks, decisions.ts's decisionChunks, reactions.ts's reactionSyncChunks and retractions.ts's retractionSyncChunks
 * split them. Here, so that code stays off the first screen with the rest of serving.
 */
function chunked(kind: string, roomId: string, ops: readonly object[]): object[] {
  const chunks: object[] = []; let current: object[] = [], size = 0;
  for (const op of ops) {
    const length = JSON.stringify(op).length + 1;
    if (current.length && size + length > 15_000) { chunks.push({ kind, roomId, ops: current }); current = []; size = 0; }
    current.push(op); size += length;
  }
  if (current.length) chunks.push({ kind, roomId, ops: current });
  return chunks;
}

/**
 * stateFor's answer as the sync envelopes a device sends: the board, decisions, reactions, retractions and, with
 * `curationChunks` (topic-curation.ts, loaded only once used), topic curation.
 */
/**
 * What the browser's room engine holds, under the names it keeps them by (peers.ts, BrowserPeers): it hands itself, so
 * gathering what to serve stays here, off the first screen.
 */
export type EngineState = {
  roomId: string; deviceId: string; messages: HistoryStoredMessage[]; ops: TaskPacket[]; decisionOps: DecisionPacket[]; reactionOps: ReactionPacket[];
  retractOps: RetractPacket[]; curationOps: TopicCurationPacket[]; status?: RoomStatus; verifiedRoster?: SignedRoster; serveOptions(): ServeOptions;
  curationMod?: { topicCurationSyncChunks(roomId: string, ops: readonly TopicCurationPacket[]): object[] };
  selfMemberId(): string | undefined;
};
/** The room engine's own boundary, as board.ts takes it (withinRevisionJump, capLiveTasks). */
export const engineBoundary = (e: EngineState) => ({ boundaryFrom: boundaryFrom(e.verifiedRoster, e.selfMemberId()) });
/** What the room engine signs on a room state operation it authors (stateAudience). */
export const engineAudience = (e: EngineState) => stateAudience(e.status, e.verifiedRoster);
/** stateChunks for the browser's room engine (see EngineState). */
export const engineStateChunks = (e: EngineState, peerId: string) => stateChunks(e.roomId,
  { messages: e.messages, tasks: e.ops, decisions: e.decisionOps, reactions: e.reactionOps, retractions: e.retractOps, curation: e.curationOps },
  peerId, e.status, e.status?.memberId, e.verifiedRoster, e.serveOptions(), e.curationMod?.topicCurationSyncChunks);

/**
 * Receiving. A device keeps of the room state a peer sends it only what a correct peer serves it (stateFor), judged with
 * the viewer that peer computes for it (`senderDeviceId` serving, this device requesting), so a peer on an older release
 * or a dishonest member cannot put state from before its join on its board or decisions panel:
 * - from a device of its own member, everything;
 * - tasks, topic merges and topic assignments on tasks, one operation at a time (opVisible);
 * - decisions whole: the operations sent, with those of the same decision it holds or holds back, are kept once the
 *   decision is visible (itemVisible); until then they are held back in memory (at most MAX_HELD_BACK operations, newest
 *   kept), as a decision too large for one sync chunk arrives over several.
 * Reactions, retractions and topic assignments on messages and decisions are not judged on receipt: whether a correct
 * peer serves them depends on the messages and decisions that peer holds, which the receiving device may not.
 */
export function receiveViewer(
  selfDeviceId: string,
  senderDeviceId: string,
  status: Pick<RoomStatus, 'devices' | 'members'> | undefined,
  verifiedRoster: SignedRoster | undefined,
  options: ServeOptions = {},
): StateViewer {
  // Without a verified roster the serving device's own member is the service's record of it (stateViewer).
  const senderMember = verifiedRoster ? undefined : status?.devices?.find(d => d.id === senderDeviceId)?.memberId;
  return stateViewer(selfDeviceId, status, senderMember, verifiedRoster, { ...options, selfDeviceId: senderDeviceId });
}

/** Tasks a correct peer serves this device, of `ops`. */
export const receiveTasks = <T extends { body: AudiencedBody }>(viewer: StateViewer, ops: T[]): T[] =>
  viewer.all ? ops : ops.filter(p => opVisible(viewer, p.body));

/**
 * Whether an operation on message `id`, which this device holds (`messages`), lands here: a copy was signed for the
 * room, or the operation itself was written while this device's member could see (opVisible).
 */
export const landsOn = (viewer: StateViewer, messages: HeldState['messages'], id: string, body: AudiencedBody): boolean =>
  viewer.all || messages.some(m => m.packet.body.id === id && m.packet.body.visibility === 'room') || opVisible(viewer, body);

/**
 * Topic curation operations this device keeps, of `ops`: topic merges and assignments on tasks by their own audience;
 * assignments on a message it holds as landsOn says; the rest are stored, and shown only once their target is held
 * (audit-trail.ts, heldTargetsOnly).
 */
export const receiveCuration = <T extends TopicCurationPacket>(viewer: StateViewer, ops: T[], messages: HeldState['messages'] = []): T[] => viewer.all ? ops : ops.filter(p => {
  const b = p.body;
  const assigns = b.kind === 'topic-assign' || (b.kind === 'topic-undo' && b.scope === 'assign');
  if (!assigns || b.targetKind === 'task') return opVisible(viewer, b);
  return b.targetKind !== 'message' || !messages.some(m => m.packet.body.id === b.targetId) || landsOn(viewer, messages, b.targetId!, b);
});

/** Decision operations held back per sending member (receiveDecisions), and in all. */
export const MAX_HELD_BACK = 500, MAX_HELD_BACK_TOTAL = 4000;
/** Operations held back, each with the member whose device sent it, so one sender's junk evicts only its own. */
export type HeldBack<T> = { op: T; by: string }[];
const opKey = (b: { deviceId: string; id: string }) => `${b.deviceId}:${b.id}`;

/**
 * Decision operations a correct peer serves this device: `keep` now, `heldBack` until their decision is visible.
 * `by` is the member whose device sent `incoming`: each sending member keeps at most MAX_HELD_BACK held back (newest
 * kept), and the largest sender gives way first past MAX_HELD_BACK_TOTAL.
 */
export function receiveDecisions<T extends DecisionPacket>(
  viewer: StateViewer,
  held: readonly DecisionPacket[],
  incoming: readonly T[],
  heldBack: HeldBack<T>,
  by = '',
): { keep: T[]; heldBack: HeldBack<T> } {
  if (viewer.all) return { keep: [...incoming], heldBack: [...heldBack] };
  const seen = new Set<string>(), byKey = new Map<string, T[]>(), sender = new Map<T, string>();
  for (const { op: p, by: from } of [...heldBack, ...incoming.map(op => ({ op, by }))]) {
    if (seen.has(opKey(p.body))) continue;
    seen.add(opKey(p.body));
    sender.set(p, from);
    const key = decisionKey(p.body), list = byKey.get(key);
    if (list) list.push(p); else byKey.set(key, [p]);
  }
  const holding = new Map<string, DecisionPacket[]>();
  for (const p of held) {
    const key = decisionKey(p.body);
    if (!byKey.has(key)) continue;
    const list = holding.get(key);
    if (list) list.push(p); else holding.set(key, [p]);
  }
  const keep: T[] = [], back: T[] = [];
  for (const [key, list] of byKey) {
    const ops = [...(holding.get(key) ?? []), ...list].map(p => p.body);
    (itemVisible(viewer, ops, decisionCreation) ? keep : back).push(...list);
  }
  const perSender = new Map<string, T[]>();
  for (const p of back) {
    const from = sender.get(p)!, list = perSender.get(from);
    if (list) list.push(p); else perSender.set(from, [p]);
  }
  for (const [from, list] of perSender) perSender.set(from, list.slice(-MAX_HELD_BACK));
  let total = [...perSender.values()].reduce((n, l) => n + l.length, 0);
  while (total > MAX_HELD_BACK_TOTAL) {
    const largest = [...perSender.values()].reduce((a, b) => (b.length > a.length ? b : a));
    largest.shift(); total--;
  }
  return { keep, heldBack: [...perSender].flatMap(([from, list]) => list.map(op => ({ op, by: from }))) };
}

const heldBackBy = new WeakMap<object, HeldBack<DecisionPacket>>();
/** The viewer `senderDeviceId` computes for the browser's room engine (receiveViewer). */
export const engineReceiveViewer = (e: EngineState, senderDeviceId: string) =>
  receiveViewer(e.deviceId, senderDeviceId, e.status, e.verifiedRoster, e.serveOptions());
export const engineReceiveTasks = (e: EngineState, senderDeviceId: string, ops: TaskPacket[]) => receiveTasks(engineReceiveViewer(e, senderDeviceId), ops);
export const engineReceiveCuration = (e: EngineState, senderDeviceId: string, ops: TopicCurationPacket[]) =>
  receiveCuration(engineReceiveViewer(e, senderDeviceId), ops, e.messages);
/** Reactions parked until their message arrived that land on it now (landsOn; a reaction names no message author). */
export const engineLanding = <T extends { body: AudiencedBody & { messageId: string } }>(e: EngineState, ops: T[]): T[] => {
  const self = engineReceiveViewer(e, '');
  return ops.filter(p => landsOn(self, e.messages, p.body.messageId, p.body));
};
/** Decision operations the room engine holds back (receiveDecisions): known decisions for admissible(). */
export const engineHeldBack = (e: EngineState): DecisionPacket[] => (heldBackBy.get(e) ?? []).map(h => h.op);
/** The member a device belongs to, by the verified roster, else the room service's record. */
const memberOfDevice = (e: EngineState, deviceId: string) =>
  (e.verifiedRoster ? e.verifiedRoster.body.devices.find(d => d.id === deviceId) : e.status?.devices?.find(d => d.id === deviceId))?.memberId ?? deviceId;
export function engineReceiveDecisions(e: EngineState, senderDeviceId: string, incoming: DecisionPacket[]): DecisionPacket[] {
  const r = receiveDecisions(engineReceiveViewer(e, senderDeviceId), e.decisionOps, incoming, heldBackBy.get(e) ?? [], memberOfDevice(e, senderDeviceId));
  heldBackBy.set(e, r.heldBack);
  return r.keep;
}

export function stateChunks(
  roomId: string,
  held: HeldState,
  requesterDeviceId: string,
  status: Pick<RoomStatus, 'devices' | 'members'> | undefined,
  selfMemberId: string | undefined,
  verifiedRoster: SignedRoster | undefined,
  options: ServeOptions,
  curationChunks?: (roomId: string, ops: readonly TopicCurationPacket[]) => object[],
): object[] {
  const served = stateFor(held, requesterDeviceId, status, selfMemberId, verifiedRoster, options);
  return [
    ...chunked('board', roomId, served.tasks),
    ...chunked('decisions', roomId, served.decisions),
    ...chunked('reactions', roomId, served.reactions),
    ...chunked('retractions', roomId, served.retractions),
    ...(served.curation.length && curationChunks ? curationChunks(roomId, served.curation) : []),
  ];
}
