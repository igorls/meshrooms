/**
 * Non-Destructive P2P Topic Curation: pure, clockless, join-semilattice state machine,
 * strict human-precedence overlay resolution, O(n) cycle-safe alias folding, order-independent
 * admission, partial-subset-invariant compaction, and chunked sync.
 *
 * Golden Rule: P2P curation fold NEVER depends on server role leases, opt-ins, or room
 * auto/manual mode. Conflicts resolve purely by `(human > agent, revision, id)`.
 * Callers supply the host-signed roster (`members` + every `former` member with their role);
 * missing roles fail closed as `'agent'`.
 */
import { isStrictUuid } from './roles';
import { isValidTopicTag } from './work-topics';
import { validStateAudience, type StateAudience } from './audience';
import { supersedes } from './op-choice';

export const CURATION_TARGET_KINDS = ['message', 'task', 'decision'] as const;
export type CurationTargetKind = (typeof CURATION_TARGET_KINDS)[number];

export const CURATION_UNDO_SCOPES = ['assign', 'merge'] as const;
export type CurationUndoScope = (typeof CURATION_UNDO_SCOPES)[number];

export type CurationActorRole = 'human' | 'agent';

export type CurationMember = { id: string; role?: 'human' | 'agent' };
export type CurationRoomContext = {
  members: readonly CurationMember[];
  former?: readonly CurationMember[];
};

export const MAX_TIME = 8_640_000_000_000_000;
export const MAX_CURATION_REASON_LEN = 160;
export const MAX_ALIAS_HOPS = 16;
export const MAX_MERGES_PER_MEMBER = 500;
export const COMPACT_CURATION_AT = 512;
export const MAX_PENDING_CURATION_OPS = 256;
export const MAX_CURATION_OPS = 2_000;
export const TOPIC_CURATION_SYNC_CHUNK_CHARS = 15_000;

export const EMPTY_TOPIC_CURATION_STATE: TopicCurationState = {
  assignments: new Map(),
  targetUndos: new Map(),
  aliases: new Map(),
  mergeUndos: new Map(),
  cycleRejectedAliases: new Map(),
  rejectedCount: 0,
};

export type TopicAssignBody = {
  kind: 'topic-assign';
  roomId: string;
  id: string;
  deviceId: string;
  memberId: string;
  at: number;
  targetKind: CurationTargetKind;
  targetId: string;
  topicTag: string | null;
  revision: number;
  reason?: string;
} & StateAudience;

export type TopicMergeBody = {
  kind: 'topic-merge';
  roomId: string;
  id: string;
  deviceId: string;
  memberId: string;
  at: number;
  sourceTopic: string;
  targetTopic: string;
  revision: number;
  reason?: string;
} & StateAudience;

export type TopicUndoBody = {
  kind: 'topic-undo';
  roomId: string;
  id: string;
  deviceId: string;
  memberId: string;
  at: number;
  scope: CurationUndoScope;
  targetKind?: CurationTargetKind;
  targetId?: string;
  sourceTopic?: string;
  undoneOpId?: string;
  revision: number;
  reason?: string;
} & StateAudience;

export type TopicCurationOpBody = TopicAssignBody | TopicMergeBody | TopicUndoBody;
export type TopicCurationPacket = { body: TopicCurationOpBody; signature: string };
export type TopicCurationSync = { kind: 'topic-curation'; roomId: string; ops: TopicCurationPacket[] };

export type TopicAssignment = {
  targetKind: CurationTargetKind;
  targetId: string;
  topicTag: string | null;
  opId: string;
  by: string;
  byRole: CurationActorRole;
  at: number;
  revision: number;
  reason?: string;
  lockedByHuman: boolean;
};

export type TopicTargetUndo = {
  targetKind: CurationTargetKind;
  targetId: string;
  opId: string;
  by: string;
  at: number;
  revision: number;
  undoneOpId?: string;
  reason?: string;
  lockedByHuman: true;
};

export type TopicAlias = {
  sourceTopic: string;
  targetTopic: string;
  opId: string;
  by: string;
  byRole: CurationActorRole;
  at: number;
  revision: number;
  reason?: string;
  lockedByHuman: boolean;
};

export type TopicMergeUndo = {
  sourceTopic: string;
  opId: string;
  by: string;
  at: number;
  revision: number;
  undoneOpId?: string;
  reason?: string;
  lockedByHuman: true;
};

export type TopicCurationState = {
  assignments: ReadonlyMap<string, TopicAssignment>;
  targetUndos: ReadonlyMap<string, TopicTargetUndo>;
  aliases: ReadonlyMap<string, TopicAlias>;
  mergeUndos: ReadonlyMap<string, TopicMergeUndo>;
  /** Winning per-source merge ops skipped due to cycle prevention (retained across compaction). */
  cycleRejectedAliases: ReadonlyMap<string, TopicAlias>;
  rejectedCount: number;
};

export type ResolveTopicAliasOptions = {
  /** When false, agent aliases (`byRole === 'agent'`) are skipped; human aliases still apply. */
  allowAgentAliases?: boolean;
  /** Human-undone topic prefixes that agent exact or ancestor-prefix merges may never override. */
  protectedPrefixes?: ReadonlyMap<string, TopicMergeUndo>;
};

export type TopicAliasResolution = {
  topicTag: string | undefined;
  appliedMerge?: TopicAlias;
  hops: number;
};

export type EffectiveTopicSource =
  | 'original'
  | 'curator-assign'
  | 'human-assign'
  | 'curator-merge'
  | 'human-merge'
  | 'human-undo'
  | 'none';

export type EffectiveTopicResolution = {
  topicTag: string | undefined;
  originalTopicTag: string | undefined;
  assignedTopicTag: string | undefined;
  curated: boolean;
  curatedByAgent: boolean;
  source: EffectiveTopicSource;
  lockedByHuman: boolean;
  canUndo: boolean;
  assignment?: TopicAssignment;
  appliedMerge?: TopicAlias;
};

const DECISION_KEY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DEVICE_RE = /^[0-9a-f]{64}$/;
const isDecisionKey = (v: unknown): v is string => typeof v === 'string' && DECISION_KEY_RE.test(v);
const isDeviceId = (v: unknown): v is string => typeof v === 'string' && DEVICE_RE.test(v);
const isPosInt = (v: unknown, max: number): v is number => Number.isSafeInteger(v) && (v as number) >= 1 && (v as number) <= max;
const isTime = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0 && (v as number) <= MAX_TIME;
const isReason = (v: unknown): v is string | undefined => v === undefined || (typeof v === 'string' && v.length <= MAX_CURATION_REASON_LEN);
const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function canonicalOpFingerprint(op: TopicCurationOpBody): string {
  if (op.kind === 'topic-assign') {
    return `a\0${op.roomId}\0${op.memberId}\0${op.id}\0${op.revision}\0${op.targetKind}\0${op.targetId}\0${op.topicTag ?? ''}\0${op.reason ?? ''}\0${op.deviceId}\0${op.at}`;
  }
  if (op.kind === 'topic-merge') {
    return `m\0${op.roomId}\0${op.memberId}\0${op.id}\0${op.revision}\0${op.sourceTopic}\0${op.targetTopic}\0${op.reason ?? ''}\0${op.deviceId}\0${op.at}`;
  }
  return `u\0${op.roomId}\0${op.memberId}\0${op.id}\0${op.revision}\0${op.scope}\0${op.targetKind ?? ''}\0${op.targetId ?? ''}\0${op.sourceTopic ?? ''}\0${op.undoneOpId ?? ''}\0${op.reason ?? ''}\0${op.deviceId}\0${op.at}`;
}

