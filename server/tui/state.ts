/**
 * Pure multi-room TUI state store:
 * - Room list + active selection + unread/mention/waiting badges
 * - Per-room transcript cache with optimistic outbox reconciliation
 * - EventFeed incremental reducer (`message`, `members`, `rooms`, `room`, `status`)
 * - Reply target, staged file/image attachments, scroll offsets, and toasts
 */

import type { DigestItem } from "../../src/browser/attention";
import { foldBoard } from "../../src/browser/board";
import { foldDecisions, type Decision } from "../../src/browser/decisions";
import { newcomersOf } from "../../src/browser/protocol";
import { decisionRulesOf } from "../../src/browser/decision-rules";
import type { Task } from "../../src/collab";
import type {
  AttachmentInfo,
  LocalEvent,
  LocalMessage,
  RawReactionChip,
  RawViewMessage,
  ReactionChip,
  RoomMemberInfo,
  RoomMessageRecord,
  RoomStatusPayload,
  RoomSummary,
  RoomViewPayload,
  WaitingRequest,
} from "./client";
import type { RenderedTerminalImage } from "./term/image";
import type { Line } from "./term/line";

export interface TranscriptImageAnchor {
  readonly sha256: string;
  readonly bodyLineIndex: number;
  readonly rows: number;
  readonly cols: number;
}

export interface CachedMessageLines {
  readonly key: string;
  readonly lines: readonly Line[];
  readonly relAnchors: readonly TranscriptImageAnchor[];
}

export interface CachedTranscript {
  readonly key: string;
  readonly lines: readonly Line[];
  readonly anchors: readonly TranscriptImageAnchor[];
}

export interface StagedAttachment {
  readonly sha256: string;
  readonly name: string;
  readonly size: number;
  readonly type: string;
}

export interface RoomCache {
  readonly roomId: string;
  readonly title: string | null;
  readonly memberId: string | null;
  readonly ownerId: string | null;
  readonly state: RoomSummary["state"];
  readonly reason?: string;
  readonly messages: RoomMessageRecord[];
  readonly pending: RoomMessageRecord[];
  readonly more: boolean;
  readonly reactionsByMessage: Map<string, ReactionChip[]>;
  readonly files: Record<string, { readonly held: boolean; readonly transfer?: unknown }>;
  readonly members: RoomMemberInfo[];
  readonly waiting: WaitingRequest[];
  readonly tasks: Task[];
  readonly decisions: Decision[];
  readonly memberNotes: ReadonlyMap<string, { readonly note?: string; readonly harness?: string; readonly model?: string }>;
  readonly readAt: number;
  readonly readId?: string;
  scrollOffset: number;
  loadingOlder: boolean;
  revision: number;
  readonly messageLines: Map<string, CachedMessageLines>;
  cachedTranscript?: CachedTranscript;
}

export type ConnectionStatus = "connecting" | "connected" | "reconnecting" | "disconnected";

export interface ToastNotice {
  readonly text: string;
  readonly tone: "info" | "success" | "warning" | "danger";
}

export type DrawerKind = "needs" | "decisions" | "tasks" | "members" | "files";
export type ImageDisplayMode = "full" | "compact" | "off";

export interface LightboxImage {
  readonly roomId: string;
  readonly sha256: string;
  readonly name: string;
  readonly size: number;
}

export interface TuiState {
  connection: ConnectionStatus;
  connectionNote: string;
  daemonPort: number | null;
  rooms: RoomSummary[];
  activeRoomId: string | null;
  caches: Map<string, RoomCache>;
  railHidden: boolean;
  replyToId: string | null;
  stagedAttachments: StagedAttachment[];
  renderedImages: Map<string, RenderedTerminalImage>;
  fetchingFiles: Set<string>;
  imageMode: ImageDisplayMode;
  collapsedImages: Set<string>;
  lightbox: LightboxImage | null;
  lightboxRendered: RenderedTerminalImage | null;
  lightboxLoading: boolean;
  drawer: DrawerKind | null;
  drawerFocus: boolean;
  drawerSelected: number;
  drawerSubIndex: number;
  decisionMultiPicks: Set<string>;
  toast: ToastNotice | null;
  focused: boolean;
  helpOpen: boolean;
  bootstrapping: boolean;
  loadingRooms: Set<string>;
  spinnerTick: number;
}

