import type { RoomMapEntry } from './protocol.model';
import {
  AGENT_CHAIN_LIMIT,
  loopGuardLimits,
  proseText,
  type Task,
  type TaskStatus,
} from '@domain/collab';
import type { Participant } from '@domain/room';
import { parseMarkdown, type Block } from '@domain/markdown';
import type { TaskBody, TaskEvent } from '@domain/browser/board';
import { taskEventKey, taskTimeline } from '@domain/browser/board';
import {
  foldDecisions,
  isSteward,
  type Decision,
  type DecisionBody,
  type VoteBody,
} from '@domain/browser/decisions';
import { decisionRulesOf } from '@domain/browser/decision-rules';
export { decisionRulesOf, foldDecisions };
export { DecisionCloser } from '@domain/browser/decision-closer';
import type { ForYou } from '@domain/browser/attention';
import { companyOf } from '@domain/browser/company';
import { messageCard } from '@domain/browser/card';
import type { AttachmentRef } from '@domain/browser/files';
import { IMAGE_TYPES, shownText as attachmentShownText, type AttachmentRef as ShownAttachment } from '@domain/browser/files';
import { offerText, type DirectOffer } from '@domain/browser/direct';

/** The text a row shows: not the stand-in older devices see for attachments or direct offers alone. */
const shownText = (body: { text: string; attachments?: ShownAttachment[]; offers?: DirectOffer[] }): string => {
  if (!body.attachments?.length && !body.offers?.length) return body.text;
  return body.offers?.length && body.text === offerText(body.offers) ? '' : attachmentShownText(body);
};
const EMPTY_OFFERS: readonly DirectOffer[] = [];
import {
  analyzeHistory,
  MAX_SPARSE_RANGES_PER_DEVICE,
  messageKey,
  type HistoryAnalysis,
  type SeqRange,
} from '@domain/browser/history-sync';
import type { SavedMessage } from '@domain/browser/peers';
import {
  DEFAULT_ROOM_SETTINGS,
  type AgentHandoff,
  type BrowserMember,
  type RenameNotice,
  type RoomRenameNotice,
  type RoomSettings,
  type RoomStatus,
} from '@domain/browser/protocol';
import type { ReactionChip } from '@domain/browser/reactions';
import { isRetracted, type RetractBody } from '@domain/browser/retractions';
import type { ReadPosition } from '@domain/browser/unread';
import { taskFromDecision } from '@domain/browser/work-pane';
import {
  effectiveSurface,
  formatDecisionKeyThreadId,
  formatMessageThreadId,
  formatTaskThreadId,
  parseThreadId,
  shortThreadLabel,
} from '@domain/browser/work-threads';
import {
  normalizeTopicTag,
  parseTopicTag,
  topicAncestors,
  topicMatchesFilter,
} from '@domain/browser/work-topics';
import {
  curationTargetKey,
  resolveEffectiveTopic,
  type CurationTargetKind,
  type EffectiveTopicResolution,
  type TopicCurationState,
} from '@domain/browser/topic-curation';
import {
  MAX_STACK_PINS,
  STACK_WINDOW_MS,
  isHandoff,
  isHistoryNotice,
  isHostNotice,
  transcriptItemAt,
  type PinnedActionItem,
  type PinnedActionKind,
  type ResponseStack,
  type HistoryNotice,
  type HostNotice,
  type RoomNotice,
  type StreamEntry,
  type TranscriptItem,
} from '@domain/browser/work-stream';
import type {
  AwayHighlightView,
  FindMatch,
  MentionSegment,
  MessageRowView,
  PinnedActionView,
  ReactionChipView,
  ReplyPreviewView,
  ImageMessageView,
  SharedFileEntryView,
  SinceYouWereAwaySummary,
  StackJumpChipView,
  StackPreviewView,
  StatusParts,
  TaskEventSummary,
  ThreadContextView,
  ThreadSummaryView,
  ThreadsSnapshot,
  TimelineOp,
  TimelineRowView,
  TimelineView,
  TopicCountsView,
  TopicCuratedOverlayEntry,
  TopicCuratedView,
  TopicsSnapshot,
  TopicTreeNodeView,
} from './protocol.model';

import { deepEqual } from './deep-equal';

export { deepEqual } from './deep-equal';
export { topicMatchesFilter } from '@domain/browser/work-topics';

const EMPTY_THREADS_SNAPSHOT: ThreadsSnapshot = { threads: {}, summaries: {} };
const EMPTY_TOPICS_SNAPSHOT: TopicsSnapshot = {
  roots: [],
  flat: [],
  counts: {
    totalTopics: 0,
    taggedItems: 0,
    untaggedItems: 0,
    activeFilter: null,
    activeMatchCount: 0,
  },
};
const EMPTY_AWAY_SUMMARY: SinceYouWereAwaySummary = {
  visible: false,
  sinceAt: 0,
  awayDurationMs: 0,
  unreadMessages: 0,
  directMentions: 0,
  newOutcomes: 0,
  pendingDecisions: 0,
  taskUpdates: 0,
  activeTopics: [],
  highlights: [],
};
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const EMPTY_SUMMARY_MAP: ReadonlyMap<string, ThreadSummaryView> = new Map();
const EMPTY_CONTEXT_MAP: ReadonlyMap<string, ThreadContextView> = new Map();

const NO_TRUST_NOTES: StatusParts['trust'] = { unconfirmed: [], waiting: false };

export function statusPartsOf(status: RoomStatus): StatusParts {
  const settings = status.settings ?? DEFAULT_ROOM_SETTINGS;
  return {
    title: status.title,
    epoch: status.epoch,
    hostOnline: status.hostOnline,
    memberId: status.memberId,
    ownerId: status.ownerId,
    adminIds: status.adminIds ?? [],
    deviceId: status.deviceId,
    request: status.request,
    requests: status.requests ?? [],
    members: status.members ?? [],
    devices: status.devices ?? [],
    formerDevices: status.formerDevices ?? [],
    renames: status.renames ?? [],
    roomRenames: status.roomRenames ?? [],
    handoffs: status.handoffs ?? [],
    settings,
    // The verified roster's value (BrowserPeers.prepareStatus), never the room service's top-level copy.
    historyForNewcomers: status.settings?.historyForNewcomers ?? false,
    repositories: status.repositories ?? [],
    claims: status.claims ?? [],
    roleLeases: status.roleLeases ?? [],
    roleOptIns: status.roleOptIns ?? [],
    agentInvites: status.agentInvites ?? [],
    replacementsWaiting: status.replacementsWaiting ?? [],
    // Made by this device (or the app's runner) whole, never taken from the service: passed on as it is.
    trust: status.trust ? { ...status.trust, waiting: !!status.trust.waiting } : NO_TRUST_NOTES,
    expiresAt: status.expiresAt,
    relayUrl: status.relayUrl,
  };
}

/** Whether what the conversation shows from the signed device list (RoomTrustView.newcomers, earlier, handovers) differs in `next`. */
export function rosterShownChanged(prev: StatusParts['trust'] | undefined, next: StatusParts['trust'] | undefined): boolean {
  return !!next && (prev?.earlier !== next.earlier || !deepEqual(rosterNotices(prev), rosterNotices(next)));
}

/** The notices the signed device list gives: of the room's earlier history, and of each change of host. */
function rosterNotices(trust: StatusParts['trust'] | undefined): readonly (HistoryNotice | HostNotice)[] {
  return [...historyNotices(trust), ...(trust?.handovers ?? []).map(h => ({ id: h.id, at: h.at, madeHost: h.to, ...(h.from ? { by: h.from } : {}) }))];
}

/** The notices of the room's earlier history: opened to whoever the host admits, and shared with each member it was given to. */
function historyNotices(trust: StatusParts['trust'] | undefined): readonly HistoryNotice[] {
  const view = trust?.newcomers;
  if (!view) return [];
  return [
    ...(view.mode === 'all' && view.since !== undefined ? [{ id: `history-opened:${String(view.since)}`, at: view.since, history: 'opened' as const }] : []),
    ...(view.shared ?? []).map(s => ({ id: `history-shared:${s.id}:${String(s.at)}`, at: s.at, history: 'shared' as const, sharedWith: s.id })),
  ];
}

export function diffStatusParts(
  prev: StatusParts | undefined,
  next: StatusParts
): Partial<StatusParts> {
  if (!prev) return { ...next };
  const changed: Partial<Record<keyof StatusParts, unknown>> = {};
  const keys = Object.keys(next) as (keyof StatusParts)[];
  for (const key of keys) {
    if (!deepEqual(prev[key], next[key])) {
      changed[key] = next[key];
    }
  }
  return changed as Partial<StatusParts>;
}

const MARKDOWN_CACHE_LIMIT = 4096;
const markdownCache = new Map<string, readonly Block[]>();

const EMPTY_STRINGS: readonly string[] = [];
const EMPTY_RAW_REACTIONS: readonly ReactionChip[] = [];
const EMPTY_REACTIONS: readonly ReactionChipView[] = [];
const EMPTY_ATTACHMENTS: readonly AttachmentRef[] = [];
const EMPTY_BLOCKS: readonly Block[] = [];
const EMPTY_SEGMENTS: readonly MentionSegment[] = [];
const EMPTY_PINNED_ACTIONS: PinnedActionItem[] = [];
const EMPTY_PINNED_ACTION_VIEWS: readonly PinnedActionView[] = [];

function isPlainMarkdown(text: string, trimmed: string): boolean {
  const first = trimmed.charCodeAt(0);
  if (first === 45 || first === 43) return false;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    if (c < 32) {
      if (c === 9 || c === 10 || c === 13) return false;
      continue;
    }
    if (
      c === 35 ||
      c === 36 ||
      c === 42 ||
      c === 62 ||
      c === 91 ||
      c === 92 ||
      c === 93 ||
      c === 95 ||
      c === 96 ||
      c === 124 ||
      c === 126
    ) {
      return false;
    }
    if (c >= 48 && c <= 57) {
      const next = text.charCodeAt(i + 1);
      if (next === 46 || next === 41) return false;
    } else if (c === 104) {
      if (
        text.charCodeAt(i + 1) === 116 &&
        text.charCodeAt(i + 2) === 116 &&
        text.charCodeAt(i + 3) === 112
      ) {
        return false;
      }
    } else if (c === 72) {
      if (
        text.charCodeAt(i + 1) === 84 &&
        text.charCodeAt(i + 2) === 84 &&
        text.charCodeAt(i + 3) === 80
      ) {
        return false;
      }
    }
  }
  return true;
}

function parseMarkdownCached(text: string, issueRepository: string | undefined): readonly Block[] {
  const first = text.charCodeAt(0);
  const last = text.charCodeAt(text.length - 1);
  const trimmed =
    first > 32 && first < 127 && last > 32 && last < 127 ? text : text.trim();
  if (!trimmed) return EMPTY_BLOCKS;
  if (isPlainMarkdown(text, trimmed)) {
    return [{ type: 'paragraph', children: [{ type: 'text', text: trimmed }] }];
  }
  const key = `${issueRepository ?? ''}\0${text}`;
  const cached = markdownCache.get(key);
  if (cached) return cached;
  const parsed = parseMarkdown(text, { issueRepository });
  if (markdownCache.size >= MARKDOWN_CACHE_LIMIT) {
    const oldest = markdownCache.keys().next().value;
    if (oldest !== undefined) markdownCache.delete(oldest);
  }
  markdownCache.set(key, parsed);
  return parsed;
}

class LocalDayClock {
  private dayStart = Number.NaN;
  private dayEnd = Number.NaN;
  private cachedKey = '';