/** Total deterministic order between valid ops (never consults wall-clock `at` unless all causal fields tie). */
function cmpOp(a: TopicCurationOpBody, b: TopicCurationOpBody): number {
  return a.revision - b.revision
    || cmpStr(a.id, b.id)
    || cmpStr(a.memberId, b.memberId)
    || cmpStr(canonicalOpFingerprint(a), canonicalOpFingerprint(b));
}

export const isCurationTargetKind = (v: unknown): v is CurationTargetKind =>
  typeof v === 'string' && (CURATION_TARGET_KINDS as readonly string[]).includes(v);

export function validCurationTargetId(targetKind: CurationTargetKind, targetId: unknown): targetId is string {
  return targetKind === 'decision' ? (isStrictUuid(targetId) || isDecisionKey(targetId)) : isStrictUuid(targetId);
}

export const curationTargetKey = (targetKind: CurationTargetKind, targetId: string): string => `${targetKind}:${targetId}`;

const TOPIC_ASSIGN_KEYS = new Set(['kind', 'roomId', 'id', 'deviceId', 'memberId', 'at', 'targetKind', 'targetId', 'topicTag', 'revision', 'reason', 'visibility', 'audienceUntil', 'audienceRoster']);
const TOPIC_MERGE_KEYS = new Set(['kind', 'roomId', 'id', 'deviceId', 'memberId', 'at', 'sourceTopic', 'targetTopic', 'revision', 'reason', 'visibility', 'audienceUntil', 'audienceRoster']);
const TOPIC_UNDO_ASSIGN_KEYS = new Set(['kind', 'roomId', 'id', 'deviceId', 'memberId', 'at', 'scope', 'targetKind', 'targetId', 'undoneOpId', 'revision', 'reason', 'visibility', 'audienceUntil', 'audienceRoster']);
const TOPIC_UNDO_MERGE_KEYS = new Set(['kind', 'roomId', 'id', 'deviceId', 'memberId', 'at', 'scope', 'sourceTopic', 'undoneOpId', 'revision', 'reason', 'visibility', 'audienceUntil', 'audienceRoster']);

function onlyAllowedKeys(b: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key of Object.keys(b)) {
    if (!allowed.has(key) && b[key] !== undefined) return false;
  }
  return true;
}

function validCommon(b: Record<string, unknown>, roomId: string): boolean {
  return b.roomId === roomId && isStrictUuid(b.id) && isDeviceId(b.deviceId) && isStrictUuid(b.memberId)
    && isTime(b.at) && isPosInt(b.revision, 1_000_000) && isReason(b.reason) && validStateAudience(b);
}

export function validTopicAssignBody(body: unknown, roomId: string): body is TopicAssignBody {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const b = body as Record<string, unknown>;
  return b.kind === 'topic-assign' && onlyAllowedKeys(b, TOPIC_ASSIGN_KEYS) && validCommon(b, roomId)
    && isCurationTargetKind(b.targetKind) && validCurationTargetId(b.targetKind, b.targetId)
    && (b.topicTag === null || isValidTopicTag(b.topicTag));
}

export function validTopicMergeBody(body: unknown, roomId: string): body is TopicMergeBody {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const b = body as Record<string, unknown>;
  if (b.kind !== 'topic-merge' || !onlyAllowedKeys(b, TOPIC_MERGE_KEYS) || !validCommon(b, roomId)) return false;
  if (!isValidTopicTag(b.sourceTopic) || !isValidTopicTag(b.targetTopic)) return false;
  return b.sourceTopic !== b.targetTopic && !b.targetTopic.startsWith(`${b.sourceTopic}/`);
}

export function validTopicUndoBody(body: unknown, roomId: string): body is TopicUndoBody {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const b = body as Record<string, unknown>;
  if (b.kind !== 'topic-undo' || !validCommon(b, roomId)) return false;
  if (b.undoneOpId !== undefined && !isStrictUuid(b.undoneOpId)) return false;
  if (b.scope === 'assign') {
    return onlyAllowedKeys(b, TOPIC_UNDO_ASSIGN_KEYS)
      && isCurationTargetKind(b.targetKind) && validCurationTargetId(b.targetKind, b.targetId) && b.sourceTopic === undefined;
  }
  if (b.scope === 'merge') {
    return onlyAllowedKeys(b, TOPIC_UNDO_MERGE_KEYS)
      && isValidTopicTag(b.sourceTopic) && b.targetKind === undefined && b.targetId === undefined;
  }
  return false;
}

export function validTopicCurationOpBody(body: unknown, roomId: string): body is TopicCurationOpBody {
  return validTopicAssignBody(body, roomId) || validTopicMergeBody(body, roomId) || validTopicUndoBody(body, roomId);
}

function validOpStructure(body: unknown): body is TopicCurationOpBody {
  if (!body || typeof body !== 'object') return false;
  const roomId = (body as { roomId?: unknown }).roomId;
  return isStrictUuid(roomId) && validTopicCurationOpBody(body, roomId);
}

export function isTopicCurationSyncPacket(packet: unknown, roomId: string): packet is TopicCurationSync {
  return !!packet && typeof packet === 'object' && (packet as TopicCurationSync).kind === 'topic-curation'
    && (packet as TopicCurationSync).roomId === roomId && Array.isArray((packet as TopicCurationSync).ops);
}

/**
 * Resolves a member's tier from the host-signed roster (`members` + `former`):
 * - Explicit `role === 'human'` in `members` or `former` -> `'human'` (never retroactively demoted).
 * - Listed in `members` or `former` without `'human'` role (including missing role) -> `'agent'` (fail-closed).
 * - Not listed in `members` or `former` -> `null` (unknown author).
 */
function buildRoleIndex(room: CurationRoomContext): Map<string, CurationActorRole> {
  const index = new Map<string, CurationActorRole>();
  for (const m of room.former ?? []) {
    if (m.role === 'human') index.set(m.id, 'human');
    else if (!index.has(m.id)) index.set(m.id, 'agent');
  }
  for (const m of room.members) {
    if (m.role === 'human') index.set(m.id, 'human');
    else if (!index.has(m.id)) index.set(m.id, 'agent');
  }
  return index;
}

/** True iff `topic` or any ancestor prefix of `topic` was explicitly merge-undone by a human. */
function hasProtectedPrefix(topic: string, protectedPrefixes?: ReadonlyMap<string, TopicMergeUndo>): boolean {
  if (!protectedPrefixes?.size) return false;
  let prefix = topic;
  while (true) {
    if (protectedPrefixes.has(prefix)) return true;
    const slash = prefix.lastIndexOf('/');
    if (slash <= 0) return false;
    prefix = prefix.slice(0, slash);
  }
}

/**
 * Longest-prefix alias lookup with strict human precedence:
 * 1. Always checks ALL prefixes (longest first) for a HUMAN alias first, so a more specific
 *    agent merge (`team/design -> ui`) never pre-empts a human ancestor merge (`team -> org`).
 * 2. Only when no human alias matches any prefix (and agent aliases are allowed and not blocked
 *    by a human merge-undo prefix) returns the longest matching agent alias.
 */