export function createInitialState(): TuiState {
  return {
    connection: "connecting",
    connectionNote: "",
    daemonPort: null,
    rooms: [],
    activeRoomId: null,
    caches: new Map(),
    railHidden: false,
    replyToId: null,
    stagedAttachments: [],
    renderedImages: new Map(),
    fetchingFiles: new Set(),
    imageMode: "full",
    collapsedImages: new Set(),
    lightbox: null,
    lightboxRendered: null,
    lightboxLoading: false,
    drawer: null,
    drawerFocus: false,
    drawerSelected: 0,
    drawerSubIndex: 0,
    decisionMultiPicks: new Set(),
    toast: null,
    focused: true,
    helpOpen: false,
    bootstrapping: true,
    loadingRooms: new Set(),
    spinnerTick: 0,
  };
}

export function isImageFile(att: Pick<AttachmentInfo, "type" | "name">): boolean {
  if (att.type.startsWith("image/")) return true;
  return /\.(png|jpe?g|webp|gif|avif|bmp)$/i.test(att.name);
}

export interface RoomFileEntry {
  readonly sha256: string;
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly isImage: boolean;
  readonly held: boolean;
  readonly author: string;
  readonly atMs: number;
  readonly messageId: string;
}

/** All unique attachments in the loaded room timeline, newest first. */
export function roomFilesList(cache: RoomCache): RoomFileEntry[] {
  const seen = new Set<string>();
  const out: RoomFileEntry[] = [];
  const timeline = roomTimeline(cache);
  for (let i = timeline.length - 1; i >= 0; i--) {
    const msg = timeline[i]!;
    if (msg.deleted || !msg.attachments?.length) continue;
    for (const att of msg.attachments) {
      if (seen.has(att.sha256)) continue;
      seen.add(att.sha256);
      out.push({
        sha256: att.sha256,
        name: att.name,
        type: att.type,
        size: att.size,
        isImage: isImageFile(att),
        held: Boolean(cache.files[att.sha256]?.held),
        author: msg.author,
        atMs: msg.atMs,
        messageId: msg.id,
      });
    }
  }
  return out;
}

/** All held image attachments in the room in chronological order (for lightbox gallery). */
export function roomHeldImages(cache: RoomCache): LightboxImage[] {
  const seen = new Set<string>();
  const out: LightboxImage[] = [];
  for (const msg of roomTimeline(cache)) {
    if (msg.deleted || !msg.attachments?.length) continue;
    for (const att of msg.attachments) {
      if (!isImageFile(att) || !cache.files[att.sha256]?.held || seen.has(att.sha256)) continue;
      seen.add(att.sha256);
      out.push({ roomId: cache.roomId, sha256: att.sha256, name: att.name, size: att.size });
    }
  }
  return out;
}

export interface NeedsEntry {
  readonly roomId: string;
  readonly roomTitle: string;
  readonly item: DigestItem;
}

export function allNeedsEntries(state: TuiState): NeedsEntry[] {
  const out: NeedsEntry[] = [];
  for (const room of state.rooms) {
    if (!room.needs?.length) continue;
    const title = roomDisplayTitle(room);
    for (const item of room.needs) {
      out.push({ roomId: room.roomId, roomTitle: title, item });
    }
  }
  out.sort((a, b) => b.item.at - a.item.at);
  return out;
}

export function roomDisplayTitle(room: Pick<RoomSummary, "roomId" | "title">): string {
  const title = room.title?.trim();
  return title ? title : `room-${room.roomId.slice(0, 8)}`;
}

/** Pick the best initial room: explicit id, else first with waiting/mentions/unread, else first joined. */
export function pickInitialRoom(rooms: readonly RoomSummary[], preferredRoomId?: string): string | null {
  if (preferredRoomId) {
    const match = rooms.find((r) => r.roomId === preferredRoomId || r.roomId.startsWith(preferredRoomId));
    if (match) return match.roomId;
  }
  const urgent = rooms.find((r) => (r.waiting?.length ?? 0) > 0 || r.mentions > 0 || r.unread > 0);
  if (urgent) return urgent.roomId;
  const joined = rooms.find((r) => r.state === "joined");
  return (joined ?? rooms[0])?.roomId ?? null;
}