  dayKeyOf(at: number): string {
    if (at >= this.dayStart && at < this.dayEnd) return this.cachedKey;
    const d = new Date(at);
    const y = d.getFullYear();
    const m = d.getMonth();
    const day = d.getDate();
    this.dayStart = new Date(y, m, day).getTime();
    this.dayEnd = new Date(y, m, day + 1).getTime();
    this.cachedKey = `${String(y)}-${String(m + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    return this.cachedKey;
  }

  sameDay(a: number, b: number): boolean {
    return this.dayKeyOf(a) === this.dayKeyOf(b);
  }
}

function hasTopicCuration(state: TopicCurationState | undefined): state is TopicCurationState {
  return (
    state !== undefined &&
    (state.assignments.size > 0 ||
      state.aliases.size > 0 ||
      state.targetUndos.size > 0 ||
      state.mergeUndos.size > 0)
  );
}

function decisionCurationTargetId(
  state: TopicCurationState,
  decision: { readonly id: string; readonly key: string }
): string {
  const byKey = curationTargetKey('decision', decision.key);
  if (state.assignments.has(byKey) || state.targetUndos.has(byKey)) {
    return decision.key;
  }
  return decision.id;
}

function resolveOverlay(
  state: TopicCurationState | undefined,
  kind: CurationTargetKind,
  targetId: string,
  rawTag: string | undefined
): EffectiveTopicResolution | undefined {
  if (!hasTopicCuration(state)) return undefined;
  return resolveEffectiveTopic(state, kind, targetId, rawTag);
}

function effectiveTagFor(
  state: TopicCurationState | undefined,
  kind: CurationTargetKind,
  targetId: string,
  rawTag: string | undefined
): string | undefined {
  return hasTopicCuration(state)
    ? resolveEffectiveTopic(state, kind, targetId, rawTag).topicTag
    : rawTag;
}

function effectiveDecisionTag(
  state: TopicCurationState | undefined,
  decision: { readonly id: string; readonly key: string; readonly topicTag?: string }
): string | undefined {
  if (!hasTopicCuration(state)) return decision.topicTag;
  return resolveEffectiveTopic(state, 'decision', decisionCurationTargetId(state, decision), decision.topicTag)
    .topicTag;
}

function topicCuratedFrom(
  res: EffectiveTopicResolution | undefined,
  kind: CurationTargetKind,
  targetId: string,
  memberMap: ReadonlyMap<string, BrowserMember>
): TopicCuratedView | undefined {
  if (!res?.curatedByAgent) return undefined;
  if (res.source === 'curator-merge' && res.appliedMerge) {
    const by = res.appliedMerge.by;
    const byName = memberMap.get(by)?.name;
    return {
      scope: 'merge',
      key: res.appliedMerge.sourceTopic,
      by,
      ...(byName ? { byName } : {}),
      ...(res.originalTopicTag ? { previousTag: res.originalTopicTag } : {}),
    };
  }
  const by = res.assignment?.byRole === 'agent' ? res.assignment.by : res.appliedMerge?.by;
  if (!by) return undefined;
  const byName = memberMap.get(by)?.name;
  return {
    scope: 'assign',
    key: curationTargetKey(kind, targetId),
    by,
    ...(byName ? { byName } : {}),
    ...(res.originalTopicTag ? { previousTag: res.originalTopicTag } : {}),
  };
}

function isGrouped(
  prev: SavedMessage | undefined,
  curr: SavedMessage,
  clock: LocalDayClock,
  topicCuration?: TopicCurationState
): boolean {
  if (!prev) return false;
  const p = prev.packet.body;
  const c = curr.packet.body;
  return (
    p.memberId === c.memberId &&
    clock.sameDay(p.at, c.at) &&
    c.at - p.at < 300_000 &&
    !p.replyTo &&
    !c.replyTo &&
    !p.threadId &&
    !c.threadId &&
    (topicCuration
      ? effectiveTagFor(topicCuration, 'message', p.id, p.topicTag) ===
        effectiveTagFor(topicCuration, 'message', c.id, c.topicTag)
      : p.topicTag === c.topicTag)
  );
}

function runtimeLabelOf(member: BrowserMember | undefined): string | null {
  if (member?.role !== 'agent') return null;
  const parts = [member.harness, member.model, member.reasoningEffort, member.serviceTier].filter(
    (v): v is string => typeof v === 'string' && v.length > 0
  );
  return parts.length > 0 ? parts.join(' \u00b7 ') : null;
}

interface MentionNameEntry {
  readonly lowerName: string;
  readonly len: number;
  readonly memberId: string | undefined;
  readonly isBroadcast: boolean;
}

interface MemberDisplayMeta {
  readonly authorName: string;
  readonly authorRole: 'human' | 'agent';
  readonly authorAvatar: string | null;
  readonly operatorId: string | null;
  readonly operatorName: string | null;
  readonly runtimeLabel: string | null;
  readonly harnessLabel: string | null;
  readonly authorCompany: string | null;
}

interface MentionContext {
  readonly membersRef: readonly BrowserMember[];
  readonly viewerId: string | undefined;
  readonly memberMap: ReadonlyMap<string, BrowserMember>;
  readonly memberMetaById: ReadonlyMap<string, MemberDisplayMeta>;
  readonly stackAuthorById: ReadonlyMap<string, { readonly memberId: string; readonly name: string; readonly authorKnown: true }>;
  readonly authorTagById: ReadonlyMap<string, { memberId: string; name: string }>;
  readonly agentIds: ReadonlySet<string>;
  readonly humanIds: ReadonlySet<string>;
  readonly participants: readonly Participant[];
  readonly entries: readonly MentionNameEntry[];
}

const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;
function isWordChar(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  const code = ch.charCodeAt(0);
  if (code < 128) {
    return (
      (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      code === 95
    );
  }
  return WORD_CHAR_RE.test(ch);
}

function createMentionContext(
  members: readonly BrowserMember[],
  viewerId: string | undefined
): MentionContext {
  const memberMap = new Map<string, BrowserMember>();
  const authorTagById = new Map<string, { memberId: string; name: string }>();
  const agentIds = new Set<string>();
  const humanIds = new Set<string>();
  const participants: Participant[] = [];
  const entries: MentionNameEntry[] = [];
  for (const m of members) {
    memberMap.set(m.id, m);
    authorTagById.set(m.id, { memberId: m.id, name: m.name });
    const role = m.role ?? 'human';
    if (role === 'agent') agentIds.add(m.id);
    else humanIds.add(m.id);
    participants.push({
      id: m.id,
      name: m.name,
      role,
      state: 'remote',
      detail: '',
      ...(m.operatorId ? { operatorId: m.operatorId } : {}),
    });
    entries.push({
      lowerName: m.name.toLowerCase(),
      len: m.name.length,
      memberId: m.id,
      isBroadcast: false,
    });
  }
  entries.push({
    lowerName: 'agents',
    len: 6,
    memberId: undefined,
    isBroadcast: true,
  });
  entries.sort((a, b) => b.len - a.len);
  const memberMetaById = new Map<string, MemberDisplayMeta>();
  const stackAuthorById = new Map<string, { readonly memberId: string; readonly name: string; readonly authorKnown: true }>();
  for (const m of members) {
    const operator = m.operatorId ? memberMap.get(m.operatorId) : undefined;
    memberMetaById.set(m.id, {
      authorName: m.name,
      authorRole: m.role ?? 'human',
      authorAvatar: m.avatar ?? null,
      operatorId: m.operatorId ?? null,
      operatorName: operator?.name ?? null,
      runtimeLabel: runtimeLabelOf(m),
      harnessLabel: m.role === 'agent' && m.harness ? m.harness : null,
      authorCompany: companyOf(m, memberMap)?.name ?? null,
    });
    stackAuthorById.set(m.id, { memberId: m.id, name: m.name, authorKnown: true });
  }
  return {
    membersRef: members,
    viewerId,
    memberMap,
    memberMetaById,
    stackAuthorById,
    authorTagById,
    agentIds,
    humanIds,
    participants,
    entries,
  };
}

function buildMentionSegmentsWithContext(
  text: string,
  ctx: MentionContext
): readonly MentionSegment[] {
  if (!text) return [];
  if (!text.includes('@') || ctx.participants.length === 0) {
    return [{ kind: 'text', text }];
  }
  const lower = text.toLowerCase();
  const segments: MentionSegment[] = [];
  let cursor = 0;
  let i = lower.indexOf('@');
  while (i >= 0) {
    const before = i > 0 ? text[i - 1] : undefined;
    const validBefore = !isWordChar(before);
    let matched: MentionNameEntry | undefined;
    if (validBefore) {
      for (const entry of ctx.entries) {
        if (!lower.startsWith(entry.lowerName, i + 1)) continue;
        const afterIdx = i + 1 + entry.len;
        if (!isWordChar(text[afterIdx])) {
          matched = entry;
          break;
        }
      }
    }
    if (matched) {
      if (i > cursor) {
        segments.push({ kind: 'text', text: text.slice(cursor, i) });
      }
      const raw = text.slice(i, i + 1 + matched.len);
      segments.push({
        kind: 'mention',
        text: raw,
        memberId: matched.memberId,
        isSelf: !!ctx.viewerId && matched.memberId === ctx.viewerId,
        isBroadcast: matched.isBroadcast,
      });
      cursor = i + 1 + matched.len;
      i = lower.indexOf('@', cursor);
    } else {
      i = lower.indexOf('@', i + 1);
    }
  }
  if (cursor < text.length) {
    segments.push({ kind: 'text', text: text.slice(cursor) });
  }
  return segments;
}

function fastMentionedIds(
  text: string,
  ctx: MentionContext,
  includeBroadcast: boolean
): readonly string[] {
  if (!text.includes('@') || ctx.participants.length === 0) return [];
  const scan = proseText(text);
  if (!scan.includes('@')) return [];
  const lower = scan.toLowerCase();
  const found = new Set<string>();
  const taken = new Uint8Array(scan.length);
  for (const entry of ctx.entries) {
    if (entry.isBroadcast && !includeBroadcast) {
      // Reserve @agents span so a member named "agents..." isn't falsely matched.
      let from = lower.indexOf('@agents');
      while (from >= 0) {
        const end = from + 7;
        if (!isWordChar(scan[from - 1]) && !isWordChar(scan[end])) {
          taken.fill(1, from, end);
        }
        from = lower.indexOf('@agents', end);
      }
      continue;
    }
    let from = lower.indexOf(`@${entry.lowerName}`);
    while (from >= 0) {
      const end = from + 1 + entry.len;
      if (
        !taken[from] &&
        !isWordChar(scan[from - 1]) &&
        !isWordChar(scan[end])
      ) {
        taken.fill(1, from, end);
        if (entry.isBroadcast) {
          for (const p of ctx.participants) {
            if (p.role === 'agent') found.add(p.id);
          }
        } else if (entry.memberId) {
          found.add(entry.memberId);
        }
      }
      from = lower.indexOf(`@${entry.lowerName}`, end);
    }
  }
  if (found.size === 0) return [];
  const ordered: string[] = [];
  for (const p of ctx.participants) {
    if (found.has(p.id)) ordered.push(p.id);
  }
  return ordered;
}

function isCleanSnippetFast(text: string): boolean {
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    if (
      c === 10 ||
      c === 13 ||
      c === 35 ||
      c === 42 ||
      c === 45 ||
      c === 62 ||
      c === 95 ||
      c === 96 ||
      c === 8226 ||
      (c === 32 && text.charCodeAt(i + 1) === 32)
    ) {
      return false;
    }
  }
  return true;
}

function cleanSnippetText(text: string, maxLen = 120): string {
  if (!text) return '';
  if (isCleanSnippetFast(text)) {
    const first = text.charCodeAt(0);
    const last = text.charCodeAt(text.length - 1);
    const trimmed =
      first > 32 && first < 127 && last > 32 && last < 127 ? text : text.trim();
    if (trimmed.length <= maxLen) return trimmed;
    return `${trimmed.slice(0, maxLen - 1).trimEnd()}\u2026`;
  }
  const src = text.includes('```') ? text.replace(/```[\s\S]*?```/g, ' ') : text;
  const firstLine = src.includes('\n')
    ? (src.split(/\n+/).map(l => l.trim()).find(Boolean) ?? '')
    : src.trim();
  const cleaned = firstLine
    .replace(/^#{1,6}\s+/, '')
    .replace(/^[-*•>]\s+/, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}\u2026`;
}

const RESOLVED_BLOCKER_RE = /\b(?:was\s+blocked|were\s+blocked|fixed\s+now|now\s+fixed|resolved|unblocked|worked\s+around|corrigid[oa]|resolvid[oa]|desbloquead[oa])\b/i;
const BLOCKER_RE = /(?:^|[\s:;(\[-])(?:blocker\s*:|i(?:'m| am)\s+blocked\b|we(?:'re| are)\s+blocked\b|still\s+blocked\b|blocked\s+on\b|estou\s+bloquead[oa]\b|bloqueio\s*:|travad[oa]\s+(?:em|no|na)\b|needs?\s+(?:your|human)\s+(?:input|help)\b|waiting\s+(?:on|for)\s+(?:you|a\s+person|human)\b|precis[ao]\s+d[ae]\s+(?:sua\s+ajuda|você)\b)/i;
const APPROVAL_RE = /\b(?:needs?\s+(?:your\s+|human\s+)?(?:approval|permission|sign[- ]?off|decision)|awaiting\s+(?:your\s+)?(?:approval|sign[- ]?off)|waiting\s+(?:on|for)\s+(?:your\s+)?(?:approval|sign[- ]?off|go[- ]?ahead)|pending\s+(?:your\s+)?approval|please\s+approve|ok\s+to\s+(?:proceed|merge|ship)|aguardando\s+(?:sua\s+)?aprova[çc][aã]o|precis[ao]\s+d[ae]\s+(?:sua\s+)?aprova[çc][aã]o|confirmar\s+antes|bater\s+o\s+martelo|posso\s+(?:seguir|abrir|fazer|começar|implementar))\b/i;
const REVIEW_READY_RE = /\b(?:ready\s+for\s+(?:your\s+)?(?:re-?)?review|pronto\s+(?:para|pro)\s+(?:re-?)?revis[aã]o|aguardando\s+(?:sua\s+)?revis[aã]o|re-?review\s+no\s+pr)\b/i;
const HINT_WORDS_RE = /\b(?:a(?:wait|pprov|guard)|blo(?:ck|que)|confirmar|martelo|need|ok to|p(?:ending|osso|recis|ronto)|r(?:eady|evis|eview)|travad|wait)/i;

const PIN_PRIORITY: Record<PinnedActionKind, number> = {
  'mention-you': 0,
  question: 1,
  addressed: 2,
  approval: 3,
  blocker: 4,
  'review-ready': 5,
};

function cleanLineSnippet(line: string, maxLen = 148): string {
  const cleaned = line
    .replace(/^#{1,6}\s+/, '')
    .replace(/^[-*•>]\s+/, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}\u2026`;
}

function detectHumanActionFast(
  message: SavedMessage,
  authorName: string,
  viewerId: string | undefined,
  ctx: MentionContext
): { action: PinnedActionItem | undefined; hasQuestion: boolean; mentions: readonly string[] } {
  if (isRetracted(message)) return { action: undefined, hasQuestion: false, mentions: [] };
  const body = message.packet.body;
  const text = shownText(body);
  if (!text) return { action: undefined, hasQuestion: false, mentions: [] };

  const mentions = text.includes('@') ? fastMentionedIds(text, ctx, true) : [];
  const hasCode = text.includes('`');
  const hasQ = text.includes('?');
  const maybeHint = HINT_WORDS_RE.test(text);

  if (mentions.length === 0 && !hasQ && !maybeHint) {
    return { action: undefined, hasQuestion: false, mentions };
  }

  const prose = hasCode ? text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]+`/g, m => m.slice(1, -1)) : text;
  let lines: string[] | undefined;
  const getLines = (): string[] => {
    if (!lines) {
      lines = prose.split(/\n+/).map(l => l.trim()).filter(Boolean);
    }
    return lines;
  };
  const firstLine = () => cleanLineSnippet(getLines()[0] ?? prose);

  let q: string | undefined;
  if (hasQ && prose.includes('?')) {
    const arr = getLines();
    for (let i = arr.length - 1; i >= 0; i--) {
      const line = arr[i];
      if (/\?["'”’)\]]*$/.test(line) && !/^https?:\/\/\S+$/.test(line) && line.length >= 6) {
        q = cleanLineSnippet(line);
        break;
      }
    }
  }

  const mentionsViewer = !!viewerId && mentions.includes(viewerId);
  if (mentionsViewer) {
    return {
      action: { message, authorName, kind: 'mention-you', label: 'Mentions you', snippet: q ?? firstLine() },
      hasQuestion: q !== undefined,
      mentions,
    };
  }

  if (maybeHint && HINT_WORDS_RE.test(prose)) {
    const arr = getLines();
    for (const line of arr) {
      if (BLOCKER_RE.test(line) && !RESOLVED_BLOCKER_RE.test(line)) {
        return {
          action: { message, authorName, kind: 'blocker', label: 'Blocker note', snippet: cleanLineSnippet(line), isHint: true },
          hasQuestion: q !== undefined,
          mentions,
        };
      }
    }
    for (const line of arr) {
      if (APPROVAL_RE.test(line)) {
        return {
          action: { message, authorName, kind: 'approval', label: 'Approval note', snippet: cleanLineSnippet(line), isHint: true },
          hasQuestion: q !== undefined,
          mentions,
        };
      }
    }
    for (const line of arr) {
      if (REVIEW_READY_RE.test(line)) {
        return {
          action: { message, authorName, kind: 'review-ready', label: 'Review note', snippet: cleanLineSnippet(line), isHint: true },
          hasQuestion: q !== undefined,
          mentions,
        };
      }
    }
  }

  if (q !== undefined) {
    return {
      action: { message, authorName, kind: 'question', label: 'Question', snippet: q },
      hasQuestion: true,
      mentions,
    };
  }

  const mentionsAnyHuman = mentions.some(id => (ctx.memberMap.get(id)?.role ?? 'human') === 'human');
  if (mentionsAnyHuman) {
    return {
      action: { message, authorName, kind: 'addressed', label: 'For people', snippet: firstLine() },
      hasQuestion: false,
      mentions,
    };
  }

  return { action: undefined, hasQuestion: false, mentions };
}

function pushStackEntryFast(
  agentBuf: SavedMessage[],
  anchor: string,
  usedAnchors: Set<string>,
  ctx: MentionContext,
  viewerId: string | undefined,
  messageById: ReadonlyMap<string, SavedMessage>,
  out: StreamEntry[]
): void {
  let live = agentBuf;
  let distinctAuthors: { memberId: string; name: string }[];
  if (
    agentBuf.length === 2 &&
    !isRetracted(agentBuf[0]) &&
    !isRetracted(agentBuf[1])
  ) {
    const mid0 = agentBuf[0].packet.body.memberId;
    const mid1 = agentBuf[1].packet.body.memberId;
    if (!anchor || mid0 === mid1) {
      out.push({ kind: 'item', item: { message: agentBuf[0] }, at: agentBuf[0].packet.body.at });
      out.push({ kind: 'item', item: { message: agentBuf[1] }, at: agentBuf[1].packet.body.at });
      return;
    }
    distinctAuthors = [
      ctx.authorTagById.get(mid0) ?? { memberId: mid0, name: 'Former member' },
      ctx.authorTagById.get(mid1) ?? { memberId: mid1, name: 'Former member' },
    ];
  } else {
    for (let k = 0; k < agentBuf.length; k++) {
      if (isRetracted(agentBuf[k])) {
        live = agentBuf.filter(m => !isRetracted(m));
        break;
      }
    }
    distinctAuthors = [];
    for (let k = 0; k < live.length; k++) {
      const mid = live[k].packet.body.memberId;
      let seen = false;
      for (let a = 0; a < distinctAuthors.length; a++) {
        if (distinctAuthors[a].memberId === mid) {
          seen = true;
          break;
        }
      }
      if (!seen) {
        distinctAuthors.push(ctx.authorTagById.get(mid) ?? { memberId: mid, name: 'Former member' });
      }
    }

    if (!anchor || live.length < 2 || distinctAuthors.length < 2) {
      for (let k = 0; k < agentBuf.length; k++) {
        const m = agentBuf[k];
        out.push({ kind: 'item', item: { message: m }, at: m.packet.body.at });
      }
      return;
    }
  }

  let bestByAuthor: Map<string, { item: PinnedActionItem; order: number; hasQuestion: boolean }> | undefined;
  let totalCandidates = 0;
  let attachmentCount = 0;
  let hasUnreadForYou = false;
  for (let order = 0; order < live.length; order++) {
    const m = live[order];
    const mb = m.packet.body;
    attachmentCount += mb.attachments?.length ?? 0;
    const text = shownText(mb);
    const hasAt = text.includes('@');
    const hasQ = text.includes('?');
    let mentions: readonly string[] = EMPTY_STRINGS;
    if (hasAt || hasQ || (text.length > 0 && HINT_WORDS_RE.test(text))) {
      const authorName = ctx.memberMap.get(mb.memberId)?.name ?? 'Former member';
      const detected = detectHumanActionFast(m, authorName, viewerId, ctx);
      mentions = detected.mentions;
      if (detected.action) {
        totalCandidates++;
        bestByAuthor ??= new Map();
        const existing = bestByAuthor.get(mb.memberId);
        if (
          !existing ||
          PIN_PRIORITY[detected.action.kind] < PIN_PRIORITY[existing.item.kind] ||
          (PIN_PRIORITY[detected.action.kind] === PIN_PRIORITY[existing.item.kind] && order > existing.order)
        ) {
          bestByAuthor.set(mb.memberId, {
            item: detected.action,
            order,
            hasQuestion: detected.hasQuestion,
          });
        }
      }
    }
    if (viewerId && !hasUnreadForYou) {
      if (mentions.includes(viewerId)) {
        hasUnreadForYou = true;
      } else if (mb.replyTo && messageById.get(mb.replyTo)?.packet.body.memberId === viewerId) {
        hasUnreadForYou = true;
      }
    }
  }

  let pinnedActions: PinnedActionItem[];
  if (bestByAuthor && bestByAuthor.size > 0) {
    const rankedPins = [...bestByAuthor.values()].sort((a, b) => {
      const tier = (p: { item: PinnedActionItem; hasQuestion: boolean }) =>
        p.item.kind === 'mention-you' ? 0
          : p.hasQuestion ? 1
            : p.item.kind === 'addressed' ? 2
              : 3;
      return tier(a) - tier(b) || PIN_PRIORITY[a.item.kind] - PIN_PRIORITY[b.item.kind] || a.order - b.order;
    });
    pinnedActions = rankedPins.slice(0, MAX_STACK_PINS).map(p => p.item);
  } else {
    pinnedActions = EMPTY_PINNED_ACTIONS;
  }
  const hiddenPinnedCount = Math.max(0, totalCandidates - pinnedActions.length);

  const baseId = `stack:${anchor}`;
  let id: string;
  if (!usedAnchors.has(anchor)) {
    usedAnchors.add(anchor);
    id = baseId;
  } else {
    id = `${baseId}:${agentBuf[0].packet.body.id}`;
  }

  out.push({
    kind: 'stack',
    id,
    anchorId: anchor,
    at: agentBuf[0].packet.body.at,
    replyTo: anchor,
    messages: agentBuf,
    authors: distinctAuthors,
    pinnedActions,
    hiddenPinnedCount,
    attachmentCount,
    hasUnreadForYou,
  });
}

/** Agent messages the focused view never folds into a stack: an outcome reads as its own result card. */
function standsAlone(surface: string | undefined): boolean {
  return effectiveSurface(surface) === 'outcome';
}

function buildStreamEntriesMessagesOnly(
  messages: readonly SavedMessage[],
  ctx: MentionContext,
  viewerId: string | undefined,
  messageById: ReadonlyMap<string, SavedMessage>
): StreamEntry[] {
  const agentIds = ctx.agentIds;
  const result: StreamEntry[] = [];
  const usedAnchors = new Set<string>();
  let agentBuf: SavedMessage[] = [];
  let currentAnchor: string | undefined;
  let lastHumanMessageId: string | undefined;

  const flushAgents = () => {
    if (!agentBuf.length) return;
    if (agentBuf.length === 1) {
      const m = agentBuf[0];
      result.push({ kind: 'item', item: { message: m }, at: m.packet.body.at });
    } else {
      pushStackEntryFast(
        agentBuf,
        currentAnchor ?? '',
        usedAnchors,
        ctx,
        viewerId,
        messageById,
        result
      );
    }
    agentBuf = [];
    currentAnchor = undefined;
  };

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const body = msg.packet.body;
    if (agentIds.has(body.memberId)) {
      const anchor = body.replyTo ?? lastHumanMessageId;
      // An outcome is a result card of its own, never one reply folded into a stack.
      if (!anchor || standsAlone(body.surface)) {
        flushAgents();
        result.push({ kind: 'item', item: { message: msg }, at: body.at });
        continue;
      }
      if (agentBuf.length > 0) {
        const first = agentBuf[0];
        const prev = agentBuf[agentBuf.length - 1];
        if (
          anchor !== currentAnchor ||
          body.at < prev.packet.body.at ||
          body.at - first.packet.body.at > STACK_WINDOW_MS
        ) {
          flushAgents();
        }
      }
      currentAnchor = anchor;
      agentBuf.push(msg);
    } else {
      flushAgents();
      lastHumanMessageId = body.id;
      result.push({ kind: 'item', item: { message: msg }, at: body.at });
    }
  }
  flushAgents();
  return result;
}

function buildStreamEntriesFast(
  items: readonly TranscriptItem[],
  ctx: MentionContext,
  viewerId: string | undefined,
  messageById: ReadonlyMap<string, SavedMessage>,
  zoom: TimelineView['zoom']
): StreamEntry[] {
  if (zoom === 'full') {
    return items.map(item => ({ kind: 'item', item, at: transcriptItemAt(item) }));
  }

  const isAgentMember = (memberId: string) => ctx.memberMap.get(memberId)?.role === 'agent';

  const result: StreamEntry[] = [];
  const usedAnchors = new Set<string>();
  let agentBuf: SavedMessage[] = [];
  let currentAnchor: string | undefined;
  let lastHumanMessageId: string | undefined;
  let eventBuf: TaskEvent[] = [];

  const flushEvents = () => {
    if (!eventBuf.length) return;
    if (eventBuf.length === 1) {
      result.push({ kind: 'item', item: { event: eventBuf[0] }, at: eventBuf[0].at });
    } else {
      result.push({ kind: 'events-fold', id: `events:${taskEventKey(eventBuf[0])}`, at: eventBuf[0].at, events: eventBuf });
    }
    eventBuf = [];
  };

  const flushAgents = () => {
    if (!agentBuf.length) return;
    pushStackEntryFast(
      agentBuf,
      currentAnchor ?? '',
      usedAnchors,
      ctx,
      viewerId,
      messageById,
      result
    );
    agentBuf = [];
    currentAnchor = undefined;
  };

  for (const item of items) {
    if (item.message) {
      flushEvents();
      const msg = item.message;
      if (isAgentMember(msg.packet.body.memberId)) {
        const anchor = msg.packet.body.replyTo ?? lastHumanMessageId;
        // An outcome is a result card of its own, never one reply folded into a stack.
        if (!anchor || standsAlone(msg.packet.body.surface)) {
          flushAgents();
          result.push({ kind: 'item', item, at: msg.packet.body.at });
          continue;
        }
        if (agentBuf.length > 0) {
          const first = agentBuf[0];
          const prev = agentBuf[agentBuf.length - 1];
          const outOfOrder = msg.packet.body.at < prev.packet.body.at;
          const pastWindow = msg.packet.body.at - first.packet.body.at > STACK_WINDOW_MS;
          if (anchor !== currentAnchor || outOfOrder || pastWindow) {
            flushAgents();
          }
        }
        currentAnchor = anchor;
        agentBuf.push(msg);
      } else {
        flushAgents();
        lastHumanMessageId = msg.packet.body.id;
        result.push({ kind: 'item', item, at: msg.packet.body.at });
      }
      continue;
    }
    if (item.event) {
      flushAgents();
      const keepVisible =
        !isAgentMember(item.event.memberId) ||
        item.event.status === 'done' ||
        // Handing work in for review asks someone to look, so it stays in the conversation like finishing does.
        item.event.status === 'review' ||
        item.event.removed === true ||
        (!!viewerId && item.event.assigneeId === viewerId);
      if (keepVisible) {
        flushEvents();
        result.push({ kind: 'item', item, at: item.event.at });
      } else {
        eventBuf.push(item.event);
      }
      continue;
    }
    flushAgents();
    flushEvents();
    lastHumanMessageId = undefined;
    result.push({ kind: 'item', item, at: transcriptItemAt(item) });
  }
  flushAgents();
  flushEvents();
  return result;
}

function stackPreviewOf(m: SavedMessage): StackPreviewView {
  const retracted = isRetracted(m);
  const text = retracted ? '' : shownText(m.packet.body);
  const attachments = m.packet.body.attachments;
  const attachmentNames =
    retracted || !attachments?.length ? EMPTY_STRINGS : attachments.map(a => a.name);
  return {
    retracted,
    attachmentNames,
    snippet: retracted ? '' : cleanSnippetText(text, 120),
  };
}

function estimateMessageHeight(
  text: string,
  attachmentCount: number,
  continuation: boolean,
  hasReply: boolean
): number {
  const base = continuation ? 34 : 56;
  const lines = text ? Math.max(1, Math.ceil(text.length / 64)) : 0;
  return base + lines * 20 + attachmentCount * 48 + (hasReply ? 24 : 0);
}

function buildTaskEventSummary(
  ev: TaskEvent,
  previousTaskStatus: Map<string, TaskStatus>,
  memberMap: ReadonlyMap<string, BrowserMember>,
  taskIdSet: ReadonlySet<string>
): TaskEventSummary {
  const prevStatus = previousTaskStatus.get(ev.taskId) ?? null;
  const nextStatus = ev.status ?? prevStatus ?? 'todo';
  if (ev.status) previousTaskStatus.set(ev.taskId, ev.status);
  const actor = memberMap.get(ev.memberId);
  const assignee = ev.assigneeId ? memberMap.get(ev.assigneeId) : undefined;
  return {
    eventId: ev.id,
    ...(ev.deviceId ? { deviceId: ev.deviceId } : {}),
    taskId: ev.taskId,
    title: ev.title,
    status: nextStatus,
    changedStatus: ev.status ?? null,
    previousStatus: prevStatus,
    created: !!ev.created,
    updated: !!ev.updated,
    renamedFrom: ev.renamedFrom ?? null,
    notesEdited: !!ev.notes,
    removed: !!ev.removed,
    assigneeChanged: ev.assigneeId !== undefined,
    memberId: ev.memberId,
    actorName: actor?.name ?? null,
    actorKnown: actor !== undefined,
    assigneeId: ev.assigneeId ?? null,
    assigneeName: assignee?.name ?? null,
    assigneeKnown: assignee !== undefined,
    issueChanged: ev.issue !== undefined,
    issue: ev.issue ?? null,
    taskExists: taskIdSet.has(ev.taskId),
    at: ev.at,
  };
}

export function collectSharedFilesView(
  messages: readonly SavedMessage[],
  members: readonly BrowserMember[] | undefined,
  existingMemberMap?: ReadonlyMap<string, BrowserMember>
): readonly SharedFileEntryView[] {
  const memberMap = existingMemberMap ?? new Map((members ?? []).map(m => [m.id, m]));
  const seen = new Set<string>();
  const out: SharedFileEntryView[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    const body = m.packet.body;
    const attachments = body.attachments;
    if (!attachments?.length || isRetracted(m)) continue;
    const author = memberMap.get(body.memberId);
    for (const ref of attachments) {
      if (seen.has(ref.sha256)) continue;
      seen.add(ref.sha256);
      out.push({
        ref,
        messageId: body.id,
        authorId: body.memberId,
        authorName: author?.name ?? null,
        authorKnown: author !== undefined,
        at: body.at,
      });
    }
  }
  return out;
}

/**
 * The messages with images, oldest first. Retracted messages are left out, and so is a copy that lost its id to the
 * room's own message: only a message that can be gone to and answered is stepped to.
 */
export function collectImageMessagesView(
  messages: readonly SavedMessage[],
  memberMap: ReadonlyMap<string, BrowserMember>,
  canonicalById?: ReadonlyMap<string, SavedMessage>
): readonly ImageMessageView[] {
  const out: ImageMessageView[] = [];
  for (const m of messages) {
    const body = m.packet.body;
    if (!body.attachments?.length || isRetracted(m)) continue;
    if (canonicalById && canonicalById.get(body.id) !== m) continue;
    const images = body.attachments.filter(ref => IMAGE_TYPES.includes(ref.type));
    if (images.length === 0) continue;
    out.push({
      messageId: body.id,
      authorId: body.memberId,
      authorName: memberMap.get(body.memberId)?.name ?? null,
      at: body.at,
      images,
    });
  }
  return out;
}

export function computeMessagesForYou(
  messages: readonly SavedMessage[],
  reactions: readonly ReactionChip[],
  members: readonly BrowserMember[],
  viewerId: string,
  mentionCtx?: MentionContext,
  canonicalById?: ReadonlyMap<string, SavedMessage>,
  hasCollisions?: boolean
): readonly ForYou[] {
  const ctx = mentionCtx ?? createMentionContext(members, viewerId);
  const viewerIsHuman = ctx.memberMap.get(viewerId)?.role === 'human';
  let lastOwn = -1;
  const repliedTo = new Set<string>();
  const lastHumanIndexByThread = new Map<string, number>();
  const humanRepliedTo = new Set<string>();
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const b = m.packet.body;
    if (b.memberId === viewerId) {
      lastOwn = i;
      if (b.replyTo) repliedTo.add(b.replyTo);
    }
    if ((b.threadId || b.replyTo) && !isRetracted(m) && ctx.memberMap.get(b.memberId)?.role === 'human') {
      if (b.threadId) lastHumanIndexByThread.set(b.threadId, i);
      if (b.replyTo) humanRepliedTo.add(b.replyTo);
    }
  }
  let authorOf: Map<string, string> | undefined;
  if (!canonicalById || hasCollisions) {
    authorOf = new Map<string, string>();
    for (let i = 0; i < messages.length; i++) {
      const body = messages[i].packet.body;
      authorOf.set(body.id, body.memberId);
    }
  }
  const reacted = reactions.length > 0 ? new Set<string>() : undefined;
  if (reacted) {
    for (const r of reactions) {
      if (r.memberIds.includes(viewerId)) reacted.add(r.messageId);
    }
  }
  const forYou: ForYou[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const body = m.packet.body;
    if (body.memberId === viewerId || isRetracted(m) || reacted?.has(body.id)) {
      continue;
    }
    if (viewerIsHuman && body.surface === 'needs-human' && body.threadId) {
      const resolvedByHuman =
        (lastHumanIndexByThread.get(body.threadId) ?? -1) > i || humanRepliedTo.has(body.id);
      if (!resolvedByHuman) {
        forYou.push({
          id: body.id,
          memberId: body.memberId,
          how: 'needs-human',
          at: body.at,
          threadId: body.threadId,
        });
        continue;
      }
    }
    if (i <= lastOwn || repliedTo.has(body.id)) {
      continue;
    }
    if (fastMentionedIds(body.text, ctx, false).includes(viewerId)) {
      forYou.push({
        id: body.id,
        memberId: body.memberId,
        how: 'mention',
        at: body.at,
        ...(body.threadId ? { threadId: body.threadId } : {}),
      });
    } else if (body.replyTo) {
      const targetAuthor = authorOf
        ? authorOf.get(body.replyTo)
        : canonicalById?.get(body.replyTo)?.packet.body.memberId;
      if (targetAuthor === viewerId) {
        forYou.push({
          id: body.id,
          memberId: body.memberId,
          how: 'reply',
          at: body.at,
          ...(body.threadId ? { threadId: body.threadId } : {}),
        });
      }
    }
  }
  return forYou;
}

export interface ProjectionInput {
  readonly messages: readonly SavedMessage[];
  readonly tasks?: readonly Task[];
  readonly taskOps: readonly TaskBody[];
  readonly decisionOps: readonly (DecisionBody | VoteBody)[];
  readonly status: StatusParts | undefined;
  readonly reactions: readonly ReactionChip[];
  readonly retractions: readonly RetractBody[];
  readonly topicCuration?: TopicCurationState;
  readonly readPosition: ReadPosition | undefined;
  readonly view: TimelineView;
  readonly hasOlder: boolean;
  readonly loadingOlder: boolean;
  readonly isLocal: boolean;
  readonly now?: number;
  /** Frozen timestamp captured when the room opened, used as the reference clock for "Since you were away". */
  readonly awayReferenceNow?: number;
  readonly windowRange?: { readonly start: number; readonly end: number };
}

export interface ProjectedTimeline {
  readonly rows: readonly TimelineRowView[];
  readonly totalRows: number;
  readonly firstUnreadKey: string | null;
  readonly unreadCount: number;
  readonly decisions: readonly Decision[];
}

type TimelineSlot =
  | { readonly kind: 'history-anchor'; readonly key: string; readonly loading: boolean }
  | { readonly kind: 'history-note'; readonly key: string; readonly noteKind: 'gap' | 'unshared' | 'getting' | 'waiting' }
  | { readonly kind: 'day'; readonly key: string; readonly at: number }
  | {
      readonly kind: 'unread-divider';
      readonly key: string;
      readonly firstUnreadKey: string;
      readonly unreadCount: number;
    }
  | {
      readonly kind: 'stack';
      readonly key: string;
      readonly entry: ResponseStack;
      readonly expanded: boolean;
      readonly autoExpanded: boolean;
      readonly messageKeys: readonly string[];
      readonly hasUnreadReplies: boolean;
      readonly unreadReplyCount: number;
    }
  | {
      readonly kind: 'fold';
      readonly key: string;
      readonly events: readonly TaskEventSummary[];
      readonly at: number;
      readonly expanded: boolean;
    }
  | {
      readonly kind: 'message';
      readonly key: string;
      readonly msg: SavedMessage;
      readonly prevMsg: SavedMessage | undefined;
      readonly nextMsg: SavedMessage | undefined;
      readonly inStackId: string | null;
      readonly countsAsUnread: boolean;
    }
  | {
      readonly kind: 'msg-history-note';
      readonly key: string;
      readonly noteKind: 'equivocation' | 'collision';
      readonly deviceId: string;
      readonly messageId: string;
      readonly messageKey: string;
    }
  | {
      readonly kind: 'claim-note';
      readonly key: string;
      readonly messageId: string;
      readonly agentMemberId: string;
      readonly agentName: string;
      readonly agentKnown: boolean;
      readonly until: number;
    }
  | {
      readonly kind: 'thread-pause-note';
      readonly key: string;
      readonly messageId: string;
      readonly chainRoot: string;
    }
  | {
      readonly kind: 'task-line';
      readonly key: string;
      readonly summary: TaskEventSummary;
    }
  | {
      readonly kind: 'rename-line';
      readonly key: string;
      readonly rename: RoomNotice;
    }
  | {
      readonly kind: 'decision';
      readonly key: string;
      readonly decision: Decision;
    };

export interface TimelineProjectionSnapshot {
  readonly slots: readonly TimelineSlot[];
  readonly totalRows: number;
  readonly indexByKey: ReadonlyMap<string, number>;
  readonly stackByMsgKey: ReadonlyMap<string, string>;
  readonly foldByEventKey: ReadonlyMap<string, string>;
  readonly hiddenMessageIds: ReadonlySet<string>;
  readonly hiddenThreadMessageIds: ReadonlySet<string>;
  readonly firstUnreadKey: string | null;
  readonly unreadCount: number;
  readonly decisions: readonly Decision[];
  readonly streamEntries: readonly StreamEntry[];
  readonly threads: ThreadsSnapshot;
  readonly topics: TopicsSnapshot;
  readonly away: SinceYouWereAwaySummary;
  roomMap(): readonly RoomMapEntry[];
  search(query: string): readonly FindMatch[];
  materialize(start: number, end: number): readonly TimelineRowView[];
  countUnreadAfterSlot(slotIndex: number, viewerId: string | undefined): number;
}

function analyzeHistoryFastNoRetractions(
  messages: readonly SavedMessage[],
  collidingMessageIds: Set<string>
): HistoryAnalysis {
  type DeviceSeqTracker = {
    maxContiguous: number;
    seqMap: Map<number, string | Set<string>> | undefined;
    heldIds: string[] | undefined;
  };
  const trackers = new Map<string, DeviceSeqTracker>();

  for (let i = 0; i < messages.length; i++) {
    const b = messages[i].packet.body;
    const seq = b.seq;
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) continue;
    const tracker = trackers.get(b.deviceId);
    if (!tracker) {
      if (seq === 1) {
        trackers.set(b.deviceId, { maxContiguous: 1, seqMap: undefined, heldIds: [b.id] });
      } else {
        const seqMap = new Map<number, string | Set<string>>();
        seqMap.set(seq, b.id);
        trackers.set(b.deviceId, { maxContiguous: 0, seqMap, heldIds: undefined });
      }
      continue;
    }
    if (!tracker.seqMap) {
      if (seq === tracker.maxContiguous + 1) {
        tracker.maxContiguous = seq;
        tracker.heldIds?.push(b.id);
        continue;
      }
      // Materialize seqMap lazily only on gap / out-of-order / duplicate seq
      const seqMap = new Map<number, string | Set<string>>();
      const ids = tracker.heldIds ?? [];
      for (let s = 0; s < ids.length; s++) {
        seqMap.set(s + 1, ids[s]);
      }
      tracker.seqMap = seqMap;
      tracker.heldIds = undefined;
    }
    const existing = tracker.seqMap.get(seq);
    if (existing === undefined) {
      tracker.seqMap.set(seq, b.id);
    } else if (typeof existing === 'string') {
      if (existing !== b.id) {
        tracker.seqMap.set(seq, new Set([existing, b.id]));
      }
    } else {
      existing.add(b.id);
    }
  }

  const vector: Record<string, number> = {};
  const haveSeqs: Record<string, SeqRange[]> = {};
  const equivocatingDevices = new Set<string>();
  const equivocatingMessageKeys = new Set<string>();
  const equivocatingMessageIds = new Set<string>();
  const firstConflictSeq = new Map<string, number>();
  const gapsByDevice = new Map<string, SeqRange[]>();
  const interiorGapsByDevice = new Map<string, SeqRange[]>();
  const unexplainedGapsByDevice = new Map<string, SeqRange[]>();

  for (const [dev, tracker] of trackers) {
    if (!tracker.seqMap) {
      if (tracker.maxContiguous > 0) vector[dev] = tracker.maxContiguous;
      continue;
    }
    const seqMap = tracker.seqMap;
    const sorted = [...seqMap.keys()].sort((a, b) => a - b);
    let firstConflict: number | undefined;
    for (const seq of sorted) {
      const val = seqMap.get(seq);
      if (val instanceof Set) {
        equivocatingDevices.add(dev);
        for (const id of val) {
          equivocatingMessageIds.add(id);
          equivocatingMessageKeys.add(messageKey(dev, id));
        }
        if (firstConflict === undefined) firstConflict = seq;
      }
    }
    if (firstConflict !== undefined) firstConflictSeq.set(dev, firstConflict);

    let contiguous = 0;
    for (const seq of sorted) {
      if (seq !== contiguous + 1) break;
      if (firstConflict !== undefined && seq >= firstConflict) break;
      contiguous = seq;
    }
    if (contiguous > 0) vector[dev] = contiguous;

    const gaps: SeqRange[] = [];
    const interiorGaps: SeqRange[] = [];
    const sparse: SeqRange[] = [];
    let expected = 1;
    for (let idx = 0; idx < sorted.length; idx++) {
      const seq = sorted[idx];
      if (seq > expected) {
        gaps.push([expected, seq - 1]);
        if (idx > 0) interiorGaps.push([expected, seq - 1]);
      }
      expected = seq + 1;
      const val = seqMap.get(seq);
      if (seq > contiguous && typeof val === 'string') {
        const last = sparse.at(-1);
        if (last && last[1] + 1 === seq) last[1] = seq;
        else sparse.push([seq, seq]);
      }
    }
    if (sparse.length) haveSeqs[dev] = sparse.slice(-MAX_SPARSE_RANGES_PER_DEVICE);
    if (gaps.length) gapsByDevice.set(dev, gaps);
    if (interiorGaps.length) {
      interiorGapsByDevice.set(dev, interiorGaps);
      unexplainedGapsByDevice.set(dev, interiorGaps);
    }
  }

  return {
    vector,
    haveSeqs,
    equivocatingDevices,
    equivocatingMessageKeys,
    equivocatingMessageIds,
    collidingMessageIds,
    firstConflictSeq,
    gapsByDevice,
    interiorGapsByDevice,
    unexplainedGapsByDevice,
    hasGaps: gapsByDevice.size > 0,
    hasVisibleGaps: unexplainedGapsByDevice.size > 0,
  };
}

function isAppendOnly(prev: readonly SavedMessage[], next: readonly SavedMessage[]): boolean {
  if (prev.length === 0 || next.length !== prev.length + 1) return false;
  if (next[0] !== prev[0]) return false;
  if (next[prev.length - 1] !== prev[prev.length - 1]) return false;
  if (prev.length > 2 && next[prev.length >> 1] !== prev[prev.length >> 1]) return false;
  return true;
}

function isInteractionMatch(
  msgKey: string,
  msgId: string,
  interacting: ReadonlySet<string>
): boolean {
  return interacting.size > 0 && (interacting.has(msgKey) || interacting.has(msgId));
}

const REGEXP_SPECIAL_RE = /[.*+?^${}()|[\]\\]/g;
function escapeRegExp(s: string): string {
  return s.replace(REGEXP_SPECIAL_RE, '\\$&');
}

function beatsCanonical(cand: SavedMessage, prev: SavedMessage): boolean {
  const cRec = cand.receivedAt ?? 0;
  const pRec = prev.receivedAt ?? 0;
  if (cRec !== pRec) return cRec < pRec;
  const cRep = cand.replicated ? 1 : 0;
  const pRep = prev.replicated ? 1 : 0;
  if (cRep !== pRep) return cRep < pRep;
  const cRet = isRetracted(cand) ? 1 : 0;
  const pRet = isRetracted(prev) ? 1 : 0;
  return cRet < pRet;
}

/**
 * Stateful incremental projector for a single room.
 * Ensures history-scanning derivations (`canonicalMessageKeys`, `analyzeHistory`, `buildStreamEntries`,
 * `loopGuard`, `messagesForYou`, `collectSharedFiles`) only run when their specific inputs change and
 * materialize only the bounded ~600-row window on demand.
 */
export class TimelineProjector {
  private readonly dayClock = new LocalDayClock();

  // Canonical key cache (single Map id -> canonical SavedMessage, zero intermediate allocations)
  private prevMessagesForCanonical: readonly SavedMessage[] = [];
  private canonicalById = new Map<string, SavedMessage>();
  private canonicalCollidingIds = new Set<string>();

  // History analysis cache
  private prevMessagesForHistory: readonly SavedMessage[] = [];
  private prevRetractionsForHistory: readonly RetractBody[] = [];
  private historyMeta: HistoryAnalysis = analyzeHistory([], []);

  // Mention context cache
  private prevMembersForMention: readonly BrowserMember[] = [];
  private prevViewerForMention: string | undefined = undefined;
  private mentionCtx: MentionContext = createMentionContext([], undefined);

  // Decisions & task events cache
  private prevDecisionOps: readonly (DecisionBody | VoteBody)[] = [];
  private prevMembersForDecisions: readonly BrowserMember[] = [];
  private prevOwnerForDecisions: string | undefined = undefined;
  private prevFormerForDecisions: StatusParts['formerDevices'] = [];
  private prevRulesForDecisions: RoomSettings['decisionRules'];
  private cachedDecisions: Decision[] = [];

  private prevTaskOps: readonly TaskBody[] = [];
  private cachedTaskEvents: TaskEvent[] = [];

  // Loop guard cache
  private prevMessagesForGuard: readonly SavedMessage[] = [];
  private prevMembersForGuard: readonly BrowserMember[] = [];
  private prevSettingsForGuard: RoomSettings = DEFAULT_ROOM_SETTINGS;
  private cachedLoopResolved = new Map<string, string>();
  private cachedLoopHops = new Map<string, number>();
  private cachedLoopLastByRoot = new Map<string, string>();
  private pausedThreadLastMsgs = new Set<string>();
  private threadRootsByMsgId = new Map<string, string>();

  // Stream entries cache
  private prevMessagesForStream: readonly SavedMessage[] = [];
  private prevTaskEventsForStream: readonly TaskEvent[] = [];
  private prevDecisionsForStream: readonly Decision[] = [];
  private prevRenamesForStream: readonly RoomNotice[] = [];
  /** Members' and the room's renames, as one list that keeps its identity while neither changes (the stream cache asks). */
  private renamesIn: readonly [
    readonly RenameNotice[] | undefined,
    readonly RoomRenameNotice[] | undefined,
    readonly AgentHandoff[] | undefined,
    readonly (HistoryNotice | HostNotice)[],
  ] = [undefined, undefined, undefined, []];
  private renamesOut: readonly RoomNotice[] = [];
  private prevZoomForStream: TimelineView['zoom'] | undefined = undefined;
  private prevMembersForStream: readonly BrowserMember[] = [];
  private prevViewerForStream: string | undefined = undefined;
  private cachedStreamEntries: StreamEntry[] = [];

  // Shared files cache
  private prevMessagesForFiles: readonly SavedMessage[] = [];
  private prevMembersForFiles: readonly BrowserMember[] = [];
  private cachedSharedFiles: readonly SharedFileEntryView[] = [];
  private cachedImageMessages: readonly ImageMessageView[] = [];

  // Messages for you cache
  private prevMessagesForYou: readonly SavedMessage[] = [];
  private prevReactionsForYou: readonly ReactionChip[] = [];
  private prevMembersForYou: readonly BrowserMember[] = [];
  private prevViewerForYou: string | undefined = undefined;
  private cachedForYou: readonly ForYou[] = [];

  private prevStreamForSlots: readonly StreamEntry[] = [];
  private prevViewForSlots: TimelineView | undefined = undefined;
  private prevReadPosForSlots: ReadPosition | undefined = undefined;
  private prevHasOlderForSlots = false;
  private prevLoadingOlderForSlots = false;
  private prevStatusForSlots: StatusParts | undefined = undefined;
  private prevTasksForSlots: readonly Task[] | undefined = undefined;
  private prevTopicCurationForSlots: TopicCurationState | undefined = undefined;
  private cachedSlots: TimelineSlot[] = [];
  private cachedIndexByKey: Map<string, number> | undefined = undefined;
  private cachedFirstUnreadKey: string | null = null;
  private cachedUnreadCount = 0;
  private cachedHiddenMessageIds = new Set<string>();
  private prevHadThreadMessages = false;

  // Materialized row memo cache (key -> { version refs..., row })
  private materializedCache = new Map<string, {
    slotKind: TimelineRowView['kind'];
    msg?: SavedMessage;
    stackEntry?: ResponseStack;
    stackLen?: number;
    prevDeviceId?: string;
    prevId?: string;
    nextDeviceId?: string;
    nextId?: string;
    replyMsg?: SavedMessage;
    historyForNewcomers?: boolean;
    reactionsSig?: readonly ReactionChip[];
    membersRef?: readonly BrowserMember[];
    viewerId?: string;
    issueRepo?: string;
    isLocal?: boolean;
    eq?: boolean;
    col?: boolean;
    isCan?: boolean;
    expanded?: boolean;
    autoExpanded?: boolean;
    loading?: boolean;
    firstUnreadKey?: string;
    unreadCount?: number;
    decision?: Decision;
    turnedIntoTaskId?: string | null;
    threadSummary?: ThreadSummaryView;
    threadContext?: ThreadContextView;
    topicCuration?: TopicCurationState;
    tasksRef?: readonly Task[];
    until?: number;
    agentName?: string;
    agentKnown?: boolean;
    chainRoot?: string;
    row: TimelineRowView;
  }>();

  getStreamEntries(): readonly StreamEntry[] {
    return this.cachedStreamEntries;
  }

  getSharedFiles(
    messages: readonly SavedMessage[],
    members: readonly BrowserMember[]
  ): readonly SharedFileEntryView[] {
    if (
      messages === this.prevMessagesForFiles &&
      members === this.prevMembersForFiles
    ) {
      return this.cachedSharedFiles;
    }
    if (
      members === this.prevMembersForFiles &&
      isAppendOnly(this.prevMessagesForFiles, messages)
    ) {
      const appended = messages[messages.length - 1];
      if (!appended.packet.body.attachments?.length || isRetracted(appended)) {
        this.prevMessagesForFiles = messages;
        return this.cachedSharedFiles;
      }
    }
    const ctx = this.ensureMentionContext(members, this.prevViewerForMention);
    this.prevMessagesForFiles = messages;
    this.prevMembersForFiles = members;
    this.cachedSharedFiles = collectSharedFilesView(messages, members, ctx.memberMap);
    this.ensureCanonicalKeys(messages);
    this.cachedImageMessages = collectImageMessagesView(messages, ctx.memberMap, this.canonicalById);
    return this.cachedSharedFiles;
  }

  /** The room's messages with images, oldest first: kept in step with the shared files, and read from the same pass. */
  getImageMessages(
    messages: readonly SavedMessage[],
    members: readonly BrowserMember[]
  ): readonly ImageMessageView[] {
    this.getSharedFiles(messages, members);
    return this.cachedImageMessages;
  }

  getMessagesForYou(
    messages: readonly SavedMessage[],
    reactions: readonly ReactionChip[],
    members: readonly BrowserMember[],
    viewerId: string
  ): readonly ForYou[] {
    if (
      messages === this.prevMessagesForYou &&
      reactions === this.prevReactionsForYou &&
      members === this.prevMembersForYou &&
      viewerId === this.prevViewerForYou
    ) {
      return this.cachedForYou;
    }
    const ctx = this.ensureMentionContext(members, viewerId);
    this.ensureCanonicalKeys(messages);
    if (
      reactions === this.prevReactionsForYou &&
      members === this.prevMembersForYou &&
      viewerId === this.prevViewerForYou &&
      isAppendOnly(this.prevMessagesForYou, messages) &&
      this.historyMeta.collidingMessageIds.size === 0 &&
      !messages[messages.length - 1].packet.body.threadId &&
      !this.cachedForYou.some(f => f.how === 'needs-human')
    ) {
      const added = messages[messages.length - 1];
      const body = added.packet.body;
      this.prevMessagesForYou = messages;
      if (body.memberId === viewerId) {
        this.cachedForYou = [];
        return this.cachedForYou;
      }
      if (!isRetracted(added)) {
        let hasReacted = false;
        if (reactions.length > 0) {
          for (const r of reactions) {
            if (r.messageId === body.id && r.memberIds.includes(viewerId)) {
              hasReacted = true;
              break;
            }
          }
        }
        if (!hasReacted) {
          let hit: ForYou | undefined;
          if (fastMentionedIds(body.text, ctx, false).includes(viewerId)) {
            hit = { id: body.id, memberId: body.memberId, how: 'mention', at: body.at };
          } else if (
            body.replyTo &&
            this.canonicalById.get(body.replyTo)?.packet.body.memberId === viewerId
          ) {
            hit = { id: body.id, memberId: body.memberId, how: 'reply', at: body.at };
          }
          if (hit) {
            this.cachedForYou = [...this.cachedForYou, hit];
          }
        }
      }
      return this.cachedForYou;
    }
    this.prevMessagesForYou = messages;
    this.prevReactionsForYou = reactions;
    this.prevMembersForYou = members;
    this.prevViewerForYou = viewerId;
    this.cachedForYou = computeMessagesForYou(
      messages,
      reactions,
      members,
      viewerId,
      ctx,
      this.canonicalById,
      this.historyMeta.collidingMessageIds.size > 0
    );
    return this.cachedForYou;
  }

  private ensureMentionContext(
    members: readonly BrowserMember[],
    viewerId: string | undefined
  ): MentionContext {
    if (members !== this.prevMembersForMention || viewerId !== this.prevViewerForMention) {
      this.prevMembersForMention = members;
      this.prevViewerForMention = viewerId;
      this.mentionCtx = createMentionContext(members, viewerId);
    }
    return this.mentionCtx;
  }

  private ensureCanonicalKeys(messages: readonly SavedMessage[]): void {
    if (messages === this.prevMessagesForCanonical) return;
    if (isAppendOnly(this.prevMessagesForCanonical, messages)) {
      const m = messages[messages.length - 1];
      const id = m.packet.body.id;
      const prev = this.canonicalById.get(id);
      if (prev && prev.packet.body.deviceId !== m.packet.body.deviceId) {
        this.canonicalCollidingIds.add(id);
      }
      if (!prev || beatsCanonical(m, prev)) {
        this.canonicalById.set(id, m);
      }
      this.prevMessagesForCanonical = messages;
      return;
    }

    const byId = new Map<string, SavedMessage>();
    const colliding = new Set<string>();
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      const id = m.packet.body.id;
      const prev = byId.get(id);
      if (prev && prev.packet.body.deviceId !== m.packet.body.deviceId) {
        colliding.add(id);
      }
      if (!prev || beatsCanonical(m, prev)) {
        byId.set(id, m);
      }
    }
    this.canonicalById = byId;
    this.canonicalCollidingIds = colliding;
    this.prevMessagesForCanonical = messages;
  }

  private ensureHistoryAnalysis(
    messages: readonly SavedMessage[],
    retractions: readonly RetractBody[] = []
  ): HistoryAnalysis {
    if (
      messages === this.prevMessagesForHistory &&
      retractions === this.prevRetractionsForHistory
    ) {
      return this.historyMeta;
    }
    // Fast append-only path when new message is normal sequential append and has no unresolved retractions impact
    if (
      retractions === this.prevRetractionsForHistory &&
      retractions.length === 0 &&
      isAppendOnly(this.prevMessagesForHistory, messages)
    ) {
      const added = messages[messages.length - 1];
      const b = added.packet.body;
      const prevMeta = this.historyMeta;
      const seq = b.seq;
      const nextContiguous = (prevMeta.vector[b.deviceId] ?? 0) + 1;
      const noCollision = !this.canonicalCollidingIds.has(b.id);
      const hasSparse = Object.prototype.hasOwnProperty.call(prevMeta.haveSeqs, b.deviceId);
      if (
        typeof seq === 'number' &&
        Number.isSafeInteger(seq) &&
        seq === nextContiguous &&
        !added.conflict &&
        !prevMeta.equivocatingDevices.has(b.deviceId) &&
        !hasSparse &&
        noCollision
      ) {
        prevMeta.vector[b.deviceId] = seq;
        this.prevMessagesForHistory = messages;
        return prevMeta;
      }
    }
    this.prevMessagesForHistory = messages;
    this.prevRetractionsForHistory = retractions;
    if (retractions.length === 0 && !messages.some(m => m.conflict)) {
      this.historyMeta = analyzeHistoryFastNoRetractions(messages, new Set(this.canonicalCollidingIds));
      return this.historyMeta;
    }
    this.historyMeta = analyzeHistory(messages, [...retractions]);
    return this.historyMeta;
  }

  private ensureDecisions(
    decisionOps: readonly (DecisionBody | VoteBody)[] = [],
    members: readonly BrowserMember[],
    ownerId: string | undefined,
    formerDevices: StatusParts['formerDevices'] = [],
    rules?: RoomSettings['decisionRules']
  ): readonly Decision[] {
    if (
      (decisionOps === this.prevDecisionOps ||
        (decisionOps.length === 0 && this.prevDecisionOps.length === 0)) &&
      members === this.prevMembersForDecisions &&
      ownerId === this.prevOwnerForDecisions &&
      formerDevices === this.prevFormerForDecisions &&
      rules === this.prevRulesForDecisions
    ) {
      return this.cachedDecisions;
    }
    this.prevDecisionOps = decisionOps;
    this.prevMembersForDecisions = members;
    this.prevOwnerForDecisions = ownerId;
    this.prevFormerForDecisions = formerDevices;
    this.prevRulesForDecisions = rules;
    this.cachedDecisions =
      decisionOps.length === 0
        ? []
        : foldDecisions([...decisionOps], {
            ownerId,
            members: [...members],
            former: formerDevices.map(f => ({ id: f.memberId, role: f.role })),
            rules: decisionRulesOf({ decisionRules: rules }),
          });
    return this.cachedDecisions;
  }

  private ensureTaskEvents(taskOps: readonly TaskBody[] = []): readonly TaskEvent[] {
    if (taskOps === this.prevTaskOps || (taskOps.length === 0 && this.prevTaskOps.length === 0)) {
      return this.cachedTaskEvents;
    }
    this.prevTaskOps = taskOps;
    this.cachedTaskEvents = taskOps.length === 0 ? [] : taskTimeline([...taskOps]);
    return this.cachedTaskEvents;
  }

  private ensureLoopGuard(
    messages: readonly SavedMessage[],
    members: readonly BrowserMember[],
    settings: RoomSettings,
    ctx: MentionContext
  ): void {
    const { chainLimit } = loopGuardLimits(settings.agentLoopGuard);
    if (
      settings.floor !== 'people-and-agents' ||
      !Number.isFinite(chainLimit) ||
      members.length === 0 ||
      messages.length === 0
    ) {
      this.pausedThreadLastMsgs = new Set();
      this.threadRootsByMsgId = new Map();
      this.cachedLoopResolved = new Map();
      this.cachedLoopHops = new Map();
      this.cachedLoopLastByRoot = new Map();
      this.prevMessagesForGuard = messages;
      this.prevMembersForGuard = members;
      this.prevSettingsForGuard = settings;
      return;
    }
    if (
      messages === this.prevMessagesForGuard &&
      members === this.prevMembersForGuard &&
      settings === this.prevSettingsForGuard
    ) {
      return;
    }

    // O(1) incremental append-only path for normal sequential messages
    if (
      members === this.prevMembersForGuard &&
      settings === this.prevSettingsForGuard &&
      isAppendOnly(this.prevMessagesForGuard, messages)
    ) {
      const added = messages[messages.length - 1];
      const ab = added.packet.body;
      const canHandle =
        !this.threadRootsByMsgId.has(ab.id) &&
        (!ab.replyTo ||
          this.cachedLoopResolved.has(ab.replyTo) ||
          this.canonicalById.has(ab.replyTo));
      if (canHandle) {
        const root = ab.replyTo ? (this.cachedLoopResolved.get(ab.replyTo) ?? ab.replyTo) : ab.id;
        if (ab.replyTo) {
          this.cachedLoopResolved.set(ab.id, root);
        }
        const prevLast = this.cachedLoopLastByRoot.get(root);
        if (prevLast) this.pausedThreadLastMsgs.delete(prevLast);
        this.cachedLoopLastByRoot.set(root, ab.id);

        const member = ctx.memberMap.get(ab.memberId);
        const isHumanOnRoster = member !== undefined && (member.role ?? 'human') === 'human';
        if (isHumanOnRoster) {
          if (!added.retracted) {
            this.cachedLoopHops.set(root, 0);
          } else if ((this.cachedLoopHops.get(root) ?? 0) >= chainLimit) {
            this.pausedThreadLastMsgs.add(ab.id);
          }
        } else {
          const nextHops = (this.cachedLoopHops.get(root) ?? 0) + 1;
          this.cachedLoopHops.set(root, nextHops);
          if (nextHops >= chainLimit) {
            this.pausedThreadLastMsgs.add(ab.id);
          }
        }
        this.prevMessagesForGuard = messages;
        return;
      }
    }

    const resolvedRoot = new Map<string, string>();
    const resolveRoot = (id: string): string => {
      const known = resolvedRoot.get(id);
      if (known !== undefined) return known;
      const m = this.canonicalById.get(id);
      if (!m) return id;
      const replyTo = m.packet.body.replyTo;
      if (!replyTo) return id;
      const parentKnown = resolvedRoot.get(replyTo);
      if (parentKnown !== undefined) {
        resolvedRoot.set(id, parentKnown);
        return parentKnown;
      }
      const parentDirect = this.canonicalById.get(replyTo);
      if (parentDirect && !parentDirect.packet.body.replyTo) {
        resolvedRoot.set(id, replyTo);
        return replyTo;
      }
      const path: string[] = [id];
      const seen = new Set<string>([id]);
      let cur = replyTo;
      let root: string;
      for (;;) {
        const r = resolvedRoot.get(cur);
        if (r !== undefined) {
          root = r;
          break;
        }
        const parentMsg = this.canonicalById.get(cur);
        if (!parentMsg) {
          root = path[path.length - 1];
          break;
        }
        if (seen.has(cur)) {
          root = cur;
          break;
        }
        seen.add(cur);
        path.push(cur);
        const nextReply = parentMsg.packet.body.replyTo;
        if (!nextReply) {
          root = cur;
          break;
        }
        cur = nextReply;
      }
      for (const step of path) resolvedRoot.set(step, root);
      return root;
    };

    const hops = new Map<string, number>();
    const lastByRoot = new Map<string, string>();
    const humanIds = ctx.humanIds;
    const noCollisions = this.canonicalCollidingIds.size === 0;
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      const b = m.packet.body;
      const root = !b.replyTo && noCollisions ? b.id : resolveRoot(b.id);
      if (humanIds.has(b.memberId)) {
        if (m.retracted) {
          if (hops.has(root)) lastByRoot.set(root, b.id);
          continue;
        }
        if (hops.has(root)) {
          hops.delete(root);
          lastByRoot.delete(root);
        }
      } else {
        hops.set(root, (hops.get(root) ?? 0) + 1);
        lastByRoot.set(root, b.id);
      }
    }

    const paused = new Set<string>();
    for (const [root, count] of hops) {
      if (count >= chainLimit) {
        const lastId = lastByRoot.get(root);
        if (lastId) paused.add(lastId);
      }
    }
    this.cachedLoopResolved = resolvedRoot;
    this.cachedLoopHops = hops;
    this.cachedLoopLastByRoot = lastByRoot;
    this.pausedThreadLastMsgs = paused;
    this.threadRootsByMsgId = resolvedRoot;
    this.prevMessagesForGuard = messages;
    this.prevMembersForGuard = members;
    this.prevSettingsForGuard = settings;
  }

  private allRenames(
    members: readonly RenameNotice[] | undefined,
    room: readonly RoomRenameNotice[] | undefined,
    handoffs: readonly AgentHandoff[] | undefined,
    fromRoster: readonly (HistoryNotice | HostNotice)[]
  ): readonly RoomNotice[] {
    const [prevMembers, prevRoom, prevHandoffs, prevRoster] = this.renamesIn;
    // The device list says it anew with every status: what it says is compared, not the list it came in.
    const signed = deepEqual(prevRoster, fromRoster) ? prevRoster : fromRoster;
    if (members === prevMembers && room === prevRoom && handoffs === prevHandoffs && signed === prevRoster) return this.renamesOut;
    this.renamesIn = [members, room, handoffs, signed];
    this.renamesOut =
      room?.length || handoffs?.length || signed.length
        ? [...(members ?? []), ...(room ?? []), ...(handoffs ?? []), ...signed]
        : members ?? [];
    return this.renamesOut;
  }

  private ensureStreamEntries(
    messages: readonly SavedMessage[],
    taskEvents: readonly TaskEvent[],
    decisions: readonly Decision[],
    renames: readonly RoomNotice[],
    zoom: TimelineView['zoom'],
    members: readonly BrowserMember[],
    viewerId: string | undefined,
    ctx: MentionContext
  ): readonly StreamEntry[] {
    const sameRenames =
      renames === this.prevRenamesForStream ||
      (renames.length === 0 && this.prevRenamesForStream.length === 0);
    if (
      messages === this.prevMessagesForStream &&
      taskEvents === this.prevTaskEventsForStream &&
      decisions === this.prevDecisionsForStream &&
      sameRenames &&
      zoom === this.prevZoomForStream &&
      members === this.prevMembersForStream &&
      viewerId === this.prevViewerForStream
    ) {
      return this.cachedStreamEntries;
    }

    // Incremental O(1) fast path for chronological single-message appends at tail
    if (
      taskEvents === this.prevTaskEventsForStream &&
      decisions === this.prevDecisionsForStream &&
      sameRenames &&
      zoom === this.prevZoomForStream &&
      members === this.prevMembersForStream &&
      viewerId === this.prevViewerForStream &&
      isAppendOnly(this.prevMessagesForStream, messages)
    ) {
      const added = messages[messages.length - 1];
      const ab = added.packet.body;
      const lastEntry = this.cachedStreamEntries.at(-1);
      if (lastEntry && ab.at >= lastEntry.at) {
        if (zoom === 'full') {
          this.cachedStreamEntries = [
            ...this.cachedStreamEntries,
            { kind: 'item', item: { message: added }, at: ab.at },
          ];
          this.prevMessagesForStream = messages;
          return this.cachedStreamEntries;
        }
        const isAgent = ctx.memberMap.get(ab.memberId)?.role === 'agent';
        if (!isAgent) {
          this.cachedStreamEntries = [
            ...this.cachedStreamEntries,
            { kind: 'item', item: { message: added }, at: ab.at },
          ];
          this.prevMessagesForStream = messages;
          return this.cachedStreamEntries;
        }
        // Agent message appended at tail in focused zoom: only update tail if last entry is an un-stacked/stacked agent reply on same anchor
        if (lastEntry.kind === 'stack' && ab.at - lastEntry.at <= STACK_WINDOW_MS) {
          // Check anchor compatibility: replyTo or same last human turn
          const anchor = ab.replyTo ?? lastEntry.anchorId;
          if (anchor === lastEntry.anchorId) {
            const usedAnchors = new Set<string>();
            for (const e of this.cachedStreamEntries) {
              if (e.kind === 'stack' && e !== lastEntry) usedAnchors.add(e.anchorId);
            }
            const rebuilt: StreamEntry[] = [];
            pushStackEntryFast(
              [...lastEntry.messages, added],
              anchor,
              usedAnchors,
              ctx,
              viewerId,
              this.canonicalById,
              rebuilt
            );
            this.cachedStreamEntries = [...this.cachedStreamEntries.slice(0, -1), ...rebuilt];
            this.prevMessagesForStream = messages;
            return this.cachedStreamEntries;
          }
        } else if (lastEntry.kind === 'item' && lastEntry.item.message) {
          const prevMsg = lastEntry.item.message;
          const prevIsAgent = ctx.memberMap.get(prevMsg.packet.body.memberId)?.role === 'agent';
          if (!prevIsAgent && (!ab.replyTo || ab.replyTo === prevMsg.packet.body.id)) {
            // Single agent reply right after a human message stays as a single item
            this.cachedStreamEntries = [
              ...this.cachedStreamEntries,
              { kind: 'item', item: { message: added }, at: ab.at },
            ];
            this.prevMessagesForStream = messages;
            return this.cachedStreamEntries;
          }
        }
      }
    }

    if (taskEvents.length === 0 && decisions.length === 0 && renames.length === 0) {
      if (zoom === 'full') {
        this.cachedStreamEntries = messages.map(
          (message): StreamEntry => ({ kind: 'item', item: { message }, at: message.packet.body.at })
        );
      } else {
        this.cachedStreamEntries = buildStreamEntriesMessagesOnly(
          messages,
          ctx,
          viewerId,
          this.canonicalById
        );
      }
    } else {
      const items: TranscriptItem[] = [
        ...messages.map((message): TranscriptItem => ({ message })),
        ...taskEvents.map((event): TranscriptItem => ({ event })),
        ...decisions.map((decision): TranscriptItem => ({ decision })),
        ...renames.map((rename): TranscriptItem => ({ rename })),
      ];
      items.sort((a, b) => transcriptItemAt(a) - transcriptItemAt(b));
      this.cachedStreamEntries = buildStreamEntriesFast(items, ctx, viewerId, this.canonicalById, zoom);
    }

    this.prevMessagesForStream = messages;
    this.prevTaskEventsForStream = taskEvents;
    this.prevDecisionsForStream = decisions;
    this.prevRenamesForStream = renames;
    this.prevZoomForStream = zoom;
    this.prevMembersForStream = members;
    this.prevViewerForStream = viewerId;
    return this.cachedStreamEntries;
  }

  private runSearch(
    query: string,
    streamEntries: readonly StreamEntry[],
    members: readonly BrowserMember[],
    memberMap: ReadonlyMap<string, BrowserMember>
  ): readonly FindMatch[] {
    const needle = query.trim();
    if (!needle) return [];

    const needleRe = new RegExp(escapeRegExp(needle), 'i');
    const matchingMemberIds = new Set<string>();
    for (const m of members) {
      if (needleRe.test(m.name)) {
        matchingMemberIds.add(m.id);
      }
    }
    const checkMembers = matchingMemberIds.size > 0;

    const matches: FindMatch[] = [];
    const checkMsg = (m: SavedMessage, stackId: string | undefined): void => {
      if (isRetracted(m)) return;
      const b = m.packet.body;
      const shown = shownText(b);
      let hit = (checkMembers && matchingMemberIds.has(b.memberId)) || needleRe.test(shown);
      const attachments = b.attachments;
      if (!hit && attachments?.length) {
        for (let k = 0; k < attachments.length; k++) {
          if (needleRe.test(attachments[k].name)) {
            hit = true;
            break;
          }
        }
      }
      if (!hit) return;
      const files = attachments?.length ? attachments.map(a => a.name).join(' ') : '';
      matches.push({
        key: messageKey(b.deviceId, b.id),
        messageId: b.id,
        kind: 'message',
        at: b.at,
        snippet: cleanSnippetText(shown || files, 120),
        authorName: memberMap.get(b.memberId)?.name ?? null,
        ...(stackId ? { stackId } : {}),
      });
    };

    for (let i = 0; i < streamEntries.length; i++) {
      const entry = streamEntries[i];
      if (entry.kind === 'stack') {
        const sMsgs = entry.messages;
        for (let j = 0; j < sMsgs.length; j++) {
          checkMsg(sMsgs[j], entry.id);
        }
        continue;
      }

      if (entry.kind === 'events-fold') {
        for (const ev of entry.events) {
          if (
            needleRe.test(ev.title) ||
            (checkMembers &&
              (matchingMemberIds.has(ev.memberId) ||
                (ev.assigneeId !== undefined && ev.assigneeId !== null && matchingMemberIds.has(ev.assigneeId))))
          ) {
            matches.push({
              key: `task-line:${taskEventKey(ev)}`,
              messageId: ev.id,
              kind: 'task-line',
              at: ev.at,
              snippet: ev.title,
              authorName: memberMap.get(ev.memberId)?.name ?? null,
              foldId: entry.id,
            });
          }
        }
        continue;
      }

      const item = entry.item;
      if (item.message) {
        checkMsg(item.message, undefined);
      } else if (item.event) {
        const ev = item.event;
        if (
          needleRe.test(ev.title) ||
          (checkMembers &&
            (matchingMemberIds.has(ev.memberId) ||
              (ev.assigneeId !== undefined && ev.assigneeId !== null && matchingMemberIds.has(ev.assigneeId))))
        ) {
          matches.push({
            key: `task-line:${taskEventKey(ev)}`,
            messageId: ev.id,
            kind: 'task-line',
            at: ev.at,
            snippet: ev.title,
            authorName: memberMap.get(ev.memberId)?.name ?? null,
          });
        }
      } else if (item.decision) {
        const d = item.decision;
        if (
          needleRe.test(d.question) ||
          needleRe.test(d.context) ||
          (checkMembers && matchingMemberIds.has(d.createdBy))
        ) {
          matches.push({
            key: `decision:${d.key}`,
            messageId: d.id,
            kind: 'decision',
            at: d.createdAt,
            snippet: d.question,
            authorName: memberMap.get(d.createdBy)?.name ?? null,
          });
        }
      }
    }
    return matches;
  }

  projectSnapshot(input: ProjectionInput): TimelineProjectionSnapshot {
    const now = input.now ?? Date.now();
    const status = input.status;
    const members = status?.members ?? [];
    const viewerId = input.view.viewerId ?? status?.memberId;
    const ownerId = status?.ownerId;
    const selfDeviceId = status?.deviceId;
    const formerDevices = status?.formerDevices ?? [];
    const renames = this.allRenames(status?.renames, status?.roomRenames, status?.handoffs, rosterNotices(status?.trust));
    const settings = status?.settings ?? DEFAULT_ROOM_SETTINGS;
    const claims = status?.claims ?? [];
    const repos = status?.repositories;
    const issueRepository = repos && repos.length > 0 && repos.length < 2 ? repos[0] : undefined;
    const messages = input.messages;
    const topicCuration = input.topicCuration;

    const ctx = this.ensureMentionContext(members, viewerId);
    this.ensureCanonicalKeys(messages);
    const historyMeta = this.ensureHistoryAnalysis(messages, input.retractions);
    const decisions = this.ensureDecisions(input.decisionOps, members, ownerId, formerDevices, settings.decisionRules);
    const taskEvents = this.ensureTaskEvents(input.taskOps);
    this.ensureLoopGuard(messages, members, settings, ctx);

    const tasksList = input.tasks ?? [];
    let hasThreadMessages = false;
    for (let i = 0; i < messages.length; i++) {
      if (messages[i].packet.body.threadId) {
        hasThreadMessages = true;
        break;
      }
    }

    let timelineMessages: readonly SavedMessage[] = messages;
    let hiddenThreadMessageIds: ReadonlySet<string> = EMPTY_STRING_SET;
    let threadSummaries: ReadonlyMap<string, ThreadSummaryView> = EMPTY_SUMMARY_MAP;
    let threadContextByKey: ReadonlyMap<string, ThreadContextView> = EMPTY_CONTEXT_MAP;
    let threadGroups: Map<string, SavedMessage[]> | undefined;

    if (hasThreadMessages) {
      const taskRootTitleById = new Map<string, string>();
      const taskTopicById = new Map<string, string>();
      for (const ev of taskEvents) {
        taskRootTitleById.set(ev.taskId, ev.title);
      }
      for (const t of tasksList) {
        taskRootTitleById.set(t.id, t.title);
        const effTaskTag = effectiveTagFor(topicCuration, 'task', t.id, t.topicTag);
        if (effTaskTag) taskTopicById.set(t.id, effTaskTag);
      }
      const decisionByKey = new Map<string, Decision>();
      for (const d of decisions) {
        decisionByKey.set(d.key, d);
      }

      const visibleTimeline: SavedMessage[] = [];
      const hiddenThreadIds = new Set<string>();
      const groups = new Map<string, SavedMessage[]>();
      const contextByKey = new Map<string, ThreadContextView>();

      for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        const body = m.packet.body;
        if (!body.threadId) {
          visibleTimeline.push(m);
          continue;
        }
        const parsed = parseThreadId(body.threadId);
        if (!parsed) {
          visibleTimeline.push(m);
          continue;
        }

        let rootExists = false;
        let context: ThreadContextView;
        if (parsed.kind === 'task') {
          const title = taskRootTitleById.get(parsed.taskId);
          rootExists = title !== undefined;
          context = {
            threadId: body.threadId,
            kind: 'task',
            rootId: parsed.taskId,
            rootLabel: title ?? shortThreadLabel(body.threadId),
            missingRoot: !rootExists,
          };
        } else if (parsed.kind === 'decision') {
          const d = decisionByKey.get(parsed.decisionKey);
          rootExists = d !== undefined;
          context = {
            threadId: body.threadId,
            kind: 'decision',
            rootId: parsed.decisionKey,
            rootLabel: d ? d.question : shortThreadLabel(body.threadId),
            missingRoot: !rootExists,
          };
        } else if (parsed.kind === 'message') {
          const rootMsg = this.canonicalById.get(parsed.messageId);
          rootExists = rootMsg !== undefined;
          const rootLabel = rootMsg
            ? isRetracted(rootMsg)
              ? ''
              : cleanSnippetText(shownText(rootMsg.packet.body), 80)
            : shortThreadLabel(body.threadId);
          context = {
            threadId: body.threadId,
            kind: 'message',
            rootId: parsed.messageId,
            rootLabel,
            missingRoot: !rootExists,
          };
        } else {
          context = {
            threadId: body.threadId,
            kind: 'unknown',
            rootId: parsed.parts.join(':'),
            rootLabel: shortThreadLabel(body.threadId),
            missingRoot: false,
          };
        }

        let list = groups.get(body.threadId);
        if (!list) {
          list = [];
          groups.set(body.threadId, list);
        }
        list.push(m);
        contextByKey.set(messageKey(body.deviceId, body.id), context);

        const eff = effectiveSurface(body.surface);
        const showOnMainTimeline =
          parsed.kind === 'unknown' || !rootExists || eff !== 'thread';
        if (showOnMainTimeline) {
          visibleTimeline.push(m);
        } else {
          hiddenThreadIds.add(body.id);
        }
      }

      const summariesMap = new Map<string, ThreadSummaryView>();
      for (const [threadId, group] of groups) {
        let lastHumanIdx = -1;
        for (let j = group.length - 1; j >= 0; j--) {
          const gm = group[j];
          if (!isRetracted(gm) && ctx.memberMap.get(gm.packet.body.memberId)?.role === 'human') {
            lastHumanIdx = j;
            break;
          }
        }
        let count = 0;
        let lastAt = 0;
        let needsHumanCount = 0;
        let hasOutcome = false;
        let lastOutcomeId: string | undefined;
        let lastMsgTopicTag: string | undefined;
        const participants: string[] = [];
        const seenParticipants = new Set<string>();
        for (let j = 0; j < group.length; j++) {
          const gm = group[j];
          const gb = gm.packet.body;
          if (gb.at > lastAt) lastAt = gb.at;
          if (isRetracted(gm)) continue;
          count++;
          const effMsgTag = effectiveTagFor(topicCuration, 'message', gb.id, gb.topicTag);
          if (effMsgTag) lastMsgTopicTag = effMsgTag;
          if (!seenParticipants.has(gb.memberId)) {
            seenParticipants.add(gb.memberId);
            participants.push(gb.memberId);
          }
          const eff = effectiveSurface(gb.surface);
          if (eff === 'needs-human' && lastHumanIdx <= j) {
            needsHumanCount++;
          } else if (eff === 'outcome') {
            hasOutcome = true;
            lastOutcomeId = gb.id;
          }
        }
        const parsedTid = parseThreadId(threadId);
        const rootDec = parsedTid?.kind === 'decision' ? decisionByKey.get(parsedTid.decisionKey) : undefined;
        const rootMsg = parsedTid?.kind === 'message' ? this.canonicalById.get(parsedTid.messageId) : undefined;
        const rootTopicTag =
          parsedTid?.kind === 'task'
            ? taskTopicById.get(parsedTid.taskId)
            : parsedTid?.kind === 'decision'
              ? rootDec
                ? effectiveDecisionTag(topicCuration, rootDec)
                : undefined
              : parsedTid?.kind === 'message'
                ? rootMsg
                  ? effectiveTagFor(topicCuration, 'message', rootMsg.packet.body.id, rootMsg.packet.body.topicTag)
                  : undefined
                : undefined;
        const threadTopicTag = rootTopicTag ?? lastMsgTopicTag;
        summariesMap.set(threadId, {
          threadId,
          count,
          participantIds: participants,
          lastAt,
          needsHumanCount,
          hasOutcome,
          ...(lastOutcomeId ? { lastOutcomeId } : {}),
          ...(threadTopicTag ? { topicTag: threadTopicTag } : {}),
        });
      }

      timelineMessages = visibleTimeline;
      hiddenThreadMessageIds = hiddenThreadIds;
      threadSummaries = summariesMap;
      threadContextByKey = contextByKey;
      threadGroups = groups;
    }

    const streamEntries = this.ensureStreamEntries(
      timelineMessages,
      taskEvents,
      decisions,
      renames,
      input.view.zoom,
      members,
      viewerId,
      ctx
    );

    const expandedStacks = new Set(input.view.expandedStacks);
    const expandedFolds = new Set(input.view.expandedFolds);
    const interactingKeys = new Set(input.view.interactingKeys ?? []);
    let mutableTasks: Task[] | undefined;
    let mutableDecisions: Decision[] | undefined;
    const taskIdSet = tasksList.length > 0 ? new Set(tasksList.map(t => t.id)) : new Set<string>();

    // Active claims on open floor
    const activeClaimByMsgId = new Map<
      string,
      { memberId: string; name: string; known: boolean; until: number }
    >();
    for (const c of claims) {
      if (!c.answered && c.until > now) {
        const m = ctx.memberMap.get(c.memberId);
        activeClaimByMsgId.set(c.messageId, {
          memberId: c.memberId,
          name: m?.name ?? '',
          known: m !== undefined,
          until: c.until,
        });
      }
    }

    // Track stack auto-expand and #158 hidden-reply suppression
    const canReuseSlotsTailAppend =
      !hasThreadMessages &&
      !this.prevHadThreadMessages &&
      streamEntries.length === this.prevStreamForSlots.length + 1 &&
      this.prevStreamForSlots.length > 0 &&
      streamEntries[0] === this.prevStreamForSlots[0] &&
      streamEntries[this.prevStreamForSlots.length - 1] === this.prevStreamForSlots[this.prevStreamForSlots.length - 1] &&
      input.readPosition === this.prevReadPosForSlots &&
      input.hasOlder === this.prevHasOlderForSlots &&
      input.loadingOlder === this.prevLoadingOlderForSlots &&
      input.status === this.prevStatusForSlots &&
      (input.tasks === this.prevTasksForSlots ||
        (!input.tasks?.length && !this.prevTasksForSlots?.length)) &&
      topicCuration === this.prevTopicCurationForSlots &&
      this.prevViewForSlots !== undefined &&
      input.view.zoom === this.prevViewForSlots.zoom &&
      deepEqual(input.view.expandedStacks, this.prevViewForSlots.expandedStacks) &&
      deepEqual(input.view.expandedFolds, this.prevViewForSlots.expandedFolds) &&
      deepEqual(input.view.interactingKeys, this.prevViewForSlots.interactingKeys) &&
      input.view.viewerId === this.prevViewForSlots.viewerId &&
      !input.view.topic &&
      !this.prevViewForSlots.topic &&
      streamEntries[streamEntries.length - 1].kind === 'item';

    let slots: TimelineSlot[];
    let indexByKey: Map<string, number> | undefined = this.cachedIndexByKey;
    let hiddenMessageIds: Set<string>;
    let firstUnreadKey: string | null;
    let unreadCount: number;
    const autoExpandedStacks = new Set<string>();

    if (canReuseSlotsTailAppend) {
      const addedEntry = streamEntries[streamEntries.length - 1];
      slots = this.cachedSlots;
      hiddenMessageIds = this.cachedHiddenMessageIds;
      firstUnreadKey = this.cachedFirstUnreadKey;
      unreadCount = this.cachedUnreadCount;

      if (addedEntry.kind === 'item' && addedEntry.item.message) {
        const m = addedEntry.item.message;
        const body = m.packet.body;
        const msgKey = messageKey(body.deviceId, body.id);
        const dayKey = this.dayClock.dayKeyOf(addedEntry.at);
        const prevLastIdx = slots.length - 1;
        const lastSlot = prevLastIdx >= 0 ? slots[prevLastIdx] : undefined;
        const lastAt =
          lastSlot?.kind === 'message'
            ? lastSlot.msg.packet.body.at
            : lastSlot?.kind === 'stack'
              ? lastSlot.entry.at
              : lastSlot?.kind === 'fold'
                ? lastSlot.at
                : undefined;
        const prevMsg = lastSlot?.kind === 'message' ? lastSlot.msg : undefined;
        if (lastSlot?.kind === 'message') {
          slots[prevLastIdx] = { ...lastSlot, nextMsg: m };
        }
        if (lastAt === undefined || this.dayClock.dayKeyOf(lastAt) !== dayKey) {
          const dKey = `day:${dayKey}`;
          if (!slots.some(s => s.key === dKey)) {
            indexByKey?.set(dKey, slots.length);
            slots.push({ kind: 'day', key: dKey, at: addedEntry.at });
          }
        }
        const isUnread =
          input.readPosition !== undefined &&
          body.memberId !== viewerId &&
          !isRetracted(m);
        if (isUnread) {
          if (firstUnreadKey === null) {
            firstUnreadKey = msgKey;
            indexByKey?.set('unread-divider', slots.length);
            slots.push({
              kind: 'unread-divider',
              key: 'unread-divider',
              firstUnreadKey,
              unreadCount: unreadCount + 1,
            });
          }
          unreadCount++;
        }
        indexByKey?.set(msgKey, slots.length);
        slots.push({
          kind: 'message',
          key: msgKey,
          msg: m,
          prevMsg,
          nextMsg: undefined,
          inStackId: null,
          countsAsUnread: isUnread,
        });
        if (historyMeta.equivocatingDevices.has(body.deviceId)) {
          const eqKey = `history-note:eq:${msgKey}`;
          indexByKey?.set(eqKey, slots.length);
          slots.push({
            kind: 'msg-history-note',
            key: eqKey,
            noteKind: 'equivocation',
            deviceId: body.deviceId,
            messageId: body.id,
            messageKey: msgKey,
          });
        }
        if (historyMeta.collidingMessageIds.has(body.id)) {
          const colKey = `history-note:col:${msgKey}`;
          indexByKey?.set(colKey, slots.length);
          slots.push({
            kind: 'msg-history-note',
            key: colKey,
            noteKind: 'collision',
            deviceId: body.deviceId,
            messageId: body.id,
            messageKey: msgKey,
          });
        }
        const claim = activeClaimByMsgId.get(body.id);
        if (claim) {
          const cKey = `claim:${body.id}`;
          indexByKey?.set(cKey, slots.length);
          slots.push({
            kind: 'claim-note',
            key: cKey,
            messageId: body.id,
            agentMemberId: claim.memberId,
            agentName: claim.name,
            agentKnown: claim.known,
            until: claim.until,
          });
        }
        if (this.pausedThreadLastMsgs.has(body.id)) {
          const pKey = `pause:${body.id}`;
          indexByKey?.set(pKey, slots.length);
          slots.push({
            kind: 'thread-pause-note',
            key: pKey,
            messageId: body.id,
            chainRoot: this.threadRootsByMsgId.get(body.id) ?? body.id,
          });
        }
      }
      this.prevStreamForSlots = streamEntries;
      this.cachedFirstUnreadKey = firstUnreadKey;
      this.cachedUnreadCount = unreadCount;
    } else {
      hiddenMessageIds = new Set<string>();
      if (input.view.zoom === 'focused' && (input.readPosition !== undefined || interactingKeys.size > 0)) {
        for (const entry of streamEntries) {
          if (entry.kind !== 'stack') continue;
          let hasInteraction = false;
          if (interactingKeys.size > 0) {
            for (const sm of entry.messages) {
              const smKey = messageKey(sm.packet.body.deviceId, sm.packet.body.id);
              if (isInteractionMatch(smKey, sm.packet.body.id, interactingKeys)) {
                hasInteraction = true;
                break;
              }
            }
          }
          if (hasInteraction) autoExpandedStacks.add(entry.id);
          const isExpanded = expandedStacks.has(entry.id) || hasInteraction;
          if (!isExpanded && input.readPosition !== undefined) {
            if (entry.pinnedActions.length === 0) {
              for (const sm of entry.messages) {
                hiddenMessageIds.add(sm.packet.body.id);
              }
            } else {
              const pinnedIds = new Set(entry.pinnedActions.map(p => p.message.packet.body.id));
              for (const sm of entry.messages) {
                if (!pinnedIds.has(sm.packet.body.id)) {
                  hiddenMessageIds.add(sm.packet.body.id);
                }
              }
            }
          }
        }
      }

      firstUnreadKey = null;
      unreadCount = 0;
      const unreadMessageIds = input.readPosition !== undefined ? new Set<string>() : undefined;
      if (input.readPosition !== undefined && unreadMessageIds) {
        let startIdx = 0;
        if (input.readPosition.id) {
          for (let i = timelineMessages.length - 1; i >= 0; i--) {
            if (timelineMessages[i].packet.body.id === input.readPosition.id) {
              startIdx = i + 1;
              break;
            }
          }
        }
        for (let i = startIdx; i < timelineMessages.length; i++) {
          const msg = timelineMessages[i];
          const body = msg.packet.body;
          if (body.memberId === viewerId || isRetracted(msg)) continue;
          // Nothing read here yet: only what came after the room was first opened is new (as unread.ts countUnread).
          if (!input.readPosition.id && body.at <= input.readPosition.at) continue;
          if (hiddenMessageIds.has(body.id)) continue;
          if (firstUnreadKey === null) {
            firstUnreadKey = messageKey(body.deviceId, body.id);
          }
          unreadMessageIds.add(body.id);
          unreadCount++;
        }
      }

      slots = [];
      indexByKey = undefined;
      const pushSlot = (slot: TimelineSlot) => {
        slots.push(slot);
      };

      if (input.hasOlder) {
        const anchorKey = 'history-anchor';
        pushSlot({
          kind: 'history-anchor',
          key: anchorKey,
          loading: input.loadingOlder,
        });
      }
      // Above the first message, so only where the first one held is shown.
      const earlier = input.hasOlder ? undefined : input.status?.trust.earlier;
      if (earlier) {
        pushSlot({ kind: 'history-note', key: `history-note:${earlier}`, noteKind: earlier });
      }
      if (historyMeta.hasVisibleGaps) {
        const gapNoteKind = 'gap' as const;
        pushSlot({
          kind: 'history-note',
          key: `history-note:${gapNoteKind}`,
          noteKind: gapNoteKind,
        });
      }

      let currentDayKey = '';
      let prevRenderedMessage: SavedMessage | undefined;
      const previousTaskStatus = new Map<string, TaskStatus>();

      for (let i = 0; i < streamEntries.length; i++) {
        const entry = streamEntries[i];
        const dayKey = this.dayClock.dayKeyOf(entry.at);
        if (dayKey !== currentDayKey) {
          currentDayKey = dayKey;
          pushSlot({
            kind: 'day',
            key: `day:${dayKey}`,
            at: entry.at,
          });
        }

        if (entry.kind === 'stack') {
          prevRenderedMessage = undefined;
          const autoExpanded = autoExpandedStacks.has(entry.id);
          const expanded = expandedStacks.has(entry.id) || autoExpanded;
          let stackFirstUnreadMatch = false;
          let stackUnreadCount = 0;
          if (!expanded && unreadMessageIds && unreadMessageIds.size > 0) {
            for (const sm of entry.messages) {
              if (unreadMessageIds.has(sm.packet.body.id)) {
                stackUnreadCount++;
                const smKey = messageKey(sm.packet.body.deviceId, sm.packet.body.id);
                if (firstUnreadKey === smKey) stackFirstUnreadMatch = true;
              }
            }
          }

          if (!expanded && stackFirstUnreadMatch && firstUnreadKey) {
            pushSlot({
              kind: 'unread-divider',
              key: 'unread-divider',
              firstUnreadKey,
              unreadCount,
            });
          }

          pushSlot({
            kind: 'stack',
            key: entry.id,
            entry,
            expanded,
            autoExpanded,
            messageKeys: [],
            hasUnreadReplies: stackUnreadCount > 0,
            unreadReplyCount: stackUnreadCount,
          });

          if (expanded) {
            for (let j = 0; j < entry.messages.length; j++) {
              const sm = entry.messages[j];
              const smKey = messageKey(sm.packet.body.deviceId, sm.packet.body.id);
              if (firstUnreadKey && smKey === firstUnreadKey) {
                pushSlot({
                  kind: 'unread-divider',
                  key: 'unread-divider',
                  firstUnreadKey,
                  unreadCount,
                });
              }
              pushSlot({
                kind: 'message',
                key: smKey,
                msg: sm,
                prevMsg: entry.messages[j - 1],
                nextMsg: entry.messages[j + 1],
                inStackId: entry.id,
                countsAsUnread: unreadMessageIds ? unreadMessageIds.has(sm.packet.body.id) : false,
              });
            }
          }
          continue;
        }

        if (entry.kind === 'events-fold') {
          prevRenderedMessage = undefined;
          const expanded = expandedFolds.has(entry.id);
          const events = entry.events.map(ev =>
            buildTaskEventSummary(ev, previousTaskStatus, ctx.memberMap, taskIdSet)
          );
          pushSlot({
            kind: 'fold',
            key: entry.id,
            events,
            at: entry.at,
            expanded,
          });
          if (expanded) {
            for (const summary of events) {
              pushSlot({
                kind: 'task-line',
                key: `task-line:${taskEventKey({ id: summary.eventId, deviceId: summary.deviceId })}`,
                summary,
              });
            }
          }
          continue;
        }

        const item = entry.item;
        if (item.message) {
          const m = item.message;
          const msgKey = messageKey(m.packet.body.deviceId, m.packet.body.id);
          if (firstUnreadKey && msgKey === firstUnreadKey) {
            slots.push({
              kind: 'unread-divider',
              key: 'unread-divider',
              firstUnreadKey,
              unreadCount,
            });
          }
          const nextEntry = i + 1 < streamEntries.length ? streamEntries[i + 1] : undefined;
          const nextMsg = nextEntry?.kind === 'item' ? nextEntry.item.message : undefined;
          slots.push({
            kind: 'message',
            key: msgKey,
            msg: m,
            prevMsg: prevRenderedMessage,
            nextMsg,
            inStackId: null,
            countsAsUnread: unreadMessageIds ? unreadMessageIds.has(m.packet.body.id) : false,
          });
          prevRenderedMessage = m;

          const body = m.packet.body;
          if (historyMeta.equivocatingDevices.size > 0 && historyMeta.equivocatingDevices.has(body.deviceId)) {
            slots.push({
              kind: 'msg-history-note',
              key: `history-note:eq:${msgKey}`,
              noteKind: 'equivocation',
              deviceId: body.deviceId,
              messageId: body.id,
              messageKey: msgKey,
            });
          }
          if (historyMeta.collidingMessageIds.size > 0 && historyMeta.collidingMessageIds.has(body.id)) {
            slots.push({
              kind: 'msg-history-note',
              key: `history-note:col:${msgKey}`,
              noteKind: 'collision',
              deviceId: body.deviceId,
              messageId: body.id,
              messageKey: msgKey,
            });
          }
          if (activeClaimByMsgId.size > 0) {
            const claim = activeClaimByMsgId.get(body.id);
            if (claim) {
              slots.push({
                kind: 'claim-note',
                key: `claim:${body.id}`,
                messageId: body.id,
                agentMemberId: claim.memberId,
                agentName: claim.name,
                agentKnown: claim.known,
                until: claim.until,
              });
            }
          }
          if (this.pausedThreadLastMsgs.size > 0 && this.pausedThreadLastMsgs.has(body.id)) {
            slots.push({
              kind: 'thread-pause-note',
              key: `pause:${body.id}`,
              messageId: body.id,
              chainRoot: this.threadRootsByMsgId.get(body.id) ?? body.id,
            });
          }
          continue;
        }

        prevRenderedMessage = undefined;
        if (item.event) {
          const ev = item.event;
          const summary = buildTaskEventSummary(ev, previousTaskStatus, ctx.memberMap, taskIdSet);
          pushSlot({
            kind: 'task-line',
            key: `task-line:${taskEventKey(ev)}`,
            summary,
          });
          continue;
        }

        if (item.rename) {
          pushSlot({
            kind: 'rename-line',
            key: `rename:${item.rename.id}`,
            rename: item.rename,
          });
          continue;
        }

        pushSlot({
          kind: 'decision',
          key: `decision:${item.decision.key}`,
          decision: item.decision,
        });
      }

      if (input.view.topic != null && input.view.topic !== '') {
        slots = filterSlotsByTopic(slots, input.view.topic, tasksList, topicCuration);
        indexByKey = undefined;
      }

      this.prevStreamForSlots = streamEntries;
      this.prevViewForSlots = input.view;
      this.prevReadPosForSlots = input.readPosition;
      this.prevHasOlderForSlots = input.hasOlder;
      this.prevLoadingOlderForSlots = input.loadingOlder;
      this.prevStatusForSlots = input.status;
      this.prevTasksForSlots = input.tasks;
      this.prevTopicCurationForSlots = topicCuration;
      this.cachedSlots = slots;
      this.cachedIndexByKey = indexByKey;
      this.cachedHiddenMessageIds = hiddenMessageIds;
      this.cachedFirstUnreadKey = firstUnreadKey;
      this.cachedUnreadCount = unreadCount;
      this.prevHadThreadMessages = hasThreadMessages;
    }

    // Lazily computed container maps only if page({ around }) asks for a hidden key
    let lazyStackByMsgKey: Map<string, string> | undefined;
    let lazyFoldByEventKey: Map<string, string> | undefined;
    const ensureContainerMaps = () => {
      if (lazyStackByMsgKey && lazyFoldByEventKey) return;
      lazyStackByMsgKey = new Map();
      lazyFoldByEventKey = new Map();
      for (const entry of streamEntries) {
        if (entry.kind === 'stack') {
          for (const sm of entry.messages) {
            lazyStackByMsgKey.set(messageKey(sm.packet.body.deviceId, sm.packet.body.id), entry.id);
          }
        } else if (entry.kind === 'events-fold') {
          for (const ev of entry.events) {
            lazyFoldByEventKey.set(`task-line:${taskEventKey(ev)}`, entry.id);
          }
        }
      }
    };

    // Lazily index reactions by messageId ONLY when materializing
    const hasReactions = input.reactions.length > 0;
    const historyForNewcomers = input.status?.settings.historyForNewcomers ?? false;
    const hasEquivocating = historyMeta.equivocatingDevices.size > 0;
    const hasCollisions = historyMeta.collidingMessageIds.size > 0;
    const hasThreadSummaries = threadSummaries.size > 0;
    const hasThreadContexts = threadContextByKey.size > 0;
    const hasCuration = hasTopicCuration(topicCuration);
    const activeTopicCuration = hasCuration ? topicCuration : undefined;
    const allCanonical = this.canonicalById.size === messages.length;
    const viewerIsAgent = !!viewerId && ctx.memberMap.get(viewerId)?.role === 'agent';

    let reactionsByMsgId: Map<string, ReactionChip[]> | undefined;
    const getReactions = (msgId: string): readonly ReactionChip[] => {
      if (!hasReactions) return EMPTY_RAW_REACTIONS;
      if (!reactionsByMsgId) {
        reactionsByMsgId = new Map();
        for (const r of input.reactions) {
          let list = reactionsByMsgId.get(r.messageId);
          if (!list) {
            list = [];
            reactionsByMsgId.set(r.messageId, list);
          }
          list.push(r);
        }
      }
      return reactionsByMsgId.get(msgId) ?? EMPTY_RAW_REACTIONS;
    };

    const buildMessageRow = (
      m: SavedMessage,
      prevMsg: SavedMessage | undefined,
      nextMsg: SavedMessage | undefined,
      inStackId: string | null,
      useCache: boolean,
      knownKey?: string
    ): MessageRowView => {
      const body = m.packet.body;
      const msgKey = knownKey ?? messageKey(body.deviceId, body.id);
      const prevBody = prevMsg?.packet.body;
      const prevDeviceId = prevBody ? prevBody.deviceId : '';
      const prevId = prevBody ? prevBody.id : '';
      const nextBody = nextMsg?.packet.body;
      const nextDeviceId = nextBody ? nextBody.deviceId : '';
      const nextId = nextBody ? nextBody.id : '';
      const replied = body.replyTo ? this.canonicalById.get(body.replyTo) : undefined;
      const msgReactions = hasReactions ? getReactions(body.id) : EMPTY_RAW_REACTIONS;
      const isCanonical = allCanonical || this.canonicalById.get(body.id) === m;
      const eq = hasEquivocating && historyMeta.equivocatingDevices.has(body.deviceId);
      const col = hasCollisions && historyMeta.collidingMessageIds.has(body.id);
      const msgThreadSummary = hasThreadSummaries ? threadSummaries.get(formatMessageThreadId(body.id)) : undefined;
      const msgThreadContext = hasThreadContexts ? threadContextByKey.get(msgKey) : undefined;
      if (useCache && this.materializedCache.size > 0) {
        const cached = this.materializedCache.get(msgKey);
        if (
          cached &&
          cached.slotKind === 'message' &&
          cached.row.kind === 'message' &&
          cached.msg === m &&
          cached.prevId === prevId &&
          cached.prevDeviceId === prevDeviceId &&
          cached.nextId === nextId &&
          cached.nextDeviceId === nextDeviceId &&
          cached.replyMsg === replied &&
          cached.historyForNewcomers === historyForNewcomers &&
          cached.reactionsSig === input.reactions &&
          cached.membersRef === members &&
          cached.viewerId === viewerId &&
          cached.issueRepo === issueRepository &&
          cached.isLocal === input.isLocal &&
          cached.eq === eq &&
          cached.col === col &&
          cached.isCan === isCanonical &&
          cached.topicCuration === topicCuration &&
          deepEqual(cached.threadSummary, msgThreadSummary) &&
          deepEqual(cached.threadContext, msgThreadContext)
        ) {
          return cached.row;
        }
      }

      const meta = ctx.memberMetaById.get(body.memberId);
      const authorName = meta ? meta.authorName : null;
      const authorKnown = meta !== undefined;
      const authorRole = meta ? meta.authorRole : 'human';
      const gone = isRetracted(m);
      const continuation = inStackId === null && isGrouped(prevMsg, m, this.dayClock, activeTopicCuration);
      const targetBody = replied?.packet.body;
      const targetMember = targetBody ? ctx.memberMap.get(targetBody.memberId) : undefined;
      const shown = gone ? '' : shownText(body);

      const repliedRetracted = !!replied?.retracted;
      const replyTo: ReplyPreviewView | null = body.replyTo
        ? {
            id: body.replyTo,
            key: replied
              ? messageKey(replied.packet.body.deviceId, replied.packet.body.id)
              : body.replyTo,
            authorMemberId: targetBody?.memberId ?? null,
            authorName: targetMember?.name ?? null,
            authorKnown: targetMember !== undefined,
            text: targetBody ? (repliedRetracted ? '' : shownText(targetBody)) : '',
            attachmentNames: targetBody ? (targetBody.attachments ?? []).map(a => a.name) : [],
            retracted: repliedRetracted,
            resolved: !!targetBody,
            ...(!targetBody && !historyForNewcomers ? { fromBeforeJoin: true } : {}),
          }
        : null;

      const chips: readonly ReactionChipView[] =
        gone || !isCanonical || msgReactions.length === 0
          ? EMPTY_REACTIONS
          : msgReactions.map(r => ({
              emoji: r.emoji,
              memberIds: [...r.memberIds],
              reacted: !!viewerId && r.memberIds.includes(viewerId),
            }));

      const ownDevice = !!selfDeviceId && body.deviceId === selfDeviceId;
      const showReceipt =
        ownDevice &&
        !gone &&
        (!nextMsg ||
          !isGrouped(m, nextMsg, this.dayClock, activeTopicCuration) ||
          m.receipts.length < m.targets.length);

      const segments =
        gone || !shown ? EMPTY_SEGMENTS : buildMentionSegmentsWithContext(shown, ctx);

      let mentionedViewer = false;
      if (viewerId && body.memberId !== viewerId && !gone && body.text.includes('@')) {
        if (!body.text.includes('`') && !body.text.includes('~~~') && shown === body.text) {
          mentionedViewer = segments.some(
            s => s.kind === 'mention' && (s.isSelf || (s.isBroadcast && viewerIsAgent))
          );
        } else {
          mentionedViewer = fastMentionedIds(body.text, ctx, true).includes(viewerId);
        }
      }
      const forYou =
        !!viewerId &&
        body.memberId !== viewerId &&
        !gone &&
        (mentionedViewer || targetBody?.memberId === viewerId);

      const blocks = gone || !shown ? EMPTY_BLOCKS : parseMarkdownCached(shown, issueRepository);
      // An agent card (#407), by the shared rules: one that fails any of them is absent, and a deleted message has none.
      const card = gone || !body.card ? undefined : messageCard(body.card, body.attachments);

      const msgTopicRes = hasCuration ? resolveOverlay(topicCuration, 'message', body.id, body.topicTag) : undefined;
      const msgTopicTag = msgTopicRes ? msgTopicRes.topicTag : body.topicTag;
      const msgTopicCurated = msgTopicRes ? topicCuratedFrom(msgTopicRes, 'message', body.id, ctx.memberMap) : undefined;

      const row: MessageRowView = {
        kind: 'message',
        key: msgKey,
        id: body.id,
        deviceId: body.deviceId,
        memberId: body.memberId,
        authorName,
        authorKnown,
        authorRole,
        authorAvatar: meta ? meta.authorAvatar : null,
        operatorId: meta ? meta.operatorId : null,
        operatorName: meta ? meta.operatorName : null,
        runtimeLabel: meta ? meta.runtimeLabel : null,
        harnessLabel: meta ? meta.harnessLabel : null,
        authorCompany: meta ? meta.authorCompany : null,
        at: body.at,
        text: shown,
        blocks,
        segments,
        attachments: gone || !body.attachments?.length ? EMPTY_ATTACHMENTS : [...body.attachments],
        ...(card ? { card } : {}),
        offers: gone || !body.offers?.length ? EMPTY_OFFERS : [...body.offers],
        replyTo,
        reactions: chips,
        receipts: {
          show: showReceipt,
          delivered: m.receipts.length,
          total: m.targets.length,
          isLocal: input.isLocal,
        },
        retracted: gone,
        continuation,
        forYou,
        mine: !!viewerId && body.memberId === viewerId,
        ownDevice,
        isCanonical,
        equivocating: eq,
        idCollision: col,
        inStackId,
        ...(body.threadId ? { threadId: body.threadId } : {}),
        ...(body.surface ? { surface: body.surface } : {}),
        ...(msgTopicTag ? { topicTag: msgTopicTag } : {}),
        ...(msgTopicCurated ? { topicCurated: msgTopicCurated } : {}),
        ...(msgThreadContext ? { threadContext: msgThreadContext } : {}),
        ...(msgThreadSummary ? { threadSummary: msgThreadSummary } : {}),
        estimate: estimateMessageHeight(
          shown,
          (body.attachments?.length ?? 0) + (body.offers?.length ?? 0),
          continuation,
          !!replyTo
        ),
      };
      if (useCache) {
        this.materializedCache.set(msgKey, {
          slotKind: 'message',
          msg: m,
          prevDeviceId,
          prevId,
          nextDeviceId,
          nextId,
          replyMsg: replied,
          historyForNewcomers,
          reactionsSig: input.reactions,
          membersRef: members,
          viewerId,
          issueRepo: issueRepository,
          isLocal: input.isLocal,
          eq,
          col,
          isCan: isCanonical,
          threadSummary: msgThreadSummary,
          threadContext: msgThreadContext,
          topicCuration,
          row,
        });
      }
      return row;
    };

    const materializeSlot = (slot: TimelineSlot): TimelineRowView => {
      switch (slot.kind) {
        case 'history-anchor': {
          const cached = this.materializedCache.get(slot.key);
          if (cached && cached.slotKind === 'history-anchor' && cached.loading === slot.loading) {
            return cached.row;
          }
          const row: TimelineRowView = {
            kind: 'history-anchor',
            key: slot.key,
            loading: slot.loading,
            estimate: 40,
          };
          this.materializedCache.set(slot.key, {
            slotKind: 'history-anchor',
            loading: slot.loading,
            row,
          });
          return row;
        }

        case 'history-note': {
          const cached = this.materializedCache.get(slot.key);
          if (cached && cached.slotKind === 'history-note') return cached.row;
          const row: TimelineRowView = {
            kind: 'history-note',
            key: slot.key,
            noteKind: slot.noteKind,
            estimate: 36,
          };
          this.materializedCache.set(slot.key, { slotKind: 'history-note', row });
          return row;
        }

        case 'day': {
          const cached = this.materializedCache.get(slot.key);
          if (cached && cached.slotKind === 'day' && cached.row.kind === 'day' && cached.row.at === slot.at) {
            return cached.row;
          }
          const row: TimelineRowView = {
            kind: 'day',
            key: slot.key,
            at: slot.at,
            estimate: 32,
          };
          this.materializedCache.set(slot.key, { slotKind: 'day', row });
          return row;
        }

        case 'unread-divider': {
          const cached = this.materializedCache.get(slot.key);
          if (
            cached &&
            cached.slotKind === 'unread-divider' &&
            cached.firstUnreadKey === slot.firstUnreadKey &&
            cached.unreadCount === slot.unreadCount
          ) {
            return cached.row;
          }
          const row: TimelineRowView = {
            kind: 'unread-divider',
            key: slot.key,
            firstUnreadKey: slot.firstUnreadKey,
            unreadCount: slot.unreadCount,
            estimate: 28,
          };
          this.materializedCache.set(slot.key, {
            slotKind: 'unread-divider',
            firstUnreadKey: slot.firstUnreadKey,
            unreadCount: slot.unreadCount,
            row,
          });
          return row;
        }

        case 'message': {
          return buildMessageRow(slot.msg, slot.prevMsg, slot.nextMsg, slot.inStackId, true, slot.key);
        }

        case 'stack': {
          const entry = slot.entry;
          if (this.materializedCache.size > 0) {
            const cached = this.materializedCache.get(slot.key);
            if (
              cached &&
              cached.slotKind === 'stack' &&
              cached.stackEntry === entry &&
              cached.stackLen === entry.messages.length &&
              cached.expanded === slot.expanded &&
              cached.autoExpanded === slot.autoExpanded &&
              cached.membersRef === members
            ) {
              return cached.row;
            }
          }
          const msgs = entry.messages;
          const msgLen = msgs.length;
          const messageKeys = new Array<string>(msgLen);
          let liveCount = 0;
          let firstLive: SavedMessage | undefined;
          for (let k = 0; k < msgLen; k++) {
            const m = msgs[k];
            const mb = m.packet.body;
            messageKeys[k] = messageKey(mb.deviceId, mb.id);
            if (!isRetracted(m)) {
              liveCount++;
              if (firstLive === undefined) firstLive = m;
            }
          }
          const previewMsg = firstLive ?? msgs.at(0);
          const preview: StackPreviewView | null = previewMsg ? stackPreviewOf(previewMsg) : null;
          const pinnedActions: readonly PinnedActionView[] =
            entry.pinnedActions.length === 0
              ? EMPTY_PINNED_ACTION_VIEWS
              : entry.pinnedActions.map(pin => {
                  const msg = pin.message;
                  const mb = msg.packet.body;
                  return {
                    messageId: mb.id,
                    messageKey: messageKey(mb.deviceId, mb.id),
                    memberId: mb.memberId,
                    authorName: ctx.memberMap.get(mb.memberId)?.name ?? null,
                    kind: pin.kind,
                    snippet: pin.snippet,
                    isHint: !!pin.isHint,
                  };
                });

          const authorsLen = entry.authors.length;
          const authors = new Array<{ readonly memberId: string; readonly name: string | null; readonly authorKnown: boolean }>(authorsLen);
          const jumpChips: StackJumpChipView[] = [];
          for (let ai = 0; ai < authorsLen; ai++) {
            const a = entry.authors[ai];
            const cachedAuthor = ctx.stackAuthorById.get(a.memberId);
            const authorEntry = cachedAuthor ?? { memberId: a.memberId, name: null, authorKnown: false };
            authors[ai] = authorEntry;
            let firstIdx = -1;
            for (let k = 0; k < msgLen; k++) {
              const m = msgs[k];
              if (!isRetracted(m) && m.packet.body.memberId === a.memberId) {
                firstIdx = k;
                break;
              }
            }
            if (firstIdx < 0) continue;
            const firstMsg = msgs[firstIdx];
            jumpChips.push({
              memberId: a.memberId,
              authorName: authorEntry.name,
              authorKnown: authorEntry.authorKnown,
              messageId: firstMsg.packet.body.id,
              messageKey: messageKeys[firstIdx],
              preview: firstMsg === previewMsg && preview ? preview : stackPreviewOf(firstMsg),
            });
          }

          const row: TimelineRowView = {
            kind: 'stack',
            key: entry.id,
            stackId: entry.id,
            anchorId: entry.anchorId,
            at: entry.at,
            expanded: slot.expanded,
            autoExpanded: slot.autoExpanded,
            messageCount: msgLen,
            liveCount,
            messageKeys,
            authors,
            jumpChips,
            pinnedActions,
            hiddenPinnedCount: entry.hiddenPinnedCount,
            attachmentCount: entry.attachmentCount,
            hasUnreadForYou: entry.hasUnreadForYou,
            preview,
            estimate: slot.expanded ? 52 : 76 + pinnedActions.length * 28,
          };
          this.materializedCache.set(slot.key, {
            slotKind: 'stack',
            stackEntry: entry,
            stackLen: msgLen,
            expanded: slot.expanded,
            autoExpanded: slot.autoExpanded,
            membersRef: members,
            row,
          });
          return row;
        }

        case 'fold': {
          const actorIds = [...new Set(slot.events.map(e => e.memberId))];
          const taskIds = [...new Set(slot.events.map(e => e.taskId))];
          return {
            kind: 'fold',
            key: slot.key,
            foldId: slot.key,
            at: slot.at,
            expanded: slot.expanded,
            count: slot.events.length,
            actorIds,
            taskIds,
            events: slot.events,
            estimate: slot.expanded ? 40 + slot.events.length * 28 : 40,
          };
        }

        case 'msg-history-note': {
          return {
            kind: 'history-note',
            key: slot.key,
            noteKind: slot.noteKind,
            deviceId: slot.deviceId,
            messageId: slot.messageId,
            messageKey: slot.messageKey,
            estimate: 32,
          };
        }

        case 'claim-note': {
          return {
            kind: 'claim-note',
            key: slot.key,
            messageId: slot.messageId,
            agentMemberId: slot.agentMemberId,
            agentName: slot.agentName,
            agentKnown: slot.agentKnown,
            until: slot.until,
            estimate: 28,
          };
        }

        case 'thread-pause-note': {
          const { chainLimit } = loopGuardLimits(settings.agentLoopGuard);
          return {
            kind: 'thread-pause-note',
            key: slot.key,
            messageId: slot.messageId,
            chainRoot: slot.chainRoot,
            limit: Number.isFinite(chainLimit) ? chainLimit : AGENT_CHAIN_LIMIT,
            estimate: 32,
          };
        }

        case 'task-line': {
          const s = slot.summary;
          const taskThreadSummary = threadSummaries.get(formatTaskThreadId(s.taskId));
          const rawTaskTag = tasksList.find(t => t.id === s.taskId)?.topicTag;
          const taskTopicRes = resolveOverlay(topicCuration, 'task', s.taskId, rawTaskTag);
          const taskTopicTag = taskTopicRes ? taskTopicRes.topicTag : rawTaskTag;
          const taskTopicCurated = topicCuratedFrom(taskTopicRes, 'task', s.taskId, ctx.memberMap);
          return {
            kind: 'task-line',
            key: slot.key,
            eventId: s.eventId,
            taskId: s.taskId,
            title: s.title,
            status: s.status,
            changedStatus: s.changedStatus,
            previousStatus: s.previousStatus,
            created: s.created,
            updated: s.updated,
            renamedFrom: s.renamedFrom,
            notesEdited: s.notesEdited,
            removed: s.removed,
            assigneeChanged: s.assigneeChanged,
            memberId: s.memberId,
            actorName: s.actorName,
            actorKnown: s.actorKnown,
            assigneeId: s.assigneeId,
            assigneeName: s.assigneeName,
            assigneeKnown: s.assigneeKnown,
            issueChanged: s.issueChanged,
            issue: s.issue,
            ...(taskTopicTag ? { topicTag: taskTopicTag } : {}),
            ...(taskTopicCurated ? { topicCurated: taskTopicCurated } : {}),
            taskExists: s.taskExists,
            ...(taskThreadSummary ? { threadSummary: taskThreadSummary } : {}),
            at: s.at,
            estimate: 32,
          };
        }

        case 'rename-line': {
          const r = slot.rename;
          if (isHistoryNotice(r)) {
            return {
              kind: 'history-line',
              key: slot.key,
              history: r.history,
              sharedName: r.sharedWith ? ctx.memberMap.get(r.sharedWith)?.name ?? null : null,
              sharedIsSelf: !!viewerId && r.sharedWith === viewerId,
              at: r.at,
              estimate: 40,
            };
          }
          if (isHostNotice(r)) {
            const by = r.by ? ctx.memberMap.get(r.by) : undefined;
            return {
              kind: 'host-line',
              key: slot.key,
              hostName: ctx.memberMap.get(r.madeHost)?.name ?? null,
              hostIsSelf: !!viewerId && r.madeHost === viewerId,
              by: r.by ? { name: by?.name ?? null, isSelf: !!viewerId && r.by === viewerId } : null,
              at: r.at,
              estimate: 40,
            };
          }
          if (isHandoff(r)) {
            const by = ctx.memberMap.get(r.by);
            return {
              kind: 'handoff-line',
              key: slot.key,
              noticeId: r.id,
              memberId: r.memberId,
              memberName: ctx.memberMap.get(r.memberId)?.name ?? null,
              byName: by?.name ?? null,
              byKnown: by !== undefined,
              byIsSelf: !!viewerId && r.by === viewerId,
              at: r.at,
              estimate: 40,
            };
          }
          if (!('memberId' in r)) {
            const by = ctx.memberMap.get(r.by);
            return {
              kind: 'room-rename-line',
              key: slot.key,
              noticeId: r.id,
              byId: r.by,
              byName: by?.name ?? null,
              byKnown: by !== undefined,
              byIsSelf: !!viewerId && r.by === viewerId,
              from: r.from,
              to: r.to,
              at: r.at,
              estimate: 40,
            };
          }
          const targetMember = ctx.memberMap.get(r.memberId);
          const byMember = ctx.memberMap.get(r.by);
          return {
            kind: 'rename-line',
            key: slot.key,
            noticeId: r.id,
            memberId: r.memberId,
            memberKnown: targetMember !== undefined,
            byId: r.by,
            byName: byMember?.name ?? null,
            byKnown: byMember !== undefined,
            byIsSelf: !!viewerId && r.by === viewerId,
            from: r.from,
            to: r.to,
            at: r.at,
            estimate: 32,
          };
        }

        case 'decision': {
          const d = slot.decision;
          mutableTasks ??= [...tasksList];
          mutableDecisions ??= [...decisions];
          const turnedIntoTask = taskFromDecision(d, mutableTasks, mutableDecisions);
          const turnedIntoTaskId = turnedIntoTask?.id ?? null;
          const decThreadSummary = threadSummaries.get(formatDecisionKeyThreadId(d.key));
          const cached = this.materializedCache.get(slot.key);
          if (
            cached &&
            cached.slotKind === 'decision' &&
            cached.decision === d &&
            cached.membersRef === members &&
            cached.viewerId === viewerId &&
            cached.turnedIntoTaskId === turnedIntoTaskId &&
            cached.topicCuration === topicCuration &&
            deepEqual(cached.threadSummary, decThreadSummary)
          ) {
            return cached.row;
          }
          const viewerVote = viewerId ? d.votes.find(v => v.memberId === viewerId) : undefined;
          const viewerRole = viewerId ? (ctx.memberMap.get(viewerId)?.role ?? 'human') : undefined;
          const creator = ctx.memberMap.get(d.createdBy);
          const decTargetId = hasTopicCuration(topicCuration)
            ? decisionCurationTargetId(topicCuration, d)
            : d.id;
          const decTopicRes = resolveOverlay(topicCuration, 'decision', decTargetId, d.topicTag);
          const decTopicTag = decTopicRes ? decTopicRes.topicTag : d.topicTag;
          const decTopicCurated = topicCuratedFrom(decTopicRes, 'decision', decTargetId, ctx.memberMap);
          const row: TimelineRowView = {
            kind: 'decision',
            key: slot.key,
            decisionKey: d.key,
            id: d.id,
            question: d.question,
            context: d.context,
            mode: d.mode,
            ...(d.multiSelect ? { multiSelect: true } : {}),
            state: d.state,
            options: d.options,
            askAgents: d.askAgents,
            closesAt: d.closesAt,
            ...(d.roomClosesAt !== undefined ? { roomClosesAt: d.roomClosesAt } : {}),
            ...(d.votesNeeded !== undefined ? { votesNeeded: d.votesNeeded } : {}),
            ...(d.settlesAt !== undefined ? { settlesAt: d.settlesAt } : {}),
            createdBy: d.createdBy,
            creatorName: creator?.name ?? null,
            creatorKnown: creator !== undefined,
            createdAt: d.createdAt,
            updatedAt: d.updatedAt,
            revision: d.revision,
            votes: d.votes,
            tally: d.tally,
            ...(d.outcome ? { outcome: d.outcome } : {}),
            settled: d.settled,
            verified: d.verified,
            uncounted: d.uncounted,
            viewerVoteOptionId: viewerVote?.optionId ?? null,
            ...(viewerVote?.optionIds ? { viewerVoteOptionIds: viewerVote.optionIds } : {}),
            canVote: d.state === 'open' && viewerRole === 'human',
            canManage: isSteward(d, viewerId, ownerId, [...members]),
            turnedIntoTaskId,
            ...(decTopicTag ? { topicTag: decTopicTag } : {}),
            ...(decTopicCurated ? { topicCurated: decTopicCurated } : {}),
            ...(decThreadSummary ? { threadSummary: decThreadSummary } : {}),
            estimate: 140 + d.options.length * 36,
          };
          this.materializedCache.set(slot.key, {
            slotKind: 'decision',
            decision: d,
            membersRef: members,
            viewerId,
            turnedIntoTaskId,
            threadSummary: decThreadSummary,
            topicCuration,
            row,
          });
          return row;
        }
      }
    };

    const ensureIndexByKey = (): ReadonlyMap<string, number> => {
      if (!indexByKey) {
        const built = new Map<string, number>();
        for (let idx = 0; idx < slots.length; idx++) {
          built.set(slots[idx].key, idx);
        }
        indexByKey = built;
        this.cachedIndexByKey = built;
      }
      return indexByKey;
    };

    let lazyThreadsSnapshot: ThreadsSnapshot | undefined;
    const ensureThreadsSnapshot = (): ThreadsSnapshot => {
      if (lazyThreadsSnapshot) return lazyThreadsSnapshot;
      if (!threadGroups || threadGroups.size === 0) {
        lazyThreadsSnapshot = EMPTY_THREADS_SNAPSHOT;
        return lazyThreadsSnapshot;
      }
      const threadsRecord: Record<string, readonly MessageRowView[]> = {};
      const summariesRecord: Record<string, ThreadSummaryView> = {};
      for (const [threadId, group] of threadGroups) {
        const rows: MessageRowView[] = [];
        for (let j = 0; j < group.length; j++) {
          rows.push(buildMessageRow(group[j], group[j - 1], group[j + 1], null, false));
        }
        threadsRecord[threadId] = rows;
        const summary = threadSummaries.get(threadId);
        if (summary) summariesRecord[threadId] = summary;
      }
      lazyThreadsSnapshot = { threads: threadsRecord, summaries: summariesRecord };
      return lazyThreadsSnapshot;
    };

    let lazyTopicsSnapshot: TopicsSnapshot | undefined;
    const ensureTopicsSnapshot = (): TopicsSnapshot => {
      if (lazyTopicsSnapshot) return lazyTopicsSnapshot;
      lazyTopicsSnapshot = projectTopicsSnapshot({
        messages,
        tasks: tasksList,
        decisions,
        members,
        topicCuration,
        activeFilter: input.view.topic ?? null,
        readPosition: input.readPosition,
        viewerId,
      });
      return lazyTopicsSnapshot;
    };

    let lazyAwaySummary: SinceYouWereAwaySummary | undefined;
    const ensureAwaySummary = (): SinceYouWereAwaySummary => {
      if (lazyAwaySummary) return lazyAwaySummary;
      lazyAwaySummary = projectSinceYouWereAway({
        messages,
        tasks: tasksList,
        decisions,
        members,
        selfMemberId: viewerId,
        readPosition: input.readPosition,
        topicCuration,
        now: input.awayReferenceNow ?? now,
      });
      return lazyAwaySummary;
    };

    return {
      slots,
      totalRows: slots.length,
      get indexByKey() {
        return ensureIndexByKey();
      },
      get stackByMsgKey() {
        ensureContainerMaps();
        return lazyStackByMsgKey as ReadonlyMap<string, string>;
      },
      get foldByEventKey() {
        ensureContainerMaps();
        return lazyFoldByEventKey as ReadonlyMap<string, string>;
      },
      hiddenMessageIds,
      hiddenThreadMessageIds,
      firstUnreadKey,
      unreadCount,
      decisions,
      streamEntries,
      get threads() {
        return ensureThreadsSnapshot();
      },
      get topics() {
        return ensureTopicsSnapshot();
      },
      get away() {
        return ensureAwaySummary();
      },
      // Only project history when the map is requested. Bypass topic/zoom filtering, never retraction.
      roomMap: () => {
        const entries: RoomMapEntry[] = [];
        for (const m of messages) {
          if (isRetracted(m) || m.conflict) continue;
          const b = m.packet.body;
          entries.push({
            key: messageKey(b.deviceId, b.id),
            at: b.at,
            text: shownText(b) || b.attachments?.map((file) => file.name).join(', ') || '',
            author: ctx.memberMap.get(b.memberId)?.name ?? '',
            authorId: b.memberId,
            harness: ctx.memberMap.get(b.memberId)?.harness,
            agent: ctx.memberMap.get(b.memberId)?.role === 'agent',
            filename: b.attachments?.[0]?.name,
            topic: effectiveTagFor(topicCuration, 'message', b.id, b.topicTag),
            threadId: b.threadId,
            file: !!(b.attachments?.length || b.offers?.length),
            mentioned:
              !!viewerId &&
              b.memberId !== viewerId &&
              b.text.includes('@') &&
              fastMentionedIds(b.text, ctx, true).includes(viewerId),
            outcome: b.surface === 'outcome',
          });
        }
        for (const d of decisions) {
          entries.push({
            key: 'decision:' + d.key,
            decision: d.key,
            at: d.createdAt,
            author: ctx.memberMap.get(d.createdBy)?.name ?? '',
            authorId: d.createdBy,
            harness: ctx.memberMap.get(d.createdBy)?.harness,
            agent: ctx.memberMap.get(d.createdBy)?.role === 'agent',
            text: d.question,
            topic: effectiveDecisionTag(topicCuration, d),
          });
        }
        return entries;
      },
      search: (query: string): readonly FindMatch[] =>
        this.runSearch(query, streamEntries, members, ctx.memberMap),
      materialize: (start: number, end: number): readonly TimelineRowView[] => {
        const clampedStart = Math.max(0, start);
        const clampedEnd = Math.min(slots.length, end);
        const count = clampedEnd - clampedStart;
        if (count <= 0) return [];
        const out = new Array<TimelineRowView>(count);
        for (let i = 0; i < count; i++) {
          out[i] = materializeSlot(slots[clampedStart + i]);
        }
        return out;
      },
      countUnreadAfterSlot: (slotIndex: number, vId: string | undefined): number => {
        let count = 0;
        for (let idx = Math.max(0, slotIndex); idx < slots.length; idx++) {
          const s = slots[idx];
          if (s.kind === 'message') {
            if (!isRetracted(s.msg) && s.msg.packet.body.memberId !== vId) {
              count++;
            }
          } else if (s.kind === 'stack' && !s.expanded && s.entry.pinnedActions.length > 0) {
            const pinned = new Set(s.entry.pinnedActions.map(p => p.message.packet.body.id));
            for (const sm of s.entry.messages) {
              if (
                pinned.has(sm.packet.body.id) &&
                !isRetracted(sm) &&
                sm.packet.body.memberId !== vId
              ) {
                count++;
              }
            }
          }
        }
        return count;
      },
    };
  }
}