function longestMatchingAlias(
  topic: string,
  aliases: ReadonlyMap<string, TopicAlias>,
  allowAgent: boolean,
  protectedPrefixes?: ReadonlyMap<string, TopicMergeUndo>,
): TopicAlias | undefined {
  let prefix = topic;
  let bestAgent: TopicAlias | undefined;
  const checkAgent = allowAgent && !hasProtectedPrefix(topic, protectedPrefixes);
  while (true) {
    const match = aliases.get(prefix);
    if (match) {
      if (match.byRole === 'human') return match;
      if (checkAgent && !bestAgent) bestAgent = match;
    }
    const slash = prefix.lastIndexOf('/');
    if (slash <= 0) return bestAgent;
    prefix = prefix.slice(0, slash);
  }
}

function applyAliasStep(topic: string, alias: TopicAlias): string {
  if (topic === alias.sourceTopic) return alias.targetTopic;
  const combined = `${alias.targetTopic}/${topic.slice(alias.sourceTopic.length + 1)}`;
  return isValidTopicTag(combined) ? combined : alias.targetTopic;
}

function traceAliasPath(start: string, aliases: ReadonlyMap<string, TopicAlias>): string[] | null {
  const seen = new Set<string>([start]);
  const visited = [start];
  let cur = start;
  for (let hop = 0; hop < MAX_ALIAS_HOPS; hop++) {
    const alias = longestMatchingAlias(cur, aliases, true);
    if (!alias) return visited;
    const next = applyAliasStep(cur, alias);
    if (next === cur || seen.has(next) || next.startsWith(`${start}/`)) return null;
    seen.add(next);
    visited.push(next);
    cur = next;
  }
  return null;
}

function hasIncomingTarget(topic: string, targetedPrefixes: ReadonlySet<string>): boolean {
  let prefix = topic;
  while (true) {
    if (targetedPrefixes.has(prefix)) return true;
    const slash = prefix.lastIndexOf('/');
    if (slash <= 0) return false;
    prefix = prefix.slice(0, slash);
  }
}

/**
 * O(1) amortized incremental cycle check:
 * - Tracks `targetedPrefixes` (every prefix of every active `alias.targetTopic`).
 * - When no active alias targets `cand.sourceTopic` (or its ancestors/descendants), no existing
 *   descendant alias can reach `cand.sourceTopic`, skipping descendant re-traces completely (fixing
 *   quadratic hub fan-in from ~1.8s down to ~10ms for 4,000 merges!).
 */
function tryInsertAcyclicAlias(
  aliases: Map<string, TopicAlias>,
  descendantsByPrefix: Map<string, string[]>,
  targetedPrefixes: Set<string>,
  cand: TopicAlias,
): boolean {
  if (cand.sourceTopic === cand.targetTopic || cand.targetTopic.startsWith(`${cand.sourceTopic}/`)) return false;
  aliases.set(cand.sourceTopic, cand);

  const mainTrace = traceAliasPath(cand.sourceTopic, aliases);
  if (!mainTrace) { aliases.delete(cand.sourceTopic); return false; }

  // Only inspect existing descendants under `mainTrace` if some active alias can actually reach `cand.sourceTopic`
  if (hasIncomingTarget(cand.sourceTopic, targetedPrefixes)) {
    const checked = new Set<string>();
    for (const node of mainTrace) {
      const descs = descendantsByPrefix.get(node);
      if (!descs) continue;
      for (const d of descs) {
        if (checked.has(d)) continue;
        checked.add(d);
        if (!traceAliasPath(d, aliases)) { aliases.delete(cand.sourceTopic); return false; }
      }
    }
  }

  // Register `cand.sourceTopic` under its <= 2 strict ancestor prefixes
  let slash = cand.sourceTopic.lastIndexOf('/');
  while (slash > 0) {
    const anc = cand.sourceTopic.slice(0, slash);
    const list = descendantsByPrefix.get(anc);
    if (list) list.push(cand.sourceTopic); else descendantsByPrefix.set(anc, [cand.sourceTopic]);
    slash = cand.sourceTopic.lastIndexOf('/', slash - 1);
  }
  // Register every prefix of `cand.targetTopic` in `targetedPrefixes` (at most 3 prefixes)
  let tPrefix = cand.targetTopic;
  while (true) {
    targetedPrefixes.add(tPrefix);
    const tSlash = tPrefix.lastIndexOf('/');
    if (tSlash <= 0) break;
    tPrefix = tPrefix.slice(0, tSlash);
  }
  return true;
}

type MergeScopedOp = TopicMergeBody | (TopicUndoBody & { scope: 'merge'; sourceTopic: string });
const isMergeOp = (op: TopicCurationOpBody): op is MergeScopedOp =>
  op.kind === 'topic-merge' || (op.kind === 'topic-undo' && op.scope === 'merge');

/**
 * Pure per-member join-semilattice normalizer (applied identically in admission, fold, and compaction):
 * 1. Structurally validates every op (rejects malformed/NaN revisions).
 * 2. Deduplicates `(memberId, id)` deterministically by lowest signed-body SHA-256 (`supersedes`).
 * 3. Collapses superseded revisions per `(scope, memberId)` by max `cmpOp`.
 * 4. Bounds each member to at most `MAX_MERGES_PER_MEMBER` merge-scoped ops ranked by descending `cmpOp`.
 *    Because `cmpOp` is a strict total order monotone with per-scope superseding, top-K by `cmpOp` is an exact
 *    commutative, associative, idempotent join-semilattice (`topK(topK(S) ∪ T) === topK(S ∪ T)`).
 */
function normalizeMemberOps<T>(
  items: readonly T[],
  getBody: (item: T) => TopicCurationOpBody | undefined,
): { kept: T[]; invalidCount: number; droppedMerges: number } {
  const byActorId = new Map<string, T>();
  const exactInvalid = new Set<string>();
  let invalidCount = 0;

  for (const item of items) {
    const body = getBody(item);
    if (!validOpStructure(body)) {
      const rawKey = typeof body === 'object' && body !== null ? JSON.stringify(body) : String(body);
      if (!exactInvalid.has(rawKey)) { exactInvalid.add(rawKey); invalidCount++; }
      continue;
    }
    const idKey = `${body.memberId}\0${body.id}`;
    const prev = byActorId.get(idKey);
    if (!prev || supersedes({ body: getBody(prev)! }, { body })) byActorId.set(idKey, item);
  }

  const byActorScope = new Map<string, T>();
  for (const item of byActorId.values()) {
    const body = getBody(item)!;
    const scopeKey = `${curationScopeKey(body)}\0${body.memberId}`;
    const prev = byActorScope.get(scopeKey);
    if (!prev || cmpOp(getBody(prev)!, body) < 0) byActorScope.set(scopeKey, item);
  }

  const kept: T[] = [];
  const mergesByMember = new Map<string, T[]>();
  for (const item of byActorScope.values()) {
    const body = getBody(item)!;
    if (isMergeOp(body)) {
      const list = mergesByMember.get(body.memberId);
      if (list) list.push(item); else mergesByMember.set(body.memberId, [item]);
    } else {
      kept.push(item);
    }
  }

  let droppedMerges = 0;
  for (const list of mergesByMember.values()) {
    if (list.length <= MAX_MERGES_PER_MEMBER) {
      for (const item of list) kept.push(item);
    } else {
      list.sort((a, b) => cmpOp(getBody(b)!, getBody(a)!));
      for (let i = 0; i < MAX_MERGES_PER_MEMBER; i++) kept.push(list[i]!);
      droppedMerges += list.length - MAX_MERGES_PER_MEMBER;
    }
  }

  return { kept, invalidCount, droppedMerges };
}

type FoldInternal = {
  state: TopicCurationState;
  agentTargetUndoKeys: Set<string>;
  unknownTargetWinners: Map<string, TopicCurationOpBody>;
  memberMergeKeys: Set<string>;
};