export function activeRoomSummary(state: TuiState): RoomSummary | undefined {
  if (!state.activeRoomId) return undefined;
  return state.rooms.find((r) => r.roomId === state.activeRoomId);
}

export function activeRoomCache(state: TuiState): RoomCache | undefined {
  if (!state.activeRoomId) return undefined;
  return state.caches.get(state.activeRoomId);
}

/** Combined confirmed + still-pending optimistic messages for rendering. */
export function roomTimeline(cache: RoomCache): readonly RoomMessageRecord[] {
  if (cache.pending.length === 0) return cache.messages;
  const confirmedIds = new Set(cache.messages.map((m) => m.id));
  const remaining = cache.pending.filter((p) => !confirmedIds.has(p.id));
  return remaining.length === 0 ? cache.messages : [...cache.messages, ...remaining];
}

export function applyRoomsSnapshot(state: TuiState, rooms: RoomSummary[], preferredRoomId?: string): void {
  state.rooms = rooms;
  for (const room of rooms) {
    const cache = state.caches.get(room.roomId);
    if (!cache) continue;
    const updated: RoomCache = {
      ...cache,
      title: room.title,
      state: room.state,
      reason: room.reason,
      members: [...room.members],
      waiting: [...(room.waiting ?? [])],
      revision: cache.revision + 1,
      cachedTranscript: undefined,
    };
    state.caches.set(room.roomId, updated);
  }
  if (!state.activeRoomId || !rooms.some((r) => r.roomId === state.activeRoomId)) {
    state.activeRoomId = pickInitialRoom(rooms, preferredRoomId);
    state.replyToId = null;
    state.stagedAttachments = [];
  }
}

function buildReactionsMap(raw: readonly RawReactionChip[], selfMemberId: string | null): Map<string, ReactionChip[]> {
  const byMessage = new Map<string, ReactionChip[]>();
  for (const chip of raw) {
    const count = chip.count ?? chip.members?.length ?? 0;
    if (count <= 0) continue;
    const own = chip.own ?? (selfMemberId !== null && Boolean(chip.members?.includes(selfMemberId)));
    const list = byMessage.get(chip.messageId) ?? [];
    list.push({ messageId: chip.messageId, emoji: chip.emoji, count, own });
    byMessage.set(chip.messageId, list);
  }
  return byMessage;
}

function normalizeViewMessage(
  raw: RawViewMessage,
  membersById: ReadonlyMap<string, RoomMemberInfo>,
  selfMemberId: string | null,
): RoomMessageRecord {
  const body = raw.packet.body;
  const author = membersById.get(body.memberId);
  const operator = author?.operatorId ? membersById.get(author.operatorId) : undefined;
  const attachments: AttachmentInfo[] | undefined = body.attachments?.length
    ? body.attachments.map((att) => ({
        id: att.id ?? att.sha256,
        sha256: att.sha256,
        name: att.name,
        type: att.type ?? "application/octet-stream",
        size: att.size,
      }))
    : undefined;
  const atMs = Number.isFinite(body.at) ? body.at : Date.now();
  return {
    id: body.id,
    authorId: body.memberId,
    author: author?.name ?? "Former member",
    role: author?.role ?? "human",
    ...(operator ? { operatorName: operator.name } : {}),
    own: selfMemberId !== null && body.memberId === selfMemberId,
    text: raw.retracted ? "" : (body.text ?? ""),
    at: new Date(atMs).toISOString(),
    atMs,
    ...(body.replyTo ? { replyTo: body.replyTo } : {}),
    ...(body.topicTag ? { topicTag: body.topicTag } : {}),
    ...(body.surface ? { surface: body.surface } : {}),
    ...(raw.retracted ? { deleted: true as const } : {}),
    ...(attachments ? { attachments } : {}),
    ...(!raw.retracted && body.card ? { card: body.card } : {}),
  };
}