export function projectTimeline(input: ProjectionInput): ProjectedTimeline {
  const projector = new TimelineProjector();
  const snap = projector.projectSnapshot(input);
  const start = input.windowRange ? Math.max(0, input.windowRange.start) : 0;
  const end = input.windowRange ? Math.min(snap.totalRows, input.windowRange.end) : snap.totalRows;
  return {
    rows: snap.materialize(start, end),
    totalRows: snap.totalRows,
    firstUnreadKey: snap.firstUnreadKey,
    unreadCount: snap.unreadCount,
    decisions: snap.decisions,
  };
}

function patchFields(
  prev: TimelineRowView,
  next: TimelineRowView
): Partial<TimelineRowView> | null {
  if (prev === next) return null;
  if (prev.kind !== next.kind) return null;
  const fields: Record<string, unknown> = {};
  const prevRec = prev as Record<string, unknown>;
  const nextRec = next as Record<string, unknown>;
  for (const k of Object.keys(nextRec)) {
    if (!deepEqual(prevRec[k], nextRec[k])) {
      fields[k] = nextRec[k];
    }
  }
  for (const k of Object.keys(prevRec)) {
    if (!(k in nextRec) && prevRec[k] !== undefined) {
      fields[k] = undefined;
    }
  }
  return Object.keys(fields).length > 0 ? fields : null;
}