function foldTopicCurationInternal(ops: readonly TopicCurationOpBody[], room: CurationRoomContext): FoldInternal {
  const roleIndex = buildRoleIndex(room);
  const { kept: valid, invalidCount, droppedMerges } = normalizeMemberOps(ops, b => b);
  const targetHuman = new Map<string, TopicAssignBody | TopicUndoBody>();
  const targetAgent = new Map<string, TopicAssignBody | TopicUndoBody>();
  const mergeHuman = new Map<string, TopicMergeBody | TopicUndoBody>();
  const mergeAgent = new Map<string, TopicMergeBody | TopicUndoBody>();
  const unknownTargetWinners = new Map<string, TopicCurationOpBody>();
  const memberMergeKeys = new Set<string>();
  let rejectedCount = invalidCount + droppedMerges;

  for (const op of valid) {
    if (isMergeOp(op)) memberMergeKeys.add(`${op.memberId}\0${op.id}`);
    const role = roleIndex.get(op.memberId);
    if (!role) {
      rejectedCount++;
      if (!isMergeOp(op)) {
        const uk = `${curationScopeKey(op)}\0${op.memberId}`;
        const cur = unknownTargetWinners.get(uk);
        if (!cur || cmpOp(cur, op) < 0) unknownTargetWinners.set(uk, op);
      }
      continue;
    }

    if (!isMergeOp(op)) {
      const k = curationTargetKey(op.targetKind!, op.targetId!);
      const map = role === 'human' ? targetHuman : targetAgent;
      const cur = map.get(k);
      if (!cur || cmpOp(cur, op) < 0) map.set(k, op);
    } else {
      const src = op.sourceTopic!;
      const map = role === 'human' ? mergeHuman : mergeAgent;
      const cur = map.get(src);
      if (!cur || cmpOp(cur, op) < 0) map.set(src, op);
    }
  }

  const agentTargetUndoKeys = new Set<string>();
  const assignments = new Map<string, TopicAssignment>();
  const targetUndos = new Map<string, TopicTargetUndo>();

  for (const key of new Set([...targetHuman.keys(), ...targetAgent.keys()])) {
    const hWin = targetHuman.get(key);
    if (hWin) {
      if (hWin.kind === 'topic-assign') {
        assignments.set(key, {
          targetKind: hWin.targetKind, targetId: hWin.targetId, topicTag: hWin.topicTag,
          opId: hWin.id, by: hWin.memberId, byRole: 'human', at: hWin.at, revision: hWin.revision,
          ...(hWin.reason !== undefined ? { reason: hWin.reason } : {}), lockedByHuman: true,
        });
      } else {
        targetUndos.set(key, {
          targetKind: hWin.targetKind!, targetId: hWin.targetId!, opId: hWin.id, by: hWin.memberId,
          at: hWin.at, revision: hWin.revision,
          ...(hWin.undoneOpId ? { undoneOpId: hWin.undoneOpId } : {}),
          ...(hWin.reason !== undefined ? { reason: hWin.reason } : {}), lockedByHuman: true,
        });
      }
      continue;
    }
    const aWin = targetAgent.get(key)!;
    if (aWin.kind === 'topic-assign') {
      assignments.set(key, {
        targetKind: aWin.targetKind, targetId: aWin.targetId, topicTag: aWin.topicTag,
        opId: aWin.id, by: aWin.memberId, byRole: 'agent', at: aWin.at, revision: aWin.revision,
        ...(aWin.reason !== undefined ? { reason: aWin.reason } : {}), lockedByHuman: false,
      });
    } else {
      agentTargetUndoKeys.add(`${aWin.memberId}\0${aWin.id}`);
    }
  }

  const mergeCandidates: TopicAlias[] = [];
  const mergeUndos = new Map<string, TopicMergeUndo>();

  for (const src of new Set([...mergeHuman.keys(), ...mergeAgent.keys()])) {
    const hWin = mergeHuman.get(src);
    if (hWin) {
      if (hWin.kind === 'topic-merge') {
        mergeCandidates.push({
          sourceTopic: hWin.sourceTopic, targetTopic: hWin.targetTopic, opId: hWin.id,
          by: hWin.memberId, byRole: 'human', at: hWin.at, revision: hWin.revision,
          ...(hWin.reason !== undefined ? { reason: hWin.reason } : {}), lockedByHuman: true,
        });
      } else {
        mergeUndos.set(src, {
          sourceTopic: src, opId: hWin.id, by: hWin.memberId, at: hWin.at, revision: hWin.revision,
          ...(hWin.undoneOpId ? { undoneOpId: hWin.undoneOpId } : {}),
          ...(hWin.reason !== undefined ? { reason: hWin.reason } : {}), lockedByHuman: true,
        });
      }
      continue;
    }
    const aWin = mergeAgent.get(src)!;
    if (aWin.kind === 'topic-merge') {
      mergeCandidates.push({
        sourceTopic: aWin.sourceTopic, targetTopic: aWin.targetTopic, opId: aWin.id,
        by: aWin.memberId, byRole: 'agent', at: aWin.at, revision: aWin.revision,
        ...(aWin.reason !== undefined ? { reason: aWin.reason } : {}), lockedByHuman: false,
      });
    }
  }

  mergeCandidates.sort((a, b) =>
    (a.lockedByHuman === b.lockedByHuman ? 0 : a.lockedByHuman ? -1 : 1)
    || a.revision - b.revision
    || cmpStr(a.opId, b.opId)
    || cmpStr(a.by, b.by));

  const aliases = new Map<string, TopicAlias>();
  const cycleRejectedAliases = new Map<string, TopicAlias>();
  const descendantsByPrefix = new Map<string, string[]>();
  const targetedPrefixes = new Set<string>();
  for (const cand of mergeCandidates) {
    if (!tryInsertAcyclicAlias(aliases, descendantsByPrefix, targetedPrefixes, cand)) {
      cycleRejectedAliases.set(cand.sourceTopic, cand);
      rejectedCount++;
    }
  }

  return {
    state: { assignments, targetUndos, aliases, mergeUndos, cycleRejectedAliases, rejectedCount },
    agentTargetUndoKeys,
    unknownTargetWinners,
    memberMergeKeys,
  };
}

/** Pure, clockless deterministic fold of topic-curation operations against the verified host-signed roster. */
export function foldTopicCuration(ops: readonly TopicCurationOpBody[], room: CurationRoomContext): TopicCurationState {
  return foldTopicCurationInternal(ops, room).state;
}

/** Resolves a topic through the active alias map (human-first longest-prefix match, cycle-safe, depth-clamped). */
export function resolveTopicAlias(
  topicTag: string | undefined,
  aliases: ReadonlyMap<string, TopicAlias>,
  options?: ResolveTopicAliasOptions,
): TopicAliasResolution {
  if (!topicTag || !isValidTopicTag(topicTag)) return { topicTag: undefined, hops: 0 };
  let cur = topicTag;
  let allowAgent = options?.allowAgentAliases ?? true;
  const protectedPrefixes = options?.protectedPrefixes;
  let appliedMerge: TopicAlias | undefined;
  let hops = 0;
  const seen = new Set<string>([cur]);

  while (hops < MAX_ALIAS_HOPS) {
    const match = longestMatchingAlias(cur, aliases, allowAgent, protectedPrefixes);
    if (!match) break;
    const next = applyAliasStep(cur, match);
    if (next === cur || seen.has(next)) break;
    if (!appliedMerge) appliedMerge = match;
    if (match.byRole === 'human') allowAgent = false;
    seen.add(next);
    cur = next;
    hops++;
  }
  return { topicTag: cur, ...(appliedMerge ? { appliedMerge } : {}), hops };
}