function extractMembersFromStatus(
  status: RoomStatusPayload | null,
  fallback: readonly RoomMemberInfo[],
  selfMemberId: string | null,
): RoomMemberInfo[] {
  if (!status?.members?.length) return [...fallback];
  const onlineMembers = new Set(
    (status.devices ?? []).filter((d) => d.online === true && d.memberId).map((d) => d.memberId!),
  );
  return status.members.map((m) => ({
    id: m.id,
    name: m.name,
    role: m.role ?? "human",
    ...(m.operatorId ? { operatorId: m.operatorId } : {}),
    self: selfMemberId !== null && m.id === selfMemberId,
    online: onlineMembers.has(m.id),
  }));
}

function extractWaiting(status: RoomStatusPayload | null, selfMemberId: string | null): WaitingRequest[] {
  if (!status || !selfMemberId || status.ownerId !== selfMemberId) return [];
  // As the page's ticks come: with everything open to new members, a person this device admits gets it, an agent never.
  const everything = newcomersOf(status.settings) === "all" && !!status.deviceId && status.trust?.host === status.deviceId;
  return (status.requests ?? [])
    .filter((r) => r.state === "pending")
    .map((r) => ({
      id: r.id,
      name: r.name,
      ...(r.kind ? { kind: r.kind } : {}),
      ...(everything && r.kind === "person" ? { everything: true as const } : {}),
    }));
}

export function applyRoomView(
  state: TuiState,
  view: RoomViewPayload,
  options: { readonly prepend?: boolean } = {},
): RoomCache {
  const prev = state.caches.get(view.roomId);
  const summary = state.rooms.find((r) => r.roomId === view.roomId);
  const members = extractMembersFromStatus(view.status, summary?.members ?? prev?.members ?? [], view.memberId);
  const membersById = new Map(members.map((m) => [m.id, m]));
  const incoming = view.messages.map((m) => normalizeViewMessage(m, membersById, view.memberId));

  let messages: RoomMessageRecord[];
  if (options.prepend && prev) {
    const existingIds = new Set(prev.messages.map((m) => m.id));
    const older = incoming.filter((m) => !existingIds.has(m.id));
    messages = [...older, ...prev.messages];
  } else {
    const deletedSet = new Set(view.deleted);
    if (prev && prev.messages.length > 0 && incoming.length > 0) {
      const oldestIncoming = incoming[0]!.atMs;
      const incomingIds = new Set(incoming.map((m) => m.id));
      const keptOlder = prev.messages
        .filter((m) => m.atMs < oldestIncoming && !incomingIds.has(m.id))
        .map((m) => (deletedSet.has(m.id) ? { ...m, text: "", deleted: true as const, card: undefined } : m));
      messages = [...keptOlder, ...incoming];
    } else {
      messages = incoming;
    }
  }

  const confirmedIds = new Set(messages.map((m) => m.id));
  const pending = (prev?.pending ?? []).filter((p) => !confirmedIds.has(p.id));
  const waiting = extractWaiting(view.status, view.memberId);
  const tasks = view.taskOps ? foldBoard([...view.taskOps]) : (prev?.tasks ?? []);
  const decisions = view.decisionOps
    ? foldDecisions([...view.decisionOps], {
        ownerId: view.status?.ownerId,
        members: members.map((m) => ({
          id: m.id,
          role: m.role,
          ...(m.operatorId ? { operatorId: m.operatorId } : {}),
        })),
        rules: decisionRulesOf(view.status?.settings),
      })
    : (prev?.decisions ?? []);
  const memberNotes = new Map<string, { readonly note?: string; readonly harness?: string; readonly model?: string }>();
  for (const m of view.status?.members ?? []) {
    if (m.note || m.harness || m.model) {
      memberNotes.set(m.id, {
        ...(m.note ? { note: m.note } : {}),
        ...(m.harness ? { harness: m.harness } : {}),
        ...(m.model ? { model: m.model } : {}),
      });
    }
  }

  const cache: RoomCache = {
    roomId: view.roomId,
    title: view.title,
    memberId: view.memberId,
    ownerId: view.status?.ownerId ?? null,
    state: view.state,
    reason: view.reason,
    messages,
    pending,
    more: view.more,
    reactionsByMessage: buildReactionsMap(view.reactions, view.memberId),
    files: { ...(prev?.files ?? {}), ...view.files },
    members,
    waiting,
    tasks,
    decisions,
    memberNotes,
    readAt: view.read?.at ?? 0,
    readId: view.read?.id,
    scrollOffset: prev?.scrollOffset ?? 0,
    loadingOlder: false,
    revision: (prev?.revision ?? 0) + 1,
    messageLines: prev?.messageLines ?? new Map(),
    cachedTranscript: undefined,
  };
  state.caches.set(view.roomId, cache);

  // Sync waiting requests onto the summary list too so the rail badge stays fresh.
  const idx = state.rooms.findIndex((r) => r.roomId === view.roomId);
  if (idx >= 0) {
    const current = state.rooms[idx]!;
    state.rooms[idx] = {
      ...current,
      title: view.title,
      state: view.state,
      members,
      ...(waiting.length ? { waiting } : { waiting: undefined }),
    };
  }
  return cache;
}