export function diffTimelineRows(
  prevRows: readonly TimelineRowView[],
  nextRows: readonly TimelineRowView[]
): readonly TimelineOp[] {
  if (prevRows.length === 0 && nextRows.length === 0) return [];
  if (prevRows.length === 0) return [{ op: 'reset', rows: nextRows }];
  if (nextRows.length === 0) return [{ op: 'reset', rows: [] }];

  // Same length and identical key order -> patch only changed rows (or empty for silence).
  if (prevRows.length === nextRows.length && prevRows.every((r, i) => r.key === nextRows[i].key)) {
    const ops: TimelineOp[] = [];
    for (let i = 0; i < nextRows.length; i++) {
      const fields = patchFields(prevRows[i], nextRows[i]);
      if (fields) ops.push({ op: 'patch', key: nextRows[i].key, fields });
    }
    return ops;
  }

  // Live append: prevRows is a prefix of nextRows by key.
  if (nextRows.length > prevRows.length && prevRows.every((r, i) => r.key === nextRows[i].key)) {
    const ops: TimelineOp[] = [];
    for (let i = 0; i < prevRows.length; i++) {
      const fields = patchFields(prevRows[i], nextRows[i]);
      if (fields) ops.push({ op: 'patch', key: nextRows[i].key, fields });
    }
    ops.push({
      op: 'insert',
      after: prevRows.at(-1)?.key ?? null,
      rows: nextRows.slice(prevRows.length),
    });
    return ops;
  }

  // Prepend: prevRows is a suffix of nextRows by key.
  const offset = nextRows.length - prevRows.length;
  if (offset > 0 && prevRows.every((r, i) => r.key === nextRows[offset + i].key)) {
    const ops: TimelineOp[] = [
      {
        op: 'insert',
        after: null,
        rows: nextRows.slice(0, offset),
      },
    ];
    for (let i = 0; i < prevRows.length; i++) {
      const fields = patchFields(prevRows[i], nextRows[offset + i]);
      if (fields) ops.push({ op: 'patch', key: nextRows[offset + i].key, fields });
    }
    return ops;
  }

  // Sliding window shift forward: prevRows[trimCount..] matches nextRows[..prevLen - trimCount].
  if (prevRows.length === nextRows.length) {
    const firstNextKey = nextRows[0].key;
    const overlapAt = prevRows.findIndex(r => r.key === firstNextKey);
    if (overlapAt > 0) {
      const overlapLen = prevRows.length - overlapAt;
      let allMatch = true;
      for (let i = 0; i < overlapLen; i++) {
        if (prevRows[overlapAt + i].key !== nextRows[i].key) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) {
        const ops: TimelineOp[] = [{ op: 'trim', from: 'start', count: overlapAt }];
        for (let i = 0; i < overlapLen; i++) {
          const fields = patchFields(prevRows[overlapAt + i], nextRows[i]);
          if (fields) ops.push({ op: 'patch', key: nextRows[i].key, fields });
        }
        ops.push({
          op: 'insert',
          after: nextRows[overlapLen - 1].key,
          rows: nextRows.slice(overlapLen),
        });
        return ops;
      }
    }
  }

  // Sliding window shift backward (older page prepended, newest tail trimmed):
  // nextRows[overlapAt..] matches prevRows[..nextLen - overlapAt].
  if (prevRows.length > 0 && nextRows.length > 0) {
    const firstPrevKey = prevRows[0].key;
    const overlapAt = nextRows.findIndex(r => r.key === firstPrevKey);
    if (overlapAt > 0) {
      const overlapLen = nextRows.length - overlapAt;
      if (overlapLen > 0 && overlapLen < prevRows.length) {
        let allMatch = true;
        for (let i = 0; i < overlapLen; i++) {
          if (prevRows[i].key !== nextRows[overlapAt + i].key) {
            allMatch = false;
            break;
          }
        }
        if (allMatch) {
          const ops: TimelineOp[] = [
            {
              op: 'insert',
              after: null,
              rows: nextRows.slice(0, overlapAt),
            },
          ];
          for (let i = 0; i < overlapLen; i++) {
            const fields = patchFields(prevRows[i], nextRows[overlapAt + i]);
            if (fields) ops.push({ op: 'patch', key: nextRows[overlapAt + i].key, fields });
          }
          ops.push({ op: 'trim', from: 'end', count: prevRows.length - overlapLen });
          return ops;
        }
      }
    }
  }

  return [{ op: 'reset', rows: nextRows }];
}