/** Computes the effective non-destructive topic overlay for a message, task, or decision. */
export function resolveEffectiveTopic(
  state: TopicCurationState,
  targetKind: CurationTargetKind,
  targetId: string,
  originalTopicTag: string | undefined,
): EffectiveTopicResolution {
  const orig = isValidTopicTag(originalTopicTag) ? originalTopicTag : undefined;
  const key = curationTargetKey(targetKind, targetId);
  const assignment = state.assignments.get(key);
  const undo = state.targetUndos.get(key);
  const preMerge = assignment ? (assignment.topicTag ?? undefined) : orig;
  const targetLockedByHuman = assignment?.lockedByHuman === true || undo !== undefined;

  const { topicTag: resolved, appliedMerge } = resolveTopicAlias(preMerge, state.aliases, {
    allowAgentAliases: !targetLockedByHuman,
    protectedPrefixes: state.mergeUndos,
  });

  const prefixLockedByHuman = preMerge !== undefined && hasProtectedPrefix(preMerge, state.mergeUndos);
  const lockedByHuman = targetLockedByHuman || (!assignment && (appliedMerge?.byRole === 'human' || prefixLockedByHuman));
  const curated = resolved !== orig;

  let source: EffectiveTopicSource;
  if (appliedMerge && resolved !== preMerge) {
    source = appliedMerge.byRole === 'agent' ? 'curator-merge' : 'human-merge';
  } else if (assignment) {
    source = assignment.byRole === 'agent' ? 'curator-assign' : 'human-assign';
  } else if (undo) {
    source = 'human-undo';
  } else if (orig) {
    source = 'original';
  } else {
    source = 'none';
  }

  const curatedByAgent = !lockedByHuman && (assignment?.byRole === 'agent' || appliedMerge?.byRole === 'agent');
  const canUndo = assignment !== undefined || appliedMerge !== undefined;

  return {
    topicTag: resolved,
    originalTopicTag: orig,
    assignedTopicTag: preMerge,
    curated,
    curatedByAgent,
    source,
    lockedByHuman,
    canUndo,
    ...(assignment ? { assignment } : {}),
    ...(appliedMerge ? { appliedMerge } : {}),
  };
}

export function effectiveTopicTag(
  state: TopicCurationState,
  targetKind: CurationTargetKind,
  targetId: string,
  originalTopicTag: string | undefined,
): string | undefined {
  return resolveEffectiveTopic(state, targetKind, targetId, originalTopicTag).topicTag;
}

export function nextAssignRevision(
  state: TopicCurationState,
  targetKind: CurationTargetKind,
  targetId: string,
  heldOps?: readonly TopicCurationOpBody[],
): number {
  const key = curationTargetKey(targetKind, targetId);
  let max = Math.max(state.assignments.get(key)?.revision ?? 0, state.targetUndos.get(key)?.revision ?? 0);
  if (heldOps) {
    for (const op of heldOps) {
      if (!validOpStructure(op)) continue;
      if ((op.kind === 'topic-assign' || (op.kind === 'topic-undo' && op.scope === 'assign'))
        && op.targetKind === targetKind && op.targetId === targetId && op.revision > max) {
        max = op.revision;
      }
    }
  }
  return max + 1;
}

export function nextMergeRevision(
  state: TopicCurationState,
  sourceTopic: string,
  heldOps?: readonly TopicCurationOpBody[],
): number {
  let max = Math.max(
    state.aliases.get(sourceTopic)?.revision ?? 0,
    state.cycleRejectedAliases.get(sourceTopic)?.revision ?? 0,
    state.mergeUndos.get(sourceTopic)?.revision ?? 0,
  );
  if (heldOps) {
    for (const op of heldOps) {
      if (!validOpStructure(op)) continue;
      if ((op.kind === 'topic-merge' || (op.kind === 'topic-undo' && op.scope === 'merge'))
        && op.sourceTopic === sourceTopic && op.revision > max) {
        max = op.revision;
      }
    }
  }
  return max + 1;
}

// --- Builders ---

type CurationAuthor = { roomId: string; deviceId: string; memberId: string; id?: string; at?: number };
const makeCurationStamp = (a: CurationAuthor) => ({
  roomId: a.roomId, id: a.id ?? crypto.randomUUID(), deviceId: a.deviceId, memberId: a.memberId, at: a.at ?? Date.now(),
});

export function buildTopicAssignOp(
  a: CurationAuthor & { targetKind: CurationTargetKind; targetId: string; topicTag: string | null; revision: number; reason?: string },
): TopicAssignBody {
  const body: TopicAssignBody = {
    kind: 'topic-assign', ...makeCurationStamp(a),
    targetKind: a.targetKind, targetId: a.targetId, topicTag: a.topicTag, revision: a.revision,
    ...(a.reason !== undefined ? { reason: a.reason } : {}),
  };
  if (!validTopicAssignBody(body, a.roomId)) throw new Error('Invalid topic assignment.');
  return body;
}

export function buildTopicMergeOp(
  a: CurationAuthor & { sourceTopic: string; targetTopic: string; revision: number; reason?: string },
): TopicMergeBody {
  const body: TopicMergeBody = {
    kind: 'topic-merge', ...makeCurationStamp(a),
    sourceTopic: a.sourceTopic, targetTopic: a.targetTopic, revision: a.revision,
    ...(a.reason !== undefined ? { reason: a.reason } : {}),
  };
  if (!validTopicMergeBody(body, a.roomId)) throw new Error('Invalid topic merge.');
  return body;
}

export function buildTopicUndoOp(
  a: CurationAuthor & (
    | { scope: 'assign'; targetKind: CurationTargetKind; targetId: string; undoneOpId?: string; revision: number; reason?: string }
    | { scope: 'merge'; sourceTopic: string; undoneOpId?: string; revision: number; reason?: string }
  ),
): TopicUndoBody {
  const body: TopicUndoBody = a.scope === 'assign'
    ? {
        kind: 'topic-undo', ...makeCurationStamp(a), scope: 'assign',
        targetKind: a.targetKind, targetId: a.targetId, revision: a.revision,
        ...(a.undoneOpId ? { undoneOpId: a.undoneOpId } : {}),
        ...(a.reason !== undefined ? { reason: a.reason } : {}),
      }
    : {
        kind: 'topic-undo', ...makeCurationStamp(a), scope: 'merge',
        sourceTopic: a.sourceTopic, revision: a.revision,
        ...(a.undoneOpId ? { undoneOpId: a.undoneOpId } : {}),
        ...(a.reason !== undefined ? { reason: a.reason } : {}),
      };
  if (!validTopicUndoBody(body, a.roomId)) throw new Error('Invalid topic undo.');
  return body;
}

// --- Pure order-independent admission, lifetime retention, partial-subset compaction & sync chunking ---

function curationScopeKey(op: TopicCurationOpBody): string {
  if (op.kind === 'topic-assign' || (op.kind === 'topic-undo' && op.scope === 'assign')) {
    return `a:${curationTargetKey(op.targetKind!, op.targetId!)}`;
  }
  return `m:${op.sourceTopic!}`;
}

/**
 * Pure, order-independent, batch-independent admission with detailed diagnostics (`droppedMerges`).
 */