export function addOptimisticMessage(
  state: TuiState,
  roomId: string,
  input: {
    readonly requestId: string;
    readonly text: string;
    readonly replyTo?: string;
    readonly attachments?: readonly StagedAttachment[];
  },
): RoomMessageRecord | null {
  const cache = state.caches.get(roomId);
  if (!cache) return null;
  const selfMember = cache.members.find((m) => m.self);
  const now = Date.now();
  const optimistic: RoomMessageRecord = {
    id: input.requestId,
    authorId: cache.memberId ?? selfMember?.id ?? "self",
    author: selfMember?.name ?? "You",
    role: "human",
    own: true,
    text: input.text,
    at: new Date(now).toISOString(),
    atMs: now,
    ...(input.replyTo ? { replyTo: input.replyTo } : {}),
    ...(input.attachments?.length
      ? {
          attachments: input.attachments.map((a) => ({
            id: a.sha256,
            sha256: a.sha256,
            name: a.name,
            type: a.type,
            size: a.size,
          })),
        }
      : {}),
    pending: true,
  };
  cache.pending.push(optimistic);
  cache.scrollOffset = 0;
  cache.revision += 1;
  cache.cachedTranscript = undefined;
  return optimistic;
}

export function markOptimisticFailed(state: TuiState, roomId: string, requestId: string, error: string): void {
  const cache = state.caches.get(roomId);
  if (!cache) return;
  const idx = cache.pending.findIndex((p) => p.id === requestId);
  if (idx < 0) return;
  const current = cache.pending[idx]!;
  cache.pending[idx] = { ...current, pending: undefined, failed: error };
  cache.revision += 1;
  cache.cachedTranscript = undefined;
}

export function removeOptimistic(state: TuiState, roomId: string, requestId: string): void {
  const cache = state.caches.get(roomId);
  if (!cache) return;
  const idx = cache.pending.findIndex((p) => p.id === requestId);
  if (idx >= 0) {
    cache.pending.splice(idx, 1);
    cache.revision += 1;
    cache.cachedTranscript = undefined;
  }
}

export function bumpRoomRevision(state: TuiState, roomId: string): void {
  const cache = state.caches.get(roomId);
  if (!cache) return;
  cache.revision += 1;
  cache.cachedTranscript = undefined;
}

function fromLocalMessage(msg: LocalMessage, members: readonly RoomMemberInfo[]): RoomMessageRecord {
  const author = members.find((m) => m.id === msg.authorId);
  const operator = author?.operatorId ? members.find((m) => m.id === author.operatorId) : undefined;
  const parsed = Date.parse(msg.at);
  const atMs = Number.isFinite(parsed) ? parsed : Date.now();
  return {
    id: msg.id,
    authorId: msg.authorId,
    author: msg.author,
    role: msg.role,
    ...(operator ? { operatorName: operator.name } : {}),
    own: msg.own,
    text: msg.text,
    at: msg.at,
    atMs,
    ...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
    ...(msg.topicTag ? { topicTag: msg.topicTag } : {}),
    ...(msg.deleted ? { deleted: true as const } : {}),
    ...(msg.attachments?.length
      ? {
          attachments: msg.attachments.map((a) => ({
            id: a.id,
            sha256: a.id,
            name: a.name,
            type: a.type,
            size: a.size,
          })),
        }
      : {}),
    ...(msg.card ? { card: msg.card as RoomMessageRecord["card"] } : {}),
  };
}