export interface ProjectTopicsInput {
  readonly messages: readonly SavedMessage[];
  readonly tasks: readonly Task[];
  readonly decisions: readonly Decision[];
  readonly members?: readonly BrowserMember[];
  readonly topicCuration?: TopicCurationState;
  readonly activeFilter?: string | null;
  readonly readPosition?: ReadPosition;
  readonly viewerId?: string;
}

interface MutableTopicNode {
  readonly path: string;
  readonly slug: string;
  readonly parentPath: string | null;
  readonly depth: number;
  directCount: number;
  totalCount: number;
  unreadCount: number;
  openWorkCount: number;
  lastActivityAt: number;
  children: MutableTopicNode[];
}

function taskUpdatedMs(task: Task): number {
  const ms = Date.parse(task.updatedAt);
  return Number.isFinite(ms) ? ms : 0;
}

function compareTopicNodes(a: TopicTreeNodeView, b: TopicTreeNodeView): number {
  const aOpen = a.openWorkCount > 0 ? 0 : 1;
  const bOpen = b.openWorkCount > 0 ? 0 : 1;
  if (aOpen !== bOpen) return aOpen - bOpen;
  if (a.lastActivityAt !== b.lastActivityAt) return b.lastActivityAt - a.lastActivityAt;
  return a.slug.localeCompare(b.slug);
}