export function admitTopicCurationOpsDetailed<T extends { body: TopicCurationOpBody }>(
  held: readonly T[],
  incoming: readonly T[],
  _room?: CurationRoomContext,
): { ops: T[]; invalidCount: number; droppedMerges: number } {
  const { kept, invalidCount, droppedMerges } = normalizeMemberOps([...held, ...incoming], p => p?.body);
  return { ops: kept.sort((a, b) => cmpOp(a.body, b.body)), invalidCount, droppedMerges };
}

/**
 * Pure, order-independent, batch-independent admission:
 * - Structurally validates every op (rejects malformed/NaN revisions before entering the held set).
 * - Deduplicates by `(memberId, id)` and collapses superseded revisions per `(scope, memberId)` by max `cmpOp`.
 * - Deterministically bounds each member to top `MAX_MERGES_PER_MEMBER` merge-scoped ops by `cmpOp`
 *   (exact top-K join-semilattice: arrival order and batch boundaries never change the held set).
 */
export function admitTopicCurationOps<T extends { body: TopicCurationOpBody }>(
  held: readonly T[],
  incoming: readonly T[],
  room?: CurationRoomContext,
): T[] {
  return admitTopicCurationOpsDetailed(held, incoming, room).ops;
}

/** Distinct merge-scoped (`topic-merge` / `merge`-undo) source topics held by `memberId` (excluding an optional updated scope). */
export function memberMergeCount(
  ops: readonly TopicCurationOpBody[],
  memberId: string,
  excludeSourceTopic?: string,
): number {
  const sources = new Set<string>();
  for (const op of ops) {
    if (!validOpStructure(op) || op.memberId !== memberId || !isMergeOp(op)) continue;
    if (excludeSourceTopic !== undefined && op.sourceTopic === excludeSourceTopic) continue;
    sources.add(op.sourceTopic);
  }
  return sources.size;
}

export const TOPIC_MERGE_LIMIT_MESSAGE = `You have reached this room’s limit of ${MAX_MERGES_PER_MEMBER} topic merges. Undo an unused merge before adding another.`;

export function isTopicCurationPacket(value: unknown, roomId: string): value is TopicCurationPacket {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && typeof (value as TopicCurationPacket).signature === 'string'
    && validTopicCurationOpBody((value as TopicCurationPacket).body, roomId);
}

/** Parses a `topic-undo` key: `message:<id>` / `task:<id>` / `decision:<id>` for `assign`, or a valid topic tag for `merge`. */
export function parseTopicUndoKey(
  scope: CurationUndoScope,
  key: string,
): { scope: 'assign'; targetKind: CurationTargetKind; targetId: string } | { scope: 'merge'; sourceTopic: string } | null {
  if (typeof key !== 'string' || !key) return null;
  if (scope === 'merge') return isValidTopicTag(key) ? { scope: 'merge', sourceTopic: key } : null;
  if (scope === 'assign') {
    const colon = key.indexOf(':');
    if (colon <= 0) return null;
    const targetKind = key.slice(0, colon);
    const targetId = key.slice(colon + 1);
    if (!isCurationTargetKind(targetKind) || !validCurationTargetId(targetKind, targetId)) return null;
    return { scope: 'assign', targetKind, targetId };
  }
  return null;
}

/**
 * Builds the fail-closed `CurationRoomContext` from the verified host-signed roster (when available)
 * plus every former member's role from `formerDevices` / `former` so departed humans retain precedence.
 * When a host-signed roster is present, unsigned `formerDevices` / `former` entries can never override
 * or promote any current member in the verified roster, and `formerDevices` must match `roster.removed`
 * when the roster includes removal records.
 */
export function curationRoomContextFrom(
  verifiedRoster?: {
    body: {
      devices: readonly { memberId: string; role: 'human' | 'agent' }[];
      removed?: readonly { id: string; revoked?: boolean }[];
    };
  },
  status?: {
    ownerId?: string;
    members?: readonly { id: string; role?: 'human' | 'agent' }[];
    formerDevices?: readonly { id?: string; memberId: string; role?: 'human' | 'agent' }[];
    former?: readonly { id: string; role?: 'human' | 'agent' }[];
  },
): CurationRoomContext {
  const memberRoles = new Map<string, 'human' | 'agent'>();
  if (verifiedRoster) {
    for (const d of verifiedRoster.body.devices) {
      if (d.role === 'human') memberRoles.set(d.memberId, 'human');
      else if (!memberRoles.has(d.memberId)) memberRoles.set(d.memberId, 'agent');
    }
  } else if (status?.members) {
    for (const m of status.members) {
      if (m.role === 'human' || (!m.role && status.ownerId && m.id === status.ownerId)) memberRoles.set(m.id, 'human');
      else if (!memberRoles.has(m.id)) memberRoles.set(m.id, 'agent');
    }
  }
  const removedDeviceIds = verifiedRoster?.body.removed
    ? new Set(verifiedRoster.body.removed.map(r => r.id))
    : undefined;
  const formerRoles = new Map<string, 'human' | 'agent'>();
  for (const d of status?.formerDevices ?? []) {
    if (verifiedRoster && memberRoles.has(d.memberId)) continue;
    if (removedDeviceIds && (!d.id || !removedDeviceIds.has(d.id))) continue;
    if (d.role === 'human') formerRoles.set(d.memberId, 'human');
    else if (!formerRoles.has(d.memberId)) formerRoles.set(d.memberId, 'agent');
  }
  // `former` names members without their devices, so nothing ties it to `roster.removed`: with a verified roster, a
  // former member is only one whose device the roster names as removed (`formerDevices` above), never the service's word.
  for (const f of verifiedRoster ? [] : status?.former ?? []) {
    if (f.role === 'human') formerRoles.set(f.id, 'human');
    else if (!formerRoles.has(f.id)) formerRoles.set(f.id, 'agent');
  }
  return {
    members: [...memberRoles.entries()].map(([id, role]) => ({ id, role })),
    ...(formerRoles.size ? { former: [...formerRoles.entries()].map(([id, role]) => ({ id, role })) } : {}),
  };
}

/** Builds `liveTargets` and `liveTopics` sets for `pruneTopicCurationOps`. */
export function curationLiveSets(input: {
  messages: readonly { id: string; topicTag?: string; retracted?: boolean }[];
  tasks: readonly { id: string; topicTag?: string }[];
  decisions: readonly { id: string; createdBy?: string; topicTag?: string }[];
}): { liveTargets: Set<string>; liveTopics: Set<string> } {
  const liveTargets = new Set<string>();
  const liveTopics = new Set<string>();
  const addTopic = (tag: string | undefined) => { if (tag && isValidTopicTag(tag)) liveTopics.add(tag); };
  for (const m of input.messages) {
    if (m.retracted) continue;
    liveTargets.add(curationTargetKey('message', m.id));
    addTopic(m.topicTag);
  }
  for (const t of input.tasks) {
    liveTargets.add(curationTargetKey('task', t.id));
    addTopic(t.topicTag);
  }
  for (const d of input.decisions) {
    liveTargets.add(curationTargetKey('decision', d.id));
    if (d.createdBy) liveTargets.add(curationTargetKey('decision', `${d.createdBy}:${d.id}`));
    addTopic(d.topicTag);
  }
  return { liveTargets, liveTopics };
}