export interface EventEffects {
  refreshRooms: boolean;
  refreshActiveView: boolean;
  markReadMessageId?: { readonly roomId: string; readonly messageId: string };
}

export function applyLocalEvent(state: TuiState, event: LocalEvent): EventEffects {
  const effects: EventEffects = { refreshRooms: false, refreshActiveView: false };

  if (event.type === "rooms") {
    effects.refreshRooms = true;
    return effects;
  }

  if (event.type === "members") {
    const roomIdx = state.rooms.findIndex((r) => r.roomId === event.roomId);
    if (roomIdx >= 0) {
      const current = state.rooms[roomIdx]!;
      state.rooms[roomIdx] = {
        ...current,
        state: event.state as RoomSummary["state"],
        members: event.members as RoomMemberInfo[],
      };
    }
    const cache = state.caches.get(event.roomId);
    if (cache) {
      state.caches.set(event.roomId, {
        ...cache,
        state: event.state as RoomSummary["state"],
        members: event.members as RoomMemberInfo[],
        revision: cache.revision + 1,
        cachedTranscript: undefined,
      });
    }
    return effects;
  }

  if (event.type === "status") {
    if (event.waitingChanged) effects.refreshRooms = true;
    if (event.roomId === state.activeRoomId) effects.refreshActiveView = true;
    return effects;
  }

  if (event.type === "room") {
    if (event.roomId === state.activeRoomId) effects.refreshActiveView = true;
    return effects;
  }

  if (event.type === "message") {
    const cache = state.caches.get(event.roomId);
    const roomIdx = state.rooms.findIndex((r) => r.roomId === event.roomId);
    const members = cache?.members ?? state.rooms[roomIdx]?.members ?? [];
    const record = fromLocalMessage(event.message, members);

    if (cache) {
      const existingIdx = cache.messages.findIndex((m) => m.id === record.id);
      if (existingIdx >= 0) cache.messages[existingIdx] = record;
      else cache.messages.push(record);
      const pendingIdx = cache.pending.findIndex((p) => p.id === record.id);
      if (pendingIdx >= 0) cache.pending.splice(pendingIdx, 1);
      cache.revision += 1;
      cache.cachedTranscript = undefined;
      // If the message carries attachments, refresh /view so we know which sha256 files are held.
      if (record.attachments?.length && event.roomId === state.activeRoomId) {
        effects.refreshActiveView = true;
      }
    }

    const isViewingLive =
      event.roomId === state.activeRoomId && state.focused && (cache?.scrollOffset ?? 0) === 0;

    if (roomIdx >= 0) {
      const current = state.rooms[roomIdx]!;
      const selfMember = current.members.find((m) => m.self);
      const mentioned =
        !record.own &&
        Boolean(
          selfMember &&
            (record.text.toLowerCase().includes(`@${selfMember.name.toLowerCase()}`) ||
              (record.replyTo && cache?.messages.some((m) => m.id === record.replyTo && m.own))),
        );
      state.rooms[roomIdx] = {
        ...current,
        lastMessageAt: record.at,
        unread: record.own || isViewingLive ? current.unread : current.unread + 1,
        mentions: record.own || isViewingLive ? current.mentions : current.mentions + (mentioned ? 1 : 0),
      };
    }

    if (isViewingLive && !record.own) {
      effects.markReadMessageId = { roomId: event.roomId, messageId: record.id };
    }
    return effects;
  }

  return effects;
}

export function clearRoomUnread(state: TuiState, roomId: string): void {
  const idx = state.rooms.findIndex((r) => r.roomId === roomId);
  if (idx < 0) return;
  const current = state.rooms[idx]!;
  if (current.unread === 0 && current.mentions === 0) return;
  state.rooms[idx] = { ...current, unread: 0, mentions: 0 };
}