/**
 * Pure projection of the room's nested topic tree from messages, tasks, and decisions.
 * Materializes implicit parent nodes, rolls up descendant counts/unread/openWork/lastActivityAt,
 * and sorts siblings deterministically (open work first, then recency, then slug).
 */
export function projectTopicsSnapshot(input: ProjectTopicsInput): TopicsSnapshot {
  const activeFilter = input.activeFilter ? (normalizeTopicTag(input.activeFilter) ?? null) : null;
  const { messages, tasks, decisions, readPosition, viewerId, topicCuration } = input;
  const curated = hasTopicCuration(topicCuration);

  // Fast path when no item carries a topicTag and no curation state exists (preserves 5k-message benchmark speed).
  let anyTag = curated;
  let liveMessages = 0;
  if (!anyTag) {
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (isRetracted(m)) continue;
      liveMessages++;
      if (m.packet.body.topicTag) anyTag = true;
    }
  }
  if (!anyTag) {
    for (let i = 0; i < tasks.length; i++) {
      if (tasks[i].topicTag) {
        anyTag = true;
        break;
      }
    }
  }
  if (!anyTag) {
    for (let i = 0; i < decisions.length; i++) {
      if (decisions[i].topicTag) {
        anyTag = true;
        break;
      }
    }
  }
  if (!anyTag) {
    const untaggedItems = liveMessages + tasks.length + decisions.length;
    if (untaggedItems === 0 && activeFilter === null) return EMPTY_TOPICS_SNAPSHOT;
    return {
      roots: [],
      flat: [],
      counts: {
        totalTopics: 0,
        taggedItems: 0,
        untaggedItems,
        activeFilter,
        activeMatchCount: activeFilter === null ? untaggedItems : 0,
      },
    };
  }

  // Compute unread cutoff index if readPosition is provided.
  let unreadStartIdx = messages.length;
  if (readPosition !== undefined) {
    unreadStartIdx = 0;
    if (readPosition.id) {
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].packet.body.id === readPosition.id) {
          unreadStartIdx = i + 1;
          break;
        }
      }
    } else if (readPosition.at > 0) {
      while (unreadStartIdx < messages.length && messages[unreadStartIdx].packet.body.at <= readPosition.at) {
        unreadStartIdx++;
      }
    }
  }

  const nodes = new Map<string, MutableTopicNode>();
  const ensureNode = (path: string): MutableTopicNode => {
    const existing = nodes.get(path);
    if (existing) return existing;
    const parsed = parseTopicTag(path);
    if (!parsed) {
      throw new Error(`Invalid topic path: ${path}`);
    }
    const created: MutableTopicNode = {
      path: parsed.path,
      slug: parsed.slug,
      parentPath: parsed.parentPath,
      depth: parsed.depth,
      directCount: 0,
      totalCount: 0,
      unreadCount: 0,
      openWorkCount: 0,
      lastActivityAt: 0,
      children: [],
    };
    nodes.set(parsed.path, created);
    if (parsed.parentPath) {
      const parent = ensureNode(parsed.parentPath);
      parent.children.push(created);
    }
    return created;
  };

  let taggedItems = 0;
  let untaggedItems = 0;
  let curatedByTarget: Record<string, TopicCuratedOverlayEntry> | undefined;
  let memberMap: Map<string, BrowserMember> | undefined;
  const getMemberMap = () => {
    memberMap ??= new Map((input.members ?? []).map(m => [m.id, m]));
    return memberMap;
  };
  const recordOverlay = (
    key: string,
    res: EffectiveTopicResolution,
    kind: CurationTargetKind,
    targetId: string,
    rawTag: string | undefined
  ) => {
    const info = topicCuratedFrom(res, kind, targetId, getMemberMap());
    if (res.topicTag !== rawTag || info !== undefined || res.source === 'human-assign') {
      curatedByTarget ??= {};
      curatedByTarget[key] = {
        ...(res.topicTag !== undefined ? { topicTag: res.topicTag } : {}),
        ...(info ? { curated: info } : {}),
      };
    }
  };

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (isRetracted(m)) continue;
    const body = m.packet.body;
    let effTag = body.topicTag;
    if (curated) {
      const res = resolveEffectiveTopic(topicCuration, 'message', body.id, body.topicTag);
      effTag = res.topicTag;
      recordOverlay(`message:${body.id}`, res, 'message', body.id, body.topicTag);
    }
    const parsed = effTag ? parseTopicTag(effTag) : null;
    if (!parsed) {
      untaggedItems++;
      continue;
    }
    taggedItems++;
    const isUnread = i >= unreadStartIdx && body.memberId !== viewerId;
    const leaf = ensureNode(parsed.path);
    leaf.directCount++;
    for (const anc of topicAncestors(parsed.path)) {
      const ancNode = ensureNode(anc);
      ancNode.totalCount++;
      if (isUnread) ancNode.unreadCount++;
      if (body.at > ancNode.lastActivityAt) ancNode.lastActivityAt = body.at;
    }
  }

  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    let effTag = t.topicTag;
    if (curated) {
      const res = resolveEffectiveTopic(topicCuration, 'task', t.id, t.topicTag);
      effTag = res.topicTag;
      recordOverlay(`task:${t.id}`, res, 'task', t.id, t.topicTag);
    }
    const parsed = effTag ? parseTopicTag(effTag) : null;
    if (!parsed) {
      untaggedItems++;
      continue;
    }
    taggedItems++;
    const isOpen = t.status !== 'done';
    const updatedMs = taskUpdatedMs(t);
    const leaf = ensureNode(parsed.path);
    leaf.directCount++;
    for (const anc of topicAncestors(parsed.path)) {
      const ancNode = ensureNode(anc);
      ancNode.totalCount++;
      if (isOpen) ancNode.openWorkCount++;
      if (updatedMs > ancNode.lastActivityAt) ancNode.lastActivityAt = updatedMs;
    }
  }

  for (let i = 0; i < decisions.length; i++) {
    const d = decisions[i];
    let effTag = d.topicTag;
    if (curated) {
      const targetId = decisionCurationTargetId(topicCuration, d);
      const res = resolveEffectiveTopic(topicCuration, 'decision', targetId, d.topicTag);
      effTag = res.topicTag;
      recordOverlay(`decision:${d.key}`, res, 'decision', targetId, d.topicTag);
      if (d.id !== d.key) {
        recordOverlay(`decision:${d.id}`, res, 'decision', targetId, d.topicTag);
      }
    }
    const parsed = effTag ? parseTopicTag(effTag) : null;
    if (!parsed) {
      untaggedItems++;
      continue;
    }
    taggedItems++;
    const isOpen = d.state === 'open';
    const at = Math.max(d.createdAt, d.updatedAt);
    const leaf = ensureNode(parsed.path);
    leaf.directCount++;
    for (const anc of topicAncestors(parsed.path)) {
      const ancNode = ensureNode(anc);
      ancNode.totalCount++;
      if (isOpen) ancNode.openWorkCount++;
      if (at > ancNode.lastActivityAt) ancNode.lastActivityAt = at;
    }
  }

  const freezeNode = (node: MutableTopicNode): TopicTreeNodeView => {
    const children = node.children.map(freezeNode).sort(compareTopicNodes);
    return {
      path: node.path,
      slug: node.slug,
      parentPath: node.parentPath,
      depth: node.depth,
      directCount: node.directCount,
      totalCount: node.totalCount,
      unreadCount: node.unreadCount,
      openWorkCount: node.openWorkCount,
      lastActivityAt: node.lastActivityAt,
      children,
    };
  };

  const roots: TopicTreeNodeView[] = [];
  for (const node of nodes.values()) {
    if (node.parentPath === null) {
      roots.push(freezeNode(node));
    }
  }
  roots.sort(compareTopicNodes);

  const flat: TopicTreeNodeView[] = [];
  const walk = (list: readonly TopicTreeNodeView[]) => {
    for (const n of list) {
      flat.push(n);
      if (n.children.length > 0) walk(n.children);
    }
  };
  walk(roots);

  const activeMatchCount =
    activeFilter === null
      ? taggedItems + untaggedItems
      : (nodes.get(activeFilter)?.totalCount ?? 0);

  const counts: TopicCountsView = {
    totalTopics: flat.length,
    taggedItems,
    untaggedItems,
    activeFilter,
    activeMatchCount,
  };

  return { roots, flat, counts, ...(curatedByTarget ? { curatedByTarget } : {}) };
}