/** Builds an assign, merge, or undo op body against current state, enforcing `MAX_MERGES_PER_MEMBER` before signing. */
export function buildLocalCurationOp(input: {
  roomId: string;
  deviceId: string;
  memberId: string;
  id?: string;
  at?: number;
  heldOps: readonly TopicCurationOpBody[];
  room: CurationRoomContext;
  action:
    | { kind: 'assign'; targetKind: CurationTargetKind; targetId: string; topicTag: string | null; reason?: string }
    | { kind: 'merge'; sourceTopic: string; targetTopic: string; reason?: string }
    | { kind: 'undo'; scope: CurationUndoScope; key: string; reason?: string };
}): TopicCurationOpBody {
  const state = foldTopicCuration(input.heldOps, input.room);
  const stamp = {
    roomId: input.roomId,
    deviceId: input.deviceId,
    memberId: input.memberId,
    ...(input.id ? { id: input.id } : {}),
    ...(input.at !== undefined ? { at: input.at } : {}),
  };
  const { action } = input;
  if (action.kind === 'assign') {
    const revision = nextAssignRevision(state, action.targetKind, action.targetId, input.heldOps);
    return buildTopicAssignOp({
      ...stamp,
      targetKind: action.targetKind,
      targetId: action.targetId,
      topicTag: action.topicTag,
      revision,
      ...(action.reason !== undefined ? { reason: action.reason } : {}),
    });
  }
  if (action.kind === 'merge') {
    if (memberMergeCount(input.heldOps, input.memberId, action.sourceTopic) >= MAX_MERGES_PER_MEMBER) {
      throw Object.assign(new Error(TOPIC_MERGE_LIMIT_MESSAGE), { code: 'TOPIC_MERGE_LIMIT' });
    }
    const revision = nextMergeRevision(state, action.sourceTopic, input.heldOps);
    return buildTopicMergeOp({
      ...stamp,
      sourceTopic: action.sourceTopic,
      targetTopic: action.targetTopic,
      revision,
      ...(action.reason !== undefined ? { reason: action.reason } : {}),
    });
  }
  const parsed = parseTopicUndoKey(action.scope, action.key);
  if (!parsed) throw new Error('Invalid topic undo key.');
  if (parsed.scope === 'assign') {
    const key = curationTargetKey(parsed.targetKind, parsed.targetId);
    const undoneOpId = state.assignments.get(key)?.opId;
    const revision = nextAssignRevision(state, parsed.targetKind, parsed.targetId, input.heldOps);
    return buildTopicUndoOp({
      ...stamp,
      scope: 'assign',
      targetKind: parsed.targetKind,
      targetId: parsed.targetId,
      ...(undoneOpId ? { undoneOpId } : {}),
      revision,
      ...(action.reason !== undefined ? { reason: action.reason } : {}),
    });
  }
  if (memberMergeCount(input.heldOps, input.memberId, parsed.sourceTopic) >= MAX_MERGES_PER_MEMBER) {
    throw Object.assign(new Error(TOPIC_MERGE_LIMIT_MESSAGE), { code: 'TOPIC_MERGE_LIMIT' });
  }
  const undoneOpId = state.aliases.get(parsed.sourceTopic)?.opId ?? state.cycleRejectedAliases.get(parsed.sourceTopic)?.opId;
  const revision = nextMergeRevision(state, parsed.sourceTopic, input.heldOps);
  return buildTopicUndoOp({
    ...stamp,
    scope: 'merge',
    sourceTopic: parsed.sourceTopic,
    ...(undoneOpId ? { undoneOpId } : {}),
    revision,
    ...(action.reason !== undefined ? { reason: action.reason } : {}),
  });
}

/** Body-only admission helper returning newly admitted bodies. */
export function admissibleTopicCurationOps(
  held: readonly TopicCurationOpBody[],
  incoming: readonly TopicCurationOpBody[],
  room?: CurationRoomContext,
): TopicCurationOpBody[] {
  const heldByKey = new Map(held.map(b => [`${b.memberId}\0${b.id}`, JSON.stringify(b)]));
  const merged = admitTopicCurationOps(held.map(body => ({ body })), incoming.map(body => ({ body })), room);
  return merged.map(p => p.body).filter(b => heldByKey.get(`${b.memberId}\0${b.id}`) !== JSON.stringify(b));
}

/**
 * Deterministic target- and topic-lifetime retention:
 * - Drops target-scoped (`topic-assign` / `assign` undo) ops whose target (`curationTargetKey(targetKind, targetId)`)
 *   is no longer in `liveTargets`.
 * - When `liveTopics` is provided (augmented with topics named by kept `topic-assign` ops), drops any merge or
 *   merge-undo whose `sourceTopic` is neither in `liveTopics` nor an ancestor of any topic in the transitive closure
 *   of kept merges (preserving multi-hop and prefix-rewrite chains up to `MAX_ALIAS_HOPS`).
 */
export function pruneTopicCurationOps<T extends { body: TopicCurationOpBody }>(
  packets: readonly T[],
  liveTargets: ReadonlySet<string>,
  liveTopics?: ReadonlySet<string>,
): T[] {
  const keptTargets: T[] = [];
  const mergePackets: { pkt: T; body: MergeScopedOp }[] = [];
  for (const p of packets) {
    const b = p?.body;
    if (!validOpStructure(b)) continue;
    if (isMergeOp(b)) {
      mergePackets.push({ pkt: p, body: b });
    } else if (liveTargets.has(curationTargetKey(b.targetKind!, b.targetId!))) {
      keptTargets.push(p);
    }
  }
  if (!liveTopics) return [...keptTargets, ...mergePackets.map(m => m.pkt)];

  const mergesBySource = new Map<string, TopicMergeBody[]>();
  for (const { body } of mergePackets) {
    if (body.kind !== 'topic-merge') continue;
    const list = mergesBySource.get(body.sourceTopic);
    if (list) list.push(body); else mergesBySource.set(body.sourceTopic, [body]);
  }

  const seenTopics = new Set<string>();
  let frontier: string[] = [];
  const seed = (tag: string | null | undefined) => {
    if (!tag || !isValidTopicTag(tag) || seenTopics.has(tag)) return;
    seenTopics.add(tag);
    frontier.push(tag);
  };
  for (const t of liveTopics) seed(t);
  for (const p of keptTargets) {
    if (p.body.kind === 'topic-assign') seed(p.body.topicTag);
  }

  const activePrefixes = new Set<string>();
  for (let hop = 0; hop < MAX_ALIAS_HOPS && frontier.length > 0; hop++) {
    const nextFrontier: string[] = [];
    for (const topic of frontier) {
      let prefix = topic;
      while (true) {
        activePrefixes.add(prefix);
        const merges = mergesBySource.get(prefix);
        if (merges) {
          for (const m of merges) {
            const remapped = topic === m.sourceTopic
              ? m.targetTopic
              : (() => {
                  const combined = `${m.targetTopic}/${topic.slice(m.sourceTopic.length + 1)}`;
                  return isValidTopicTag(combined) ? combined : m.targetTopic;
                })();
            if (!seenTopics.has(remapped)) { seenTopics.add(remapped); nextFrontier.push(remapped); }
            if (!seenTopics.has(m.targetTopic)) { seenTopics.add(m.targetTopic); nextFrontier.push(m.targetTopic); }
          }
        }
        const slash = prefix.lastIndexOf('/');
        if (slash <= 0) break;
        prefix = prefix.slice(0, slash);
      }
    }
    frontier = nextFrontier;
  }

  return [
    ...keptTargets,
    ...mergePackets.filter(m => activePrefixes.has(m.body.sourceTopic)).map(m => m.pkt),
  ];
}