export interface ProjectAwayInput {
  readonly messages: readonly SavedMessage[];
  readonly tasks: readonly Task[];
  readonly decisions: readonly Decision[];
  readonly members: readonly BrowserMember[];
  readonly selfMemberId: string | undefined;
  readonly readPosition: ReadPosition | undefined;
  readonly topicCuration?: TopicCurationState;
  readonly now?: number;
  /** Minimum elapsed gap (`now - readPosition.at`) before showing "Since you were away". Defaults to `AWAY_MIN_GAP_MS` (10 min). */
  readonly minGapMs?: number;
}

/** Minimum absence duration (10 minutes) before the "Since you were away" catch-up strip appears. */
export const AWAY_MIN_GAP_MS = 10 * 60_000;

const AWAY_HIGHLIGHT_PRIORITY: Readonly<Record<AwayHighlightView['kind'], number>> = {
  decision: 0,
  mention: 1,
  outcome: 2,
  task: 3,
  thread: 4,
};

const MAX_AWAY_HIGHLIGHTS = 5;
const MAX_AWAY_TOPICS = 5;

/**
 * Pure projection of the "Since you were away" catch-up summary.
 * Excludes self-authored messages, returns `visible: false` when caught up, `readPosition.at <= 0`,
 * or elapsed gap is shorter than `minGapMs` (`AWAY_MIN_GAP_MS` = 10 min),
 * and prioritizes up to 5 highlights (decision -> mention -> outcome -> task -> thread).
 */
export function projectSinceYouWereAway(input: ProjectAwayInput): SinceYouWereAwaySummary {
  const { messages, tasks, decisions, members, selfMemberId, readPosition, topicCuration } = input;
  if (!readPosition || readPosition.at <= 0) return EMPTY_AWAY_SUMMARY;

  const sinceAt = readPosition.at;
  const now = input.now ?? Date.now();
  const awayDurationMs = Math.max(0, now - sinceAt);
  const minGapMs = input.minGapMs ?? AWAY_MIN_GAP_MS;
  if (awayDurationMs < minGapMs) {
    return {
      ...EMPTY_AWAY_SUMMARY,
      sinceAt,
      awayDurationMs,
    };
  }

  let startIdx = messages.length;
  if (readPosition.id) {
    let found = false;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].packet.body.id === readPosition.id) {
        startIdx = i + 1;
        found = true;
        break;
      }
    }
    if (!found) {
      startIdx = 0;
      while (startIdx < messages.length && messages[startIdx].packet.body.at <= sinceAt) {
        startIdx++;
      }
    }
  } else {
    startIdx = 0;
    while (startIdx < messages.length && messages[startIdx].packet.body.at <= sinceAt) {
      startIdx++;
    }
  }

  let mentionCtx: MentionContext | undefined;
  let memberMap: Map<string, BrowserMember> | undefined;
  const getMemberName = (memberId: string | undefined): string | null => {
    if (!memberId) return null;
    if (!memberMap) memberMap = new Map(members.map(m => [m.id, m]));
    return memberMap.get(memberId)?.name ?? null;
  };

  let authorByMsgId: Map<string, string> | undefined;
  const getReplyAuthor = (replyTo: string): string | undefined => {
    if (!authorByMsgId) {
      authorByMsgId = new Map();
      for (let i = 0; i < messages.length; i++) {
        const b = messages[i].packet.body;
        authorByMsgId.set(b.id, b.memberId);
      }
    }
    return authorByMsgId.get(replyTo);
  };

  const topicCounts = new Map<string, number>();
  const bumpTopic = (tag: string | undefined) => {
    if (!tag) return;
    topicCounts.set(tag, (topicCounts.get(tag) ?? 0) + 1);
  };

  const highlights: AwayHighlightView[] = [];
  let unreadMessages = 0;
  let directMentions = 0;
  let newOutcomes = 0;

  for (let i = startIdx; i < messages.length; i++) {
    const m = messages[i];
    if (isRetracted(m)) continue;
    const body = m.packet.body;
    if (selfMemberId && body.memberId === selfMemberId) continue;

    unreadMessages++;
    const msgTopicTag = effectiveTagFor(topicCuration, 'message', body.id, body.topicTag);
    bumpTopic(msgTopicTag);

    const eff = effectiveSurface(body.surface);
    const snippet = cleanSnippetText(shownText(body), 120);
    const authorName = getMemberName(body.memberId);

    let isMention = false;
    if (selfMemberId) {
      if (body.text.includes('@')) {
        mentionCtx ??= createMentionContext(members, selfMemberId);
        if (fastMentionedIds(body.text, mentionCtx, true).includes(selfMemberId)) {
          isMention = true;
        }
      }
      if (!isMention && body.replyTo && getReplyAuthor(body.replyTo) === selfMemberId) {
        isMention = true;
      }
    }

    if (isMention) {
      directMentions++;
      highlights.push({
        kind: 'mention',
        id: body.id,
        label: snippet,
        authorName,
        at: body.at,
        ...(msgTopicTag ? { topicTag: msgTopicTag } : {}),
        ...(body.threadId ? { threadId: body.threadId } : {}),
        messageId: body.id,
      });
    }

    if (eff === 'outcome') {
      newOutcomes++;
      highlights.push({
        kind: 'outcome',
        id: body.id,
        label: snippet,
        authorName,
        at: body.at,
        ...(msgTopicTag ? { topicTag: msgTopicTag } : {}),
        ...(body.threadId ? { threadId: body.threadId } : {}),
        messageId: body.id,
      });
    } else if (eff === 'needs-human' && body.threadId) {
      highlights.push({
        kind: 'thread',
        id: body.id,
        label: snippet,
        authorName,
        at: body.at,
        ...(msgTopicTag ? { topicTag: msgTopicTag } : {}),
        threadId: body.threadId,
        messageId: body.id,
      });
    }
  }

  let pendingDecisions = 0;
  for (let i = 0; i < decisions.length; i++) {
    const d = decisions[i];
    if (d.state !== 'open') continue;
    const at = Math.max(d.createdAt, d.updatedAt);
    if (at <= sinceAt) continue;
    if (selfMemberId && d.votes.some(v => v.memberId === selfMemberId)) continue;
    pendingDecisions++;
    const decTopicTag = effectiveDecisionTag(topicCuration, d);
    bumpTopic(decTopicTag);
    highlights.push({
      kind: 'decision',
      id: d.key,
      label: cleanSnippetText(d.question, 120),
      authorName: getMemberName(d.createdBy),
      at,
      ...(decTopicTag ? { topicTag: decTopicTag } : {}),
      threadId: formatDecisionKeyThreadId(d.key),
    });
  }

  let taskUpdates = 0;
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    const updatedMs = taskUpdatedMs(t);
    if (updatedMs <= sinceAt) continue;
    taskUpdates++;
    const taskTopicTag = effectiveTagFor(topicCuration, 'task', t.id, t.topicTag);
    bumpTopic(taskTopicTag);
    highlights.push({
      kind: 'task',
      id: t.id,
      label: cleanSnippetText(t.title, 120),
      authorName: getMemberName(t.assigneeId),
      at: updatedMs,
      ...(taskTopicTag ? { topicTag: taskTopicTag } : {}),
      threadId: formatTaskThreadId(t.id),
    });
  }

  const visible =
    unreadMessages > 0 || pendingDecisions > 0 || newOutcomes > 0 || taskUpdates > 0;
  if (!visible) {
    return {
      ...EMPTY_AWAY_SUMMARY,
      sinceAt,
      awayDurationMs,
    };
  }

  highlights.sort((a, b) => {
    const pDiff = AWAY_HIGHLIGHT_PRIORITY[a.kind] - AWAY_HIGHLIGHT_PRIORITY[b.kind];
    if (pDiff !== 0) return pDiff;
    if (a.at !== b.at) return b.at - a.at;
    return a.id.localeCompare(b.id);
  });

  const deduped: AwayHighlightView[] = [];
  const seen = new Set<string>();
  for (const h of highlights) {
    const key = `${h.kind}:${h.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(h);
    if (deduped.length >= MAX_AWAY_HIGHLIGHTS) break;
  }

  const activeTopics = [...topicCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_AWAY_TOPICS)
    .map(([path]) => path);

  return {
    visible: true,
    sinceAt,
    awayDurationMs,
    unreadMessages,
    directMentions,
    newOutcomes,
    pendingDecisions,
    taskUpdates,
    activeTopics,
    highlights: deduped,
  };
}

/**
 * Filters pre-windowed `TimelineSlot[]` by `activeFilter` before windowing/pagination so
 * `page({ older })`, `page({ around })`, `hasOlder`, row estimates, and message continuations
 * all operate on the filtered list.
 */
function filterSlotsByTopic(
  slots: readonly TimelineSlot[],
  activeFilter: string,
  tasks: readonly Task[],
  topicCuration?: TopicCurationState
): TimelineSlot[] {
  const normalized = normalizeTopicTag(activeFilter);
  if (!normalized) {
    return slots.filter(s => s.kind === 'history-anchor');
  }
  const taskTopicById = new Map<string, string>();
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    const effTag = effectiveTagFor(topicCuration, 'task', t.id, t.topicTag);
    if (effTag) taskTopicById.set(t.id, effTag);
  }

  const out: TimelineSlot[] = [];
  let pendingDay: TimelineSlot | null = null;
  let pendingUnread: TimelineSlot | null = null;
  let lastMatchedMsg: SavedMessage | undefined;
  const matchedMsgIds = new Set<string>();

  const flushDividers = () => {
    if (pendingDay) {
      out.push(pendingDay);
      pendingDay = null;
    }
    if (pendingUnread) {
      out.push(pendingUnread);
      pendingUnread = null;
    }
  };

  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i];
    switch (slot.kind) {
      case 'history-anchor':
      case 'history-note':
        out.push(slot);
        break;
      case 'day':
        pendingDay = slot;
        lastMatchedMsg = undefined;
        break;
      case 'unread-divider':
        pendingUnread = slot;
        break;
      case 'message': {
        const msgTag = effectiveTagFor(topicCuration, 'message', slot.msg.packet.body.id, slot.msg.packet.body.topicTag);
        if (!topicMatchesFilter(msgTag, normalized)) break;
        flushDividers();
        const adjusted: TimelineSlot =
          slot.prevMsg === lastMatchedMsg ? slot : { ...slot, prevMsg: lastMatchedMsg };
        out.push(adjusted);
        lastMatchedMsg = slot.msg;
        matchedMsgIds.add(slot.msg.packet.body.id);
        break;
      }
      case 'msg-history-note':
      case 'claim-note':
      case 'thread-pause-note':
        if (matchedMsgIds.has(slot.messageId)) {
          out.push(slot);
        }
        break;
      case 'task-line': {
        if (!topicMatchesFilter(taskTopicById.get(slot.summary.taskId), normalized)) break;
        flushDividers();
        out.push(slot);
        lastMatchedMsg = undefined;
        break;
      }
      case 'decision': {
        if (!topicMatchesFilter(effectiveDecisionTag(topicCuration, slot.decision), normalized)) break;
        flushDividers();
        out.push(slot);
        lastMatchedMsg = undefined;
        break;
      }
      case 'stack': {
        if (
          !slot.entry.messages.some(m =>
            topicMatchesFilter(effectiveTagFor(topicCuration, 'message', m.packet.body.id, m.packet.body.topicTag), normalized)
          )
        ) {
          break;
        }
        flushDividers();
        out.push(slot);
        lastMatchedMsg = undefined;
        break;
      }
      case 'fold': {
        if (!slot.events.some(e => topicMatchesFilter(taskTopicById.get(e.taskId), normalized))) {
          break;
        }
        flushDividers();
        out.push(slot);
        lastMatchedMsg = undefined;
        break;
      }
      case 'rename-line':
        break;
    }
  }
  return out;
}

/**
 * Pure prefix-safe topic filter for projected timeline rows.
 * Zero-overhead fast path when `activeFilter` is null.
 */
export function filterRowsByTopic(
  rows: readonly TimelineRowView[],
  activeFilter: string | null
): readonly TimelineRowView[] {
  if (activeFilter === null) return rows;
  const normalized = normalizeTopicTag(activeFilter);
  if (!normalized) return [];

  const filtered: TimelineRowView[] = [];
  let pendingDay: TimelineRowView | null = null;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.kind === 'day') {
      pendingDay = row;
      continue;
    }
    let matches = false;
    if (row.kind === 'message' || row.kind === 'task-line' || row.kind === 'decision') {
      matches = topicMatchesFilter(row.topicTag, normalized);
    }
    if (matches) {
      if (pendingDay) {
        filtered.push(pendingDay);
        pendingDay = null;
      }
      filtered.push(row);
    }
  }
  return filtered;
}