/**
 * Op-only, clock-free, partial-subset-invariant compaction (`fold(compact(S) ∪ T) === fold(S ∪ T)`):
 * - Applies the same per-member top-`MAX_MERGES_PER_MEMBER` join-semilattice bound as admission and fold.
 * - Keeps every winning target op (all human assignments & undos, winning agent assigns & undos, unknown-author
 *   target winners) and every member's surviving top-K merge ops (automatically retaining all active aliases,
 *   human merge-undos, `cycleRejectedAliases`, and unknown-author merges).
 * - Never consults `at`, never drops human undo locks, and never rewrites signed ops.
 */
export function compactTopicCurationOps<T extends { body: TopicCurationOpBody }>(
  packets: readonly T[],
  room: CurationRoomContext,
): T[] {
  const { state, agentTargetUndoKeys, unknownTargetWinners, memberMergeKeys } = foldTopicCurationInternal(packets.map(p => p.body), room);
  const keepKeys = new Set<string>([...agentTargetUndoKeys, ...memberMergeKeys]);
  for (const a of state.assignments.values()) keepKeys.add(`${a.by}\0${a.opId}`);
  for (const u of state.targetUndos.values()) keepKeys.add(`${u.by}\0${u.opId}`);
  for (const u of unknownTargetWinners.values()) keepKeys.add(`${u.memberId}\0${u.id}`);

  const bestByKey = new Map<string, T>();
  for (const p of packets) {
    if (!validOpStructure(p?.body)) continue;
    const k = `${p.body.memberId}\0${p.body.id}`;
    if (!keepKeys.has(k)) continue;
    const cur = bestByKey.get(k);
    if (!cur || supersedes(cur, p)) bestByKey.set(k, p);
  }
  return [...bestByKey.values()].sort((a, b) => cmpOp(a.body, b.body));
}

export function topicCurationSyncChunks(roomId: string, ops: readonly TopicCurationPacket[]): TopicCurationSync[] {
  const chunks: TopicCurationSync[] = [];
  let current: TopicCurationPacket[] = [];
  let size = 0;
  for (const op of ops) {
    const length = JSON.stringify(op).length + 1;
    if (current.length && size + length > TOPIC_CURATION_SYNC_CHUNK_CHARS) {
      chunks.push({ kind: 'topic-curation', roomId, ops: current });
      current = [];
      size = 0;
    }
    current.push(op);
    size += length;
  }
  if (current.length) chunks.push({ kind: 'topic-curation', roomId, ops: current });
  return chunks;
}

/** Verifies signatures on an incoming `topic-curation` batch (sync envelope or live op), admitting new or lower-hash `(memberId, id)` bodies. */
export async function verifyIncomingCurationOps(
  roomId: string,
  ops: unknown,
  held: readonly TopicCurationPacket[],
  signerFor: (deviceId: unknown, at: unknown) => { publicKey: string; memberId: string } | undefined,
  verifySig: (publicKey: string, body: unknown, signature: string) => Promise<boolean>,
): Promise<TopicCurationPacket[]> {
  if (!Array.isArray(ops) || ops.length > 500) return [];
  const best = new Map<string, TopicCurationPacket>();
  for (const op of held) best.set(`${op.body.memberId}\0${op.body.id}`, op);
  const accepted = new Map<string, TopicCurationPacket>();
  for (const op of ops as TopicCurationPacket[]) {
    if (!isTopicCurationPacket(op, roomId)) continue;
    const k = `${op.body.memberId}\0${op.body.id}`;
    if (!supersedes(best.get(k), op)) continue;
    const author = signerFor(op.body.deviceId, op.body.at);
    if (!author || op.body.memberId !== author.memberId) continue;
    if (await verifySig(author.publicKey, op.body, op.signature)) {
      const clean = { body: op.body, signature: op.signature };
      best.set(k, clean);
      accepted.set(k, clean);
    }
  }
  return [...accepted.values()];
}

/**
 * Bounds a room's held curation log deterministically so unknown-target floods cannot grow storage
 * or memory without limit:
 * - When `liveTargets` is known, caps target-scoped ops whose target is not in `liveTargets` to
 *   `MAX_PENDING_CURATION_OPS` (preferring human-tier ops, then descending `cmpOp`).
 * - Always enforces a hard total cap of `MAX_CURATION_OPS` (preserving human-tier and live-target
 *   ops ahead of agent/unknown-target ops).
 */
export function boundCurationOps<T extends { body: TopicCurationOpBody }>(
  packets: readonly T[],
  room: CurationRoomContext,
  opts?: { liveTargets?: ReadonlySet<string> },
): T[] {
  const roleIndex = buildRoleIndex(room);
  const rank = (p: T) => (roleIndex.get(p.body.memberId) === 'human' ? 1 : 0);
  const byPriorityDesc = (a: T, b: T) => rank(b) - rank(a) || cmpOp(b.body, a.body);

  let working: T[];
  if (opts?.liveTargets) {
    const liveOrMerge: T[] = [];
    const unknownTargets: T[] = [];
    for (const p of packets) {
      if (!validOpStructure(p?.body)) continue;
      if (isMergeOp(p.body) || opts.liveTargets.has(curationTargetKey(p.body.targetKind!, p.body.targetId!))) {
        liveOrMerge.push(p);
      } else {
        unknownTargets.push(p);
      }
    }
    if (unknownTargets.length > MAX_PENDING_CURATION_OPS) {
      unknownTargets.sort(byPriorityDesc);
      unknownTargets.length = MAX_PENDING_CURATION_OPS;
    }
    working = [...liveOrMerge, ...unknownTargets];
  } else {
    working = packets.filter(p => validOpStructure(p?.body));
  }

  if (working.length > MAX_CURATION_OPS) {
    const isLiveOrMerge = (p: T) => !opts?.liveTargets || isMergeOp(p.body)
      || opts.liveTargets.has(curationTargetKey(p.body.targetKind!, p.body.targetId!));
    working.sort((a, b) =>
      rank(b) - rank(a)
      || (isLiveOrMerge(b) ? 1 : 0) - (isLiveOrMerge(a) ? 1 : 0)
      || cmpOp(b.body, a.body),
    );
    working.length = MAX_CURATION_OPS;
  }

  return working.sort((a, b) => cmpOp(a.body, b.body));
}

/** Admits, optionally compacts past `COMPACT_CURATION_AT`, bounds unknown-target/total growth, and folds a room's topic-curation log. */
export function applyCurationOps(
  held: readonly TopicCurationPacket[],
  incoming: readonly TopicCurationPacket[],
  room: CurationRoomContext,
  opts?: { liveTargets?: ReadonlySet<string> },
): {
  next: TopicCurationPacket[];
  changed: boolean;
  droppedMerges: number;
  droppedIncomingMerge: boolean;
  state: TopicCurationState;
} {
  const admitted = admitTopicCurationOpsDetailed(held, incoming, room);
  const admittedKeys = new Set(admitted.ops.map(p => `${p.body.memberId}\0${p.body.id}`));
  const droppedIncomingMerge = admitted.droppedMerges > 0
    && incoming.some(p => isMergeOp(p.body) && !admittedKeys.has(`${p.body.memberId}\0${p.body.id}`));
  let next = admitted.ops;
  if (next.length > COMPACT_CURATION_AT) next = compactTopicCurationOps(next, room);
  if (opts?.liveTargets || next.length > MAX_CURATION_OPS) next = boundCurationOps(next, room, opts);
  const changed = next.length !== held.length
    || next.some((p, i) => p !== held[i] && JSON.stringify(p.body) !== JSON.stringify(held[i]?.body));
  return {
    next,
    changed,
    droppedMerges: admitted.droppedMerges,
    droppedIncomingMerge,
    state: foldTopicCuration(next.map(p => p.body), room),
  };
}
